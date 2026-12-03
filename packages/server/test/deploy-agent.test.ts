// The deploy path from an agent's tool to the broker, on the real `services/computer/pim-computer.ts` daemon, the real Gate and the real broker process (`services/deploy-broker/`), with only celld stood in for by a script:
// the Gate says which space a computer's token is; the agent runs `pim-deploy` on the computer with its ordinary `shell` tool, `pim-deploy` is fetched from the broker, signs in as the computer,
// and sends the folder; the broker publishes it with its bucket key, which the computer never sees. A deploy that fails leaves the earlier one, and a rollback puts it back.
import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { Process } from "../src/main.ts";
import { readTranscript, waitFor } from "../../runtime/test/support/rig.ts";
import { Client } from "./support/client.ts";
import { type Deployment, base, start, startS3 } from "./support/processes.ts";
import { createStack, describeWith, freePort, hasNats, startNats, sentAndAnswered } from "./support/stack.ts";

const real = describeWith(hasNats());
const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const COMPUTER = join(REPO, "services/computer/pim-computer.ts");
// The esbuild the repository has, for the broker's confined build step (the image installs its own at ESBUILD_MODULE).
const store = join(REPO, "node_modules/.pnpm");
const ESBUILD_MODULE = join(store, readdirSync(store).filter((n) => /^esbuild@\d/.test(n)).sort().at(-1)!, "node_modules/esbuild/lib/main.js");
const BUCKET_KEY = "AKIATESTBUCKETKEY";
const BUCKET_SECRET = "test-bucket-secret-value";
const CADDY = "what-caddy-adds";

real("an agent publishing a Worker through the deploy broker", () => {
	let d: Deployment;
	let gate: Process;
	let runner: Process;
	let web: Client;
	let app: App;
	let ownerId: string;
	let chatId: string;
	let n = 0;
	let daemon: ChildProcess | undefined;
	let broker: ChildProcess | undefined;
	let front: Server | undefined;
	let home: string;
	let root: string;
	let token: string;
	let brokerPort: number;
	let frontUrl: string;
	let celldLog: string;
	let objects: string;
	const faux = fauxProvider({ provider: "faux", models: [{ id: "m" }] });
	const toolUse = (...calls: ReturnType<typeof fauxToolCall>[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });
	const transcript = async () => {
		const c = (await d.stack.admin.query("SELECT partition_id, conversation_id FROM pim_app.conversations WHERE public_chat_id = $1", [chatId])).rows[0];
		return JSON.stringify(await readTranscript(d.stack.runtime, ownerId, c.partition_id, Number(c.conversation_id)));
	};
	const results = async (tool: string) =>
		(JSON.parse(await transcript()) as { model?: { role: string; toolName?: string; content: { text?: string }[] }[] }[]).flatMap((e) => (e.model ?? []).filter((m) => m.role === "toolResult" && m.toolName === tool).map((m) => m.content.map((c) => c.text ?? "").join("")));
	const ask = async (words: string, ...script: unknown[]) => {
		faux.setResponses([...script, toolUse(fauxToolCall("send_to_user", { message: `done ${++n}` })), fauxAssistantMessage(`ended ${n}`)] as never);
		expect((await web.call("POST", `/api/sessions/${chatId}/messages`, { commandId: `m-${n}`, text: words })).status).toBe(202);
		const mine = n;
		return () => waitFor(`the turn "${words}" to end`, async () => (sentAndAnswered(await transcript(), `done ${mine}`) ? true : undefined), 90_000);
	};
	/** A turn that calls `tool` and, when `approve`, waits for the person's approval first, and returns what the approval said and what the tool answered. */
	const turn = async (words: string, call: ReturnType<typeof fauxToolCall>, approve?: boolean) => {
		const end = await ask(words, toolUse(call));
		let summary: string | undefined;
		if (approve !== undefined) {
			const approval = await waitFor("the call to wait for the person", async () => (await d.stack.admin.query("SELECT id, args FROM pim_app.approvals WHERE state = 'waiting'")).rows[0], 60_000);
			summary = approval.args.summary;
			expect((await web.call("POST", `/api/approvals/${approval.id}/decision`, { approve })).status).toBe(200);
		}
		await end();
		return { summary, answer: (await results(call.name)).at(-1) ?? "" };
	};
	/** What an agent types to publish: fetch the Pim's `pim-deploy` (the broker serves it) and run it in the app's folder. */
	const pimDeploy = (args: string) =>
		fauxToolCall("shell", { command: `curl -fsSL "$PIM_URL/api/deploy/pim-deploy.ts" -o "$HOME/pim-deploy.ts" && node "$HOME/pim-deploy.ts" ${args}`, cwd: "/workspace/hello" });
	const celldCalls = () => (existsSync(celldLog) ? readFileSync(celldLog, "utf8").trim().split("\n").filter(Boolean) : []);
	const puts = () => celldCalls().filter((l) => l.startsWith("r2 put"));
	const object = (key: string) => (existsSync(join(objects, key)) ? readFileSync(join(objects, key), "utf8") : null);
	const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
	const brokerGet = async (path: string, headers: Record<string, string> = {}) => {
		const res = await fetch(`${frontUrl}${path}`, { headers });
		return { status: res.status, json: (await res.json().catch(() => null)) as any };
	};

	beforeAll(async () => {
		home = mkdtempSync(join(tmpdir(), "pim-deploy-home-"));
		root = join(home, "files");
		celldLog = join(home, "celld-calls");
		objects = join(home, "objects");
		// celld's stand-in: it records what it was asked and with which key, keeps the objects it is given in a folder, and answers a deploy of the host Worker.
		const celld = join(home, "celld");
		writeFileSync(
			celld,
			`#!/bin/sh
echo "$1 $2 key=$AWS_ACCESS_KEY_ID bucket=$(echo "$@" | sed -n 's/.*--bucket \\([^ ]*\\).*/\\1/p')" >> ${celldLog}
O=${objects}
case "$1" in
  deploy) echo '{"worker":"pim-host","version":"h1","location":""}' ;;
  r2) case "$2" in
    put) mkdir -p "$O/$(dirname "$4")" && cp "$6" "$O/$4" ;;
    get) [ -f "$O/$4" ] && cat "$O/$4" || { echo "Error: not found" >&2; exit 1; } ;;
    list) (cd "$O" 2>/dev/null && find . -type f | sed 's|^\\./||' | grep "^$5" | sort) ;;
    delete) shift 3; for k in "$@"; do rm -f "$O/$k"; done ;;
  esac ;;
esac
`,
		);
		chmodSync(celld, 0o755);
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
		runner = await start(d, "runner", { pollMs: 40, providers: () => [faux.provider] }, { PIM_DEFAULT_MODEL: "faux/m", PIM_APP_DATABASE_URL: stack.url("gate") });
		token = (await web.call("POST", "/api/computer", {})).json.token as string;

		// The broker, as the Compose stack runs it: its own process, with the bucket key, the Gate's address and the secret Caddy adds. Caddy is a few lines here.
		brokerPort = await freePort();
		broker = spawn(process.execPath, [join(REPO, "services/deploy-broker/src/main.js")], {
			stdio: process.env.PIM_TEST_DAEMON_LOG ? "inherit" : "ignore",
			env: { PATH: process.env.PATH!, PORT: String(brokerPort), PIM_INGRESS_SECRET: CADDY, DEPLOY_GATE_URL: `http://127.0.0.1:${d.gatePort}`, DEPLOY_BUCKET: "celld-fleet", DEPLOY_S3_ENDPOINT: "http://deploy-s3:8333", AWS_ACCESS_KEY_ID: BUCKET_KEY, AWS_SECRET_ACCESS_KEY: BUCKET_SECRET, DEPLOY_DOMAIN: "http://deploy.test", DATA_DIR: mkdtempSync(join(home, "broker-")), DEPLOY_CELLD_BIN: celld, DEPLOY_CLI: join(REPO, "services/computer/pim-deploy.ts"), DEPLOY_MIN_INTERVAL_S: "1", ESBUILD_MODULE },
		});
		front = createServer((req, res) => {
			const up = request({ host: "127.0.0.1", port: brokerPort, path: req.url, method: req.method, headers: { ...req.headers, "x-pim-ingress-secret": CADDY } }, (r) => (res.writeHead(r.statusCode!, r.headers), r.pipe(res)));
			req.pipe(up);
		});
		await new Promise<void>((r) => front!.listen(0, "127.0.0.1", r));
		frontUrl = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
		await waitFor("the broker to be ready", async () => (((await (await fetch(`http://127.0.0.1:${brokerPort}/healthz`).catch(() => null))?.json().catch(() => null)) as { ready?: boolean } | null)?.ready ? true : undefined), 30_000);

		// The computer connects to the Gate; its commands reach the Pim's address, which here is the front that adds Caddy's secret.
		daemon = spawn(process.execPath, [COMPUTER, "--url", `http://127.0.0.1:${d.gatePort}`, "--token", token, "--root", root], { stdio: process.env.PIM_TEST_DAEMON_LOG ? "inherit" : "ignore", env: { ...process.env, HOME: home, PIM_URL: frontUrl, PIM_COMPUTER_TOKEN: token } });
		await waitFor("the computer to be online", async () => ((await web.call("GET", "/api/computer")).json.state === "online" ? true : undefined), 30_000);
		mkdirSync(join(root, "hello/node_modules/dep"), { recursive: true });
		writeFileSync(join(root, "hello/wrangler.jsonc"), '{ // a Worker\n "name": "hello", "main": "index.js", "compatibility_date": "2026-01-01" }');
		writeFileSync(join(root, "hello/index.js"), "export default { fetch() { return new Response('one') } }");
		writeFileSync(join(root, "hello/.env"), "SECRET=must-not-leave-the-machine");
		writeFileSync(join(root, "hello/node_modules/dep/index.js"), "x");
	}, 180_000);
	afterAll(async () => {
		daemon?.kill("SIGKILL");
		broker?.kill("SIGKILL");
		front?.close();
		await Promise.allSettled([runner?.close(), gate?.close()]);
		await app?.db.end();
		d?.nats.stop();
		await d?.s3.stop();
		await d?.stack.drop();
		if (home) rmSync(home, { recursive: true, force: true });
	}, 60_000);

	it("tells the broker which space a computer is, and no one else", async () => {
		const as = (bearer: string) => new Client(base(gate), d.ingressSecret).call("GET", "/api/deploy-identity", undefined, { authorization: `Bearer ${bearer}` });
		expect((await as(token)).json).toEqual({ ownerId, username: "anibal" });
		expect((await as("pimc_nobody_nothing")).status).toBe(401);
		expect((await new Client(base(gate), d.ingressSecret).call("GET", "/api/deploy-identity")).status).toBe(401);
		// A person's own sign-in is not a machine's identity.
		expect((await web.call("GET", "/api/deploy-identity")).status).toBe(404);
		const apiToken = (await web.call("POST", "/auth/tokens", { name: "cli" })).json.token as string;
		expect((await as(apiToken)).status).toBe(404);
	}, 60_000);

	it("lets the agent publish from the computer with its own shell, without the bucket key reaching it", async () => {
		// The host Worker went out when the broker started, with the bucket key only the broker holds.
		expect(celldCalls()[0]).toMatch(new RegExp(`^deploy \\S+ key=${BUCKET_KEY} bucket=s3://celld-fleet$`));
		const { answer } = await turn("publish it", pimDeploy("deploy ."));
		expect(answer).toMatch(/^Exit code 0\n/);
		expect(answer).toMatch(/^stdout:\nSending 2 files .*\nDeployed hello: deploy d_[0-9a-f]{10}, version [0-9a-f]{16}\nURL: http:\/\/hello\.deploy\.test\//m);
		const id = /deploy (d_[0-9a-f]{10})/.exec(answer)![1]!;
		// What the host Worker reads, under the app and the deploy, written with that key; the pointer last, and the files that must not leave the machine not at all.
		expect(puts().map((l) => l.split(" ")[2])).toEqual([`key=${BUCKET_KEY}`, `key=${BUCKET_KEY}`, `key=${BUCKET_KEY}`]);
		expect(object(`hello/${id}/bundle.js`)).toMatch(/Response\("one"\)/);
		expect(JSON.parse(object(`hello/${id}/manifest.json`)!)).toMatchObject({ main: true, compatibilityDate: "2026-01-01", assets: {} });
		expect(JSON.parse(object("hello/current.json")!)).toEqual({ id });
		expect(readdirSync(join(objects, "hello", id)).sort()).toEqual(["bundle.js", "manifest.json"]);
		// Nothing of the bucket credentials is in what the computer was told, in its environment or in the answer.
		expect(answer).not.toContain(BUCKET_SECRET);
		expect(JSON.stringify(await transcript())).not.toContain(BUCKET_SECRET);
		const asked = await brokerGet("/api/deploy/apps", { authorization: `Bearer ${token}` });
		expect(asked.json).toMatchObject({ apps: [{ name: "hello", url: "http://hello.deploy.test/", deploys: 1 }] });
	}, 240_000);

	it("lists what is deployed, and refuses a caller that is not this space's machine", async () => {
		const listed = await turn("what is deployed", pimDeploy("list"));
		expect(listed.answer).toMatch(/hello  http:\/\/hello\.deploy\.test\/  d_[0-9a-f]{10}  .*  1 deploy kept/);
		expect((await brokerGet("/api/deploy/apps")).status).toBe(401);
		expect((await brokerGet("/api/deploy/apps", { authorization: "Bearer pimc_nobody_nothing" })).status).toBe(401);
		expect((await brokerGet("/api/deploy/apps", { authorization: `Bearer ${(await web.call("POST", "/auth/tokens", { name: "cli2" })).json.token}` })).status).toBe(401);
	}, 120_000);

	it("keeps the earlier deploy current when a new one fails to build, and a rollback puts the first back", async () => {
		await pause(1200);
		writeFileSync(join(root, "hello/index.js"), "export default { fetch() { return new Response('two') } }");
		const second = await turn("publish again", pimDeploy("deploy ."));
		expect(second.answer).toMatch(/Deployed hello/);
		await pause(1200);
		writeFileSync(join(root, "hello/index.js"), "export default { fetch( }");
		const written = puts().length;
		const failed = await turn("publish a broken one", pimDeploy("deploy ."));
		expect(failed.answer).toMatch(/Exit code 1/);
		expect(failed.answer).toMatch(/esbuild failed/);
		expect(failed.answer).not.toContain(BUCKET_SECRET);
		expect(puts().length).toBe(written);
		const ids = async () => ((await brokerGet("/api/deploy/apps/hello", { authorization: `Bearer ${token}` })).json.deploys as { id: string }[]).map((x) => x.id);
		const before = await ids();
		expect(before).toHaveLength(2);
		expect(JSON.parse(object("hello/current.json")!)).toEqual({ id: before[0] });
		await pause(1200);
		const back = await turn("go back", pimDeploy("rollback hello"));
		expect(back.answer).toContain(`Rolled back hello to deploy ${before[1]}`);
		expect(await ids()).toEqual([before[1]]);
		expect(JSON.parse(object("hello/current.json")!)).toEqual({ id: before[1] });
		expect(object(`hello/${before[1]}/bundle.js`)).toContain("one");
		expect(object(`hello/${before[0]}/bundle.js`), "the deploy it left is let go").toBeNull();
	}, 360_000);

	// What the person can do today to be asked before a publish: the generic `shell` permission. It asks for every command, shows the command, and has no resource to scope a standing approval to.
	it("is held for the person's approval, like any command, when shell is set to Ask, and nothing is published without it", async () => {
		await pause(1200);
		expect((await web.call("PUT", "/api/permissions", { tool: "shell", permission: "ask" })).status).toBe(200);
		try {
			const calls = puts().length;
			const end = await ask("publish with approval", toolUse(pimDeploy("deploy .")));
			const approval = await waitFor("the command to wait for the person", async () => (await d.stack.admin.query("SELECT id, tool, args FROM pim_app.approvals WHERE state = 'waiting'")).rows[0], 60_000);
			expect(approval.tool).toBe("computer:shell");
			expect(approval.args.summary).toBe("Run a command");
			expect(approval.args.command).toContain("pim-deploy.ts");
			expect(approval.args.resource).toEqual({});
			expect(puts().length).toBe(calls);
			expect((await web.call("POST", `/api/approvals/${approval.id}/decision`, { approve: false })).status).toBe(200);
			await end();
			expect((await results("shell")).at(-1)).toMatch(/did not approve/);
			expect(puts().length).toBe(calls);
			// A command that has nothing to do with publishing is held the same way: Ask is for the whole tool.
			const other = await ask("list the folder", toolUse(fauxToolCall("shell", { command: "ls" })));
			const second = await waitFor("another command to wait", async () => (await d.stack.admin.query("SELECT id FROM pim_app.approvals WHERE state = 'waiting'")).rows[0], 60_000);
			expect((await web.call("POST", `/api/approvals/${second.id}/decision`, { approve: true })).status).toBe(200);
			await other();
		} finally {
			await web.call("PUT", "/api/permissions", { tool: "shell", permission: null });
		}
	}, 240_000);

	it("refuses a computer that was unpaired", async () => {
		expect((await web.call("DELETE", "/api/computer")).status).toBe(200);
		expect((await brokerGet("/api/deploy/apps", { authorization: `Bearer ${token}` })).status).toBe(401);
	}, 60_000);
});
