import { execFile, spawn } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { workspaceCredentialHelper } from "../src/git-broker/workspace-credential";

const exec = promisify(execFile);

it.each(["http", "https"])("fetches and pulls through an %s broker and proxy, renews credentials, and refuses expired grants", async (protocol) => {
	const root = await mkdtemp(join(tmpdir(), "pim-git-"));
	const home = join(root, "home");
	await mkdir(home);
	// The spread inherits any GIT_CONFIG_* the developer's shell exported, including config injection
	// (GIT_CONFIG_KEY_n/GIT_CONFIG_PARAMETERS can set credential.helper from the environment), so each one is
	// deliberately overridden: no env-injected pairs, no parameters, no system file, global under the temp home.
	const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "", GIT_TERMINAL_PROMPT: "0" };
	const git = (cwd: string, ...args: string[]) => exec("git", args, { cwd, env });
	const source = join(root, "source");
	await mkdir(source);
	await git(source, "init", "-b", "main");
	await git(source, "config", "user.email", "test@example.test");
	await git(source, "config", "user.name", "Test");
	await writeFile(join(source, "a.txt"), "first");
	await git(source, "add", ".");
	await git(source, "commit", "-m", "Initial");
	const bare = join(root, "demo.git");
	await git(root, "clone", "--bare", source, bare);
	let token = "pimgit_initial.grant";
	let renewals = 0;
	let expired = false;
	const requests: string[] = [];
	const requestLog: string[] = [];
	const startedAt = Date.now();
	const handler: RequestListener = async (req, res) => {
		const requestUrl = new URL(req.url!, "http://broker.test");
		const requestPath = requestUrl.pathname + requestUrl.search;
		requests.push(requestPath);
		const auth = req.headers.authorization;
		if (expired || (auth !== `Bearer ${token}` && auth !== `Basic ${Buffer.from("pim:" + token).toString("base64")}`)) {
			requestLog.push(`${Date.now() - startedAt}ms ${req.method} ${requestPath} -> 401 (auth=${auth ? auth.split(" ")[0] : "none"}, renewals=${renewals})`);
			req.resume();
			res.writeHead(401, { "www-authenticate": 'Basic realm="Pim git broker"' }).end();
			return;
		}
		if (requestPath === "/demo.git/credential") {
			req.resume();
			token = `pimgit_renewed${++renewals}.grant`;
			requestLog.push(`${Date.now() - startedAt}ms ${req.method} ${requestPath} -> 200 (renewals=${renewals})`);
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
			return;
		}
		if (requestPath.includes("receive-pack")) {
			requestLog.push(`${Date.now() - startedAt}ms ${req.method} ${requestPath} -> 403`);
			req.resume();
			res.writeHead(403).end();
			return;
		}
		requestLog.push(`${Date.now() - startedAt}ms ${req.method} ${requestPath} -> 200`);
		// Real Git's smart HTTP backend, behind the same credential challenge as the broker.
		const url = requestUrl;
		const backend = spawn("git", ["http-backend"], { env: {
			...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1",
			PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
			REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers["content-type"] ?? "",
		} });
		let buffered = Buffer.alloc(0);
		let headersSent = false;
		backend.stdout.on("data", (chunk: Buffer) => {
			if (headersSent) return void res.write(chunk);
			buffered = Buffer.concat([buffered, chunk]);
			const end = buffered.indexOf("\r\n\r\n");
			if (end < 0) return;
			const headers = Object.fromEntries(buffered.subarray(0, end).toString().split("\r\n").map(line => {
				const at = line.indexOf(":");
				return [line.slice(0, at), line.slice(at + 1).trim()];
			}));
			res.writeHead(200, headers);
			headersSent = true;
			res.write(buffered.subarray(end + 4));
		});
		backend.on("close", () => res.end());
		req.pipe(backend.stdin);
	};
	const server = createServer(handler);
	let tlsServer;
	const tunnels = new Set<Duplex>();
	if (protocol === "https") {
		const cert = join(root, "cert.pem");
		const key = join(root, "key.pem");
		await exec("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=broker.test",
			"-addext", "subjectAltName=DNS:broker.test", "-keyout", key, "-out", cert, "-days", "1"]);
		tlsServer = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, handler);
		await new Promise<void>(resolve => tlsServer!.listen(0, "127.0.0.1", resolve));
		Object.assign(env, { NODE_EXTRA_CA_CERTS: cert, GIT_SSL_CAINFO: cert });
		server.on("connect", (req, socket, head) => {
			expect(req.headers.authorization).toBeUndefined();
			tunnels.add(socket);
			const target = connect((tlsServer!.address() as { port: number }).port, "127.0.0.1", () => {
				if (socket.destroyed) {
					target.destroy();
					return;
				}
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) target.write(head);
				socket.pipe(target);
				target.pipe(socket);
			});
			tunnels.add(target);
			const closeBoth = () => {
				tunnels.delete(socket);
				tunnels.delete(target);
				if (!socket.destroyed) socket.destroy();
				if (!target.destroyed) target.destroy();
			};
			socket.on("error", closeBoth);
			target.on("error", closeBoth);
			socket.on("close", () => { tunnels.delete(socket); });
			target.on("close", () => { tunnels.delete(target); });
		});
	}
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address() as { port: number };
		// Git and the helper must both use the workspace's proxy; broker.test cannot resolve.
		Object.assign(env, { http_proxy: `http://127.0.0.1:${address.port}`, HTTP_PROXY: `http://127.0.0.1:${address.port}`, https_proxy: `http://127.0.0.1:${address.port}`, HTTPS_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: "", no_proxy: "" });
		const url = tlsServer ? `https://broker.test:${(tlsServer.address() as { port: number }).port}/demo.git` : "http://broker.test/demo.git";
		await writeFile(join(home, "helper.mjs"), workspaceCredentialHelper);
		await writeFile(join(home, "credential.json"), JSON.stringify({ url, token }), { mode: 0o600 });
		await git(root, "config", "--global", `credential.${url}.useHttpPath`, "true");
		await git(root, "config", "--global", `credential.${url}.helper`, `!node ${join(home, "helper.mjs")}`);
		const runGit = async (cwd: string, ...args: string[]) => {
			try {
				return await git(cwd, ...args);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				throw new Error(`${detail}\n[git-credential diagnostic] protocol=${protocol} renewals=${renewals} elapsed=${Date.now() - startedAt}ms log:\n${requestLog.join("\n")}`);
			}
		};
		await runGit(root, "clone", url, "checkout");
		const checkout = join(root, "checkout");
		await git(source, "checkout", "-b", "topic");
		await writeFile(join(source, "b.txt"), "new branch");
		await git(source, "add", ".");
		await git(source, "commit", "-m", "Topic");
		await git(source, "push", bare, "topic");
		const fetched = await runGit(checkout, "fetch", "origin", "topic");
		expect(fetched.stderr).not.toContain("pimgit_");
		await git(source, "checkout", "main");
		await writeFile(join(source, "a.txt"), "second");
		await git(source, "commit", "-am", "Update");
		await git(source, "push", bare, "main");
		await runGit(checkout, "pull", "--ff-only", "origin", "main");
		expect(await readFile(join(checkout, "a.txt"), "utf8")).toBe("second");
		expect(renewals).toBeGreaterThanOrEqual(3);
		expect(JSON.stringify(env)).not.toContain("pimgit_");
		expect(await readFile(join(checkout, ".git/config"), "utf8")).not.toContain("pimgit_");
		expect(await readFile(join(home, ".gitconfig"), "utf8")).not.toContain("pimgit_");
		await expect(git(checkout, "push", "origin", "main")).rejects.toThrow();
		expect(requests.some(path => path.includes("git-receive-pack"))).toBe(true);
		expired = true;
		const failure = await git(checkout, "fetch", "origin", "main").catch(error => error);
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).not.toContain("pimgit_");
	} finally {
		for (const socket of tunnels) socket.destroy();
		if (tlsServer) {
			tlsServer.closeAllConnections();
			await new Promise<void>(resolve => tlsServer!.close(() => resolve()));
		}
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});

it("opens a pull request through the broker with `pull-request`, printing its URL, renewing the grant and never printing a token or raw answer", async () => {
	const root = await mkdtemp(join(tmpdir(), "pim-git-pr-"));
	let token = "pimgit_initial.grant";
	let mode: "ok" | "refused" | "garbage" = "ok";
	const seen: { path: string; auth?: string; body: string }[] = [];
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		seen.push({ path: req.url!, auth: req.headers.authorization, body });
		if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
		if (req.url === "/demo.git/credential") {
			token = `pimgit_renewed${seen.length}.grant`;
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
		}
		if (mode === "refused") return void res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: `The thread's branch isn't on the git host yet ${token}`, code: "not_pushed" }));
		if (mode === "garbage") return void res.writeHead(200).end("<html>secret</html>");
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: "https://git.example.test/acme/demo/pull/7", number: 7, title: "T", base: "main", head: "pim/x" }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const port = (server.address() as { port: number }).port;
		const helper = join(root, "helper.mjs");
		await writeFile(helper, workspaceCredentialHelper);
		await writeFile(join(root, "credential.json"), JSON.stringify({ url: `http://127.0.0.1:${port}/demo.git`, token }), { mode: 0o600 });
		const env = { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
		const run = (...args: string[]) => exec("node", [helper, "pull-request", ...args], { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
		const ok = await run("--title", "Add it", "--body", "Changed a.\nTested.");
		expect(ok).toMatchObject({ code: 0, stdout: "https://git.example.test/acme/demo/pull/7\n#7\n" });
		// The grant was renewed first, and the renewed one carried the request, with only the title and the body.
		expect(seen.map((r) => r.path)).toEqual(["/demo.git/credential", "/demo.git/pull-request"]);
		expect(seen[1]!.auth).toBe(`Bearer ${token}`);
		expect(JSON.parse(seen[1]!.body)).toEqual({ title: "Add it", body: "Changed a.\nTested." });
		expect(JSON.parse(await readFile(join(root, "credential.json"), "utf8")).token).toBe(token);
		// A refusal prints the broker's reason without any token, and exits non-zero.
		mode = "refused";
		const refused = await run("--title", "x");
		expect(refused.code).toBe(1);
		expect(refused.stdout).toBe("");
		expect(refused.stderr).toContain("isn't on the git host yet");
		expect(refused.stderr).not.toContain("pimgit_");
		mode = "garbage";
		const garbage = await run();
		expect(garbage.code).toBe(1);
		expect(garbage.stderr).not.toContain("secret");
		expect((await run("--nope", "x")).code).toBe(1);
		// Git's own protocol is untouched: an unknown subcommand does nothing.
		expect((await exec("node", [helper, "store"], { env })).stdout).toBe("");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});

it("surfaces the broker's sanitized `details` on a 422 pull-request refusal, without a token or the raw body", async () => {
	const root = await mkdtemp(join(tmpdir(), "pim-git-pr-422-"));
	let token = "pimgit_initial.grant";
	const server = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
		if (req.url === "/demo.git/credential") {
			token = "pimgit_renewed.grant";
			return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
		}
		// A provider refusal as the broker's error body carries it: the specific
		// detail beyond the generic first one is in `details`, beside entries that
		// must not be shown (a non-string, the grant itself, and a raw-body field).
		return void res.writeHead(422, { "content-type": "application/json" }).end(JSON.stringify({
			error: "GitHub answered HTTP 422 when opening a pull request on acme/demo: Validation Failed",
			code: "provider_error",
			category: "validation",
			details: ["Validation Failed", "PullRequest: custom", "Not all refs are readable", 42, null, `see ${token}`],
			raw: "RAWBODYSECRET",
		}));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const port = (server.address() as { port: number }).port;
		const helper = join(root, "helper.mjs");
		await writeFile(helper, workspaceCredentialHelper);
		await writeFile(join(root, "credential.json"), JSON.stringify({ url: `http://127.0.0.1:${port}/demo.git`, token }), { mode: 0o600 });
		const env = { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
		const run = (...args: string[]) => exec("node", [helper, "pull-request", ...args], { env }).then((r) => ({ code: 0, ...r }), (e) => ({ code: e.code as number, stdout: e.stdout as string, stderr: e.stderr as string }));
		const refused = await run("--title", "x");
		expect(refused.code).toBe(1);
		expect(refused.stdout).toBe("");
		expect(refused.stderr).toContain("HTTP 422");
		expect(refused.stderr).toContain("Validation Failed");
		expect(refused.stderr).toContain("PullRequest: custom");
		expect(refused.stderr).toContain("Not all refs are readable");
		expect(refused.stderr).not.toContain("pimgit_");
		expect(refused.stderr).not.toContain("RAWBODYSECRET");
		expect(refused.stderr).not.toContain("; 42");
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});
