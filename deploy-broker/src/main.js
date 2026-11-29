import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { createArtifacts } from './artifacts.js'
import { boot } from './boot.js'
import { createBroker } from './broker.js'
import { createCelld } from './celld.js'
import { loadConfig } from './config.js'
import { gateIdentity } from './gate.js'
import { createHost } from './host.js'
import { openStore } from './store.js'

let config
try {
	config = loadConfig()
} catch (e) {
	console.error(e.message)
	process.exit(1)
}
const store = openStore(config.dataDir)
const celld = createCelld(config.celld)
const artifacts = createArtifacts({ celld, config })
const readiness = { ready: false, code: 'starting', reason: 'The deploy broker is starting; try again in a moment' }
const cli = process.env.DEPLOY_CLI || fileURLToPath(new URL('../pim-deploy.ts', import.meta.url))
const broker = createBroker({ config, identify: gateIdentity(config), store, artifacts, cli, readiness })
const starting = boot({ store, artifacts, host: createHost({ celld, config }), config, readiness, audit: (entry) => store.audit(entry) })
const server = createServer((req, res) => void broker(req, res))
server.listen(config.port, () => {
	console.log(`deploy broker on :${config.port}, ${config.base ? `serving apps at <name>.${config.base.host}` : 'with no deploy domain'}`)
	void starting.start()
})
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => (starting.stop(), server.close(() => process.exit(0)), server.closeIdleConnections()))
