// What `muse` prints, for the Muse Code harness (packages/coding/src/harness/muse.ts). All of it is real: what Muse Code 1.4.28 (1.4.28-R10562.1) printed for
// `muse exec --json`, `muse login` and a run with no login, in the Pim workspace's shape. The runs were of the real binary against a scripted stand-in for the Model API
// (its `--base-url`), since there was no Meta credential to run against, so the model's words are the stand-in's and every other line is Muse Code's own:
//   `text`: a reply in two pieces; `turn`: a reply that narrates, runs a passing and a failing shell command (`pnpm test`, in a directory with no package.json) and answers;
//   `files`: write, edit, read and search tools and a failed edit (only the lines the parser reads: the model's calls, text, tool results, usage and the end);
//   `unauth`: the Model API refusing the key (401); `limit`: a 429 that says the usage limit is reached, retried once; `model`: a 404 for the model;
//   `cancelled`: a run that was sent SIGINT while its shell command ran (no terminal event; exit 130); `login`, `nocreds` and `expired`: what `muse login` prints, and
//   what a run with no login and a login that was refused print on the error output.

// Vite reads the fixtures as text when it builds the test.
declare global {
	interface ImportMeta {
		glob(patterns: string[], options: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
	}
}

const files = import.meta.glob(["./muse/*.jsonl", "./muse/*.txt"], { query: "?raw", import: "default", eager: true });

type Name = "text" | "turn" | "files" | "unauth" | "limit" | "model" | "cancelled" | "login" | "nocreds" | "expired";

const TEXT: readonly Name[] = ["login", "nocreds", "expired"];

/** A fixture's text. */
export const museFixture = (name: Name) => files[`./muse/${name}.${TEXT.includes(name) ? "txt" : "jsonl"}`]!;

/** A fixture's lines. */
export const museLines = (name: Name) => museFixture(name).trimEnd().split("\n");

/** The session the thread named on the command line: the fixtures' own ids are the ones their runs made up, which the parser doesn't use. */
export const MUSE_SESSION = "7c1f0e52-3b8a-4d6e-9a40-5e2d81c7b3f9";

/**
 * `muse/auth.json` as `muse login` leaves it: the fields are the real binary's (1.4.28, run against a stand-in for Meta's sign-in and Model API servers, with no Meta credential), the values are made up.
 * `muse` uses `api_key` until the Model API refuses it, then mints another from `access_token` and writes the file again; it never uses `refresh_token`.
 */
export const museAuth = (o: { access?: string; refresh?: string; key?: string; expiresAt?: number } = {}) =>
	JSON.stringify(
		{
			schema_version: 1,
			providers: { meta: { access_token: o.access ?? "A1", api_base_url: "https://api.meta.ai/v1", api_key: o.key ?? "LLM_1_key1", expires_at: o.expiresAt ?? 1796941992, mechanism: "oauth", obtained_via: "device_code", refresh_token: o.refresh ?? "R1", subs_active: false } },
		},
		null,
		2,
	);
