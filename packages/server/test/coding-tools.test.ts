import { describe, expect, it } from "vitest";
import { BRANCH_OR_COMMIT, MAX_DIFF_CHARS, MAX_LISTED, MAX_TEST_OUTPUT_CHARS, MAX_TEST_RUNS, brief, diffText, latestTests, listing, threadArg } from "../src/coding-tools.ts";

const thread = { threadId: "t1", ownerId: "ada", harness: "pi", state: "idle", stateReason: null, stateDetail: null, task: "x".repeat(400), repo: "https://github.com/acme/app", branch: "pim/x-t1", placement: { pool: "default" }, workspaceRef: { provider: "compose" }, orb: null, provisioning: { environment: { state: "ready" } }, spentUsd: 1.23456789, budgetUsd: 5, capabilities: { cost: "per-call" } } as never;

describe("what an agent reads of a coding thread", () => {
	it("takes v1's thread_id or the thread it was later given, and says which is missing", () => {
		expect(threadArg({ thread_id: "a" })).toBe("a");
		expect(threadArg({ thread: "b" })).toBe("b");
		expect(() => threadArg({})).toThrow(/thread_id is required/);
	});

	it("refuses both spellings when they name different threads, and accepts them when they agree", () => {
		expect(threadArg({ thread_id: "a", thread: "a" })).toBe("a");
		expect(() => threadArg({ thread_id: "a", thread: "b" })).toThrow(/name different coding threads/);
	});

	it("briefs a thread without what only Forge may hold, and keeps what the agent decides by", () => {
		const b = brief({ ...(thread as object), gatewayNonce: "secret", leaseHolder: "w1" } as never, { link: (id) => `/coding/${id}`, queue: { position: 2 }, checkpoint: { sha: "abc", message: "Checkpoint 1" } });
		expect(JSON.stringify(b)).not.toMatch(/secret|w1|gatewayNonce|leaseHolder/);
		expect(b).toMatchObject({ thread_id: "t1", url: "/coding/t1", status: "idle", position: 2, waiting_for: "slots_full", pool: "default", provider: "compose", turn_under_way: false, spent_usd: 1.2346, budget_usd: 5, checkpoint: { sha: "abc" }, environment: { state: "ready" } });
		expect(b.task.length).toBe(301);
		// A harness that reports no cost is unmetered, not free.
		expect(brief({ ...(thread as object), harness: "codex", capabilities: { cost: "tokens-only" } } as never, { link: String, queue: { position: null }, checkpoint: null }).spent_usd).toBeNull();
	});

	it("says what is left of a subscription and what the last turn used, beside an unmetered spend", () => {
		const b = brief(
			{
				...(thread as object),
				harness: "codex",
				capabilities: { cost: "tokens-only" },
				quota: {
					harness: "codex",
					plan: "plus",
					capturedAt: "2026-12-12T10:00:00.000Z",
					buckets: [
						{ id: "5h", label: "5h", window: "5h", usedPercent: 18, remainingPercent: 82, resetsAt: "2026-12-12T15:00:00.000Z" },
						{ id: "weekly", label: "Weekly", window: "weekly", usedPercent: 55, remainingPercent: 45 },
					],
					resetCredits: [{ title: "Weekly reset", expiresAt: "2026-12-20T00:00:00.000Z" }],
				},
				lastQuotaDelta: { harness: "codex", capturedAt: "2026-12-12T09:58:00.000Z", sharedOverlap: true, buckets: [{ id: "5h", usedPercent: 3 }, { id: "weekly", usedPercent: 1, reset: true }] },
			} as never,
			{ link: String, queue: { position: null }, checkpoint: null },
		);
		expect(b.spent_usd).toBeNull();
		expect(b.quota).toEqual({
			plan: "plus",
			captured_at: "2026-12-12T10:00:00.000Z",
			buckets: [
				{ id: "5h", label: "5h", window: "5h", used_percent: 18, remaining_percent: 82, resets_at: "2026-12-12T15:00:00.000Z" },
				{ id: "weekly", label: "Weekly", window: "weekly", used_percent: 55, remaining_percent: 45 },
			],
			reset_credits: [{ title: "Weekly reset", expires_at: "2026-12-20T00:00:00.000Z" }],
		});
		expect(b.last_turn_quota).toEqual({
			shared_overlap: true,
			buckets: [
				{ id: "5h", used_percent: 3 },
				{ id: "weekly", used_percent: 1, reset: true },
			],
		});
		// Without a reading, neither is said.
		const plain = brief(thread, { link: String, queue: { position: null }, checkpoint: null });
		expect(plain.quota).toBeUndefined();
		expect(plain.last_turn_quota).toBeUndefined();
	});

	it("lists at most twenty threads and says how many more there are", () => {
		const rows = Array.from({ length: MAX_LISTED + 3 }, (_, i) => ({ threadId: `t${i}`, harness: "amp", status: "running", repo: "r", branch: "b", task: "y".repeat(200), orb: { threadId: "T-1", url: "https://ampcode.com/threads/T-1" } }));
		const out = listing(rows);
		expect(out.threads).toHaveLength(MAX_LISTED);
		expect(out.more).toBe(3);
		expect(out.threads[0]).toMatchObject({ orb_url: "https://ampcode.com/threads/T-1", orb_id: "T-1" });
		expect(out.threads[0]!.task.length).toBe(121);
	});

	it("cuts a diff to what a model reads, and says where the rest is", () => {
		const big = "d".repeat(MAX_DIFF_CHARS + 50);
		const text = diffText({ source: "workspace", diff: big, unpushedOrb: false, since: "aaa", head: "bbb", truncated: false }, "b", "/coding/t1");
		expect(text.startsWith("From aaa to bbb:\n")).toBe(true);
		expect(text).toContain("[… 50 more characters: see /coding/t1]");
		expect(diffText({ source: "workspace", diff: "", unpushedOrb: false, since: null, head: null, truncated: false }, "b", "")).toMatch(/Nothing committed yet/);
		expect(diffText({ source: "workspace", diff: "", unpushedOrb: false, since: "a", head: "b", truncated: false }, "b", "")).toBe("No changes.");
		expect(diffText({ source: "orb", diff: "", unpushedOrb: true, since: null, head: null, truncated: false }, "amp/feature", "")).toContain("checked amp/feature");
	});

	it("reads the latest five test runs newest first, with counts and the end of the output", () => {
		const run = (i: number) => ({ command: `run ${i}`, exit_code: i % 2, output: `${"o".repeat(MAX_TEST_OUTPUT_CHARS)}END${i}`, summary: { passed: i, failed: 0, skipped: 1 } });
		const out = latestTests(Array.from({ length: 7 }, (_, i) => run(i))) as { command: string; passed: number; output: string }[];
		expect(out.map((r) => r.command)).toEqual(["run 6", "run 5", "run 4", "run 3", "run 2"]);
		expect(out).toHaveLength(MAX_TEST_RUNS);
		expect(out[0]).toMatchObject({ passed: 6, exit_code: 0 });
		expect(out[0]!.output.startsWith("…")).toBe(true);
		expect(out[0]!.output.endsWith("END6")).toBe(true);
		expect(out[0]!.output.length).toBe(MAX_TEST_OUTPUT_CHARS + 1);
		expect(latestTests([])).toBe("It hasn't run any tests.");
		expect(latestTests([run(1)], 3, { output: false })).toEqual([{ command: "run 1", exit_code: 1, passed: 1, failed: 0, skipped: 1 }]);
	});

	it("names a branch or a commit as git does", () => {
		expect(BRANCH_OR_COMMIT.test("pim/x-1")).toBe(true);
		expect(BRANCH_OR_COMMIT.test("a b")).toBe(false);
	});
});
