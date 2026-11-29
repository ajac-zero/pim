import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createBroker } from './broker.js'
import { createDeployer } from './celld.js'
import { loadConfig } from './config.js'
import { gateIdentity } from './gate.js'
import { openStore } from './store.js'

let config
try {
	config = loadConfig()
} catch (e) {
	console.error(e.message)
	process.exit(1)
}
const store = openStore(config.dataDir)
const cli = process.env.DEPLOY_CLI || fileURLToPath(new URL('../pim-deploy.ts', import.meta.url))
const broker = createBroker({ config, identify: gateIdentity(config), deploy: createDeployer(config.celld), store, cli })
const server = createServer((req, res) => void broker(req, res))
// A deploy takes a while and a bundle is megabytes: the node defaults (5 minutes for a request) are not what bounds them, the broker's own limits are.
server.listen(config.port, () => console.log(`deploy broker on :${config.port}, ${config.publicUrl ? `serving ${config.publicUrl}` : 'with no deploy domain'}`))
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => (server.close(() => process.exit(0)), server.closeIdleConnections()))
