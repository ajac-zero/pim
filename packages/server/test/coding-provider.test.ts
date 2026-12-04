import { CodingBoxWorkspaceProvider } from "@pim/coding/workspace/coding-box";
import { IDLE_SLOT_GRACE_MS } from "@pim/forge/scheduler";
import { describe, expect, it } from "vitest";
import { codingIdleGraceMs, codingWorkspaceProvider } from "../src/coding-provider.ts";
import { assembleForge } from "../src/forge-assembly.ts";

// Which machine coding workspaces run on, and how long a held workspace keeps its slot, as a deployment's environment says.
describe("the machine coding workspaces run on", () => {
	it("is pim-coding-box when it is named, with its token, and the gateway otherwise", () => {
		const box = codingWorkspaceProvider({ PIM_CODING_BOX_URL: "http://pim-coding-box:8787", PIM_CODING_BOX_TOKEN: "secret" });
		expect(box).toBeInstanceOf(CodingBoxWorkspaceProvider);
		expect(box?.id).toBe("coding-box");
		// Empty, as the Compose stack passes it when the profile is off: no box, and no gateway either.
		expect(codingWorkspaceProvider({ PIM_CODING_BOX_URL: "", PIM_CODING_BOX_TOKEN: "x", PIM_OPENSHELL_GATEWAY: "" })).toBeNull();
		expect(codingWorkspaceProvider({})).toBeNull();
		expect(codingWorkspaceProvider({ PIM_OPENSHELL_GATEWAY: "https://openshell-gateway:8080", PIM_OPENSHELL_CA: "/ca", PIM_OPENSHELL_CERT: "/crt", PIM_OPENSHELL_KEY: "/key", PIM_CODING_DISK_QUOTA_MIB: "10240" })?.id).toBe("openshell");
		// It wins when both are set.
		expect(codingWorkspaceProvider({ PIM_CODING_BOX_URL: "http://box:8787", PIM_CODING_BOX_TOKEN: "t", PIM_OPENSHELL_GATEWAY: "https://openshell-gateway:8080" })?.id).toBe("coding-box");
	});

	it("refuses a box named without its token", () => {
		expect(() => codingWorkspaceProvider({ PIM_CODING_BOX_URL: "http://box:8787", PIM_CODING_BOX_TOKEN: "" })).toThrow(/PIM_CODING_BOX_TOKEN/);
	});
});

describe("how long a held workspace keeps its slot", () => {
	it("is 15 minutes on pim-coding-box and the scheduler's own 2 minutes elsewhere, unless PIM_CODING_IDLE_GRACE_MS says", () => {
		expect(codingIdleGraceMs({}, { id: "coding-box" })).toBe(15 * 60_000);
		expect(codingIdleGraceMs({}, { id: "openshell" })).toBe(IDLE_SLOT_GRACE_MS);
		expect(codingIdleGraceMs({}, null)).toBe(IDLE_SLOT_GRACE_MS);
		expect(codingIdleGraceMs({ PIM_CODING_IDLE_GRACE_MS: "" }, { id: "coding-box" })).toBe(15 * 60_000);
		expect(codingIdleGraceMs({ PIM_CODING_IDLE_GRACE_MS: "30000" }, { id: "coding-box" })).toBe(30_000);
		expect(codingIdleGraceMs({ PIM_CODING_IDLE_GRACE_MS: "0" }, { id: "openshell" })).toBe(0);
		for (const bad of ["soon", "-1", "NaN"]) expect(() => codingIdleGraceMs({ PIM_CODING_IDLE_GRACE_MS: bad }, null)).toThrow(/PIM_CODING_IDLE_GRACE_MS/);
	});

	it("reaches the scheduler Forge is assembled with", () => {
		const assemble = (env: Record<string, string>) => assembleForge({} as never, {} as never, env);
		const box = assemble({ PIM_CODING_BOX_URL: "http://box:8787", PIM_CODING_BOX_TOKEN: "t" });
		expect(box.scheduler.idleGraceMs).toBe(15 * 60_000);
		expect(box.compute?.id).toBe("coding-box");
		expect(assemble({ PIM_CODING_BOX_URL: "http://box:8787", PIM_CODING_BOX_TOKEN: "t", PIM_CODING_IDLE_GRACE_MS: "60000" }).scheduler.idleGraceMs).toBe(60_000);
		const none = assemble({});
		expect(none.scheduler.idleGraceMs).toBe(IDLE_SLOT_GRACE_MS);
		expect(none.compute).toBeNull();
	});
});
