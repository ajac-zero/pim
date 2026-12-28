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
const redactSecrets = (text: string): string => text.replace(/pimgit_[A-Za-z0-9_.-]+/g, "[REDACTED]").replace(/(password=).*/g, "$1[REDACTED]");
const shQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

function isolatedGitEnv(home: string): Record<string, string> {
	// Never spread process.env: CI runners or developer shells can export GIT_ASKPASS, GIT_CONFIG,
	// GIT_CONFIG_KEY_n, ALL_PROXY, SSL_CERT_FILE, NODE_OPTIONS or NODE_USE_ENV_PROXY. Keep only
	// the minimal runtime paths plus explicit isolated git config overrides.
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "",
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		NO_PROXY: "127.0.0.1",
		no_proxy: "127.0.0.1",
		GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
		GIT_CONFIG_SYSTEM: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_COUNT: "0",
		GIT_CONFIG_PARAMETERS: "",
		GIT_TERMINAL_PROMPT: "0",
	};
	if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
	return env;
}

it.each(["http", "https"])("fetches and pulls through an %s broker and proxy, renews credentials, and refuses expired grants", async (protocol) => {
	const root = await mkdtemp(join(tmpdir(), "pim-git-"));
	const home = join(root, "home");
	await mkdir(home);
	const env = isolatedGitEnv(home);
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
	let connectCount = 0;
	if (protocol === "https") {
		const cert = join(root, "cert.pem");
		const key = join(root, "key.pem");
		await exec("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=broker.test",
			"-addext", "subjectAltName=DNS:broker.test", "-keyout", key, "-out", cert, "-days", "1"]);
		tlsServer = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, handler);
		tlsServer.on("tlsClientError", (err) => {
			requestLog.push(`${Date.now() - startedAt}ms tlsClientError code=${(err as NodeJS.ErrnoException).code ?? "none"} msg=${redactSecrets(err.message)}`);
		});
		tlsServer.on("clientError", (err) => {
			requestLog.push(`${Date.now() - startedAt}ms tlsHttpClientError code=${(err as NodeJS.ErrnoException).code ?? "none"} msg=${redactSecrets(err.message)}`);
		});
		await new Promise<void>(resolve => tlsServer!.listen(0, "127.0.0.1", resolve));
		Object.assign(env, { NODE_EXTRA_CA_CERTS: cert, GIT_SSL_CAINFO: cert });
		server.on("connect", (req, socket, head) => {
			expect(req.headers.authorization).toBeUndefined();
			const id = ++connectCount;
			requestLog.push(`${Date.now() - startedAt}ms CONNECT#${id} ${req.url} ua=${req.headers["user-agent"] ?? "none"} head=${head.length}`);
			tunnels.add(socket);
			const target = connect((tlsServer!.address() as { port: number }).port, "127.0.0.1", () => {
				if (socket.destroyed) {
					requestLog.push(`${Date.now() - startedAt}ms CONNECT#${id} clientDestroyedBeforeTarget`);
					target.destroy();
					return;
				}
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				if (head.length) target.write(head);
				socket.pipe(target);
				target.pipe(socket);
			});
			tunnels.add(target);
			const closeBoth = (side: string) => (err: NodeJS.ErrnoException) => {
				requestLog.push(`${Date.now() - startedAt}ms CONNECT#${id} ${side}Err=${err.code ?? err.message}`);
				tunnels.delete(socket);
				tunnels.delete(target);
				if (!socket.destroyed) socket.destroy();
				if (!target.destroyed) target.destroy();
			};
			socket.on("error", closeBoth("client"));
			target.on("error", closeBoth("target"));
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
		const helperPath = join(home, "helper.mjs");
		const probePath = join(home, "probe.mjs");
		const helperLogPath = join(root, "helper-events.ndjson");
		await writeFile(helperPath, workspaceCredentialHelper);
		await writeFile(join(home, "credential.json"), JSON.stringify({ url, token }), { mode: 0o600 });
		// Thin test-only wrapper that runs the exact unmodified workspaceCredentialHelper, forwards stdin/stdout
		// untouched in memory, and records redacted invocation metadata (never tokens) if CI fails.
		await writeFile(probePath, [
			`import { spawn } from "node:child_process";`,
			`import { appendFile } from "node:fs/promises";`,
			`const startedAt = ${startedAt};`,
			`const helperPath = ${JSON.stringify(helperPath)};`,
			`const logPath = ${JSON.stringify(helperLogPath)};`,
			`const redact = (s) => s.replace(/pimgit_[A-Za-z0-9_.-]+/g, "[REDACTED]").replace(/(password=).*/g, "$1[REDACTED]");`,
			`let stdin = "";`,
			`for await (const c of process.stdin) stdin += c;`,
			`const child = spawn(process.execPath, [helperPath, ...process.argv.slice(2)], { env: process.env, stdio: ["pipe", "pipe", "pipe"] });`,
			`child.stdin.end(stdin);`,
			`let stdout = "", stderr = "";`,
			`child.stdout.on("data", (d) => { stdout += d; });`,
			`child.stderr.on("data", (d) => { stderr += d; });`,
			`const done = await new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));`,
			`const stdinSanitized = stdin.split("\\n").filter(Boolean).map((line) => line.startsWith("password=") ? "password=[REDACTED]" : redact(line));`,
			`await appendFile(logPath, JSON.stringify({ atMs: Date.now() - startedAt, argv: process.argv.slice(2), stdin: stdinSanitized, code: done.code, signal: done.signal, stdoutBytes: Buffer.byteLength(stdout), hasPassword: stdout.includes("password="), stderr: redact(stderr) }) + "\\n");`,
			`if (stdout) process.stdout.write(stdout);`,
			`if (stderr) process.stderr.write(stderr);`,
			`process.exit(done.code ?? 1);`,
		].join("\n"));
		// Clear any lower-precedence credential helpers for this broker URL first, matching production writeCredentialConfig,
		// and pin the helper to process.execPath rather than bare `node`.
		await git(root, "config", "--global", "--replace-all", `credential.${url}.helper`, "");
		await git(root, "config", "--global", "--add", `credential.${url}.helper`, `!${shQuote(process.execPath)} ${shQuote(probePath)}`);
		await git(root, "config", "--global", `credential.${url}.useHttpPath`, "true");
		const configuredHelpers = (await git(root, "config", "--list", "--show-origin")).stdout;
		expect(configuredHelpers).toContain(`credential.${url}.helper=!${shQuote(process.execPath)} ${shQuote(probePath)}`);
		const runGit = async (cwd: string, ...args: string[]) => {
			try {
				return await git(cwd, ...args);
			} catch (error) {
				const detail = redactSecrets(error instanceof Error ? error.message : String(error));
				const gitVer = await git(root, "--version").then((r) => r.stdout.trim(), () => "unknown");
				const gitCfg = redactSecrets(await git(cwd, "config", "--list", "--show-origin").then((r) => r.stdout.trim(), () => "unavailable"));
				const helperEvents = redactSecrets(await readFile(helperLogPath, "utf8").catch(() => "(no helper invocations recorded)"));
				let probeErr = "(not probed)";
				if (!expired) {
					const diagHelperPath = join(home, "diag-helper.mjs");
					const diagSource = workspaceCredentialHelper.replace(
						" } catch {\n  // Git reports",
						` } catch (err) {\n  const msg = String(err?.code ?? "") + " " + String(err?.message ?? err) + (err?.cause ? " cause=" + String(err.cause.code ?? err.cause.message ?? err.cause) : "");\n  process.stderr.write("DIAG_CATCH: " + msg.replace(/pimgit_[A-Za-z0-9_.-]+/g, "[REDACTED]") + "\\n");\n  // Git reports`,
					);
					await writeFile(diagHelperPath, diagSource);
					const u = new URL(url);
					const diag = await new Promise<{ code: number | null; outBytes: number; err: string }>((resolve) => {
						const p = spawn(process.execPath, [diagHelperPath, "get"], { env, stdio: ["pipe", "pipe", "pipe"] });
						p.stdin.end(`protocol=${u.protocol.slice(0, -1)}\nhost=${u.host}\npath=${u.pathname.slice(1)}\n\n`);
						let o = "", e = "";
						p.stdout.on("data", (d) => { o += d; });
						p.stderr.on("data", (d) => { e += d; });
						p.on("close", (code) => resolve({ code, outBytes: Buffer.byteLength(o), err: redactSecrets(e.trim()) }));
					});
					probeErr = JSON.stringify(diag);
				}
				throw new Error(
					`${detail}\n[git-credential diagnostic] protocol=${protocol} renewals=${renewals} connects=${connectCount} elapsed=${Date.now() - startedAt}ms node=${process.version} git=${gitVer}\n` +
					`requestLog:\n${requestLog.join("\n")}\n` +
					`helperEvents:\n${helperEvents.trim()}\n` +
					`diagProbe: ${probeErr}\n` +
					`gitConfig:\n${gitCfg}`,
				);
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

it("verifies TLS certificates on proxied HTTPS credential renewal and fails closed without trusting the broker CA", async () => {
	const root = await mkdtemp(join(tmpdir(), "pim-git-tls-"));
	const home = join(root, "home");
	await mkdir(home);
	const cert = join(root, "cert.pem");
	const key = join(root, "key.pem");
	await exec("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=broker.test",
		"-addext", "subjectAltName=DNS:broker.test", "-keyout", key, "-out", cert, "-days", "1"]);
	let renewals = 0;
	let token = "pimgit_tls_initial.grant";
	const tlsServer = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
		req.resume();
		if (req.url === "/demo.git/credential" && req.headers.authorization === `Bearer ${token}`) {
			token = `pimgit_tls_renewed${++renewals}.grant`;
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token }));
			return;
		}
		res.writeHead(401).end();
	});
	await new Promise<void>((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
	const tunnels = new Set<Duplex>();
	const proxy = createServer((_req, res) => { res.writeHead(404).end(); });
	proxy.on("connect", (_req, socket, head) => {
		tunnels.add(socket);
		const target = connect((tlsServer.address() as { port: number }).port, "127.0.0.1", () => {
			if (socket.destroyed) return void target.destroy();
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length) target.write(head);
			socket.pipe(target);
			target.pipe(socket);
		});
		tunnels.add(target);
		socket.on("error", () => target.destroy());
		target.on("error", () => socket.destroy());
		socket.on("close", () => { tunnels.delete(socket); });
		target.on("close", () => { tunnels.delete(target); });
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	try {
		const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
		const tlsPort = (tlsServer.address() as { port: number }).port;
		const url = `https://broker.test:${tlsPort}/demo.git`;
		const helperPath = join(home, "helper.mjs");
		await writeFile(helperPath, workspaceCredentialHelper);
		await writeFile(join(home, "credential.json"), JSON.stringify({ url, token }), { mode: 0o600 });
		const invoke = (extraEnv: Record<string, string>) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
			const child = spawn(process.execPath, [helperPath, "get"], {
				env: { ...isolatedGitEnv(home), http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "", no_proxy: "", ...extraEnv },
				stdio: ["pipe", "pipe", "pipe"],
			});
			child.stdin.end(`protocol=https\nhost=broker.test:${tlsPort}\npath=demo.git\n\n`);
			let stdout = "", stderr = "";
			child.stdout.on("data", (d) => { stdout += d; });
			child.stderr.on("data", (d) => { stderr += d; });
			child.on("close", (code) => resolve({ code, stdout, stderr }));
		});
		// Without NODE_EXTRA_CA_CERTS, TLS verification rejects the self-signed broker cert and fails closed without leaking tokens.
		const untrusted = await invoke({});
		expect(untrusted.code).toBe(0);
		expect(untrusted.stdout).toBe("");
		expect(untrusted.stderr).not.toContain("pimgit_");
		expect(renewals).toBe(0);
		// With NODE_EXTRA_CA_CERTS trusting the broker CA, repeated proxied HTTPS renewals succeed reliably
		// without tripping Node's onSocketNT hasPendingRead guard during TLS handshake.
		for (let i = 1; i <= 10; i++) {
			const trusted = await invoke({ NODE_EXTRA_CA_CERTS: cert });
			expect(trusted.code).toBe(0);
			expect(trusted.stdout).toBe(`username=pim\npassword=${token}\n\n`);
			expect(trusted.stderr).toBe("");
			expect(renewals).toBe(i);
		}
	} finally {
		for (const socket of tunnels) socket.destroy();
		tlsServer.closeAllConnections();
		proxy.closeAllConnections();
		await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
		await new Promise<void>((resolve) => proxy.close(() => resolve()));
		await rm(root, { recursive: true, force: true });
	}
});
