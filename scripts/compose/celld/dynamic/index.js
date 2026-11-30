// A Worker that runs code it is given at request time, as the agent-app deploy path will run an app's code: /ok runs a harmless tenant, /alloc a tenant that allocates without end.
// No limits and no globalOutbound are set on purpose: what stops the allocator is the container, not celld.
const TENANTS = {
	ok: `export default { fetch() { return new Response("tenant ok\\n"); } };`,
	alloc: `
		const held = [];
		export default {
			fetch() {
				for (;;) { const chunk = new Uint8Array(16 * 1024 * 1024); chunk.fill(1); held.push(chunk); }
			},
		};`,
};

export default {
	async fetch(request, env) {
		const name = new URL(request.url).pathname.slice(1);
		if (!(name in TENANTS)) return new Response("tenant-host\n");
		const worker = env.LOADER.get(`tenant-${name}`, () => ({ compatibilityDate: "2025-01-01", mainModule: "tenant.js", modules: { "tenant.js": TENANTS[name] } }));
		return worker.getEntrypoint().fetch(request);
	},
};
