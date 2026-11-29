import { describe, expect, it } from "vitest";
import { workspaceBackend } from "../src/workspace-backend.ts";

const key = "k".repeat(32);
const base = { PIM_CODING_OPENSANDBOX_URL: "http://172.29.249.2:8090", PIM_CODING_OPENSANDBOX_KEY: key, PIM_CODING_EGRESS_KEY: "e".repeat(32) };
const spec = (image: string) => ({ sessionId: "s1", image, repo: { url: "", ref: "HEAD", branch: "" }, limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 5 }, egress: { allow: [] }, gitAuth: { mode: "none" as const } });

describe("which sandbox host a deployment's workspaces run on", () => {
	it("is none until the environment names one", () => {
		expect(workspaceBackend({})).toBeNull();
		expect(workspaceBackend({ PIM_CODING_MANAGER_URL: "http://sandbox-manager:8080" })).toBeNull();
	});

	it("is the sandbox manager when it is named, and OpenSandbox when that is, which wins where both are", () => {
		expect(workspaceBackend({ PIM_CODING_MANAGER_URL: "http://sandbox-manager:8080", PIM_CODING_MANAGER_TOKEN: "t" })?.provider.id).toBe("compose");
		expect(workspaceBackend(base)?.provider.id).toBe("opensandbox");
		expect(workspaceBackend({ ...base, PIM_CODING_MANAGER_URL: "http://sandbox-manager:8080", PIM_CODING_MANAGER_TOKEN: "t" })?.provider.id).toBe("opensandbox");
	});

	it("says what is missing instead of starting a role with no way to reach a workspace", () => {
		expect(() => workspaceBackend({ PIM_CODING_OPENSANDBOX_URL: base.PIM_CODING_OPENSANDBOX_URL })).toThrow("PIM_CODING_OPENSANDBOX_KEY and PIM_CODING_EGRESS_KEY must be too");
		expect(() => workspaceBackend({ ...base, PIM_CODING_EGRESS_KEY: "" })).toThrow("PIM_CODING_EGRESS_KEY must be too");
		expect(() => workspaceBackend({ ...base, PIM_CODING_OPENSANDBOX_KEY: "short" })).toThrow(/at least 16/);
		expect(() => workspaceBackend({ ...base, PIM_CODING_OPENSANDBOX_URL: "http://opensandbox.example.com:8090" })).toThrow(/https/);
	});

	it("allows the images the deployment names, the default one when it names none, and no other, before it asks the server anything", async () => {
		const asked: string[] = [];
		const fetch = (async (url: string) => (asked.push(String(url)), new Response("{}", { status: 500 }))) as unknown as typeof globalThis.fetch;
		const open = workspaceBackend(base, { fetch })!.provider;
		await expect(open.create(spec("evil:latest"))).rejects.toThrow(/image is not allowed/);
		const named = workspaceBackend({ ...base, PIM_ALLOWED_SANDBOX_IMAGES: "a:1, b:2" }, { fetch })!.provider;
		await expect(named.create(spec("pim-workspace:local"))).rejects.toThrow(/image is not allowed/);
		expect(asked).toEqual([]);
		// An allowed image goes on to ask the server (which here fails).
		await expect(named.create(spec("b:2"))).rejects.toThrow();
		expect(asked.length).toBeGreaterThan(0);
	});

	it("reaches the egress proxy at the address the Compose file gives it unless told another", async () => {
		const bodies: { env: Record<string, string> }[] = [];
		const fetch = (async (url: string, init: RequestInit) => {
			if (init.method === "POST") bodies.push(JSON.parse(String(init.body)));
			return new Response(JSON.stringify({ items: [] }), { status: init.method === "POST" ? 500 : 200 });
		}) as unknown as typeof globalThis.fetch;
		await workspaceBackend(base, { fetch })!.provider.create(spec("pim-workspace:local")).catch(() => {});
		await workspaceBackend({ ...base, PIM_CODING_OPENSANDBOX_PROXY_URL: "http://10.9.8.7:3128" }, { fetch })!.provider.create(spec("pim-workspace:local")).catch(() => {});
		expect(bodies.map((b) => new URL(b.env.HTTPS_PROXY!).host)).toEqual(["172.29.250.1:3128", "10.9.8.7:3128"]);
	});
});
