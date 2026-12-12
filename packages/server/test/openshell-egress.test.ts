import { BUILD_EGRESS } from "@pim/coding/workspace/egress";
import { describe, expect, it } from "vitest";
import { harnessEgress, workspaceEgress } from "../src/openshell.ts";

// What a deployment gives every coding workspace to reach: the broker, what the environment is built from, and the operator's own hosts. Without the build hosts mise and pnpm fail with "Permission denied" at the first connection.
describe("a coding workspace's egress", () => {
	it("is the git broker, every host the environment is built from, and what the deployment adds, once each in that order", () => {
		const hosts = workspaceEgress("https://pim.example.com:8443/", " git.internal , ,registry.example ");
		expect(hosts.slice(0, 1)).toEqual(["pim.example.com:8443"]);
		expect(hosts.slice(1, 1 + BUILD_EGRESS.length)).toEqual([...BUILD_EGRESS]);
		expect(hosts.slice(1 + BUILD_EGRESS.length)).toEqual(["git.internal", "registry.example"]);
		expect(workspaceEgress("", undefined)).toEqual([...BUILD_EGRESS]);
	});

	it("has the hosts that fetching Node 26 and pnpm 12 through mise, and a dependency install, reach (found by running them behind a gateway that refused everything else)", () => {
		for (const host of ["mise-versions.jdx.dev", "nodejs.org", "github.com", "api.github.com", "objects.githubusercontent.com", "registry.npmjs.org"]) expect(BUILD_EGRESS).toContain(host);
		// Plain lowercase host names, once each: nothing the gateway would read as an address, a wildcard or a port.
		for (const host of BUILD_EGRESS) expect(host).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
		expect(new Set(BUILD_EGRESS).size).toBe(BUILD_EGRESS.length);
	});

	it("adds the vendor hosts of a CLI harness and nothing for Pi or Amp", () => {
		expect(harnessEgress("claude-code")).toEqual(expect.arrayContaining(["api.anthropic.com"]));
		expect(harnessEgress("codex")).toEqual(expect.arrayContaining(["api.openai.com"]));
		expect(harnessEgress("antigravity")).toEqual(expect.arrayContaining(["accounts.google.com", "oauth2.googleapis.com", "cloudcode-pa.googleapis.com"]));
		expect(harnessEgress("muse")).toEqual(["api.meta.ai", "auth.meta.com"]);
		expect(harnessEgress("mistral-vibe")).toEqual(["api.mistral.ai", "auth.mistral.ai"]);
		expect(harnessEgress("pi")).toEqual([]);
		expect(harnessEgress("amp")).toEqual([]);
	});
});
