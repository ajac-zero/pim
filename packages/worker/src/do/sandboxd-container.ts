import { DurableObject } from "cloudflare:workers";
import type { WorkerEnv } from "../env.ts";

/** How long an idle sandboxd container runs before workerd puts it to sleep (5 minutes). */
export const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * One owner's sandboxd sidecar as a container-backed Durable Object (`sandboxd:<ownerId>`):
 * the Rust psychoscript sandbox (`services/sandboxd`, its image built from
 * `deploy/Dockerfile.sandboxd`) listening on port 8080, reached only through this object.
 * The container is airgapped (`enableInternet: false`, the `basic` class: 1/4 vCPU, 1 GiB
 * RAM, 4 GB disk) and puts itself to sleep after five idle minutes, so a deployment with no
 * codemode use runs no container at all. A running container keeps its current image until
 * it sleeps and restarts on the deployed `container.images.base`, which is how image updates
 * roll out without dropping in-flight REPL sessions. Every fetch is forwarded to port 8080,
 * WebSocket upgrades included: the Gate and the Runner reach the sidecar through the
 * `SANDBOXD` binding (`../codemode.ts`, and the chat REPL routes through it), never over
 * the public internet.
 */
export class SandboxdContainerDO extends DurableObject<WorkerEnv> {
	#starting: Promise<void> | undefined;

	constructor(ctx: WorkerDOState, env: WorkerEnv) {
		super(ctx, env);
		// A container left running by an earlier wake gets the inactivity timeout back before
		// the object serves, so an object that only wakes to be asked still sleeps on time.
		if (ctx.container?.running) {
			void ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(INACTIVITY_TIMEOUT_MS));
		}
	}

	async fetch(request: Request): Promise<Response> {
		// Concurrent callers share one startup and readiness wait; the slot frees when it
		// settles, so a later request after a failure (or a sleep) starts it again.
		this.#starting ??= this.startAndWaitForPort().finally(() => {
			this.#starting = undefined;
		});
		await this.#starting;
		const url = new URL(request.url);
		url.protocol = "http:";
		url.host = "container";
		const headers = new Headers(request.headers);
		headers.delete("host");
		const init: RequestInit = { method: request.method, headers, redirect: "manual" };
		if (request.body && request.method !== "GET" && request.method !== "HEAD") {
			init.body = request.body;
			(init as { duplex?: string }).duplex = "half";
		}
		return this.ctx.container!.getTcpPort(8080).fetch(new Request(url, init));
	}

	/** Starts the container when it is asleep, refreshes its inactivity timeout, and waits until sandboxd answers `/healthz`. */
	protected async startAndWaitForPort(): Promise<void> {
		const container = this.ctx.container;
		if (!container) throw new Error("Cloudflare Containers are not available to this object: bind SandboxdContainerDO with a containers block (see deploy/cloudflare/README.md).");
		if (!container.running) {
			await container.start({ image: container.images.base, instance: "basic", enableInternet: false });
		}
		await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
		const port = container.getTcpPort(8080);
		for (let attempt = 0; attempt < 100; attempt++) {
			try {
				const response = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(1000) });
				if (response.ok) return;
			} catch {
				// Still booting: the port refuses or times out until sandboxd listens.
			}
			if (attempt < 99) await new Promise((resolve) => setTimeout(resolve, 200));
		}
		throw new Error("The sandboxd container did not answer /healthz within about 20 seconds.");
	}
}
