// An agent's turn in a space that has no computer: its files under /workspace are the objects behind them, which the person's files screen and code editor read and write too. The file tools,
// skills (the built-in ones as files, and the person's own, listed from the next turn), the changes the person makes in the editor, and what a person is told of the shell they do not have.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider } from "./support/faux.ts";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, replied, startNats } from "./support/stack.ts";

const real = describeWith(hasNats());
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

real("an agent in a space with no computer", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let chatId: string;
	let n = 0;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const entries = async (chat = chatId) => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chat])).rows[0];
		return JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};
	const results = async (tool: string) =>
		(JSON.parse(await entries()) as { model?: { role: string; toolName?: string; content: { text?: string }[] }[] }[]).flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => m.content.map((c) => c.text ?? "").join("")));
	/** A turn that runs the calls one after another, and ends with its reply. The first approval it files is decided as `decide` says. */
	const turn = async (words: string, calls: ReturnType<typeof fauxToolCall>[], decide?: { approve: boolean }) => {
		faux.setResponses([...calls.map((call) => toolUse(call)), fauxAssistantMessage(`done ${++n}`)] as never);
		const mine = n;
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${mine}`, text: words })).status).toBe(202);
		if (decide) {
			const filed = await waitFor("the approval", async () => (await d.stack.admin.query("SELECT id FROM pim_app.approvals WHERE state = 'waiting' AND public_chat_id = $1", [chatId])).rows[0], 60_000);
			expect((await web.call("POST", `/api/approvals/${filed.id}/decision`, { approve: decide.approve })).status).toBe(200);
		}
		await waitFor(`the turn "${words}" to end`, async () => (replied(await entries(), `done ${mine}`) ? true : undefined), 90_000);
	};
	const listed = async (path: string) => ((await web.call("GET", `/api/files?path=${encodeURIComponent(path)}`)).json.entries as { name: string; type: string }[]).map((e) => `${e.type} ${e.name}`);
	const content = async (path: string) => (await web.call("GET", `/api/files/content?path=${encodeURIComponent(path)}`)).json as string;
	const put = (path: string, text: string) => fetch(`${web.base}/api/files/content?path=${encodeURIComponent(path)}`, { method: "PUT", headers: { "x-pim-ingress-secret": web.ingress, cookie: web.cookie, origin: web.base }, body: text });
	const told = async () => (JSON.parse(await entries()) as { model?: { role: string; content: unknown }[] }[]).flatMap((e) => e.model ?? []).filter((m) => m.role === "user" && JSON.stringify(m.content).includes("[Files you changed since your last turn]")).map((m) => JSON.stringify(m.content));

	beforeAll(async () => {
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "ingress" };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate");
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate") });
	}, 180_000);
	afterAll(async () => {
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
	}, 60_000);

	it("writes, reads, edits, lists, finds and searches its files, which the files screen shows too, and is refused what is stale or outside", async () => {
		const text = "alpha\nbeta\n";
		await turn("keep notes", [
			fauxToolCall("file_write", { path: "/workspace/notes/a.md", content: text, expectedHash: "absent" }),
			fauxToolCall("file_read", { path: "/workspace/notes/a.md" }),
			fauxToolCall("file_edit", { path: "/workspace/notes/a.md", edits: [{ oldText: "beta", newText: "BETA" }] }),
			fauxToolCall("file_list", { path: "/workspace/notes" }),
			fauxToolCall("file_find", { pattern: "**/*.md" }),
			fauxToolCall("file_search", { query: "beta", ignoreCase: true }),
		]);
		expect((await results("file_write"))[0]).toBe("Wrote /workspace/notes/a.md (11 bytes).");
		expect((await results("file_read"))[0]).toBe(`alpha\nbeta\n\nsha256 of the whole file: ${sha(text)}`);
		expect((await results("file_edit"))[0]).toBe("Edited /workspace/notes/a.md.");
		expect((await results("file_list"))[0]).toBe("file a.md (11 bytes)");
		// The built-in skills are files too, which nobody has written over.
		expect((await results("file_find"))[0]).toBe("/workspace/notes/a.md\n/workspace/skills/computer-apps/SKILL.md\n/workspace/skills/shared-documents/SKILL.md");
		expect((await results("file_search"))[0]).toBe("/workspace/notes/a.md:2: BETA");
		// The files screen is the same files, and a folder is what the paths under it say.
		expect(await content("/workspace/notes/a.md")).toBe("alpha\nBETA\n");
		expect(await listed("/workspace")).toContain("directory notes");

		await turn("be careless", [
			fauxToolCall("file_write", { path: "/workspace/notes/a.md", content: "mine", expectedHash: sha(text) }),
			fauxToolCall("file_write", { path: "/workspace/notes/a.md", content: "mine", expectedHash: "absent" }),
			fauxToolCall("file_edit", { path: "/workspace/notes/a.md", edits: [{ oldText: "nowhere", newText: "x" }] }),
			fauxToolCall("file_write", { path: "/etc/passwd", content: "x" }),
			fauxToolCall("file_read", { path: "/workspace/notes" }),
			fauxToolCall("file_read", { path: "/workspace/notes/none.md" }),
			fauxToolCall("shell", { command: "ls" }),
			fauxToolCall("browser_open", { url: "https://example.com" }),
		]);
		const [stale, exists] = (await results("file_write")).slice(-3);
		expect(JSON.parse(stale!)).toMatchObject({ error: "conflict", code: "hash_mismatch", path: "/workspace/notes/a.md", currentHash: sha("alpha\nBETA\n") });
		expect(JSON.parse(exists!)).toMatchObject({ code: "exists" });
		expect((await results("file_write")).at(-1)).toMatch(/not one of the person's files/);
		expect((await results("file_edit")).at(-1)).toContain("the text to replace was not found");
		expect((await results("file_read"))[1]).toBe("/workspace/notes is a folder: list it with file_list.");
		expect((await results("file_read"))[2]).toContain("ENOENT");
		// What needs a computer says so, and the chat goes on.
		expect((await results("shell"))[0]).toMatch(/Unavailable: shell.*none is connected/);
		expect((await results("browser_open"))[0]).toMatch(/Unavailable: browser/);
		expect(await content("/workspace/notes/a.md")).toBe("alpha\nBETA\n");
	}, 240_000);

	it("deletes a file once the person's permission allows it, and asks them first when it is set to ask", async () => {
		await turn("make files", [
			fauxToolCall("file_write", { path: "/workspace/tmp/one.txt", content: "1" }),
			fauxToolCall("file_write", { path: "/workspace/tmp/two.txt", content: "2" }),
			fauxToolCall("file_write", { path: "/workspace/tmp/sub/three.txt", content: "3" }),
		]);
		// On by default: it runs, and a folder goes only when asked to take what is in it.
		await turn("delete one", [fauxToolCall("file_delete", { path: "/workspace/tmp/one.txt" }), fauxToolCall("file_delete", { path: "/workspace/tmp/sub" }), fauxToolCall("file_delete", { path: "/workspace" })]);
		expect((await results("file_delete"))).toEqual(["Deleted /workspace/tmp/one.txt.", expect.stringMatching(/^It failed: .*recursive: true/), "/workspace itself can't be deleted."]);
		expect(await listed("/workspace/tmp")).toEqual(["directory sub", "file two.txt"]);
		// Ask: nothing is deleted until a person decides, and a refusal deletes nothing.
		expect((await web.call("PUT", "/api/permissions", { app: null, tool: "file_delete", permission: "ask" })).status).toBe(200);
		await turn("delete two", [fauxToolCall("file_delete", { path: "/workspace/tmp/two.txt" })], { approve: false });
		expect(await listed("/workspace/tmp")).toEqual(["directory sub", "file two.txt"]);
		await turn("delete the folder", [fauxToolCall("file_delete", { path: "/workspace/tmp", recursive: true })], { approve: true });
		expect(await listed("/workspace/tmp")).toEqual([]);
		expect((await results("file_delete")).at(-1)).toBe("Deleted /workspace/tmp.");
	}, 240_000);

	it("reads the built-in skills as files, and lists a skill it writes from its next turn, a changed one, and one that replaces a built-in", async () => {
		const prompt = await entries();
		expect(prompt).toContain("Skills in /workspace/skills (read SKILL.md with file_read when relevant):");
		expect(prompt).toContain("- computer-apps (/workspace/skills/computer-apps/SKILL.md): Build and open static multi-file apps");
		// What it is told of its files: /workspace is where they are kept, and what the shell would be used for goes through the file and canvas tools.
		expect(prompt).toContain("`/workspace` is their durable file workspace, kept in Pim");
		expect(prompt).toContain("canvas_open_app");
		expect(prompt).not.toContain("pim skills list");
		await turn("read the skills", [fauxToolCall("file_read", { path: "/workspace/skills/computer-apps/SKILL.md" }), fauxToolCall("file_list", { path: "/workspace/skills" })]);
		expect((await results("file_read")).at(-1)).toContain("# Computer apps");
		expect((await results("file_read")).at(-1)).toMatch(/sha256 of the whole file: [0-9a-f]{64}/);
		expect((await results("file_list")).at(-1)).toContain("dir  computer-apps/");

		const skill = "---\nname: weekly-report\ndescription: How to write the weekly report\n---\nSummarize the week.\n";
		await turn("keep a skill", [fauxToolCall("file_write", { path: "/workspace/skills/weekly-report/SKILL.md", content: skill })]);
		await turn("and the next turn", []);
		expect(await entries()).toContain("- weekly-report (/workspace/skills/weekly-report/SKILL.md): How to write the weekly report");
		await turn("change it", [fauxToolCall("file_edit", { path: "/workspace/skills/weekly-report/SKILL.md", edits: [{ oldText: "How to write the weekly report", newText: "Friday's report" }] })]);
		await turn("and the next turn", []);
		expect(await entries()).toContain("- weekly-report (/workspace/skills/weekly-report/SKILL.md): Friday's report");
		await turn("read it", [fauxToolCall("file_read", { path: "/workspace/skills/weekly-report/SKILL.md" })]);
		expect((await results("file_read")).at(-1)).toContain("Summarize the week.");

		// Their own version of a built-in skill is what is listed and read from then on.
		await turn("replace a built-in", [fauxToolCall("file_write", { path: "/workspace/skills/shared-documents/SKILL.md", content: "---\nname: shared-documents\ndescription: My way with documents\n---\nMine.\n" })]);
		await turn("and the next turn", []);
		expect(await entries()).toContain("- shared-documents (/workspace/skills/shared-documents/SKILL.md): My way with documents");
		await turn("read it", [fauxToolCall("file_read", { path: "/workspace/skills/shared-documents/SKILL.md" })]);
		expect((await results("file_read")).at(-1)).toContain("Mine.");
	}, 300_000);

	it("tells the agent what the person changed in the code editor, with the diff, with their next message and once", async () => {
		const path = "/workspace/notes/plan.md";
		await turn("read the plan", [fauxToolCall("file_write", { path, content: "alpha\nbeta\ngamma\n" }), fauxToolCall("file_read", { path })]);
		const before = (await told()).length;
		// The person edits it in the canvas's code editor: a write to the files route, as `web/src/lib/file-session.ts` makes.
		expect((await put(path, "alpha\nBETA\ngamma\ndelta\n")).status).toBe(200);
		await turn("what do you think now?", []);
		const blocks = await told();
		expect(blocks).toHaveLength(before + 1);
		expect(blocks.at(-1)).toContain("/workspace/notes/plan.md (changed)");
		expect(blocks.at(-1)).toContain("-beta");
		expect(blocks.at(-1)).toContain("+BETA");
		expect(blocks.at(-1)).toContain("+delta");
		expect(blocks.at(-1)).toContain("what do you think now?");
		// Told once, and what the agent itself did is not a change.
		await turn("edit it", [fauxToolCall("file_edit", { path, edits: [{ oldText: "delta", newText: "epsilon" }] })]);
		await turn("anything else?", []);
		expect(await told()).toHaveLength(before + 1);
		// A deleted file is told as deleted, by the files screen's own delete.
		expect((await web.call("DELETE", `/api/files?path=${encodeURIComponent(path)}`)).status).toBe(200);
		await turn("still there?", []);
		expect((await told()).at(-1)).toContain("/workspace/notes/plan.md (deleted)");
	}, 240_000);
});
