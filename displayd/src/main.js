// Transitional: the old path of displayd, kept for installed hosts only. A host installed before services/ existed has a
// systemd unit whose ExecStart is <checkout>/displayd/src/main.js; after its checkout moves to this layout, that path
// still starts displayd from its new place until `sudo services/displayd/install.sh` points the unit at services/.
// Removal criteria: docs/operations.md, "Transitional paths".
console.error('displayd: started through the transitional path displayd/src/main.js; run `sudo services/displayd/install.sh` to point its unit at services/')
await import('../../services/displayd/src/main.js')
