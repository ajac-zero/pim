// The Worker that serves every app: the one thing celld deploys. celld runs one application per fleet, so the apps are not deployed to it; they are data in the fleet's bucket (R2 `apps`, written by
// the deploy broker) that this Worker loads as Dynamic Workers, one per app and deploy, and routes to by hostname: `<app>.<BASE_DOMAIN>`. An app is a bundle, its static files, and what its wrangler config
// declared; it gets the bindings it declared as capabilities of this Worker scoped to its own name (KV keys under `<app>/<namespace>/`, one SQLite database per app and D1 binding), and nothing else.
// The isolates share this process: this is separation of names and bindings, not a boundary against hostile code.
import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const ASSET_TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon', txt: 'text/plain; charset=utf-8', map: 'application/json', woff: 'font/woff', woff2: 'font/woff2', wasm: 'application/wasm' }
const POINTER_MS = 2000

/** An app's SQLite database: one Durable Object per app and D1 binding. */
export class SqlDb extends DurableObject {
	query(sql, params) {
		const cursor = this.ctx.storage.sql.exec(sql, ...params)
		const rows = cursor.toArray()
		return { columns: cursor.columnNames, rows: rows.map((r) => cursor.columnNames.map((c) => r[c])), changes: cursor.rowsWritten, lastRowId: this.ctx.storage.sql.exec('SELECT last_insert_rowid() AS id').one().id }
	}
}

/** What an app's `env.<KV binding>` is: its namespace of this Worker's one KV namespace. */
export class Kv extends WorkerEntrypoint {
	#key(key) {
		return `${this.ctx.props.prefix}${key}`
	}
	get(key, options) {
		return this.env.KV.get(this.#key(String(key)), options)
	}
	put(key, value, options) {
		return this.env.KV.put(this.#key(String(key)), value, options)
	}
	delete(key) {
		return this.env.KV.delete(this.#key(String(key)))
	}
	async list(options = {}) {
		const prefix = this.ctx.props.prefix
		const out = await this.env.KV.list({ ...options, prefix: `${prefix}${options.prefix ?? ''}` })
		return { ...out, keys: out.keys.map((k) => ({ ...k, name: k.name.slice(prefix.length) })) }
	}
}

/** What an app's D1 binding talks to: this app's database, by raw statement; the app's own wrapper (ENTRY) gives it the D1 API. */
export class Sql extends WorkerEntrypoint {
	query(sql, params) {
		return this.env.SQLDB.get(this.env.SQLDB.idFromName(this.ctx.props.db)).query(String(sql), params ?? [])
	}
}

// The module an app runs as: its bundle's default export, with each D1 binding turned into the D1 API over `Sql`.
const ENTRY = `
import app from './app.js'
const shape = (r, ms) => ({ success: true, meta: { changes: r.changes, last_row_id: r.lastRowId, rows_written: r.changes, duration: ms }, results: r.rows.map((row) => Object.fromEntries(r.columns.map((c, i) => [c, row[i]]))) })
const d1 = (sql) => {
	const statement = (text, params) => ({
		bind: (...args) => statement(text, args),
		run: async () => shape(await sql.query(text, params), 0),
		all: async () => shape(await sql.query(text, params), 0),
		raw: async () => (await sql.query(text, params)).rows,
		first: async (column) => { const r = (await sql.query(text, params)); const row = r.rows[0]; if (!row) return null; return column === undefined ? Object.fromEntries(r.columns.map((c, i) => [c, row[i]])) : row[r.columns.indexOf(column)] },
		__text: text, __params: params,
	})
	return {
		prepare: (text) => statement(text, []),
		exec: async (text) => { const r = await sql.query(text, []); return { count: 1, duration: 0, results: r.rows } },
		batch: async (list) => { const out = []; for (const s of list) out.push(await s.all()); return out },
	}
}
const wrap = (env) => { const e = { ...env }; for (const name of env.__pim?.d1 ?? []) e[name] = d1(env['__d1_' + name]); delete e.__pim; return e }
export default { fetch: (request, env, ctx) => app.fetch(request, wrap(env), ctx) }
`

const pointers = new Map()
const manifests = new Map()

async function json(env, key) {
	const object = await env.APPS.get(key)
	return object ? object.json() : null
}

async function current(env, app) {
	const seen = pointers.get(app)
	if (seen && Date.now() - seen.at < POINTER_MS) return seen.id
	const pointer = await json(env, `${app}/current.json`)
	pointers.set(app, { at: Date.now(), id: pointer?.id ?? null })
	return pointer?.id ?? null
}

const notFound = (what = 'No such app') => new Response(`${what}\n`, { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })

async function asset(env, app, id, manifest, request, path) {
	if (request.method !== 'GET' && request.method !== 'HEAD') return null
	const candidates = [path, path.endsWith('/') ? `${path}index.html` : `${path}.html`, `${path.replace(/\/$/, '')}/index.html`]
	const hit = candidates.find((p) => manifest.assets && Object.hasOwn(manifest.assets, p))
	if (!hit) return null
	const object = await env.APPS.get(`${app}/${id}/assets${hit}`)
	if (!object) return null
	const ext = hit.split('.').pop()
	return new Response(request.method === 'HEAD' ? null : object.body, { headers: { 'content-type': ASSET_TYPES[ext] ?? 'application/octet-stream', 'cache-control': 'public, max-age=0, must-revalidate' } })
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url)
		const base = env.BASE_DOMAIN
		// `<app>.<base>` and nothing else: one label, a name this broker would register, under exactly the base domain.
		if (!url.hostname.endsWith(`.${base}`)) return notFound('No such host')
		const app = url.hostname.slice(0, -(base.length + 1))
		if (!NAME.test(app) || app.includes('--')) return notFound()
		const id = await current(env, app)
		if (!id) return notFound()
		let manifest = manifests.get(`${app}/${id}`)
		if (!manifest) {
			manifest = await json(env, `${app}/${id}/manifest.json`)
			if (!manifest) return notFound()
			manifests.set(`${app}/${id}`, manifest)
			if (manifests.size > 200) manifests.delete(manifests.keys().next().value)
		}
		const served = await asset(env, app, id, manifest, request, url.pathname)
		if (served) return served
		if (!manifest.main) return notFound('Not found')
		const worker = env.LOADER.get(`${app}:${id}`, async () => {
			const bundle = await env.APPS.get(`${app}/${id}/bundle.js`)
			if (!bundle) throw new Error('The deploy has no bundle')
			const bindings = { __pim: { d1: manifest.d1.map((b) => b.binding) }, ...manifest.vars }
			for (const b of manifest.kv) bindings[b.binding] = ctx.exports.Kv({ props: { prefix: `${app}/${b.namespace}/` } })
			for (const b of manifest.d1) bindings[`__d1_${b.binding}`] = ctx.exports.Sql({ props: { db: `${app}/${b.database}` } })
			return { compatibilityDate: manifest.compatibilityDate, mainModule: 'entry.js', modules: { 'entry.js': ENTRY, 'app.js': await bundle.text() }, env: bindings, limits: { cpuMs: manifest.limits?.cpuMs ?? 10000, subRequests: manifest.limits?.subRequests ?? 100 } }
		})
		return worker.getEntrypoint().fetch(request)
	},
}
