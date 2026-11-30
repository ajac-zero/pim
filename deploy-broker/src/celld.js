// What the broker runs, and the only code that holds the bucket credentials: `celld` for the host Worker (`deploy`) and for the objects an app is made of (`r2`), and the confined build step that makes an app's bundle.
// The credentials are in this process's environment and in the environment of each celld it runs, and nowhere a caller can read them; whatever celld prints is shown with them taken out.
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Refusal } from './bundle.js'

const MAX_OUTPUT = 64 * 1024

/** Text that is safe to show a caller or write to a log: the bucket credentials, should the tool echo them, are taken out. */
export const redactor = (...secrets) => (text) => secrets.filter(Boolean).reduce((out, s) => out.split(s).join('[redacted]'), text)

/** Bundles the app in `dir` with nothing in its environment but the path of esbuild, and writes `__pim_bundle.js` there. Rejects with the build's own messages. */
export function bundleApp(dir, main, define, { esbuildModule, timeoutMs = 60_000, run = spawn }) {
	return new Promise((resolve, reject) => {
		const child = run(process.execPath, [fileURLToPath(new URL('./bundle-child.js', import.meta.url)), dir, main, ...(define ? [JSON.stringify(define)] : [])], { env: { ESBUILD_MODULE: esbuildModule }, stdio: ['ignore', 'ignore', 'pipe'], detached: true })
		let err = ''
		child.stderr.on('data', (chunk) => (err = (err + chunk).slice(-MAX_OUTPUT)))
		const timer = setTimeout(() => (child.pid ? process.kill(-child.pid, 'SIGKILL') : child.kill('SIGKILL')), timeoutMs)
		child.on('error', (e) => (clearTimeout(timer), reject(new Refusal(500, 'bundler_missing', `The bundler could not be run: ${e.message}`))))
		child.on('close', (code, signal) => {
			clearTimeout(timer)
			if (code === 0) return resolve()
			reject(new Refusal(422, 'deploy_failed', signal ? `The build was stopped after ${timeoutMs / 1000} seconds` : err.trim().slice(-4000) || `The build exited with ${code}`))
		})
	})
}

/** celld, as the broker runs it. Every method rejects with a Refusal that carries the tool's own words (credentials redacted) when it fails. */
export function createCelld(celld, run = spawn) {
	const redact = redactor(celld.accessKey, celld.secretKey)
	const fleet = ['--bucket', `s3://${celld.bucket}`, '--endpoint', celld.endpoint, '--region', celld.region]
	// Only what the tool needs: none of the broker's other variables.
	const env = { PATH: process.env.PATH, HOME: '/tmp', AWS_ACCESS_KEY_ID: celld.accessKey, AWS_SECRET_ACCESS_KEY: celld.secretKey, AWS_REGION: celld.region, ...(celld.esbuild ? { CELLD_ESBUILD: celld.esbuild } : {}) }

	/** Runs celld with `args`: `{ code, out }`, the output as bytes, once it ends or after `timeoutMs`. */
	const exec = (args, { timeoutMs = celld.timeoutMs, keep = MAX_OUTPUT } = {}) =>
		new Promise((resolve, reject) => {
			const child = run(celld.bin, [...args, ...fleet], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
			let out = Buffer.alloc(0)
			let err = ''
			child.stdout.on('data', (chunk) => (out = Buffer.concat([out, chunk]).subarray(-keep)))
			child.stderr.on('data', (chunk) => (err = (err + chunk).slice(-MAX_OUTPUT)))
			// The whole group: celld runs esbuild, which would otherwise outlive it and hold its output open.
			const timer = setTimeout(() => (child.pid ? process.kill(-child.pid, 'SIGKILL') : child.kill('SIGKILL')), timeoutMs)
			child.on('error', (e) => (clearTimeout(timer), reject(new Refusal(500, 'celld_missing', redact(`celld could not be run: ${e.message}`)))))
			child.on('close', (code, signal) => {
				clearTimeout(timer)
				resolve({ code, signal, out, err: redact(err.trim()) })
			})
		})
	const fail = (r, what) => new Refusal(r.signal ? 504 : 502, 'celld_failed', r.signal ? `celld was stopped after ${celld.timeoutMs / 1000} seconds (${what})` : redact(`${what}: ${(r.err || r.out.toString().trim()).slice(-2000)}`) || `${what}: celld exited with ${r.code}`)

	return {
		/** Publishes the Worker in `dir` (the host Worker: first-party code, so this is what celld is trusted with). Resolves `{ worker, version }`. */
		async deploy(dir) {
			const r = await exec(['deploy', dir, '--json'])
			if (r.code !== 0) throw new Refusal(r.signal ? 504 : 422, 'deploy_failed', r.signal ? `celld was stopped after ${celld.timeoutMs / 1000} seconds` : redact((r.err || r.out.toString().trim()).slice(-4000)) || `celld exited with ${r.code}`)
			const line = r.out.toString().trim().split('\n').at(-1) ?? ''
			try {
				const done = JSON.parse(line)
				if (typeof done.version === 'string' && typeof done.worker === 'string') return { worker: done.worker, version: done.version }
			} catch {}
			throw new Refusal(502, 'celld_failed', redact(`celld answered with something unexpected: ${line.slice(0, 500)}`))
		},
		/** Writes one object of the apps' bucket from a file. */
		async put(key, path, contentType) {
			const r = await exec(['r2', 'put', celld.appsBucket, key, '--path', path, ...(contentType ? ['--content-type', contentType] : [])])
			if (r.code !== 0) throw fail(r, `writing ${key}`)
		},
		/** An object's bytes, or null when there is none. */
		async get(key) {
			const r = await exec(['r2', 'get', celld.appsBucket, key], { keep: 64 * 1024 * 1024 })
			if (r.code === 0) return r.out
			if (/not found|no such|404|NoSuchKey/i.test(r.err)) return null
			throw fail(r, `reading ${key}`)
		},
		/** The keys under a prefix. */
		async list(prefix) {
			const r = await exec(['r2', 'list', celld.appsBucket, '--prefix', prefix, '--limit', '100000'], { keep: 16 * 1024 * 1024 })
			if (r.code !== 0) throw fail(r, `listing ${prefix}`)
			return r.out.toString().split('\n').map((l) => l.trim()).filter((l) => l.startsWith(prefix))
		},
		async delete(keys) {
			for (let i = 0; i < keys.length; i += 50) {
				const r = await exec(['r2', 'delete', celld.appsBucket, ...keys.slice(i, i + 50)])
				if (r.code !== 0) throw fail(r, 'deleting objects')
			}
		},
	}
}
