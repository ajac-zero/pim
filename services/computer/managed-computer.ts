import { GuestTerminals } from "./guest-terminal.ts";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { startEgressProxy } from "./egress-proxy.ts";
import { PimOsRuntime } from "./pimos-runtime.ts";
import { acquireGuestLock, DEFAULT_IDLE_MS, positiveSetting, UnkernelRuntime } from "./unkernel-runtime.ts";

type Proxy = Awaited<ReturnType<typeof startEgressProxy>>;

/** Managed mode owns its browser storage and forces both native browsers through the local public-only proxy. `build` makes the backend's runtime and terminals. */
async function ownedComputer<Runtime extends { close(): Promise<void> }>(env: NodeJS.ProcessEnv, build: (proxy: Proxy) => Promise<{ runtime: Runtime; terminals: GuestTerminals }>) {
	const browserRoot = env.PIM_BROWSER_DATA_DIR ?? path.join(os.homedir(), ".pim-computer");
	await fs.mkdir(browserRoot, { recursive: true, mode: 0o700 });
	const owner = await acquireGuestLock(path.join(browserRoot, "managed-owner.lock"));
	if (!owner) throw new Error("Managed browser storage is owned by another computer process");
	let proxy: Proxy | undefined;
	try {
		// Host commands reach the network through it too, so it exists before the guest does.
		proxy = await startEgressProxy();
		const { runtime, terminals } = await build(proxy);
		process.env.PIM_BROWSER_PROXY_SERVER = proxy.url;
		return { runtime, terminals, proxy, async close() { try { try { await terminals.closeAll(); } finally { await runtime.close(); } } finally { await proxy!.close(); await owner.close(); } } };
	} catch (error) { await proxy?.close(); await owner.close(); throw error; }
}

export function managedComputer(root: string, env: NodeJS.ProcessEnv, log: (message: string) => void) {
	return ownedComputer(env, async (proxy) => {
		const runtime = new UnkernelRuntime({
			root,
			image: env.PIM_UNKERNEL_IMAGE,
			snapshots: env.PIM_UNKERNEL_SNAPSHOTS ?? path.join(os.homedir(), ".pim-computer", "snapshots"),
			guard: env.PIM_UNKERNEL_GUARD_DIR ?? "/tmp/pim-unkernel-guests",
			memoryMiB: positiveSetting(env.PIM_UNKERNEL_MEMORY_MIB, 512),
			activeGuests: positiveSetting(env.PIM_UNKERNEL_ACTIVE_GUESTS, 1),
			idleMs: positiveSetting(env.PIM_UNKERNEL_IDLE_MS, DEFAULT_IDLE_MS),
			connections: positiveSetting(env.PIM_UNKERNEL_CONNECTIONS, 32),
			bytesPerSecond: positiveSetting(env.PIM_UNKERNEL_BYTES_PER_SECOND, 4 * 1024 * 1024),
			toolsDir: env.PIM_UNKERNEL_TOOLS_DIR ?? "/var/lib/pim-tools",
			proxyUrl: proxy.url,
			log,
		});
		return { runtime, terminals: new GuestTerminals((cols, rows) => runtime.openTerminal(cols, rows)) };
	});
}

/** A PimOS computer (`PIM_COMPUTER_BACKEND=pimos`): the container itself, with tmux keeping the Web Terminal's sessions. */
export function pimosComputer(root: string, env: NodeJS.ProcessEnv, log: (message: string) => void) {
	return ownedComputer(env, async (proxy) => {
		const runtime = new PimOsRuntime({ root, proxyUrl: proxy.url, log });
		await runtime.start();
		// Agents run their apps here, so the browser reaches 127.0.0.1 directly; the proxy would refuse it as a private address.
		process.env.PIM_BROWSER_LOOPBACK = "direct";
		const terminals = new GuestTerminals((cols, rows, session) => runtime.openTerminal(cols, rows, session), { list: () => runtime.listSessions(), kill: (session) => runtime.killSession(session) });
		return { runtime, terminals };
	});
}
