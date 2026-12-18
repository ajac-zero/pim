import { describe, expect, it } from "vitest";
import { INACTIVITY_TIMEOUT_MS, SandboxdContainerDO } from "../src/do/sandboxd-container.ts";
import { FakeContainer, FakeDOContext } from "./support/fakes.ts";

/** A container object over a fake container, as the tests drive it. */
function containerOver(container: FakeContainer): SandboxdContainerDO {
	const ctx = new FakeDOContext();
	ctx.container = container;
	return new SandboxdContainerDO(ctx, {});
}

describe("SandboxdContainerDO", () => {
	it("the inactivity timeout is five minutes", () => {
		expect(INACTIVITY_TIMEOUT_MS).toBe(5 * 60 * 1000);
	});

	it("starts the container airgapped at basic size, arms the timeout, waits for /healthz, and forwards to port 8080", async () => {
		const container = new FakeContainer();
		container.port.healthzFailures = 2;
		container.port.responder = () => new Response("from sandboxd", { status: 201 });
		const object = containerOver(container);

		const response = await object.fetch(new Request("http://sandboxd/v1/ws", { headers: { Upgrade: "websocket" } }));

		expect(response.status).toBe(201);
		expect(await response.text()).toBe("from sandboxd");
		expect(container.starts).toEqual([{ image: "sandboxd-base-image", instance: "basic", enableInternet: false }]);
		expect(container.timeouts).toEqual([INACTIVITY_TIMEOUT_MS]);
		expect(container.ports).toContain(8080);
		const healthz = container.port.fetches.filter((call) => new URL(call.url).pathname === "/healthz");
		expect(healthz).toHaveLength(3);
		expect(healthz[0]!.url).toBe("http://container/healthz");
		const forwarded = container.port.fetches.at(-1)!.request!;
		expect(forwarded.url).toBe("http://container/v1/ws");
		expect(forwarded.headers.get("upgrade")).toBe("websocket");
		expect(forwarded.headers.get("host")).toBeNull();
	});

	it("forwards method, path, query and body, with the host header removed", async () => {
		const container = new FakeContainer();
		container.port.responder = async (request) => new Response(await request.text());
		const object = containerOver(container);

		const response = await object.fetch(
			new Request("http://sandboxd/status?verbose=1", { method: "POST", body: "hello sandboxd", headers: { host: "sandboxd" } }),
		);

		expect(await response.text()).toBe("hello sandboxd");
		const forwarded = container.port.fetches.at(-1)!.request!;
		expect(forwarded.method).toBe("POST");
		expect(forwarded.url).toBe("http://container/status?verbose=1");
		expect(forwarded.headers.get("host")).toBeNull();
	});

	it("deduplicates concurrent startup: one start, one readiness wait", async () => {
		const container = new FakeContainer();
		container.startDelayMs = 50;
		container.port.healthzFailures = 2;
		const object = containerOver(container);

		const [first, second] = await Promise.all([
			object.fetch(new Request("http://sandboxd/status")),
			object.fetch(new Request("http://sandboxd/status")),
		]);

		expect(first.status).toBe(200);
		expect(second.status).toBe(200);
		expect(container.starts).toHaveLength(1);
		expect(container.port.fetches.filter((call) => new URL(call.url).pathname === "/healthz")).toHaveLength(3);
	});

	it("a container already running keeps its image: no restart, timeout refreshed", async () => {
		const container = new FakeContainer();
		container.running = true;
		const object = containerOver(container);
		// The constructor arms the timeout on a running container before serving.
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(container.timeouts).toEqual([INACTIVITY_TIMEOUT_MS]);

		await object.fetch(new Request("http://sandboxd/healthz"));

		expect(container.starts).toEqual([]);
		expect(container.timeouts).toEqual([INACTIVITY_TIMEOUT_MS, INACTIVITY_TIMEOUT_MS]);
	});

	it("without the container API, fetch fails instead of pretending to serve", async () => {
		const object = new SandboxdContainerDO(new FakeDOContext(), {});
		await expect(object.fetch(new Request("http://sandboxd/healthz"))).rejects.toThrow(/Containers are not available/);
	});
});
