import { afterEach, describe, expect, it, vi } from "vitest";
import { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import { SandboxdCodemodeSandbox } from "@pim/server/codemode/sandboxd-client";
import { createWorkerCodemodeSandbox } from "../src/codemode.ts";
import type { WorkerEnv } from "../src/env.ts";
import { FakeSandboxdNamespace, type FakeSandboxdSocket } from "./support/fakes.ts";

/** Scripts a fake socket to answer execute frames with value 42, as sandboxd would. */
function answerExecutes(socket: FakeSandboxdSocket): void {
	socket.onSend = (data) => {
		const frame = JSON.parse(data) as { type?: string; id?: string };
		if (frame.type !== "request") return;
		socket.reply({
			type: "response",
			id: frame.id,
			ok: true,
			result: {
				ok: true,
				value: 42,
				output: [],
				logs: [],
				warnings: [],
				stats: { durationMs: 1 },
				storeWrites: { set: {}, delete: [] },
				limits: { maxHeapBytes: 1, sliceMs: 1, timeoutMs: 1, maxOutputBytes: 1, maxSourceBytes: 1 },
			},
		});
	};
}

/** A stand-in global WebSocket answering execute frames, recording the URL it was dialed with. */
class FakeGlobalWebSocket {
	static dialed: string[] = [];
	#listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();
	constructor(url: string) {
		FakeGlobalWebSocket.dialed.push(url);
		queueMicrotask(() => this.#fire("open", {}));
	}
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		const list = this.#listeners.get(type) ?? [];
		list.push(listener);
		this.#listeners.set(type, list);
	}
	send(data: string): void {
		const frame = JSON.parse(data) as { type?: string; id?: string };
		if (frame.type !== "request") return;
		this.#fire("message", {
			data: JSON.stringify({
				type: "response",
				id: frame.id,
				ok: true,
				result: {
					ok: true,
					value: 42,
					output: [],
					logs: [],
					warnings: [],
					stats: { durationMs: 1 },
					storeWrites: { set: {}, delete: [] },
					limits: { maxHeapBytes: 1, sliceMs: 1, timeoutMs: 1, maxOutputBytes: 1, maxSourceBytes: 1 },
				},
			}),
		});
	}
	close(): void {
		this.#fire("close", {});
	}
	#fire(type: string, event: { data?: unknown }): void {
		for (const listener of this.#listeners.get(type) ?? []) listener(event);
	}
}

describe("worker codemode sandbox", () => {
	const saved = process.env.PIM_SANDBOXD_URL;
	afterEach(() => {
		vi.unstubAllGlobals();
		FakeGlobalWebSocket.dialed = [];
		if (saved === undefined) delete process.env.PIM_SANDBOXD_URL;
		else process.env.PIM_SANDBOXD_URL = saved;
	});

	it("runs on the sandboxd sidecar the env names, the one codemode sandbox everywhere", async () => {
		delete process.env.PIM_SANDBOXD_URL;
		for (const env of [
			{ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080" },
			{ PIM_SANDBOXD_URL: "ws://sandboxd.test:8080", PIM_SANDBOXD_SECRET: "s3cret" },
		] as WorkerEnv[]) {
			const sandbox = createWorkerCodemodeSandbox({ env });
			expect(sandbox).toBeInstanceOf(SandboxdCodemodeSandbox);
			expect(sandbox).toBeInstanceOf(CodemodeSandboxBase);
			await sandbox.close();
		}
		const bounded = createWorkerCodemodeSandbox({ env: { PIM_SANDBOXD_URL: "ws://sandboxd.test:8080" }, memoryLimitBytes: 64 * 1024 * 1024 });
		expect(bounded).toBeInstanceOf(SandboxdCodemodeSandbox);
		await bounded.close();
	});

	it("builds without a configured sidecar, and fails only when a script actually runs", async () => {
		delete process.env.PIM_SANDBOXD_URL;
		// The Runner builds this handle at startup, for turns that may never run codemode: building must not fail.
		const sandbox = createWorkerCodemodeSandbox({ env: {} });
		expect(sandbox).toBeInstanceOf(SandboxdCodemodeSandbox);
		await expect(sandbox.execute("return 1")).rejects.toThrow(/PIM_SANDBOXD_URL/);
		expect(() => sandbox.start("return 1", { startedAt: 1_700_000_000_000, seed: 1, onCall: () => undefined })).toThrow(/PIM_SANDBOXD_URL/);
		await sandbox.close();
		const bare = createWorkerCodemodeSandbox();
		expect(bare).toBeInstanceOf(SandboxdCodemodeSandbox);
		await expect(bare.execute("return 1")).rejects.toThrow(/PIM_SANDBOXD_URL/);
		await bare.close();
	});

	it("runs through the owner's SandboxdContainerDO shard when no URL is set", async () => {
		delete process.env.PIM_SANDBOXD_URL;
		const namespace = new FakeSandboxdNamespace();
		namespace.onSocket = answerExecutes;
		const sandbox = createWorkerCodemodeSandbox({ env: { SANDBOXD: namespace }, ownerId: "owner-1" });

		const result = await sandbox.execute("return 41 + 1");

		expect(result).toMatchObject({ ok: true, value: 42 });
		expect(namespace.names).toEqual(["sandboxd:owner-1"]);
		await sandbox.close();

		const unscoped = new FakeSandboxdNamespace();
		unscoped.onSocket = answerExecutes;
		const bare = createWorkerCodemodeSandbox({ env: { SANDBOXD: unscoped } });
		await bare.execute("return 41 + 1");
		expect(unscoped.names).toEqual(["sandboxd"]);
		await bare.close();
	});

	it("PIM_SANDBOXD_URL wins over the SANDBOXD binding", async () => {
		delete process.env.PIM_SANDBOXD_URL;
		vi.stubGlobal("WebSocket", FakeGlobalWebSocket);
		const namespace = new FakeSandboxdNamespace();
		namespace.onSocket = answerExecutes;
		const sandbox = createWorkerCodemodeSandbox({
			env: { PIM_SANDBOXD_URL: "ws://sandboxd.test:8080", SANDBOXD: namespace },
			ownerId: "owner-1",
		});

		const result = await sandbox.execute("return 41 + 1");

		expect(result).toMatchObject({ ok: true, value: 42 });
		expect(FakeGlobalWebSocket.dialed).toEqual(["ws://sandboxd.test:8080/v1/ws"]);
		expect(namespace.calls).toEqual([]);
		await sandbox.close();
	});

	it("exports no Durable Object sandbox: there is no in-Worker codemode path", async () => {
		const mod = await import("../src/codemode.ts");
		expect(Object.keys(mod)).toEqual(["createWorkerCodemodeSandbox"]);
	});
});
