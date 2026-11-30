// A broker from before there were many apps held one app for the whole fleet: a holder and a list of deploys, with each deploy's source kept on the volume. It is carried over as one named app, with its history,
// when that loses nothing: the app's address becomes `<its name>.<deploy domain>`, and its history and owner are kept. An app that used KV or D1 is not carried over, because its data lives in celld's own
// namespaces and not in the shared host's: the broker then leaves it serving, refuses new deploys, and says why.
import { readdir, readFile, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { appNameProblem, checkConfig, Refusal } from './bundle.js'

async function filesOf(dir) {
	const out = []
	const walk = async (folder) => {
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const full = join(folder, entry.name)
			if (entry.isDirectory()) await walk(full)
			else if (entry.isFile()) out.push({ path: relative(dir, full), bytes: await readFile(full) })
		}
	}
	await walk(dir)
	return out
}

/** What becomes of the legacy state: `{ name, deploys: [{ deploy, files, parsed }] }`, or `{ blocked }` with why. */
export async function planLegacy(store) {
	const { legacy } = store.state
	const loaded = []
	for (const deploy of legacy.deploys) {
		let files
		try {
			files = await filesOf(store.bundleDir(deploy.id))
		} catch {
			return { blocked: `the source of its deploy ${deploy.id} is no longer on the volume` }
		}
		let parsed
		try {
			parsed = checkConfig(files)
		} catch (e) {
			return { blocked: `its deploy ${deploy.id} uses what a shared host cannot give an app (${e.message})` }
		}
		if (parsed.kv.length || parsed.d1.length) return { blocked: `its deploy ${deploy.id} uses KV or D1, whose data lives in celld's own namespaces and would not be there for an app of the shared host` }
		loaded.push({ deploy, files, parsed })
	}
	const name = loaded.at(-1).parsed.name
	if (appNameProblem(name)) return { blocked: `its name ${name} is not a name an app can have now` }
	return { name, deploys: loaded }
}

/** Builds each kept deploy as an app deploy of its own id, makes the newest current, and replaces the legacy state with the app. Nothing of the legacy state is touched until every deploy is in the bucket. */
export async function migrateLegacy({ store, artifacts, plan, now = Date.now }) {
	const { legacy } = store.state
	for (const { deploy, files, parsed } of plan.deploys) {
		const built = await artifacts.build(files, parsed)
		try {
			await artifacts.publish(plan.name, deploy.id, built)
		} finally {
			await built.cleanup()
		}
	}
	await artifacts.activate(plan.name, plan.deploys.at(-1).deploy.id)
	store.state.apps[plan.name] = { owner: legacy.holder, username: null, createdAt: new Date(now()).toISOString(), migrated: true, deploys: legacy.deploys.map((d) => ({ id: d.id, version: d.version, at: d.at, files: d.files, bytes: d.bytes, by: d.by })) }
	store.state.legacy = null
	store.save()
	await rm(store.bundlesDir, { recursive: true, force: true })
	return plan.name
}

export { Refusal }
