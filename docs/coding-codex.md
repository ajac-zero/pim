# Codex threads

A coding thread started with `harness: "codex"` is run by OpenAI's `codex` CLI, unmodified, inside the thread's own workspace, signed in with the person's own ChatGPT plan. It is the second CLI harness, after Claude Code, and goes through the same framework: [coding-claude-code.md](coding-claude-code.md) explains the runner, steering, aborts, restarts and the vault. This page covers what is Codex's own: its command, its events, its device-code sign-in, how several of a person's threads share one login, and the image. Unlike Claude Code, Codex takes no per-person lock: any number of a person's Codex threads run at once.

Everything below was checked against Codex 0.167.0 (npm's `latest` on 2026-11-09), its source at the `rust-v0.167.0` tag, and by running the CLI in the workspace image built from this repository.

## The command

```sh
codex exec --json --ignore-user-config --ignore-rules \
  --sandbox danger-full-access -c 'approval_policy="never"' \
  -c 'projects={"/workspace/repo"={trust_level="untrusted"}}' -c analytics.enabled=false \
  -C /workspace/repo -o /tmp/pim-codex-<session>.txt [-m <model>] \
  -c 'developer_instructions="<Pim's instructions>"' \
  [resume <session>] -- <prompt>
```

`codex exec --help` of 0.167.0 lists every one of these flags. Why each:

- **`--json`**: one JSON event a line on stdout, `ThreadEvent` in `codex-rs/exec/src/exec_events.rs`. Codex's logs go to stderr.
- **Untrusted repository.** `codex exec` loads a project's `.codex/config.toml` (MCP servers, hooks, exec policies) only for a trusted project. But a run whose sandbox may write the checkout marks an unknown project trusted by itself, writes `[projects."/workspace/repo"] trust_level = "trusted"` into `$CODEX_HOME/config.toml`, and reloads its config (`app-server/src/request_processors/thread_processor.rs`). In the image, a repository with an MCP server in `.codex/config.toml` had that server started by `codex exec --sandbox danger-full-access`. Saying the checkout is `untrusted` with `-c projects=…` stops both: nothing was started and nothing was written. `--ignore-user-config` also keeps `$CODEX_HOME/config.toml` from being read (the login in `auth.json` still is, as the flag's help says), so nothing an earlier run or sign-in saved there adds servers, hooks, a provider or trust. A thread whose agent attached connectors is given Pim's MCP broker as `-c mcp_servers.<name>.url=…` and `-c mcp_servers.<name>.bearer_token_env_var="PIM_MCP_TOKEN_<NAME>"`, with the thread's token in that environment variable: nothing is written to `config.toml`, which the vault keeps with the login. `--ignore-rules` leaves out execpolicy `.rules` files. `AGENTS.md` is still read: it is instructions, not something that runs.
- **No inner sandbox.** Codex's `workspace-write` sandbox is bubblewrap in a new user namespace. In a container it can't make one: `codex sandbox` in the image printed "bwrap: No permissions to create a new namespace", so every command the agent ran would fail, and it would also cut the network the agent installs packages with. The workspace is already the sandbox (gVisor, its own egress allowlist, no credential but the CLI's login, every change reviewed as a diff), as it is for Claude Code's `Bash`. So `--sandbox danger-full-access`, and `approval_policy="never"` because nobody is there to approve. `--dangerously-bypass-approvals-and-sandbox` isn't used: it also skips the check that `-C` is a git checkout.
- **`-C /workspace/repo`**: the checkout, which is a git repository, so `--skip-git-repo-check` isn't needed.
- **`-o /tmp/pim-codex-<session>.txt`** writes the turn's last message to a file. It is there for its name: Codex names a new session itself, after it starts, so this puts the id Pim gave the turn on the command line, where `pkill -INT -f <id>` finds a first turn's process. A later turn resumes Codex's own session id, which is on its command line anyway. The npm package's `codex` replaces itself with the native binary (`process.execve`), so the signal reaches Codex itself; it then ends the turn and exits 1 without a `turn.completed`.
- **`-m`** when the thread's profile names a model (`{ providerId: "codex", model }`, which a thread always does); `default` as the model leaves it to Codex's own.
- **`developer_instructions`** is Pim's instructions to every CLI harness (`cliInstructions`), as a developer message. The value is a JSON string, which is also a TOML basic string, so it is never read as another type.
- **`resume <session>`** on every turn after the first, with the session `thread.started` named. A session Codex no longer has fails with "no rollout found for thread id …" and no events, so the thread lets it go and the next turn starts a new one. Sessions are kept in `$CODEX_HOME/sessions/`, on the workspace's volume.
- **`--` before the prompt**, so a prompt that starts with a dash is never read as a flag. The sandbox closes the command's stdin at once, so Codex appends nothing from it.
- **`analytics.enabled=false`**: no usage analytics.

`$CODEX_HOME` is `/workspace/.codex` (`harnessEnv("codex")`); Codex won't start unless that directory exists ("Error finding codex home"). With a subscription it always does, since the login was just restored into it; the API-key mode, when it is built, has to make it.

## Its events

`CodexJsonParser` in `packages/coding/src/harness/codex.ts` reads:

| Codex prints | Pim makes of it |
| --- | --- |
| `thread.started` | the session (`thread_id`), kept for `resume` |
| `turn.completed` | the session's tokens so far (`usage`) and a successful result |
| `turn.failed` | a failed result; a lost login when it says so (below) |
| `error` "Reconnecting... n/m (…)" | a retry (`harness.api_retry`) |
| other `error` | a notice (`harness.notice`) |
| `agent_message`, `reasoning` | assistant text, thinking |
| `command_execution` | a `shell` tool call when it starts, its output and exit code when it ends; one that runs tests is a test run |
| `file_change` | an `apply_patch` call with its paths and kinds, and whether it applied |
| `mcp_tool_call` | an `mcp__<server>__<tool>` call and its result |
| `web_search` | a `web_search` call with its query |
| `todo_list` | an `update_plan` call each time the plan is made or changes |
| `error` item | a notice |
| `collab_tool_call` | nothing: subagents stay out of the transcript |

Codex prints commands shell-quoted, `/bin/bash -lc 'npm test'`; the transcript and the test runs show the script, `npm test`. It prints messages whole, so the web app shows a Codex message when it is done, not as it is written.

**A lost login.** With no login, Codex goes to the API with no key and fails the turn with "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header"; with a login whose refresh token OpenAI refuses, "Your access token could not be refreshed. Please log out and sign in again." Both end the turn `login_required`, and the thread waits for the person. Only `turn.failed` is read for this: the retries before it carry the 401 too.

**Tokens and cost.** Codex reports tokens only at the turn's end, and for the whole session: on `resume` it starts from what the session used before. A turn's tokens are how much the session's grew since the last turn (`coding_harness_session.usage`); when the count went down, as after Codex compacted its context, the count is taken as it is. OpenAI's `input_tokens` include the cached ones, which Pim counts apart. Codex estimates no cost, so a Codex turn's `model_call` costs $0 and the thread's spend doesn't grow. Its spend is unmetered, not $0: no budget is enforced against it, as tokens are no price.

## Why not the tokens of Pim's own ChatGPT sign-in

Codex's ChatGPT mode uses tokens from another OAuth client with other scopes, for another backend (`chatgpt.com/backend-api/codex`, with a `chatgpt-account-id` header), and it refreshes them with that client; Pim's tokens (`packages/app/src/chatgpt.ts`) are minted for `https://api.openai.com/v1` and refresh only with the client issued to Pim, with the `resource` parameter. Written into `~/.codex/auth.json`, they would most likely stop working within the hour, and if Pim and the CLI both held the same rotating refresh token, the first refresh would invalidate the other's. The one documented way to run Codex on such a token, `codex app-server` with a custom provider, would put Pim's access token in the workspace, which coding threads promise never to do with model credentials, and OpenAI offers the sign-in for locally hosted apps, not remotely hosted ones. So Codex signs itself in, as below. This was settled from Codex's source and OpenAI's documentation as of 2026-11-09, with no live calls; whether the backend would accept a Pim token was not tested.

## Signing in

`codex login --device-auth`, in a short-lived workspace of the person's (`POST /api/coding/vault/codex/login`), run as `sh -c 'mkdir -p "$CODEX_HOME" && exec codex login --device-auth'`. It prints, in 0.167.0:

```text
1. Open this link in your browser and sign in to your account
   https://auth.openai.com/codex/device

2. Enter this one-time code (expires in 15 minutes)
   XXXX-XXXXX
```

Pim relays the link and the code (`url`, `userCode`; the login flow's `mode: "device_code"`), and the web app's "Connect Codex" panel shows both, with the disclosures in `HARNESS_DISCLOSURES` and Disconnect. Nothing is pasted back: the CLI polls OpenAI (`/api/accounts/deviceauth/token`) and exits 0 once the person has entered the code, after saving its login to `$CODEX_HOME/auth.json`. Pim notices the exit itself, keeps `auth.json` (and `config.toml`, if Codex wrote one) in the vault, deletes the workspace and goes on with the threads that waited. The panel polls the sign-in's status every 2 s to hear of it. A non-zero exit, such as OpenAI refusing, or the 15 minutes running out, fails the sign-in. Pim never logs the code, what the CLI prints after it, or the files.

OpenAI's docs call device-code sign-in beta; a person may first have to turn it on in ChatGPT's security settings, and Codex says "device code login is not enabled" when it is off. Running the command in the image did get a real code from OpenAI; no sign-in was finished.

Before each turn the login is restored into the thread's workspace and written back after it, as for Claude Code, and kept in step with the vault while the turn runs: see the next section.

**API key or gateway (not built).** `authEnv` in `packages/coding/src/harness/auth.ts` is the seam, as for Claude Code: `{ mode: "env", env }` with `OPENAI_API_KEY`/`CODEX_API_KEY`, or Pim's gateway (`OPENAI_BASE_URL`), runs Codex without a login.

## Several threads at once

OpenAI's refresh tokens rotate: a refresh spends the token it used and issues the next, and a spent one is refused (`refresh_token_reused`). Two copies of one login that both refresh would sign each other out, which is why Codex runs used to be one at a time per person. That was Pim's limit, not Codex's. On one machine any number of `codex` processes share one `~/.codex/auth.json` safely, because of how Codex treats that file (`codex-rs/login/src/auth/manager.rs`, `storage_commit.rs` and `storage.rs` at `rust-v0.167.0`; `rust-v0.169.1`, the newest checked, has the same refresh path):

- **It reads the file again before it refreshes.** `refresh_token_with_reason` does a "guarded reload" first (`reload_if_account_id_matches`): when the login on disk differs from the one in memory, Codex adopts it and skips the refresh ("Skipping token refresh because auth changed after guarded reload."). Its recovery from a 401 (`UnauthorizedRecovery`) starts with the same reload.
- **It saves only over the login it refreshed.** `persist_tokens` takes the commit lock (an `flock` on a sidecar file, never held across the network request), reads the file, and fails with "Account credentials changed during refresh." unless the file still has the access and refresh tokens it started from (`compare_and_save`); it then stamps `last_refresh` with the time. The lock inside a process is a semaphore (`refresh_lock`); nothing orders the network refreshes of two processes, so even there the refresh itself is not mutually exclusive.
- **It refreshes rarely**: when the access token's `exp` is within five minutes, or, without one, `last_refresh` is more than eight days old (`proactive_refresh_reason`); and after a 401.

Each of Pim's workspaces has a copy of `auth.json`, so the copies are what no longer share a disk. Pim makes the vault the shared file, and does for it what Codex does for the file (`packages/coding/src/vault/inject.ts`, `packages/coding/src/harness/runner.ts`), so a harness that sets `concurrentLogin` takes no lock:

1. **Restore the freshest login each turn.** The vault is read fresh (not from the 30-second cache) when a turn starts.
2. **Save a refresh as it happens, not at the turn's end.** While a turn runs, the runner takes a step every 5 s (`LOGIN_SYNC_MS`, `syncHarnessCredentials`): if Codex changed `auth.json`, it is saved to the vault, compare-and-set on the vault's version, so the next thread to start, and every running one, has the new refresh token. A save that lost to another run's is kept only when its `last_refresh` is later than the one that won (`saveNewest`); otherwise it is refused as stale, and the later login stays. The write-back at the turn's end is the same save.
3. **Put another run's refresh into a running workspace.** The same step, when the vault has moved on and Codex has not changed the file, writes the vault's login into the workspace (each file moved into place whole, so Codex never reads half of it). Codex's own reload before it refreshes, or after a 401, then finds it there and does not spend a token that was already spent.
4. **A refused refresh is tried once more.** When a turn ends with "Your access token could not be refreshed…" (the two runs refreshed in the same few seconds, before either was saved), the runner waits up to 15 s for the vault to hold a newer login (`renewHarnessCredentials`), puts it in the workspace and runs the turn again once: from the session (`resume`, "Continue where you left off.") when the model had begun, else with the same prompt. If the vault has nothing newer the refusal stands and the thread waits for the person to sign in, as before.

What is left: two runs that both find a login about to expire within the same few seconds both ask OpenAI to refresh it, and one is refused; step 4 makes that cost a re-run, not a sign-in. Whether OpenAI invalidates a whole login family when it sees a spent refresh token used (rather than refusing that one request) was not tested; if it does, the winner's next refresh would fail too. A real turn with two simultaneous refreshes has not been run.

## Egress

A `codex` thread's workspace may reach what every coding thread may, plus `chatgpt.com` (a ChatGPT login's turns go to `chatgpt.com/backend-api/codex`, over a WebSocket or HTTPS), `auth.openai.com` (where the login is made and refreshed, `auth.openai.com/oauth/token`) and `api.openai.com` (where an API key's turns go, and where Codex goes without a login). The sign-in workspace may reach those three; the device-code sign-in uses only `auth.openai.com`. The page the person opens is opened by their browser.

## The workspace image

`services/workspace-agentd/Dockerfile` installs `@openai/codex`, pinned by `ARG CODEX_VERSION=0.167.0`, globally with npm, next to Claude Code. Its package installs the native binary for the platform from an optional dependency. The build runs `codex --version`, so an image whose CLI doesn't start fails to build.

It was built on an orb with Docker: `docker build -t pim-workspace:local services/workspace-agentd` succeeded and printed `codex-cli 0.167.0`; `codex exec --help` in it lists the flags above.

To roll it out on the Docker host, from the repository's checkout there with this change in it, rebuild the workspace image and confirm it. A workspace made earlier keeps the image it was made with; a thread gets the new one with its next workspace:

```sh
git pull
COMPOSE_PROFILES=coding deploy/compose/pim.sh build workspace-image   # rebuilds pim-workspace:local from services/workspace-agentd/
docker run --rm --entrypoint codex pim-workspace:local --version    # codex-cli 0.167.0
docker run --rm --entrypoint claude pim-workspace:local --version   # 2.1.311 (Claude Code)
```

The stack's gateway starts new sandboxes from `pim-workspace:local`, so nothing else is restarted.

## Not yet verified

- Several threads sharing one real login while it refreshes (above): the tests use a stand-in for OpenAI that rotates and refuses spent tokens, and a stand-in `codex` that reads, refreshes and saves `auth.json` as the source says.
- A real turn with a real login. The `turn` and `failed` fixtures are written from the 0.167.0 schema; `login` and `expired` are real output of 0.167.0 without a login and with a refused one.
- A real device-code sign-in end to end, and whether `auth.json` is all a later run needs.
- That `thread.started` names the resumed session on `resume` (the source says so; the parser assumes the resumed id if it doesn't).
- Codex under OpenShell (runc, Landlock and seccomp) with the workspace's limits, and its WebSocket to `chatgpt.com` through OpenShell's egress policy (it falls back to HTTPS when the WebSocket fails).
