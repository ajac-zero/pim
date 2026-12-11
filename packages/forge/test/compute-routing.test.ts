import { describe, expect, it } from "vitest";
import { AmbiguousCreateError, Provisioner, RoutingComputeProvider, resolveComputeForHandle, type ComputeHandle, type ComputeProvider } from "../src/compute";

class FakeProvider implements ComputeProvider {
	readonly calls: string[] = [];
	findResult: ComputeHandle | null = null;
	findError: Error | null = null;
	quiesce?: (handle: ComputeHandle) => Promise<{ token: string }>;

	constructor(readonly id: string) {}

	async find(tag: string): Promise<ComputeHandle | null> {
		this.calls.push(`find:${tag}`);
		if (this.findError) throw this.findError;
		return this.findResult;
	}

	async create(tag: string): Promise<ComputeHandle> {
		this.calls.push(`create:${tag}`);
		return { id: `ws-${this.id}`, provider: this.id, tag };
	}

	async exec(handle: ComputeHandle) {
		this.calls.push(`exec:${handle.provider}`);
		return { code: 0, stdout: this.id, stderr: "" };
	}

	async destroy(handle: ComputeHandle): Promise<void> {
		this.calls.push(`destroy:${handle.provider}`);
	}
}

/** The slice of ForgeStore the Provisioner uses, over one thread row kept in memory. */
class FakeStore {
	thread: Record<string, any>;

	constructor(thread: Record<string, any>) {
		this.thread = thread;
	}

	async get() {
		return this.thread;
	}

	async fenced(_id: string, _epoch: number, fn: (q: unknown, t: Record<string, any>) => Promise<unknown>) {
		return fn({}, this.thread);
	}

	async patch(_q: unknown, _id: string, fields: Record<string, unknown>) {
		for (const [key, value] of Object.entries(fields)) {
			if (key === "workspace_ref") this.thread.workspaceRef = value;
			else this.thread[key] = value;
		}
	}
}

const threadRow = (placement?: unknown) => ({ threadId: "thread-1", ownerId: "ada", workspaceRef: null, provisioning: null, placement });

describe("Provisioner destination routing", () => {
	it("creates a thread on the provider its placement names, and records that provider in the intent", async () => {
		const cloud = new FakeProvider("compose");
		const outpost = new FakeProvider("outpost:ada:pc1");
		const store = new FakeStore(threadRow({ pool: "outpost-abc", provider: "outpost", computerId: "pc1" }));
		const provisioner = new Provisioner(store as never, (t) => {
			// The resolver sees the persisted placement, which is the whole point of pinning it at start.
			expect(t.placement.computerId).toBe("pc1");
			return outpost;
		});
		const handle = await provisioner.provision("thread-1", 1);
		expect(handle).toEqual({ id: "ws-outpost:ada:pc1", provider: "outpost:ada:pc1", tag: "thread-1" });
		expect(outpost.calls).toEqual(["find:thread-1", "create:thread-1"]);
		expect(cloud.calls).toEqual([]);
		expect(store.thread.workspaceRef).toEqual(handle);
		expect(store.thread.provisioning.provider).toBe("outpost:ada:pc1");
	});

	it("an unreachable outpost reconciles by tag instead of creating anywhere else", async () => {
		const outpost = new FakeProvider("outpost:ada:pc1");
		outpost.findError = new Error("The computer is offline.");
		const store = new FakeStore(threadRow({ pool: "outpost-abc", provider: "outpost", computerId: "pc1" }));
		const provisioner = new Provisioner(store as never, () => outpost);
		await expect(provisioner.provision("thread-1", 1)).rejects.toBeInstanceOf(AmbiguousCreateError);
		expect(outpost.calls).toEqual(["find:thread-1"]);
	});
});

describe("RoutingComputeProvider", () => {
	it("runs every operation on the provider the handle names, and refuses an unknown one", async () => {
		const cloud = new FakeProvider("compose");
		const outpost = new FakeProvider("outpost:ada:pc1");
		const routing = new RoutingComputeProvider([cloud], (providerId) => (providerId === outpost.id ? outpost : null));
		const handle: ComputeHandle = { id: "ws-1", provider: outpost.id, tag: "thread-1" };
		expect(await routing.exec(handle, ["true"])).toMatchObject({ stdout: "outpost:ada:pc1" });
		expect(cloud.calls).toEqual([]);
		await expect(routing.exec({ id: "x", provider: "elsewhere", tag: "t" }, ["true"])).rejects.toThrow(/not run elsewhere/);
		expect(cloud.calls).toEqual([]);
	});

	it("support is judged on the handle's own provider: mixed and outpost-only deployments keep each destination's meaning", async () => {
		// The deployment backend cannot freeze (like OpenShell); the outpost provider can.
		const cloud = new FakeProvider("compose");
		const outpost = new FakeProvider("outpost:ada:pc1");
		outpost.quiesce = async () => ({ token: "tok" });
		const cloudHandle: ComputeHandle = { id: "ws-c", provider: "compose", tag: "t" };
		const outpostHandle: ComputeHandle = { id: "ws-o", provider: outpost.id, tag: "t" };

		const mixed = new RoutingComputeProvider([cloud], (providerId) => (providerId === outpost.id ? outpost : null));
		// Presence on the routed compute says nothing; the resolved exact provider says everything.
		expect(resolveComputeForHandle(mixed, cloudHandle)?.quiesce).toBeUndefined();
		expect(resolveComputeForHandle(mixed, outpostHandle)?.quiesce).toBeTypeOf("function");
		await expect(mixed.quiesce(outpostHandle)).resolves.toEqual({ token: "tok" });
		await expect(mixed.quiesce(cloudHandle)).rejects.toMatchObject({ code: "quiesce_unverifiable" });

		// Outpost-only deployment: no cloud provider registered at all, and the outpost destination still resolves.
		const only = new RoutingComputeProvider([], (providerId) => (providerId === outpost.id ? outpost : null));
		expect(resolveComputeForHandle(only, outpostHandle)?.quiesce).toBeTypeOf("function");
		expect(resolveComputeForHandle(only, cloudHandle)).toBeNull();
		await expect(only.quiesce(cloudHandle)).rejects.toThrow(/not run elsewhere/);

		// Unrouted compute resolves to itself, as before.
		expect(resolveComputeForHandle(cloud, cloudHandle)).toBe(cloud);
		expect(resolveComputeForHandle(null, cloudHandle)).toBeNull();
	});
});
