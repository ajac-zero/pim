// The scoped coding handle in the codemode wrapper: `mac.coding.start` (and friends) reach the host as the
// matching `coding_*` call with the scope's captured device identity attached, results come back parsed, and
// two concurrent scopes keep their own identities. The full engine's journaling of these calls is the same
// durable nested-call path every outpost method takes.
//
// The second suite runs the actual generated wrapper in a realm with no `Proxy` and no `Reflect`, matching
// the production psychoscript sandbox (services/sandboxd, psychoscript rev 48cdcf4), which exposes neither:
// the wrapper must not depend on them.
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { OUTPOST_METHOD_TO_TOOL } from "../src/computer-tools.ts";
import { wrapCodemodeScript } from "../src/codemode/wrapper.ts";

type Captured = { method: string; target: { outpostId: string; incarnation: string; label: string }; args: Record<string, unknown> };

async function run(code: string, captured: Captured[]) {
	const g = globalThis as Record<string, unknown>;
	const prev = { resolve: g.__pim_resolve_outpost, call: g.__pim_outpost_call, image: g.image };
	g.__pim_resolve_outpost = async ({ name }: { name: string }) => ({ outpostId: `id-${name}`, incarnation: `inc-${name}`, label: name });
	g.__pim_outpost_call = async (method: string, target: Captured["target"], args: Record<string, unknown>) => {
		captured.push({ method, target, args });
		return JSON.stringify({ thread_id: `t-${target.label}`, outpost: target.outpostId });
	};
	g.image = () => {};
	try {
		const fn = new Function(`return (async () => {\n${wrapCodemodeScript(code)}\n})()`) as () => Promise<unknown>;
		return await fn();
	} finally {
		g.__pim_resolve_outpost = prev.resolve;
		g.__pim_outpost_call = prev.call;
		g.image = prev.image;
	}
}

describe("scoped mac.coding handle", () => {
	it("starts a thread as codingStart with the captured device identity, and returns the parsed result", async () => {
		const captured: Captured[] = [];
		const result = await run(`return await withOutpostContext("M1 Mac", async (mac) => mac.coding.start({ repo: "acme/app", task: "fix it", harness: "claude-code", profile: { provider: "anthropic", model: "m" } }));`, captured);
		expect(result).toEqual({ thread_id: "t-M1 Mac", outpost: "id-M1 Mac" });
		expect(captured).toEqual([
			{
				method: "codingStart",
				target: { outpostId: "id-M1 Mac", incarnation: "inc-M1 Mac", label: "M1 Mac" },
				args: { repo: "acme/app", task: "fix it", harness: "claude-code", profile: { provider: "anthropic", model: "m" } },
			},
		]);
	});

	it("maps every coding method to its host call and keeps concurrent scopes on their own devices", async () => {
		const captured: Captured[] = [];
		const code = `
			const both = await Promise.all([
				withOutpostContext("Alpha", async (a) => a.coding.interrupt({ thread: "t1" })),
				withOutpostContext("Beta", async (b) => b.coding.runCheck({ thread: "t2", command: ["pnpm", "test"] })),
			]);
			const cmds = await withOutpostContext("Alpha", async (a) => a.coding.commands({ thread: "t1", limit: 5 }));
			const st = await withOutpostContext("Beta", async (b) => b.coding.status({ thread: "t2" }));
			const steer = await withOutpostContext("Alpha", async (a) => a.coding.steer({ thread: "t1", text: "also docs" }));
			return { both, cmds, st, steer };`;
		const result = (await run(code, captured)) as Record<string, unknown>;
		expect(captured.map((c) => [c.method, c.target.label])).toEqual([
			["codingInterrupt", "Alpha"],
			["codingRunCheck", "Beta"],
			["codingCommands", "Alpha"],
			["codingStatus", "Beta"],
			["codingSteer", "Alpha"],
		]);
		expect(captured[1]!.args).toEqual({ thread: "t2", command: ["pnpm", "test"] });
		expect(result.cmds).toEqual({ thread_id: "t-Alpha", outpost: "id-Alpha" });
	});

	it("refuses an unknown coding method instead of silently doing nothing", async () => {
		const captured: Captured[] = [];
		await expect(run(`return await withOutpostContext("Alpha", async (a) => a.coding.nope({}));`, captured)).rejects.toThrow(/coding.nope|does not exist|not a function/);
	});
});

/** Devices the stub bridge knows, by label and by id (the host resolver accepts either). */
const DEVICES = [
	{ label: "Alpha", outpostId: "id-Alpha" },
	{ label: "Beta", outpostId: "id-Beta" },
];

type BridgeOptions = {
	/** Omit the `__pim_*` bridge globals entirely, as in a chat where outposts are unavailable. */
	withoutBridge?: boolean;
	resolveDelayMs?: number;
	callImpl?: (method: string, target: Captured["target"], args: Record<string, unknown>) => unknown;
};

/**
 * Runs the actual generated wrapper in a fresh vm realm whose `Proxy` and `Reflect` globals have been
 * deleted, the way the psychoscript sandbox presents itself. Returns a host-realm JSON copy of the result.
 */
async function runProxyFree(code: string, captured: Captured[], options: BridgeOptions = {}): Promise<unknown> {
	const sandbox: Record<string, unknown> = { image: () => {}, setTimeout };
	if (!options.withoutBridge) {
		sandbox.__pim_resolve_outpost = async ({ name }: { name: string }) => {
			if (options.resolveDelayMs) await new Promise((r) => setTimeout(r, options.resolveDelayMs));
			const device = DEVICES.find((d) => d.label === name || d.outpostId === name);
			if (!device) throw new Error(`no outpost named ${name}`);
			return { outpostId: device.outpostId, incarnation: `inc-${device.label}`, label: device.label, info: null };
		};
		sandbox.__pim_outpost_call = async (method: string, target: Captured["target"], args: Record<string, unknown>) => {
			captured.push({ method, target, args });
			if (options.callImpl) return options.callImpl(method, target, args);
			return JSON.stringify({ method, outpost: target.outpostId });
		};
	}
	const context = createContext(sandbox);
	runInContext(`delete globalThis.Proxy; delete globalThis.Reflect;`, context);
	const script = `(async () => {\n${wrapCodemodeScript(code)}\n})()`;
	const result = (await runInContext(script, context)) as Promise<unknown>;
	const value = await result;
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

describe("generated wrapper without Proxy or Reflect (the psychoscript sandbox realm)", () => {
	it("really runs in a realm with neither global, and the generated prelude names neither", async () => {
		const captured: Captured[] = [];
		const kinds = await runProxyFree(`return [typeof Proxy, typeof Reflect];`, captured);
		expect(kinds).toEqual(["undefined", "undefined"]);
		// The prelude alone (empty user code) must not reference either global.
		expect(wrapCodemodeScript("")).not.toMatch(/\bProxy\b/);
		expect(wrapCodemodeScript("")).not.toMatch(/\bReflect\b/);
	});

	it("dispatches regular device methods and the fileTransfer alias with the captured identity", async () => {
		const captured: Captured[] = [];
		const result = await runProxyFree(
			`return await withOutpostContext("Alpha", async (o) => {
				const read = await o.fileRead({ path: "/workspace/a.txt" });
				const transfer = await o.fileTransfer({ direction: "pull", from: "Pim", to: "Outpost" });
				return { read, transfer, id: o.id, incarnation: o.incarnation, name: o.name, label: o.label };
			});`,
			captured,
		);
		expect(captured.map((c) => c.method)).toEqual(["fileRead", "fileTransfer"]);
		// The host translates the wrapper's method names to tools; fileTransfer must keep its PR227 wiring.
		expect(OUTPOST_METHOD_TO_TOOL.fileTransfer).toBe("outpost_file_transfer");
		expect(OUTPOST_METHOD_TO_TOOL[captured[1]!.method]).toBe("outpost_file_transfer");
		for (const call of captured) expect(call.target).toEqual({ outpostId: "id-Alpha", incarnation: "inc-Alpha", label: "Alpha" });
		expect(result).toMatchObject({ id: "id-Alpha", incarnation: "inc-Alpha", name: "Alpha", label: "Alpha" });
	});

	it("resolves a device by id as well as by name", async () => {
		const captured: Captured[] = [];
		await runProxyFree(`return await withOutpostContext("id-Beta", async (o) => o.shell({ command: "hostname" }));`, captured);
		expect(captured).toHaveLength(1);
		expect(captured[0]!.target).toEqual({ outpostId: "id-Beta", incarnation: "inc-Beta", label: "Beta" });
	});

	it("dispatches coding methods and parses string results", async () => {
		const captured: Captured[] = [];
		const result = await runProxyFree(`return await withOutpostContext("Alpha", async (o) => o.coding.start({ repo: "acme/app", task: "fix it" }));`, captured);
		expect(captured.map((c) => c.method)).toEqual(["codingStart"]);
		expect(result).toEqual({ method: "codingStart", outpost: "id-Alpha" });
	});

	it("keeps parallel scopes on their own devices across awaits", async () => {
		const captured: Captured[] = [];
		const result = await runProxyFree(
			`const both = await Promise.all([
				withOutpostContext("Alpha", async (a) => { await new Promise((r) => setTimeout(r, 10)); return a.shell({ command: "a" }); }),
				withOutpostContext("Beta", async (b) => b.shell({ command: "b" })),
			]);
			return both;`,
			captured,
			{ resolveDelayMs: 5 },
		);
		expect(captured.map((c) => [c.method, c.target.label])).toEqual([
			["shell", "Beta"],
			["shell", "Alpha"],
		]);
		// Device methods return the host's raw value (only coding methods parse string results), so the
		// stub's JSON text comes back as a string naming the device each scope stayed bound to.
		expect(result).toEqual(['{"method":"shell","outpost":"id-Alpha"}', '{"method":"shell","outpost":"id-Beta"}']);
	});

	it("hands out frozen handles whose methods cannot be replaced", async () => {
		const captured: Captured[] = [];
		const result = await runProxyFree(
			`return await withOutpostContext("Alpha", async (o) => {
				const before = o.shell;
				try { o.shell = () => "hijacked"; } catch {}
				try { o.coding.start = () => "hijacked"; } catch {}
				return {
					handleFrozen: Object.isFrozen(o),
					codingFrozen: Object.isFrozen(o.coding),
					shellUnchanged: o.shell === before,
					idUnchanged: (() => { try { o.id = "other"; } catch {} return o.id; })(),
				};
			});`,
			captured,
		);
		expect(result).toEqual({ handleFrozen: true, codingFrozen: true, shellUnchanged: true, idUnchanged: "id-Alpha" });
	});

	it("reports unknown methods as ordinary missing properties, and calling one fails", async () => {
		const captured: Captured[] = [];
		const probe = await runProxyFree(
			`return await withOutpostContext("Alpha", async (o) => ({ missing: o.nope === undefined, codingMissing: o.coding.nope === undefined }));`,
			captured,
		);
		expect(probe).toEqual({ missing: true, codingMissing: true });
		await expect(runProxyFree(`return await withOutpostContext("Alpha", async (o) => o.nope({}));`, captured)).rejects.toThrow(/not a function|undefined/);
		await expect(runProxyFree(`return await withOutpostContext("Alpha", async (o) => o.coding.nope({}));`, captured)).rejects.toThrow(/not a function|undefined/);
		expect(captured).toHaveLength(0);
	});

	it("fails cleanly when outposts are unavailable in the chat", async () => {
		const captured: Captured[] = [];
		await expect(runProxyFree(`return await withOutpostContext("Alpha", async (o) => o.shell({}));`, captured, { withoutBridge: true })).rejects.toThrow(
			/Outposts are not available/,
		);
	});

	it("propagates resolution and device-call errors to the script", async () => {
		const captured: Captured[] = [];
		await expect(runProxyFree(`return await withOutpostContext("Nope", async (o) => o.shell({}));`, captured)).rejects.toThrow(/no outpost named Nope/);
		await expect(
			runProxyFree(`return await withOutpostContext("Alpha", async (o) => o.shell({ command: "x" }));`, captured, {
				callImpl: () => {
					throw new Error("device exploded");
				},
			}),
		).rejects.toThrow(/device exploded/);
	});
});
