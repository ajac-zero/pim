// What the broker remembers, on its own volume: who holds the fleet and what is deployed (state.json), the source of the deploys a rollback can return to (bundles/), and every request and
// what became of it (audit.jsonl, one JSON object a line, which also goes to the log).
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

const AUDIT_MAX_BYTES = 32 * 1024 * 1024
const EMPTY = { holder: null, deploys: [], attempts: {} }

export function openStore(dataDir, log = (line) => process.stdout.write(`${line}\n`)) {
	mkdirSync(join(dataDir, 'bundles'), { recursive: true })
	const file = join(dataDir, 'state.json')
	let state
	try {
		state = { ...EMPTY, ...JSON.parse(readFileSync(file, 'utf8')) }
	} catch {
		state = structuredClone(EMPTY)
	}
	const save = () => {
		writeFileSync(`${file}.tmp`, JSON.stringify(state), { mode: 0o600 })
		renameSync(`${file}.tmp`, file)
	}
	return {
		get state() {
			return state
		},
		bundleDir: (id) => join(dataDir, 'bundles', id),
		save,
		/** The attempts one space made in the last hour, oldest first. */
		attempts(owner, now) {
			return (state.attempts[owner] = (state.attempts[owner] ?? []).filter((t) => now - t < 3_600_000))
		},
		attempt(owner, now) {
			this.attempts(owner, now).push(now)
			save()
		},
		/** A deploy went live: it holds the fleet, and the oldest beyond `keep` is let go. */
		async live(owner, deploy, keep) {
			state.holder = owner
			state.deploys.push(deploy)
			const dropped = state.deploys.splice(0, Math.max(0, state.deploys.length - keep))
			save()
			await Promise.all(dropped.map((d) => rm(join(dataDir, 'bundles', d.id), { recursive: true, force: true })))
		},
		/** A rollback: the newest deploy is no more, and the one before it is current again. */
		async back() {
			const gone = state.deploys.pop()
			save()
			if (gone) await rm(join(dataDir, 'bundles', gone.id), { recursive: true, force: true })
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
