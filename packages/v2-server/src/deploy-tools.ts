/**
 * Publishing a Worker at this Pim's deploy address, as the agent's tools. They are the agent's way into the one deploy path: a command run on the person's computer, `pim-deploy`
 * (`computer/pim-deploy.ts`), which sends the app's directory to the deploy broker as that computer. Pim holds no deploy credential here; the computer's own token is what the broker
 * is asked about, so the tools reach only the space they run for. `worker_deploy` and `worker_rollback` change what anyone with the address can open, so a person approves each;
 * `worker_deploys` only looks. The tools are made inside `computerTools`, which gives them its approval and once-only-effect machinery and its way to the computer.
 */
import { Type } from "typebox";
import type { HostedKit } from "./hosted-tools.ts";

type Result = { output: { type: string; [key: string]: unknown }[]; isError?: boolean };

/** What the computer runs: the Pim's newest `pim-deploy` (the broker serves it), then the command. The copy is kept for the next time the Pim can't be reached. */
const pimDeploy = (args: string) => `d="\${XDG_CACHE_HOME:-$HOME/.cache}/pim" && mkdir -p "$d" && { curl -fsSL --max-time 30 "$PIM_URL/api/deploy/pim-deploy.ts" -o "$d/new.ts" && mv "$d/new.ts" "$d/pim-deploy.ts"; }; node "$d/pim-deploy.ts" ${args}`;

const ABOUT =
	"The app is a Worker: a folder with a wrangler.jsonc whose \"main\" is its entry file. Workers, Durable Objects, KV, D1, R2, Queues, static assets and cron triggers work; nothing that needs a GPU or heavy compute does. Dependencies are not installed on deploy: bundle them into the main file first (for example with esbuild --bundle --format=esm), and leave node_modules, .git and .env files out (pim-deploy skips them). This Pim has one deploy address and one deployed app on it: a deploy replaces what is there, and only the space that deployed first may change it.";

export function deployTools(kit: HostedKit): unknown[] {
	const { root, tool, use, gated, caller, confined } = kit;
	const text = (s: string, isError = false): Result => ({ output: [{ type: "text", text: s }], ...(isError ? { isError } : {}) });
	const run = async (computer: Awaited<ReturnType<HostedKit["use"]>>["computer"], thread: string, args: string, cwd?: string) => {
		const r = await computer.call<{ exitCode: number | null; stdout: string; stderr: string; timedOut?: boolean }>("exec", { command: pimDeploy(args), timeoutMs: 240_000, maxBytes: 16_000, thread, ...(cwd ? { cwd } : {}) }, 255_000);
		const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
		if (r.timedOut) return { text: `The deploy did not finish in four minutes.\n${out}`, isError: true };
		return { text: out || "(no output)", isError: r.exitCode !== 0 };
	};

	const deploy = tool(
		"worker_deploy",
		`Publish a Worker from a folder of the person's files at this Pim's deploy address, and return the address and the deploy id. ${ABOUT} A person approves each deploy, because anyone with the address can open the app. If it fails, the earlier deploy keeps serving and the error says why.`,
		Type.Object({ path: Type.String({ minLength: 1, description: `The app's folder, under ${root}, with its wrangler.jsonc at the top.` }) }),
		async ({ path }, api) => {
			const bad = confined(path);
			if (bad) return bad;
			const folder = String(path).replace(/\/+$/, "") || root;
			const { thread } = await caller(api);
			return gated(api, {
				action: "app:publish",
				tool: "worker_deploy",
				resource: { path: folder },
				args: { path: folder, summary: `Publish ${folder} as the Worker at this Pim's deploy address, replacing what is there. Anyone with the address can open it` },
				run: (computer) => run(computer, thread, "deploy .", folder),
			});
		},
	);
	const rollback = tool(
		"worker_rollback",
		"Put this Pim's deploy address back to the deploy before the current one: the earlier files are published again. A person approves it. It fails, and changes nothing, when there is no earlier deploy.",
		Type.Object({}),
		async (_args, api) => {
			const { thread } = await caller(api);
			return gated(api, {
				action: "app:publish",
				tool: "worker_rollback",
				args: { summary: "Put this Pim's deploy address back to the deploy before the current one" },
				run: (computer) => run(computer, thread, "rollback"),
			});
		},
	);
	const list = tool(
		"worker_deploys",
		"What is deployed at this Pim's deploy address now: its address and the earlier deploys a rollback can return to, newest first, each with its id.",
		Type.Object({}),
		async (_args, api) => {
			const { computer, thread } = await use(api, "worker_deploys");
			const done = await run(computer, thread, "list");
			return text(done.text, done.isError);
		},
	);
	return [deploy, rollback, list];
}
