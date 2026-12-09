// Runs a session command beneath `tini -s` (PR_SET_CHILD_SUBREAPER=1) so every descendant — even one that calls setsid, double-forks, runs `cd /`, clears its environment (`env -i`), and closes all file descriptors — is kernel-reparented to our parent `tini` process rather than PID 1.
// Streams ordered stdout/stderr/exit/close events over fd 4 so `agentd` finishes the HTTP response as soon as the command closes while this process and `tini` remain alive until every reparented background descendant exits.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const raw = fs.readFileSync(3, 'utf8')
try {
	fs.closeSync(3)
} catch {}
const spec = JSON.parse(raw)

const ctrlOut = fs.createWriteStream(null, { fd: 4, autoClose: false })
const send = (obj) => {
	if (!ctrlOut.writableEnded && !ctrlOut.destroyed) ctrlOut.write(`${JSON.stringify(obj)}\n`)
}

const procRoot = spec.procRoot || '/proc'
const tiniPid = process.ppid
const myPid = process.pid

// Tri-state sibling check: `'present'` (proven live reparented descendant), `'none'` (positively proven zero reparented descendants), or `'unknown'` (unreadable /proc or stat permission/parse error).
// NEVER returns `'none'` on error: on `'unknown'` the subreaper stays alive so kernel PR_SET_CHILD_SUBREAPER containment is never discarded during a transient /proc failure.
const checkReparentedSiblings = () => {
	if (tiniPid <= 1) return 'unknown'
	let entries
	try {
		entries = fs.readdirSync(procRoot)
	} catch {
		return 'unknown'
	}
	let sawUnknown = false
	for (const name of entries) {
		if (!/^\d+$/.test(name)) continue
		const pid = Number(name)
		if (pid === myPid || pid === tiniPid) continue
		let stat
		try {
			stat = fs.readFileSync(`${procRoot}/${name}/stat`, 'utf8')
		} catch (err) {
			if (err?.code === 'ENOENT' || err?.code === 'ESRCH') continue
			sawUnknown = true
			continue
		}
		const rp = stat.lastIndexOf(')')
		if (rp < 0) {
			sawUnknown = true
			continue
		}
		const fields = stat.slice(rp + 2).split(' ')
		const state = fields[0]
		const ppid = Number(fields[1])
		if (!state || !Number.isFinite(ppid)) {
			sawUnknown = true
			continue
		}
		if (ppid === tiniPid && state !== 'Z') return 'present'
	}
	return sawUnknown ? 'unknown' : 'none'
}

const child = spawn(spec.cmd[0], spec.cmd.slice(1), {
	cwd: spec.cwd,
	env: spec.env,
	detached: true,
	stdio: [spec.hasStdin ? 0 : 'ignore', 'pipe', 'pipe'],
})

child.once('error', (err) => {
	send({ type: 'spawn_failed', code: err?.code ?? null, message: err?.message ?? String(err) })
	ctrlOut.end(() => process.exit(1))
})

child.once('spawn', () => {
	send({ type: 'spawned', pid: child.pid })
})

const killGroup = (pid, sig) => {
	if (!pid) return
	try {
		process.kill(-pid, sig)
	} catch {}
}

let truncated = false
let bytes = 0
const maxOutputBytes = Number(spec.maxOutputBytes || 4 * 1024 * 1024)

const wire = (stream, type) => {
	const decoder = new StringDecoder('utf8')
	stream.on('data', (chunk) => {
		if (truncated) return
		let buf = chunk
		if (bytes + buf.length > maxOutputBytes) {
			buf = buf.subarray(0, maxOutputBytes - bytes)
			truncated = true
		}
		bytes += buf.length
		const data = decoder.write(buf)
		if (data) send({ type, data })
		if (truncated) {
			send({ type: 'truncated' })
			killGroup(child.pid, 'SIGTERM')
			try {
				child.stdout.destroy()
				child.stderr.destroy()
			} catch {}
			setTimeout(() => killGroup(child.pid, 'SIGKILL'), 200).unref()
		}
	})
	stream.on('end', () => {
		const rest = decoder.end()
		if (rest && !truncated) send({ type, data: rest })
	})
}

wire(child.stdout, 'stdout')
wire(child.stderr, 'stderr')

child.once('exit', () => {
	send({ type: 'exited' })
})

child.once('close', (code, signal) => {
	const status = checkReparentedSiblings()
	const hasBackground = status !== 'none'
	send({ type: 'close', code: code ?? null, signal: signal ?? null, hasBackground })
	ctrlOut.end(() => {
		try {
			fs.closeSync(4)
		} catch {}
		if (status === 'none') process.exit(0)
		const timer = setInterval(() => {
			if (checkReparentedSiblings() === 'none') {
				clearInterval(timer)
				process.exit(0)
			}
		}, 40)
	})
})
