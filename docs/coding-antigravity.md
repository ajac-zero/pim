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

`agy` keeps its login in `$HOME/.gemini/antigravity-cli/antigravity-oauth-token` and its settings in `settings.json` beside it. The vault keeps exactly those two files (`HARNESS_FILES.antigravity`, directory `.gemini`, which `HOME` already points at, so no variable is set), restores them before each turn and writes back what `agy` changed, as for the other harnesses.

Two refreshes of the token at once can leave the file as a null token on headless Linux (antigravity-cli#2098). So `agy` does not share its login between runs (`concurrentLogin` is unset): a person's Antigravity turns take the per-person lock and run one at a time, as Claude Code's do.

If the sign-in's command prints no URL, the person is told why: `agy` missing (exit 127, which is what an image built before Antigravity was added gives) says the image needs rebuilding, and any other end says how the command ended. Forge logs the same once as `pim.coding.harness_login_nothing_printed`, with the exit status and what the command printed, redacted: URLs, `code=` and `token:` values and long token-like runs are replaced, so no sign-in code or `state` reaches the log.

A run with no login prints "Authentication required" on its error output, and its result's error is "authentication failed or timed out". Both end the turn `login_required`, and the thread waits for the person.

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

## The image it runs in

`services/workspace-agentd/Dockerfile` installs `agy` 1.5.26 from Google's release tarball in its `compose` stage and checks its SHA-512 for both architectures; the build runs `agy --version`. Both places coding runs get it from that stage: the OpenShell gateway's `pim-workspace:local` (profile `coding`) and `pim-coding-box` (profile `coding-box`, the `coding-box` target, which is `FROM compose`). Both are built on the Docker host, so `agy` is in a deployment only once its image has been rebuilt from a checkout that has it; a deployment that uses the box and rebuilt only `pim-workspace:local` has no `agy` where its sign-ins and threads run (that was the first report of "didn't print a sign-in URL"). A deploy now rebuilds both on every `up` (`pull_policy: build`). By hand, see "pim-coding-box" in [operations.md](operations.md), or for the gateway:

```sh
COMPOSE_PROFILES=coding deploy/compose/pim.sh build workspace-image   # rebuilds pim-workspace:local from services/workspace-agentd/
docker run --rm --entrypoint agy pim-workspace:local --version        # 1.5.26
```

To check the running box without signing in (nothing it prints holds a credential):

```sh
docker exec pim-pim-coding-box-1 sh -c 'd=$(mktemp -d /tmp/agycheck.XXXX); HOME=$d SSH_CONNECTION=1 timeout 5 agy acp --login --disable-telemetry </dev/null 2>/dev/null | head -n 1; rm -rf "$d"'
# Open this link in a browser to log in with Google:
```
