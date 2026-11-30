// The host Worker (host/index.js): the one Worker celld is given, which serves every app from the apps' bucket. It is deployed by the broker, from the broker's own image, on every start (an unchanged one is a
// no-op in celld, which versions by content), with the deploy domain it routes by. It goes through the same confined build as an app, and it is the only thing `celld deploy` runs.
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundleApp } from './celld.js'

export const HOST_DIR = fileURLToPath(new URL('../host', import.meta.url))

export function createHost({ celld, config, sourceDir = HOST_DIR }) {
	return {
		/** Publishes the host Worker for the deploy domain: `{ worker, version }`. */
		async deploy() {
			const work = await mkdtemp(join(tmpdir(), 'host-'))
			try {
				await cp(sourceDir, work, { recursive: true })
				const wrangler = JSON.parse(await readFile(join(work, 'wrangler.json'), 'utf8'))
				await bundleApp(work, wrangler.main, undefined, { esbuildModule: config.celld.esbuildModule, timeoutMs: config.celld.bundleTimeoutMs })
				await writeFile(join(work, 'wrangler.json'), JSON.stringify({ ...wrangler, main: '__pim_bundle.js', vars: { ...wrangler.vars, BASE_DOMAIN: config.base.hostname } }), { mode: 0o600 })
				return await celld.deploy(work)
			} finally {
				await rm(work, { recursive: true, force: true })
			}
		},
	}
}
