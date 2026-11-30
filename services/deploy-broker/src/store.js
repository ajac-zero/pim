// What the broker remembers, on its own volume: the registry of apps (state.json: each app's name, owner and deploy history, what the host Worker is, and the recent attempts the quotas count), and every request
// and what became of it (audit.jsonl, one JSON object a line, which also goes to the log). What an app is made of is not here: its bundle and files are in the fleet's bucket, which the registry and the
// bucket are backed up with, together. A state written before there were many apps (one holder, one list of deploys, their sources in bundles/) is read as `legacy`, to be migrated (`migrate.js`).
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const AUDIT_MAX_BYTES = 32 * 1024 * 1024
const HOUR = 3_600_000

export function openStore(dataDir, log = (line) => process.stdout.write(`${line}\n`)) {
	mkdirSync(dataDir, { recursive: true })
	const file = join(dataDir, 'state.json')
	let state = { version: 2, apps: {}, attempts: {}, recent: [], host: null, legacy: null }
	try {
		const read = JSON.parse(readFileSync(file, 'utf8'))
		if (read.version === 2) state = { ...state, ...read }
		else if (read.holder || (read.deploys ?? []).length) state.legacy = { holder: read.holder ?? null, deploys: read.deploys ?? [] }
	} catch {}
	const save = () => {
		writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
		renameSync(`${file}.tmp`, file)
	}
	const sum = (deploys) => deploys.reduce((n, d) => n + (d.bytes ?? 0), 0)
	return {
		get state() {
			return state
		},
		save,
		bundlesDir: join(dataDir, 'bundles'),
		bundleDir: (id) => join(dataDir, 'bundles', id),
		app: (name) => state.apps[name] ?? null,
		appsOf: (owner) => Object.entries(state.apps).filter(([, a]) => a.owner === owner).map(([name, a]) => ({ name, ...a })),
		count: () => Object.keys(state.apps).length,
		/** What is stored for a space's apps (deploys kept for a rollback included), or for all of them. */
		bytesOf: (owner) => Object.values(state.apps).filter((a) => a.owner === owner).reduce((n, a) => n + sum(a.deploys), 0),
		bytesTotal: () => Object.values(state.apps).reduce((n, a) => n + sum(a.deploys), 0),
		/** The attempts a space made in the last hour, oldest first, each with the app it was at. */
		attemptsOf(owner, now) {
			return (state.attempts[owner] = (state.attempts[owner] ?? []).filter((a) => now - a.t < HOUR))
		},
		attemptsTotal(now) {
			return (state.recent = state.recent.filter((t) => now - t < HOUR))
		},
		attempt(owner, app, now) {
			this.attemptsOf(owner, now).push({ t: now, app })
			this.attemptsTotal(now).push(now)
			save()
		},
		/** A deploy goes live as its app's current one (the app is made if it is new), and the oldest beyond `keep` are let go: they are returned. */
		live(name, owner, username, deploy, keep, now = Date.now()) {
			const app = (state.apps[name] ??= { owner, username, createdAt: new Date(now).toISOString(), deploys: [] })
			app.deploys.push(deploy)
			const dropped = app.deploys.splice(0, Math.max(0, app.deploys.length - keep))
			save()
			return dropped
		},
		/** A deploy that went live and could not be made current is taken back out (and the app with it, if it was new), and the deploys `live` let go are kept again: their objects are still in the bucket. */
		unlive(name, deploy, wasNew, dropped = []) {
			const app = state.apps[name]
			app.deploys = [...dropped, ...app.deploys.filter((d) => d.id !== deploy.id)]
			if (wasNew || !app.deploys.length) delete state.apps[name]
			save()
		},
		/** A rollback that could not be made current is undone: the deploy it removed is current again. */
		restore(name, deploy) {
			state.apps[name].deploys.push(deploy)
			save()
		},
		/** A rollback: the newest deploy of the app is no more, and the one before it is current again. Returns the one that went. */
		back(name) {
			const gone = state.apps[name].deploys.pop()
			save()
			return gone
		},
		/** Throws when the record cannot be written: a deploy that cannot be recorded does not start. */
		audit(entry) {
			const line = JSON.stringify({ at: new Date().toISOString(), ...entry })
			const path = join(dataDir, 'audit.jsonl')
			// Refusals of callers nobody knows are audited too, so the file is kept to a size: the older half is the one `.1` file.
			if (statSync(path, { throwIfNoEntry: false })?.size > AUDIT_MAX_BYTES) renameSync(path, `${path}.1`)
			appendFileSync(path, `${line}\n`, { mode: 0o600 })
			log(line)
		},
	}
}
