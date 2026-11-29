// Publishing an app, in two steps. The app is bundled first by `bundle-child.js`, which has no credential and resolves only files inside the app directory; then `celld deploy` runs on a copy of the
// app whose `main` is that one bundle, so the process that holds the bucket credentials builds from a file that imports nothing. The credentials are in this process's environment and in that child's, and nowhere a caller can read them.
import { spawn } from 'node:child_process'
import { cp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Refusal, readConfig } from './bundle.js'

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

/** Publishes the app in `dir`. Resolves `{ worker, version }`; rejects with a Refusal that carries the tool's own words when it fails, and then the bucket is as it was. `dir` itself is not changed: a deploy that is kept is published again from it. */
export function createDeployer(celld, run = spawn) {
	const publish = createCelldRunner(celld, run)
	return async (dir) => {
		const config = await readConfig(dir)
		const work = `${dir}.build`
		await rm(work, { recursive: true, force: true })
		await cp(dir, work, { recursive: true })
		try {
			if (config.main) {
				await bundleApp(work, config.main, config.define, { esbuildModule: celld.esbuildModule, timeoutMs: celld.bundleTimeoutMs })
				// celld now sees one file with no imports of its own, and a config that says so.
				const { define, ...rest } = config.config
				await rm(join(work, config.file), { force: true })
				await writeFile(join(work, 'wrangler.jsonc'), JSON.stringify({ ...rest, main: '__pim_bundle.js' }), { mode: 0o600 })
			}
			return await publish(work)
		} finally {
			await rm(work, { recursive: true, force: true })
		}
	}
}

function createCelldRunner(celld, run) {
	const redact = redactor(celld.accessKey, celld.secretKey)
	return (dir) =>
		new Promise((resolve, reject) => {
			const args = ['deploy', dir, '--bucket', `s3://${celld.bucket}`, '--endpoint', celld.endpoint, '--region', celld.region, '--json']
			// Only what the tool needs: none of the broker's other variables.
			const env = { PATH: process.env.PATH, HOME: '/tmp', AWS_ACCESS_KEY_ID: celld.accessKey, AWS_SECRET_ACCESS_KEY: celld.secretKey, AWS_REGION: celld.region, ...(celld.esbuild ? { CELLD_ESBUILD: celld.esbuild } : {}) }
			const child = run(celld.bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
			let out = ''
			let err = ''
			const take = (into) => (chunk) => (into === 'out' ? (out = (out + chunk).slice(-MAX_OUTPUT)) : (err = (err + chunk).slice(-MAX_OUTPUT)))
			child.stdout.on('data', take('out'))
			child.stderr.on('data', take('err'))
			// The whole group: celld runs esbuild, which would otherwise outlive it and hold its output open.
			const timer = setTimeout(() => (child.pid ? process.kill(-child.pid, 'SIGKILL') : child.kill('SIGKILL')), celld.timeoutMs)
			child.on('error', (e) => {
				clearTimeout(timer)
				reject(new Refusal(500, 'celld_missing', redact(`celld could not be run: ${e.message}`)))
			})
			child.on('close', (code, signal) => {
				clearTimeout(timer)
				if (code === 0) {
					// The last line of stdout is the deployment, as JSON.
					const line = out.trim().split('\n').at(-1) ?? ''
					try {
						const done = JSON.parse(line)
						if (typeof done.version === 'string' && typeof done.worker === 'string') return resolve({ worker: done.worker, version: done.version })
					} catch {}
					return reject(new Refusal(502, 'celld_failed', redact(`celld answered with something unexpected: ${line.slice(0, 500)}`)))
				}
				const why = signal ? `celld was stopped after ${celld.timeoutMs / 1000} seconds` : redact((err.trim() || out.trim()).slice(-4000))
				reject(new Refusal(422, 'deploy_failed', why || `celld exited with ${code}`))
			})
		})
}
