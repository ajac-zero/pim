// What an app is made of, and how it gets to the fleet. The source is built in a work directory (the confined bundle step for its code; its static files as they are), and what the host Worker needs is written
// to the apps' bucket under `<app>/<deploy>/`: `bundle.js`, `assets/<path>` and `manifest.json` (what the app declared and may be given). A deploy is live when `<app>/current.json` names it, which is
// written last, so an app is always entirely one deploy or entirely another.
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { Refusal, writeFiles } from './bundle.js'
import { bundleApp } from './celld.js'

const ASSET_PATH = /^\/[A-Za-z0-9._~/-]+$/

export function createArtifacts({ celld, config }) {
	const { limits } = config
	const settings = config.celld
	const prefix = (name, id) => `${name}/${id}/`

	return {
		/** Builds the app's files into artifacts: `{ dir, bundle, assets, manifest, bytes, cleanup }`. Rejects with the build's own messages. */
		async build(files, parsed) {
			const dir = await mkdtemp(join(tmpdir(), 'build-'))
			const cleanup = () => rm(dir, { recursive: true, force: true })
			try {
				await writeFiles(dir, files)
				let bundle = null
				let bytes = 0
				if (parsed.main) {
					await bundleApp(dir, parsed.main, parsed.define, { esbuildModule: settings.esbuildModule, timeoutMs: settings.bundleTimeoutMs })
					bundle = join(dir, '__pim_bundle.js')
					bytes += (await stat(bundle)).size
				}
				const assets = []
				if (parsed.assetsDir) {
					const root = posix.normalize(parsed.assetsDir).replace(/^\.\//, '').replace(/\/+$/, '')
					for (const f of files) {
						// The config is not a page: it may hold what the app was given as `vars`.
						if (f.path === 'wrangler.jsonc' || f.path === 'wrangler.json') continue
						if (root !== '.' && !f.path.startsWith(`${root}/`)) continue
						const path = root === '.' ? `/${f.path}` : f.path.slice(root.length)
						if (!ASSET_PATH.test(path)) throw new Refusal(400, 'bad_asset', `${f.path}: a static file's name is letters, digits and . _ ~ - between slashes, so its address is exact`)
						assets.push({ path, file: join(dir, f.path), size: f.bytes.length })
						bytes += f.bytes.length
					}
					if (assets.length > limits.maxAssets) throw new Refusal(413, 'too_big', `The app has ${assets.length} static files; the most is ${limits.maxAssets}`)
					if (!assets.length && !bundle) throw new Refusal(400, 'bad_config', `${parsed.assetsDir} has no files`)
				}
				const manifest = { compatibilityDate: parsed.compatibilityDate, main: bundle !== null, kv: parsed.kv, d1: parsed.d1, vars: parsed.vars, assets: Object.fromEntries(assets.map((a) => [a.path, { size: a.size }])), limits: { cpuMs: limits.cpuMs, subRequests: limits.subRequests } }
				// What the deploy is, as a version: its manifest, its bundle and its files, in a fixed order.
				const hash = createHash('sha256').update(JSON.stringify(manifest))
				if (bundle) hash.update(await readFile(bundle))
				for (const a of [...assets].sort((x, y) => (x.path < y.path ? -1 : 1))) hash.update(a.path).update(await readFile(a.file))
				return { dir, bundle, assets, manifest, bytes, version: hash.digest('hex').slice(0, 16), cleanup }
			} catch (e) {
				await cleanup()
				throw e
			}
		},

		/** Writes a built deploy's objects. They are not live until `activate`. */
		async publish(name, id, built) {
			const base = prefix(name, id)
			const jobs = [...(built.bundle ? [() => celld.put(`${base}bundle.js`, built.bundle)] : []), ...built.assets.map((a) => () => celld.put(`${base}assets${a.path}`, a.file))]
			// A few at a time: each is a process.
			const next = jobs[Symbol.iterator]()
			await Promise.all(Array.from({ length: 6 }, async () => {
				for (const job of next) await job()
			}))
			const manifestPath = join(built.dir, '__pim_manifest.json')
			await writeFile(manifestPath, JSON.stringify(built.manifest), { mode: 0o600 })
			await celld.put(`${base}manifest.json`, manifestPath, 'application/json')
		},

		/** Makes `id` the deploy the app serves: the one write that changes what is live. */
		async activate(name, id) {
			const dir = await mkdtemp(join(tmpdir(), 'current-'))
			try {
				const path = join(dir, 'current.json')
				await writeFile(path, JSON.stringify({ id }), { mode: 0o600 })
				await celld.put(`${name}/current.json`, path, 'application/json')
			} finally {
				await rm(dir, { recursive: true, force: true })
			}
		},

		/** What the bucket says an app serves: its deploy id, or null. */
		async current(name) {
			const bytes = await celld.get(`${name}/current.json`)
			if (!bytes) return null
			try {
				return JSON.parse(bytes.toString()).id ?? null
			} catch {
				return null
			}
		},

		/** Whether a kept deploy still has its manifest, which a rollback needs. */
		async exists(name, id) {
			return (await celld.get(`${prefix(name, id)}manifest.json`)) !== null
		},

		/** Takes a deploy's objects away (a failed deploy, one that fell out of the kept ones, the one a rollback left). Best effort: what cannot be deleted now is garbage, not wrong. */
		async remove(name, id) {
			await celld.delete(await celld.list(prefix(name, id)))
		},
	}
}
