# Antigravity threads

A coding thread started with `harness: "antigravity"` is run by Google's Antigravity CLI (`agy`), unmodified, inside the thread's own workspace, signed in with the person's own Google AI Pro, Ultra or Individual plan. It goes through the same framework as the other CLI harnesses: [coding-claude-code.md](coding-claude-code.md) explains the runner, steering, aborts, restarts and the vault. This page covers what is Antigravity's own: its command, its events, its sign-in and its limits.

Google's terms allow what Pim does: running the unmodified CLI in headless mode (`agy -p`), including from another harness, with one person's own login. What they forbid is using the login's OAuth token in other software, using the CLI as a raw model proxy for another agent loop, and sharing or pooling a login between people (https://antigravity.google/docs/faq). So Pim never reads the token, and a login is one person's.

Everything below was checked against `agy` 1.5.26, installed in the workspace image from the checksummed release tarball (`services/workspace-agentd/Dockerfile`, as `/usr/local/bin/agy`; both architectures).

## The command

```sh
agy -p "<instructions, then the prompt>" --output-format stream-json \
  --dangerously-skip-permissions --log-file /tmp/pim-agy-<session>.log \
  [--conversation <id>] [--model <model>] [--effort <level>]
```

- **`-p` with `--output-format stream-json`**: one JSON event a line, `init`, then a `step_update` for each step, then `result` ([the headless docs](https://antigravity.google/docs/cli/headless)).
- **`--dangerously-skip-permissions`**: a headless run denies what would ask, and nobody is there to answer. The workspace is already the sandbox (gVisor, an egress allowlist, no credential but the CLI's login, every change reviewed as a diff).
- **Instructions** go ahead of the prompt on a conversation's first turn only; a resumed conversation already holds them.
- **`--log-file`** is there for its name: it puts the id Pim gave the turn on the command line, so the signal below finds a first turn's process before `agy` has said its conversation id.
- **`--conversation`** on every turn after the first, with the id `init` named.
- **`--model`** when the thread's profile names one, such as `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-4-carbon` or `gemini-pro-orchestrator-neon`. Gemini 4 Neon, Carbon and the Orchestrator models need a paid (not trial) plan; free and trial plans get Gemini 4 Hydrogen.
- **`--effort`** when the profile has an `effort` (or Pi's `thinking`) of `low`, `medium`, `high`, `xhigh` or `max`; `minimal` is `low`. Not with an Orchestrator model, which refuses it, nor with a model whose id already ends in an effort (`…-high`).

The environment is `AGY_CLI_DISABLE_AUTO_UPDATE=true` and `SSH_CONNECTION=1`, which makes `agy` keep its login in a file under its home even where a desktop keyring exists.

The repository is not fully untrusted to `agy`: `-p` loads the hooks and MCP servers of the checkout's `.agents/` folder, and no flag turns that off. The disclosure on the Coding page says so, and to use Antigravity only on repositories you trust.

## Sign-in and the vault

Connecting runs `agy acp --login --disable-telemetry` in a short-lived workspace. It prints a Google sign-in URL, then reads the authorization code (or the whole URL of the page the person lands on) from standard input, saves its token and exits 0. This is the same paste flow as Claude Code's.

`agy` keeps its login in `$HOME/.gemini/antigravity-cli/antigravity-oauth-token` and its settings in `settings.json` beside it. The vault keeps exactly those two files (`HARNESS_FILES.antigravity`, directory `.gemini`, which `HOME` already points at, so no variable is set), restores them before each turn and writes back what `agy` changed, as for the other harnesses. Where a run's `HOME` is not the workspace's root, as on a native Outpost (whose `HOME` holds the checkout's `.gitconfig`), the turn's command first links `$HOME/.gemini/antigravity-cli` at the restored directory, so `agy`'s reads and refreshes land on the vault's copy.

A person's Antigravity threads on a subscription login run together, with no lock ([Several threads at once](#several-threads-at-once)).

A run with no login prints "Authentication required" on its error output, and its result's error is "authentication failed or timed out". Both end the turn `login_required`, and the thread waits for the person.

## Several threads at once

Antigravity's token file is rewritten in place, so two `agy` processes that refresh together can leave it as `{"token":null}` or cut off ([antigravity-cli#2098](https://github.com/google-antigravity/antigravity-cli/issues/2098), opened against 1.5.20, with #2111 for a stray trailing byte; it concerns processes sharing one file; 1.5.26, the version pinned here, still writes in place, as below). Pim's runs never share a file: each has a copy of the login in its own workspace, so a person's threads run together, with no lock (`concurrentLogin`, as Codex's do), and the vault keeps the copies in step ([coding-codex.md](coding-codex.md), "Several threads at once"). Found by running the real `agy` 1.5.26 against a stand-in for `oauth2.googleapis.com` of our own, in a network namespace with no route out, with no Google credential involved:

- **It reads the token file once, when it starts, and never before it refreshes or saves.** A newer token put in the file while its refresh was under way was written over by the refresh's result. Copies therefore can't help each other mid-run, and a run that has refreshed owns the newest token.
- **It writes the file in place**, not by rename: truncate, then write (two `MODIFY`s, no `CREATE` or `MOVED_TO`). A reader polling the file saw it empty in two of twelve races of eight processes on one home. So the vault never trusts a copy that is no token without looking again (`syncHarnessCredentials` reads it a second time, a quarter of a second later), and never saves one (`loginProblem`: the token file must be a whole JSON document with a token and `auth_method`, as `{"token":null}` is not).
- **The refresh token is kept, and stored again when the server rotates it**: a response without one left the old in the file, one with a new one replaced it. Google's own installed-app tokens don't rotate, so concurrent refreshes from copies of one login all succeed; the later expiry is the later refresh (`loginFreshness` reads `token.expiry`), so of two saves the later refresh stays in the vault.
- **A refused refresh leaves the file alone** and `agy` falls back to a browser sign-in, which a headless run can't finish: it prints the URL and `Waiting for authentication (timeout 60s)...`, and after a minute exits 1 with the result error `authentication failed or timed out`. `refreshFailure` matches it, so the turn then tries the vault's newest login once (as `loginFailure` already ended it `login_required`).
- **Not reproduced: `{"token":null}`.** Sixteen races of eight processes sharing one home, with the file store Pim selects (`SSH_CONNECTION`), and six more with the keyring tried first, left a valid file every time. The null file comes from the keyring-save fallback path the issue describes; what Pim guarantees does not depend on seeing it, since no two processes share a file and a null token is never saved.

## Its events

`AntigravityStreamParser` in `packages/coding/src/harness/antigravity.ts` reads:

| `agy` prints | Pim makes of it |
| --- | --- |
| `init` | the session (`conversation_id`) and the model, when one was asked for |
| `agent_response` step, `ACTIVE` or `DONE` with `text_delta` | text as it is written; one assistant message with the step's tokens when it is `DONE` |
| `tool` step, `DONE` | a call with its result; `run_command`'s `CommandLine` is the call's `command`, so a test run is recognized, and a tool's `error` makes the result an error |
| `user_input`, `checkpoint`, subagent steps | nothing |
| `result` | the run's tokens and a result: ok when its `status` is `SUCCESS`; a lost login when the error says so |

**Tokens and cost.** The `result`'s `usage` is the sum of the steps of that run only, so the parser adds it to what the conversation used before. Google's `input_tokens` include the cached ones, which Pim counts apart. `agy` reports no cost, so an Antigravity thread's spend is unmetered, as Codex's is, and no budget is enforced against it.

**Interrupting.** `agy -p` can leave a command it started running when it is interrupted (antigravity-cli#1458). The signal goes to the process found by its log file and to its direct children.

## Egress

The workspace may reach `accounts.google.com`, `oauth2.googleapis.com`, `cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.sandbox.googleapis.com`, `generativelanguage.googleapis.com`, `businessaicode.googleapis.com`, `aiplatform.googleapis.com` and `antigravity.google`, besides what every workspace may reach.
