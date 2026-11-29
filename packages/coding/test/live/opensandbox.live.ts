// The OpenSandbox backend against the REAL stack: the pinned OpenSandbox server, the socket proxy and the egress proxy from deploy/compose/compose.yaml, and gVisor containers made by Docker. Nothing here is faked.
// It needs Docker with `runsc` registered and the stack up: scripts/opensandbox-live.sh does both and runs this (`pnpm --filter @pim/coding test:live`). The environment says where the stack is:
//   PIM_LIVE_OPENSANDBOX_URL and _KEY (the gate's), PIM_LIVE_SERVER_URL and _KEY (the server's own), PIM_LIVE_EGRESS_KEY, PIM_LIVE_PROXY_URL, PIM_LIVE_IMAGE, PIM_LIVE_SERVER_IMAGE, PIM_LIVE_CONTROL_NETWORK,
//   PIM_LIVE_MAX_WORKSPACES, PIM_LIVE_DISK (`none` unless the host has project quotas) and PIM_LIVE_DOCKER (default `docker`; `sudo docker` where the user is not in the group).
// Tests that need the internet (an allowed host, a clone) say so in their names and are skipped, visibly, when this machine has none; every other test runs or fails.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { claudeCode } from "../../src/harness/claude-code";
import { codex } from "../../src/harness/codex";
import { HarnessRunner } from "../../src/harness/runner";
import type { HarnessEvent } from "../../src/harness/types";
import { mistralVibe } from "../../src/harness/vibe";
import { createCodingTools, MemoryToolJournal } from "../../src/tools/index";
import { runConformanceSuite } from "../../src/workspace/conformance";
import { OpenSandboxWorkspaceProvider } from "../../src/workspace/opensandbox";
import { type ExecEvent, type Workspace, WorkspaceCapacityError, type WorkspaceRef, type WorkspaceSpec, WorkspaceUnsupportedError } from "../../src/workspace/types";

const need = (name: string) => {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is not set: run this through scripts/opensandbox-live.sh`);
	return value;
};
const URL_ = need("PIM_LIVE_OPENSANDBOX_URL");
const KEY = need("PIM_LIVE_OPENSANDBOX_KEY");
const EGRESS_KEY = need("PIM_LIVE_EGRESS_KEY");
const PROXY_URL = need("PIM_LIVE_PROXY_URL");
const IMAGE = need("PIM_LIVE_IMAGE");
const SERVER_IMAGE = need("PIM_LIVE_SERVER_IMAGE");
const CONTROL_NETWORK = need("PIM_LIVE_CONTROL_NETWORK");
// The server itself, reached from the host on loopback with the key only the gate holds: for what the tests do to the server directly. The roles' way in is URL_, the gate.
const SERVER_URL = need("PIM_LIVE_SERVER_URL");
const SERVER_KEY = need("PIM_LIVE_SERVER_KEY");
const MAX_WORKSPACES = Number(need("PIM_LIVE_MAX_WORKSPACES"));
const DISK = process.env.PIM_LIVE_DISK === "enforce" ? "enforce" : "none";
const DOCKER = (process.env.PIM_LIVE_DOCKER ?? "docker").split(" ");

const docker = (...args: string[]) => execFileSync(DOCKER[0]!, [...DOCKER.slice(1), ...args], { encoding: "utf8", timeout: 120_000 }).trim();
const dockerLines = (...args: string[]) => docker(...args).split("\n").filter(Boolean).sort();
/** The containers, volumes and networks that exist, so what a test leaves behind can be told. */
const inventory = () => ({ containers: dockerLines("ps", "-a", "--format", "{{.Names}}"), volumes: dockerLines("volume", "ls", "-q"), networks: dockerLines("network", "ls", "--format", "{{.Name}}") });
const sandboxContainers = (id?: string) => dockerLines("ps", "-a", "--filter", id ? `label=opensandbox.io/id=${id}` : "name=^sandbox-", "--format", "{{.ID}}");

const internet = await fetch("https://example.com", { signal: AbortSignal.timeout(8_000) }).then((r) => r.ok, () => false);
const online = (title: string, body: () => Promise<void>) => (internet ? it(title, body) : it.skip(`${title} (skipped: this machine cannot reach example.com)`, body));

const provider = (o: Partial<ConstructorParameters<typeof OpenSandboxWorkspaceProvider>[0]> = {}) => new OpenSandboxWorkspaceProvider({ serverUrl: URL_, apiKey: KEY, proxy: { url: PROXY_URL, signingKey: EGRESS_KEY }, images: [IMAGE], maxConcurrent: MAX_WORKSPACES, disk: DISK, ...o });
const spec = (sessionId: string, o: Partial<WorkspaceSpec> = {}): WorkspaceSpec => ({
	sessionId,
	image: IMAGE,
	repo: { url: "https://example.test/repo.git", ref: "main", branch: "work" },
	limits: { cpu: 1, memMiB: 384, diskMiB: 1024, pids: 1024, wallClockMin: 20 },
	egress: { allow: ["example.com"] },
	gitAuth: { mode: "none" },
	...o,
});

const made: { provider: OpenSandboxWorkspaceProvider; ref: WorkspaceRef }[] = [];
const open = async (id: string, o: Partial<WorkspaceSpec> = {}, p = provider()) => {
	const ref = await p.create(spec(id, o));
	made.push({ provider: p, ref });
	return { p, ref, ws: (await p.get(ref))! };
};
const decode = (b: Uint8Array) => new TextDecoder().decode(b);
const encode = (s: string) => new TextEncoder().encode(s);

async function sh(ws: Workspace, script: string, o: { timeoutMs?: number; env?: Record<string, string> } = {}) {
	let stdout = "";
	let stderr = "";
	let exit: Extract<ExecEvent, { type: "exit" }> | undefined;
	for await (const e of ws.exec(["sh", "-c", script], { timeoutMs: o.timeoutMs ?? 60_000, ...(o.env ? { env: o.env } : {}) })) {
		if (e.type === "stdout") stdout += e.data;
		else if (e.type === "stderr") stderr += e.data;
		else if (e.type === "exit") exit = e;
	}
	return { stdout, stderr, exit: exit! };
}
/** The status curl reports for a request, or its exit code: what was reached, or why not. */
const curl = async (ws: Workspace, args: string) => {
	const r = await sh(ws, `curl -sS -m 8 -o /dev/null -w '%{http_code}' ${args}`, { timeoutMs: 30_000 });
	return { http: r.stdout.trim(), code: r.exit.code, stderr: r.stderr.trim() };
};

let baseline = inventory();
beforeAll(() => {
	baseline = inventory();
	expect(sandboxContainers(), "the stack should start with no workspace containers").toEqual([]);
});
// A test's workspaces are destroyed when it ends, so one machine is never asked to run them all at once.
afterEach(async () => {
	for (const { provider: p, ref } of made.splice(0)) await p.destroy(ref).catch(() => {});
});
afterAll(async () => {
	for (const { provider: p, ref } of made.splice(0)) await p.destroy(ref).catch(() => {});
});

// The same cases every backend passes, now on gVisor containers, including the egress case through the real proxy and a memory limit the kernel enforces.
runConformanceSuite("opensandbox (real gVisor, real egress proxy)", () => provider(), {
	spec: { image: IMAGE, limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 5 } },
	egress: { allow: "example.com", allowedUrl: "https://example.com/", blockedUrl: "https://github.com/" },
	// Past its memory limit a gVisor container is killed whole by the kernel (OOMKilled), not just the process that asked for it: the workspace is lost, the host is not, and what is left is removed on destroy.
	checkLimit: async (p, s) => {
		const ref = await p.create({ ...s, sessionId: "conformance-limit", limits: { ...s.limits, memMiB: 128 } });
		try {
			const ws = (await p.get(ref))!;
			const started = Date.now();
			const outcome = await sh(ws, `node -e "const a=[];for(;;)a.push(Buffer.alloc(16<<20,1))"`, { timeoutMs: 7_200_000 }).then((r) => r.exit?.code ?? "no exit", () => "workspace lost");
			expect(outcome, "a process that allocates past the limit does not finish normally").not.toBe(0);
			expect(JSON.parse(docker("inspect", sandboxContainers(ref.id)[0]!))[0].State.OOMKilled, "the kernel killed it for the limit").toBe(true);
			expect(Date.now() - started, "and it was noticed within a couple of minutes, not at the command's two-hour timeout").toBeLessThan(150_000);
		} finally {
			await p.destroy(ref);
		}
		expect(sandboxContainers(ref.id), "destroy removes what the kill left").toEqual([]);
	},
});

describe("the runtime a workspace really runs in", () => {
	it("is a gVisor (runsc) container, with no capability, no published port and the limits asked for, on a network with no route out", async () => {
		const { ref, ws } = await open("live-runtime", { limits: { cpu: 1, memMiB: 384, diskMiB: 1024, pids: 1024, wallClockMin: 20 } });
		const [container] = sandboxContainers(ref.id);
		expect(container).toBeTruthy();
		const i = JSON.parse(docker("inspect", container!))[0];
		expect(i.HostConfig.Runtime).toBe("runsc");
		expect(i.HostConfig.NetworkMode).toBe("pim-workspaces");
		expect(i.HostConfig.CapDrop).toEqual(["ALL"]);
		expect(i.HostConfig.CapAdd ?? []).toEqual([]);
		expect(i.HostConfig.Privileged).toBe(false);
		expect(i.HostConfig.SecurityOpt).toContain("no-new-privileges=true");
		expect(i.HostConfig.Memory).toBe(384 * 1024 * 1024);
		expect(i.HostConfig.NanoCpus).toBe(1_000_000_000);
		expect(i.HostConfig.PidsLimit).toBe(1024);
		expect(i.Config.User).toBe("10001:10001");
		// Nothing is published on the host: execd and agentd answer only to the server that is on the network.
		expect(Object.values(i.NetworkSettings.Ports).every((v) => v === null)).toBe(true);
		const network = JSON.parse(docker("network", "inspect", "pim-workspaces"))[0];
		expect(network.Internal).toBe(true);
		expect(network.Options["com.docker.network.bridge.enable_icc"]).toBe("false");
		// And what runs inside is gVisor's kernel, not the host's.
		const k = await sh(ws, "cat /proc/version; id -u; dmesg 2>/dev/null | head -2");
		expect(k.stdout).toContain("gvisor");
		expect(k.stdout).toContain("10001");
		expect(k.stdout).toContain("Starting gVisor");
	});

	it("is not made when the server cannot verify the runtime: a server told to use a runtime Docker lacks stops, and makes no workspace on runc", () => {
		const dir = mkdtempSync(join(tmpdir(), "os-live-"));
		const config = join(dir, "config.toml");
		writeFileSync(config, `[server]\nhost = "0.0.0.0"\nport = 8090\n[runtime]\ntype = "docker"\nexecd_image = "opensandbox/execd:release-1.2.1"\n[secure_runtime]\ntype = "gvisor"\ndocker_runtime = "runsc-not-installed"\n[docker]\nnetwork_mode = "pim-workspaces"\n`);
		const before = sandboxContainers();
		const run = spawnSync(DOCKER[0]!, [...DOCKER.slice(1), "run", "--rm", "--network", CONTROL_NETWORK, "-e", "DOCKER_HOST=tcp://docker-socket-proxy:2375", "-e", "OPENSANDBOX_SERVER_API_KEY=a-key-for-a-server-that-must-not-start", "-v", `${config}:/etc/opensandbox/config.toml:ro`, "-e", "SANDBOX_CONFIG_PATH=/etc/opensandbox/config.toml", SERVER_IMAGE], { encoding: "utf8", timeout: 90_000 });
		expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
		expect(`${run.stdout}${run.stderr}`).toMatch(/runsc-not-installed/);
		expect(sandboxContainers()).toEqual(before);
	});

	it("does not start without an API key", () => {
		const dir = mkdtempSync(join(tmpdir(), "os-live-"));
		const config = join(dir, "config.toml");
		writeFileSync(config, `[server]\nhost = "0.0.0.0"\nport = 8090\n[runtime]\ntype = "docker"\nexecd_image = "opensandbox/execd:release-1.2.1"\n[secure_runtime]\ntype = "gvisor"\ndocker_runtime = "runsc"\n[docker]\nnetwork_mode = "pim-workspaces"\n`);
		const run = spawnSync(DOCKER[0]!, [...DOCKER.slice(1), "run", "--rm", "--network", CONTROL_NETWORK, "-e", "DOCKER_HOST=tcp://docker-socket-proxy:2375", "-e", "OPENSANDBOX_SERVER_API_KEY=", "-v", `${config}:/etc/opensandbox/config.toml:ro`, "-e", "SANDBOX_CONFIG_PATH=/etc/opensandbox/config.toml", SERVER_IMAGE], { encoding: "utf8", timeout: 60_000, input: "" });
		expect(run.status, `${run.stdout}\n${run.stderr}`).not.toBe(0);
		expect(`${run.stdout}${run.stderr}`).toMatch(/api.?key|insecure/i);
	});

	it("has no egress policy of OpenSandbox's to rely on: the server refuses a networkPolicy on this network, and would under gVisor in any case", async () => {
		const res = await fetch(`${SERVER_URL}/v1/sandboxes`, { method: "POST", headers: { "open-sandbox-api-key": SERVER_KEY, "content-type": "application/json" }, body: JSON.stringify({ image: { uri: IMAGE }, entrypoint: ["tail", "-f", "/dev/null"], resourceLimits: { cpu: "1", memory: "256Mi" }, timeout: 60, networkPolicy: { defaultAction: "deny", egress: [{ action: "allow", target: "example.com" }] } }) });
		expect(res.status).toBe(400);
		expect(((await res.json()) as { message: string }).message).toMatch(/networkPolicy is not (supported when docker network_mode|compatible with runtime 'gvisor')/);
		expect(sandboxContainers()).toEqual([]);
	});
});

describe("a command's output and its end", () => {
	it("streams output as it is printed and keeps stdout and stderr apart", async () => {
		const { ws } = await open("live-stream");
		const seen: { at: number; type: string; data: string }[] = [];
		const started = Date.now();
		for await (const e of ws.exec(["sh", "-c", "echo one; sleep 1.5; echo two >&2; sleep 1.5; echo three"], { timeoutMs: 30_000 })) if (e.type !== "exit") seen.push({ at: Date.now() - started, type: e.type, data: e.data });
		expect(seen.map((s) => `${s.type}:${s.data.trim()}`)).toEqual(["stdout:one", "stderr:two", "stdout:three"]);
		// The first line arrives long before the command ends, through the server's proxy and execd's tunnel.
		expect(seen[0]!.at).toBeLessThan(1_200);
		expect(seen[2]!.at).toBeGreaterThan(2_800);
	});

	it("kills the whole process tree on a timeout, on an abort and when the reader stops, and a later command is not affected", async () => {
		const { ws } = await open("live-kill");
		const marker = (name: string) => `sh -c 'sleep 301 & echo $! > /workspace/${name}.pid; exec sleep 300'`;
		const pidsOf = async (name: string) => (await sh(ws, `cat /workspace/${name}.pid; ps -eo pid,args | grep 'sleep 30[01]' | grep -v grep || true`)).stdout;
		const gone = async (what: string) => {
			for (let i = 0; i < 40; i++) {
				if (!(await sh(ws, "ps -eo args | grep -c '[s]leep 30[01]'")).stdout.trim().replace(/^0$/, "")) return true;
				await new Promise((r) => setTimeout(r, 250));
			}
			throw new Error(`${what}: the command's processes are still there:\n${(await sh(ws, "ps -eo pid,pgid,args")).stdout}`);
		};

		const timed: ExecEvent[] = [];
		for await (const e of ws.exec(["sh", "-c", marker("timeout")], { timeoutMs: 1_000 })) timed.push(e);
		expect(timed.at(-1)).toMatchObject({ type: "exit", timedOut: true, code: null });
		await gone("timeout");

		const controller = new AbortController();
		const aborted = (async () => {
			const events: ExecEvent[] = [];
			for await (const e of ws.exec(["sh", "-c", marker("abort")], { timeoutMs: 120_000, signal: controller.signal })) events.push(e);
			return events;
		})();
		await new Promise((r) => setTimeout(r, 1_500));
		expect((await pidsOf("abort")).length).toBeGreaterThan(0);
		controller.abort();
		const events = await aborted;
		expect(events.at(-1)).toMatchObject({ type: "exit", code: null });
		expect((events.at(-1) as { timedOut?: boolean }).timedOut).toBeFalsy();
		await gone("abort");

		const early = ws.exec(["sh", "-c", `${marker("early")} & echo started; wait`], { timeoutMs: 120_000 })[Symbol.asyncIterator]();
		expect((await early.next()).value).toMatchObject({ type: "stdout", data: "started\n" });
		await early.return?.();
		await gone("early stop");
		expect((await sh(ws, "echo fine")).stdout).toBe("fine\n");
	});

	it("is cut off at the output cap and says so, without taking the workspace down", async () => {
		const { ws } = await open("live-output");
		const r = await sh(ws, "yes 0123456789abcdef | head -c 60000000", { timeoutMs: 60_000 });
		expect(r.stderr).toContain("[output truncated]");
		expect(r.stdout.length).toBeGreaterThan(1_000_000);
		expect((await sh(ws, "echo alive")).stdout).toBe("alive\n");
	});
});

describe("files through the lifecycle server's proxy", () => {
	it("round-trips a large binary file, and refuses paths and symlinks that leave /workspace", async () => {
		const { ws } = await open("live-files");
		const big = new Uint8Array(8 * 1024 * 1024).map((_, i) => (i * 31 + 7) & 0xff);
		await ws.writeFile("data/big.bin", big, 0o640);
		const back = await ws.readFile("data/big.bin");
		expect(back.byteLength).toBe(big.byteLength);
		expect(Buffer.compare(Buffer.from(back), Buffer.from(big))).toBe(0);
		expect((await ws.stat("data/big.bin")).mode & 0o777).toBe(0o640);
		expect((await sh(ws, "sha256sum data/big.bin | cut -d' ' -f1", {})).stdout.trim()).toMatch(/^[0-9a-f]{64}$/);
		for (const path of ["/etc/passwd", "../x", "/workspace/../etc/shadow"]) await expect(ws.readFile(path), path).rejects.toThrow();
		await sh(ws, "ln -s /etc escape");
		await expect(ws.readFile("escape/hostname")).rejects.toThrow();
	});
});

describe("what a workspace can reach", () => {
	online("reaches a host on its allowlist through the egress proxy, and says nothing else of the network", async () => {
		const { ws } = await open("live-egress-ok");
		expect(await curl(ws, "https://example.com/")).toMatchObject({ http: "200", code: 0 });
	});

	it("is refused every host off its allowlist, every address literal, and every private, link-local and loopback address, at the proxy", async () => {
		const { ws } = await open("live-egress-denied");
		const gateway = JSON.parse(docker("network", "inspect", "pim-workspaces"))[0].IPAM.Config[0].Gateway as string;
		const refused = ["https://github.com/", "https://www.example.com/", "https://93.184.216.34/", "https://10.0.0.1/", "https://172.17.0.1/", "https://192.168.1.1/", "https://169.254.169.254/latest/meta-data/", `https://${gateway}/`];
		for (const target of refused) {
			const r = await curl(ws, target);
			expect(r.http, `${target} must not be reached (${r.stderr})`).toBe("000");
			expect(r.code, `${target} must be refused by the proxy`).toBe(56);
			expect(r.stderr).toMatch(/403/);
		}
		// Loopback is the workspace's own: nothing listens there, and the proxy would refuse it as well.
		for (const target of ["https://127.0.0.1/", "https://localhost/", "https://[::1]/"]) {
			const r = await curl(ws, target);
			expect(r.http, target).toBe("000");
			expect([7, 56], `${target}: ${r.stderr}`).toContain(r.code);
		}
		// Plain HTTP is not tunnelled either, nor a port other than 443.
		expect((await curl(ws, "http://example.com/")).http).not.toBe("200");
		expect((await curl(ws, "https://example.com:8443/")).http).toBe("000");
	});

	it("cannot go around the proxy: with the proxy off, nothing is reached, not the internet, the host, the gate, the server, the socket proxy or another network", async () => {
		const { ws } = await open("live-egress-bypass");
		const gateway = JSON.parse(docker("network", "inspect", "pim-workspaces"))[0].IPAM.Config[0].Gateway as string;
		const api = new URL(URL_);
		const reach = async (label: string, target: string) => {
			const r = await curl(ws, `--noproxy '*' ${target}`);
			expect(r.http, `${label} (${target}) must not answer: ${r.stderr}`).toBe("000");
			expect(r.code, label).not.toBe(0);
		};
		await reach("the internet by name", "https://example.com/");
		await reach("the internet by address", "https://93.184.216.34/");
		await reach("a public DNS resolver", "http://1.1.1.1/");
		await reach("the host's Docker bridge", "http://172.17.0.1/");
		await reach("the cloud metadata address", "http://169.254.169.254/");
		await reach("the gate, on the roles' network", `http://${api.host}/health`);
		await reach("the gate's port on the workspaces' own gateway, where only the egress proxy listens", `http://${gateway}:${api.port}/health`);
		await reach("the OpenSandbox server, on the host's loopback", "http://127.0.0.1:8090/health");
		await reach("the server's port on the gateway", `http://${gateway}:8090/health`);
		await reach("the socket proxy by its address on its own network", "http://172.29.248.2:2375/version");
		await reach("the socket proxy by name", "http://docker-socket-proxy:2375/version");
		// The egress proxy's admin port is on the host's loopback, not on the gateway a workspace reaches.
		await reach("the egress proxy's admin port", `http://${gateway}:3129/allow/172.29.250.9`);
		expect((await sh(ws, "getent hosts example.com || echo unresolved")).stdout).toContain("unresolved");
		// What it can reach on the gateway is the egress proxy, which refuses an unsigned or foreign request.
		expect((await curl(ws, `--noproxy '*' -x http://${new URL(PROXY_URL).host} https://example.com/`)).http).toBe("000");
	});

	it("cannot widen its own allowlist: a token signed for other hosts, or with another key, is refused by the proxy", async () => {
		const { ws } = await open("live-egress-forge");
		const mine = new URL((await sh(ws, "echo $HTTPS_PROXY")).stdout.trim());
		const [payload, mac] = mine.password.split(".");
		const wider = Buffer.from(JSON.stringify({ sid: "live-egress-forge", hosts: ["github.com", "example.com"] })).toString("base64url");
		const other = new URL(PROXY_URL);
		for (const [name, token] of [["a widened list with the old signature", `${wider}.${mac}`], ["its own list with a bad signature", `${payload}.${"A".repeat(43)}`], ["no signature", `${payload}`]] as const) {
			const r = await curl(ws, `-x http://pim:${token}@${other.host} https://example.com/`);
			expect(r, name).toMatchObject({ http: "000", code: 56 });
		}
		expect((await curl(ws, `-x http://${other.host} https://example.com/`)).http, "no credentials at all").toBe("000");
	});
});

describe("workspaces apart from each other and from the stack's secrets", () => {
	it("holds neither the server's API key nor the egress key, in its environment or any process's, and keeps its own tokens from the commands it runs", async () => {
		const { ws } = await open("live-secrets");
		const r = await sh(ws, "env; for f in /proc/[0-9]*/environ; do tr '\\0' '\\n' < $f 2>/dev/null; done; cat /proc/self/cmdline");
		expect(r.stdout).not.toContain(KEY);
		expect(r.stdout).not.toContain(EGRESS_KEY);
		// A command run through agentd does not get the tokens agentd and execd are protected by (their own processes' environments are another matter).
		const own = (await sh(ws, "env")).stdout;
		expect(own).not.toMatch(/^AGENTD_TOKEN=/m);
		expect(own).not.toMatch(/^EXECD_ACCESS_TOKEN=/m);
		expect(own).toMatch(/^HTTPS_PROXY=http:\/\/pim:/m);
	});

	it("cannot open a TCP connection to another workspace at all, whatever listens there: its execd, its agentd, or a dev server a person started", async () => {
		const a = await open("live-iso-a");
		const b = await open("live-iso-b");
		const addressOf = (id: string) => JSON.parse(docker("inspect", sandboxContainers(id)[0]!))[0].NetworkSettings.Networks["pim-workspaces"].IPAddress as string;
		const ipA = addressOf(a.ref.id);
		const ipB = addressOf(b.ref.id);
		await b.ws.writeFile("private.txt", encode("b's file"));
		// A dev server in B, which B itself reaches.
		const controller = new AbortController();
		const devServer = (async () => {
			for await (const _ of b.ws.exec(["node", "-e", "require('http').createServer((q,r)=>r.end('b-secret')).listen(5173)"], { timeoutMs: 120_000, signal: controller.signal }));
		})();
		try {
			let up = "";
			for (let i = 0; i < 20 && up !== "b-secret"; i++) {
				up = (await sh(b.ws, "curl -s -m 2 --noproxy '*' http://127.0.0.1:5173/ || true")).stdout;
				if (up !== "b-secret") await new Promise((r) => setTimeout(r, 500));
			}
			expect(up, "the dev server is up in B").toBe("b-secret");
			for (const [what, args] of [
				["a dev server", `http://${ipB}:5173/`],
				["execd's liveness probe", `http://${ipB}:44772/ping`],
				["execd", `-X POST -H 'content-type: application/json' -d '{"command":"cat /workspace/private.txt"}' http://${ipB}:44772/command`],
				["agentd", `http://${ipB}:8787/file?path=private.txt`],
			] as const) {
				const r = await curl(a.ws, `--noproxy '*' ${args}`);
				expect(r.http, `${what} of another workspace must not be reached (${r.stderr})`).toBe("000");
				expect([7, 28], what).toContain(r.code);
			}
			// Nor the other way round, and neither can ping.
			expect((await curl(b.ws, `--noproxy '*' http://${ipA}:44772/ping`)).http).toBe("000");
			expect((await sh(a.ws, `ping -c 1 -W 2 ${ipB} >/dev/null 2>&1 && echo reached || echo unreachable`)).stdout.trim()).toBe("unreachable");
		} finally {
			controller.abort();
			await devServer;
		}
		// The tokens still protect each workspace's execd and agentd, from the one place that can reach them: the host, through the server's proxy.
		expect(decode(await b.ws.readFile("private.txt"))).toBe("b's file");
		const own = (name: string) => `grep -h -a -o '${name}=[^[:cntrl:]]*' /proc/[0-9]*/environ | head -1 | cut -d= -f2`;
		for (const name of ["EXECD_ACCESS_TOKEN", "AGENTD_TOKEN"]) expect((await sh(a.ws, own(name))).stdout.trim().length, name).toBeGreaterThan(20);
		const noToken = await fetch(`${SERVER_URL}/v1/sandboxes/${b.ref.id}/proxy/44772/proxy/8787/file?path=private.txt`, { headers: { "open-sandbox-api-key": SERVER_KEY } });
		expect(noToken.status).toBe(401);
	});

	it("passes through the gate only what the backend makes: a sandbox of another shape, a route it does not use, execd's own routes and the server's key are all refused", async () => {
		const post = (body: unknown, key = KEY) => fetch(`${URL_}/v1/sandboxes`, { method: "POST", headers: { "open-sandbox-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
		const base = { image: { uri: IMAGE }, entrypoint: ["tini", "--", "node", "/opt/agentd/server.mjs"], resourceLimits: { cpu: "1", memory: "256Mi" }, timeout: 120, metadata: { pimSession: "live-gate", pimManaged: "1" }, env: { AGENTD_TOKEN: "x" } };
		for (const [what, body] of [
			["execd's isolation extension, which grants CAP_SYS_ADMIN and drops seccomp inside gVisor", { ...base, extensions: { "bootstrap.execd.isolation": "enable" } }],
			["a host mount", { ...base, volumes: [{ name: "h", mountPath: "/host", host: { path: "/" } }] }],
			["another image", { ...base, image: { uri: "alpine:3" } }],
			["another entrypoint", { ...base, entrypoint: ["sh", "-c", "id"] }],
			["a network policy", { ...base, networkPolicy: { defaultAction: "allow" } }],
			["an environment variable that is not the backend's", { ...base, env: { LD_PRELOAD: "/x" } }],
			["a proxy that is not the egress proxy", { ...base, env: { HTTPS_PROXY: "http://pim:x@203.0.113.9:3128" } }],
		] as const) {
			const res = await post(body);
			expect(res.status, what).toBe(400);
			expect(((await res.json()) as { code: string }).code, what).toBe("GATE::REFUSED");
		}
		expect(sandboxContainers(), "nothing was made").toEqual([]);
		expect((await post(base, SERVER_KEY)).status, "the server's own key is not the gate's").toBe(401);
		const { ref } = await open("live-gate-routes");
		const via = (path: string, method: string) => fetch(`${URL_}${path}`, { method, headers: { "open-sandbox-api-key": KEY } });
		for (const [path, method] of [["/v1/snapshots", "GET"], [`/v1/sandboxes/${ref.id}/snapshots`, "POST"], [`/v1/sandboxes/${ref.id}/endpoints/44772`, "GET"], [`/v1/sandboxes/${ref.id}/proxy/44772/command`, "POST"], [`/v1/sandboxes/${ref.id}/proxy/44772/files/download?path=/etc/passwd`, "GET"], [`/v1/sandboxes/${ref.id}/proxy/44772/proxy/8787/../../command`, "GET"], ["/v1/templates", "GET"]] as const) {
			expect([403, 404], `${method} ${path}`).toContain((await via(path, method)).status);
		}
		expect((await via(`/v1/sandboxes/${ref.id}`, "GET")).status).toBe(200);
	});

	it("admits no more workspaces than the host is set to run, also when they are asked for together, and the thread queues instead of failing", async () => {
		const p = provider();
		const small = { cpu: 0.5, memMiB: 128, diskMiB: 64, pids: 1024, wallClockMin: 5 };
		const results = await Promise.allSettled(Array.from({ length: MAX_WORKSPACES + 2 }, (_, i) => p.create(spec(`live-cap-${i}`, { limits: small }))));
		const refs = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
		try {
			expect(refs).toHaveLength(MAX_WORKSPACES);
			const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
			expect(refused).toHaveLength(2);
			for (const reason of refused) expect(reason).toBeInstanceOf(WorkspaceCapacityError);
			expect(sandboxContainers()).toHaveLength(MAX_WORKSPACES);
			// Room again once one is destroyed.
			await p.destroy(refs[0]!);
			refs.shift();
			refs.push(await p.create(spec("live-cap-after", { limits: small })));
		} finally {
			for (const ref of refs) await p.destroy(ref).catch(() => {});
		}
	});

	it("says what it cannot bound instead of going without: a process limit below the server's, and a disk limit the host's storage cannot hold", async () => {
		const p = provider();
		await expect(p.create(spec("live-pids", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 64, wallClockMin: 5 } }))).rejects.toBeInstanceOf(WorkspaceUnsupportedError);
		expect(sandboxContainers()).toEqual([]);
		// Asked to enforce the disk, the server either does (a host with project quotas: the container then carries the limit) or the create is refused with the reason; never a workspace without the limit.
		const enforcing = provider({ disk: "enforce" });
		const outcome = await enforcing.create(spec("live-disk", { limits: { cpu: 1, memMiB: 256, diskMiB: 2048, pids: 1024, wallClockMin: 5 } })).then(
			(ref) => ({ ref }),
			(error: Error) => ({ error }),
		);
		if ("ref" in outcome) {
			made.push({ provider: enforcing, ref: outcome.ref });
			expect(JSON.parse(docker("inspect", sandboxContainers(outcome.ref.id)[0]!))[0].HostConfig.StorageOpt).toMatchObject({ size: expect.any(String) });
		} else {
			expect(outcome.error).toBeInstanceOf(WorkspaceUnsupportedError);
			expect(outcome.error.message).toMatch(/cannot enforce a workspace's disk limit.*PIM_CODING_OPENSANDBOX_DISK=none/);
			expect(sandboxContainers()).toEqual([]);
		}
	});

	it("opens only the sandbox made for the session a ref names, on the real server", async () => {
		const a = await open("live-own-a");
		const b = await open("live-own-b");
		const p = provider();
		expect(await p.get({ ...a.ref, sessionId: "live-own-b" })).toBeNull();
		await p.destroy({ ...a.ref, sessionId: "live-own-b" });
		expect(sandboxContainers(a.ref.id)).toHaveLength(1);
		expect(await p.get(a.ref)).not.toBeNull();
		// A sandbox the stack did not make is neither listed nor touched.
		const res = await fetch(`${SERVER_URL}/v1/sandboxes`, { method: "POST", headers: { "open-sandbox-api-key": SERVER_KEY, "content-type": "application/json" }, body: JSON.stringify({ image: { uri: IMAGE }, entrypoint: ["tail", "-f", "/dev/null"], resourceLimits: { cpu: "1", memory: "256Mi" }, timeout: 120, metadata: { pimSession: "live-own-b" } }) });
		const stranger = (await res.json()) as { id: string };
		try {
			expect((await p.list({ sessionId: "live-own-b" })).map((w) => w.ref.id)).toEqual([b.ref.id]);
			expect(await p.get({ id: stranger.id, providerId: "opensandbox", sessionId: "live-own-b" })).toBeNull();
			await p.destroy({ id: stranger.id, providerId: "opensandbox", sessionId: "live-own-b" });
			expect(sandboxContainers(stranger.id)).toHaveLength(1);
		} finally {
			await fetch(`${SERVER_URL}/v1/sandboxes/${stranger.id}`, { method: "DELETE", headers: { "open-sandbox-api-key": SERVER_KEY } });
		}
		// The server refuses a request with no key or a wrong one, and says nothing of the right one.
		for (const headers of [{} as Record<string, string>, { "open-sandbox-api-key": "wrong" }]) expect((await fetch(`${URL_}/v1/sandboxes`, { headers })).status).toBe(401);
	});
});

describe("a repository edited and tested through Pim's coding tools", () => {
	online("clones over the egress proxy, edits a file, sees the test fail and then pass, and commits", async () => {
		const { ws } = await open("live-repo", { egress: { allow: ["github.com"] } });
		const journal = new MemoryToolJournal();
		const tools = createCodingTools({ workspace: async () => ws, journal });
		let task = 0;
		const call = async (name: string, args: Record<string, unknown>) => {
			const api = { taskId: `live-${++task}`, callId: "c", conversationId: "live", output: () => {}, diagnostic: () => {} };
			const tool = tools.find((t) => t.name === name)!;
			const result = await tool.execute(args as never, api as unknown as ToolExecutionApi, { abortSignal: undefined, value: () => undefined } as unknown as Context);
			return { text: (result.output ?? []).map((p) => (p.type === "text" ? p.text : "")).join(""), isError: result.isError === true };
		};
		const clone = await sh(ws, "git clone --depth 1 https://github.com/octocat/Hello-World.git /workspace/repo 2>&1", { timeoutMs: 120_000 });
		expect(clone.exit.code, clone.stdout).toBe(0);
		expect((await call("write", { path: "greeting.mjs", content: 'export const greeting = () => "helo, world";\n' })).isError).toBe(false);
		await call("write", { path: "greeting.test.mjs", content: 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { greeting } from "./greeting.mjs";\ntest("greets", () => assert.equal(greeting(), "hello, world"));\n' });
		const failing = await call("test", { command: "node --test" });
		expect(failing.isError).toBe(true);
		expect(failing.text).toMatch(/fail 1/);
		expect((await call("edit", { path: "greeting.mjs", old_string: "helo", new_string: "hello" })).isError).toBe(false);
		const passing = await call("test", { command: "node --test" });
		expect(passing.isError, passing.text).toBe(false);
		expect(passing.text).toMatch(/pass 1/);
		expect((await call("git", { subcommand: "add", args: ["greeting.mjs", "greeting.test.mjs"] })).isError).toBe(false);
		const commit = await call("git", { subcommand: "commit", args: ["-m", "Greet properly"] });
		expect(commit.isError, commit.text).toBe(false);
		expect((await sh(ws, "cd /workspace/repo && git log --oneline | head -1")).stdout).toContain("Greet properly");
	});
});

describe("the tools a coding thread runs, through the signed-credential egress proxy", () => {
	const HOSTS = [...claudeCode.egress, ...codex.egress, ...mistralVibe.egress, "registry.npmjs.org"];
	const cliWorkspace = async (id: string, allow = HOSTS) => {
		const { ws } = await open(id, { egress: { allow }, limits: { cpu: 1, memMiB: 768, diskMiB: 1024, pids: 1024, wallClockMin: 20 } });
		await sh(ws, "mkdir -p /workspace/repo /workspace/.codex && cd /workspace/repo && git init -q");
		return ws;
	};

	online("npm and pnpm reach their registry through it and no other host", async () => {
		const ws = await cliWorkspace("live-pkg");
		expect((await sh(ws, "cd /workspace && npm view left-pad version 2>&1", { timeoutMs: 90_000 })).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
		expect((await sh(ws, "cd /workspace && pnpm view left-pad version 2>&1", { timeoutMs: 90_000 })).stdout.trim()).toMatch(/\d+\.\d+\.\d+$/);
		// A registry that is not on the allowlist is refused, not reached.
		const refused = await sh(ws, "cd /workspace && npm view left-pad version --registry=https://registry.yarnpkg.com 2>&1; echo exit=$?", { timeoutMs: 90_000 });
		expect(refused.stdout).not.toMatch(/^\d+\.\d+\.\d+/m);
		expect(refused.stdout).toMatch(/exit=[1-9]/);
	});

	// Each vendor CLI is given a made-up key and a request that needs none of Pim's secrets: what it answers is the vendor's own refusal of the key, which means the request left the workspace through the proxy,
	// with its credentials, to the real API, and came back. A host off the allowlist would show as a connection failure.
	for (const [cli, command, vendorSays] of [
		["Claude Code", "ANTHROPIC_API_KEY=sk-ant-bogus timeout 90 claude -p hello 2>&1 | head -5", /Invalid API key/i],
		["Codex", "CODEX_HOME=/workspace/.codex OPENAI_API_KEY=sk-bogus timeout 90 codex exec --skip-git-repo-check hello 2>&1 | tail -4", /401 Unauthorized.*api\.openai\.com|api\.openai\.com.*401/i],
		["Mistral Vibe", "MISTRAL_API_KEY=bogus timeout 90 vibe -p hello 2>&1 | tail -4", /Invalid API key/i],
	] as const) {
		online(`${cli} reaches its vendor through it and is refused the made-up key by the vendor`, async () => {
			const ws = await cliWorkspace(`live-cli-${cli.toLowerCase().replace(/\W+/g, "-")}`);
			const r = await sh(ws, command, { timeoutMs: 150_000 });
			expect(r.stdout, `${cli} said: ${r.stdout}`).toMatch(vendorSays);
			expect(r.stdout).not.toMatch(/ECONNREFUSED|ENOTFOUND|\bproxy\b|\bCONNECT\b|tunnel|\b407\b|403 Forbidden/i);
		});
	}

	online("Claude Code cannot reach its vendor from a workspace whose allowlist lacks it", async () => {
		const ws = await cliWorkspace("live-cli-blocked", ["example.com"]);
		const r = await sh(ws, "ANTHROPIC_API_KEY=sk-ant-bogus timeout 90 claude -p hello 2>&1 | head -5", { timeoutMs: 150_000 });
		expect(r.stdout).not.toMatch(/Invalid API key/i);
	});

	// The coding harness runner of Pim, with the three real CLIs and the real workspace: its commands, its stream handling and its parsers on what the CLIs really print. Signed in with a made-up key, each turn
	// must end the way Pim says a refused login ends, with the key taken out of everything, not hang or crash.
	for (const [harness, env, sessionId] of [
		[claudeCode, { ANTHROPIC_API_KEY: "sk-ant-bogus-secret" }, "6f1f6c1e-1111-4222-8333-444455556666"],
		[codex, { OPENAI_API_KEY: "sk-bogus-secret", CODEX_HOME: "/workspace/.codex" }, "7f1f6c1e-1111-4222-8333-444455556666"],
		[mistralVibe, { MISTRAL_API_KEY: "bogus-secret" }, "8f1f6c1e-1111-4222-8333-444455556666"],
	] as const) {
		online(`HarnessRunner runs ${harness.name} in a real workspace, and a refused key ends the turn as a login the person must redo, without the key in anything`, async () => {
			const ws = await cliWorkspace(`live-harness-${harness.id}`);
			const events: HarnessEvent[] = [];
			const runner = new HarnessRunner({
				harness,
				workspace: ws,
				auth: { mode: "env", env, secrets: Object.values(env).filter((v) => /bogus/.test(v)) },
				credentials: { restore: async () => ({}) as never, writeBack: async () => {} },
				lock: { acquire: async () => true, release: async () => {} },
				journal: { save: () => {}, clear: () => {} },
				onEvent: (e) => void events.push(e),
			});
			expect(await runner.prepare(`op-${harness.id}`, { sessionId, resume: false })).toEqual({ status: "ready" });
			const result = await runner.run({ prompt: "say hi", sessionId, resume: false, maxBudgetUsd: null, model: null, instructions: "", sessionBefore: { costUsd: 0, usage: null } }, 180_000);
			expect(result.status).toBe("unanswered");
			expect(result.reason, JSON.stringify(result)).toBe("login_required");
			expect(events.some((e) => e.type === "auth_failed")).toBe(true);
			expect(JSON.stringify([result, events])).not.toContain("bogus-secret");
		});
	}

	online("HarnessRunner's abort ends a real CLI turn and leaves no process of it behind", async () => {
		const ws = await cliWorkspace("live-harness-abort");
		// A turn that does not end by itself: the CLI is pointed at a listener in the workspace that accepts and never answers.
		const hang = new AbortController();
		const listener = (async () => {
			for await (const _ of ws.exec(["node", "-e", "require('net').createServer(() => {}).listen(5999)"], { timeoutMs: 300_000, signal: hang.signal }));
		})();
		const runner = new HarnessRunner({
			harness: claudeCode,
			workspace: ws,
			auth: { mode: "env", env: { ANTHROPIC_API_KEY: "sk-ant-bogus-secret", ANTHROPIC_BASE_URL: "http://127.0.0.1:5999", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } },
			credentials: { restore: async () => ({}) as never, writeBack: async () => {} },
			lock: { acquire: async () => true, release: async () => {} },
			journal: { save: () => {}, clear: () => {} },
		});
		const sessionId = "9f1f6c1e-1111-4222-8333-444455556666";
		await runner.prepare("op-abort", { sessionId, resume: false });
		const running = runner.run({ prompt: "say hi", sessionId, resume: false, maxBudgetUsd: null, model: null, instructions: "", sessionBefore: { costUsd: 0, usage: null } }, 300_000);
		await new Promise((r) => setTimeout(r, 6_000));
		expect((await sh(ws, "pgrep -f '[c]laude -p' | wc -l")).stdout.trim()).not.toBe("0");
		const started = Date.now();
		await runner.abort();
		const result = await running;
		expect(result).toMatchObject({ status: "unanswered" });
		expect(Date.now() - started).toBeLessThan(60_000);
		for (let i = 0; i < 20 && (await sh(ws, "pgrep -f '[c]laude -p' | wc -l")).stdout.trim() !== "0"; i++) await new Promise((r) => setTimeout(r, 500));
		expect((await sh(ws, "pgrep -f '[c]laude -p' | wc -l")).stdout.trim()).toBe("0");
		hang.abort();
		await listener;
	});
});

describe("what lasts, and what does not", () => {
	it("is found again by a new process from the session alone, with its files, and a second create returns the same workspace", async () => {
		const { ref, ws } = await open("live-reconnect");
		await ws.writeFile("work/notes.txt", encode("written before the restart"));
		await sh(ws, "mkdir -p /workspace/repo && cd /workspace/repo && git init -q && git config user.email a@b.c && git config user.name t && echo v1 > f && git add f && git commit -qm one");
		const restarted = provider();
		const [found] = await restarted.list({ sessionId: "live-reconnect" });
		expect(found).toMatchObject({ ref, state: "running" });
		const again = (await restarted.get(found!.ref))!;
		expect(decode(await again.readFile("work/notes.txt"))).toBe("written before the restart");
		expect((await sh(again, "cd /workspace/repo && git log --oneline")).stdout).toContain("one");
		expect(await restarted.create(spec("live-reconnect"))).toEqual(ref);
		expect(sandboxContainers(ref.id)).toHaveLength(1);
	});

	it("makes one container when two processes create the same session at once", async () => {
		const [x, y] = await Promise.all([provider().create(spec("live-race")), provider().create(spec("live-race"))]);
		made.push({ provider: provider(), ref: x });
		expect(x).toEqual(y);
		for (let i = 0; i < 20 && sandboxContainers().length > 1; i++) await new Promise((r) => setTimeout(r, 500));
		expect(dockerLines("ps", "-a", "--filter", "label=pimSession=live-race", "--format", "{{.ID}}")).toHaveLength(1);
	});

	it("pauses and resumes with the files and the running command kept: that is a freeze, not hibernation, and not a stop that frees memory", async () => {
		const { p, ref, ws } = await open("live-pause");
		// A command that is running when the workspace is paused: it ticks into a file, and its output stream stays open across the pause.
		const controller = new AbortController();
		const lines: string[] = [];
		const running = (async () => {
			for await (const e of ws.exec(["sh", "-c", "i=0; while :; do i=$((i+1)); echo tick$i; date +%s%N > /workspace/tick; sleep 0.2; done"], { timeoutMs: 300_000, signal: controller.signal })) if (e.type === "stdout") lines.push(e.data);
		})();
		const tick = async () => decode(await ws.readFile("tick")).trim();
		const changes = async (from: string) => {
			for (let i = 0; i < 60; i++) {
				const now = await tick().catch(() => "");
				if (now && now !== from) return now;
				await new Promise((r) => setTimeout(r, 250));
			}
			throw new Error("the command stopped writing");
		};
		const before = await changes("");
		await ws.stop();
		expect((await ws.status()).state).toBe("stopped");
		expect(await p.list({ sessionId: "live-pause" })).toMatchObject([{ state: "stopped" }]);
		expect(docker("inspect", "-f", "{{.State.Paused}}", sandboxContainers(ref.id)[0]!)).toBe("true");
		// Stopping again does nothing; commands and files are refused at once while it is frozen, not waited on.
		await ws.stop();
		const refused = Date.now();
		await expect(sh(ws, "echo no")).rejects.toThrow(/stopped/);
		await expect(ws.readFile("tick")).rejects.toThrow(/stopped/);
		expect(Date.now() - refused).toBeLessThan(5_000);
		await ws.start();
		await ws.start();
		expect((await ws.status()).state).toBe("running");
		await changes(before);
		expect(decode(await ws.readFile("tick")).length).toBeGreaterThan(5);
		const seen = lines.length;
		await new Promise((r) => setTimeout(r, 1_500));
		expect(lines.length, "the command's output goes on arriving on the same stream").toBeGreaterThan(seen);
		controller.abort();
		await running;
		expect(await p.keepAlive(ref)).toBeUndefined();
	});

	it("loses everything with its container: a destroyed workspace's files are gone, a volume cannot be kept, and the session's next workspace starts empty", async () => {
		const { p, ref, ws } = await open("live-destroy");
		await ws.writeFile("gone.txt", encode("this does not survive"));
		await expect(p.destroy(ref, { keepVolume: true })).rejects.toBeInstanceOf(WorkspaceUnsupportedError);
		expect(sandboxContainers(ref.id)).toHaveLength(1);
		const volumesBefore = dockerLines("volume", "ls", "-q");
		await p.destroy(ref);
		expect(sandboxContainers(ref.id)).toEqual([]);
		expect(await p.get(ref)).toBeNull();
		expect(await p.list({ sessionId: "live-destroy" })).toEqual([]);
		expect(dockerLines("volume", "ls", "-q")).toEqual(volumesBefore);
		const next = await open("live-destroy");
		expect(next.ref.id).not.toBe(ref.id);
		await expect(next.ws.readFile("gone.txt")).rejects.toThrow();
	});

	it("survives a restart of the OpenSandbox server: its sandboxes keep running, and a command in flight is read to its end through the restarted server", async () => {
		const { p, ref, ws } = await open("live-server-restart");
		await ws.writeFile("kept.txt", encode("kept"));
		const events: ExecEvent[] = [];
		const running = (async () => {
			for await (const e of ws.exec(["sh", "-c", "echo before; sleep 25; echo after"], { timeoutMs: 120_000 })) events.push(e);
		})();
		await new Promise((r) => setTimeout(r, 2_000));
		expect(events.map((e) => (e.type === "stdout" ? e.data : e.type))).toEqual(["before\n"]);
		docker("restart", "opensandbox-server");
		await running;
		expect(events.map((e) => (e.type === "stdout" ? e.data : e.type === "exit" ? `exit ${e.code}` : e.type)).join("|")).toBe("before\n|after\n|exit 0");
		expect(sandboxContainers(ref.id)).toHaveLength(1);
		expect(decode(await (await p.get(ref))!.readFile("kept.txt"))).toBe("kept");
		// The restarted server still tracks and lists it, and still deletes it when asked.
		expect((await p.list({ sessionId: "live-server-restart" })).map((w) => w.ref.id)).toEqual([ref.id]);
	});

	it("is removed by the server when its lifetime runs out, which is the bound on a workspace nobody destroyed", async () => {
		const p = provider();
		const ref = await p.create(spec("live-expiry", { limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 1024, wallClockMin: 1 } }));
		made.push({ provider: p, ref });
		expect(sandboxContainers(ref.id)).toHaveLength(1);
		let gone = false;
		for (let i = 0; i < 100 && !gone; i++) {
			await new Promise((r) => setTimeout(r, 1_000));
			gone = sandboxContainers(ref.id).length === 0;
		}
		expect(gone, "the sandbox should be deleted about a minute after it was made").toBe(true);
		expect(await p.get(ref)).toBeNull();
	});
});

describe("nothing is left behind", () => {
	it("leaves no container, volume or network that did not exist before, once every workspace is destroyed", async () => {
		for (let i = 0; i < 3; i++) {
			const { p, ref } = await open(`live-cycle-${i}`);
			await p.destroy(ref);
		}
		for (const { provider: p, ref } of made.splice(0)) await p.destroy(ref).catch(() => {});
		for (let i = 0; i < 20 && sandboxContainers().length > 0; i++) await new Promise((r) => setTimeout(r, 500));
		const now = inventory();
		expect(sandboxContainers()).toEqual([]);
		expect(now.containers).toEqual(baseline.containers);
		expect(now.volumes).toEqual(baseline.volumes);
		expect(now.networks).toEqual(baseline.networks);
	});
});
