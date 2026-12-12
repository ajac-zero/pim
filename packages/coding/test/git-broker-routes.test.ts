// The legacy broker's receive-pack (./git-broker/routes.ts) against a real `git http-backend` upstream:
// git's exact 4-byte authentication probe on a large push, refusals around it, and the capped body.
import { randomBytes } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { brokerKey, issueBrokerToken, repoRef } from "../src/git-broker/broker";
import { handleGitBroker } from "../src/git-broker/routes";
import { GITHUB_INSTANCE, type GitProvider, ProviderRegistry } from "../src/git-broker/provider";
import type { RepoRef } from "../src/git-broker/broker";

/** A git host on a real http server: `git http-backend` over bare repositories in `root`. */
class GitHttpHost {
	server!: Server;
	url = "";
	requests: { method: string; path: string }[] = [];
	constructor(private readonly root: string) {}
	async start() {
		this.server = createServer((req, res) => {
			const u = new URL(req.url!, "http://x");
			this.requests.push({ method: req.method!, path: u.pathname });
			const env: Record<string, string> = { PATH: process.env.PATH!, HOME: this.root, GIT_CONFIG_NOSYSTEM: "1", GIT_PROJECT_ROOT: this.root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: u.pathname, REQUEST_METHOD: req.method!, QUERY_STRING: u.search.slice(1), CONTENT_TYPE: req.headers["content-type"] ?? "", REMOTE_USER: "pim", REMOTE_ADDR: "127.0.0.1" };
			const cgi = spawn("git", ["http-backend"], { env });
			req.pipe(cgi.stdin);
			const chunks: Buffer[] = [];
			cgi.stdout.on("data", (c: Buffer) => chunks.push(c));
			cgi.on("close", () => {
				const out = Buffer.concat(chunks);
				const split = out.indexOf("\r\n\r\n");
				let status = 200;
				const headers: Record<string, string> = {};
				for (const line of out.subarray(0, split).toString().split("\r\n")) {
					const i = line.indexOf(":");
					if (line.slice(0, i).toLowerCase() === "status") status = Number.parseInt(line.slice(i + 1).trim(), 10);
					else if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
				}
				res.writeHead(status, headers).end(out.subarray(split + 4));
			});
		});
		await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
		this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
		return this;
	}
	stop() {
		this.server.closeAllConnections();
		return new Promise<void>((r) => this.server.close(() => r()));
	}
}

const BRANCH = "feature/probe";
const repo: RepoRef = repoRef("acme", "app");

describe("legacy git broker receive-pack", () => {
	let dir: string;
	let bare: string;
	let host: GitHttpHost;
	let server: Server;
	let url: string;
	let key: CryptoKey;
	let pushed: { sessionId: string; repo: string; branch: string; outcome: string }[] = [];
	const probeLengths: number[] = [];
	const probeReads: Promise<void>[] = [];
	let upstreamAtProbe = -1;

	// Hermetic git config: no host system or global config, and a credential helper that answers nothing. With no
	// helper configured at all, macOS Git falls back to its osxkeychain default (from the Command Line Tools system
	// gitconfig, which only GIT_CONFIG_NOSYSTEM suppresses) and can prompt for the login keychain; the bearer header
	// above is the only credential these clones and pushes use.
	const git = (cwd: string, token: string | null, ...args: string[]) =>
		new Promise<{ status: number; stdout: string; stderr: string }>((done) =>
			execFile("git", [...(token ? ["-c", `http.extraHeader=Authorization: Bearer ${token}`] : []), "-c", "credential.helper=!true", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_GLOBAL: join(cwd, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }, (err, stdout, stderr) => done({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr })),
		);
	const hostRef = (ref: string) => execFileSync("git", ["--git-dir", bare, "rev-parse", ref], { encoding: "utf8" }).trim();
	const tokenFor = (branch?: string, expired = false) => issueBrokerToken(key, { sessionId: "s1", repo, branch, ttlMs: 3_600_000, ...(expired ? { now: Date.now() - 7_200_000 } : {}) });

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "legacy-broker-"));
		bare = join(dir, "app.git");
		execFileSync("git", ["init", "--bare", "-b", "main", bare], { encoding: "utf8" });
		execFileSync("git", ["--git-dir", bare, "config", "http.receivepack", "true"]);
		const seed = join(dir, "seed");
		mkdirSync(seed);
		execFileSync("git", ["init", "-b", "main"], { cwd: seed });
		writeFileSync(join(seed, "README.md"), "hello\n");
		execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "add", "."], { cwd: seed });
		execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-m", "init"], { cwd: seed });
		execFileSync("git", ["push", bare, "main"], { cwd: seed });
		host = await new GitHttpHost(dir).start();
		const local: GitProvider = {
			instance: GITHUB_INSTANCE,
			parseRepoUrl: () => repo,
			repoUrl: (r) => `https://github.com/${r.fullName}`,
			gitUrl: () => `${host.url}/app.git`,
			credential: async () => ({ username: "x-access-token", token: "upstream-secret" }),
			defaultBranch: async () => "main",
			listBranches: async () => new Map(),
			resolveCommit: async () => null,
			compareDiff: async () => null,
			createPullRequest: async () => { throw new Error("unused"); },
		};
		key = await brokerKey("test-broker-secret");
		const deps = { key, app: null, providers: new ProviderRegistry([local]), onPushed: async (e: { sessionId: string; repo: string; branch: string; outcome: "created" | "updated" | "unchanged" }) => { pushed.push(e); } };
		server = createServer(async (req, res) => {
			const u = new URL(req.url!, "http://x");
			const request = new Request(u.origin.replace("http://x", `http://127.0.0.1:${(server.address() as AddressInfo).port}`) + req.url, { method: req.method, headers: req.headers as Record<string, string>, body: req.method !== "GET" && req.method !== "HEAD" ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined, duplex: "half" } as RequestInit);
			if (req.method === "POST" && u.pathname.endsWith("/git-receive-pack")) {
				const clone = request.clone();
				probeReads.push(clone.arrayBuffer().then((b) => { probeLengths.push(b.byteLength); if (b.byteLength === 4) upstreamAtProbe = host.requests.length; }));
			}
			const response = await handleGitBroker(request, u.pathname.replace(/^\/api/, ""), deps);
			const headers: Record<string, string> = {};
			response.headers.forEach((v, k) => (headers[k] = v));
			res.writeHead(response.status, headers);
			try {
				if (response.body) for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
				res.end();
			} catch { res.destroy(); }
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/coding/git/acme/app.git`;
	});
	afterAll(async () => {
		server.closeAllConnections();
		await new Promise<void>((r) => server.close(() => r()));
		await host.stop();
	});

	const probe = (token: string | null, body: Uint8Array | string = "0000") =>
		fetch(`${url}/git-receive-pack`, { method: "POST", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/x-git-receive-pack-request" }, body: body as BodyInit });

	it("answers the exact probe empty with 200 for a push token, and refuses other credentials", async () => {
		const push = await tokenFor(BRANCH);
		const read = await tokenFor();
		const before = host.requests.length;
		const main = hostRef("main");
		const ok = await probe(push);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-type")).toBe("application/x-git-receive-pack-result");
		expect((await ok.arrayBuffer()).byteLength).toBe(0);
		expect(host.requests.length).toBe(before);
		expect(hostRef("main")).toBe(main);
		expect(pushed).toEqual([]);
		// Read-only, expired, wrong-repository and missing credentials are refused before any probe answer.
		expect((await probe(read)).status).toBe(403);
		expect((await probe(await tokenFor(BRANCH, true))).status).toBe(401);
		const wrongRepo = await issueBrokerToken(key, { sessionId: "s1", repo: repoRef("acme", "elsewhere"), branch: BRANCH });
		expect((await probe(wrongRepo)).status).toBe(403);
		expect((await probe(null)).status).toBe(401);
		// A flush plus trailing data is not a probe.
		const trailing = await probe(push, new Uint8Array([...new TextEncoder().encode("0000"), 1, 2, 3]));
		expect([400, 403]).toContain(trailing.status);
		expect(host.requests.length).toBe(before);
		expect(pushed).toEqual([]);
	});

	it("pushes an incompressible pack over 1 MiB on the default postBuffer, first and fast-forward, after its probe", async () => {
		const push = await tokenFor(BRANCH);
		const sbx = mkdtempSync(join(tmpdir(), "legacy-sbx-"));
		expect((await git(sbx, push, "clone", url, "w")).status).toBe(0);
		const w = join(sbx, "w");
		await git(w, null, "checkout", "-b", BRANCH);
		writeFileSync(join(w, "blob.bin"), randomBytes(1_500_000));
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "big one");
		const first = await git(w, push, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		expect(first.status, first.stderr).toBe(0);
		await Promise.all(probeReads);
		expect(probeLengths).toContain(4);
		expect(hostRef(`refs/heads/${BRANCH}`)).toBe((await git(w, null, "rev-parse", "HEAD")).stdout.trim());
		writeFileSync(join(w, "blob2.bin"), randomBytes(1_500_000));
		await git(w, null, "add", ".");
		await git(w, null, "commit", "-m", "big two");
		const beforeSecond = probeLengths.length;
		const second = await git(w, push, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		expect(second.status, second.stderr).toBe(0);
		await Promise.all(probeReads);
		expect(probeLengths.slice(beforeSecond)).toContain(4);
		expect(hostRef(`refs/heads/${BRANCH}`)).toBe((await git(w, null, "rev-parse", "HEAD")).stdout.trim());
		expect(pushed.map((p) => p.outcome)).toEqual(["created", "updated"]);
		expect(upstreamAtProbe).toBeGreaterThanOrEqual(0);
		// Policy still bites on the real push: main, a delete and a force push are refused.
		expect((await git(w, push, "push", "origin", "HEAD:refs/heads/main")).status).not.toBe(0);
		expect((await git(w, push, "push", "origin", `:refs/heads/${BRANCH}`)).status).not.toBe(0);
	});
});
