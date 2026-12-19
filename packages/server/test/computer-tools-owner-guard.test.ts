// The dispatch guard in computer-tools (`ownerRunEnded`): once a call is known to be a nested
// codemode call, any failure to establish whether its owning run ended — a read error, a missing
// owner task, or a missing run doc — must refuse dispatch with zero external operations, never
// fail open. Genuine standalone invocations (no durable reader on the api) still proceed.
import { describe, expect, it } from "vitest";
import { computerTools } from "../src/computer-tools.ts";

const TARGET = { outpostId: "dev-1", incarnation: "inc-1", label: "Test box" };

type Rig = {
	beginCalls: number;
	computerCalls: string[];
	execute: (api: unknown) => Promise<{ text: string; isError: boolean }>;
};

function makeRig(): Rig {
	const rig: Rig = {
		beginCalls: 0,
		computerCalls: [],
		execute: async () => {
			throw new Error("execute not wired");
		},
	};
	const computer = {
		info: undefined,
		call: async (op: string) => {
			rig.computerCalls.push(op);
			return {};
		},
	};
	const ops = {
		begin: async () => {
			rig.beginCalls++;
			return { state: "pending", receipt: undefined };
		},
		transition: async () => ({}),
	};
	const app = {
		relay: { acquireTarget: async () => computer },
		db: { owner: async (_ownerId: string, fn: (tx: unknown) => unknown) => fn({ query: async () => ({ rows: [] }) }) },
		approvals: {
			gate: async () => {
				throw new Error("approval gate must not be reached: the signal is already approved");
			},
		},
	};
	const deps = {
		ownerId: "o_ada",
		partitionId: "11111111-1111-4111-8111-111111111111",
		runtime: { read: async () => ({ rows: [{ payload: { approved: true } }] }) },
		app,
		relay: undefined,
		chatOf: async () => null,
	};
	const registrations = computerTools(deps as never, { ops, principalOf: async () => ({}) } as never);
	const registration = registrations.find((r) => (r as unknown as { name: string }).name === "outpost_file_delete");
	if (!registration) throw new Error("outpost_file_delete not registered");
	const executeTool = registration.execute as (args: unknown, api: unknown, context: unknown) => Promise<{ output: { type: string; text?: string }[]; isError?: boolean }>;
	rig.execute = async (api: unknown) => {
		const result = await executeTool({ __outpost: TARGET, path: "/workspace/junk.txt" }, api, {});
		return {
			text: result.output.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n"),
			isError: result.isError === true,
		};
	};
	return rig;
}

const baseApi = () => ({ taskId: "task-nested", conversationId: 1, callId: "call-1", now: () => Date.now() });
const nestedSelf = { input: { kind: "nested", parent: "task-owner" } };
const runningOwner = { state: { status: "running" }, input: { kind: "tool" } };

describe("ownerRunEnded fail-closed dispatch guard", () => {
	it("refuses dispatch with zero external ops when the self task read fails", async () => {
		const rig = makeRig();
		const api = {
			...baseApi(),
			getTask: async () => {
				throw new Error("database unavailable");
			},
			snapshot: async () => ({ start: {} }),
		};
		const result = await rig.execute(api);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("Could not verify whether the script that asked for this has ended");
		expect(rig.beginCalls).toBe(0);
		expect(rig.computerCalls).toEqual([]);
	});

	it("refuses dispatch with zero external ops when the owner run snapshot read fails", async () => {
		const rig = makeRig();
		const api = {
			...baseApi(),
			getTask: async (id: string) => (id === "task-nested" ? nestedSelf : runningOwner),
			snapshot: async () => {
				throw new Error("database unavailable");
			},
		};
		const result = await rig.execute(api);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("Could not verify whether the script that asked for this has ended");
		expect(result.text).toContain("owner run lookup");
		expect(rig.beginCalls).toBe(0);
		expect(rig.computerCalls).toEqual([]);
	});

	it("refuses dispatch when the known nested owner has no codemode run doc", async () => {
		const rig = makeRig();
		const api = {
			...baseApi(),
			getTask: async (id: string) => (id === "task-nested" ? nestedSelf : runningOwner),
			snapshot: async () => undefined,
		};
		const result = await rig.execute(api);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("already ended");
		expect(rig.beginCalls).toBe(0);
		expect(rig.computerCalls).toEqual([]);
	});

	it("refuses dispatch when the owner run already decided", async () => {
		const rig = makeRig();
		const api = {
			...baseApi(),
			getTask: async (id: string) => (id === "task-nested" ? nestedSelf : runningOwner),
			snapshot: async () => ({ result: { output: [] }, start: {} }),
		};
		const result = await rig.execute(api);
		expect(result.isError).toBe(true);
		expect(result.text).toContain("already ended");
		expect(rig.beginCalls).toBe(0);
		expect(rig.computerCalls).toEqual([]);
	});

	it("proceeds for a genuine standalone invocation with no durable reader", async () => {
		const rig = makeRig();
		// No getTask/snapshot on the api: there is no owner run to establish, so dispatch proceeds
		// to the once-only operation (the fake computer's malformed replies may fail the run
		// itself, but the guard must not be what stops it).
		const result = await rig.execute(baseApi());
		expect(rig.beginCalls).toBe(1);
		expect(rig.computerCalls.length).toBeGreaterThan(0);
		expect(result.text).not.toContain("Could not verify");
	});

	it("proceeds for a live nested owner whose run is still active", async () => {
		const rig = makeRig();
		const api = {
			...baseApi(),
			getTask: async (id: string) => (id === "task-nested" ? nestedSelf : runningOwner),
			snapshot: async () => ({ start: { deadline: Date.now() + 60_000 } }),
		};
		await rig.execute(api);
		expect(rig.beginCalls).toBe(1);
	});
});
