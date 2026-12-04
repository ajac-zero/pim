// A split-role runner asks Forge for `coding_inspect`'s diff and live tests; Forge answers behind the ingress secret.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ForgeError } from "@pim/forge/errors";
import { assembleForge } from "../src/forge-assembly.ts";
import { createHost, type Host } from "../src/host.ts";
import { internalForgeCodingHandler } from "../src/roles.ts";
import { diffViaForge, runTestsViaForge, viaForge } from "../src/runner-forge-proxy.ts";

const actor = { ownerId: "o1", role: "member" as const };
const calls: { op: string; args: unknown[] }[] = [];
const fake = {
	scopedTo: (owner: string) => ({
		diff: async (a: unknown, ref: string, o: unknown) => {
			calls.push({ op: "diff", args: [owner, a, ref, o] });
			if (ref === "stopped") throw new ForgeError("workspace_not_running", "That diff isn't kept and this thread has no running workspace");
			return { source: "workspace", diff: "diff --git a b", unpushedOrb: false, since: "abc", head: "def", truncated: false };
		},
		runTests: async (a: unknown, ref: string, command: string[]) => {
			calls.push({ op: "run", args: [owner, a, ref, command] });
			if (ref === "stopped") throw new ForgeError("workspace_not_running", "This thread has no running workspace");
			return { exitCode: 0, timedOut: false, summary: { passed: 2, failed: 0, skipped: 0 }, output: "ok" };
		},
	}),
};

describe("Forge's internal coding routes", () => {
	let host: Host;
	let env: Record<string, string>;
	beforeAll(async () => {
		host = await createHost({ port: 0, metricsPort: 0, ingressSecret: "right", metricsHost: "127.0.0.1" });
		host.handle(internalForgeCodingHandler({ forge: fake as never }));
		env = { PIM_ROLE: "runner", PIM_FORGE_URL: `http://127.0.0.1:${host.port}/`, PIM_INGRESS_SECRET: "right" };
	});
	afterAll(() => host.close());
	const post = (path: string, body: unknown, secret?: string) => fetch(`http://127.0.0.1:${host.port}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(secret ? { "x-pim-ingress-secret": secret } : {}) }, body: typeof body === "string" ? body : JSON.stringify(body) });

	it("refuses a missing or wrong ingress secret", async () => {
		expect((await post("/internal/coding/diff", { actor, ref: "t" })).status).toBe(403);
		expect((await post("/internal/coding/run-tests", { actor, ref: "t", command: ["x"] }, "wrong")).status).toBe(403);
	});

	it("runs the diff and the tests as the actor, scoped to its owner", async () => {
		const d = await post("/internal/coding/diff", { actor, ref: "t", since: "abc" }, "right");
		expect(d.status).toBe(200);
		expect(((await d.json()) as any).diff.diff).toBe("diff --git a b");
		expect(calls.at(-1)).toMatchObject({ op: "diff", args: ["o1", actor, "t", { since: "abc", head: undefined }] });
		const r = await post("/internal/coding/run-tests", { actor, ref: "t", command: ["pnpm", "test"] }, "right");
		expect(r.status).toBe(200);
		expect(((await r.json()) as any).run.output).toBe("ok");
		expect(calls.at(-1)?.args[3]).toEqual(["pnpm", "test"]);
	});

	it("answers 400 to bad input and maps ForgeError to its status", async () => {
		expect((await post("/internal/coding/diff", "{nope", "right")).status).toBe(400);
		expect((await post("/internal/coding/diff", { actor: {}, ref: "t" }, "right")).status).toBe(400);
		expect((await post("/internal/coding/run-tests", { actor, ref: "t", command: [] }, "right")).status).toBe(400);
		const res = await post("/internal/coding/diff", { actor, ref: "stopped" }, "right");
		expect(res.status).toBe(409);
		expect(await res.json()).toEqual({ error: "workspace_not_running", message: "That diff isn't kept and this thread has no running workspace" });
	});

	it("is what the runner's helpers talk to, sending the secret and propagating errors", async () => {
		expect(viaForge(env)).toBe(true);
		expect(viaForge({ ...env, PIM_ROLE: "all-in-one" })).toBe(false);
		expect(viaForge({ PIM_ROLE: "runner" })).toBe(false);
		expect((await diffViaForge(env, actor, "t", {})).head).toBe("def");
		expect((await runTestsViaForge(env, actor, "t", ["x"])).summary).toEqual({ passed: 2, failed: 0, skipped: 0 });
		await expect(runTestsViaForge(env, actor, "stopped", ["x"])).rejects.toThrow("This thread has no running workspace");
		await expect(diffViaForge({ ...env, PIM_INGRESS_SECRET: "wrong" }, actor, "t", {})).rejects.toThrow("403");
	});
});

describe("a runner's own sandbox client", () => {
	const env = { PIM_CODING_BOX_URL: "http://127.0.0.1:9", PIM_CODING_BOX_TOKEN: "t" };
	it("is absent with noCompute, even when the sandbox is configured", () => {
		expect(assembleForge({} as never, {} as never, env, undefined, { noCompute: true }).workspaces).toBeNull();
		expect(assembleForge({} as never, {} as never, env).workspaces).not.toBeNull();
	});
});
