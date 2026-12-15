// The canvas tools on a real application database: the app that has the chat open is told to open a file or a static app (a notice), is asked what is open and selected and answers over the
// Live socket (`canvas_answer`), and the files are the person's, in Pim's objects behind /workspace and on their computer too when one is connected. The Relay's bus and the notices' bus are in memory.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { RelayBus, RelayReply, RelayRequest } from "@pim/app/relay";
import { ObjectWorkspace } from "@pim/app/workspace";
import type { Principal } from "@pim/contracts/identity";
import { canvasTools } from "../src/canvas-tools.ts";
import { createStack, type Stack } from "./support/stack.ts";

const CHAT = "chat-1";

let stack: Stack;
let app: App;
let p: Principal;
let ownerId: string;
beforeAll(async () => {
	stack = await createStack();
	app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
	const registered = await app.identity.register({ username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
	ownerId = registered.ownerId;
	p = { kind: "agent", ownerId: registered.ownerId, agentId: "pim" } as Principal;
});
afterAll(async () => {
	await app?.db.end();
	await stack?.drop();
});

const files = () => new ObjectWorkspace({ db: app.db, objects: app.objects, authz: app.identity.authz }, p);
const save = (path: string, text: string) => files().write(path, Buffer.from(text));

/** The tools, run as the chat's agent. `computer` says what the connected computer holds (`null`: none is connected); `answer` is what the browser does with a notice. */
function rig(options: { computer?: Record<string, "file" | "dir"> | null; answer?: (notice: { kind: string; data: any }, answer: (data: object) => void) => void } = {}) {
	const published: { kind: string; data: any }[] = [];
	let said: ((owner: string, said: { kind: string; data?: unknown; connection: string }) => void) | undefined;
	app.notices.connect((owner, notice) => {
		published.push(notice as never);
		options.answer?.(notice as never, (data) => said?.(owner, { kind: "canvas_answer", data, connection: "c1" }));
	}, (handler) => ((said = handler), () => (said = undefined)));
	const held = options.computer;
	const bus = {
		request: async (_owner: string, request: RelayRequest): Promise<RelayReply> => {
			if (held === null || held === undefined) throw new Error("nobody");
			if (request.op === "info") return { ok: true, result: { protocol: 2 } };
			const kind = held[String((request as { args?: { path?: string } }).args?.path)];
			if (!kind) return { ok: false, status: 502, message: "ENOENT: no such file or directory", remote: { code: "ENOENT" } };
			return { ok: true, result: { isDirectory: kind === "dir", size: 1, sha256: null, mtime: 1 } };
		},
	} as unknown as RelayBus;
	const read = (name: string, _description: string, _parameters: unknown, run: (app: App, call: never, args: never) => Promise<unknown>) => ({ name, run }) as never;
	const tools = canvasTools({ ownerId, read, relay: async () => bus }) as unknown as { name: string; run: (app: App, call: never, args: never) => Promise<{ output: { text: string }[]; isError?: boolean }> }[];
	const use = async (name: string, args: object, chat: string | null = CHAT) => {
		// As the tool runner does: a failure is what the model reads.
		const result = await tools.find((t) => t.name === name)!.run(app, { chat, p, api: {}, agentId: null, context: {} } as never, args as never).catch((error: Error) => ({ output: [{ text: error.message }], isError: true }));
		return { text: result.output[0]!.text, isError: result.isError === true };
	};
	return { use, published, names: tools.map((t) => t.name) };
}

describe("the canvas tools", () => {
	it("offers opening a file, a static app, asking what is open and selected, and listing custom components, none of them needing a computer", () => {
		expect(rig().names).toEqual(["canvas_open_file", "canvas_list_open", "canvas_get_selection", "openui_components", "canvas_open_app"]);
	});

	it("lists the registered custom components on demand, and says so when there are none", async () => {
		const { use } = rig();
		expect((await use("openui_components", {})).text).toMatch(/No custom components are registered/);
		await save("/workspace/components/Gauge/component.json", JSON.stringify({
			name: "Gauge",
			description: "Shows a value as a gauge.",
			props: { type: "object", properties: { label: { type: "string" }, value: { type: "number" } }, required: ["label", "value"] },
			events: [{ name: "select" }],
			defaultHeight: 180,
		}));
		await save("/workspace/components/Gauge/index.html", "<p>gauge</p>");
		await save("/workspace/components/Broken/component.json", "{not json");
		const listed = await use("openui_components", {});
		expect(listed.isError).toBe(false);
		expect(listed.text).toContain("Gauge: Shows a value as a gauge. Props: label, value. Events: select. Default height 180px.");
		expect(listed.text).toContain("Broken: invalid component.json");
	});

	it("tells the app that has the chat open to open a file of Pim's, at a line, and refuses what is not a file of the person's", async () => {
		await save("/workspace/src/a.ts", "export {};\n");
		const { use, published } = rig();
		expect((await use("canvas_open_file", { path: "/workspace/src/a.ts", line: 12 })).text).toMatch(/^Asked the app showing this chat to open \/workspace\/src\/a\.ts at line 12/);
		expect(published).toEqual([{ kind: "canvas_open", data: { session: CHAT, path: "/workspace/src/a.ts", line: 12 } }]);
		expect(await use("canvas_open_file", { path: "/etc/passwd" })).toMatchObject({ isError: true, text: expect.stringMatching(/not one of the person's files/) });
		expect(await use("canvas_open_file", { path: "/workspace/src" })).toMatchObject({ isError: true, text: "/workspace/src is not a file." });
		expect(await use("canvas_open_file", { path: "/workspace/src/none.ts" })).toMatchObject({ isError: true, text: expect.stringContaining("ENOENT") });
		expect(published).toHaveLength(1);
		// With no app to say it to, it links the file instead.
		expect((await use("canvas_open_file", { path: "/workspace/src/a.ts" }, null)).text).toMatch(/^No app has this chat open[\s\S]*\[\/workspace\/src\/a\.ts\]/);
	});

	it("asks the app what is open and what is selected, and says so when no app answers", async () => {
		const answering = rig({
			answer: (notice, answer) => {
				if (notice.kind !== "canvas_query") return;
				if (notice.data.what === "tabs") answer({ request: notice.data.request, tabs: [{ path: "/workspace/a.ts", dirty: true }, { path: "/workspace/b.ts", dirty: false }], active: "/workspace/b.ts" });
				else answer({ request: notice.data.request, active: "/workspace/b.ts", selection: { path: "/workspace/b.ts", from: { line: 3, column: 1 }, to: { line: 4, column: 9 }, text: "const x = 1;\nreturn x;" } });
			},
		});
		expect((await answering.use("canvas_list_open", {})).text).toBe("/workspace/a.ts (unsaved changes)\n/workspace/b.ts (shown)");
		expect((await answering.use("canvas_get_selection", {})).text).toBe("/workspace/b.ts: selected from line 3, column 1 to line 4, column 9\nconst x = 1;\nreturn x;");
		expect(answering.published.map((n) => [n.kind, n.data.session, n.data.what])).toEqual([["canvas_query", CHAT, "tabs"], ["canvas_query", CHAT, "selection"]]);
		// No app has the chat open: nothing answers within the time, and the agent is told to link the file instead.
		const silent = rig();
		for (const name of ["canvas_list_open", "canvas_get_selection"]) expect((await silent.use(name, {}, null)).text).toMatch(/^No app has this chat open right now/);
	});

	it("reads strictly from Pim-managed files without falling back to a connected computer", async () => {
		await save("/workspace/only-in-pim.md", "# here\n");
		const { use, published } = rig({ computer: { "/workspace/on-computer.md": "file", "/workspace/folder": "dir" } });
		expect((await use("canvas_open_file", { path: "/workspace/only-in-pim.md" })).isError).toBe(false);
		expect(await use("canvas_open_file", { path: "/workspace/on-computer.md" })).toMatchObject({ isError: true, text: expect.stringContaining("ENOENT") });
		expect(await use("canvas_open_file", { path: "/workspace/nowhere.md" })).toMatchObject({ isError: true, text: expect.stringContaining("ENOENT") });
		expect(published.map((n) => n.data.path)).toEqual(["/workspace/only-in-pim.md"]);
	});

	it("opens a static app from Pim's files in the canvas, with the folder of documents it edits, and makes its link reusable", async () => {
		await save("/workspace/apps/planner/index.html", "<h1>Planner</h1>");
		await save("/workspace/apps/planner/pim-app.json", JSON.stringify({ title: "Planner" }));
		await save("/workspace/documents/plan.md", "# Plan\n");
		const { use, published } = rig();
		const opened = await use("canvas_open_app", { root: "/workspace/apps/planner", documentRoot: "/workspace/documents" });
		expect(opened.isError).toBe(false);
		const listed = await app.computerApps.list(p);
		const planner = listed.find((a) => a.root === "/workspace/apps/planner")!;
		expect(planner).toMatchObject({ title: "Planner", entry: "index.html", documentRoot: "/workspace/documents", link: `/computer-apps/${planner.id}` });
		expect(opened.text).toContain(`[Planner](/computer-apps/${planner.id})`);
		expect(published).toEqual([{ kind: "pimos_open", data: { chatId: CHAT, target: { kind: "computer-app", appId: planner.id } } }]);
		// A document in the folder it was given before opens in it; the app, and the documents it edits, are the files the person's editor and the app read and write.
		const document = await use("canvas_open_app", { root: "/workspace/apps/planner", document: "/workspace/documents/plan.md" });
		expect(document.isError).toBe(false);
		expect(published.at(-1)).toEqual({ kind: "pimos_open", data: { chatId: CHAT, target: { kind: "computer-app", appId: planner.id, document: "/workspace/documents/plan.md" } } });
		expect(await app.computerApps.file({ kind: "user", ownerId: p.ownerId, role: "admin", sessionId: "s" } as Principal, planner.id, "read", { path: "/workspace/documents/plan.md" })).toMatchObject({ text: "# Plan\n" });
		// What cannot be opened says why: no folder to open a document in, a folder that is not an app, one that is not under /workspace, and a document outside the folder it was given.
		await save("/workspace/apps/bare/index.html", "x");
		expect(await use("canvas_open_app", { root: "/workspace/apps/bare", document: "/workspace/documents/plan.md" })).toMatchObject({ isError: true, text: expect.stringContaining("documentRoot") });
		expect(await use("canvas_open_app", { root: "/workspace/apps/nothing" })).toMatchObject({ isError: true, text: expect.stringContaining("ENOENT") });
		expect(await use("canvas_open_app", { root: "/etc" })).toMatchObject({ isError: true, text: expect.stringContaining("/workspace/") });
		expect(await use("canvas_open_app", { root: "/workspace/apps/planner", document: "/workspace/apps/planner/index.html" })).toMatchObject({ isError: true });
		expect(published).toHaveLength(2);
	});
});
