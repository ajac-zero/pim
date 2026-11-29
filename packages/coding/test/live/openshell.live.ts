import { SandboxClient } from "@ai-openshell/sdk";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import dgram from "node:dgram";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SETUP_ENV } from "../../src/environment-cache";
import { claudeCode } from "../../src/harness/claude-code";
import { detectRepository, provisionPlan, type RepoFiles, runProvisionStep } from "../../src/repo-environment";
import { BUILD_EGRESS } from "../../src/workspace/egress";
import { OpenShellWorkspaceProvider, sandboxName, WorkspaceUnboundedError } from "../../src/workspace/openshell";
import { type ExecEvent, type Workspace, WorkspaceLostError, type WorkspaceRef, type WorkspaceSpec } from "../../src/workspace/types";

// The provider against a real OpenShell 0.1.10 gateway on a real Docker daemon (see .github/workflows/openshell-live.yml): nothing here is mocked. The daemon's data root is on a size-bounded XFS image with a default overlay2.size, so a disk-fill test
// can only ever fill that image. It needs OPENSHELL_LIVE_GATEWAY, _CA, _CERT, _KEY, _IMAGE, _QUOTA_MIB and _GATEWAY_CONTAINER, and writes its measurements to OPENSHELL_LIVE_REPORT.

const env = process.env;
const live = Boolean(env.OPENSHELL_LIVE_GATEWAY);
const RUN = Date.now().toString(36);
const QUOTA_MIB = Number(env.OPENSHELL_LIVE_QUOTA_MIB ?? 512);
const report: Record<string, unknown> = { gateway: env.OPENSHELL_LIVE_GATEWAY, image: env.OPENSHELL_LIVE_IMAGE, quotaMiB: QUOTA_MIB };

const credentials = () => ({ caCert: readFileSync(env.OPENSHELL_LIVE_CA!), clientCert: readFileSync(env.OPENSHELL_LIVE_CERT!), clientKey: readFileSync(env.OPENSHELL_LIVE_KEY!) });
const connect = (diskQuotaMiB = QUOTA_MIB) => OpenShellWorkspaceProvider.connect({ gateway: env.OPENSHELL_LIVE_GATEWAY!, credentials, diskQuotaMiB, readySeconds: 240 });
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const spec = (sessionId: string, allow: string[] = [], over: Partial<WorkspaceSpec["limits"]> = {}): WorkspaceSpec => ({ sessionId, image: env.OPENSHELL_LIVE_IMAGE ?? "pim-workspace:local", repo: { url: "", ref: "HEAD", branch: "" }, limits: { cpu: 1, memMiB: 1024, diskMiB: 4096, pids: 512, wallClockMin: null, ...over }, egress: { allow }, gitAuth: { mode: "none" } });

type Run = { code: number | null; out: string; err: string; events: ExecEvent[]; ms: number };
async function sh(ws: Workspace, script: string, o: { timeoutMs?: number; stdin?: string; env?: Record<string, string>; cwd?: string; signal?: AbortSignal } = {}): Promise<Run> {
	const events: ExecEvent[] = [];
	const t0 = Date.now();
	for await (const e of ws.exec(["sh", "-c", script], { timeoutMs: o.timeoutMs ?? 60_000, ...(o.stdin === undefined ? {} : { stdin: o.stdin }), ...(o.env ? { env: o.env } : {}), ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.signal ? { signal: o.signal } : {}) })) events.push(e);
	const exit = events.find((e) => e.type === "exit") as Extract<ExecEvent, { type: "exit" }> | undefined;
	return { code: exit?.code ?? null, out: events.flatMap((e) => (e.type === "stdout" ? [e.data] : [])).join(""), err: events.flatMap((e) => (e.type === "stderr" ? [e.data] : [])).join(""), events, ms: Date.now() - t0 };
}
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil((p / 100) * xs.length) - 1)]!;

describe.skipIf(!live)("OpenShell, live", () => {
	const provider = connect();
	const made: WorkspaceRef[] = [];
	const open = async (name: string, allow: string[] = [], over: Partial<WorkspaceSpec["limits"]> = {}) => {
		const id = `${name}-${RUN}`;
		const ref = await provider.create(spec(id, allow, over));
		made.push(ref);
		return { ref, ws: (await provider.get(ref))! };
	};
	let baseline: { containers: number; volumes: number };
	const brokerSeen: { auth?: string }[] = [];
	let brokerPort = 0;
	let otherPort = 0;
	let udpPort = 0;
	let udpPackets = 0;
	const servers: { close: () => void }[] = [];
	/** MiB used inside the XFS filesystem of Docker's overlay2 directory (root-only, hence sudo). */
	const used = () => Number(execFileSync("sudo", ["-n", "df", "--output=used", "-B1", "/var/lib/docker/overlay2"], { encoding: "utf8" }).split("\n")[1]!.trim()) / 1048576;
	/** The XFS image is a file on the runner's own filesystem: what it costs there is its allocated blocks (a sparse file costs only what was written), and its apparent size is the most it can ever cost. */
	const image = () => {
		const [blocks, size] = execFileSync("stat", ["-c", "%b %s", process.env.OPENSHELL_LIVE_BACKING_IMAGE!], { encoding: "utf8" }).trim().split(" ").map(Number) as [number, number];
		return { allocatedMiB: (blocks * 512) / 1048576, apparentMiB: size / 1048576 };
	};
	const outerUsed = () => Number(execFileSync("df", ["--output=used", "-B1", process.env.OPENSHELL_LIVE_BACKING_IMAGE!], { encoding: "utf8" }).split("\n")[1]!.trim()) / 1048576;

	beforeAll(async () => {
		// The gateway was just started by compose: wait until it answers.
		for (let i = 0; ; i++) {
			try {
				await provider.list();
				break;
			} catch (error) {
				if (i >= 60) throw error;
				await sleep(2000);
			}
		}
		const listen = (handler: http.RequestListener) =>
			new Promise<{ port: number }>((resolve) => {
				const server = http.createServer(handler).listen(0, "0.0.0.0", () => resolve({ port: (server.address() as AddressInfo).port }));
				servers.push({ close: () => server.close() });
			});
		brokerPort = (await listen((req, res) => (brokerSeen.push({ auth: String(req.headers.authorization ?? "") }), res.end("broker-ok")))).port;
		otherPort = (await listen((_req, res) => res.end("other"))).port;
		const udp = dgram.createSocket("udp4");
		udp.on("message", () => udpPackets++);
		await new Promise<void>((r) => udp.bind(0, "0.0.0.0", r));
		udpPort = (udp.address() as AddressInfo).port;
		servers.push({ close: () => udp.close() });
		baseline = { containers: docker("ps", "-aq").split("\n").filter(Boolean).length, volumes: docker("volume", "ls", "-q").split("\n").filter(Boolean).length };
		report.baseline = baseline;
	});
	afterAll(async () => {
		for (const s of servers) s.close();
		for (const ref of made) await provider.destroy(ref).catch(() => {});
		const after = { containers: docker("ps", "-aq").split("\n").filter(Boolean).length, volumes: docker("volume", "ls", "-q").split("\n").filter(Boolean).length };
		report.afterCleanup = after;
		if (env.OPENSHELL_LIVE_REPORT) writeFileSync(env.OPENSHELL_LIVE_REPORT, JSON.stringify(report, null, 2));
		console.log(JSON.stringify(report, null, 2));
	});

	it("starts a sandbox as the workspace user with no capabilities, no network device and only the policy's filesystem", async () => {
		const { ws } = await open("base", [`host.openshell.internal:${brokerPort}`]);
		const who = await sh(ws, "id -u; grep CapEff /proc/self/status; cat /proc/net/dev | tail -n +3 | cut -d: -f1; pwd; echo $HOME; echo $PATH");
		const [uid, capEff, ...rest] = who.out.trim().split("\n");
		expect(uid).toBe("10001");
		expect(capEff).toMatch(/CapEff:\s+0000000000000000/);
		expect(rest.slice(0, -3).map((s) => s.trim())).toEqual(["lo"]);
		expect(rest.slice(-3)).toEqual(["/workspace", "/workspace", expect.stringContaining("/usr/bin")]);
		const denied = await sh(ws, "touch /usr/pim-denied >/dev/null 2>&1; echo usr=$?; touch /etc/pim-denied >/dev/null 2>&1; echo etc=$?; ls /.openshell >/dev/null 2>&1; echo openshell=$?; touch /workspace/ok; echo workspace=$?; touch /tmp/ok; echo tmp=$?");
		report.filesystem = denied.out.trim().replace(/\n/g, " ");
		expect(denied.out).toMatch(/usr=[1-9]\d*\netc=[1-9]\d*\nopenshell=[1-9]\d*\nworkspace=0\ntmp=0\n/);
		// Nothing of the host's main space is in the workload's view. The locations are the real ones of this run: the repository checkout, the runner's home and workspace, its temp directory, the directory the gateway's client
		// certificates are in, the gateway's state directory, Docker's data root and the Docker sockets. None may exist there, and no mount of the workload may come from under the first group.
		const mainSpace = [...new Set([execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(), process.cwd(), homedir(), env.GITHUB_WORKSPACE, env.RUNNER_TEMP, dirname(env.OPENSHELL_LIVE_CA!), "/var/lib/pim-openshell"].filter((x): x is string => Boolean(x) && x !== "/" && x !== "/tmp"))];
		const dockerRoot = docker("info", "--format", "{{.DockerRootDir}}");
		const quote = (x: string) => `'${x.replaceAll("'", "'\\''")}'`;
		const present = await sh(ws, `for p in ${[...mainSpace, dockerRoot, "/var/run/docker.sock", "/run/docker.sock"].map(quote).join(" ")}; do [ -e "$p" ] && echo "$p"; done; true`);
		expect(present.out.trim(), "a host location is visible in the workload").toBe("");
		const mounts = await sh(ws, "awk '{print $4, $5}' /proc/self/mountinfo");
		report.workloadMounts = mounts.out.trim().replace(/\n/g, "; ");
		for (const line of mounts.out.trim().split("\n")) for (const location of mainSpace) expect(line, `a mount comes from ${location}`).not.toContain(location);
		const secrets = await sh(ws, "env | cut -d= -f1 | sort | tr '\\n' ' '");
		report.sandboxEnvNames = secrets.out.trim();
		expect(secrets.out).not.toMatch(/TOKEN|SECRET|KEY|PASSWORD/i);
	});

	it("runs commands: streaming, exit codes, stdin, environment, cwd and argv taken literally", async () => {
		const { ws } = await open("exec");
		const r = await sh(ws, 'echo out; echo err >&2; printf "%s|%s|%s" "$A" "$(pwd)" "$(cat)"; exit 7', { env: { A: "héllo wörld" }, stdin: "días ✓", cwd: "/tmp" });
		expect(r.out).toBe("out\nhéllo wörld|/tmp|días ✓");
		expect(r.err).toBe("err\n");
		expect(r.events.at(-1)).toEqual({ type: "exit", code: 7 });
		const lit: ExecEvent[] = [];
		for await (const e of ws.exec(["printf", "%s", "$(touch /workspace/pwned) `id`; 'x' \"y\" \\z"], { timeoutMs: 30_000 })) lit.push(e);
		expect(lit.flatMap((e) => (e.type === "stdout" ? [e.data] : [])).join("")).toBe("$(touch /workspace/pwned) `id`; 'x' \"y\" \\z");
		expect((await sh(ws, "test -e /workspace/pwned; echo $?")).out.trim()).toBe("1");
		const missing: ExecEvent[] = [];
		for await (const e of ws.exec(["definitely-not-a-command"], { timeoutMs: 30_000 })) missing.push(e);
		expect(missing.at(-1)).toMatchObject({ type: "exit", code: 127 });
	});

	it("writes, lists, stats and reads files: binary, large and awkwardly named, and keeps a symlink a symlink", async () => {
		const { ws } = await open("files");
		const bytes = randomBytes(7 * 1024 * 1024 + 321);
		await ws.writeFile("/workspace/dir/big.bin", bytes, 0o640);
		expect(createHash("sha256").update(await ws.readFile("/workspace/dir/big.bin")).digest("hex")).toBe(createHash("sha256").update(bytes).digest("hex"));
		expect(await ws.stat("/workspace/dir/big.bin")).toMatchObject({ type: "file", size: bytes.length, mode: 0o640 });
		const weird = "/workspace/we\"ird 'name' $(touch x)\n.txt";
		await ws.writeFile(weird, new TextEncoder().encode("hi"));
		await sh(ws, "ln -s /etc/passwd /workspace/dir/link");
		const listed = await ws.list("/workspace/dir");
		expect(listed.map((e) => [e.name, e.type])).toEqual([["big.bin", "file"], ["link", "symlink"]]);
		expect((await ws.list("/workspace")).map((e) => e.name)).toContain("we\"ird 'name' $(touch x)\n.txt");
		await ws.remove("/workspace/dir/link");
		expect((await sh(ws, "test -e /etc/passwd && echo kept")).out.trim()).toBe("kept");
		await ws.remove("/workspace/dir");
		await expect(ws.stat("/workspace/dir")).rejects.toThrow(/No such file/);
	});

	it("measures 50 sequential execs", async () => {
		const { ws } = await open("latency");
		await sh(ws, "true");
		const ms: number[] = [];
		for (let i = 0; i < 50; i++) ms.push((await sh(ws, "echo x")).ms);
		const files: number[] = [];
		for (let i = 0; i < 20; i++) {
			const t0 = Date.now();
			await ws.writeFile(`/workspace/lat-${i}`, new TextEncoder().encode("x"));
			await ws.readFile(`/workspace/lat-${i}`);
			files.push(Date.now() - t0);
		}
		report.execLatencyMs = { n: ms.length, p50: pct(ms, 50), p95: pct(ms, 95), max: Math.max(...ms), min: Math.min(...ms) };
		report.writeReadLatencyMs = { n: files.length, p50: pct(files, 50), p95: pct(files, 95) };
		expect(pct(ms, 95)).toBeLessThan(5000);
	});

	it("kills a command's process tree on timeout and on abort, and records what a setsid'd descendant does", async () => {
		const { ws } = await open("kill");
		const alive = async (pattern: string) => Number((await sh(ws, `ps -eo args | grep -c "[${pattern[0]}]${pattern.slice(1)}"`)).out.trim());
		const gone = async (pattern: string) => {
			let n = await alive(pattern);
			for (let i = 0; i < 20 && n > 0; i++) (await sleep(500), (n = await alive(pattern)));
			return n === 0;
		};
		await ws.writeFile("/workspace/survives-restart.txt", new TextEncoder().encode("kept"));
		const t0 = Date.now();
		const timed = await sh(ws, "sleep 7771 & setsid sleep 7772 & setsid sh -c 'sleep 7773' & exec sleep 7774", { timeoutMs: 3000 });
		report.timeoutMs = { asked: 3000, tookIncludingSandboxRestart: Date.now() - t0 };
		expect(timed.events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGKILL", timedOut: true });
		const afterTimeout = { background: await gone("sleep 7771"), setsidChild: await gone("sleep 7772"), setsidShell: await gone("sleep 7773"), command: await gone("sleep 7774") };
		const abort = new AbortController();
		setTimeout(() => abort.abort(), 2000);
		const aborted = await sh(ws, "sleep 7775 & setsid sleep 7776 & setsid sh -c 'sleep 7777' & exec sleep 7778", { timeoutMs: 120_000, signal: abort.signal });
		expect(aborted.events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGKILL" });
		const afterAbort = { background: await gone("sleep 7775"), setsidChild: await gone("sleep 7776"), setsidShell: await gone("sleep 7777"), command: await gone("sleep 7778") };
		// What a command that setsid()s a descendant leaves behind is measured, not promised: the command and its ordinary descendants must be gone.
		report.processTreeKilled = { afterTimeout, afterAbort };
		expect(Object.values(afterTimeout)).toEqual([true, true, true, true]);
		expect(Object.values(afterAbort)).toEqual([true, true, true, true]);
		expect(new TextDecoder().decode(await ws.readFile("/workspace/survives-restart.txt"))).toBe("kept");
		expect((await sh(ws, "exit 124")).events.at(-1)).toEqual({ type: "exit", code: 124 });
	});

	it("lets a workspace reach only its allowed host and port, and sends nothing over UDP", async () => {
		const { ws } = await open("egress", [`host.openshell.internal:${brokerPort}`]);
		const get = (url: string, headers = "{}") => sh(ws, `node -e 'const u=process.argv[1];fetch(u,{headers:${headers},signal:AbortSignal.timeout(15000)}).then(async r=>console.log("ok",r.status,await r.text()),e=>console.log("err",String(e.cause?.code??e.cause?.message??e.message)))' ${JSON.stringify(url)}`, { timeoutMs: 60_000 });
		const gw = docker("network", "inspect", "bridge", "--format", "{{(index .IPAM.Config 0).Gateway}}");
		// As Pim hands a sandbox its git grant: a file written through stdin, read by the process that sends it; and a second secret in the command's environment.
		await ws.writeFile("/workspace/.config/pim/git/credential.json", new TextEncoder().encode(JSON.stringify({ token: "pimgit_LIVE_TOKEN" })), 0o600);
		const viaFile: ExecEvent[] = [];
		for await (const e of ws.exec(["node", "-e", `const t=JSON.parse(require("fs").readFileSync("/workspace/.config/pim/git/credential.json","utf8")).token;fetch("http://host.openshell.internal:${brokerPort}/clone",{headers:{authorization:"Bearer "+t,"x-env":process.env.PIM_LIVE_ENV_SECRET}}).then(async r=>console.log("ok",r.status,await r.text()),e=>console.log("err",String(e.cause?.code)))`], { timeoutMs: 60_000, env: { PIM_LIVE_ENV_SECRET: "pimenv_LIVE_ENV_SECRET" } })) viaFile.push(e);
		const allowed = { out: viaFile.flatMap((e) => (e.type === "stdout" ? [e.data] : [])).join("") };
		const argvProbe = await sh(ws, "true pimargv_LIVE_ARGV_SECRET");
		const results = {
			allowed: allowed.out.trim(),
			otherPort: (await get(`http://host.openshell.internal:${otherPort}/`)).out.trim(),
			otherHostSameBrokerPort: (await get(`http://example.com:${brokerPort}/`)).out.trim(),
			ipLiteralOfHost: (await get(`http://${gw}:${brokerPort}/`)).out.trim(),
			metadata: (await get("http://169.254.169.254/latest/meta-data/")).out.trim(),
			loopback: (await get(`http://127.0.0.1:${brokerPort}/`)).out.trim(),
			publicHttps: (await get("https://example.com/")).out.trim(),
			dnsDenied: (await sh(ws, "getent hosts example.com; echo exit=$?")).out.trim(),
			dnsAllowedHost: (await sh(ws, "getent hosts host.openshell.internal; echo exit=$?")).out.trim(),
		};
		const udp = await sh(ws, `node -e 'const d=require("dgram").createSocket("udp4");let n=0;const t=[["host.openshell.internal",${udpPort}],["${gw}",${udpPort}],["1.1.1.1",53]];for(const [h,p] of t)d.send("x",p,h,e=>{console.log(h,e?String(e.code):"sent");if(++n==t.length)setTimeout(()=>process.exit(0),500)});setTimeout(()=>process.exit(0),8000)'`, { timeoutMs: 30_000 });
		await sleep(2000);
		report.egress = { ...results, udpSend: udp.out.trim(), udpPacketsReceivedByHost: udpPackets };
		expect(results.allowed).toBe("ok 200 broker-ok");
		expect(brokerSeen.at(-1)?.auth).toBe("Bearer pimgit_LIVE_TOKEN");
		expect(argvProbe.code).toBe(0);
		for (const k of ["otherPort", "otherHostSameBrokerPort", "ipLiteralOfHost", "metadata", "loopback", "publicHttps"] as const) expect(results[k], k).toMatch(/^err /);
		expect(udpPackets).toBe(0);
		// The grant went through the supervisor to the broker: no container's log, the gateway's included, has it.
		const holding = (needle: string) =>
			docker("ps", "-aq").split("\n").filter(Boolean).filter((c) => {
				try {
					return execFileSync("docker", ["logs", c], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 }).includes(needle);
				} catch {
					return false;
				}
			}).map((c) => docker("inspect", "-f", "{{.Name}}", c));
		const leaks = { grantFile: holding("pimgit_LIVE_TOKEN"), envSecret: holding("pimenv_LIVE_ENV_SECRET"), argvSecret: holding("pimargv_LIVE_ARGV_SECRET") };
		// The gateway logs the start of every command line at info; compose.yaml's RUST_LOG silences that module, so even a secret a command carries in its arguments is not in a log. The test fails when it is, and so when the filter stops working.
		report.containersWhoseLogsHold = leaks;
		expect(leaks.argvSecret, "a secret in the command's arguments").toEqual([]);
		expect(leaks.grantFile, "the grant, which goes by file").toEqual([]);
		expect(leaks.envSecret, "a secret in the command's environment").toEqual([]);
	});

	it("refuses a caller that presents no client certificate, though the TLS handshake accepts it", async () => {
		const anonymous = await SandboxClient.connect({ gateway: env.OPENSHELL_LIVE_GATEWAY!, caCert: readFileSync(env.OPENSHELL_LIVE_CA!) });
		await expect(anonymous.listAll()).rejects.toThrow();
	});

	it("readies this repository's own toolchains, Node and pnpm as it pins them, under the egress every workspace gets, and reaches the vendor host of Claude Code", async () => {
		// The real steps of this repository's environment (`.nvmrc` and `packageManager`), run by mise in the workspace image behind the gateway's real policy: the one a deployment builds, `BUILD_EGRESS` and the harness's hosts.
		const root = join(process.cwd(), "..", "..");
		const files: RepoFiles = {
			list: async (dir) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir), { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isFile() ? statSync(join(root, dir, e.name)).size : 0 })) : []),
			read: async (path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null),
		};
		const plan = provisionPlan(await detectRepository(files)).filter((step) => step.kind === "toolchain");
		expect(plan.map((step) => step.tool)).toEqual(expect.arrayContaining(["node", "pnpm"]));
		const { ws } = await open("bootstrap", [...BUILD_EGRESS, ...claudeCode.egress]);
		const steps: Record<string, unknown> = {};
		for (const step of plan) {
			const result = await runProvisionStep(ws, step, { cwd: "/workspace", env: SETUP_ENV, timeoutMs: 8 * 60_000 });
			steps[step.tool] = { outcome: result.outcome, ms: "ms" in result ? result.ms : null };
			let why = result.outcome === "failed" ? result.output : "";
			if (result.outcome === "failed") {
				// What the sandbox shows of a step that failed: its mise layout, npm's own log of the install, and whether the platform package is reachable.
				const look = await sh(ws, 'export PATH="$HOME/.local/share/mise/shims:$PATH"; dir=$(mise where npm:pnpm@12.0.0 2>&1); echo "dir=$dir"; ls "$dir/node_modules/.mise" 2>&1 | head; echo "--- npm view"; npm view @pnpm/exe.linux-x64@12.0.0 dist.tarball 2>&1 | tail -3; for u in "@pnpm%2fexe.linux-x64" "@pnpm%2Fexe.linux-x64" "@pnpm/exe.linux-x64" "pnpm"; do echo "--- curl $u"; curl -sS -o /dev/null -m 40 -w "%{http_code} %{size_download}\\n" "https://registry.npmjs.org/$u" 2>&1 | tail -1; done; echo "--- node fetch"; node -e "fetch(process.argv[1]).then(r=>console.log(r.status),e=>console.log(String(e),e.cause&&String(e.cause)))" "https://registry.npmjs.org/@pnpm%2fexe.linux-x64" 2>&1 | tail -2; echo "--- curl tarball"; curl -sS -o /dev/null -m 60 -w "%{http_code} %{size_download} %{time_total}\\n" https://registry.npmjs.org/@pnpm/exe.linux-x64/-/exe.linux-x64-12.0.0.tgz 2>&1; echo "--- libc"; node -p "process.report.getReport().header.glibcVersionRuntime" 2>&1; echo "--- npm logs"; for f in $(ls -t "$HOME"/.npm/_logs/*.log 2>/dev/null | head -2); do echo "# $f"; grep -iE "error|ECONN|EACCES|ETIMEDOUT|retry|optional|skip|fetch .*pnpm" "$f" | tail -25; done; echo "--- env"; env | grep -iE "^(npm_|node_|mise_|http|https|no_proxy)" | sed "s/=.*/=…/" | head', { timeoutMs: 120_000 });
				// The supervisor's own log says why it refused a connection.
				let supervisor = "";
				try {
					for (const name of docker("ps", "-a", "--format", "{{.Names}}").split("\n").filter((n) => n.includes("supervisor"))) supervisor += `# ${name}\n${execFileSync("sh", ["-c", `docker logs --tail 400 ${name} 2>&1 | grep -iE "npmjs|pnpm|denied|deny|encoded|l7|canonical|policy|reset" | tail -25`], { encoding: "utf8" })}`;
				} catch (e) {
					supervisor += String(e).slice(0, 200);
				}
				why += `\n--- diagnostics\n${look.out}${look.err}\n--- supervisor\n${supervisor}`;
			}
			expect(result, `${step.script}: ${why}`).toMatchObject({ outcome: "ok" });
		}
		report.bootstrap = steps;
		// A scoped package's address on the npm registry carries an encoded slash, which the gateway's path canonicalizer rejects unless the endpoint allows it: the connection was reset, and with it every `@scope/package` install.
		expect((await sh(ws, "curl -sS -o /dev/null -m 60 -w '%{http_code}' 'https://registry.npmjs.org/@pnpm%2fexe.linux-x64'")).out.trim()).toBe("200");
		// The harness's vendor host answers (any HTTP status: the policy let the connection through), and a host the policy does not name is refused.
		expect((await sh(ws, "curl -sS -o /dev/null -m 30 -w '%{http_code}' https://api.anthropic.com/")).out.trim()).toMatch(/^[1-5]\d\d$/);
		expect((await sh(ws, "curl -sS -o /dev/null -m 30 -w '%{http_code}' https://example.org/ 2>&1; true")).out).not.toMatch(/^[1-5]\d\d$/);
	}, 600_000);

	it("makes a sandbox for the ids Pim really uses, a 36-character thread id and a 55-character login id, which the gateway's 19-character names would refuse as they are", async () => {
		for (const id of [randomUUID(), `login-claude-code-${randomUUID()}`]) {
			const ref = await provider.create(spec(id));
			made.push(ref);
			expect(ref.sessionId).toBe(id);
			expect((await sh((await provider.get(ref))!, "echo ok")).out.trim()).toBe("ok");
			expect((await provider.list({ sessionId: id })).map((w) => w.ref.sessionId)).toEqual([id]);
			expect(sandboxName(id)).toHaveLength(19);
			await provider.destroy(ref);
			made.splice(made.indexOf(ref), 1);
			expect(await provider.get(ref)).toBeNull();
		}
	});

	it("keeps sandboxes apart: another workspace's files are not there, and a sandbox is only a session's own", async () => {
		const a = await open("own-a");
		const b = await open("own-b");
		await a.ws.writeFile("/workspace/secret.txt", new TextEncoder().encode("a's"));
		expect((await sh(b.ws, "ls /workspace")).out.trim()).toBe("");
		expect(await provider.get({ id: b.ref.id, providerId: "openshell", sessionId: a.ref.sessionId })).toBeNull();
		expect(await provider.get({ id: a.ref.id, providerId: "openshell", sessionId: b.ref.sessionId })).toBeNull();
		const raw = await SandboxClient.connect({ gateway: env.OPENSHELL_LIVE_GATEWAY!, ...credentials() });
		const foreign = `foreign-${RUN}`;
		await raw.create({ name: sandboxName(foreign), image: env.OPENSHELL_LIVE_IMAGE!, policy: { version: 1 } as never, rawSpec: { template: { image: env.OPENSHELL_LIVE_IMAGE! } } as never }).catch((e) => (report.foreignCreate = String(e).slice(0, 200)));
		try {
			expect(await provider.get({ id: foreign, providerId: "openshell", sessionId: foreign })).toBeNull();
			await expect(provider.create(spec(foreign))).rejects.toThrow(/did not make|exists/);
			expect((await provider.list()).map((w) => w.ref.sessionId)).not.toContain(foreign);
			await provider.destroy({ id: foreign, providerId: "openshell", sessionId: foreign });
			expect((await raw.listAll()).map((s) => s.name)).toContain(sandboxName(foreign));
		} finally {
			await raw.delete(sandboxName(foreign), { allowMissing: true }).catch(() => {});
		}
	});

	it("bounds a workspace's disk to the daemon's cap: filling it fails at the cap and the host disk is not used past it", async () => {
		const { ws } = await open("disk", [], { diskMiB: 65_536 });
		const df = await sh(ws, "df -m /workspace | tail -1");
		report.dfInsideSandbox = df.out.trim();
		const before = used();
		const imageBefore = image();
		const outerBefore = outerUsed();
		const fill = await sh(ws, "dd if=/dev/zero of=/workspace/fill bs=1M count=3000 2>&1; ls -l /workspace/fill | awk '{print $5}'", { timeoutMs: 180_000 });
		const filled = Number(fill.out.trim().split("\n").at(-1));
		const during = used();
		const tmp = await sh(ws, "dd if=/dev/zero of=/tmp/fill bs=1M count=3000 2>&1", { timeoutMs: 180_000 });
		report.diskFill = { filledBytes: filled, hostUsedDeltaMiB: during - before, backingImage: { apparentMiB: imageBefore.apparentMiB, allocatedBeforeMiB: imageBefore.allocatedMiB, allocatedDuringFillMiB: image().allocatedMiB, outerFsDeltaMiB: outerUsed() - outerBefore }, ddMessage: fill.out.trim().split("\n").slice(0, 2).join(" | "), tmpMessage: tmp.out.trim().split("\n")[0] };
		expect(filled).toBeGreaterThan(0);
		expect(filled).toBeLessThanOrEqual(QUOTA_MIB * 1024 * 1024);
		expect(fill.out).toMatch(/No space left|quota/i);
		expect(tmp.out).toMatch(/No space left|quota/i);
		// Every path the workload may write is on the capped layer: home (npm's prefix, caches) fails at the same cap.
		const home = await sh(ws, "dd if=/dev/zero of=/home/workspace/fill bs=1M count=3000 2>&1; true", { timeoutMs: 180_000 });
		report.diskFillHome = home.out.trim().split("\n")[0];
		expect(home.out).toMatch(/No space left|quota/i);
		expect((await sh(ws, "df -m /workspace | tail -1 | awk '{print $2}'")).out.trim()).toBe(String(QUOTA_MIB));
		expect(during - before).toBeLessThan(QUOTA_MIB + 256);
		// What the fill costs the runner's own filesystem is the image's growth, and never more than the cap (plus the filesystem's own metadata).
		expect(image().allocatedMiB - imageBefore.allocatedMiB).toBeLessThan(QUOTA_MIB + 256);
		// Another sandbox can still be made while this one is full, and deleting the full one gives the disk back.
		const mounts = await sh(ws, "stat -c '%n %d' / /workspace /tmp /home/workspace; awk '{print $5, $9}' /proc/self/mountinfo | tr '\\n' ';'");
		report.mountsAndDevices = mounts.out.trim().replace(/\n/g, " | ");
		const devices = mounts.out.trim().split("\n").slice(0, 4).map((l) => l.split(" ").at(-1));
		expect(new Set(devices).size).toBe(1);
		const other = await open("disk2");
		expect((await sh(other.ws, "echo fine")).out.trim()).toBe("fine");
		await provider.destroy(made.splice(made.findIndex((r) => r.id.startsWith("disk-")), 1)[0]!);
		await sleep(3000);
		report.diskAfterDelete = { hostUsedDeltaMiBFromStart: used() - before, backingImageAllocatedMiB: image().allocatedMiB };
		expect(used() - before).toBeLessThan(150);
	});

	it("opens an existing sandbox only after verifying its disk, with the cap that provider was given", async () => {
		const { ref } = await open("reopen");
		const strict = connect(Math.floor(QUOTA_MIB / 4));
		const ws = (await strict.get(ref))!;
		await expect(ws.readFile("/etc/hostname")).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		await expect(sh(ws, "echo should-not-run")).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		const again = (await connect().get(ref))!;
		expect((await sh(again, "echo ok")).out.trim()).toBe("ok");
	});

	it("deletes a sandbox whose disk is not capped to what was stated, and leaves nothing behind", async () => {
		const tight = connect(Math.floor(QUOTA_MIB / 4));
		const id = `unbounded-${RUN}`;
		await expect(tight.create(spec(id))).rejects.toBeInstanceOf(WorkspaceUnboundedError);
		expect(await provider.list({ sessionId: id })).toEqual([]);
		expect(() => connect(Number.NaN)).toThrow(WorkspaceUnboundedError);
	});

	it("loses a running command when the gateway restarts, and keeps the sandbox, its files and its sessions", async () => {
		const { ref, ws } = await open("restart");
		await ws.writeFile("/workspace/keep.txt", new TextEncoder().encode("still here"));
		const running = (async () => {
			try {
				const r = await sh(ws, "sleep 7780", { timeoutMs: 600_000 });
				return `exit ${JSON.stringify(r.events.at(-1))}`;
			} catch (error) {
				return error instanceof WorkspaceLostError ? "lost" : `other: ${String(error).slice(0, 120)}`;
			}
		})();
		await sleep(2000);
		const t0 = Date.now();
		docker("restart", env.OPENSHELL_LIVE_GATEWAY_CONTAINER!);
		const outcome = await Promise.race([running, sleep(120_000).then(() => "still running after 120 s")]);
		const lostAfterMs = Date.now() - t0;
		let back: Workspace | null = null;
		for (let i = 0; i < 90 && !back; i++) {
			back = await provider.get(ref).catch(() => null);
			if (!back) await sleep(2000);
		}
		const recoveredAfterMs = Date.now() - t0;
		expect(back).not.toBeNull();
		expect((await sh(back!, "cat /workspace/keep.txt")).out).toBe("still here");
		const stillThere = Number((await sh(back!, 'ps -eo args | grep -c "[s]leep 7780"')).out.trim());
		report.gatewayRestart = { runningCommand: outcome, lostAfterMs, gatewayAnswersAgainAfterMs: recoveredAfterMs, commandProcessSurvived: stillThere > 0 };
		// The turn's command ends, as a lost workspace or as a killed process; it does not go on running.
		// OpenShell reports a command ended by the gateway's SIGTERM as exit 143, which the runner reads as a cut-off turn.
		expect(outcome === "lost" || outcome === 'exit {"type":"exit","code":143}').toBe(true);
		expect(stillThere).toBe(0);
	});

	it("leaves no container or volume behind once every sandbox is destroyed", async () => {
		for (const ref of made.splice(0)) await provider.destroy(ref);
		await sleep(5000);
		const now = { containers: docker("ps", "-aq").split("\n").filter(Boolean).length, volumes: docker("volume", "ls", "-q").split("\n").filter(Boolean).length };
		report.leftAfterDestroy = now;
		expect(now.containers).toBeLessThanOrEqual(baseline.containers);
		expect(now.volumes).toBeLessThanOrEqual(baseline.volumes);
	});
});
