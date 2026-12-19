import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitHubAppError } from "@pim/coding/git-broker/github-app";
import { CheckoutError, classifyGitFailure, diagnosticFromError } from "../src/checkout-diagnostics";
import { ForgeError } from "../src/errors";
import { gitRateLimited, prepareCheckout, refreshGitCredentials } from "../src/git-checkout";
import type { ComputeHandle, ComputeProvider } from "../src/compute";
import { ada, startReq, stack } from "./stack";

describe("the sandbox's checkout through the broker", () => {
	it("stores a bare owner/name repository in its canonical URL spelling at thread creation", async () => {
		const { threadId } = await s.forge.start(ada, startReq("co-bare-repo", { harness: "claude-code", repo: "acme/app" }));
		expect((await s.store.get(threadId))!.repo).toBe("https://github.com/acme/app");
	});
	let s: Awaited<ReturnType<typeof stack>>;
	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
	});
	afterAll(async () => s.close());

	it("writes a push grant and the helper into the sandbox, clones through the broker's URL, never puts the grant in a command, and leaves an existing checkout alone", async () => {
		const files = new Map<string, string>();
		const cmds: string[][] = [];
		let cloned = false;
		const compute = {
			id: "x",
			find: async () => null,
			create: async () => ({ id: "x", provider: "x", tag: "x" }),
			destroy: async () => {},
			workspace: async () => ({ writeFile: async (p: string, d: Uint8Array) => void files.set(p, new TextDecoder().decode(d)) }),
			exec: async (_h: unknown, cmd: readonly string[]) => {
				cmds.push([...cmd]);
				if (cmd[0] === "test") return { code: cloned ? 0 : 1, stdout: "", stderr: "" };
				if (cmd[1] === "clone") cloned = true;
				return { code: 0, stdout: "", stderr: "" };
			},
		} as unknown as ComputeProvider;
		const { threadId } = await s.forge.start(ada, startReq("co-1", { harness: "claude-code", ref: "release" }));
		const t = (await s.store.get(threadId))!;
		const deps = { compute, credentials: s.credentials, publicUrl: "https://pim.example.test/" };
		await prepareCheckout(deps, t, { id: "x", provider: "x", tag: "x" });
		const cred = JSON.parse(files.get("/workspace/.config/pim/git/credential.json")!);
		expect(cred.url).toBe("https://pim.example.test/api/coding/git/acme/app.git");
		await expect(s.credentials.verifyGit(cred.token, { repo: "acme/app", op: "push", branch: t.branch!, defaultBranch: "main" })).resolves.toBeTruthy();
		expect(files.get("/workspace/.config/pim/git/helper.mjs")).toContain("credential");
		const flat = cmds.map((c) => c.join(" "));
		expect(flat.some((c) => c.startsWith("git clone --quiet https://pim.example.test/api/coding/git/acme/app.git /workspace/repo"))).toBe(true);
		// Git only names the repository to the credential helper with useHttpPath, and the helper only answers for its own repository.
		expect(flat).toContain("git config --global credential.https://pim.example.test/api/coding/git/acme/app.git.useHttpPath true");
		expect(flat.some((c) => c.includes("checkout --quiet release"))).toBe(true);
		expect(flat.some((c) => c.includes(`checkout --quiet -B ${t.branch}`))).toBe(true);
		expect(flat.some((c) => c.includes("pimgit_"))).toBe(false);
		const before = cmds.length;
		await prepareCheckout(deps, t, { id: "x", provider: "x", tag: "x" });
		expect(cmds.slice(before).some((c) => c[1] === "clone")).toBe(false);
		// A resumed preparation rewrites the credential config too, so a workspace carrying an old or unresolvable helper value is healed rather than kept.
		expect(cmds.slice(before).some((c) => c.some((x) => x.endsWith(".helper")))).toBe(true);
		// The broker URL's helper list is reset before ours is added, so a helper inherited from a lower-priority config is never tried for it.
		expect(cmds.slice(before).some((c) => c.includes("--replace-all") && c.some((x) => x.endsWith(".helper")))).toBe(true);
		expect(cmds.slice(before).some((c) => c.includes("--add") && c.some((x) => x === "!node /workspace/.config/pim/git/helper.mjs"))).toBe(true);
	});

	it("tries a clone again while the host is rate limiting or briefly down, pausing between tries, and fails at once on anything else", async () => {
		const run = async (failures: string[], delays: number[]) => {
			const cmds: string[][] = [];
			let tries = 0;
			let cloned = false;
			const compute = {
				id: "x",
				workspace: async () => ({ writeFile: async () => {} }),
				exec: async (_h: unknown, cmd: readonly string[]) => {
					cmds.push([...cmd]);
					if (cmd[0] === "test") return { code: cloned ? 0 : 1, stdout: "", stderr: "" };
					if (cmd[1] === "clone") {
						const said = failures[tries++];
						if (said === undefined) cloned = true;
						else return { code: 128, stdout: "", stderr: said };
					}
					return { code: 0, stdout: "", stderr: "" };
				},
			} as unknown as ComputeProvider;
			const { threadId } = await s.forge.start(ada, startReq(`co-retry-${Math.random()}`, { harness: "claude-code" }));
			const t = (await s.store.get(threadId))!;
			const outcome = await prepareCheckout({ compute, credentials: s.credentials, publicUrl: "https://pim.example.test", retryDelaysMs: delays }, t, { id: "x", provider: "x", tag: "x" }).then(() => "cloned", (e: Error) => e.message);
			return { outcome, clones: cmds.filter((c) => c[1] === "clone").length };
		};
		expect(await run(["fatal: unable to access: The requested URL returned error: 429", "error: RPC failed; HTTP 503 curl 22"], [0, 0, 0])).toEqual({ outcome: "cloned", clones: 3 });
		// Three retries, then the last error, with what git said.
		const gave = await run(Array(10).fill("error: RPC failed; HTTP 503 curl 22"), [0, 0, 0]);
		expect(gave.clones).toBe(4);
		expect(gave.outcome).toContain("RPC failed; HTTP 503");
		// A repository that isn't there is not retried.
		expect(await run(["fatal: repository 'x' not found"], [0, 0, 0])).toMatchObject({ clones: 1, outcome: expect.stringContaining("not found") });
	});

	it("reports a full disk as a local write failure at once, never as a network failure to retry", async () => {
		// The classification itself: ENOSPC wins over any HTTP status in the same breath.
		expect(classifyGitFailure("error: RPC failed; HTTP 502\nfatal: No space left on device")).toMatchObject({ code: "disk_full", stage: "local_write", retryable: false });
		expect(classifyGitFailure("fatal: Disk quota exceeded")).toMatchObject({ code: "disk_quota", stage: "local_write", retryable: false });
		// The fatal line is classified from the tail, however much progress preceded it.
		const progress = Array.from({ length: 400 }, (_, i) => `Receiving objects: ${i}% (attempting) remote: counting objects`).join("\n");
		expect(classifyGitFailure(`${progress}\nfatal: No space left on device`)).toMatchObject({ code: "disk_full", stage: "local_write", retryable: false });
		expect(classifyGitFailure(`${progress}\nerror: RPC failed; HTTP 503`)).toMatchObject({ code: "upstream_unavailable", retryable: true });
		// Local I/O errnos keep their stage and are never relabeled a network failure.
		const eio = Object.assign(new Error("read failed"), { code: "EIO" });
		expect(diagnosticFromError(eio, { stage: "local_write" })).toMatchObject({ stage: "local_write", code: "local_io_error" });
		const enoent = Object.assign(new Error("missing bundle"), { code: "ENOENT" });
		expect(diagnosticFromError(enoent, { stage: "restore" })).toMatchObject({ stage: "restore", code: "local_io_error", retryable: false });
		const refused = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
		expect(diagnosticFromError(refused, { stage: "advertisement" })).toMatchObject({ stage: "advertisement", code: "network_unreachable", retryable: true });
		// A fetch receiver defect and a signing failure are told apart, both without copying text.
		expect(diagnosticFromError(new TypeError("Illegal invocation"))).toMatchObject({ code: "fetch_receiver_error", retryable: false });
		expect(diagnosticFromError(new GitHubAppError("PIM_GITHUB_APP_PRIVATE_KEY isn't an RSA private key in PEM", null))).toMatchObject({ stage: "credentials", code: "credential_mint_failed", retryable: false });
		expect(gitRateLimited("fatal: No space left on device (ENOSPC)")).toBe(false);
		expect(gitRateLimited("error: RPC failed; HTTP 503")).toBe(true);
		expect(gitRateLimited("fatal: unable to access: The requested URL returned error: 403")).toBe(false);

		let clones = 0;
		const compute = {
			id: "x",
			workspace: async () => ({ writeFile: async () => {} }),
			exec: async (_h: unknown, cmd: readonly string[]) => {
				if (cmd[0] === "test") return { code: 1, stdout: "", stderr: "" };
				if (cmd[1] === "clone") {
					clones++;
					return { code: 128, stdout: "", stderr: "error: unable to write file repo/a.txt\nerror: RPC failed; HTTP 502 curl 22\nfatal: No space left on device" };
				}
				return { code: 0, stdout: "", stderr: "" };
			},
		} as unknown as ComputeProvider;
		const { threadId } = await s.forge.start(ada, startReq("co-disk", { harness: "claude-code" }));
		const t = (await s.store.get(threadId))!;
		const error = await prepareCheckout({ compute, credentials: s.credentials, publicUrl: "https://pim.example.test", retryDelaysMs: [0, 0, 0] }, t, { id: "x", provider: "x", tag: "x" }).then(() => null, (e: unknown) => e);
		expect(error).toBeInstanceOf(CheckoutError);
		expect((error as CheckoutError).diagnostic).toMatchObject({ code: "disk_full", stage: "local_write", retryable: false, repo: "acme/app", threadId });
		expect((error as Error).message).toContain("No space left on device");
		expect((error as Error).message).toContain("writing the checkout to disk");
		expect(clones, "a deterministic local failure is not retried").toBe(1);
	});

	it("recovers the broker's bounded diagnostic after a failed clone, and only then", async () => {
		const brokerDiagnostic = { stage: "pack", code: "upstream_unavailable", message: "The git host (github.com) answered HTTP 502 during upstream pack transfer", repo: "acme/app", upstreamStatus: 502, retryable: true, correlationId: "corr-probe-1" };
		const run = async (cloneFails: boolean) => {
			let probes = 0;
			const compute = {
				id: "x",
				workspace: async () => ({ writeFile: async () => {} }),
				exec: async (_h: unknown, cmd: readonly string[]) => {
					if (cmd[0] === "test") return { code: 1, stdout: "", stderr: "" };
					if (cmd[0] === "node" && cmd[2] === "diagnostic") {
						probes++;
						return { code: 0, stdout: JSON.stringify({ ...brokerDiagnostic, message: `Bearer CANARYprobeSECRET ${brokerDiagnostic.message} pimgit_CANARYprobeSECRET.x` }), stderr: "" };
					}
					if (cmd[1] === "clone" && cloneFails) return { code: 128, stdout: "", stderr: "error: RPC failed; HTTP 502 curl 22" };
					return { code: 0, stdout: cmd[1] === "rev-parse" ? "a".repeat(40) : "", stderr: "" };
				},
			} as unknown as ComputeProvider;
			const { threadId } = await s.forge.start(ada, startReq(`co-probe-${Math.random()}`, { harness: "claude-code" }));
			const t = (await s.store.get(threadId))!;
			const outcome = await prepareCheckout({ compute, credentials: s.credentials, publicUrl: "https://pim.example.test", retryDelaysMs: [0, 0, 0] }, t, { id: "x", provider: "x", tag: "x" }).then(() => null, (e: unknown) => e);
			return { outcome, probes };
		};
		const failed = await run(true);
		expect(failed.outcome).toBeInstanceOf(CheckoutError);
		const diagnostic = (failed.outcome as CheckoutError).diagnostic;
		expect(diagnostic).toMatchObject({ stage: "pack", code: "upstream_unavailable", upstreamStatus: 502, correlationId: "corr-probe-1" });
		expect(JSON.stringify(diagnostic)).not.toContain("CANARYprobeSECRET");
		expect((failed.outcome as Error).message).toContain("reference corr-probe-1");
		expect(failed.probes).toBe(1);
		// A clone that works is never probed.
		expect(await run(false)).toEqual({ outcome: null, probes: 0 });
	});

	it("names credential acquisition when the grant cannot be minted, and keeps secrets out of a refused clone's diagnostic", async () => {
		const neverClone = {
			id: "x",
			workspace: async () => ({ writeFile: async () => {} }),
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		} as unknown as ComputeProvider;
		const { threadId } = await s.forge.start(ada, startReq("co-cred", { harness: "claude-code" }));
		const t = (await s.store.get(threadId))!;
		const noGrant = { ...s.credentials, mintLiveGitToken: undefined, gitToken: () => { throw new ForgeError("forbidden", "no access to acme/app"); } } as unknown as typeof s.credentials;
		const credError = await prepareCheckout({ compute: neverClone, credentials: noGrant, publicUrl: "https://pim.example.test" }, t, { id: "x", provider: "x", tag: "x" }).then(() => null, (e: unknown) => e);
		expect(credError).toBeInstanceOf(CheckoutError);
		expect((credError as CheckoutError).diagnostic).toMatchObject({ stage: "credentials", code: "forbidden", retryable: false, repo: "acme/app" });

		// Credentials in every shape git might print them come out of the diagnostic entirely.
		const canaries = ["CANARYbear", "CANARYpim", "CANARYurl", "CANARYbasic"];
		let clones = 0;
		const compute = {
			id: "x",
			workspace: async () => ({ writeFile: async () => {} }),
			exec: async (_h: unknown, cmd: readonly string[]) => {
				if (cmd[0] === "test") return { code: 1, stdout: "", stderr: "" };
				if (cmd[1] === "clone") {
					clones++;
					return { code: 128, stdout: "", stderr: `fatal: Authentication failed for 'https://user:${canaries[2]}@pim.example.test/api/coding/git/acme/app.git/' Bearer ${canaries[0]} pimgit_${canaries[1]}.sig Authorization: Basic ${canaries[3]}: HTTP 401` };
				}
				return { code: 0, stdout: "", stderr: "" };
			},
		} as unknown as ComputeProvider;
		const { threadId: second } = await s.forge.start(ada, startReq("co-redact", { harness: "claude-code" }));
		const error = await prepareCheckout({ compute, credentials: s.credentials, publicUrl: "https://pim.example.test", retryDelaysMs: [0, 0, 0] }, (await s.store.get(second))!, { id: "x", provider: "x", tag: "x" }).then(() => null, (e: unknown) => e);
		expect(error).toBeInstanceOf(CheckoutError);
		const shown = `${(error as Error).message} ${JSON.stringify((error as CheckoutError).diagnostic)}`;
		for (const canary of canaries) expect(shown, canary).not.toContain(canary);
		expect((error as CheckoutError).diagnostic).toMatchObject({ code: "authentication_failed", retryable: false });
		expect(clones).toBe(1);
	});

	// A machine that runs commands for real, with each session's files under a root of its own and the box's mirrors directory in its environment, as pim-coding-box is. The broker's URL is rewritten to a repository on disk.
	describe("on a machine with a root of its own and a shared mirror", () => {
		const url = "https://pim.example.test/api/coding/git/acme/app.git";
		let dir: string;
		let remote: string;
		// The inherited helper below sits in the XDG base config, at a lower precedence than the session's global
		// config, so the broker URL's scoped reset in that global config is what excludes it.
		let inheritedHelper: string;
		let inheritedConfig: string;
		// Hermetic: these are local-repository operations only, and they must never read the host's git config (whose
		// credential helper on macOS can be the login keychain) or write to the host's global config.
		const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", env: { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
		beforeAll(() => {
			dir = mkdtempSync(join(tmpdir(), "checkout-"));
			remote = join(dir, "remote.git");
			const seed = join(dir, "seed");
			git(dir, "init", "-q", "--bare", "-b", "main", remote);
			git(dir, "init", "-q", "-b", "main", seed);
			writeFileSync(join(seed, "a.txt"), "one");
			git(seed, "add", ".");
			git(seed, "commit", "-qm", "one");
			git(seed, "push", "-q", remote, "main");
			writeFileSync(join(dir, "gitconfig"), `[url "${remote}"]\n\tinsteadOf = ${url}\n`);
			// A stand-in for a credential helper inherited from a lower-precedence host config (osxkeychain in the
			// macOS Command Line Tools system gitconfig): it records every call Git makes to it and answers nothing.
			// It cannot live in a fake system file: Apple Git reads the Command Line Tools gitconfig even when
			// GIT_CONFIG_SYSTEM points elsewhere, and only GIT_CONFIG_NOSYSTEM=1 suppresses it, so it lives in the
			// XDG base config each session writes for itself, below the session's global config.
			inheritedHelper = join(dir, "fake-inherited-helper.sh");
			inheritedConfig = `[credential]\n\thelper = ${inheritedHelper}\n`;
			writeFileSync(inheritedHelper, `#!/bin/sh\nprintf "%s\\n" "$1" >> "${join(dir, "fake-inherited-helper.log")}"\nexit 0\n`);
			chmodSync(inheritedHelper, 0o755);
		});
		afterAll(() => rmSync(dir, { recursive: true, force: true }));

		const machine = (session: string, mirrors?: string) => {
			const root = join(dir, "sessions", session);
			mkdirSync(root, { recursive: true });
			// No GIT_CONFIG_GLOBAL: setting it makes Git ignore the XDG base config the inherited helper lives in.
			// The session's global config is then $HOME/.gitconfig, as in production, and GIT_CONFIG_NOSYSTEM=1
			// keeps the host's real system config (osxkeychain on macOS) out of every spawn below.
			const env = { PATH: process.env.PATH!, HOME: root, XDG_CONFIG_HOME: join(root, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...(mirrors ? { PIM_GIT_MIRRORS_DIR: mirrors } : {}) };
			writeFileSync(join(root, ".gitconfig"), readFileSync(join(dir, "gitconfig")));
			mkdirSync(join(root, ".config", "git"), { recursive: true });
			writeFileSync(join(root, ".config", "git", "config"), inheritedConfig);
			const cmds: string[][] = [];
			const compute = {
				id: "box",
				workspace: async () => ({ root, writeFile: async (p: string, d: Uint8Array) => (mkdirSync(join(p, ".."), { recursive: true }), writeFileSync(p, d)) }),
				exec: (_h: ComputeHandle, cmd: readonly string[], o: { cwd?: string } = {}) =>
					new Promise((resolve) => {
						cmds.push([...cmd]);
						const child = spawn(cmd[0]!, cmd.slice(1), { cwd: o.cwd, env });
						let stdout = "";
						let stderr = "";
						child.stdout.on("data", (c) => (stdout += c));
						child.stderr.on("data", (c) => (stderr += c));
						child.on("close", (code) => resolve({ code, stdout, stderr }));
					}),
			} as unknown as ComputeProvider;
			return { root, compute, cmds };
		};
		const checkout = async (m: ReturnType<typeof machine>, operation: string) => {
			const { threadId } = await s.forge.start(ada, startReq(operation, { harness: "claude-code" }));
			await prepareCheckout({ compute: m.compute, credentials: s.credentials, publicUrl: "https://pim.example.test" }, (await s.store.get(threadId))!, { id: "x", provider: "box", tag: "x" });
			return join(m.root, "repo");
		};
		const mirror = (mirrors: string) => join(mirrors, `${createHash("sha256").update("acme/app").digest("hex")}.git`);

		it("lays the checkout, the helper and the grant out under the session's root, with origin still the broker's URL", async () => {
			const m = machine("one");
			const repo = await checkout(m, "root-1");
			expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one");
			expect(JSON.parse(readFileSync(join(m.root, ".config/pim/git/credential.json"), "utf8")).url).toBe(url);
			expect(existsSync(join(m.root, ".config/pim/git/helper.mjs"))).toBe(true);
			// The helper's path is the session's own, in the credential config that is the session's own.
			expect(git(repo, "config", "--get", "remote.origin.url")).toBe(url);
			expect(readFileSync(join(m.root, ".gitconfig"), "utf8")).toContain(`!node ${m.root}/.config/pim/git/helper.mjs`);
			// No mirrors directory in its environment: a plain clone.
			expect(existsSync(join(repo, ".git/objects/info/alternates"))).toBe(false);
			expect(m.cmds.some((c) => c.includes("--reference-if-able"))).toBe(false);
		});

		it("heals a prepared existing checkout whose stored helper path is unusable, without touching its work", async () => {
			const m = machine("resume-1");
			const { threadId } = await s.forge.start(ada, startReq("resume-heal", { harness: "claude-code" }));
			const thread = (await s.store.get(threadId))!;
			const deps = { compute: m.compute, credentials: s.credentials, publicUrl: "https://pim.example.test" };
			const handle = { id: "x", provider: "box", tag: "x" };
			await prepareCheckout(deps, thread, handle);
			const repo = join(m.root, "repo");
			expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one");
			// Work made after the checkout, and the broken helper value a native Outpost used to store, as the failed provisioning left it.
			writeFileSync(join(repo, "edit.txt"), "keep");
			const broken = await m.compute.exec(handle, ["git", "config", "--global", "--replace-all", `credential.${url}.helper`, "!node /workspace/.config/pim/git/helper.mjs"], { cwd: m.root, timeoutMs: 30_000 });
			expect(broken.code).toBe(0);
			expect(readFileSync(join(m.root, ".gitconfig"), "utf8")).toContain("!node /workspace/.config/pim/git/helper.mjs");
			// Resuming the same prepared checkout rewrites the credential config and leaves the checkout and its new work alone.
			await prepareCheckout(deps, thread, handle);
			expect(readFileSync(join(m.root, ".gitconfig"), "utf8")).toContain(`!node ${m.root}/.config/pim/git/helper.mjs`);
			expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("one");
			expect(readFileSync(join(repo, "edit.txt"), "utf8")).toBe("keep");
		});

		it("never offers the broker grant to a credential helper inherited from a lower-precedence config, heals a config written without the reset, and does not accumulate on repeated preparation", async () => {
			// A stub renew endpoint: the session's own helper trades its grant for this token, proving it (not the inherited helper) answered.
			let renewals = 0;
			const stub = createServer((req, res) => {
				if (req.method === "POST" && req.url?.endsWith("/credential")) {
					renewals++;
					res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "pimgit_stub_renewed" }));
				} else res.writeHead(404).end();
			});
			await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
			try {
				const port = (stub.address() as { port: number }).port;
				const stubUrl = `http://127.0.0.1:${port}/api/coding/git/acme/app.git`;
				const m = machine("syshelper-1");
				appendFileSync(join(m.root, ".gitconfig"), `[url "${remote}"]\n\tinsteadOf = ${stubUrl}\n`);
				const { threadId } = await s.forge.start(ada, startReq("syshelper-1", { harness: "claude-code" }));
				const thread = (await s.store.get(threadId))!;
				const deps = { compute: m.compute, credentials: s.credentials, publicUrl: `http://127.0.0.1:${port}` };
				const handle = { id: "x", provider: "box", tag: "x" };
				await prepareCheckout(deps, thread, handle);
				expect(readFileSync(join(m.root, "repo", "a.txt"), "utf8")).toBe("one");
				const env = { PATH: process.env.PATH!, HOME: m.root, XDG_CONFIG_HOME: join(m.root, ".config"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" };
				const logPath = join(dir, "fake-inherited-helper.log");
				// Async, so the stub renew endpoint (this process) can answer while Git runs.
				const fill = () => new Promise<string>((resolve, reject) => execFile("git", ["credential", "fill"], { cwd: m.root, env, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout))).stdin!.end(`protocol=http\nhost=127.0.0.1:${port}\npath=api/coding/git/acme/app.git\n\n`));
				const calls = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
				// As prepared: the inherited helper is never consulted for the broker URL, and ours answers.
				rmSync(logPath, { force: true });
				expect(await fill()).toContain("password=pimgit_stub_renewed");
				expect(calls()).toBe("");
				// The pre-fix config shape (one value, no reset) does consult it — the setup can tell the difference.
				execFileSync("git", ["config", "--global", "--replace-all", `credential.${stubUrl}.helper`, `!node ${join(m.root, ".config/pim/git/helper.mjs")}`], { cwd: m.root, env });
				await fill();
				expect(calls()).toContain("get");
				// Preparation heals it, twice over without accumulating, and the inherited helper is out again.
				rmSync(logPath, { force: true });
				await prepareCheckout(deps, thread, handle);
				await prepareCheckout(deps, thread, handle);
				const values = execFileSync("git", ["config", "--global", "--get-all", `credential.${stubUrl}.helper`], { cwd: m.root, env, encoding: "utf8" }).replace(/\n$/, "").split("\n");
				expect(values).toEqual(["", `!node ${join(m.root, ".config/pim/git/helper.mjs")}`]);
				expect(await fill()).toContain("password=pimgit_stub_renewed");
				expect(calls()).toBe("");
				expect(renewals).toBeGreaterThanOrEqual(3);
				// Approve/store and reject/erase stay with our helper too (fake values only, never the inherited helper).
				const approve = (protocol: string, host: string, urlPath: string) => execFileSync("git", ["credential", "approve"], { cwd: m.root, env, input: `protocol=${protocol}\nhost=${host}\npath=${urlPath}\nusername=fake-user\npassword=fake-password\n\n` });
				const reject = (protocol: string, host: string, urlPath: string) => execFileSync("git", ["credential", "reject"], { cwd: m.root, env, input: `protocol=${protocol}\nhost=${host}\npath=${urlPath}\nusername=fake-user\n\n` });
				approve("http", `127.0.0.1:${port}`, "api/coding/git/acme/app.git");
				reject("http", `127.0.0.1:${port}`, "api/coding/git/acme/app.git");
				expect(calls()).toBe("");
				// Positive control: in the pre-fix shape, store and erase do reach the inherited helper, and the reset is what stops them.
				execFileSync("git", ["config", "--global", "--replace-all", `credential.${stubUrl}.helper`, `!node ${join(m.root, ".config/pim/git/helper.mjs")}`], { cwd: m.root, env });
				approve("http", `127.0.0.1:${port}`, "api/coding/git/acme/app.git");
				reject("http", `127.0.0.1:${port}`, "api/coding/git/acme/app.git");
				expect(calls()).toContain("store");
				expect(calls()).toContain("erase");
				// Refresh alone heals a stamped retained config (no preparation), idempotently.
				rmSync(logPath, { force: true });
				await refreshGitCredentials(deps, thread, handle);
				await refreshGitCredentials(deps, thread, handle);
				const healed = execFileSync("git", ["config", "--global", "--get-all", `credential.${stubUrl}.helper`], { cwd: m.root, env, encoding: "utf8" }).replace(/\n$/, "").split("\n");
				expect(healed).toEqual(["", `!node ${join(m.root, ".config/pim/git/helper.mjs")}`]);
				expect(await fill()).toContain("password=pimgit_stub_renewed");
				expect(calls()).toBe("");
				// Config-read guard: under this env the host's system helper (osxkeychain on macOS) can never resolve,
				// so no credential call above can reach the real keychain. The fake is the only inherited helper.
				const shown = execFileSync("git", ["config", "--show-origin", "--get-all", "credential.helper"], { cwd: m.root, env, encoding: "utf8" });
				expect(shown).not.toContain("osxkeychain");
				expect(shown).toContain(inheritedHelper);
				// The reset is scoped to the broker URL: an unrelated remote still gets the inherited helper, and the inherited config itself is untouched.
				try {
					execFileSync("git", ["credential", "fill"], { cwd: m.root, env, input: "protocol=https\nhost=example.invalid\npath=other.git\n\n", encoding: "utf8" });
				} catch {
					// The fake answers nothing, so fill has no credentials to give; being consulted is the point.
				}
				approve("https", "example.invalid", "other.git");
				expect(calls()).toContain("get");
				expect(calls()).toContain("store");
				expect(execFileSync("git", ["config", "--get", "credential.helper"], { cwd: m.root, env, encoding: "utf8" }).trim()).toBe(inheritedHelper);
				expect(readFileSync(join(m.root, ".config/git/config"), "utf8")).toBe(inheritedConfig);
			} finally {
				stub.closeAllConnections();
				await new Promise<void>((resolve) => stub.close(() => resolve()));
			}
		});

		it("keeps one bare mirror that each clone borrows from, brings it up to date for the next, and survives clones made at once", async () => {
			const mirrors = join(dir, "mirrors");
			mkdirSync(mirrors);
			const first = machine("mirror-1", mirrors);
			const repo = await checkout(first, "mirror-1");
			expect(git(mirror(mirrors), "rev-parse", "--is-bare-repository")).toBe("true");
			// Git records the mirror's real path (/private/var/... where the test's /var/... resolves on macOS).
			expect(realpathSync(readFileSync(join(repo, ".git/objects/info/alternates"), "utf8").trim())).toBe(realpathSync(join(mirror(mirrors), "objects")));
			expect(git(repo, "config", "--get", "remote.origin.url")).toBe(url);
			expect(first.cmds.find((c) => c.includes("--reference-if-able"))).toContain(mirror(mirrors));
			// A commit made upstream reaches the next session through the mirror.
			const seed = join(dir, "seed");
			writeFileSync(join(seed, "b.txt"), "two");
			git(seed, "add", ".");
			git(seed, "commit", "-qm", "two");
			git(seed, "push", "-q", remote, "main");
			const tip = git(seed, "rev-parse", "HEAD");
			expect(git(mirror(mirrors), "rev-parse", "main")).not.toBe(tip);
			const [a, b, c] = await Promise.all([1, 2, 3].map((n) => checkout(machine(`mirror-par-${n}`, mirrors), `mirror-par-${n}`)));
			expect(git(mirror(mirrors), "rev-parse", "main")).toBe(tip);
			for (const each of [a!, b!, c!]) {
				expect(git(each, "rev-parse", "HEAD")).toBe(tip);
				expect(git(each, "fsck", "--connectivity-only", "--no-dangling")).toBe("");
			}
		});

		it("clones plainly where the mirrors directory is not there to write, and where the mirror cannot be updated", async () => {
			const missing = join(dir, "no-such-mirrors");
			const a = machine("plain-1", missing);
			const repo = await checkout(a, "plain-1");
			expect(existsSync(join(repo, ".git/objects/info/alternates"))).toBe(false);
			expect(a.cmds.some((c) => c.includes("--reference-if-able"))).toBe(false);
			// A mirror that fails to update: its objects directory is a file, so git can't use it.
			const broken = join(dir, "broken-mirrors");
			mkdirSync(broken);
			mkdirSync(mirror(broken));
			writeFileSync(join(mirror(broken), "HEAD"), "not a repository");
			const b = machine("plain-2", broken);
			const second = await checkout(b, "plain-2");
			expect(readFileSync(join(second, "a.txt"), "utf8")).toBe("one");
			expect(b.cmds.some((c) => c.includes("--reference-if-able"))).toBe(false);
		});
	});
});
