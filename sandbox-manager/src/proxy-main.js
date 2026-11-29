import { createProxy } from './proxy.js'

const token = process.env.PROXY_ADMIN_TOKEN
if (!token) {
	console.error('PROXY_ADMIN_TOKEN is required')
	process.exit(1)
}
// Node, as a container's PID 1, would otherwise ignore SIGTERM until Docker kills it after the stop timeout.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0))
const { proxy, admin } = createProxy({ adminToken: token, signingKey: process.env.EGRESS_SIGNING_KEY ?? '', internal: (process.env.EGRESS_INTERNAL_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean) })
// PROXY_HOST and PROXY_ADMIN_HOST say which address each listens on: the opensandbox profile runs the proxy in the host's network namespace, bound to its workspaces' gateway, with the admin port on loopback.
proxy.listen(Number(process.env.PROXY_PORT ?? 3128), process.env.PROXY_HOST ?? '0.0.0.0')
admin.listen(Number(process.env.PROXY_ADMIN_PORT ?? 3129), process.env.PROXY_ADMIN_HOST ?? '0.0.0.0')
console.log('egress-proxy listening')
