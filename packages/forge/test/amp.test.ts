import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { FakeOrbClient } from "@pim/coding/orb/fake";
import { OrbUnreachableError, type OrbClient, type OrbStart } from "@pim/coding/orb/types";
import { LEGACY_AMP_WORKSPACE_MESSAGE } from "../src/harnesses";
import { ada, startReq, stack } from "./stack";

const wakes = async (s: Awaited<ReturnType<typeof stack>>, id: string) => (await s.pool.query("select dedupe_key from pim_forge.forge_outbox where topic = 'wake' and thread_id = $1 order by id", [id])).rows.map((r) => r.dedupe_key);
const messages = async (s: Awaited<ReturnType<typeof stack>>, id: string) => (await s.forge.transcript(ada, id)).events;

describe("Amp: a remote orb Forge adopts and never restarts", () => {
	let s: Awaited<ReturnType<typeof stack>>;
	let n = 0;
	const amp = async (over = {}) => (await s.forge.start(ada, startReq(`amp-${++n}`, { harness: "amp", ...over }))).threadId;
	beforeAll(async () => {
		s = await stack();
		await s.grantAll("ada");
	});
	afterAll(async () => s.close());

	it.each([
		{ profile: { providerId: " openai ", model: " gpt-6.1-sol ", effort: " xhigh " }, saved: { providerId: "openai", model: "gpt-6.1-sol", effort: "xhigh" }, mode: "openai/gpt-6.1-sol", effort: "xhigh" },
		{ profile: { provider: "anthropic", model: "claude-opus-5-5" }, saved: { providerId: "anthropic", model: "claude-opus-5-5" }, mode: "anthropic/claude-opus-5-5", effort: null },
		{ profile: { providerId: "ignored", model: "openai/gpt-6.1-sol", effort: " " }, saved: { providerId: "ignored", model: "openai/gpt-6.1-sol" }, mode: "openai/gpt-6.1-sol", effort: null },
		{ profile: { providerId: " ", provider: "openai", model: "gpt-6.1-sol" }, saved: { providerId: "openai", model: "gpt-6.1-sol" }, mode: "openai/gpt-6.1-sol", effort: null },
	])("forwards the coding profile a start named to the orb: $profile", async ({ profile, saved, mode, effort }) => {
		const orb = new FakeOrbClient();
		const start = vi.spyOn(orb, "start");
		const id = await amp({ profile });
		expect((await s.store.get(id))!.profile).toEqual(saved);
		expect(await s.worker({ orbs: () => orb }).step(id)).toBe("done");
		expect(start).toHaveBeenCalledWith(expect.objectContaining({ mode, effort, idempotencyKey: expect.stringContaining(id) }));
	});

	it.each([
		{ profile: { model: "custom-agent" }, mode: "custom-agent", effort: null },
		{ profile: { providerId: "openai", model: " " }, mode: null, effort: null },
		{ profile: null, mode: null, effort: null },
	])("still starts a thread saved before every start named a model, from the profile it has: $profile", async ({ profile, mode, effort }) => {
		const orb = new FakeOrbClient();
		const start = vi.spyOn(orb, "start");
		const { thread } = await s.store.start({ ownerId: "ada", operationId: `legacy-amp-${++n}`, harness: "amp", task: "Fix the login bug", repo: "https://github.com/acme/app", createdBy: "ada", profile });
		expect(await s.worker({ orbs: () => orb }).step(thread.threadId)).toBe("done");
		expect(start).toHaveBeenCalledWith(expect.objectContaining({ mode, effort }));
	});

	it("refuses a start that names no model, or half of one, and starts nothing", async () => {
		const orb = new FakeOrbClient();
		const start = vi.spyOn(orb, "start");
		for (const profile of [undefined, null, {}, { model: "gpt-6.1-sol" }, { providerId: "openai" }, { providerId: "openai", model: " " }, "openai/gpt-6.1-sol", []]) {
			await expect(s.forge.start(ada, startReq(`amp-bare-${++n}`, { harness: "amp", profile: profile as never })), JSON.stringify(profile)).rejects.toMatchObject({ code: "invalid", status: 400 });
		}
		expect(start).not.toHaveBeenCalled();
	});

	it("records the intent, starts through the idempotency key and persists the handle before anything else", async () => {
		const id = await amp();
		expect(await s.worker().step(id)).toBe("done");
		const t = (await s.store.get(id))!;
		expect(t.orb).toMatchObject({ threadId: s.orb.started.at(-1)!.threadId, url: expect.stringContaining("T-") });
		expect(t).toMatchObject({ state: "running", workspaceRef: null });
		expect(t.provisioning).toMatchObject({ kind: "orb", phase: "ready", key: `forge:${id}:${t.startOperation}` });
		// Never in the workspace queue or a slot.
		expect(await s.scheduler.slots("default")).not.toContain(id);
		// Found by the Amp id and by its page URL.
		expect((await s.forge.status(ada, t.orb!.threadId)).threadId).toBe(id);
		expect((await s.forge.status(ada, `https://ampcode.com/threads/${t.orb!.threadId}`)).threadId).toBe(id);
	});

	it("an ambiguous start (the orb exists, the answer was lost) reconnects to the same orb instead of starting a second", async () => {
		const real = new FakeOrbClient({ id: "amp-http" });
		let dropAnswer = true;
		const lossy: OrbClient = new Proxy(real, {
			get(target, prop, recv) {
				if (prop === "start")
					return async (st: OrbStart) => {
						const out = await target.start(st);
						if (dropAnswer) {
							dropAnswer = false;
							throw new OrbUnreachableError();
						}
						return out;
					};
				const v = Reflect.get(target, prop, recv);
				return typeof v === "function" ? v.bind(target) : v;
			},
		});
		const id = await amp();
		const w = s.worker({ orbs: () => lossy });
		expect(await w.step(id)).toBe("retry");
		expect((await s.store.get(id))!).toMatchObject({ orb: null, state: "provisioning" });
		expect((await s.store.get(id))!.provisioning.phase).toBe("uncertain");
		expect(await w.step(id)).toBe("done");
		expect(real.started).toHaveLength(1);
		expect((await s.store.get(id))!.orb!.threadId).toBe(real.started[0]!.threadId);
	});

	it("an unreachable cloud leaves the thread provisioning with nothing created", async () => {
		const down = new FakeOrbClient();
		down.unreachable("start");
		const id = await amp();
		expect(await s.worker({ orbs: () => down }).step(id)).toBe("retry");
		expect(down.started).toHaveLength(0);
		down.unreachable("start", false);
		expect(await s.worker({ orbs: () => down }).step(id)).toBe("done");
		expect(down.started).toHaveLength(1);
	});

	it("a restarted Forge adopts the live session: no second start, no prompt re-sent, no duplicate messages or wakes", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const w1 = s.worker({ orbs: () => orb });
		await w1.step(id);
		const handle = orb.started[0]!.threadId;
		orb.say(handle, "assistant", "Working on it.\n<suggested-replies>\n- Looks good\n- Run the tests\n</suggested-replies>");
		await w1.step(id);
		// Forge restarts: a new worker with no memory of the first, and the remote keeps running meanwhile.
		orb.say(handle, "assistant", "Done, branch pushed.");
		orb.setState(handle, "idle");
		const w2 = s.worker({ orbs: () => orb });
		for (let i = 0; i < 3; i++) await w2.step(id);
		expect(orb.started).toHaveLength(1);
		const texts = (await messages(s, id)).map((e) => [e.role, e.data.text]);
		expect(texts).toEqual([
			["user", expect.stringContaining("Fix the login bug")],
			["assistant", "Working on it."],
			["assistant", "Done, branch pushed."],
		]);
		expect((await messages(s, id))[1]!.data.suggestedReplies).toEqual(["Looks good", "Run the tests"]);
		const t = (await s.store.get(id))!;
		expect(t.state).toBe("idle");
		expect(await wakes(s, id)).toEqual([`coding:${id}:${t.startOperation}`]);
		const ends = await s.pool.query("select count(*) c from pim_forge.forge_events where thread_id = $1 and kind = 'thread.turn_ended'", [id]);
		expect(Number(ends.rows[0].c)).toBe(1);
	});

	it("syncs a turn someone started in Amp's own UI, and wakes once when it ends", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const w = s.worker({ orbs: () => orb });
		await w.step(id);
		const h = orb.started[0]!.threadId;
		orb.setState(h, "idle");
		await w.step(id);
		orb.say(h, "user", "Hey, also update the docs");
		orb.setState(h, "working");
		await w.step(id);
		const started = await s.pool.query("select data from pim_forge.forge_events where thread_id = $1 and kind = 'thread.turn_started' order by seq", [id]);
		expect(started.rows.map((r) => r.data.external ?? false)).toEqual([false, true]);
		expect((await s.store.get(id))!.state).toBe("running");
		orb.say(h, "assistant", "Docs updated");
		orb.setState(h, "idle");
		await w.step(id);
		await w.step(id);
		const keys = await wakes(s, id);
		expect(keys).toHaveLength(2);
		expect(keys[1]).toMatch(new RegExp(`^coding:${id}:external-m-`));
	});

	it("steers at most once per operation id", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const w = s.worker({ orbs: () => orb });
		await w.step(id);
		const h = orb.started[0]!.threadId;
		expect(await s.forge.steer(ada, id, "use tabs", "st-1")).toMatchObject({ queued: true, delivery: "queued-at-remote" });
		expect(await s.forge.steer(ada, id, "use tabs", "st-1")).toMatchObject({ queued: false, delivery: "queued-at-remote" });
		await w.step(id);
		await w.step(id);
		expect(orb.queued(h)).toEqual(["use tabs"]);
		// Delivered by the agent: it shows up as the user's message and is not mistaken for an external turn.
		orb.deliver(h);
		await w.step(id);
		const external = await s.pool.query("select count(*) c from pim_forge.forge_events where thread_id = $1 and data ->> 'external' = 'true'", [id]);
		expect(Number(external.rows[0].c)).toBe(0);
		// Delivered: the words appear once, as an ordinary user message, no longer queued.
		const delivered = await s.pool.query("select count(*) c from pim_forge.forge_events where thread_id = $1 and kind = 'steer.delivered' and data ->> 'operationId' = 'st-1'", [id]);
		expect(Number(delivered.rows[0].c)).toBe(1);
		const page = await s.forge.transcriptPage(ada, id, { role: "user", limit: 50 });
		const shown = page.messages.filter((m) => m.text === "use tabs");
		expect(shown).toHaveLength(1);
		expect(shown[0]!.queued).toBeUndefined();
	});

	it("mirrors image and video attachments into Objects once", async () => {
		const orb = new FakeOrbClient();
		const fetched: string[] = [];
		const id = await amp();
		const w = s.worker({ orbs: () => orb, attachments: async (url) => (fetched.push(url), { bytes: new Uint8Array([1, 2, 3]), type: url.endsWith(".mp4") ? "video/mp4" : "image/png" }) });
		await w.step(id);
		const h = orb.started[0]!.threadId;
		orb.say(h, "assistant", "Screens: ![shot](https://ampcode.com/user-content/attachments/shot.png) and ![demo](https://ampcode.com/user-content/attachments/demo.mp4)");
		orb.say(h, "assistant", "Again: ![shot](https://ampcode.com/user-content/attachments/shot.png)");
		await w.step(id);
		await w.step(id);
		expect(fetched.sort()).toEqual(["https://ampcode.com/user-content/attachments/demo.mp4", "https://ampcode.com/user-content/attachments/shot.png"]);
		expect([...s.objects.map.values()].map((o) => o.contentType).sort()).toContain("video/mp4");
		const text = (await messages(s, id)).find((e) => e.data.text?.startsWith("Screens"))!.data.text as string;
		expect(text).not.toContain("ampcode.com");
		expect(text).toContain(`/api/coding/${id}/attachments/`);
	});

	it("an orb deleted on Amp's side fails the thread once, with a wake", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const w = s.worker({ orbs: () => orb });
		await w.step(id);
		orb.lose(orb.started[0]!.threadId);
		await w.step(id);
		expect(await s.store.get(id)).toMatchObject({ state: "failed", stateReason: "orb_lost" });
		expect(await wakes(s, id)).toHaveLength(1);
	});

	it("tracks cancellation as requested, cancelled or uncertain, and revokes credentials at once", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const f = s.worker({ orbs: () => orb });
		await f.step(id);
		const before = (await s.store.get(id))!.gatewayNonce;
		// Forge's facade resolves clients through the stack's single orb; point it at this one.
		(s.forge as any).c.orbs = () => orb;
		expect(await s.forge.abort(ada, id)).toEqual({ cancelState: "cancelled" });
		expect(orb.cancelCount(orb.started[0]!.threadId)).toBe(1);
		expect((await s.store.get(id))!.gatewayNonce).not.toBe(before);

		const id2 = await amp();
		await f.step(id2);
		orb.unreachable("cancel");
		expect(await s.forge.abort(ada, id2)).toEqual({ cancelState: "uncertain" });
		expect((await s.store.get(id2))!.cancelState).toBe("uncertain");
	});

	it("keeps a retired workspace-Amp row readable and never steps it", async () => {
		const id = await amp();
		await s.pool.query("update pim_forge.forge_threads set workspace_ref = '{\"id\":\"old\"}' where thread_id = $1", [id]);
		await s.worker().step(id);
		expect(await s.store.get(id)).toMatchObject({ state: "failed", stateDetail: LEGACY_AMP_WORKSPACE_MESSAGE });
		expect((await s.forge.status(ada, id)).stateDetail).toBe(LEGACY_AMP_WORKSPACE_MESSAGE);
	});

	it("finds the branch its agent said it pushed, so its diff, pull request and merge work with nothing recorded by hand", async () => {
		const orb = new FakeOrbClient();
		const id = await amp();
		const w = s.worker({ orbs: () => orb, git: s.git });
		await w.step(id);
		const h = orb.started[0]!.threadId;
		// What the agent says of a branch the host doesn't have, or of the default branch it only looked at, is not its work.
		orb.say(h, "assistant", "I looked at main and thought about feature/ghost, which I did not push.");
		await w.step(id);
		expect((await s.store.get(id))!.orb!.branch).toBeUndefined();
		const clone = await s.sandboxes.create(`amp-found-${n}`);
		await s.sandboxes.exec(clone, ["git", "clone", s.bare, "."]);
		await s.sandboxes.exec(clone, ["sh", "-c", "echo found > found.txt"]);
		await s.sh(clone, "checkout", "-b", `found-${n}`);
		await s.sh(clone, "add", ".");
		await s.sh(clone, "commit", "-m", "found work");
		await s.sh(clone, "push", s.bare, `found-${n}`);
		orb.say(h, "assistant", `All done: I pushed my work to found-${n} for you.`);
		orb.setState(h, "idle");
		await w.step(id);
		expect((await s.store.get(id))!.orb).toMatchObject({ branch: `found-${n}` });
		expect(await s.forge.diff(ada, id)).toMatchObject({ unpushedOrb: false, head: `found-${n}`, diff: expect.stringContaining("+found") });
		expect(await s.forge.openPullRequest(ada, id)).toMatchObject({ status: "done", head: `found-${n}` });
		expect(await s.forge.merge(ada, id)).toMatchObject({ status: "done", outcome: "merged" });
		// A commit it names, which the host has, is followed when no branch is named.
		const byCommit = new FakeOrbClient();
		const id2 = await amp();
		const w2 = s.worker({ orbs: () => byCommit, git: s.git });
		await w2.step(id2);
		await s.sandboxes.exec(clone, ["sh", "-c", "echo again > again.txt"]);
		await s.sh(clone, "checkout", "-b", `elsewhere-${n}`);
		await s.sh(clone, "add", ".");
		await s.sh(clone, "commit", "-m", "work nobody named a branch for");
		await s.sh(clone, "push", s.bare, `elsewhere-${n}`);
		const sha = (await s.sandboxes.exec(clone, ["git", "rev-parse", "HEAD"])).stdout.trim();
		byCommit.say(byCommit.started[0]!.threadId, "assistant", `Committed ${sha.slice(0, 10)} and pushed it to origin.`);
		await w2.step(id2);
		expect((await s.store.get(id2))!.orb!.branch).toBe(sha);
	});

	it("can't be pushed by Forge, and merges only the branch it follows; its diff says honestly when the work isn't on the git host", async () => {
		const id = await amp();
		await s.worker({ git: s.git }).step(id);
		await expect(s.forge.push(ada, id)).rejects.toMatchObject({ code: "unsupported" });
		// Merging is different: Amp's work is on the host, so Forge merges it from there. Not until the branch exists.
		await expect(s.forge.merge(ada, id)).rejects.toMatchObject({ code: "not_pushed" });
		expect(await s.forge.diff(ada, id)).toEqual({ source: "orb", diff: "", unpushedOrb: true, since: null, head: null, truncated: false });
		expect(await s.forge.recordOrbBranch(id, "amp/feature")).toBe(true);
		expect(await s.forge.diff(ada, id)).toMatchObject({ unpushedOrb: true });
		// Once the orb has pushed to the host, the diff is the host's.
		const clone = (await s.sandboxes.create("amp-pusher"));
		await s.sandboxes.exec(clone, ["git", "clone", s.bare, "."]);
		await s.sandboxes.exec(clone, ["sh", "-c", "echo amp > amp.txt"]);
		await s.sh(clone, "checkout", "-b", "amp/feature");
		await s.sh(clone, "add", ".");
		await s.sh(clone, "commit", "-m", "amp work");
		await s.sh(clone, "push", s.bare, "amp/feature");
		const d = await s.forge.diff(ada, id);
		expect(d.unpushedOrb).toBe(false);
		expect(d.diff).toContain("+amp");
		// A PR can be opened for the pushed orb branch.
		expect(await s.forge.openPullRequest(ada, id)).toMatchObject({ status: "done", head: "amp/feature" });
		// The branch it follows is merged, by fast-forward, never forced; no name rule is needed because it is this thread's and nobody else's.
		expect(await s.forge.merge(ada, id)).toMatchObject({ status: "done", outcome: "merged", method: "fast-forward" });
		expect(execFileSync("git", ["--git-dir", s.bare, "show", "main:amp.txt"], { encoding: "utf8" }).trim()).toBe("amp");
		// Revoked: denied at once.
		const grants = await s.pool.query("select grant_id from pim_forge.forge_grants where subject_id = 'ada' and permission = 'coding:merge'");
		await s.authz.revoke(grants.rows[0].grant_id);
		await expect(s.forge.merge(ada, id)).rejects.toMatchObject({ code: "forbidden" });
	});

	it("follows only a branch of its own: not the default branch, not one that was there before it began, not another thread's, and nothing when the host could not be read at the start", async () => {
		const tag = `adv${n}`;
		const clone = await s.sandboxes.create(`amp-adversary-${tag}`);
		await s.sandboxes.exec(clone, ["git", "clone", s.bare, "."]);
		const push = async (branch: string, file: string) => {
			await s.sandboxes.exec(clone, ["git", "checkout", "-q", "-B", branch, "origin/main"]);
			await s.sandboxes.exec(clone, ["sh", "-c", `echo ${branch} > ${file}`]);
			await s.sh(clone, "add", ".");
			await s.sh(clone, "commit", "-m", branch);
			await s.sh(clone, "push", s.bare, `${branch}:refs/heads/${branch}`);
		};
		// Somebody else's branches, there before the thread begins.
		await push(`teammate-work-${tag}`, "t.txt");
		await push(`release-${tag}`, "r.txt");
		const orb = new FakeOrbClient();
		const mine = await amp();
		const w = s.worker({ orbs: () => orb, git: s.git });
		await w.step(mine);
		const h = orb.started[0]!.threadId;
		expect((await s.store.get(mine))!.orb!.baseline).toEqual(expect.arrayContaining([`teammate-work-${tag}`, `release-${tag}`, "main"]));
		// An agent that says it pushed a branch that was there before is not followed, however it is told: its words don't make a branch its own.
		orb.say(h, "assistant", `I pushed my work to teammate-work-${tag} and to release-${tag}.`);
		await w.step(mine);
		expect((await s.store.get(mine))!.orb!.branch).toBeUndefined();
		expect(await s.forge.recordOrbBranch(mine, `teammate-work-${tag}`)).toBe(false);
		// The default branch, however it is named, is never followed.
		expect(await s.forge.recordOrbBranch(mine, "main")).toBe(false);
		expect(await s.forge.recordOrbBranch(mine, "MASTER")).toBe(false);
		expect(await s.forge.recordOrbBranch(mine, "pim-staging/x")).toBe(false);
		expect(await s.forge.recordOrbBranch(mine, "bad..name")).toBe(false);
		// A branch it makes itself is followed; and then no other thread, of this person or another, may follow the same one.
		await push(`mine-${tag}`, "m.txt");
		orb.say(h, "assistant", `Pushed mine-${tag} for you.`);
		await w.step(mine);
		expect((await s.store.get(mine))!.orb).toMatchObject({ branch: `mine-${tag}` });
		const other = await amp();
		await w.step(other);
		expect(await s.forge.recordOrbBranch(other, `mine-${tag}`)).toBe(false);
		const intruder = new FakeOrbClient();
		const wi = s.worker({ orbs: () => intruder, git: s.git });
		const third = await amp();
		await wi.step(third);
		intruder.say(intruder.started[0]!.threadId, "assistant", `I pushed my work to mine-${tag}.`);
		await wi.step(third);
		expect((await s.store.get(third))!.orb!.branch).toBeUndefined();
		// A thread whose host could not be read when it began has no baseline, and so follows nothing it is told of.
		const blind = await amp();
		const blindOrb = new FakeOrbClient();
		await s.worker({ orbs: () => blindOrb, git: { ...s.git, branches: async () => { throw new Error("host down"); } } as never }).step(blind);
		expect((await s.store.get(blind))!.orb!.baseline).toBeUndefined();
		await push(`late-${tag}`, "l.txt");
		blindOrb.say(blindOrb.started[0]!.threadId, "assistant", `Pushed late-${tag}.`);
		await w.step(blind);
		expect((await s.store.get(blind))!.orb!.branch).toBeUndefined();
		expect(await s.forge.recordOrbBranch(blind, `late-${tag}`)).toBe(false);
		// A branch that was already recorded is not trusted for that: the merge and the pull request ask the same questions again. A row that names the default branch, a protected name, Pim's staging
		// namespace or another thread's branch is refused, whatever it holds as a baseline.
		await s.grantAll("ada");
		for (const [name, why] of [["main", "default"], ["master", "protected"], [`mine-${tag}`, "another thread's"], ["pim-staging/x", "staging"]] as const) {
			await s.pool.query("update pim_forge.forge_threads set orb = jsonb_set(orb - 'baseline', '{branch}', to_jsonb($2::text)) where thread_id = $1", [other, name]);
			await expect(s.forge.merge(ada, other), `merge: ${why}`).rejects.toMatchObject({ code: expect.stringMatching(/push_refused|not_pushed/) });
			await expect(s.forge.openPullRequest(ada, other), `pull request: ${why}`).rejects.toMatchObject({ code: expect.stringMatching(/push_refused|not_pushed/) });
		}
		// A recorded branch of its own, with no baseline (a thread from before baselines), still merges: it is held to the guards above, not to the baseline.
		await push(`legacy-own-${tag}`, "o.txt");
		await s.pool.query("update pim_forge.forge_threads set orb = jsonb_set(orb - 'baseline', '{branch}', to_jsonb($2::text)) where thread_id = $1", [other, `legacy-own-${tag}`]);
		await expect(s.forge.merge(ada, other)).resolves.toMatchObject({ outcome: "merged" });
	});

	it("takes no slot and consumes no sandbox quota, even at a concurrency quota of zero", async () => {
		await s.pool.query("insert into pim_forge.forge_quotas values ('user', 'ada', 0, null, null) on conflict do nothing");
		const id = await amp();
		expect(await s.worker().step(id)).toBe("done");
		expect((await s.store.get(id))!.state).toBe("running");
		await s.pool.query("delete from pim_forge.forge_quotas where subject_id = 'ada'");
	});
});
