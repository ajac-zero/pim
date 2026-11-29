/**
 * pim-deploy: publishes the app in a directory (a Worker with a wrangler.jsonc at its root) from a machine paired with a space, to the address this Pim serves its deployed app on.
 *
 *   node pim-deploy.ts deploy [dir]   package the directory, send it, and print the address and the deploy id
 *   node pim-deploy.ts rollback       go back to the deploy before the current one
 *   node pim-deploy.ts list           what is deployed, newest first
 *
 * It holds nothing of the deploy runtime: it sends the files to the Pim's deploy broker (`/api/deploy/`), signed in as this machine, with the token `pim-computer` was paired with
 * (`PIM_URL` and `PIM_COMPUTER_TOKEN`, or `PIM_COMPUTER_TOKEN_FILE`, which a command run by the space's agents has; else the files `pim-computer install` keeps in ~/.pim-computer). What is
 * checked, built and published is the broker's work. The Pim serves this file at `/api/deploy/pim-deploy.ts`.
 *
 * Runs on Node.js 22.18 or later.
 */
import { Buffer } from "node:buffer";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import * as fs from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

/** What is left out of a bundle: a repository, installed packages (the deploy builds from source), a wrangler cache, and files that hold secrets. */
const LEFT_OUT = /^(\.git|node_modules|\.wrangler|\.DS_Store|\.dev\.vars.*|\.env(\..*)?)$/;
const MAX_FILES = 20_000;

type Machine = { url: string; token: string };

/** The Pim's address and this machine's token: from the environment, else from where `pim-computer install` keeps them. */
export async function machine(env: Record<string, string | undefined>, home = homedir()): Promise<Machine> {
	const kept = join(home, ".pim-computer");
	let url = env.PIM_URL;
	if (!url) url = /^PIM_URL='?([^'\n]*)'?$/m.exec(await fs.readFile(join(kept, "env"), "utf8").catch(() => ""))?.[1];
	let token = env.PIM_COMPUTER_TOKEN;
	if (!token) token = (await fs.readFile(env.PIM_COMPUTER_TOKEN_FILE ?? join(kept, "token"), "utf8").catch(() => "")).trim();
	if (!url || !token) throw new Error("This machine is not paired with a Pim: PIM_URL and PIM_COMPUTER_TOKEN (or PIM_COMPUTER_TOKEN_FILE) are not set, and ~/.pim-computer has no copy.");
	return { url: url.replace(/\/+$/, ""), token };
}

/** The files of `dir`, as the bundle the broker takes: gzip of `{ files: [{ path, data }] }`. Symbolic links are left out, with a note. */
export async function pack(dir: string, note: (line: string) => void = () => {}): Promise<{ body: Buffer; files: number; bytes: number }> {
	const files: { path: string; data: string }[] = [];
	let bytes = 0;
	const walk = async (folder: string): Promise<void> => {
		for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
			if (LEFT_OUT.test(entry.name)) continue;
			const full = join(folder, entry.name);
			if (entry.isSymbolicLink()) {
				note(`left out the link ${relative(dir, full)}`);
			} else if (entry.isDirectory()) {
				await walk(full);
			} else if (entry.isFile()) {
				if (files.length >= MAX_FILES) throw new Error(`${dir} has more than ${MAX_FILES} files. Deploy a directory with the Worker's source only.`);
				const content = await fs.readFile(full);
				bytes += content.length;
				files.push({ path: relative(dir, full).split(sep).join("/"), data: content.toString("base64") });
			}
		}
	};
	await walk(dir);
	if (!files.some((f) => f.path === "wrangler.jsonc" || f.path === "wrangler.json")) throw new Error(`${dir} has no wrangler.jsonc or wrangler.json at its root.`);
	return { body: gzipSync(Buffer.from(JSON.stringify({ files }))), files: files.length, bytes };
}

type Deploy = { id: string; version: string; worker: string; at: string; files: number; bytes: number };

async function call(who: Machine, method: "GET" | "POST", path: string, body?: Buffer): Promise<any> {
	let res: Response;
	try {
		res = await fetch(`${who.url}/api/deploy/${path}`, { method, headers: { authorization: `Bearer ${who.token}`, ...(body ? { "content-type": "application/gzip" } : {}) }, ...(body ? { body: new Uint8Array(body) } : {}), signal: AbortSignal.timeout(300_000) });
	} catch (error) {
		throw new Error(`Could not reach ${who.url}: ${(error as Error).message}`);
	}
	const answer = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
	if (!res.ok) throw new Error(`${answer.error ?? `The deploy broker answered ${res.status}`}${answer.code ? ` (${answer.code})` : ""}`);
	return answer;
}

const show = (d: Deploy) => `${d.id}  ${d.worker}  version ${d.version}  ${d.at}  ${d.files} files, ${d.bytes} bytes`;

export async function main(argv: string[], env: Record<string, string | undefined>, out: (line: string) => void = console.log): Promise<number> {
	const [command, ...rest] = argv;
	const args = rest.filter((a) => !a.startsWith("--"));
	try {
		if (command === "deploy") {
			const who = await machine(env);
			const dir = args[0] ?? ".";
			const packed = await pack(dir, (line) => out(line));
			out(`Sending ${packed.files} files (${packed.bytes} bytes) to ${who.url} …`);
			const done = await call(who, "POST", "deploys", packed.body);
			out(`Deployed ${done.worker}: deploy ${done.id}, version ${done.version}`);
			out(`URL: ${done.url}`);
			out("celld adopts a new deploy within a few seconds; the address serves the earlier one until then.");
			return 0;
		}
		if (command === "rollback") {
			const done = await call(await machine(env), "POST", "rollback");
			out(`Rolled back to deploy ${done.id}, version ${done.version} (was ${done.rolledBackFrom})`);
			out(`URL: ${done.url}`);
			return 0;
		}
		if (command === "list") {
			const state = await call(await machine(env), "GET", "deploys");
			if (state.holder === "another space") out("The deploy slot is held by another space.");
			else if (!state.current) out("Nothing is deployed.");
			else {
				out(`URL: ${state.url}`);
				for (const [i, d] of (state.deploys as Deploy[]).entries()) out(`${i === 0 ? "current" : "earlier"}  ${show(d)}`);
			}
			return 0;
		}
		out("Usage: pim-deploy deploy [dir] | rollback | list");
		return command === undefined || command === "--help" || command === "-h" ? 0 : 1;
	} catch (error) {
		out(`pim-deploy: ${(error as Error).message}`);
		return 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
