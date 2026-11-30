// The bundling step, run as a process of its own with no environment and no credential: `node bundle-child.js <app dir> <main file> [define JSON]`. It bundles the app with esbuild's API and writes
// `__pim_bundle.js` beside the source. The app's code is only read here, never run, but what it imports is the app's choice, so every import is resolved by esbuild's own resolver and then refused
// unless the file it names is inside the app directory: an import of the broker's files, `/proc/self/environ`, a path with `..`, or a package from a node_modules above the directory fails the build.
import { realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const [dir, main, defineJson] = process.argv.slice(2)
const { build } = await import(pathToFileURL(process.env.ESBUILD_MODULE).href)
const root = realpathSync(dir)
const inside = (path) => path === root || path.startsWith(root + sep)

const confine = {
	name: 'confine',
	setup(b) {
		b.onResolve({ filter: /.*/ }, async (args) => {
			// Our own call below, which is the default resolution.
			if (args.pluginData === 'confine') return undefined
			if (/^(node|cloudflare):/.test(args.path)) return { path: args.path, external: true }
			const found = await b.resolve(args.path, { kind: args.kind, importer: args.importer, namespace: args.namespace, resolveDir: args.resolveDir, pluginData: 'confine' })
			if (found.errors.length) return { errors: found.errors }
			if (found.external || found.namespace !== 'file') return found
			let real
			try {
				real = realpathSync(found.path)
			} catch {
				return { errors: [{ text: `${args.path} cannot be read` }] }
			}
			if (!inside(real)) return { errors: [{ text: `${args.path} is outside the app directory, so it is not bundled` }] }
			return found
		})
	},
}

try {
	const result = await build({
		entryPoints: [join(root, main)],
		absWorkingDir: root,
		bundle: true,
		write: false,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		conditions: ['workerd', 'worker', 'browser'],
		mainFields: ['browser', 'module', 'main'],
		// An app's own tsconfig could name files elsewhere (`extends`), and it plays no part in a Worker's build.
		tsconfigRaw: '{}',
		define: defineJson ? JSON.parse(defineJson) : {},
		logLevel: 'silent',
		plugins: [confine],
	})
	writeFileSync(join(root, '__pim_bundle.js'), result.outputFiles[0].contents, { mode: 0o600 })
} catch (e) {
	const messages = e.errors?.length ? e.errors.map((m) => `${m.location ? `${m.location.file}:${m.location.line}: ` : ''}${m.text}`) : [e.message]
	process.stderr.write(`esbuild failed:\n${messages.join('\n')}\n`)
	process.exit(1)
}
