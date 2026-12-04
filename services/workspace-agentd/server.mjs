#!/usr/bin/env node
import { timingSafeEqual, createHash } from 'node:crypto'
import { createReadStream, mkdirSync, promises as fs } from 'node:fs'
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
	if (config.sessionsRoot) {
		await fs.mkdir(config.sessionsRoot, { recursive: true })
		sessionsRoot = await fs.realpath(config.sessionsRoot)
	}
	const resolver = await makeResolver(config.root ?? '/workspace')
	// The running execs of each session, by session id, so deleting a session ends only its own.
	const sessionRuns = new Map()
	const deleting = new Set()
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
	const sessionRecord = async (id) => {
		const root = sessionDir(id)
		const st = await fs.lstat(root).catch(() => null)
		if (!st?.isDirectory()) return null
		return { sessionId: id, root, createdAt: Math.round(st.birthtimeMs || st.ctimeMs) }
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
				if (record) out.push(record)
			}
			return sendJson(res, 200, out.sort((a, b) => a.sessionId.localeCompare(b.sessionId)))
		}
		const dir = sessionDir(id)
		if (action === undefined) {
			if (method === 'POST') {
				await fs.mkdir(path.join(dir, '.tmp'), { recursive: true })
				return sendJson(res, 200, await sessionRecord(id))
			}
			if (method === 'DELETE') {
				deleting.add(id)
				try {
					const runs = [...(sessionRuns.get(id) ?? [])]
					for (const run of runs) run.killNow()
					await Promise.race([Promise.all(runs.map((run) => run.exited)), new Promise((resolve) => setTimeout(resolve, 5000))])
					await fs.rm(dir, { recursive: true, force: true })
				} finally {
					deleting.delete(id)
				}
				return sendJson(res, 200, { ok: true })
			}
			throw new HttpError(405, 'method_not_allowed', `no route ${method} ${url.pathname}`)
		}
		const record = deleting.has(id) ? null : await sessionRecord(id)
		if (!record) throw new HttpError(404, 'session_not_found', `no such session: ${id}`)
		const session = await makeResolver(dir, { virtualRoot: VIRTUAL_ROOT })
		const route = `${method} /${action}`
		if (route === 'GET /status') return status(res, session.root, url.searchParams.get('quick') === '1', { sessionId: id, root: session.root })
		if (route === 'POST /exec') {
			const spec = parseExec(await readJson(req, maxBodyBytes))
			const cwd = await files.guard(spec.cwd ?? '.', async () => {
				const real = await session.follow(spec.cwd ?? '.')
				if (!(await fs.stat(real)).isDirectory()) throw new HttpError(400, 'not_a_directory', 'cwd is not a directory')
				return real
			})
			const runs = sessionRuns.get(id) ?? sessionRuns.set(id, new Set()).get(id)
			return runExec(spec, cwd, res, {
				baseEnv: { ...baseEnv, ...sessionEnv(session.root) },
				maxOutputBytes,
				onStart: (run) => {
					activeExecs++
					runs.add(run)
				},
				onEnd: (run) => {
					activeExecs--
					runs.delete(run)
					if (runs.size === 0 && sessionRuns.get(id) === runs) sessionRuns.delete(id)
				},
				execs,
				detachMs,
			})
		}
		if (await fileRoute(route, session, req, res, url)) return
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

		const sm = sessionsRoot && /^\/sessions(?:\/([^/]+)(?:\/(status|exec|file|list|stat))?)?$/.exec(url.pathname)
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
