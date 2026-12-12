/**
 * The coding harnesses whose sign-ins the vault keeps (./vault.ts): the
 * unmodified vendor CLIs that run inside a person's own workspace, signed
 * in as that person in one of two ways.
 *
 * - With a subscription, through the CLI's own login flow (Claude Code,
 *   Codex, Antigravity, Muse Code, Mistral Vibe). Pim never reads what the CLI writes; it keeps the files below
 *   as one encrypted, opaque archive per person and harness, and puts them
 *   back only in that person's later workspaces.
 * - With an API key the person gives Pim (Mistral Vibe, Amp, and Muse Code, which
 *   take either way, the first two besides their login). The vault
 *   keeps the key, encrypted the same way, and a run hands it to the CLI in
 *   its environment, only in that person's own workspaces. No route ever
 *   returns it.
 *
 * This file has no imports, so the web app can show the same disclosures.
 */

/** The harnesses, by the id the vault and its API use. */
export const HARNESSES = ["claude-code", "codex", "antigravity", "muse", "mistral-vibe", "amp"] as const;

export type Harness = (typeof HARNESSES)[number];

/** Every entry the vault keeps: a harness's own, Amp's optional HTTP usage credential (not a Connect field), Muse Code's API key, which sits beside its login, and Mistral Vibe's login, which sits beside the API key that was its only entry before. */
export type CodingVaultKey = Harness | "amp-http-m2m" | "muse-api-key" | "mistral-vibe-login";

export function isHarness(value: unknown): value is Harness {
	return typeof value === "string" && (HARNESSES as readonly string[]).includes(value);
}

/** The harnesses that take an API key the person gives Pim. Muse Code and Mistral Vibe take one as well as their own login. */
export const API_KEY_HARNESSES = ["mistral-vibe", "amp", "muse"] as const;

export type ApiKeyHarness = (typeof API_KEY_HARNESSES)[number];

/** The harnesses that sign in through the CLI's own login, whose files the vault keeps. */
export const LOGIN_HARNESSES = ["claude-code", "codex", "antigravity", "muse", "mistral-vibe"] as const;

export type LoginHarness = (typeof LOGIN_HARNESSES)[number];

/** The vault entry that keeps a harness's API key: its own, except Muse Code's, whose own entry keeps its login. Mistral Vibe's key stays where it always was, and its login is the new entry (`loginEntry`). */
export const apiKeyEntry = (harness: ApiKeyHarness): CodingVaultKey => (harness === "muse" ? "muse-api-key" : harness);

/** The vault entry that keeps a harness's login files: its own, except Mistral Vibe's, whose own entry keeps the API key it had before it had a login. */
export const loginEntry = (harness: LoginHarness): CodingVaultKey => (harness === "mistral-vibe" ? "mistral-vibe-login" : harness);

export function isApiKeyHarness(value: unknown): value is ApiKeyHarness {
	return typeof value === "string" && (API_KEY_HARNESSES as readonly string[]).includes(value);
}

export function isLoginHarness(value: unknown): value is LoginHarness {
	return typeof value === "string" && (LOGIN_HARNESSES as readonly string[]).includes(value);
}

/**
 * Where each harness keeps its login, and the only files of it the vault
 * keeps. `dir` is the CLI's config directory, relative to the workspace's
 * home, and `env` the variable that points the CLI at it, which a harness
 * run sets so the CLI finds it wherever the backend puts `HOME`; a CLI that
 * finds its directory under `HOME` has none. `files` are paths relative to
 * `dir`, possibly in a subdirectory: the login and the CLI's own settings,
 * never its caches, session logs, project history or shell snapshots.
 */
export const HARNESS_FILES: { readonly [H in LoginHarness]: { readonly dir: string; readonly env?: string; readonly files: readonly string[] } } = {
	// Claude Code keeps its login in `.credentials.json` on Linux; with CLAUDE_CONFIG_DIR set, its
	// global config `.claude.json` (account and onboarding state) lives in the same directory.
	"claude-code": { dir: ".claude", env: "CLAUDE_CONFIG_DIR", files: [".credentials.json", ".claude.json", "settings.json"] },
	// Codex keeps its login in `auth.json` and its settings in `config.toml` under CODEX_HOME.
	codex: { dir: ".codex", env: "CODEX_HOME", files: ["auth.json", "config.toml"] },
	// Antigravity (`agy`) keeps its login and settings in `$HOME/.gemini/antigravity-cli/` (the OAuth token as a 0600 JSON file where it has no desktop keyring), beside Gemini CLI's own `.gemini` files, which stay out.
	antigravity: { dir: ".gemini", files: ["antigravity-cli/antigravity-oauth-token", "antigravity-cli/settings.json"] },
	// Muse Code keeps its login, an OAuth session from `muse login`, in `auth.json` under `$XDG_CONFIG_HOME/muse`, which a run points at `$HOME/.config`. Its settings.json stays out: every run says its settings on the command line.
	muse: { dir: ".config", files: ["muse/auth.json"] },
	// Mistral Vibe's sign-in with a Mistral account (OIDC, RFC 8628 device flow) keeps which sign-in it uses (`auth_mechanism.json`) and its tokens (`oidc_tokens.json`, a 0600 JSON file when `VIBE_TOKEN_STORE=file`, so never the OS keychain) under `VIBE_HOME`, which a run points at this directory and a turn then reads (./harness/vibe.ts).
	"mistral-vibe": { dir: ".vibe", env: "VIBE_HOME", files: ["auth_mechanism.json", "oidc_tokens.json"] },
};

/**
 * What an API key for each harness looks like: what it starts with, if
 * anything, and the page where the person makes one.
 */
export const HARNESS_API_KEYS: { readonly [H in ApiKeyHarness]: { readonly prefix: string; readonly url: string } } = {
	// Mistral's keys are made in its console, under API Keys; Vibe reads one from MISTRAL_API_KEY (the Vibe subscription is the sign-in with a Mistral account instead, which has its own, larger allowance).
	"mistral-vibe": { prefix: "", url: "https://console.mistral.ai/api-keys" },
	// Amp's access tokens are made in its settings and start with `sgamp_`; the CLI reads one from AMP_API_KEY.
	amp: { prefix: "sgamp_", url: "https://ampcode.com/settings" },
	// Meta's Model API keys start with `LLM_`, then a numeric id and the secret, and are made under API keys in the Model API dashboard; Muse Code reads one from META_API_KEY.
	muse: { prefix: "LLM_", url: "https://dev.meta.ai/" },
};

/** The shortest and longest API key the vault takes. */
export const API_KEY_MIN_LENGTH = 16;
export const API_KEY_MAX_LENGTH = 512;

/**
 * The characters an API key may have: letters, digits and `._~+/=-`, which
 * no JSON encoder escapes, so the runner finds the key in what a CLI prints
 * to take it out (../harness/runner.ts). No whitespace or control
 * characters.
 */
const API_KEY_CHARACTERS = /^[A-Za-z0-9._~+/=-]+$/;

/** What is wrong with `apiKey` as a key for `harness`, or null when it looks right. The answer never quotes the key. */
export function apiKeyProblem(harness: ApiKeyHarness, apiKey: unknown): string | null {
	if (typeof apiKey !== "string" || apiKey === "") return "Enter the API key";
	if (apiKey.length < API_KEY_MIN_LENGTH || apiKey.length > API_KEY_MAX_LENGTH) return `An API key is ${API_KEY_MIN_LENGTH} to ${API_KEY_MAX_LENGTH} characters long`;
	if (!API_KEY_CHARACTERS.test(apiKey)) return "An API key has only letters, digits and . _ ~ + / = -, with no spaces";
	const { prefix } = HARNESS_API_KEYS[harness];
	if (!apiKey.startsWith(prefix)) return `This key should start with ${prefix}`;
	return null;
}

/** The models Muse Code is asked for when a thread names none, and the Standard-mode ones Meta lists for it. Standard mode keeps content out of Meta's training; Contributor models are refused. */
export const MUSE_DEFAULT_MODEL = "muse-spark-1.2";
export const MUSE_MODELS = ["muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.1", "muse-ember-1.1", "muse-ember-1.0"] as const;

/**
 * What is wrong with `model` as the model of a Muse Code thread, or null when it is fine. A Muse model id of Meta's, such as one released after this list, is accepted; a Contributor
 * model (its id says so) is not, since those train on what they are given.
 */
export function museModelProblem(model: string): string | null {
	if (model.toLowerCase() === "default") return null;
	if (/contributor/i.test(model)) return `${model} is a Contributor model, which Meta may train on what it is given. Use a Standard model such as ${MUSE_MODELS.join(", ")}`;
	if (!/^muse-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(model)) return `Muse Code runs Meta's Muse models, such as ${MUSE_MODELS.join(", ")}`;
	return null;
}

/**
 * The vault's API, under `/api`: `GET` lists each harness's status, `GET`
 * and `DELETE` on `/<harness>` read one or disconnect it, and `PUT` on
 * `/<harness>/api-key` stores an API-key harness's key.
 */
export const CODING_VAULT_PATH = "/coding/vault";

/**
 * What the API says of a person's login or API key for a harness; never
 * what it holds. `byteLength` is the size of the login Pim keeps, and null
 * for an API key, whose length isn't said either.
 */
export type HarnessLoginStatus = {
	readonly harness: Harness;
	readonly connected: boolean;
	readonly updatedAt: number | null;
	readonly byteLength: number | null;
};

/** What a person reads and accepts before signing a harness in with their subscription or an API key. */
export type HarnessDisclosure = { readonly title: string; readonly paragraphs: readonly string[] };

export const HARNESS_DISCLOSURES: { readonly [H in Harness]: HarnessDisclosure } = {
	"claude-code": {
		title: "Use your Claude subscription with Claude Code",
		paragraphs: [
			"You sign in to the real Claude Code CLI, with its own login, inside your own sandbox. Pim never sees your password and never uses your login itself.",
			"Pim keeps the CLI's configuration, including its login, as an encrypted file it does not open, and puts it back only into your own coding sessions. Disconnect at any time to delete it.",
			"One person per login: don't share your login with anyone or pool it with other people's.",
			"Anthropic's terms may restrict using a subscription login in a hosted service like this one. You accept that risk by connecting. You can use an Anthropic API key instead.",
		],
	},
	codex: {
		title: "Use your ChatGPT plan with Codex",
		paragraphs: [
			"You sign in to the real Codex CLI, with its own login, inside your own sandbox. Pim never sees your password and never uses your login itself.",
			"Pim keeps the CLI's configuration, including its login (auth.json), as an encrypted file it does not open, and puts it back only into your own coding sessions. Disconnect at any time to delete it.",
			"One person per login: don't share your login with anyone or pool it with other people's.",
			"OpenAI says to treat auth.json like a password, and not to use a ChatGPT login with public or open-source repositories. You can use an OpenAI API key instead.",
		],
	},
	antigravity: {
		title: "Use your Google AI plan with Antigravity",
		paragraphs: [
			"You sign in to the real, unmodified Antigravity CLI (agy), with its own login, inside your own sandbox, with your Google account. Pim never sees your password and never uses your login itself.",
			"Pim keeps the CLI's OAuth token and settings as an encrypted file it does not open, and puts it back only into your own coding sessions. Disconnect at any time to delete it.",
			"One person per login: don't share your login with anyone or pool it with other people's.",
			"Gemini 4 Neon, Gemini 4 Carbon and the Orchestrator models need a paid Google AI Pro or Ultra plan, not a free or trial one; those get Gemini 4 Hydrogen.",
			"Antigravity's headless mode currently loads the hooks and MCP servers that a repository configures in its .agents folder. Use it only on repositories you trust.",
		],
	},
	muse: {
		title: "Use your Meta account or API key with Muse Code",
		paragraphs: [
			"The real, unmodified Muse Code CLI (muse) runs inside your own sandbox, signed in as you: with your Meta account, which is what a Muse Code subscription belongs to, or with a Model API key of yours, which is billed pay-as-you-go. Pim never sees your password and never uses your login or key itself.",
			"Pim keeps the CLI's login, or your key, encrypted, and puts it back only into your own coding sessions. A key is never shown again, not even to you. Disconnect at any time to delete it. If you connect both, the subscription is used.",
			"A Muse Code subscription works only through the Muse Code CLI, and Pim runs nothing else with it. Meta's subscriptions default to Contributor mode, where Meta may train on your content. Pim turns it off on every run and refuses Contributor models, but Meta's terms say your account's own setting decides, so set it to Standard in your Meta account too.",
			"One person per login or key: don't share it with anyone or pool it with other people's.",
			"Muse Code's own sandbox and approval prompts are off inside Pim's sandbox, which is the boundary; every change is reviewed as a diff before it is pushed. Muse Code doesn't load a repository's own hooks, rules or MCP servers.",
			"Muse Code reports tokens but not what they cost, so a thread's spend is not metered and a budget is not enforced.",
		],
	},
	"mistral-vibe": {
		title: "Use your Mistral account or API key with Mistral Vibe",
		paragraphs: [
			"The real Mistral Vibe CLI runs inside your own sandbox, signed in as you: with your Mistral account, which is what a Vibe subscription belongs to, or with an API key of yours, which is billed to your Mistral account like any API use. Pim never sees your password and never uses your login or key itself.",
			"With your account you sign in on Mistral's own page with a code (Vibe's device sign-in). Pim keeps the CLI's sign-in files, or your key, encrypted, and puts them back only into your own coding sessions. A key is never shown again, not even to you. If you connect both, the subscription is used.",
			"Disconnect at any time to delete them. To stop a key working anywhere, revoke it in the Mistral console too.",
			"One person per login or key: don't share it with anyone or pool it with other people's.",
		],
	},
	amp: {
		title: "Use your Amp access token with Amp",
		paragraphs: [
			"The real Amp CLI runs inside your own sandbox with an access token of yours. What it does is billed to your Amp account.",
			"While it runs, code in the repository it works on, such as its tests or an Amp plugin it brings, can read the token and use it on ampcode.com as you could. Use a token you keep for this, and work only on repositories you trust.",
			"Pim keeps the token encrypted and gives it, through the CLI's environment, only to your own coding sessions. It is never shown again, not even to you.",
			"Disconnect at any time to delete it. To stop the token working anywhere, revoke it in your Amp settings too.",
			"One person per token: don't share your token with anyone or pool it with other people's.",
		],
	},
};
