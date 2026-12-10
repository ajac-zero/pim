// What `agy` prints, for the Antigravity harness (packages/coding/src/harness/antigravity.ts). `login` and `unauth` are real: what
// agy 1.5.26 printed for `agy acp --login --disable-telemetry` (given a code it refused) and for `agy -p --output-format stream-json`
// with no login. `turn` and `failed` are written from its documented schema (https://antigravity.google/docs/cli/headless): `turn` is
// a whole turn with streamed text, a step that only reasoned, a failing and a passing test run, a file write, a tool that failed and
// its answer, with a result whose usage is the sum of its steps'; `failed` ends in an error that isn't the login's.

// Vite reads the fixtures as text when it builds the test.
declare global {
	interface ImportMeta {
		glob(patterns: string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
	}
}

const files = import.meta.glob(["./antigravity/*.jsonl", "./antigravity/*.txt"], { query: "?raw", import: "default", eager: true });

type Name = "turn" | "failed" | "unauth" | "login";

/** A fixture's text. */
export const antigravityFixture = (name: Name) => files[`./antigravity/${name}.${name === "login" ? "txt" : "jsonl"}`]!;

/** A fixture's lines. */
export const antigravityLines = (name: Name) => antigravityFixture(name).trimEnd().split("\n");

/** The conversation `turn` and `failed` are of. */
export const ANTIGRAVITY_SESSION = "c3b66b04-872b-4fbe-a3a4-058a026ef20a";

/**
 * `antigravity-cli/antigravity-oauth-token` as `agy acp --login` leaves it: the fields are the real binary's (1.5.26, run against a stand-in for Google's token endpoint, with no Google credential),
 * the values are made up. `expiry` is when the access token ends, an hour after the refresh that issued it. `agy` writes the file in place.
 */
export const antigravityToken = (o: { access?: string; refresh?: string; expiry?: string } = {}) =>
	JSON.stringify({ token: { access_token: o.access ?? "ga-1", token_type: "Bearer", refresh_token: o.refresh ?? "gr-1", expiry: o.expiry ?? "2026-12-10T22:00:00.000000000Z", expires_in: 3600 }, auth_method: "consumer" });
