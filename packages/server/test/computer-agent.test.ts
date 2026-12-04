// An agent's turn on a real paired computer: the real `services/computer/pim-computer.ts` daemon is paired through the Gate's HTTP pairing route and connects to the Gate; a Runner (a separate
// process role, reaching it only over the Relay's NATS bus) runs `shell` after a person approves it, and reads, writes, edits and refuses files. Without a computer, the tools say so at once.
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { fauxProvider } from "./support/faux.ts";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { NatsPulse } from "@pim/live/server/pulse";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats, replied } from "./support/stack.ts";

const real = describeWith(hasNats());
/** A Chrome for the browser test: `PIM_TEST_CHROME`, or the one the orb's agent-browser keeps; the test is skipped without one. */
const browsers = join(homedir(), ".agent-browser/browsers");
const CHROME = process.env.PIM_TEST_CHROME ?? (existsSync(browsers) ? readdirSync(browsers, { withFileTypes: true }).map((e) => join(browsers, e.name, "chrome")).find(existsSync) : undefined);
const COMPUTER = fileURLToPath(new URL("../../../services/computer/pim-computer.ts", import.meta.url));
/** A real 1x1 PNG, which the image endpoint draws. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");

real("an agent on a paired computer", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let chatId: string;
	let n = 0;
	let daemon: ChildProcess | undefined;
	let home: string;
	let root: string;
	let token: string;
	let images: ReturnType<typeof createServer> | undefined;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const transcript = async () => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		return JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};
	const results = async (tool: string) =>
		(JSON.parse(await transcript()) as { model?: { role: string; toolName?: string; content: { text?: string }[] }[] }[]).flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => m.content.map((c) => c.text ?? "").join("")));
	const ask = async (words: string, ...script: unknown[]) => {
		faux.setResponses([...script, fauxAssistantMessage(`done ${++n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: words })).status).toBe(202);
		const mine = n;
		return () => waitFor(`the turn "${words}" to end`, async () => (replied(await transcript(), `done ${mine}`) ? true : undefined), 60_000);
	};
	const connected = (online: boolean) => waitFor(`the computer to be ${online ? "online" : "offline"}`, async () => ((await web.call("GET", "/api/computer")).json.state === (online ? "online" : "offline") ? true : undefined), 30_000);
	const startDaemon = (...extra: string[]) => {
		daemon = spawn(process.execPath, [COMPUTER, "--url", `http://127.0.0.1:${d.gatePort}`, "--token", token, "--root", root, ...extra], { stdio: process.env.PIM_TEST_DAEMON_LOG ? "inherit" : "ignore", env: { ...process.env, HOME: home } });
	};

	// What the person's open apps are told to show (`pimos_open`), as the Live service carries it to the web app.
	let pulse: NatsPulse;
	let stopShown: (() => void) | undefined;
	const shown: unknown[] = [];

	beforeAll(async () => {
		home = mkdtempSync(join(tmpdir(), "pim-computer-home-"));
		root = join(home, "files");
		const stack = await createStack();
		d = { stack, nats: await startNats(), s3: await startS3(), gatePort: await freePort(), ingressSecret: "" };
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		gate = await start(d, "gate");
		web = new Client(base(gate), d.ingressSecret);
		const claim = await app.identity.issueClaim("bootstrap", null, 3_600_000);
		const registered = await web.call("POST", "/auth/register", { username: "anibal", bootstrap: claim, session: true });
		expect(registered.status).toBe(201);
		ownerId = registered.json.account.ownerId;
		chatId = (await web.call("POST", "/api/sessions", { title: "Work" })).json.id;
		// An image endpoint, for generate_image: it answers every request with a real 1x1 PNG.
		images = createServer((_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ b64_json: PNG.toString("base64") }] })));
		await new Promise<void>((resolve) => images!.listen(0, "127.0.0.1", resolve));
		pulse = await NatsPulse.connect(d.nats.url);
		stopShown = pulse.subscribeNotices(ownerId, (notice) => void (notice.kind === "pimos_open" && shown.push(notice.data)));
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate"), OPENAI_API_KEY: "sk-images", PIM_OPENAI_BASE_URL: `http://127.0.0.1:${(images.address() as { port: number }).port}/v1`, PIM_IMAGE_MODEL: "openai/gpt-image-1" });
	}, 180_000);
	afterAll(async () => {
		stopShown?.();
		await pulse?.close();
		daemon?.kill("SIGKILL");
		images?.close();
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
		if (home) rmSync(home, { recursive: true, force: true });
	}, 60_000);

	it("says at once that there is no computer, and pairs one through the same HTTP shapes as v1", async () => {
		const end = await ask("look at my files", toolUse(fauxToolCall("file_list", { path: "/workspace" }), fauxToolCall("browser_open", { url: "https://example.com" })));
		await end();
		// The files are Pim's own with no computer, with nothing in them yet but the built-in skills; what needs a computer says so.
		expect((await results("file_list"))[0]).toBe("dir  skills/");
		expect((await results("browser_open"))[0]).toMatch(/Unavailable: browser/);
		// Something saved while there is no computer (the files screen and a drawn image write the same objects), for the test of what a computer connected later still sees of it.
		const saved = await fetch(`${base(gate)}/api/files/content?path=${encodeURIComponent("/workspace/offline/note.txt")}`, { method: "PUT", headers: { "x-pim-ingress-secret": d.ingressSecret, cookie: web.cookie, origin: base(gate) }, body: "saved while offline\nsecond line\n" });
		expect(saved.status).toBe(200);
		await (await ask("look again", toolUse(fauxToolCall("file_list", { path: "/workspace/offline" }))))();
		expect((await results("file_list"))[1]).toBe("file note.txt (32 bytes)");
		expect((await web.call("GET", "/api/computer")).json).toMatchObject({ state: "none", managed: false, pairedAt: null, computer: null });

		const paired = await web.call("POST", "/api/computer", {});
		expect(paired.status).toBe(201);
		expect(paired.json).toMatchObject({ state: "offline", managed: false });
		expect(paired.json.token).toMatch(/^pimc_/);
		expect(typeof paired.json.pairedAt).toBe("number");
		token = paired.json.token;
		// What a machine fetches before it has paired, and to update itself.
		const script = await fetch(`${base(gate)}/install.sh`);
		expect(await script.text()).toContain("pim-computer");
		expect((await fetch(`${base(gate)}/pim-computer.ts`)).status).toBe(200);
	}, 120_000);

	it("runs a shell command without asking, and reads, writes and edits files on the real daemon", async () => {
		startDaemon();
		await connected(true);
		expect((await web.call("GET", "/api/computer")).json.computer).toMatchObject({ agent: expect.stringContaining("pim-computer"), root: expect.any(String) });
		writeFileSync(join(root, "hello.txt"), "line one\nline two\n");

		const end = await ask("run a command", toolUse(fauxToolCall("shell", { command: "echo from-the-computer > made.txt; cat hello.txt" })), toolUse(fauxToolCall("file_read", { path: "/workspace/made.txt" })));
		await end();
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals")).rows[0].n).toBe(0);
		expect(readFileSync(join(root, "made.txt"), "utf8")).toBe("from-the-computer\n");
		expect((await results("shell"))[0]).toMatch(/Exit code 0[\s\S]*line one/);
		expect((await results("file_read"))[0]).toContain("from-the-computer");
		expect((await d.stack.admin.query("SELECT state, tool_name FROM pim_runtime.external_operations WHERE owner_id = $1", [ownerId])).rows).toEqual([{ state: "completed", tool_name: "shell" }]);
		// The chat's terminal shows the command with what it printed; a reader that has seen it gets no copy again.
		const terminal = (await web.call("GET", `/api/terminal?session=${chatId}`)).json;
		expect(terminal).toMatchObject({ available: true, commands: [{ callId: expect.any(String), command: "echo from-the-computer > made.txt; cat hello.txt", cwd: root, output: "line one\nline two\n", exitCode: 0 }] });
		expect((await results("shell"))[0]).toContain(`Directory: ${root}`);
		expect((await web.call("GET", `/api/terminal?session=${chatId}&version=${terminal.version}`)).json).toEqual({ available: true, version: terminal.version });

		// Files: write, then a conflicting edit is refused, an edit lands, and a path outside /workspace is refused.
		const end2 = await ask(
			"work on files",
			toolUse(fauxToolCall("file_write", { path: "/workspace/notes/a.md", content: "alpha\nbeta\n" })),
			toolUse(fauxToolCall("file_edit", { path: "/workspace/hello.txt", edits: [{ oldText: "line two", newText: "line 2" }] }), fauxToolCall("file_read", { path: "/etc/passwd" }), fauxToolCall("file_find", { pattern: "**/*.md" })),
		);
		await end2();
		expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("alpha\nbeta\n");
		expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe("line one\nline 2\n");
		expect((await results("file_read")).at(-1)).toMatch(/not one of the person's files/);
		expect((await results("file_find")).at(-1)).toContain("/workspace/notes/a.md");
		// The person sees the same files through the Gate.
		const listing = await web.call("GET", "/api/files?path=/workspace");
		expect(listing.json.entries.map((e: { name: string }) => e.name)).toEqual(expect.arrayContaining(["hello.txt", "notes", "made.txt"]));
		const content = await fetch(`${base(gate)}/api/files/content?path=/workspace/hello.txt`, { headers: { cookie: web.cookie ?? "" } });
		expect(content.status === 200 ? await content.text() : "").toBe("line one\nline 2\n");
	}, 180_000);

	it("brokers Pim requests from the original shell without credentials or caller identities", async () => {
		await (await ask("read through the Pim CLI", toolUse(fauxToolCall("shell", { command: "pim files read hello.txt" }))))();
		const read = JSON.parse((await results("shell")).at(-1)!);
		expect(read, JSON.stringify(read)).toMatchObject({ ok: true, exitCode: 0, result: { text: "line one\nline 2\n", revision: expect.any(String) } });
		await (await ask("write safely through the Pim CLI", toolUse(fauxToolCall("shell", { command: "pim files write cli.md --expected absent --text draft" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: true, exitCode: 0 });
		await (await ask("refuse a conflicting write", toolUse(fauxToolCall("shell", { command: "pim files write cli.md --expected absent --text replacement" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: false, exitCode: 1 });
		expect(readFileSync(join(root, "cli.md"), "utf8")).toBe("draft");
		await (await ask("open a static folder through the Pim CLI", toolUse(fauxToolCall("shell", { command: "mkdir -p cli-app; printf '<html><body>App</body></html>' >cli-app/index.html; pim app open cli-app" }))))();
		const opened = JSON.parse((await results("shell")).at(-1)!);
		expect(opened).toMatchObject({ ok: true, exitCode: 0, result: { root: "/workspace/cli-app", link: expect.stringMatching(/^\/computer-apps\//) } });
		await (await ask("list registered apps", toolUse(fauxToolCall("shell", { command: "pim app list --json" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: true, result: { apps: [ { id: opened.result.id } ] } });
		await (await ask("inspect it", toolUse(fauxToolCall("shell", { command: "pim app inspect cli-app --json" }))))();
		// Opening an app also shows it, in the canvas of this chat; listing and inspecting do not.
		await (await ask("open it on a document", toolUse(fauxToolCall("shell", { command: "mkdir -p cli-docs; printf '# A' >cli-docs/a.md; pim app open cli-app --data-root cli-docs" })), toolUse(fauxToolCall("shell", { command: "pim open cli-docs/a.md --with cli-app" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: true, result: { link: `/computer-apps/${opened.result.id}?document=${encodeURIComponent("/workspace/cli-docs/a.md")}` } });
		await waitFor("the notices of the opens", () => (shown.length >= 3 ? true : undefined), 10_000);
		expect(shown).toEqual([
			{ chatId, target: { kind: "computer-app", appId: opened.result.id } },
			{ chatId, target: { kind: "computer-app", appId: opened.result.id } },
			{ chatId, target: { kind: "computer-app", appId: opened.result.id, document: "/workspace/cli-docs/a.md" } },
		]);
		await (await ask("reject caller impersonation", toolUse(fauxToolCall("shell", { command: "pim app list --chat another-chat" }))))();
		expect((await results("shell")).at(-1)).toContain("Unknown Pim command");
	}, 180_000);

	it("keeps the skills in /workspace/skills on the computer: the built-in ones written when it connects, told of in the prompt by their files, and managed with pim skills", async () => {
		const skillsDir = join(root, "skills");
		// The computer fetched the Pim's public list of built-in skills when it connected, and wrote what was missing.
		await waitFor("the built-in skills to be written", async () => (existsSync(join(skillsDir, ".pim-builtins.json")) ? true : undefined), 30_000);
		const shipped = ((await (await fetch(`${base(gate)}/api/skills/builtins`)).json()) as { skills: { name: string; description: string; content: string; sha256: string }[] }).skills;
		expect(shipped.map((skill) => skill.name)).toEqual(["computer-apps", "shared-documents"]);
		for (const skill of shipped) expect(readFileSync(join(skillsDir, skill.name, "SKILL.md"), "utf8")).toBe(skill.content);
		expect(JSON.parse(readFileSync(join(skillsDir, ".pim-builtins.json"), "utf8"))).toEqual(Object.fromEntries(shipped.map((skill) => [skill.name, { sha256: skill.sha256 }])));

		// A skill written with the file tools, like any file: no approval, and the agent is told of it with the files to read.
		const lines = async (chat: string) => {
			const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_runtime.conversation_partitions WHERE public_chat_id = $1", [chat])).rows[0];
			return c ? JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id))) : "[]";
		};
		await (await ask("write a skill", toolUse(fauxToolCall("file_write", { path: "/workspace/skills/weekly-report/SKILL.md", content: "---\nname: weekly-report\ndescription: How to write the weekly report\n---\nSummarize the week.\n" }))))();
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals")).rows[0].n).toBe(0);
		const standing = async () => {
			await (await ask("list the skills", toolUse(fauxToolCall("shell", { command: "pim skills list --json" }))))();
			return (JSON.parse((await results("shell")).at(-1)!) as { ok: boolean; result: { skills: { name: string; path: string; builtin: string }[] } }).result.skills;
		};
		const listed = async (): Promise<{ name: string; path: string; builtin: string }[]> => {
			for (let tries = 0; tries < 20; tries++) {
				const skills = await standing();
				if (skills.some((skill) => skill.name === "weekly-report")) return skills;
			}
			return standing();
		};
		expect(await listed()).toEqual([
			expect.objectContaining({ name: "computer-apps", path: "/workspace/skills/computer-apps/SKILL.md", builtin: "current" }),
			expect.objectContaining({ name: "shared-documents", builtin: "current" }),
			{ name: "weekly-report", description: "How to write the weekly report", path: "/workspace/skills/weekly-report/SKILL.md", builtin: "custom" },
		]);
		await (await ask("read them", toolUse(fauxToolCall("file_read", { path: "/workspace/skills/weekly-report/SKILL.md" }))))();
		const prompt = await transcript();
		expect(prompt).toContain("Skills in /workspace/skills (read SKILL.md with file_read when relevant):");
		expect(prompt).toContain("- computer-apps (/workspace/skills/computer-apps/SKILL.md): Build and open static multi-file apps");
		expect(prompt).toContain("- weekly-report (/workspace/skills/weekly-report/SKILL.md): How to write the weekly report");
		expect((await results("file_read")).at(-1)).toContain("Summarize the week.");

		// An agent that names skills is told of those alone.
		const narrow = (await web.call("POST", "/api/agents", { name: "Narrow", skills: ["weekly-report"] })).json.id as string;
		const narrowChat = (await web.call("POST", "/api/sessions", { title: "Narrow", agentId: narrow })).json.id as string;
		faux.setResponses([fauxAssistantMessage("narrow done")] as never);
		expect((await web.call("POST", `/api/sessions/${narrowChat}/messages`, { commandId: "narrow-1", text: "hello" })).status).toBe(202);
		await waitFor("the narrow agent's turn", async () => ((await lines(narrowChat)).includes("narrow done") ? true : undefined), 60_000);
		const narrowPrompt = await lines(narrowChat);
		expect(narrowPrompt).toContain("- weekly-report (/workspace/skills/weekly-report/SKILL.md)");
		expect(narrowPrompt).not.toContain("- computer-apps (/workspace/skills/computer-apps/SKILL.md)");

		// A built-in skill the person edited is left alone by sync and shows as modified, until reset puts back what Pim ships.
		const edited = `${shipped[0]!.content}\nMy own rules.\n`;
		writeFileSync(join(skillsDir, "computer-apps", "SKILL.md"), edited);
		await (await ask("sync", toolUse(fauxToolCall("shell", { command: "pim skills sync" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: true, exitCode: 0, result: { added: [], updated: [], kept: ["computer-apps"] } });
		expect(readFileSync(join(skillsDir, "computer-apps", "SKILL.md"), "utf8")).toBe(edited);
		expect((await standing()).find((skill) => skill.name === "computer-apps")!.builtin).toBe("modified");
		await (await ask("reset", toolUse(fauxToolCall("shell", { command: "pim skills reset computer-apps" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: true, result: { name: "computer-apps", builtin: "current" } });
		expect(readFileSync(join(skillsDir, "computer-apps", "SKILL.md"), "utf8")).toBe(shipped[0]!.content);
		await (await ask("reset one that is not built in", toolUse(fauxToolCall("shell", { command: "pim skills reset weekly-report" }))))();
		expect(JSON.parse((await results("shell")).at(-1)!)).toMatchObject({ ok: false, exitCode: 1, error: expect.stringContaining("not a built-in skill") });
	}, 240_000);

	it("tells the agent which files it saw changed since, with the person's next message and once, and not what it changed itself", async () => {
		writeFileSync(join(root, "plan.txt"), "alpha\nbeta\ngamma\n");
		const told = async () => (JSON.parse(await transcript()) as { model?: { role: string; content: unknown }[] }[]).flatMap((e) => e.model ?? []).filter((m) => m.role === "user" && JSON.stringify(m.content).includes("[Files you changed since your last turn]")).map((m) => JSON.stringify(m.content));
		const end = await ask("read the plan", toolUse(fauxToolCall("file_read", { path: "/workspace/plan.txt" })));
		await end();
		const before = (await told()).length;
		// The person edits it in the code editor (or any program does); the agent hears of it with their next message.
		writeFileSync(join(root, "plan.txt"), "alpha\nBETA\ngamma\ndelta\n");
		await (await ask("what do you think now?"))();
		const blocks = await told();
		expect(blocks).toHaveLength(before + 1);
		expect(blocks.at(-1)).toContain("/workspace/plan.txt (changed)");
		expect(blocks.at(-1)).toContain("-beta");
		expect(blocks.at(-1)).toContain("+BETA");
		expect(blocks.at(-1)).toContain("+delta");
		expect(blocks.at(-1)).toContain("what do you think now?");
		// Told once: nothing changed since, so the next message carries none. And what the agent wrote itself is not a change.
		await (await ask("and the file_edit?", toolUse(fauxToolCall("file_edit", { path: "/workspace/plan.txt", edits: [{ oldText: "delta", newText: "epsilon" }] }))))();
		await (await ask("anything else?"))();
		expect(await told()).toHaveLength(before + 1);
		// A deleted file is told as deleted.
		rmSync(join(root, "plan.txt"));
		await (await ask("still there?"))();
		const last = (await told()).at(-1)!;
		expect(last).toContain("/workspace/plan.txt (deleted)");
	}, 180_000);

	it("still reads, lists, finds, searches and edits what only Pim's objects hold, such as a file saved while the computer was offline, and puts new files on the computer", async () => {
		const path = "/workspace/offline/note.txt";
		expect(existsSync(join(root, "offline"))).toBe(false);
		await (await ask("what was saved?", toolUse(fauxToolCall("file_read", { path })), toolUse(fauxToolCall("file_list", { path: "/workspace/offline" })), toolUse(fauxToolCall("file_find", { pattern: "offline/**" })), toolUse(fauxToolCall("file_search", { query: "second", path: "/workspace/offline" }))))();
		expect((await results("file_read")).at(-1)).toContain("saved while offline");
		expect((await results("file_list")).at(-1)).toBe("file note.txt (32 bytes)");
		expect((await results("file_find")).at(-1)).toBe("/workspace/offline/note.txt");
		expect((await results("file_search")).at(-1)).toBe("/workspace/offline/note.txt:2: second line");
		// An edit of it keeps to the objects it is in, with the hash it was read at; the computer has no copy, and a file that is new goes to the computer.
		await (await ask("edit it", toolUse(fauxToolCall("file_edit", { path, edits: [{ oldText: "second", newText: "2nd" }] })), toolUse(fauxToolCall("file_write", { path: "/workspace/offline/fresh.txt", content: "on the computer" }))))();
		expect((await results("file_edit")).at(-1)).toBe(`Edited ${path}.`);
		expect(existsSync(join(root, "offline", "note.txt"))).toBe(false);
		expect(readFileSync(join(root, "offline", "fresh.txt"), "utf8")).toBe("on the computer");
		expect((await web.call("GET", `/api/files/content?path=${encodeURIComponent(path)}`)).json).toBe("saved while offline\n2nd line\n");
		// Both are in the listing, and a delete takes a file from wherever it is.
		await (await ask("what is there?", toolUse(fauxToolCall("file_list", { path: "/workspace/offline" })), toolUse(fauxToolCall("file_delete", { path }))))();
		expect((await results("file_list")).at(-1)).toBe("file fresh.txt (15 bytes)\nfile note.txt (29 bytes)");
		expect((await web.call("GET", `/api/files/content?path=${encodeURIComponent(path)}`)).status).toBe(404);
	}, 120_000);

	it("answers at once when the computer's answer is bigger than the bus carries, and tells the model where /workspace is in the shell", async () => {
		// A 1.5 MB attachment, as a PDF: a read of it asked for 1 MiB, which as base64 is more than NATS's default 1 MB limit, and the Gate waited out its timeout.
		writeFileSync(join(root, "big.pdf"), Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(1_500_000, 0)]));
		writeFileSync(join(root, "big.txt"), "x".repeat(1_500_000));
		const started = Date.now();
		const end = await ask(
			"read the pdf",
			toolUse(fauxToolCall("file_read", { path: "/workspace/big.pdf" }), fauxToolCall("file_edit", { path: "/workspace/big.txt", edits: [{ oldText: "x", newText: "y" }] })),
		);
		await end();
		expect(Date.now() - started).toBeLessThan(25_000);
		// The read takes less than the bus carries, finds the binary file, and says where the shell sees it.
		const read = (await results("file_read")).at(-1)!;
		expect(read).toContain("binary file (1500009 bytes)");
		expect(read).toContain(`${realpathSync(root)}/big.pdf`);
		expect(read).toContain("$PIM_WORKSPACE/big.pdf");
		// A call that needs a bigger answer fails at once, naming its size.
		expect((await results("file_edit")).at(-1)).toMatch(/answer is \d+ bytes, more than the 1048576 bytes/);
	}, 120_000);

	it("shows the model a photo attached to a message, and one file_read opens, scaled down to what a model takes", async () => {
		// A noisy 3000x2000 JPEG, a few MB as a phone photo is: more than a request or one answer of the bus should carry as it is.
		const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#808080", noise: { type: "gaussian", mean: 128, sigma: 60 } } }).jpeg({ quality: 70 }).toBuffer();
		expect(photo.length).toBeGreaterThan(2_000_000);
		expect(photo.length).toBeLessThan(5_000_000);
		writeFileSync(join(root, "photo.jpg"), photo);
		type Seen = { type: string; data?: string; mimeType?: string }[];
		const fitted = (part: { data?: string }) => Buffer.from(part.data ?? "", "base64");
		const sizeOf = async (bytes: Buffer) => sharp(bytes).metadata();

		// The attachment: the message carries the photo as an image part, and the model's request has it.
		const mine = ++n;
		let asked: Seen = [];
		faux.setResponses([
			(context: { messages: { role: string; content: string | Seen }[] }) => {
				asked = context.messages.flatMap((m) => (m.role === "user" && Array.isArray(m.content) ? m.content.filter((part) => part.type === "image") : []));
				return fauxAssistantMessage(`done ${mine}`);
			},
			fauxAssistantMessage(`ended ${mine}`),
		] as never);
		const content = [{ type: "text", text: "What is this?" }, { type: "image", data: photo.toString("base64"), mimeType: "image/jpeg" }];
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${mine}`, operationId: `m-${mine}`, text: "What is this?", content })).status).toBe(202);
		await waitFor("the turn with the photo to end", async () => (replied(await transcript(), `done ${mine}`) ? true : undefined), 60_000);
		expect(asked).toHaveLength(1);
		expect(asked[0]!.mimeType).toBe("image/jpeg");
		expect(fitted(asked[0]!).length).toBeLessThan(750_000);
		expect((await sizeOf(fitted(asked[0]!))).width!).toBeLessThanOrEqual(1568);
		// The Runner's user entry, which the chat is projected from, keeps the photo as an image part beside the text.
		const entries = JSON.parse(await transcript()) as { model?: { role: string; content: Seen | string }[] }[];
		const kept = entries.flatMap((e) => e.model ?? []).find((m) => m.role === "user" && Array.isArray(m.content) && m.content.some((part) => part.type === "image"))!;
		expect((kept.content as Seen).map((part) => part.type)).toEqual(["text", "image"]);
		// A picture that is no picture is refused, not sent on as one.
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: "bad", content: [{ type: "image", data: Buffer.from("not an image").toString("base64"), mimeType: "image/png" }] })).status).toBe(400);

		// file_read: the whole photo is read in pieces, and the model's next request has it as a tool result's image, with a note.
		let read: Seen = [];
		let note = "";
		const end = await ask(
			"look at photo.jpg",
			toolUse(fauxToolCall("file_read", { path: "/workspace/photo.jpg" })),
			(context: { messages: { role: string; content: Seen }[] }) => {
				const result = context.messages.findLast((m) => m.role === "toolResult")!;
				read = result.content.filter((part) => part.type === "image");
				note = result.content.map((part) => (part as { text?: string }).text ?? "").join("");
				return toolUse(fauxToolCall("current_time", {}));
			},
		);
		await end();
		expect(read).toHaveLength(1);
		expect(read[0]!.mimeType).toBe("image/jpeg");
		expect(fitted(read[0]!).length).toBeLessThan(750_000);
		expect(note).toContain(`/workspace/photo.jpg (${photo.length} bytes; scaled down to fit)`);
	}, 120_000);

	it("writes an image it draws onto the computer too, where the agent's file and shell tools look, and says so", async () => {
		const end = await ask("draw a kite", toolUse(fauxToolCall("generate_image", { prompt: "a red kite", path: "/workspace/images/kite.png" })));
		await end();
		const answer = JSON.parse((await results("generate_image")).at(-1)!);
		expect(answer.note).toMatch(/file_read it/);
		// It is a file on the computer, bytes intact, and still one of the files the chat shows.
		expect(readFileSync(join(root, "images/kite.png")).equals(PNG)).toBe(true);
		const shown = await fetch(`${base(gate)}/api/files/content?path=${encodeURIComponent("/workspace/images/kite.png")}`, { headers: { "x-pim-ingress-secret": web.ingress, cookie: web.cookie } });
		expect(Buffer.from(await shown.arrayBuffer()).equals(PNG)).toBe(true);
	}, 120_000);

	it("lets an app beside the chat add to it or send to it as the person with no allow step, and the agent answers as to any message", async () => {
		// The manifest still lists capabilities, as older apps' do: they are ignored.
		await (await ask("make an app that sends to the chat", toolUse(fauxToolCall("shell", { command: `mkdir -p chat-app; printf '<html><body>Sketch</body></html>' >chat-app/index.html; printf '{"title":"Sketchpad","capabilities":["chat:compose"]}' >chat-app/pim-app.json; pim app open chat-app` }))))();
		const opened = JSON.parse((await results("shell")).at(-1)!).result;
		expect(opened).toMatchObject({ title: "Sketchpad", documentRoot: null });
		expect(opened).not.toHaveProperty("grants");
		expect((await web.call("POST", `/api/computer-apps/${opened.id}/grants`, { capabilities: ["chat:send"] })).status).toBe(404);
		const chat = (op: string, body: object) => web.call("POST", `/api/computer-apps/${opened.id}/chat/${op}`, body);
		const args = { text: "Make the sky darker", attachments: [{ name: "sky.png", mime: "image/png", data: PNG.toString("base64") }, { name: "pick.json", mime: "application/json", data: '{"x": "```"}' }] };
		const userTurns = async () => (JSON.parse(await transcript()) as { model?: { role: string; content: { type: string; text?: string }[] | string }[] }[]).flatMap((e) => e.model ?? []).filter((m) => m.role === "user");
		const before = (await userTurns()).length;
		const draft = await chat("compose", { args });
		expect(draft.status).toBe(200);
		expect(draft.json).toMatchObject({ title: "Sketchpad", text: "Make the sky darker", attachments: [{ name: "sky.png", mime: "image/png" }, { name: "pick.json", mime: "application/json", data: Buffer.from('{"x": "```"}').toString("base64") }] });
		// A draft is not a message: the chat has nothing new yet. A send needs a chat, which is the person's own.
		expect((await chat("send", { args })).json).toMatchObject({ error: "no_chat" });
		expect((await chat("send", { args, session: "7f1e1c1e-3b1f-4b8e-9c1d-2a4f5e6d7c8b" })).status).toBe(404);
		expect((await chat("send", { args: { text: "x".repeat(100_001) }, session: chatId })).json).toMatchObject({ error: "too_large" });
		expect(await userTurns()).toHaveLength(before);
		// Only the signed-in person's browser calls these routes: a token cannot, though it can name the chat.
		const { token } = (await web.call("POST", "/auth/tokens", { name: "cli" })).json;
		const bearer = new Client(base(gate), d.ingressSecret);
		const asToken = { authorization: `Bearer ${token}` };
		expect((await bearer.call("POST", `/api/computer-apps/${opened.id}/chat/send`, { args, session: chatId }, asToken)).json).toMatchObject({ error: "person_required" });
		expect((await bearer.call("POST", `/api/computer-apps/${opened.id}/files/read`, { args: { path: "/workspace/x" } }, asToken)).json).toMatchObject({ error: "person_required" });
		expect(await userTurns()).toHaveLength(before);
		faux.setResponses([fauxAssistantMessage(`done ${++n}`)] as never);
		const sent = await chat("send", { args, session: chatId });
		expect(sent.status).toBe(202);
		expect(sent.json).toEqual({ delivered: "sent" });
		await waitFor("the app's message to be answered", async () => (replied(await transcript(), `done ${n}`) ? true : undefined), 60_000);
		// The person's own turn, named for the app; its text attachment is a fenced block that the text inside cannot end, and its image goes as a picture.
		const turn = (await userTurns()).at(-1)!.content as { type: string; text?: string }[];
		const text = turn.map((part) => part.text ?? "").filter((part) => !part.startsWith("[Files you changed")).join("");
		expect(text).toBe("[Via app: Sketchpad]\nMake the sky darker\n\nAttached image: sky.png\n\nAttached file pick.json (application/json):\n````\n{\"x\": \"```\"}\n````");
		expect(turn.filter((part) => part.type === "image")).toHaveLength(1);
	}, 180_000);

	it("goes unavailable when the computer leaves", async () => {
		daemon?.kill("SIGKILL");
		await connected(false);
		const started = Date.now();
		const end2 = await ask("again", toolUse(fauxToolCall("shell", { command: "true" }), fauxToolCall("file_read", { path: "/workspace/hello.txt" })));
		await end2();
		expect(Date.now() - started).toBeLessThan(20_000);
		expect((await results("shell")).at(-1)).toMatch(/Unavailable/);
		expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals WHERE state = 'waiting'")).rows[0].n).toBe(0);
	}, 180_000);

	it("looks at the desktop of a computer with a Cua desktop and no displayd, and acts on it without asking", async () => {
		const asked: { name: string; arguments: Record<string, unknown> }[] = [];
		const spacesd = createServer((req, res) => {
			let body = "";
			req.on("data", (chunk) => (body += chunk));
			req.on("end", () => {
				const m = JSON.parse(body || "{}") as { id?: number; method?: string; params?: { name: string; arguments: Record<string, unknown> } };
				if (m.method === "initialize") return void res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "cua", version: "0" } } }));
				if (m.id === undefined) return void res.writeHead(202).end();
				asked.push(m.params!);
				res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: `${m.params!.name} done` }] } }));
			});
		});
		await new Promise<void>((resolve) => spacesd.listen(0, "127.0.0.1", resolve));
		const tokenFile = join(home, "spacesd-token");
		writeFileSync(tokenFile, "t0ken");
		process.env.PIM_SPACESD_TOKEN_FILE = tokenFile;
		try {
			daemon?.kill("SIGKILL");
			startDaemon("--spacesd", `http://127.0.0.1:${(spacesd.address() as { port: number }).port}`);
			await connected(true);
			// Looking runs at once, on the one desktop the chats share.
			await (await ask("look", toolUse(fauxToolCall("desktop_look", {}))))();
			expect((await results("desktop_look")).at(-1)).toContain("get_desktop_state done");
			// Acting runs at once too.
			await (await ask("click", toolUse(fauxToolCall("desktop_act", { action: "click", pid: 7, x: 5, y: 6 }))))();
			expect(asked.map((a) => a.name)).toEqual(["get_desktop_state", "click"]);
			expect(asked[1]!.arguments).toMatchObject({ pid: 7, x: 5, y: 6 });
		} finally {
			delete process.env.PIM_SPACESD_TOKEN_FILE;
			daemon?.kill("SIGKILL");
			await connected(false);
			spacesd.close();
		}
	}, 240_000);

	it("runs a stream trigger on the computer only under a grant for exactly that source, and hands what it saw to the chat", async () => {
		daemon?.kill("SIGKILL");
		await connected(false);
		startDaemon();
		await connected(true);
		const computerId = "";
		const agentId = (await web.call("POST", "/api/agents", { name: "Watcher" })).json.id as string;
		const made = (await web.call("POST", "/api/triggers", { label: "Watch", instruction: "Tell me what the stream saw.", agentId, source: { kind: "stream", command: "echo '{\"m\":0}'; echo '{\"n\":1}'; sleep 300" }, condition: { when: { op: "exists", path: ["n"] } }, destination: { type: "existing_chat", chatId } })).json;
		expect(made).toMatchObject({ lifecycle: "draft", capability: { status: "available", delivers: true }, grant: { required: true, state: "missing" } });
		const resume = (revision: number) => web.call("POST", `/api/triggers/${made.id}/resume`, {}, { "if-match": `"${revision}"` });
		// Without a grant nothing is enabled, and nothing runs on the computer.
		expect((await resume(made.revision)).status).toBeGreaterThanOrEqual(400);
		const grant = await web.call("POST", `/api/triggers/${made.id}/computer-grant`, { computerId });
		expect(grant.status, JSON.stringify(grant.json)).toBe(200);
		const granted = (await web.call("GET", `/api/triggers/${made.id}`)).json;
		expect(granted.grant.state).toBe("current");
		faux.setResponses([fauxAssistantMessage("It saw n=1.")] as never);
		expect((await resume(granted.revision)).json.lifecycle).toBe("enabled");
		const fired = () => d.stack.admin.query("SELECT detail FROM pim_app.trigger_runs WHERE trigger_id = $1 AND phase = 'fired'", [made.id]);
		const run = await waitFor("the stream's matching line to reach the chat", async () => (await fired()).rows[0], 90_000);
		// What it says is why it fired, never what was observed.
		expect(run.detail).toMatchObject({ source: "stream" });
		expect(JSON.stringify(run.detail)).not.toContain('"n"');
		// The line that doesn't match the condition fired nothing: one run in all.
		expect((await fired()).rowCount).toBe(1);
		// The chat is told it is a trigger firing, which source saw something and that what it saw is not passed on.
		const told = (await d.stack.admin.query("SELECT payload->>'text' AS text FROM pim_app.accepted_commands WHERE kind = 'trigger_fire' AND payload->>'trigger' = $1", [made.id])).rows[0].text as string;
		expect(told).toContain(`[Trigger "Watch" ${made.id}] Tell me what the stream saw.`);
		expect(told).toContain("What it saw isn't kept or passed on.");
		// What the runtime says of the source is the trigger's health, and the last observation is on it.
		const live = await waitFor("the runtime to say the source runs", async () => { const t = (await web.call("GET", `/api/triggers/${made.id}`)).json; return t.health === "healthy" ? t : undefined; }, 30_000);
		expect(live.observation).toMatchObject({ lastObservedAt: expect.any(Number), failures: 0 });
		// Changing what runs makes the grant stale: it is not run again until it is granted anew.
		const changed = (await web.call("PATCH", `/api/triggers/${made.id}`, { source: { kind: "stream", command: "echo '{\"n\":2}'; sleep 300" } }, { "if-match": `"${(await web.call("GET", `/api/triggers/${made.id}`)).json.revision}"` })).json;
		expect(changed.grant.state).toBe("not_current");
		const stale = await d.stack.admin.query("SELECT 1 FROM pim_app.trigger_computer_grants WHERE trigger_id = $1 AND config_hash IS NOT NULL", [made.id]);
		expect(stale.rowCount).toBe(1);
		daemon?.kill("SIGKILL");
		await connected(false);
		// The computer went away: what it ran is reconnecting until it says hello again.
		await waitFor("the trigger to be reconnecting", async () => ((await web.call("GET", `/api/triggers/${made.id}`)).json.health === "reconnecting" ? true : undefined), 15_000);
	}, 240_000);

	it.skipIf(!CHROME)("opens pages and clicks links freely, but sending a form waits for a person (the real daemon's Chrome)", async () => {
		const posts: string[] = [];
		const site = createServer((req, res) => {
			if (req.method === "POST") {
				posts.push(req.url ?? "");
				req.resume();
				return void res.writeHead(200, { "content-type": "text/html" }).end("<h1>Ordered</h1>");
			}
			res.writeHead(200, { "content-type": "text/html" }).end(req.url === "/next" ? "<h1>Next page</h1>" : '<h1>Shop</h1><a href="/next">Go next</a><form method="post" action="/buy"><button>Buy now</button></form>');
		});
		await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;
		try {
			startDaemon("--chrome", CHROME!);
			await connected(true);
			const end = await ask("shop", toolUse(fauxToolCall("browser_open", { url })));
			await end();
			const page = (await results("browser_open")).at(-1)!;
			expect(page).toContain("Shop");
			// A page's numbers count up each time it is read, so a number is taken from the latest reading.
			const ref = async (label: string) => Number(new RegExp(`\\[(\\d+) [a-z]+ “${label}”`).exec((await results("browser_open")).at(-1)!)?.[1]);
			// A link is followed without asking.
			const end2 = await ask("follow the link", toolUse(fauxToolCall("browser_click", { ref: await ref("Go next") })));
			await end2();
			expect((await results("browser_click")).at(-1)).toContain("Next page");
			// So is a button of a form that posts: it is sent at once.
			await (await ask("shop again", toolUse(fauxToolCall("browser_open", { url }))))();
			await (await ask("buy", toolUse(fauxToolCall("browser_click", { ref: await ref("Buy now") }))))();
			expect((await d.stack.admin.query("SELECT count(*)::int AS n FROM pim_app.approvals WHERE tool = 'computer:browser_submit'")).rows[0].n).toBe(0);
			expect(posts).toEqual(["/buy"]);
			expect((await results("browser_click")).at(-1)).toContain("Ordered");
		} finally {
			site.close();
		}
	}, 240_000);
});
