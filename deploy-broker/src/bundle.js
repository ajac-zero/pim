// What a space machine sends: a gzip of `{ "files": [{ "path": "index.js", "data": "<base64>" }] }`, the app directory with the wrangler config at its root.
// Everything in it is untrusted until this has looked at it: it checks the sizes, the paths and the wrangler config, and only then writes the files out.
import { mkdir, writeFile } from 'node:fs/promises'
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

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** The wrangler config at the root of the bundle, as far as the broker needs to trust it: a valid name, and files that stay inside the directory. Returns its name. */
export function checkConfig(files) {
	const config = files.find((f) => f.path === 'wrangler.jsonc') ?? files.find((f) => f.path === 'wrangler.json')
	if (!config) throw new Refusal(400, 'no_config', 'The app directory needs a wrangler.jsonc or wrangler.json at its root')
	if (config.bytes.length > 64 * 1024) throw new Refusal(400, 'bad_config', `${config.path} is more than 64 KiB`)
	let parsed
	try {
		parsed = parseJsonc(config.bytes.toString('utf8'))
	} catch {
		throw new Refusal(400, 'bad_config', `${config.path} is not valid JSON`)
	}
	if (typeof parsed?.name !== 'string' || !NAME.test(parsed.name)) throw new Refusal(400, 'bad_config', `${config.path}: "name" must be lowercase letters, digits and inner hyphens, at most 63 characters`)
	const inside = (key, value) => {
		if (typeof value !== 'string' || !value) throw new Refusal(400, 'bad_config', `${config.path}: "${key}" must be a path`)
		const clean = posix.normalize(value)
		// A path out of the directory would make the bundler read the broker's own files into a Worker anyone can fetch.
		if (posix.isAbsolute(clean) || clean === '..' || clean.startsWith('../') || value.includes('\\') || value.includes('\0')) throw new Refusal(400, 'bad_config', `${config.path}: "${key}" must stay inside the app directory`)
	}
	if (parsed.main !== undefined) inside('main', parsed.main)
	if (parsed.assets?.directory !== undefined) inside('assets.directory', parsed.assets.directory)
	if (parsed.main === undefined && parsed.assets?.directory === undefined) throw new Refusal(400, 'bad_config', `${config.path} names neither "main" nor "assets"`)
	return parsed.name
}

/** Writes checked files under `dir`. */
export async function writeFiles(dir, files) {
	for (const f of files) {
		const to = join(dir, f.path)
		await mkdir(dirname(to), { recursive: true })
		await writeFile(to, f.bytes, { mode: 0o600 })
	}
}
