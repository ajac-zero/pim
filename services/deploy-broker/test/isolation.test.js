// What an app's source may reach while it is built. The build step has no credential, but the app's imports are the app's own choice, so these tests put real files outside the app directory (and
// the broker's own environment in /proc) in the way of every kind of import, and expect the build to fail without a byte of them in the output.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { createArtifacts } from '../src/artifacts.js'
import { checkConfig, unpack } from '../src/bundle.js'
import { bundleApp } from '../src/celld.js'
import { gzipSync } from 'node:zlib'

const here = new URL('.', import.meta.url).pathname
// The esbuild the repository already has (the image installs its own at ESBUILD_MODULE).
const esbuildModule = process.env.ESBUILD_MODULE ?? join(here, '../../../node_modules/.pnpm', readdirSync(join(here, '../../../node_modules/.pnpm')).filter((n) => /^esbuild@\d/.test(n)).sort().at(-1), 'node_modules/esbuild/lib/main.js')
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

describe('an app becomes the objects the host Worker reads', () => {
	const bundleOf = (files) => gzipSync(JSON.stringify({ files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text).toString('base64') })) }))
	const limits = { maxBundleBytes: 1 << 20, maxUnpackedBytes: 1 << 20, maxFiles: 100, maxAssets: 3, cpuMs: 1000, subRequests: 10 }
	const setup = () => {
		const puts = new Map()
		const celld = { esbuildModule, bundleTimeoutMs: 20_000, put: async (key, path) => puts.set(key, readFileSync(path, 'utf8')) }
		return { puts, artifacts: createArtifacts({ celld, config: { limits, celld } }) }
	}
	const files = (map) => unpack(bundleOf(map), limits)

	test('the bundle, the static files and the manifest of what it declared are written under the app and the deploy, and the version is of their content', async () => {
		const { puts, artifacts } = setup()
		const source = files({
			'wrangler.jsonc': '{ "name": "dash", "main": "src/index.js", "compatibility_date": "2026-02-02", "kv_namespaces": [{ "binding": "KV", "id": "cache" }], "d1_databases": [{ "binding": "DB", "database_name": "main" }], "vars": { "TITLE": "Sales" }, "assets": { "directory": "public" } }',
			'src/index.js': 'import { greet } from "./util.js"; export default { fetch: () => new Response(greet(TITLE)) }',
			'src/util.js': 'export const greet = (n) => `hello ${n}`',
			'public/index.html': '<h1>sales</h1>',
			'public/app/main.css': 'body {}',
		})
		const built = await artifacts.build(source, checkConfig(source))
		await artifacts.publish('dash', 'd_1', built)
		assert.deepEqual([...puts.keys()].sort(), ['dash/d_1/assets/app/main.css', 'dash/d_1/assets/index.html', 'dash/d_1/bundle.js', 'dash/d_1/manifest.json'])
		assert.match(puts.get('dash/d_1/bundle.js'), /hello /)
		assert.deepEqual(JSON.parse(puts.get('dash/d_1/manifest.json')), { compatibilityDate: '2026-02-02', main: true, kv: [{ binding: 'KV', namespace: 'cache' }], d1: [{ binding: 'DB', database: 'main' }], vars: { TITLE: 'Sales' }, assets: { '/index.html': { size: 14 }, '/app/main.css': { size: 7 } }, limits: { cpuMs: 1000, subRequests: 10 } })
		const again = await artifacts.build(source, checkConfig(source))
		assert.equal(again.version, built.version, 'the same app is the same version')
		await built.cleanup()
		await again.cleanup()
		const other = files({ 'wrangler.jsonc': '{ "name": "dash", "main": "index.js" }', 'index.js': 'export default {}' })
		const different = await artifacts.build(other, checkConfig(other))
		assert.notEqual(different.version, built.version)
		await different.cleanup()
	})

	test('static files alone are an app, and an app whose code reaches outside its directory is never written', async () => {
		const { puts, artifacts } = setup()
		const site = files({ 'wrangler.jsonc': '{ "name": "site", "assets": { "directory": "." } }', 'index.html': 'x' })
		const built = await artifacts.build(site, checkConfig(site))
		assert.equal(built.manifest.main, false)
		await artifacts.publish('site', 'd_1', built)
		assert.ok(puts.has('site/d_1/assets/index.html') && !puts.has('site/d_1/bundle.js'))
		await built.cleanup()
		puts.clear()
		const evil = files({ 'wrangler.jsonc': '{ "name": "evil", "main": "index.js" }', 'index.js': 'import s from "/proc/self/environ"; export default s' })
		await assert.rejects(artifacts.build(evil, checkConfig(evil)), (e) => e.code === 'deploy_failed' && /outside the app directory|Could not resolve|No loader/.test(e.message))
		assert.equal(puts.size, 0)
	})

	test('a static file whose name would not be its exact address, and too many of them, are refused', async () => {
		const { artifacts } = setup()
		const odd = files({ 'wrangler.jsonc': '{ "name": "odd", "assets": { "directory": "p" } }', 'p/a b.html': 'x' })
		await assert.rejects(artifacts.build(odd, checkConfig(odd)), (e) => e.code === 'bad_asset')
		const many = files({ 'wrangler.jsonc': '{ "name": "many", "assets": { "directory": "p" } }', 'p/1.txt': 'x', 'p/2.txt': 'x', 'p/3.txt': 'x', 'p/4.txt': 'x' })
		await assert.rejects(artifacts.build(many, checkConfig(many)), (e) => e.status === 413)
	})
})
