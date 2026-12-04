// `pim_diagnostics(kind="services")` from a role with no route to the coding sandbox must ask Forge, not fetch the sandbox itself.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "@pim/app/app";
import { diagnose, probeSandbox } from "../src/compat/diagnostics.ts";
import { createHost, type Host } from "../src/host.ts";
import { sandboxDiagnosticsHandler } from "../src/roles.ts";

// Services that need no network: postgres is a stub, nothing else is configured.
const app = { db: { pool: {}, anonymous: async (work: (tx: { query(sql: string): Promise<unknown> }) => unknown) => work({ query: async () => ({ rows: [] }) }) } } as unknown as App;
const services = async (env: Record<string, string | undefined>) => (await diagnose(app, "owner", { kind: "services" }, env)) as { services: { service: string; status: string; logs?: string; error?: string }[]; failing: string[] };
const DEAD = "http://127.0.0.1:9"; // nothing listens: a direct fetch would fail

describe("probing the sandbox from the runner", () => {
	let forge: Server;
	let url: string;
	const seen: (string | string[] | undefined)[] = [];
	beforeAll(async () => {
		forge = createServer((req: IncomingMessage, res) => {
			seen.push(req.headers["x-pim-ingress-secret"]);
			if (req.url !== "/internal/diagnostics/sandbox") return void res.writeHead(404).end();
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ probe: { service: "coding_box", status: "ok", logs: "pim-coding-box", detail: { sessions: 3 } } }));
		});
		await new Promise<void>((r) => forge.listen(0, "127.0.0.1", r));
		url = `http://127.0.0.1:${(forge.address() as AddressInfo).port}`;
	});
	afterAll(() => new Promise<void>((r) => forge.close(() => r())));

	it("returns Forge's probe, sending the ingress secret, and does not reach the sandbox itself", async () => {
		const report = await services({ PIM_ROLE: "runner", PIM_CODING_BOX_URL: DEAD, PIM_FORGE_URL: `${url}/`, PIM_INGRESS_SECRET: "s3cret" });
		expect(report.services.find((s) => s.service === "coding_box")).toMatchObject({ status: "ok", detail: { sessions: 3 } });
		expect(seen.at(-1)).toBe("s3cret");
		expect(report.failing).toEqual([]);
	});

	it("reports a failure when Forge itself cannot be reached", async () => {
		const report = await services({ PIM_ROLE: "runner", PIM_CODING_BOX_URL: DEAD, PIM_FORGE_URL: DEAD });
		expect(report.failing).toEqual(["coding_box"]);
	});

	it("does not call the sandbox failed when the runner has no PIM_FORGE_URL", async () => {
		const report = await services({ PIM_ROLE: "runner", PIM_CODING_BOX_URL: DEAD });
		expect(report.services.find((s) => s.service === "coding_box")).toMatchObject({ status: "not_checked", logs: "pim-coding-box" });
		expect(report.failing).toEqual([]);
		const gateway = await services({ PIM_ROLE: "runner", PIM_OPENSHELL_GATEWAY: DEAD });
		expect(gateway.services.find((s) => s.service === "openshell")).toMatchObject({ status: "not_checked", logs: "openshell-gateway" });
		expect(gateway.failing).toEqual([]);
	});

	it("reports nothing configured when the runner has no sandbox at all", async () => {
		const report = await services({ PIM_ROLE: "runner", PIM_FORGE_URL: url });
		expect(report.services.find((s) => s.service === "openshell")).toMatchObject({ status: "not_configured" });
	});

	it("still probes directly from a role that reaches the sandbox", async () => {
		const report = await services({ PIM_ROLE: "forge", PIM_CODING_BOX_URL: DEAD, PIM_FORGE_URL: url });
		expect(report.failing).toEqual(["coding_box"]);
	});
});

describe("Forge's GET /internal/diagnostics/sandbox", () => {
	let host: Host;
	beforeAll(async () => {
		host = await createHost({ port: 0, metricsPort: 0, ingressSecret: "right", metricsHost: "127.0.0.1" });
		host.handle(sandboxDiagnosticsHandler({}));
	});
	afterAll(() => host.close());
	const get = (headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${host.port}/internal/diagnostics/sandbox`, { headers });

	it("answers with the probe when the ingress secret is right", async () => {
		const res = await get({ "x-pim-ingress-secret": "right" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ probe: await probeSandbox({}) });
	});

	it("refuses a missing or wrong ingress secret", async () => {
		expect((await get()).status).toBe(403);
		expect((await get({ "x-pim-ingress-secret": "wrong" })).status).toBe(403);
	});
});
