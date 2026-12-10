import { describe, expect, it, vi } from "vitest";
import { builtInRoutes } from "@pim/app/gate";
import { Relay, type RelayBus, type RelayRequest } from "@pim/app/relay";
import { adminTools, needsApproval, type AdminToolsDeps } from "../src/admin-tools.ts";
import * as compat from "../src/compat/index.ts";

// Route selection needs no services: the selected handler reports its index.
describe("admin tool route selection", () => {
	const toolJson = async (name: string, args: Record<string, unknown>, extra: Partial<AdminToolsDeps> = {}, relay: Relay | undefined = undefined) => {
		const tools = adminTools({ ownerId: "o_admin", env: {},
			app: { ...(relay ? { relay } : {}), identity: { authz: { account: async () => ({ status: "active", role: "admin" }), enforce: async () => {} } }, db: { owner: async (_owner: string, work: any) => work({ query: async () => ({ rows: [] }) }) } } as never,
			principalOf: async () => ({ kind: "agent", agentId: "pim" } as never), chatOf: async () => null,
			runtime: { read: async () => ({ rows: [{ payload: { approved: true } }] }) } as never, ...extra });
		const result = await (tools.find((t) => t.name === name) as any).execute(args, { conversationId: 1, taskId: "selection", callId: "1" });
		return JSON.parse(result.output[0].text);
	};

	it("dispatches every advertised admin route with compat-first precedence", async () => {
		const routes = [...compat.webCompatRoutes, ...builtInRoutes];
		const stubs = routes.map((r, index) => ({ ...r, run: vi.fn(async () => ({ status: 200, body: { index } })) }));
		const factory = vi.spyOn(compat, "webCompatRoutesFor").mockReturnValue(stubs);
		try {
			for (const r of routes) {
				const path = r.pattern.source.replace(/^\^|\$$/g, "").replaceAll("([^/]+)", "test").replaceAll("\\/", "/");
				if (!path.startsWith("/api/admin/")) continue;
				const first = routes.findIndex((candidate) => candidate.method === r.method && candidate.pattern.test(path));
				const name = r.method === "GET" ? "admin_read" : needsApproval(r.method, path) ? "admin_write_approved" : "admin_write";
				expect(await toolJson(name, { method: r.method, path }), r.method + " " + path).toMatchObject({ status: 200, body: { index: first } });
			}
		} finally { factory.mockRestore(); }
	});

	it("forwards the tool environment to route factories", async () => {
		const factory = vi.spyOn(compat, "webCompatRoutesFor");
		const env = { PIM_RELEASE_TAG: "test-release" };
		try {
			await toolJson("admin_read", { path: "/api/admin/missing" }, { env });
			expect(factory).toHaveBeenCalledWith(env);
		} finally { factory.mockRestore(); }
	});

	it("reaches separately mounted Forge pool and coding access routes", async () => {
		const forge = { db: { query: async () => ({ rows: [] }) } } as unknown as AdminToolsDeps["forge"];
		expect(await toolJson("admin_read", { path: "/api/admin/coding/pools" }, { forge })).toMatchObject({ status: 200, body: { pools: [] } });
		expect(await toolJson("admin_read", { path: "/api/admin/coding-access" }, { forge })).toMatchObject({ status: 200, body: { pools: [] } });
	});

	it("dispatches approved pool writes through Forge", async () => {
		const upsertPool = vi.fn(async () => {});
		const forge = { db: { query: async () => ({ rows: [{ pool_id: "test", provider: "sandbox", size: 2, priority: 0, enabled: true, held: 0, waiting: 0, n: 0 }], rowCount: 1 }) }, scheduler: { upsertPool }, store: { emit: async () => {} } } as unknown as AdminToolsDeps["forge"];
		for (const method of ["POST", "PATCH", "DELETE"]) {
			const path = "/api/admin/coding/pools" + (method === "POST" ? "" : "/test");
			expect(await toolJson("admin_write_approved", { method, path, body: { id: "test", provider: "sandbox", size: 2 } }, { forge })).toMatchObject({ status: 200 });
		}
		expect(upsertPool).toHaveBeenCalledTimes(2);
	});

	it("requires approval for newly reachable sensitive writes", async () => {
		for (const [method, path] of [["PUT", "/api/admin/compute/quota"], ["PUT", "/api/admin/accounts/ada/compute-quota"], ["POST", "/api/admin/accounts/o_ada/status"], ["POST", "/api/admin/registration"], ["POST", "/api/admin/coding-grants"]]) {
			expect(needsApproval(method!, path!)).toBe(true);
		}
	});

	// A Runner's own Relay holds no socket: the computer is the Gate's, reached over the bus, as the computer tools do.
	it("reaches the admin's computer over the bus when this process holds no connection", async () => {
		const asked: RelayRequest[] = [];
		const bus = { request: async (_owner: string, request: RelayRequest) => {
			asked.push(request);
			return request.op === "info" ? { ok: true, result: { info: { protocol: 2 }, computerId: "pc_admin", incarnation: "inc-1" } } : { ok: true, result: { commands: ["ffmpeg"] } };
		} } as unknown as RelayBus;
		const relayDb = {
			anonymous: async (work: any) => work({ query: async () => ({ rows: [{ column_name: "is_legacy_default" }, { column_name: "machine" }] }) }),
			owner: async (_owner: string, work: any) => work({ query: async () => ({ rows: [{ id: "pc_admin", name: "My computer", last_seen_at: null, is_legacy_default: true, machine: "m1" }] }) }),
		};
		const relay = new Relay(relayDb as never);
		expect(await toolJson("admin_read", { path: "/api/admin/computer/host-commands" }, {}, relay)).toMatchObject({ status: 501 });
		expect(await toolJson("admin_read", { path: "/api/admin/computer/host-commands" }, { relay: async () => bus }, relay)).toMatchObject({ status: 200, body: { commands: ["ffmpeg"] } });
		expect(asked.map((r) => r.op)).toEqual(["info", "call"]);
		expect(await toolJson("admin_write_approved", { method: "DELETE", path: "/api/admin/computer/host-commands/ffmpeg" }, { relay: async () => ({ request: async () => { throw new Error("down"); } }) as never }, relay)).toMatchObject({ status: 501 });
	});
});
