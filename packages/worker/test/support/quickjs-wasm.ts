// The unit tests never execute the worker codemode sandbox (that runs only in the
// wrangler-built bundle under workerd, where Wrangler's CompiledWasm rule supplies
// the real module). This placeholder only lets Node load the import graph.
export default {};
