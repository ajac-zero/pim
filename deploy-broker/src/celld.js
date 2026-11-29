// `celld deploy`, run by the broker and by nothing else: the bucket credentials are in this process's environment and in the child's, and nowhere a caller can read them.
import { spawn } from 'node:child_process'
import { Refusal } from './bundle.js'

const MAX_OUTPUT = 64 * 1024

/** Text that is safe to show a caller or write to a log: the bucket credentials, should the tool echo them, are taken out. */
export const redactor = (...secrets) => (text) => secrets.filter(Boolean).reduce((out, s) => out.split(s).join('[redacted]'), text)

/** Bundles `dir` and publishes it to the fleet bucket. Resolves `{ worker, version }`; rejects with a Refusal that carries the tool's own words when it fails, and then the bucket is as it was. */
export function createDeployer(celld, run = spawn) {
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
