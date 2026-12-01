import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createKernel, decodeSnapshot, encodeSnapshot, nodeFs } from "/opt/unkernel/js/node.ts";

// The release image has apt and curl. Install the agent's other basic tools at
// image build time, then export the root without its virtual or host mounts.
const output = await mkdtemp(path.join(tmpdir(), "pim-distro-"));
const vm = await createKernel({
	worker: true,
	memoryMiB: 1024,
	distro: "/opt/unkernel/debian.erofs",
	mounts: { "/workspace": nodeFs(output) },
	net: { kind: "net", backend: { kind: "direct", egress: "public" } },
});
let check;
try {
	const result = await vm.exec("/bin/sh", ["-lc", `
set -eu
apt-get update -o APT::Update::Error-Mode=any
apt-get install -y --no-install-recommends git python3
git --version
python3 --version
apt-get clean
rm -f /etc/machine-id /var/lib/dbus/machine-id
sed -i 's/$/-pim-managed-git-python3/' /usr/lib/kw-image
tar --one-file-system --numeric-owner -cf /workspace/rootfs.tar -C / .
`], { user: "root", timeout: 900_000, maxBuffer: 1024 * 1024 });
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	if (result.exitCode !== 0) throw new Error(`Distro preparation exited ${result.exitCode}`);
	await vm.stop();
	await mkdir(path.join(output, "root"));
	execFileSync("tar", ["-xpf", path.join(output, "rootfs.tar"), "-C", path.join(output, "root")]);
	// Uncompressed erofs works with bookworm's tools and avoids this kernel's
	// lz4 decompressor allocation failures. Container layers compress it in transit.
	execFileSync("mkfs.erofs", ["-L", "kwroot", "/opt/unkernel/managed-debian.erofs", path.join(output, "root")], { stdio: "inherit" });
	const options = { worker: true, memoryMiB: 512, distro: "/opt/unkernel/managed-debian.erofs", mounts: { "/workspace": nodeFs(output) } };
	check = await createKernel(options);
	const tools = async () => {
		const result = await check.exec("/bin/sh", ["-lc", "git --version && python3 --version && curl --version && apt-get --version && sudo -n true && touch /workspace/build-proof"], { timeout: 120_000 });
		if (result.exitCode !== 0) throw new Error(`Prepared distro check failed: ${result.stderr}`);
	};
	await tools();
	let saved;
	await check.snapshot({ commit: async (snapshot) => { saved = encodeSnapshot(snapshot); } });
	check = await createKernel({ ...options, restore: decodeSnapshot(saved), transferRestore: true });
	await tools();
} finally {
	await check?.stop();
	await vm.stop();
	await rm(output, { recursive: true, force: true });
}
