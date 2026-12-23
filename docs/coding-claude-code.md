# Claude Code threads

A coding thread started with `harness: "claude-code"` is run by Anthropic's `claude` CLI, unmodified, inside the thread's own workspace, signed in with the person's own Claude subscription. Pim drives it turn by turn and reads what it prints; Pim's own agent loop (the `pi` harness) is not involved. This page explains how, what was decided, and how to update the workspace image.

## The framework

Any CLI that works in a workspace is a `CliHarness` (`packages/coding/src/harness/types.ts`): how a turn is started (`buildCommand`), how a line of its output reads (`parser().parseLine`, into `HarnessEvent`s), optionally what it left in the workspace once it exited (`parser().finish`), the environment and egress it needs, how its process is signalled, and how it signs in (`login`, or an API key's variable, `apiKeyEnv`). `cliHarness(id)` in `packages/coding/src/harness/index.ts` lists the ones there are: `claude-code`, `codex` ([coding-codex.md](coding-codex.md)), `antigravity` ([coding-antigravity.md](coding-antigravity.md)), and `mistral-vibe` ([coding-vibe.md](coding-vibe.md)). Amp now uses agent-hosted Orbs by default ([coding-orbs.md](coding-orbs.md)).

`HarnessRunner` (`packages/coding/src/harness/runner.ts`) runs one turn for the Forge worker (`packages/forge`) when `thread.harness !== "pi"`:

1. **Prepare.** The login is restored from the vault into the workspace. No stored login: the thread goes to `waiting_input` with `stateReason: "login_required"`. A person's Claude Code threads run at the same time on one login, which Pim keeps in step through the vault ([Several threads at once](#several-threads-at-once)), so they take no lock. Neither do the threads of Codex, Muse Code and Antigravity, or of an API-key harness. A harness whose CLI can't share a login between runs (Mistral Vibe with a subscription) first takes the person's lock for it from the space's scheduler: while another of their threads holds it, the thread waits with `stateReason: "harness_busy"` and tries again at its next heartbeat.
2. **Run.** The CLI runs through `workspace.exec` in `/workspace/repo` with `HOME=/workspace`, `harnessEnv` (`CLAUDE_CONFIG_DIR=/workspace/.claude`) and the harness's own env. Each line is parsed as it arrives (lines split across chunks are joined). Messages go into the thread's transcript as pi-ai messages (`harness.message` entries), so the web app shows text, thinking, tool calls and their results as it does for Pi; text as it is written goes to live followers as `{ type: "partial" }`; `Bash` calls that ran tests become test runs; retries and refused tools go into the thread's log.
3. **End.** The login is written back to the vault and scrubbed from the workspace, and the lock (if the run has one) let go, in a `finally`: also after a failure, an abort or a timeout. Then the turn ends as a Pi turn does: a checkpoint commit, its diff, the turn's `model_call` and the thread's spend.

A turn is `completed` only when the CLI printed a successful `result`. No result, a failed result, a non-zero exit, a lost login, a timeout, an abort or a restart never counts as done.

**Steering** never writes to the CLI's stdin mid-turn: the text waits and becomes the next turn, which resumes the CLI's session (`--resume`). `interrupt: true` stops the turn first. **Abort** sends SIGINT (`pkill -INT -f <session id>`), waits up to 15 s for the CLI to stop, then aborts the exec and sends SIGKILL. **Time limits**: a turn has none by default, however long it works. A thread given `limits.wallClockMin` ends `timeout` at that many minutes (SIGINT, then SIGKILL after the grace). A turn that prints nothing for 30 minutes (2 hours while a tool call is under way) is stalled: it gets the same SIGINT and ends `stalled`, and the thread then continues once by itself, resuming the CLI's session; if that turn stalls too, the thread is left failed for the person to continue.

**Restarts.** While a turn runs, the thread keeps a record of it (`coding_harness_run`: operation, session id, lines read, the login restored, and whether the lock was taken) and the CLI's session (`coding_harness_session`: id and the session's cost so far). A worker that restarts mid-turn does not re-attach to the process: the exec stream is gone with the old one, and output the thread did not read can't be replayed honestly. It kills the CLI, writes the login back, lets the lock go and ends the turn `interrupted`, with how many lines it had read. The session is kept, so the next turn resumes what the CLI saved.

**Cost.** The CLI reports `total_cost_usd` for its whole session; a turn's cost is how much that grew. With a subscription it is the CLI's estimate of what the tokens would cost through the API, not a charge to the person; Pim still counts it against the thread's budget so a runaway thread stops. Each turn is also given `--max-budget-usd` with the budget left, rounded down to the cent; a turn stopped by it ends with `stateReason: "budget"`.

## The command

```sh
claude -p --output-format stream-json --verbose --include-partial-messages \
  --permission-mode acceptEdits --allowedTools Bash --disallowedTools 'mcp__*' \
  --permission-prompts none \
  --setting-sources user --settings '{"disableAllHooks":true}' --strict-mcp-config \
  (--session-id <uuid> | --resume <uuid>) --max-budget-usd <left> [--model <m>] \
  --append-system-prompt <Pim's instructions> -- <prompt>
```

The flags were checked against Anthropic's docs (code.claude.com: CLI reference, headless mode, permissions, authentication, network config) and against `claude --help` of the pinned 2.1.311 binary, which has every one of them. Why each:

- **No `--bare`.** Bare mode skips the CLI's own login and reads only API keys, so a subscription couldn't be used.
- **`--session-id` / `--resume`.** Pim picks the session id for a thread's first turn, so it knows it before the CLI prints anything (for signalling and restarts), and resumes it on later turns.
- **Untrusted repository.** A `-p` run uses a project's `.claude/settings.json` hooks and its `.mcp.json` servers without the trust dialog ("What runs before you trust a folder" in the permissions docs). `--setting-sources user` loads none of the project's settings, MCP config, skills, commands or subagents; `--settings '{"disableAllHooks":true}'` turns off every hook, the person's own included, since nobody watches them; `--strict-mcp-config` with no `--mcp-config`, plus `--disallowedTools 'mcp__*'`, leaves no MCP server or tool.
- **Permissions.** The workspace is an OpenShell sandbox of the thread's own (no capabilities, no network, Landlock and seccomp) with an egress allowlist, holding no credential but the CLI's login, and every change is reviewed as a diff before it is pushed. So the agent may edit files (`acceptEdits`) and run any shell command (`--allowedTools Bash`) without asking. Anything else that would ask, such as fetching a web page, is denied without a prompt (`--permission-prompts none`, since nobody answers in `-p`). `bypassPermissions` is not used: it would also skip the CLI's own safety checks.
- **Environment.** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_TELEMETRY=1`, `DISABLE_ERROR_REPORTING=1` and `DISABLE_AUTOUPDATER=1`: no telemetry, error reports or update checks, so the workspace needs no host for them.

## Signing in

**Subscription (the default).** `POST /api/coding/vault/claude-code/login` starts `claude auth login` (which defaults to the Claude subscription, `--claudeai`) in a short-lived workspace of the person's, through the Forge scheduler. The CLI prints a URL; Pim relays it once it is on one of Anthropic's sign-in hosts. The person signs in there and pastes the code the page shows; `POST …/login/code` writes it to a 0600 file the CLI's stdin waits on (`sh -c '(wait for file; cat; rm) | claude auth login'`). The CLI exchanges the code itself and saves its login under `CLAUDE_CONFIG_DIR`; Pim writes that directory's allowlisted files back to the vault and deletes the workspace. Pim never parses, prints or logs the CLI's output after the URL, or the files. Threads waiting with `login_required` go on. The web app's "Connect Claude Code" panel shows the disclosures (`HARNESS_DISCLOSURES`), the link, the code field, whether it is connected, and Disconnect.

Checked with the real 2.1.311 CLI in the workspace image: `claude auth login` with stdin a pipe prints `If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?…` then `Paste code here if prompted >`, and reads the code from the pipe once the file appears (a bogus code was refused by Anthropic with "That code wasn't accepted", exit 1). A real sign-in has not been done.

**API key or gateway (not built).** `authEnv(thread)` in `packages/coding/src/harness/auth.ts` is the seam: it returns `{ mode: "subscription" }` for every thread today. Returning `{ mode: "env", env }` instead, such as `ANTHROPIC_API_KEY`, or `ANTHROPIC_BASE_URL` with `ANTHROPIC_AUTH_TOKEN` for Pim's gateway, runs the CLI with that environment and neither restores a login nor keeps one in step.

## Several threads at once

A refresh of a claude.ai login spends the refresh token it used and issues the next. Two copies of one login that both refresh therefore race, which is why Claude Code runs used to be one at a time per person. That was Pim's limit, not the CLI's: on one machine many `claude` processes share one `~/.claude`. This is what the pinned 2.1.311 does with `.credentials.json`, read from the binary and watched against a stand-in for Anthropic's token and Messages endpoints, with made-up tokens:

- **It reads the file again** when the file's modification time changes, before it refreshes, and after a 401. It adopts a newer login it finds there without a refresh of its own.
- **It refreshes within five minutes of the access token's end** (`claudeAiOauth.expiresAt`), under a lock in its config directory, so processes that share the directory make one request. Copies in separate workspaces share no lock, and both ask.
- **It saves only over the token it spent.** A different login put in the file while its request was out is kept and used. The file is moved into place whole.
- **It clears a refused token.** On `invalid_grant` with nothing newer in the file, it blanks both tokens in the file and fails with "Failed to authenticate: OAuth session expired and could not be refreshed".

So `claudeCode` sets `concurrentLogin`, takes no lock, and Pim makes the vault the shared file, as it does for Codex ([coding-codex.md](coding-codex.md), "Several threads at once"):

1. **Restore the freshest login each turn.**
2. **Save a refresh as it happens.** Every 5 s (`LOGIN_SYNC_MS`) a changed login is saved to the vault, compare-and-set on the vault's version. A save that lost to another run's is kept only when its `expiresAt` is later than the one that won.
3. **Put another run's refresh into a running workspace**, where the CLI sees the file change and reads it.
4. **Run a refused turn once more.** The runner waits up to 15 s for the vault to hold a login other than the one the try started with, then resumes the session with it. The transcript keeps the CLI's failure line.

Two things differ from Codex. Only `.credentials.json` is compared and moved while runs go on: the CLI rewrites `.claude.json` as it runs, so that file and `settings.json` stay each run's own until its write-back. And a blanked file is never saved: the vault's login is put back in its place.

What is left:

- Two runs that find the token about to end at the same moment both ask to refresh it, and the refused one runs again.
- A refresh that is never saved leaves a spent token in the vault, and the person has to sign in again. That happens if the workspace or Pim's process dies within the few seconds after the refresh, or if Anthropic's answer is lost after it rotated the token.
- A run is tried again only once. If no newer login reaches the vault in the 15 s, the thread waits with `login_required` although the run that refreshed may save it later. Continuing the thread then picks it up.
- Whether Anthropic revokes the whole login when it sees a spent token again, rather than refusing that one request, is not known. If it does, the other runs fail too and the person has to sign in again.
- No real refresh against Anthropic and no two real turns at once have been run.

## Egress

A `claude-code` thread's workspace may reach what every coding thread may (Pim's git broker and the package registries) plus `api.anthropic.com` (the API, and the login's profile and roles), `claude.ai` and `platform.claude.com` (where the login's tokens are exchanged and refreshed: `platform.claude.com/v1/oauth/token`). The sign-in workspace may reach only those three. The sign-in page itself (`claude.com`) is opened by the person's browser, not the workspace. Telemetry, error reporting and updates are turned off rather than allowed.

## The workspace image

`services/workspace-agentd/Dockerfile` installs `@anthropic-ai/claude-code`, pinned by `ARG CLAUDE_CODE_VERSION=2.1.311` (npm's `stable` tag on 2026-11-09), globally with npm on the image's Node 22, and `procps` for `pkill`. The build runs `claude --version`, so an image whose CLI doesn't start fails to build.

It was built on an orb with Docker: `docker build -t pim-workspace:local services/workspace-agentd` succeeded and printed `2.1.311 (Claude Code)`. The CLI's npm package installs a native binary (about 290 MB) for the platform from an optional dependency.

To roll it out on the Docker host:

```sh
COMPOSE_PROFILES=coding deploy/compose/pim.sh build workspace-image   # rebuilds pim-workspace:local from services/workspace-agentd/
docker run --rm --entrypoint claude pim-workspace:local --version     # 2.1.311 (Claude Code)
```

The OpenShell gateway starts new workspaces from the rebuilt image; workspaces that already exist keep the image they were made with, and a thread gets the new one with its next workspace.

To move to a newer CLI, change `CLAUDE_CODE_VERSION`, rebuild, and check `claude --help` for the flags above and a run's stream-json against `packages/coding/src/harness/claude-code.ts` and its fixtures (`packages/coding/test/support/claude-code/`) before deploying.

## Not yet verified

- A real turn with a real login: the parser's `turn` and `budget` fixtures are written from Anthropic's documented stream-json schema. The `login` and `expired` fixtures are real output of 2.1.311, without a login and with a refresh token a stand-in refused.
- How the real Anthropic answers concurrent refreshes of one login ([Several threads at once](#several-threads-at-once)). Check that section again when `CLAUDE_CODE_VERSION` moves.
- A real sign-in end to end, and whether the vault's file list (`.credentials.json`, `.claude.json`, `settings.json`) is everything a later `-p` run needs to be signed in.
- The CLI under OpenShell (runc, Landlock and seccomp) with the workspace's limits; `/tmp` is writable there and on the workspace's disk cap.
