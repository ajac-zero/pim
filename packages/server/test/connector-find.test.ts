import { describe, expect, it } from "vitest";
import { findApps } from "../src/connector-admin-tools.ts";
import type { DirectoryApp } from "../src/connector-service.ts";
import { POPULAR_APPS } from "../src/native/popular-apps.ts";

const app = (ref: string, name: string, description = ""): DirectoryApp => ({ ref, name, description, url: `https://${ref.replace("/", ".")}.test/mcp`, custom: false, icon: null, category: null });

describe("findApps", () => {
	it("puts the app named as asked first, then names with every word, then some, then descriptions, and nothing else", () => {
		const directory = [
			app("x/journal", "Journal", "Daily notes and reflections."),
			app("x/apple-notes", "Apple Notes"),
			app("x/notes-sync", "Sync for Notes and Docs"),
			app("x/linear", "Linear", "Issues."),
			app("x/notes", "Notes"),
		];
		expect(findApps(directory, "notes").map((found) => found.ref)).toEqual(["x/notes", "x/apple-notes", "x/notes-sync", "x/journal"]);
		expect(findApps(directory, "Apple notes").map((found) => found.ref)).toEqual(["x/apple-notes", "x/notes-sync", "x/notes", "x/journal"]);
		expect(findApps(directory, "spotify")).toEqual([]);
	});

	it("offers Monid as pim.apps/monid, discoverable by name, with no admin client needed", () => {
		const monid = POPULAR_APPS.filter((a) => a.id === "monid");
		expect(monid).toHaveLength(1);
		expect(monid[0]).toMatchObject({
			name: "Monid",
			description: "Discover, inspect, and run 4,500+ pay-per-call data, search, enrichment, and media tools.",
			url: "https://mcp.monid.ai/v1",
			category: "research",
		});
		// Standard MCP OAuth with dynamic registration: no custom client, so the directory always offers it.
		expect(monid[0]!.client).toBeUndefined();
		expect(monid[0]!.icon).toMatch(/^data:image\/svg\+xml,/);
		// The directory stays alphabetical by id, Monid between monday.com and Neon.
		const ids = POPULAR_APPS.map((a) => a.id);
		expect(ids).toEqual([...ids].sort());
		expect(ids.slice(ids.indexOf("monid") - 1, ids.indexOf("monid") + 2)).toEqual(["monday", "monid", "neon"]);
		// As ConnectorService.directory builds it with no admin OAuth apps set, addressed by its official ref.
		const directory: DirectoryApp[] = POPULAR_APPS.filter((a) => typeof a.client !== "object").map((a) => ({ ref: `pim.apps/${a.id}`, name: a.name, description: a.description, url: a.url, custom: false, icon: a.icon, category: a.category }));
		expect(directory.find((a) => a.ref === "pim.apps/monid")).toMatchObject({ name: "Monid", url: "https://mcp.monid.ai/v1", custom: false, category: "research" });
		expect(findApps(directory, "Monid").map((found) => found.ref)).toContain("pim.apps/monid");
		expect(findApps(directory, "Monid")[0]!.ref).toBe("pim.apps/monid");
		expect(findApps(directory, "monid")[0]!.ref).toBe("pim.apps/monid");
	});
});
