import { describe, expect, it } from "vitest";
import type { Computer, OutpostRecord } from "@pim/app/relay";
import { outpostDestinationInfo, outpostProviderId, parseOutpostProviderId, relayOutpostTransport } from "../src/outpost-coding.ts";
import { WorkspaceAgentComputeProvider } from "@pim/forge/workspace-agent";
import { OutpostWorkspaceProvider } from "@pim/coding/workspace/outpost";

const record = (over: Partial<OutpostRecord>): OutpostRecord => ({
	id: "pc1",
	name: "Studio Mac",
	protocol: 2,
	machine: null,
	lastSeenAt: 1,
	createdAt: 1,
	online: true,
	incarnation: "inc-1",
	info: {
		agent: "pim-computer/0.2.0",
		hostname: "studio",
		platform: "darwin",
		arch: "arm64",
		user: "ada",
		root: "/Users/ada/pim",
		browser: null,
		screen: false,
		desktop: false,
		protocol: 2,
		connectedAt: 1,
		availability: "online",
		capabilities: { coding_ws: { status: "enabled" }, exec: { status: "enabled" } },
	},
	...over,
});

describe("outpost destinations", () => {
	it("names the provider id by its destination and reads it back", () => {
		const id = outpostProviderId("ada", "pc1");
		expect(parseOutpostProviderId(id)).toEqual({ ownerId: "ada", computerId: "pc1" });
		expect(parseOutpostProviderId("compose")).toBeNull();
		expect(parseOutpostProviderId("outpost:ada")).toBeNull();
	});

	it("says why an outpost cannot run coding yet, in its own terms", () => {
		expect(outpostDestinationInfo(record({}))).toMatchObject({ supportsCoding: true, blockedReason: null, platform: "darwin" });
		expect(outpostDestinationInfo(record({ online: false, incarnation: null, info: null }))).toMatchObject({ supportsCoding: false, blockedReason: "offline" });
		const paused = record({ info: { ...record({}).info!, availability: "paused", capabilities: { coding_ws: { status: "enabled" }, exec: { status: "temporarily_unavailable", reason: "Outpost access is paused locally" } } } });
		expect(outpostDestinationInfo(paused)).toMatchObject({ supportsCoding: true, blockedReason: "paused" });
		const old = record({ info: { ...record({}).info!, capabilities: { coding_ws: { status: "unsupported", reason: "update me" } } } });
		expect(outpostDestinationInfo(old)).toMatchObject({ supportsCoding: false, blockedReason: "update me" });
	});
});

describe("relayOutpostTransport", () => {
	it("calls and streams exec on the one resolved computer, and refuses a computer with no exec stream", async () => {
		const calls: [string, Record<string, unknown>][] = [];
		const computer = {
			call: async (op: string, args: Record<string, unknown>) => {
				calls.push([op, args]);
				return { sessionId: args.sessionId };
			},
			openExec: async (input: { cmd: readonly string[] }, onEvent: (e: unknown) => void) => {
				onEvent({ type: "stdout", data: `ran:${input.cmd[0]}` });
				return { write: () => {}, endStdin: () => {}, abort: () => {} };
			},
		} as unknown as Computer;
		const seen: [string, string][] = [];
		const transport = relayOutpostTransport(async (ownerId, computerId) => {
			seen.push([ownerId, computerId]);
			return computer;
		}, "ada", "pc1");
		expect(await transport.call("coding_ws_create", { sessionId: "s1" })).toEqual({ sessionId: "s1" });
		const events: unknown[] = [];
		await transport.openExec({ sessionId: "s1", cmd: ["git", "status"], timeoutMs: 1000 }, (e) => events.push(e));
		expect(events).toEqual([{ type: "stdout", data: "ran:git" }]);
		expect(seen).toEqual([
			["ada", "pc1"],
			["ada", "pc1"],
		]);
		expect(calls).toEqual([["coding_ws_create", { sessionId: "s1" }]]);

		const bare = relayOutpostTransport(async () => ({ call: async () => null }) as unknown as Computer, "ada", "pc1");
		await expect(bare.openExec({ sessionId: "s1", cmd: ["true"], timeoutMs: 1000 }, () => {})).rejects.toThrow(/Update pim-computer/);
	});

	it("a routed compute provider runs a workspace only on its outpost provider", async () => {
		const made: string[] = [];
		const transport = relayOutpostTransport(async () => {
			throw new Error("The computer is offline.");
		}, "ada", "pc1");
		const provider = new WorkspaceAgentComputeProvider(new OutpostWorkspaceProvider({ transport, id: outpostProviderId("ada", "pc1") }));
		made.push(provider.id);
		await expect(provider.find("thread-1")).rejects.toThrow(/offline/);
		expect(made).toEqual(["outpost:ada:pc1"]);
	});
});
