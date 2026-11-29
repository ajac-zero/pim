// pim-deploy against the real broker's own bundle checks: what the command packs is what the broker unpacks, and what the broker refuses the command says.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error the broker is plain JavaScript
import { checkConfig, unpack } from "../../deploy-broker/src/bundle.js";
import { machine, main, pack } from "../pim-deploy";

const LIMITS = { maxBundleBytes: 1 << 20, maxUnpackedBytes: 1 << 20, maxFiles: 100 };
const app = () => {
	const dir = mkdtempSync(join(tmpdir(), "pim-deploy-"));
	writeFileSync(join(dir, "wrangler.jsonc"), '{ "name": "hello", "main": "src/index.js" }');
	mkdirSync(join(dir, "src"));
	writeFileSync(join(dir, "src/index.js"), "export default {}");
	return dir;
};

describe("packing a directory", () => {
	it("sends the files the broker accepts, and leaves out what must not be deployed", async () => {
		const dir = app();
		for (const hidden of ["node_modules/x", ".git", ".wrangler/tmp"]) mkdirSync(join(dir, hidden), { recursive: true });
		writeFileSync(join(dir, "node_modules/x/index.js"), "x");
		writeFileSync(join(dir, ".git/config"), "x");
		writeFileSync(join(dir, ".env"), "SECRET=1");
		writeFileSync(join(dir, ".dev.vars"), "SECRET=1");
		symlinkSync("/etc/passwd", join(dir, "link"));
		const notes: string[] = [];
		const { body, files } = await pack(dir, (n) => notes.push(n));
		expect(files).toBe(2);
		const unpacked = unpack(body, LIMITS) as { path: string }[];
		expect(unpacked.map((f) => f.path).sort()).toEqual(["src/index.js", "wrangler.jsonc"]);
		expect(checkConfig(unpacked)).toBe("hello");
		expect(notes).toEqual(["left out the link link"]);
	});

	it("says what is missing before sending anything", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pim-deploy-"));
		writeFileSync(join(dir, "index.js"), "x");
		await expect(pack(dir)).rejects.toThrow(/no wrangler\.jsonc/);
	});
});

describe("which machine this is", () => {
	it("reads the environment, then the files pim-computer install keeps, and refuses a machine that is not paired", async () => {
		expect(await machine({ PIM_URL: "https://pim.example.test/", PIM_COMPUTER_TOKEN: "pimc_a" }, "/nowhere")).toEqual({ url: "https://pim.example.test", token: "pimc_a" });
		const home = mkdtempSync(join(tmpdir(), "pim-home-"));
		mkdirSync(join(home, ".pim-computer"));
		writeFileSync(join(home, ".pim-computer/env"), "PIM_URL='https://kept.example.test'\nPATH='/bin'\n");
		writeFileSync(join(home, ".pim-computer/token"), "pimc_kept\n");
		expect(await machine({}, home)).toEqual({ url: "https://kept.example.test", token: "pimc_kept" });
		await expect(machine({}, "/nowhere")).rejects.toThrow(/not paired/);
	});
});

describe("talking to the broker", () => {
	let server: Server | undefined;
	afterEach(() => void server?.close());
	/** A broker that answers as told and remembers what it was sent. */
	const broker = async (answer: (req: { method: string; url: string; auth: string; body: Buffer }) => [number, unknown]) => {
		const seen: { method: string; url: string; auth: string; body: Buffer }[] = [];
		server = createServer((req, res) => {
			const chunks: Buffer[] = [];
			req.on("data", (c) => chunks.push(c));
			req.on("end", () => {
				const call = { method: req.method!, url: req.url!, auth: req.headers.authorization ?? "", body: Buffer.concat(chunks) };
				seen.push(call);
				const [status, body] = answer(call);
				res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
			});
		});
		await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
		const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
		return { seen, env: { PIM_URL: url, PIM_COMPUTER_TOKEN: "pimc_me" } };
	};

	it("deploys: signed in as the machine, it sends the files and prints the address and id", async () => {
		const { seen, env } = await broker(() => [201, { id: "d_1", version: "abc", worker: "hello", url: "http://127.0.0.1:1/" }]);
		const out: string[] = [];
		expect(await main(["deploy", app()], env, (l) => out.push(l))).toBe(0);
		expect(seen).toHaveLength(1);
		expect([seen[0]!.method, seen[0]!.url, seen[0]!.auth]).toEqual(["POST", "/api/deploy/deploys", "Bearer pimc_me"]);
		expect((unpack(seen[0]!.body, LIMITS) as { path: string }[]).length).toBe(2);
		expect(out.join("\n")).toMatch(/Deployed hello: deploy d_1, version abc\nURL: http:\/\/127\.0\.0\.1:1\/\ncelld adopts a new deploy within a few seconds/);
	});

	it("shows the broker's refusal as it is, and fails", async () => {
		const { env } = await broker(() => [429, { error: "Deploying again so soon is not allowed; try again in 12 seconds", code: "too_fast" }]);
		const out: string[] = [];
		expect(await main(["deploy", app()], env, (l) => out.push(l))).toBe(1);
		expect(out.at(-1)).toBe("pim-deploy: Deploying again so soon is not allowed; try again in 12 seconds (too_fast)");
	});

	it("rolls back and lists", async () => {
		const { seen, env } = await broker((c) =>
			c.method === "POST"
				? [200, { id: "d_1", version: "v1", worker: "hello", url: "https://x/", rolledBackFrom: "d_2" }]
				: [200, { url: "https://x/", holder: "you", current: {}, deploys: [{ id: "d_2", worker: "hello", version: "v2", at: "t2", files: 2, bytes: 9 }, { id: "d_1", worker: "hello", version: "v1", at: "t1", files: 2, bytes: 9 }] }],
		);
		const out: string[] = [];
		expect(await main(["rollback"], env, (l) => out.push(l))).toBe(0);
		expect(out[0]).toBe("Rolled back to deploy d_1, version v1 (was d_2)");
		out.length = 0;
		expect(await main(["list"], env, (l) => out.push(l))).toBe(0);
		expect(out).toEqual(["URL: https://x/", "current  d_2  hello  version v2  t2  2 files, 9 bytes", "earlier  d_1  hello  version v1  t1  2 files, 9 bytes"]);
		expect(seen.map((c) => `${c.method} ${c.url}`)).toEqual(["POST /api/deploy/rollback", "GET /api/deploy/deploys"]);
	});

	it("says so when the broker cannot be reached", async () => {
		const out: string[] = [];
		expect(await main(["list"], { PIM_URL: "http://127.0.0.1:1", PIM_COMPUTER_TOKEN: "pimc_me" }, (l) => out.push(l))).toBe(1);
		expect(out[0]).toMatch(/^pim-deploy: Could not reach http:\/\/127\.0\.0\.1:1/);
	});
});
