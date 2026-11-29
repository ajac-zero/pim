// What a space machine sends: a gzip of `{ "files": [{ "path": "index.js", "data": "<base64>" }] }`, the app directory with the wrangler config at its root.
// Everything in it is untrusted until this has looked at it: it checks the sizes, the paths and the wrangler config, and only then writes the files out.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { gunzipSync } from 'node:zlib'

export class Refusal extends Error {
	constructor(status, code, message) {
		super(message)
		this.status = status
		this.code = code
	}
}

/** What never belongs in a deployed app: a repository, installed packages (celld bundles them from the source) and the files a developer keeps secrets in. */
const KEPT_OUT = /(^|\/)(\.git|node_modules)(\/|$)|(^|\/)(\.env($|\.)|\.dev\.vars)/

/** The files of a bundle, checked: `[{ path, bytes }]`. */
export function unpack(body, limits) {
	let text
	try {
		// The cap on what it unpacks to stops a small body that expands without end; base64 is a third bigger than the bytes it holds.
		text = gunzipSync(body, { maxOutputLength: Math.ceil(limits.maxUnpackedBytes * 1.4) + 1024 * 1024 }).toString('utf8')
	} catch (e) {
		if (e?.code === 'ERR_BUFFER_TOO_LARGE') throw new Refusal(413, 'too_big', `The bundle unpacks to more than ${limits.maxUnpackedBytes} bytes`)
		throw new Refusal(400, 'bad_bundle', 'The bundle is not gzip')
	}
	let parsed
	try {
		parsed = JSON.parse(text)
	} catch {
		throw new Refusal(400, 'bad_bundle', 'The bundle is not JSON')
	}
	const list = parsed?.files
	if (!Array.isArray(list) || list.length === 0) throw new Refusal(400, 'bad_bundle', 'The bundle has no files')
	if (list.length > limits.maxFiles) throw new Refusal(413, 'too_big', `The bundle has ${list.length} files; the most is ${limits.maxFiles}`)
	const seen = new Set()
	const files = []
	let total = 0
	for (const f of list) {
		const path = f?.path
		if (typeof path !== 'string' || typeof f.data !== 'string') throw new Refusal(400, 'bad_bundle', 'A file needs a path and data')
		// Relative, with plain segments, so it can only land inside the directory it is written to.
		if (!path || path.length > 300 || path.includes('\\') || path.includes('\0') || posix.isAbsolute(path) || path.split('/').some((s) => s === '' || s === '.' || s === '..')) {
			throw new Refusal(400, 'bad_path', `${JSON.stringify(path)} is not a path inside the app directory`)
		}
		if (KEPT_OUT.test(path)) throw new Refusal(400, 'bad_path', `${path} is not deployed: leave out .git, node_modules and files that hold secrets`)
		if (seen.has(path.toLowerCase())) throw new Refusal(400, 'bad_path', `${path} is in the bundle twice`)
		seen.add(path.toLowerCase())
		const bytes = Buffer.from(f.data, 'base64')
		total += bytes.length
		if (total > limits.maxUnpackedBytes) throw new Refusal(413, 'too_big', `The app is more than ${limits.maxUnpackedBytes} bytes`)
		files.push({ path, bytes })
	}
	return files
}

/** JSON with comments and trailing commas, as wrangler.jsonc has it. A string is copied as it is, so `//` inside a URL stays. */
export function parseJsonc(text) {
	const tokens = []
	for (let i = 0; i < text.length; i++) {
		const c = text[i]
		if (c === '"') {
			let j = i + 1
			while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
			tokens.push(text.slice(i, j + 1))
			i = j
		} else if (c === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++
		} else if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2)
			i = end < 0 ? text.length : end + 1
		} else tokens.push(c)
	}
	// A comma is dropped when the next thing is a closing bracket.
	const kept = tokens.filter((t, i) => {
		if (t !== ',') return true
		let j = i + 1
		while (j < tokens.length && /^\s$/.test(tokens[j])) j++
		return tokens[j] !== '}' && tokens[j] !== ']'
	})
	return JSON.parse(kept.join(''))
}

/** An app's name, which is also the label of its address, so it is a DNS label this broker would hand out: lowercase letters, digits and single inner hyphens (never `xn--`, nor a name for something else), at most 32. */
export const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const RESERVED = new Set(['www', 'api', 'admin', 'deploy', 'pim', 'mail', 'ns', 'ftp', 'localhost', 'internal', 'static', 'assets'])
export function appNameProblem(name) {
	if (typeof name !== 'string' || !APP_NAME.test(name) || name.includes('--')) return 'An app name is 1 to 32 lowercase letters, digits and single hyphens between them, as in "sales-dashboard"'
	if (RESERVED.has(name)) return `${name} is a reserved name`
	return null
}

/** The wrangler keys an app may use: what the host Worker can give a dynamically loaded Worker. The rest of what celld deploys needs a Worker of its own, which a fleet of one host cannot give each app. */
const ALLOWED_KEYS = new Set(['$schema', 'name', 'main', 'compatibility_date', 'compatibility_flags', 'kv_namespaces', 'd1_databases', 'vars', 'assets', 'define'])
const BINDING = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const STORE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/

/** A wrangler config, as far as the broker needs to trust it: a valid name, only what an app can be given, bindings with plain names, and files that stay inside the directory. */
export function parseConfig(path, bytes) {
	if (bytes.length > 64 * 1024) throw new Refusal(400, 'bad_config', `${path} is more than 64 KiB`)
	let parsed
	try {
		parsed = parseJsonc(bytes.toString('utf8'))
	} catch {
		throw new Refusal(400, 'bad_config', `${path} is not valid JSON`)
	}
	const bad = (message) => new Refusal(400, 'bad_config', `${path}: ${message}`)
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw bad('it must be an object')
	if (typeof parsed.name !== 'string') throw bad('"name" is required')
	const problem = appNameProblem(parsed.name)
	if (problem) throw bad(`"name": ${problem}`)
	for (const key of Object.keys(parsed)) {
		if (!ALLOWED_KEYS.has(key)) throw bad(`"${key}" is not supported for a deployed app (supported: ${[...ALLOWED_KEYS].filter((k) => k !== '$schema').join(', ')}). Durable Objects, R2, queues, service bindings, triggers and the like need a Worker of their own`)
	}
	const inside = (key, value) => {
		if (typeof value !== 'string' || !value) throw bad(`"${key}" must be a path`)
		const clean = posix.normalize(value)
		if (posix.isAbsolute(clean) || clean === '..' || clean.startsWith('../') || value.includes('\\') || value.includes('\0')) throw bad(`"${key}" must stay inside the app directory`)
	}
	if (parsed.main !== undefined) inside('main', parsed.main)
	if (parsed.assets !== undefined) {
		if (typeof parsed.assets !== 'object' || Object.keys(parsed.assets).some((k) => k !== 'directory')) throw bad('"assets" takes only "directory"')
		inside('assets.directory', parsed.assets.directory)
	}
	if (parsed.main === undefined && parsed.assets === undefined) throw bad('it names neither "main" nor "assets"')
	if (parsed.compatibility_date !== undefined && (typeof parsed.compatibility_date !== 'string' || !DATE.test(parsed.compatibility_date))) throw bad('"compatibility_date" must be YYYY-MM-DD')
	const list = (key, store, field, aliases) => {
		const entries = parsed[key] ?? []
		if (!Array.isArray(entries) || entries.length > 16) throw bad(`"${key}" must be a list of at most 16`)
		const seen = new Set()
		return entries.map((entry) => {
			if (!entry || typeof entry !== 'object') throw bad(`"${key}" entries are objects`)
			for (const k of Object.keys(entry)) if (k !== 'binding' && !aliases.includes(k)) throw bad(`"${key}": "${k}" is not supported`)
			if (typeof entry.binding !== 'string' || !BINDING.test(entry.binding) || entry.binding.startsWith('__')) throw bad(`"${key}": a binding is a plain name, not starting with "__"`)
			if (seen.has(entry.binding)) throw bad(`"${key}": ${entry.binding} is bound twice`)
			seen.add(entry.binding)
			const id = aliases.map((a) => entry[a]).find((v) => v !== undefined) ?? entry.binding
			if (typeof id !== 'string' || !STORE_NAME.test(id)) throw bad(`"${key}": the ${field} of ${entry.binding} is a plain name of letters, digits, "_", "." and "-"`)
			return { binding: entry.binding, [store]: id }
		})
	}
	const kv = list('kv_namespaces', 'namespace', 'namespace id', ['id'])
	const d1 = list('d1_databases', 'database', 'database name', ['database_name', 'database_id'])
	const taken = new Set([...kv, ...d1].map((b) => b.binding))
	if (taken.size !== kv.length + d1.length) throw bad('a binding name is used for more than one store')
	const vars = {}
	for (const [name, value] of Object.entries(parsed.vars ?? {})) {
		if (!BINDING.test(name) || name.startsWith('__') || taken.has(name)) throw bad(`"vars": ${name} is not a name an app can have`)
		if (!['string', 'number', 'boolean'].includes(typeof value)) throw bad(`"vars": ${name} must be text, a number or true or false`)
		vars[name] = value
	}
	if (parsed.define !== undefined && (typeof parsed.define !== 'object' || Object.values(parsed.define).some((v) => typeof v !== 'string'))) throw bad('"define" must map names to expressions')
	return { name: parsed.name, main: parsed.main, assetsDir: parsed.assets?.directory, kv, d1, vars, define: parsed.define, compatibilityDate: parsed.compatibility_date ?? '2026-01-01', config: parsed }
}

const CONFIG_FILES = ['wrangler.jsonc', 'wrangler.json']

/** The wrangler config at the root of an unpacked bundle, checked. */
export function checkConfig(files) {
	const config = CONFIG_FILES.map((n) => files.find((f) => f.path === n)).find(Boolean)
	if (!config) throw new Refusal(400, 'no_config', 'The app directory needs a wrangler.jsonc or wrangler.json at its root')
	return parseConfig(config.path, config.bytes)
}

/** The wrangler config of a directory on disk (a kept deploy being published again), with the file it came from. */
export async function readConfig(dir) {
	for (const name of CONFIG_FILES) {
		const bytes = await readFile(join(dir, name)).catch(() => null)
		if (bytes) return { ...parseConfig(name, bytes), file: name }
	}
	throw new Refusal(400, 'no_config', 'The app directory needs a wrangler.jsonc or wrangler.json at its root')
}

/** Writes checked files under `dir`. */
export async function writeFiles(dir, files) {
	for (const f of files) {
		const to = join(dir, f.path)
		await mkdir(dirname(to), { recursive: true })
		await writeFile(to, f.bytes, { mode: 0o600 })
	}
}
