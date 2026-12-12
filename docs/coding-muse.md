# Muse Code threads

A coding thread started with `harness: "muse"` is run by Meta's Muse Code CLI (`muse`), unmodified, inside the thread's own workspace, signed in as the person: with the Meta account their Muse Code subscription belongs to, or with their own Meta Model API key. It goes through the same framework as the other CLI harnesses: [coding-claude-code.md](coding-claude-code.md) explains the runner, steering, aborts, restarts and the vault. This page covers what is Muse Code's own: its command, its events, its two ways to sign in and what it needs of the workspace.

Meta's terms (Model API terms of service, sections 3.2 and 10.1, and the acceptable use policy) shape what Pim does. The CLI is run as Meta ships it. A subscription's login is used only by the CLI: Pim never reads it, never calls the API with it and never passes it to anything else. A login or a key is one person's, kept as that person's own vault entry and given only to that person's own sessions; it is never pooled, shared or proxied. The model is Meta's, chosen by name. Approval of what the agent does stays where it is for the other harnesses: the work is a diff, reviewed before anything is pushed.

Everything below was checked against Muse Code 1.4.28 (`1.4.28-R10562.1`), the official release for Linux, installed in the workspace image from the release's own manifest with its checksums (`services/workspace-agentd/Dockerfile`, as `/usr/local/bin/muse`; both architectures). There was no Meta credential to run against, so the output was captured from the real binary run against a scripted stand-in for the Model API (`--base-url`), and what a real model or a real login does is [not yet verified](#what-is-not-verified-yet).

## The command

```sh
muse exec --json --contributor-mode off --model <model> [--reasoning-effort <level>] \
  --disable-approval --disable-sandbox --disable-request-user-input --no-foreign-personal-context \
  -c telemetry.enabled=false -c 'run.system_prompt_append="<Pim's instructions>"' --session-id <session> -- "<prompt>"
```

- **`exec --json`**: one prompt run to its end, with the session's log as JSONL on stdout. It exits 0 when the turn completes, 1 when it fails (auth and model errors too), 130 on SIGINT and 143 on SIGTERM, and says only how the run ended, not whether the work is right.
- **`--contributor-mode off`, and `MUSE_CONTRIBUTOR_MODE=0` in the environment.** A subscription defaults to Contributor mode, where Meta may train on the session, and a headless run's default depends on whether a settings file exists, so no run leaves it implicit. The environment variable is for the subagents the CLI starts. Contributor mode doesn't apply to pay-as-you-go keys. Meta's terms (3.3) say that under a subscription the **account's setting** decides between Contributor and Standard Services, so the flag may not be enough: the person should set their Meta account to Standard too, and the first live run should check that it is honored (see below).
- **`--model`** on every run: the thread's, or `muse-spark-1.2` (the CLI's own default today) for `default`, so that a change of the CLI's default can't change which model, or which mode, a thread runs on. Starting a thread refuses a model that isn't a Muse model (`muse-…`) and any whose id says Contributor (`museModelProblem` in `@pim/shared/harnesses`); a Muse model newer than the list (`muse-spark-1.3`, `muse-ember-1.1`, …) is accepted.
- **`--reasoning-effort`** when the profile has an `effort` (or Pi's `thinking`) of `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Never `none`, which the Model API refuses for these models.
- **`--disable-approval --disable-sandbox`**: see [the sandbox](#the-sandbox). `--yolo` isn't used, because it also trusts the workspace.
- **Untrusted workspace.** Without `--trust-workspace`, Muse Code loads none of the repository's own skills, rules (`AGENTS.md`), hooks or MCP servers (it says so on stderr). Hooks run outside any sandbox and MCP servers are not sandboxed, so trusting would hand a repository's code the session's login and key without the agent deciding anything, as the other harnesses that run a repository's hooks warn of. The cost is the repository's `AGENTS.md`, so Pim's instructions to the agent end with a line asking it to read the repository's guidance itself. A person who wants a repository's own hooks and MCP servers can't have them here.
- **`--no-foreign-personal-context`**, **`--disable-request-user-input`** and **`telemetry.enabled=false`**: no skills or rules from other agents' directories, no question the agent could wait on forever, and no telemetry. `-c` refuses a key the CLI doesn't know, so a CLI that renames one fails the run instead of silently keeping the default.
- **`--session-id`** is the id Pim gave the thread's session, for the first turn and every one after. `exec` creates the session by that id when there is none and resumes it when there is (its log is under `$HOME/.local/share/muse/sessions`, in the workspace's volume). It is also on the command line, which is how the signal finds the process.
- **`run.system_prompt_append`** adds Pim's instructions to the CLI's own system prompt, on every turn, as `--append-system-prompt` does for Claude Code. Its value is a JSON string, so nothing in the instructions is read as anything else; a `${…}` in it is not taken for a secret's reference (checked). The request the CLI made to the Model API had them at the end of its `instructions`. The instructions end with a line asking the agent to read the repository's own guidance (below).
- **`--` before the prompt**, so a prompt that starts with a dash is never read as a flag.
- **Not used, on purpose:** `--base-url` and `--provider` (the model is Meta's), `--api-key-stdin` (the key is an environment variable, which the runner takes out of everything the CLI prints), `muse acp` (experimental, no compatibility promise), `muse serve` and the SDK (below).

The environment is `MUSE_CONTRIBUTOR_MODE=0`, `TBH_CREDENTIAL_BACKEND=file`, and `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` under the workspace's home, so the login and the sessions are where the vault and the workspace expect them. The credential backend matters since 1.4.0: by default the CLI keeps saved credentials in the OS keychain, which from an isolated workspace home on macOS prompts on the person's screen (or fails headless); `file` keeps the plain `auth.json` store below on every platform, so the vault file and the CLI's store stay one and the same.

### Why `exec --json` and not `muse serve` and the SDK

`muse serve` speaks the versioned session protocol, which the SDK wraps, and that is the surface Meta promises to keep. It needs a live, two-way stdio session, and a workspace command gets its standard input only when it starts (`Workspace.exec`), so Pim would need a long-lived relay in every workspace. `exec --json` is the session's own log (`schema_version: 1`, with a `payload_type` for each record, the format `muse export` and the audit recipes read) and has what a turn needs: its end, its text, each tool's result, its tokens, retries, and an exit status. Its payloads are not promised, so the parser reads only a few, skips what it doesn't know, and a run with no terminal event fails as one. If Meta changes them, `serve` is the next step.

## Sign-in and the vault

Muse Code takes either, and a person connects one on the coding page (Settings → Coding):

- **A Meta account** (a subscription). Connecting runs `muse login` in a short-lived workspace. It is a device-code sign-in, like Codex's: it prints `https://auth.meta.com/oauth/device/?code=XXXX-XXXX` and the code to confirm there, then waits for the approval and exits 0 with its login saved. Pim relays the page and the code and polls until it is done. `muse` keeps the login in `$XDG_CONFIG_HOME/muse/auth.json` (`providers.meta` with `mechanism: "oauth"`), which is `$HOME/.config/muse/auth.json`. The vault keeps exactly that file (`HARNESS_FILES.muse`, directory `.config`), restores it before each turn and writes back what `muse` changed, as for the other logins. Its `settings.json` stays out: every run says its settings on the command line.
- **A Model API key** (pay-as-you-go), from the Model API dashboard (https://dev.meta.ai/), which starts with `LLM_`. The vault keeps it as its own entry, `muse-api-key`, beside the login's, sealed and bound to that person like every entry, and a run hands it to the CLI as `META_API_KEY`. No route returns it, and the runner takes it out of everything the CLI prints.

If a person has both, **the login is used**: the CLI itself uses `META_API_KEY` ahead of a stored login, so setting it would silently move a subscription's runs onto a pay-as-you-go key. The status the API gives says which one (`method: "subscription" | "api_key"`), and disconnecting takes both.

A person's subscription turns run together, with no lock ([Several threads at once](#several-threads-at-once)). A key takes no lock either.

A run with no usable login prints `missing meta credentials: run `muse login` or set META_API_KEY …` or `your saved login is no longer valid. Log in again …` on its error output and exits 1, or fails with `your API key from META_API_KEY was rejected — update or unset it`. All end the turn `login_required`, and the thread waits for the person.

## Several threads at once

A person's Muse Code threads, on a subscription login, run at the same time with no lock (`concurrentLogin`, as Codex's do), whatever machines they are on. Each run has a copy of the login in its own workspace, so no two processes ever write one file, and the vault keeps the copies in step (`syncHarnessCredentials`, `renewHarnessCredentials`: [coding-codex.md](coding-codex.md), "Several threads at once"). This is how the CLI behaves, as found by running the real binary (1.4.28-R10562.1) against a stand-in for `auth.meta.com` and `api.meta.ai` of our own, in a network namespace with no route out, with no Meta credential involved:

- **It never refreshes its OAuth token.** `muse login` saves `access_token`, `refresh_token`, `expires_at` and a minted `api_key` (with `api_base_url`) under `providers.meta` in `auth.json`. A run uses the `api_key`. When the Model API refuses it (401), the CLI mints another with `POST api.meta.ai/muse-code/key`, sent the access token, and writes it into the file. It was never seen to call a token endpoint with the refresh token, not with the key and the access token both refused, and not with `expires_at` in the past (`refreshes: 0` at the stand-in in every run; the one `refresh_token` grant string in the binary sits among its MCP server sign-in code). So there is no rotating token to spend twice: copies of one sign-in differ only in the key, and the access token and refresh token never change until the person signs in again.
- **It writes the file whole**, to a temporary file in the same directory and then a rename (`.auth.json.tmp-<pid>-<n>`, seen with inotify). A reader never sees half of it.
- **It doesn't re-read the file while it runs**, neither before a re-mint nor on the next request: a newer key written into the file mid-run was ignored, the old key refused, a key minted and written over it. A login pulled into a running workspace therefore takes effect at the next turn; it does no harm to the run.
- **A refused sign-in ends the run, exit 1,** with `your saved login is no longer valid. Log in again or use a different account.` on its output and `run ended with Failed: …` as the result: `loginFailure` and `refreshFailure` match it, so the turn waits up to 15 s for a newer login in the vault (a person who signed in again meanwhile), runs once more with it, and otherwise ends `login_required`. It left `auth.json` untouched.

What the vault does with the copies: a run's re-minted key is saved when the vault is still at the version the run restored; when another run saved first, the two copies are of one sign-in, so the first stays and the other run is given it (`loginFreshness` reads `expires_at`, so a copy of an older sign-in never replaces a newer one). A copy that holds no credential is never saved (`loginProblem`).

What this does not settle: whether Meta's server revokes the older key when it mints a new one. If it does, two runs that re-mint at the same time would each refuse the other's key and mint again, which costs requests, not the login; the stand-in doesn't revoke on a mint. Nor was a real login's lifetime seen.

## Its events

`MuseExecParser` in `packages/coding/src/harness/muse.ts` reads:

| `muse exec --json` prints | Pim makes of it |
| --- | --- |
| `run.model.configured` | the session (the id Pim named) and the model |
| `run.output.delta` | text as it is written; one assistant message when a tool call or the next model response begins, or the run ends |
| `tool.result` | a tool call with its result: `bash`'s command and exit code come from its result, an edit's `path` from `edit_facts`, other tools have no arguments to show; an `outcome` other than `success` is an error result |
| `task.lifecycle.status` while a request is retried | a retry (with its HTTP status and delay) |
| `run.usage` | the run's tokens, added to what the session used before |
| `run.terminal.completed`, `.failed`, `.cancelled` | the result: ok when completed; a lost login when the reason says the key or login was refused |

Muse Code's log carries no tool arguments (they are in the session's own file, not on stdout), and a tool call is shown when its result arrives, with it. A run that is interrupted has no terminal event; the runner ends it as aborted.

**Tokens and cost.** `run.usage` gives the run's tokens by model, with the cached ones inside the input (as the Model API counts them), which Pim counts apart. Muse Code reports no cost, so a thread's spend is unmetered, as Codex's is, and no budget is enforced. `muse usage` prints a subscription's allowance without a model turn and is not used. The tokens of subagents aren't in it (`children_included: false`).

**Interrupting.** SIGINT cancels: the run ends in under a second, exit 130, with the commands it started stopped by `muse` itself. SIGKILL ends the CLI alone and leaves those commands running, so the kill goes to the CLI's whole process tree, children first (`signalCommand`, with a test that runs real processes). Teardown of the workspace still reaps everything, as for the other harnesses (`services/workspace-agentd`).

**Retries.** `muse` retries a failed model request up to ten times with backoff, and a long Meta outage keeps a turn retrying (each retry is output, so it is not "stalled"). Stop ends it.

## The sandbox

Muse Code runs every shell command in its own sandbox, bubblewrap in a new user namespace, and refuses to run a command when it can't confirm the sandbox. In the workspace's container (runc, no capabilities, no-new-privileges, Docker's seccomp profile, as OpenShell makes it) it can't make one. Run in a container like that, with `bubblewrap` installed, every command the agent ran printed `bwrap: No permissions to create a new namespace`, and without `bubblewrap` the run reports an environment failure, which the CLI tells the model not to work around. With `--disable-sandbox` the same commands ran. So the CLI's sandbox is off and the workspace is the sandbox, as it is for Codex's `danger-full-access`: an OpenShell sandbox of the thread's own, an egress allowlist, no credential but the login or the key, and every change reviewed as a diff. `--disable-sandbox` also gives the CLI's file tools no confinement and full network egress inside that sandbox, which the allowlist then narrows.

Making Muse Code's own sandbox work would need a container that allows unprivileged user namespaces (a seccomp profile that permits `clone` with `CLONE_NEWUSER`, or `CAP_SYS_ADMIN`, and a kernel that allows them), which would weaken the boundary Pim relies on. Nothing here needs it, and nothing in this change asks for a privileged container.

## What Meta's terms ask of Pim

- **A key is not shared or transferred (3.1), and nothing may be resold or offered through a gateway or proxy (10.1).** A login or key here is one person's, in that person's own vault entry, given only to their own sessions. For the same reason, the Meta Model API must not be added as a provider the admin shares with everyone, and a subscription credential must not be pasted into a model provider: the subscription is for the Muse Code CLI alone (3.2). A person's own key is stored by whoever runs this Pim, which Meta's terms don't speak to; a person who doesn't want that should connect the subscription, which Pim stores only as the CLI's own file.
- **Content a person must keep confidential, or personal information, must not go to Contributor Services (6.2),** and some places are excluded from them. Standard mode for every run, and a refusal of Contributor models, is how Pim keeps to this; the account setting is the person's.
- **Users must be 18 or older and not under sanctions (10.1);** this is the deployment's and the person's to see to, as with every connector.
- **No training of competing models on outputs, and no circumventing usage limits (10.1).** Several of a person's threads share their one subscription login, which is still that person's own, and a usage limit ends a turn as a limit, not as something to retry around.
- **AI use stays labeled.** Nothing here changes how a coding thread's commits and pull requests say an agent made them, which is the same for every harness.

## Egress

The workspace may reach `api.meta.ai` and `auth.meta.com`, besides what every workspace may reach. The web tools `muse` has (`web_search`, `web_fetch`) reach nothing else.

## What is not verified yet

The tests run the real parser, command and runner against what the real binary printed for a stand-in model, and the Forge tests run threads through the worker with a fake `muse`. Nothing has run against a Meta credential. In particular:

- that `muse login` finishes in a workspace under OpenShell with its egress policy (the output was captured, and the login was never approved), and what `auth.json` holds after one (the file's fields were read from Meta's launcher, which reads `providers.meta.access_token`);
- that Contributor mode is off for a subscription's run (there is nothing in the log to see it by; check the account's settings, or the model id the run reports, after the first run);
- what a real model's output carries that the stand-in's didn't (reasoning, subagents, parallel calls), and what a subscription's usage limit says;
- whether a real Meta account's re-minted API key invalidates the key it replaces (see [Several threads at once](#several-threads-at-once)), and how long its access token lives.
