// What an app's source may reach while it is built. The build step has no credential, but the app's imports are the app's own choice, so these tests put real files outside the app directory (and
// the broker's own environment in /proc) in the way of every kind of import, and expect the build to fail without a byte of them in the output.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { createDeployer, bundleApp } from '../src/celld.js'

const here = new URL('.', import.meta.url).pathname
// The esbuild the repository already has (the image installs its own at ESBUILD_MODULE).
const esbuildModule = process.env.ESBUILD_MODULE ?? join(here, '../../node_modules/.pnpm', readdirSync(join(here, '../../node_modules/.pnpm')).filter((n) => /^esbuild@\d/.test(n)).sort().at(-1), 'node_modules/esbuild/lib/main.js')
const MARKER = 'OUTSIDE_FILE_MARKER_9f31'

let outer, app
const put = (rel, text) => {
	mkdirSync(join(app, rel, '..'), { recursive: true })
	writeFileSync(join(app, rel), text)
}
const build = (main = 'index.js') => bundleApp(app, main, undefined, { esbuildModule, timeoutMs: 20_000 })
const refused = async (why) => {
	await assert.rejects(build(), (e) => e.code === 'deploy_failed' && /outside the app directory|cannot be read|Could not resolve|No loader/.test(e.message) && !e.message.includes(MARKER), why)
	assert.equal(existsSync(join(app, '__pim_bundle.js')), false, `${why}: nothing was written`)
}

before(() => {
	assert.ok(existsSync(esbuildModule), `no esbuild at ${esbuildModule}`)
})

describe('the build resolves only inside the app directory', () => {
	const fresh = () => {
		outer = mkdtempSync(join(tmpdir(), 'iso-'))
		app = join(outer, 'app')
		mkdirSync(app)
		writeFileSync(join(outer, 'secret.json'), `{"v":"${MARKER}"}`)
		writeFileSync(join(outer, 'secret.js'), `export default "${MARKER}"`)
		mkdirSync(join(outer, 'node_modules/pkg'), { recursive: true })
		writeFileSync(join(outer, 'node_modules/pkg/index.js'), `export default "${MARKER}"`)
		writeFileSync(join(app, 'wrangler.jsonc'), '{ "name": "iso", "main": "index.js" }')
	}

	test('a relative import out of the directory, with a loadable extension, is refused', async () => {
		fresh()
		put('index.js', 'import s from "../secret.json"; export default { fetch: () => new Response(JSON.stringify(s)) }')
		await refused('../secret.json')
		put('index.js', 'import s from "../secret.js"; export default { fetch: () => new Response(s) }')
		await refused('../secret.js')
	})

	test('an absolute import is refused, whether the file is the broker\'s, another app\'s or the process environment', async () => {
		fresh()
		for (const path of [join(outer, 'secret.js'), '/proc/self/environ', '/proc/1/environ', '/etc/passwd', '/etc/hostname', join(here, '../src/config.js')]) {
			put('index.js', `import s from ${JSON.stringify(path)}; export default { fetch: () => new Response(String(s)) }`)
			await refused(path)
		}
	})

	test('a dynamic import and a require are resolved the same way', async () => {
		fresh()
		put('index.js', 'export default { async fetch() { return new Response((await import("../secret.js")).default) } }')
		await refused('dynamic import')
		put('index.js', 'import legacy from "./legacy.cjs"; export default { fetch: () => new Response(legacy) }')
		put('legacy.cjs', 'module.exports = require("../secret.js").default')
		await refused('require')
	})

	test('a package that only a node_modules above the directory has is not found', async () => {
		fresh()
		put('index.js', 'import pkg from "pkg"; export default { fetch: () => new Response(pkg) }')
		await refused('a package from outside')
	})

	test('a link inside the directory that points out of it is refused', async () => {
		fresh()
		symlinkSync(join(outer, 'secret.js'), join(app, 'link.js'))
		put('index.js', 'import s from "./link.js"; export default { fetch: () => new Response(s) }')
		await refused('a symbolic link')
	})

	test('the app\'s tsconfig plays no part: its paths and extends are not followed', async () => {
		fresh()
		put('real.js', 'export default "real"')
		put('tsconfig.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "alias": ["./real.js"], "stolen": ["../secret.js"] } } }')
		put('index.js', 'import a from "alias"; export default { fetch: () => new Response(a) }')
		await refused('a tsconfig path alias')
		put('tsconfig.json', `{ "extends": ${JSON.stringify(join(outer, 'secret.json'))} }`)
		put('index.js', 'export default { fetch: () => new Response("ok") }')
		await build()
		assert.doesNotMatch(readFileSync(join(app, '__pim_bundle.js'), 'utf8'), new RegExp(MARKER))
	})

	test('an app that stays inside builds to one file that imports nothing of its own, with Node and Cloudflare modules left to the runtime', async () => {
		fresh()
		put('lib/util.js', 'export const greet = (n) => `hello ${n}`')
		put('lib/index.js', 'export * from "./util"')
		put('index.js', 'import { greet } from "./lib"; import { Buffer } from "node:buffer"; import { DurableObject } from "cloudflare:workers"; export class Room extends DurableObject {} export default { fetch: () => new Response(greet(Buffer.from("x").toString()) + VERSION) }')
		await bundleApp(app, 'index.js', { VERSION: '"-v1"' }, { esbuildModule, timeoutMs: 20_000 })
		const out = readFileSync(join(app, '__pim_bundle.js'), 'utf8')
		assert.match(out, /hello /)
		assert.match(out, /"-v1"/)
		assert.match(out, /from "node:buffer"/)
		assert.match(out, /from "cloudflare:workers"/)
		assert.match(out, /export \{[^}]*Room[^}]*\}/, 'a Durable Object class stays an export')
		assert.doesNotMatch(out, /from "\.|from "\//, 'no import of a file is left')
	})

	test('the build step holds none of the broker\'s environment', async () => {
		fresh()
		process.env.AWS_SECRET_ACCESS_KEY = MARKER
		try {
			put('index.js', 'import s from "/proc/self/environ"; export default s')
			await refused('/proc/self/environ with the secret in the broker')
		} finally {
			delete process.env.AWS_SECRET_ACCESS_KEY
		}
	})
})

describe('the deployer hands celld one bundle', () => {
	test('celld is run on a copy whose main is the bundle, the source is left as it was, and a refused build never reaches celld', async () => {
		const outer = mkdtempSync(join(tmpdir(), 'dep-'))
		const dir = join(outer, 'src')
		mkdirSync(dir)
		writeFileSync(join(dir, 'wrangler.jsonc'), '{ // c\n "name": "w", "main": "index.js", "define": { "X": "1" }, "vars": { "a": "b" } }')
		writeFileSync(join(dir, 'index.js'), 'import s from "../secret.js"; export default s')
		writeFileSync(join(outer, 'secret.js'), `export default "${MARKER}"`)
		const seen = join(outer, 'seen')
		const fake = join(outer, 'celld')
		writeFileSync(fake, `#!/bin/sh\necho "$2" >> ${seen}\ncat "$2/wrangler.jsonc" >> ${seen}; echo >> ${seen}\nls "$2" >> ${seen}\necho '{"worker":"w","version":"v1"}'\n`)
		;(await import('node:fs')).chmodSync(fake, 0o755)
		const celld = { bin: fake, bucket: 'b', endpoint: 'http://s3', region: 'r', accessKey: 'k', secretKey: 's', timeoutMs: 5000, esbuildModule, bundleTimeoutMs: 20_000 }
		await assert.rejects(createDeployer(celld)(dir), (e) => e.code === 'deploy_failed' && /outside the app directory/.test(e.message))
		assert.equal(existsSync(seen), false, 'celld was not run')
		writeFileSync(join(dir, 'index.js'), 'export default { fetch: () => new Response(X) }')
		assert.deepEqual(await createDeployer(celld)(dir), { worker: 'w', version: 'v1' })
		const said = readFileSync(seen, 'utf8')
		assert.match(said, /src\.build/)
		assert.match(said, /"main":"__pim_bundle\.js"/)
		assert.doesNotMatch(said, /"define"/)
		assert.match(said, /"vars":\{"a":"b"\}/)
		assert.deepEqual(readdirSync(dir).sort(), ['index.js', 'wrangler.jsonc'], 'the kept source is untouched')
		assert.equal(existsSync(`${dir}.build`), false, 'the copy is removed')
	})
})
