#!/usr/bin/env node
import { timingSafeEqual, createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, promises as fs } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpError } from './errors.mjs'
import { attach, EXEC_ID, runExec, parseExec } from './exec.mjs'
import * as files from './files.mjs'
import { makeResolver } from './paths.mjs'

export const VERSION = '0.2.0'
const MiB = 1024 * 1024
// A session's id names its directory under the sessions root.
export const SESSION_ID = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
// What a session's paths may call its root, as in the single-workspace layout.
const VIRTUAL_ROOT = '/workspace'

const sha = (s) => createHash('sha256').update(s).digest()

function sendJson(res, status, body) {
	const data = JSON.stringify(body)
	res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) })
	res.end(data)
}

async function readJson(req, maxBytes) {
	const chunks = []
	let size = 0
	for await (const chunk of req) {
		size += chunk.length
		if (size > maxBytes) throw new HttpError(413, 'body_too_large', `body exceeds ${maxBytes} bytes`)
		chunks.push(chunk)
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'))
	} catch {
		throw new HttpError(400, 'bad_request', 'body must be JSON')
	}
}

function parseMode(value) {
	if (value === null) return 0o644
	if (!/^[0-7]{3,4}$/.test(value)) throw new HttpError(400, 'bad_request', 'mode must be octal, such as 0644')
	return Number.parseInt(value, 8)
}

// Builds the HTTP server. `config` is { token, root, sessionsRoot, maxOutputBytes, maxBodyBytes, detachGraceMs }. With
// `sessionsRoot`, agentd also serves sessions: one directory of its own under it for each (see README).
export async function createAgentd(config) {
	if (!config.token) throw new Error('AGENTD_TOKEN is required')
	let sessionsRoot = null
	let sessionsMetaRoot = null
	if (config.sessionsRoot) {
		await fs.mkdir(config.sessionsRoot, { recursive: true })
		sessionsRoot = await fs.realpath(config.sessionsRoot)
		sessionsMetaRoot = path.join(sessionsRoot, '.pim-session-meta')
		await fs.mkdir(sessionsMetaRoot, { recursive: true })
	}
	const resolver = await makeResolver(config.root ?? '/workspace')
	// The running execs, live subreapers (holding reparented background descendants), in-flight file writes, active quiesce freezes, and per-session lifecycle locks.
	const sessionRuns = new Map()
	const sessionReapers = new Map()
	const sessionWrites = new Map()
	const sessionFrozen = new Map()
	const sessionLocks = new Map()
	const deleting = new Set()
	const procRoot = config.procRoot ?? '/proc'
	const testHooks = config._testHooks ?? null
	const detectTini = () => {
		if (config.tiniPath === false) return null
		if (typeof config.tiniPath === 'string') return existsSync(config.tiniPath) ? config.tiniPath : null
		for (const candidate of ['/usr/bin/tini', '/bin/tini', '/usr/local/bin/tini']) {
			if (existsSync(candidate)) return candidate
		}
		return null
	}
	const tiniPath = process.platform === 'linux' ? detectTini() : null

	// Strict per-session async mutex serializing create, quiesce, unfreeze, delete, and exclusive instanceId creation.
	const withSessionLock = async (id, fn) => {
		const prev = sessionLocks.get(id) ?? Promise.resolve()
		let release
		const next = new Promise((resolve) => (release = resolve))
		const tail = prev.then(() => next)
		sessionLocks.set(id, tail)
		await prev
		try {
			return await fn()
		} finally {
			release()
			if (sessionLocks.get(id) === tail) sessionLocks.delete(id)
		}
	}
	const maxOutputBytes = config.maxOutputBytes ?? 4 * MiB
	const maxBodyBytes = config.maxBodyBytes ?? 64 * MiB
	const tokenHash = sha(config.token)
	const startedAt = Date.now()
	// Commands never inherit the token, so it cannot end up in their output or logs.
	const { AGENTD_TOKEN: _, ...baseEnv } = process.env
	let activeExecs = 0
	// Execs started with an id, by id: running ones, and finished ones for a while (see exec.mjs).
	const execs = new Map()
	const detachMs = config.detachGraceMs ?? 10 * 60_000

	// The status of the tree under `res`'s resolver; `quick` leaves out its size, which walks every file.
	async function status(res, rootDir, quick, extra = {}) {
		const fsStat = await fs.statfs(rootDir)
		const total = fsStat.blocks * fsStat.bsize
		return sendJson(res, 200, {
			diskUsedBytes: total - fsStat.bfree * fsStat.bsize,
			diskFreeBytes: fsStat.bavail * fsStat.bsize,
			rootBytes: quick ? 0 : await files.treeBytes(rootDir),
			activeExecs,
			uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
			...extra,
		})
	}

	// The file routes, over `resolver`'s root: the whole workspace's, or one session's.
	async function fileRoute(route, resolver, req, res, url) {
		const p = url.searchParams.get('path')
		const needPath = () => {
			if (p === null) throw new HttpError(400, 'bad_request', 'path is required')
			return p
		}
		switch (route) {
			case 'GET /file': {
				const { file, size } = await files.openRead(resolver, needPath())
				res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size })
				const stream = createReadStream(file)
				stream.on('error', () => res.destroy())
				stream.pipe(res)
				return true
			}
			case 'PUT /file': {
				const mode = parseMode(url.searchParams.get('mode'))
				const declared = Number(req.headers['content-length'])
				if (declared > maxBodyBytes) throw new HttpError(413, 'body_too_large', `body exceeds ${maxBodyBytes} bytes`)
				const { size } = await files.write(resolver, needPath(), mode, req, maxBodyBytes)
				sendJson(res, 200, { ok: true, size })
				return true
			}
			case 'DELETE /file':
				await files.remove(resolver, needPath(), url.searchParams.get('recursive') === '1')
				sendJson(res, 200, { ok: true })
				return true
			case 'GET /list':
				sendJson(res, 200, await files.list(resolver, needPath()))
				return true
			case 'GET /stat':
				sendJson(res, 200, await files.stat(resolver, needPath()))
				return true
		}
		return false
	}

	const sessionDir = (id) => {
		if (!SESSION_ID.test(id)) throw new HttpError(400, 'bad_session_id', 'a session id is 1 to 63 lowercase letters, digits or -, starting and ending with a letter or digit')
		return path.join(sessionsRoot, id)
	}
	const bootId = randomUUID()
	const sessionMetaFile = (id) => path.join(sessionsMetaRoot, `${id}.json`)
	const readSessionMeta = async (id) => {
		try {
			const meta = JSON.parse(await fs.readFile(sessionMetaFile(id), 'utf8'))
			if (typeof meta?.instanceId !== 'string') return null
			return {
				instanceId: meta.instanceId,
				bootId: typeof meta.bootId === 'string' ? meta.bootId : null,
				createdAt: Number(meta.createdAt ?? 0),
			}
		} catch {
			return null
		}
	}
	const ensureSessionInstanceId = async (id, ownedByCurrentBoot = false) => {
		const existing = await readSessionMeta(id)
		if (existing) return existing.instanceId
		const instanceId = randomUUID()
		await fs.mkdir(sessionsMetaRoot, { recursive: true })
		try {
			// Exclusive creation (O_CREAT | O_EXCL) guarantees concurrent callers never observe two different instanceIds.
			// Only brand-new session directories created by this running agentd process receive `bootId`; preexisting directories get `bootId: null` so quiesce fails closed after restarts.
			await fs.writeFile(
				sessionMetaFile(id),
				JSON.stringify({ instanceId, bootId: ownedByCurrentBoot ? bootId : null, createdAt: Date.now() }),
				{ mode: 0o600, flag: 'wx' },
			)
			return instanceId
		} catch (err) {
			if (err?.code === 'EEXIST') {
				const winner = await readSessionMeta(id)
				if (winner) return winner.instanceId
			}
			throw err
		}
	}
	const sessionRecord = async (id, ownedByCurrentBoot = false) => {
		const root = sessionDir(id)
		const st = await fs.lstat(root).catch(() => null)
		if (!st?.isDirectory()) return null
		const instanceId = await ensureSessionInstanceId(id, ownedByCurrentBoot)
		return { sessionId: id, root, createdAt: Math.round(st.birthtimeMs || st.ctimeMs), instanceId }
	}
	const readProcComm = async (pidName) => {
		try {
			return (await fs.readFile(`${procRoot}/${pidName}/comm`, 'utf8')).trim().replace(/[^\w.-]/g, '_').slice(0, 32)
		} catch {
			return ''
		}
	}
	const inspectProcState = async (pidName) => {
		try {
			const stat = await fs.readFile(`${procRoot}/${pidName}/stat`, 'utf8')
			const rp = stat.lastIndexOf(')')
			if (rp < 0) return { gone: false, state: '?' }
			const state = stat.slice(rp + 2).split(' ')[0] || '?'
			return { gone: state === 'Z' || state === 'X', state }
		} catch (err) {
			if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return { gone: true, state: 'gone' }
			return { gone: false, state: `err:${err?.code ?? 'unknown'}` }
		}
	}
	// Positively proves whether an EACCES on /proc/<pid>/{cwd,environ,fd} came from a process exiting
	// through Linux do_exit() (exit_mm clears task->mm microseconds before EXIT_ZOMBIE, causing EACCES).
	// Never excuses a live PR_SET_DUMPABLE=0 process: live processes stay non-zombie and fail closed.
	const isExitingOrZombie = async (pidName) => {
		const first = await inspectProcState(pidName)
		if (first.gone) return first
		await new Promise((r) => setTimeout(r, 15))
		return inspectProcState(pidName)
	}
	// Fail-closed verification that ZERO live OS processes hold cwd, env, or open file descriptors rooted in `rootDir`.
	// Never returns 0 on non-Linux, missing subreaper, preexisting/post-restart sessions, /proc readdir failure, or live same-UID permission failures: throws 409 `quiesce_unverifiable` so callers retain the workspace.
	const verifyNoSessionProcesses = async (id, rootDir) => {
		if (process.platform !== 'linux' || !tiniPath) {
			throw new HttpError(409, 'quiesce_unverifiable', 'Safe workspace quiescence requires Linux with tini subreaper support; retaining workspace')
		}
		const meta = await readSessionMeta(id)
		if (!meta || meta.bootId !== bootId) {
			throw new HttpError(
				409,
				'quiesce_unverifiable',
				`Session ${id} predates current agentd process; cannot prove no untracked background writers survived restart; retaining workspace`,
			)
		}
		let entries
		try {
			entries = await fs.readdir(procRoot)
		} catch (err) {
			throw new HttpError(409, 'quiesce_unverifiable', `Cannot read ${procRoot} to verify process quiescence (${err?.code ?? err?.message}); retaining workspace`)
		}
		const liveReapers = sessionReapers.get(id)?.size ?? 0
		if (liveReapers > 0) return liveReapers
		const prefix = `${rootDir}${path.sep}`
		const homeMarker = `HOME=${rootDir}\0`
		const tmpMarker = `TMPDIR=${path.join(rootDir, '.tmp')}\0`
		const myUid = typeof process.getuid === 'function' ? process.getuid() : null
		const isGone = (err) => err?.code === 'ENOENT' || err?.code === 'ESRCH'
		let count = 0
		for (const name of entries) {
			if (!/^\d+$/.test(name)) continue
			const pid = Number(name)
			if (pid === process.pid) continue
			let st
			try {
				st = await fs.lstat(`${procRoot}/${name}`)
			} catch (err) {
				if (isGone(err)) continue
				const comm = await readProcComm(name)
				throw new HttpError(409, 'quiesce_unverifiable', `Cannot stat ${procRoot}/${name}${comm ? ` (${comm})` : ''} (${err?.code ?? err?.message}); refusing to assume quiescence`)
			}
			// Only processes owned by our own UID (or all when running as root) could be spawned by this agentd user.
			if (myUid !== null && myUid !== 0 && st.uid !== myUid) continue
			// Already-zombie/dead processes have destroyed mm/fs/files in kernel do_exit() and cannot execute or write.
			const initial = await inspectProcState(name)
			if (initial.gone) continue
			let matched = false
			let skipPid = false
			try {
				const cwd = await fs.readlink(`${procRoot}/${name}/cwd`)
				if (cwd === rootDir || cwd.startsWith(prefix)) matched = true
			} catch (err) {
				if (isGone(err)) continue
				if (err?.code === 'EACCES') {
					const check = await isExitingOrZombie(name)
					if (check.gone) continue
					const comm = await readProcComm(name)
					throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/cwd${comm ? ` (${comm})` : ''} state=${check.state} (${err.code}); refusing to assume quiescence`)
				}
				const comm = await readProcComm(name)
				throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/cwd${comm ? ` (${comm})` : ''} (${err?.code ?? err?.message}); refusing to assume quiescence`)
			}
			if (matched) {
				count++
				continue
			}
			try {
				const envBuf = await fs.readFile(`${procRoot}/${name}/environ`, 'utf8')
				if (envBuf.includes(homeMarker) || envBuf.includes(tmpMarker)) matched = true
			} catch (err) {
				if (isGone(err)) continue
				if (err?.code === 'EACCES') {
					const check = await isExitingOrZombie(name)
					if (check.gone) continue
					const comm = await readProcComm(name)
					throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/environ${comm ? ` (${comm})` : ''} state=${check.state} (${err.code}); refusing to assume quiescence`)
				}
				const comm = await readProcComm(name)
				throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/environ${comm ? ` (${comm})` : ''} (${err?.code ?? err?.message}); refusing to assume quiescence`)
			}
			if (matched) {
				count++
				continue
			}
			try {
				const fds = await fs.readdir(`${procRoot}/${name}/fd`)
				for (const fd of fds) {
					try {
						const target = await fs.readlink(`${procRoot}/${name}/fd/${fd}`)
						if (target === rootDir || target.startsWith(prefix)) {
							matched = true
							break
						}
					} catch (fdErr) {
						if (isGone(fdErr)) continue
						if (fdErr?.code === 'EACCES') {
							const check = await isExitingOrZombie(name)
							if (check.gone) {
								skipPid = true
								break
							}
							const comm = await readProcComm(name)
							throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/fd/${fd}${comm ? ` (${comm})` : ''} state=${check.state} (${fdErr.code}); refusing to assume quiescence`)
						}
						const comm = await readProcComm(name)
						throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/fd/${fd}${comm ? ` (${comm})` : ''} (${fdErr?.code ?? fdErr?.message}); refusing to assume quiescence`)
					}
				}
			} catch (err) {
				if (err instanceof HttpError) throw err
				if (isGone(err)) continue
				if (err?.code === 'EACCES') {
					const check = await isExitingOrZombie(name)
					if (check.gone) continue
					const comm = await readProcComm(name)
					throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/fd${comm ? ` (${comm})` : ''} state=${check.state} (${err.code}); refusing to assume quiescence`)
				}
				const comm = await readProcComm(name)
				throw new HttpError(409, 'quiesce_unverifiable', `Cannot inspect ${procRoot}/${name}/fd${comm ? ` (${comm})` : ''} (${err?.code ?? err?.message}); refusing to assume quiescence`)
			}
			if (skipPid) continue
			if (matched) count++
		}
		return count
	}

	// What an exec in a session starts with: its own home and temporary directory, over the container's shared caches.
	const sessionEnv = (root) => ({ HOME: root, TMPDIR: path.join(root, '.tmp'), GOTMPDIR: path.join(root, '.tmp'), MISE_TRUSTED_CONFIG_PATHS: root })

	async function handleSessions(req, res, url, id, action) {
		const method = req.method
		if (id === undefined) {
			if (method !== 'GET') throw new HttpError(405, 'method_not_allowed', `no route ${method} ${url.pathname}`)
			const out = []
			for (const entry of await fs.readdir(sessionsRoot, { withFileTypes: true })) {
				if (!entry.isDirectory() || !SESSION_ID.test(entry.name)) continue
				const record = await sessionRecord(entry.name)
				if (record) out.push({ sessionId: record.sessionId, root: record.root, createdAt: record.createdAt })
			}
			return sendJson(res, 200, out.sort((a, b) => a.sessionId.localeCompare(b.sessionId)))
		}
		const dir = sessionDir(id)
		if (action === undefined) {
			if (method === 'POST') {
				const record = await withSessionLock(id, async () => {
					if (sessionFrozen.has(id)) {
						throw new HttpError(409, 'session_frozen', `session ${id} is frozen for teardown`)
					}
					const existed = await fs.lstat(dir).then((st) => st.isDirectory(), () => false)
					await fs.mkdir(path.join(dir, '.tmp'), { recursive: true })
					if (!existed) {
						// Brand-new session gets a fresh unique instanceId owned by this running agentd bootId so stale teardown handles or post-restart sessions cannot bypass quiescence.
						await fs.rm(sessionMetaFile(id), { force: true }).catch(() => {})
					}
					return sessionRecord(id, !existed)
				})
				return sendJson(res, 200, record)
			}
			if (method === 'DELETE') {
				const safe = url.searchParams.get('safe') === '1'
				const force = url.searchParams.get('force') === '1'
				const quiesceToken = url.searchParams.get('quiesceToken')
				const wantedInstance = url.searchParams.get('instanceId')
				await withSessionLock(id, async () => {
					const existing = await sessionRecord(id)
					if (wantedInstance && existing && existing.instanceId !== wantedInstance) {
						throw new HttpError(409, 'session_instance_mismatch', `session ${id} belongs to a newer workspace instance`)
					}
					if (!safe && !force && sessionFrozen.has(id)) {
						throw new HttpError(409, 'session_frozen', `session ${id} is frozen for teardown; pass matching safe quiesceToken or explicit force=1`)
					}
					if (safe) {
						if (!existing) return
						const frozen = sessionFrozen.get(id)
						if (!frozen || !quiesceToken || frozen.token !== quiesceToken) {
							throw new HttpError(409, 'session_not_frozen', `safe deletion of session ${id} requires an active matching quiesce token`)
						}
						if (wantedInstance && frozen.instanceId !== wantedInstance) {
							throw new HttpError(409, 'session_instance_mismatch', `quiesce freeze for session ${id} does not match requested instanceId`)
						}
						if ((sessionRuns.get(id)?.size ?? 0) > 0 || (sessionWrites.get(id) ?? 0) > 0 || (sessionReapers.get(id)?.size ?? 0) > 0) {
							throw new HttpError(409, 'session_busy', `session ${id} has active commands, file writes, or background processes; refusing safe delete`)
						}
						if (testHooks?.beforeSafeDeleteRm) await testHooks.beforeSafeDeleteRm(id)
						const bg = await verifyNoSessionProcesses(id, existing.root)
						if (bg > 0 || (sessionRuns.get(id)?.size ?? 0) > 0 || (sessionWrites.get(id) ?? 0) > 0 || (sessionReapers.get(id)?.size ?? 0) > 0 || sessionFrozen.get(id)?.token !== quiesceToken) {
							throw new HttpError(409, 'session_busy', `session ${id} has ${bg} active background process(es) or lost freeze; refusing safe delete`)
						}
					}
					deleting.add(id)
					try {
						const runs = [...(sessionRuns.get(id) ?? [])]
						for (const run of runs) run.killNow()
						const reapers = [...(sessionReapers.get(id) ?? [])]
						for (const r of reapers) r.killAll()
						await Promise.race([Promise.all([...runs.map((run) => run.exited), ...reapers.map((r) => r.exited)]), new Promise((resolve) => setTimeout(resolve, 5000))])
						await fs.rm(dir, { recursive: true, force: true })
						await fs.rm(sessionMetaFile(id), { force: true }).catch(() => {})
						sessionFrozen.delete(id)
					} finally {
						deleting.delete(id)
					}
				})
				return sendJson(res, 200, { ok: true })
			}
			throw new HttpError(405, 'method_not_allowed', `no route ${method} ${url.pathname}`)
		}
		const record = deleting.has(id) ? null : await sessionRecord(id)
		if (!record) throw new HttpError(404, 'session_not_found', `no such session: ${id}`)
		const session = await makeResolver(dir, { virtualRoot: VIRTUAL_ROOT })
		const route = `${method} /${action}`
		if (route === 'GET /status') {
			return status(res, session.root, url.searchParams.get('quick') === '1', {
				sessionId: id,
				root: session.root,
				instanceId: record.instanceId,
				frozen: sessionFrozen.has(id),
				sessionActiveExecs: sessionRuns.get(id)?.size ?? 0,
				sessionActiveReapers: sessionReapers.get(id)?.size ?? 0,
				sessionActiveWrites: sessionWrites.get(id) ?? 0,
			})
		}
		if (route === 'POST /quiesce') {
			const result = await withSessionLock(id, async () => {
				const liveRecord = await sessionRecord(id)
				if (!liveRecord) throw new HttpError(404, 'session_not_found', `no such session: ${id}`)
				if (sessionFrozen.has(id)) throw new HttpError(409, 'session_frozen', `session ${id} is already frozen`)
				if ((sessionRuns.get(id)?.size ?? 0) > 0 || (sessionWrites.get(id) ?? 0) > 0 || (sessionReapers.get(id)?.size ?? 0) > 0) {
					throw new HttpError(409, 'session_busy', `session ${id} has active commands, file writes, or background processes`)
				}
				const token = randomUUID()
				sessionFrozen.set(id, { token, instanceId: liveRecord.instanceId, frozenAt: Date.now() })
				try {
					const bg = await verifyNoSessionProcesses(id, liveRecord.root)
					if (bg > 0 || (sessionRuns.get(id)?.size ?? 0) > 0 || (sessionWrites.get(id) ?? 0) > 0 || (sessionReapers.get(id)?.size ?? 0) > 0) {
						sessionFrozen.delete(id)
						throw new HttpError(409, 'session_busy', `session ${id} has ${bg} active background OS process(es)`)
					}
				} catch (err) {
					if (sessionFrozen.get(id)?.token === token) sessionFrozen.delete(id)
					throw err
				}
				return { ok: true, token, instanceId: liveRecord.instanceId }
			})
			return sendJson(res, 200, result)
		}
		if (route === 'POST /unfreeze') {
			const token = url.searchParams.get('token') ?? (typeof req.headers['x-pim-quiesce-token'] === 'string' ? req.headers['x-pim-quiesce-token'] : null)
			const wantedInstance = url.searchParams.get('instanceId')
			if (!token) throw new HttpError(400, 'bad_request', 'unfreeze requires a matching quiesce token')
			await withSessionLock(id, async () => {
				const frozen = sessionFrozen.get(id)
				if (!frozen) return
				if (frozen.token !== token) {
					throw new HttpError(409, 'session_freeze_mismatch', `unfreeze token does not match active freeze on session ${id}`)
				}
				if (wantedInstance && frozen.instanceId !== wantedInstance) {
					throw new HttpError(409, 'session_instance_mismatch', `unfreeze instanceId does not match active freeze on session ${id}`)
				}
				sessionFrozen.delete(id)
			})
			return sendJson(res, 200, { ok: true })
		}
		const quiesceHeader = typeof req.headers['x-pim-quiesce-token'] === 'string' ? req.headers['x-pim-quiesce-token'] : null
		const isMutatingRoute = route === 'POST /exec' || route === 'PUT /file' || route === 'DELETE /file'
		if (isMutatingRoute) {
			const frozen = sessionFrozen.get(id)
			if (frozen && quiesceHeader !== frozen.token) {
				throw new HttpError(409, 'session_frozen', `session ${id} is frozen for teardown`)
			}
		}
		if (route === 'POST /exec') {
			const spec = parseExec(await readJson(req, maxBodyBytes))
			const cwd = await files.guard(spec.cwd ?? '.', async () => {
				const real = await session.follow(spec.cwd ?? '.')
				if (!(await fs.stat(real)).isDirectory()) throw new HttpError(400, 'not_a_directory', 'cwd is not a directory')
				return real
			})
			// Re-check freeze after async body/path resolution so a freeze acquired mid-request still blocks non-token execs.
			const frozenNow = sessionFrozen.get(id)
			if (frozenNow && quiesceHeader !== frozenNow.token) {
				throw new HttpError(409, 'session_frozen', `session ${id} is frozen for teardown`)
			}
			const runs = sessionRuns.get(id) ?? sessionRuns.set(id, new Set()).get(id)
			const reapers = sessionReapers.get(id) ?? sessionReapers.set(id, new Set()).get(id)
			return runExec(spec, cwd, res, {
				baseEnv: { ...baseEnv, ...sessionEnv(session.root) },
				maxOutputBytes,
				tiniPath,
				procRoot,
				onStart: (run) => {
					activeExecs++
					runs.add(run)
				},
				onEnd: (run) => {
					activeExecs--
					runs.delete(run)
					if (runs.size === 0 && sessionRuns.get(id) === runs) sessionRuns.delete(id)
				},
				onReaperStart: (reaper) => {
					reapers.add(reaper)
				},
				onReaperEnd: (reaper) => {
					reapers.delete(reaper)
					if (reapers.size === 0 && sessionReapers.get(id) === reapers) sessionReapers.delete(id)
				},
				execs,
				detachMs,
			})
		}
		const isWriteFile = route === 'PUT /file' || route === 'DELETE /file'
		if (isWriteFile) sessionWrites.set(id, (sessionWrites.get(id) ?? 0) + 1)
		try {
			if (await fileRoute(route, session, req, res, url)) return
		} finally {
			if (isWriteFile) {
				const next = (sessionWrites.get(id) ?? 1) - 1
				if (next <= 0) sessionWrites.delete(id)
				else sessionWrites.set(id, next)
			}
		}
		throw new HttpError(404, 'not_found', `no route ${route}`)
	}

	async function handle(req, res) {
		const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
		if (!timingSafeEqual(sha(given), tokenHash)) throw new HttpError(401, 'unauthorized', 'missing or invalid bearer token')

		const url = new URL(req.url, 'http://agentd')
		const route = `${req.method} ${url.pathname}`

		const em = /^\/exec\/([^/]+)$/.exec(url.pathname)
		if (em) {
			const run = EXEC_ID.test(em[1]) && execs.get(em[1])
			if (!run) throw new HttpError(404, 'exec_not_found', 'no such exec, or it ended too long ago')
			if (req.method === 'GET') return attach(run, res, Number(url.searchParams.get('after') ?? 0))
			if (req.method === 'DELETE') {
				if (!run.finished) run.kill()
				return sendJson(res, 200, { ok: true })
			}
			throw new HttpError(405, 'method_not_allowed', `no route ${route}`)
		}

		const sm = sessionsRoot && /^\/sessions(?:\/([^/]+)(?:\/(status|exec|file|list|stat|quiesce|unfreeze))?)?$/.exec(url.pathname)
		if (sm) return handleSessions(req, res, url, sm[1], sm[2])

		switch (route) {
			case 'GET /health':
				return sendJson(res, 200, { ok: true, version: VERSION })
			case 'GET /status':
				return status(res, resolver.root, false)
			case 'POST /exec': {
				const spec = parseExec(await readJson(req, maxBodyBytes))
				const cwd = await files.guard(spec.cwd ?? '.', async () => {
					const dir = await resolver.follow(spec.cwd ?? '.')
					if (!(await fs.stat(dir)).isDirectory()) throw new HttpError(400, 'not_a_directory', 'cwd is not a directory')
					return dir
				})
				return runExec(spec, cwd, res, {
					baseEnv,
					maxOutputBytes,
					onStart: () => activeExecs++,
					onEnd: () => activeExecs--,
					execs,
					detachMs,
				})
			}
			default:
				if (await fileRoute(route, resolver, req, res, url)) return
				throw new HttpError(404, 'not_found', `no route ${route}`)
		}
	}

	const server = http.createServer(async (req, res) => {
		try {
			await handle(req, res)
		} catch (error) {
			const known = error instanceof HttpError
			if (!known) console.error('agentd: unexpected error:', error?.code ?? error?.name, error?.message)
			if (res.headersSent) return res.destroy()
			if (known && error.status === 413) res.setHeader('connection', 'close')
			sendJson(res, known ? error.status : 500, {
				error: known ? error.code : 'internal',
				message: known ? error.message : 'internal error',
			})
		}
	})
	server.requestTimeout = 0
	server.on('close', () => {
		for (const set of sessionReapers.values()) {
			for (const r of set) r.killAll?.()
		}
		sessionReapers.clear()
	})
	return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const env = process.env
	if (!env.AGENTD_TOKEN) {
		console.error('agentd: AGENTD_TOKEN is required')
		process.exit(1)
	}
	// The session's temp directory (TMPDIR, GOTMPDIR) is on the workspace volume: make sure it exists.
	for (const dir of new Set([env.TMPDIR, env.GOTMPDIR])) if (dir?.startsWith('/workspace/')) mkdirSync(dir, { recursive: true })
	// The global npm prefix of the coding-box image is on its data volume, which an older volume may not have it on.
	if (env.NPM_CONFIG_PREFIX?.startsWith('/data/')) mkdirSync(path.join(env.NPM_CONFIG_PREFIX, 'bin'), { recursive: true })
	const server = await createAgentd({
		token: env.AGENTD_TOKEN,
		root: env.AGENTD_ROOT || '/workspace',
		sessionsRoot: env.AGENTD_SESSIONS_ROOT || undefined,
		maxOutputBytes: env.AGENTD_MAX_OUTPUT_BYTES ? Number(env.AGENTD_MAX_OUTPUT_BYTES) : undefined,
		maxBodyBytes: env.AGENTD_MAX_BODY_BYTES ? Number(env.AGENTD_MAX_BODY_BYTES) : undefined,
		detachGraceMs: env.AGENTD_DETACH_GRACE_MS ? Number(env.AGENTD_DETACH_GRACE_MS) : undefined,
	})
	const port = Number(env.AGENTD_PORT || 8787)
	server.listen(port, '0.0.0.0', () => console.log(`agentd ${VERSION} listening on :${port}`))
	for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0))
}
