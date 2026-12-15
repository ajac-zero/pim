// A `.openui` file's public link: made view-only by default, updatable to interactive under the same address,
// scoped to the shared file and its roots, and gone when turned off.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@pim/contracts/identity";
import { App } from "../src/app.ts";
import { connect } from "../src/db.ts";
import { MemoryObjectStore } from "../src/objects.ts";
import { bootstrap, freshDatabase } from "./support/fixture.ts";

let app: App;
let p: Principal;

beforeAll(async () => {
	const urls = await freshDatabase();
	app = new App(connect(urls.appUrl), new MemoryObjectStore(), { appKey: "test" });
	p = (await bootstrap(app, "openui-owner")).principal;
});

afterAll(async () => {
	await app.db.end();
});

describe("a .openui file's share link", () => {
	it("is made view-only under the file's folder, and keeps its address when the mode changes", async () => {
		const link = await app.sharing.shareOpenUi(p, "/workspace/boards/today.openui");
		expect(link.mode).toBe("view");
		expect(link.roots).toEqual(["/workspace/boards"]);
		const updated = await app.sharing.shareOpenUi(p, "/workspace/boards/today.openui", { mode: "interactive", roots: ["/workspace/components"] });
		expect(updated.id).toBe(link.id);
		expect(updated.mode).toBe("interactive");
		expect(updated.roots).toEqual(["/workspace/boards", "/workspace/components"]);
		expect((await app.sharing.openUiLink(p, "/workspace/boards/today.openui")).link?.id).toBe(link.id);
		const shown = await app.sharing.readSharedOpenUi(p.ownerId, link.id);
		expect(shown).toMatchObject({ path: "/workspace/boards/today.openui", mode: "interactive" });
	});

	it("refuses a path that is not a .openui file under /workspace, and a root outside it", async () => {
		await expect(app.sharing.shareOpenUi(p, "/workspace/notes.md")).rejects.toThrow(/\.openui file/);
		await expect(app.sharing.shareOpenUi(p, "/workspace/../today.openui")).rejects.toThrow(/\.openui file/);
		await expect(app.sharing.shareOpenUi(p, "/workspace/today.openui", { roots: ["/etc"] })).rejects.toThrow(/folders under \/workspace/);
	});

	it("scopes a link's reads to the shared file and its roots, never arbitrary workspace files", async () => {
		const link = await app.sharing.shareOpenUi(p, "/workspace/boards/today.openui", { mode: "interactive" });
		const scope = (requested: string) => app.sharing.sharedOpenUiScope(p.ownerId, link.id, requested);
		await expect(scope("/workspace/boards/today.openui")).resolves.toMatchObject({ path: "/workspace/boards/today.openui" });
		await expect(scope("/workspace/boards/data.json")).resolves.toMatchObject({ path: "/workspace/boards/data.json" });
		await expect(scope("/workspace/private/notes.md")).rejects.toThrow();
		await expect(scope("/workspace/boards/../private/notes.md")).rejects.toThrow();
		await expect(scope("/etc/passwd")).rejects.toThrow();
		await expect(app.sharing.readSharedOpenUi(p.ownerId, "no-such-link")).rejects.toThrow();
	});

	it("turning the link off ends it", async () => {
		const link = await app.sharing.shareOpenUi(p, "/workspace/boards/today.openui");
		await app.sharing.unshareOpenUi(p, "/workspace/boards/today.openui");
		expect((await app.sharing.openUiLink(p, "/workspace/boards/today.openui")).link).toBeNull();
		await expect(app.sharing.readSharedOpenUi(p.ownerId, link.id)).rejects.toThrow();
	});
});
