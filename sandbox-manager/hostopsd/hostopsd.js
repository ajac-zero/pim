// Transitional: the old path of the host operations daemon, kept for installed hosts only. A host installed before
// services/ existed has a systemd unit whose ExecStart is <checkout>/sandbox-manager/hostopsd/hostopsd.js; a deploy that
// moves its checkout to this layout restarts the daemon through that path. This runs the daemon from its new place and says so,
// so a host whose log still shows the line has not yet re-run `sudo services/sandbox-manager/hostopsd/install.sh`, which
// points the unit at the new path. Removal criteria: docs/operations.md, "Transitional paths".
import { main } from '../../services/sandbox-manager/hostopsd/hostopsd.js'

console.error('hostopsd: started through the transitional path sandbox-manager/hostopsd/hostopsd.js; run `sudo services/sandbox-manager/hostopsd/install.sh` to point its unit at services/')
main()
