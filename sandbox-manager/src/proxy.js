// A minimal CONNECT-allowlist proxy. Sessions live on an internal network whose only
// neighbour is this proxy. The allowlist is per source IP (the session container's address
// on the shared network), set by the manager through an authenticated admin endpoint.
// Only HTTPS tunnels (CONNECT to :443) are supported; plain http:// requests get 405, except to the operator's `internal` hosts (a stack's own front door, such as
// caddy:8088 on a machine with no public HTTPS address): those are forwarded, to a session whose allowlist names the host.
// Every refusal answers 403 with `x-pim-egress: denied`, so a 403 from Pim is told apart
// from one the destination sent.
import dns from 'node:dns/promises'
import http from 'node:http'
import net from 'node:net'
import { timingSafeEqual, createHash, createHmac } from 'node:crypto'

export function isBlockedIp(ip) {
	if (net.isIPv6(ip)) {
		const l = ip.toLowerCase()
		const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
		if (mapped) return isBlockedIp(mapped[1])
		return l === '::' || l === '::1' || /^f[cd]/.test(l) || /^fe[89ab]/.test(l)
	}
	const [a, b] = ip.split('.').map(Number)
	return (
		a === 0 || a === 10 || a === 127 || a >= 224 ||
		(a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
	)
}

export function hostAllowed(host, patterns) {
	return patterns.some((p) => (p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p))
}

const sha = (s) => createHash('sha256').update(s).digest()
export const tokenOk = (given, expected) => timingSafeEqual(sha(given ?? ''), sha(expected))

// A sandbox that cannot be told apart by its address (OpenSandbox's, which all share one network) carries its allowlist in its proxy
// credentials instead: `Proxy-Authorization: Basic base64("pim:<token>")` with token `<base64url(JSON {sid, hosts})>.<base64url(HMAC-SHA256)>`,
// signed with the key the stack's coding service and this proxy share (`EGRESS_SIGNING_KEY`). A sandbox can read its own token but cannot make
// one with more hosts. The allowlist of a signed token wins over the one registered for the source address.
export const signAllowlist = (key, sid, hosts) => {
	const payload = Buffer.from(JSON.stringify({ sid, hosts })).toString('base64url')
	return `${payload}.${createHmac('sha256', key).update(payload).digest('base64url')}`
}
export function verifyAllowlist(key, token) {
	const [payload, mac, ...rest] = String(token ?? '').split('.')
	if (!key || !payload || !mac || rest.length) return null
	if (!timingSafeEqual(sha(mac), sha(createHmac('sha256', key).update(payload).digest('base64url')))) return null
	try {
		const { hosts } = JSON.parse(Buffer.from(payload, 'base64url').toString())
		return Array.isArray(hosts) && hosts.every((h) => typeof h === 'string') ? hosts : null
	} catch {
		return null
	}
}

// lookup and dial are injectable for tests.
export function createProxy({ adminToken, signingKey = '', internal = [], lookup = (h) => dns.lookup(h, { all: true }), dial = (addr, port) => net.connect(port, addr), forward = (options) => http.request(options) }) {
	const allow = new Map() // source ip -> string[]
	const clean = (a) => (a ?? '').replace(/^::ffff:/, '')
	// The hosts a client may reach: those its signed credentials carry, else those registered for its address. A credential that is present but wrong allows nothing.
	const allowedFor = (req, socket) => {
		const auth = /^Basic (.+)$/i.exec(req.headers['proxy-authorization'] ?? '')?.[1]
		if (auth === undefined) return allow.get(clean(socket.remoteAddress)) ?? []
		const [user, ...password] = Buffer.from(auth, 'base64').toString().split(':')
		return (user === 'pim' && verifyAllowlist(signingKey, password.join(':'))) || []
	}
	// Where signed credentials are expected, a request with none is challenged, not refused: libcurl as git uses it (`anyauth`) sends credentials only after a 407, and would never send them to a 403.
	const challenge = (req, socket) => signingKey !== '' && req.headers['proxy-authorization'] === undefined && !allow.has(clean(socket.remoteAddress))

	const internalHosts = new Set(internal.map((h) => h.toLowerCase()))
	const proxy = http.createServer(async (req, res) => {
		const refuse = (code, text) => res.writeHead(code, { 'content-type': 'text/plain', 'x-pim-egress': 'denied', ...(code === 407 && { 'proxy-authenticate': 'Basic realm="pim-egress"' }) }).end(text)
		let target
		try {
			target = new URL(req.url ?? '')
		} catch {
			return refuse(405, 'only CONNECT to :443 is supported\n')
		}
		const hostPort = `${target.hostname}:${target.port || 80}`.toLowerCase()
		if (target.protocol !== 'http:' || !internalHosts.has(hostPort)) return refuse(405, 'only CONNECT to :443 is supported\n')
		if (challenge(req, req.socket)) return refuse(407, 'Proxy Authentication Required')
		if (!hostAllowed(target.hostname.toLowerCase(), allowedFor(req, req.socket))) return refuse(403, 'Forbidden')
		const headers = { ...req.headers }
		for (const h of ['proxy-connection', 'proxy-authorization', 'connection']) delete headers[h]
		const up = forward({ host: target.hostname, port: Number(target.port || 80), method: req.method, path: target.pathname + target.search, headers })
		up.on('response', (r) => (res.writeHead(r.statusCode ?? 502, r.headers), r.pipe(res)))
		up.on('error', () => (res.headersSent ? res.destroy() : refuse(502, 'Bad Gateway')))
		req.pipe(up)
	})
	proxy.on('connect', async (req, client, head) => {
		// Every refusal is marked as the proxy's, so a 403 from Pim is told apart from one the destination sent.
		const deny = (code, why) => client.end(`HTTP/1.1 ${code} ${why}\r\nx-pim-egress: denied\r\n${code === 407 ? 'proxy-authenticate: Basic realm="pim-egress"\r\n' : ''}connection: close\r\n\r\n`)
		client.on('error', () => {})
		try {
			const m = /^([^:\[\]]+):(\d+)$/.exec(req.url ?? '')
			if (!m) return deny(403, 'Forbidden') // also rejects bracketed IPv6 literals
			const host = m[1].toLowerCase()
			if (m[2] !== '443' || net.isIP(host) || host === 'localhost') return deny(403, 'Forbidden')
			if (challenge(req, client)) return deny(407, 'Proxy Authentication Required')
			if (!hostAllowed(host, allowedFor(req, client))) return deny(403, 'Forbidden')
			const addrs = (await lookup(host)).map((a) => a.address)
			// Dial the address we checked, so DNS cannot change its answer between check and connect.
			if (!addrs.length || addrs.some(isBlockedIp)) return deny(403, 'Forbidden')
			const upstream = dial(addrs[0], 443)
			upstream.on('error', () => client.destroy())
			client.on('close', () => upstream.destroy())
			upstream.once('connect', () => {
				client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
				if (head.length) upstream.write(head)
				upstream.pipe(client)
				client.pipe(upstream)
			})
		} catch {
			deny(502, 'Bad Gateway')
		}
	})

	const admin = http.createServer(async (req, res) => {
		const send = (c, o) => res.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(o ?? {}))
		if (!tokenOk(req.headers.authorization?.replace(/^Bearer /, ''), adminToken)) return send(401, { error: 'unauthorized' })
		const m = /^\/allow\/([0-9a-f.:]+)$/i.exec(req.url ?? '')
		if (!m) return send(404, { error: 'not found' })
		if (req.method === 'DELETE') return allow.delete(m[1]), send(200)
		if (req.method !== 'PUT') return send(405, { error: 'method not allowed' })
		const chunks = []
		for await (const c of req) chunks.push(c)
		try {
			const { hosts } = JSON.parse(Buffer.concat(chunks).toString())
			if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === 'string')) throw new Error()
			allow.set(m[1], hosts)
			send(200)
		} catch {
			send(400, { error: 'body must be {hosts: string[]}' })
		}
	})
	return { proxy, admin, allow }
}
