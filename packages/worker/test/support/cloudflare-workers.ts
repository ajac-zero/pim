// The `cloudflare:workers` module as Vitest on Node sees it: just the base class the
// Durable Objects extend, holding the context and environment workerd hands them. The
// real module is workerd's own; this alias exists only so the classes load on Node.

export class DurableObject<Env = unknown> {
	readonly ctx: WorkerDOState;
	readonly env: Env;
	constructor(ctx: WorkerDOState, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
}
