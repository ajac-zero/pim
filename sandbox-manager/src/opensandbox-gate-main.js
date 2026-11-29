import { createGate } from './opensandbox-gate.js'

const need = (name) => process.env[name] || (console.error(`${name} is required`), process.exit(1))
// Node, as a container's PID 1, would otherwise ignore SIGTERM until Docker kills it after the stop timeout.
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0))
const { server } = createGate({
	upstream: need('GATE_UPSTREAM'),
	serverKey: need('GATE_SERVER_KEY'),
	gateKey: need('GATE_KEY'),
	limit: Number(need('GATE_MAX_WORKSPACES')),
	images: need('GATE_ALLOWED_IMAGES').split(',').map((i) => i.trim()).filter(Boolean),
	proxyUrl: need('GATE_PROXY_URL'),
	...(process.env.GATE_MAX_MEM_MIB && { maxMemMiB: Number(process.env.GATE_MAX_MEM_MIB) }),
	...(process.env.GATE_MAX_DISK_MIB && { maxDiskMiB: Number(process.env.GATE_MAX_DISK_MIB) }),
})
server.listen(Number(process.env.GATE_PORT ?? 8090), need('GATE_HOST'))
console.log('opensandbox-gate listening')
