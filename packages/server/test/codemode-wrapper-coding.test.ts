// The scoped coding handle in the codemode wrapper: `mac.coding.start` (and friends) reach the host as the
// matching `coding_*` call with the scope's captured device identity attached, results come back parsed, and
// two concurrent scopes keep their own identities. The full engine's journaling of these calls is the same
// durable nested-call path every outpost method takes.
import { describe, expect, it } from "vitest";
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
