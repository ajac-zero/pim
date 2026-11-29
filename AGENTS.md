# Working on Pim

Pim is one self-hosted server (`packages/server`, from one image, with one role per process) on PostgreSQL, NATS and S3, and the web app (`web/`, React), which is its own component: the web host (`services/web-host/`, its own image) serves it, the backend serves no UI, and a proxy sends each path to one or the other (`services/web-host/src/routes.js`). Each person's space is the rows of one owner under row-level security; the agents run on pi-durable stored in PostgreSQL (`packages/runtime`). The Cloudflare Worker version (v1) was removed; the git tag `v1-final` is its last commit. The tools that moved deployments from it (the migration scripts, the fence Worker, the importers, `promote`) were removed later, and the Cloudflare-era trigger engine with them; the last commit that has them in their final form is `254a17f0`, the parent of that cleanup (the tag has earlier versions of most of them). The README pitches the product; `docs/reference.md` explains how it works and its vocabulary, and `docs/operations.md` how it is run. Use the same words: Pim is the platform; a space is one person's own part of it; an agent is what people chat with; a template is an agent shared through the gallery; an app is what an agent builds that people use, with every version kept; a connector is a service an agent works with, such as Gmail. The canvas is the pane beside a chat where files and apps open as tabs; a file's tab is a code editor (`docs/code-editor.md`).

## Packages

`packages/*` are internal pnpm workspace packages (`private`, source-first: their `exports` point at `.ts`, so Vite, tsx and Vitest read them with no build step). `@pim/server` runs them together; the others are how its parts are kept apart. Outside `packages/`: `web/` (the web app) and `services/`, the standalone programs that are not part of the pnpm workspace: `services/web-host/` (serves the web app and keeps its releases; `node --test`), `services/computer/` (`pim-computer`, `pim-host` and the triggers runtime that run on people's machines; tested by the root's Vitest project), `services/displayd/`, `services/sandbox-manager/` (with its `hostopsd`) and `services/workspace-agentd/` (daemons, each with its own `node --test`). Also `deploy/` (Compose, Kubernetes, observability, the three Dockerfiles), `scripts/`, `config/` and `docs/` (indexed in `docs/README.md`). The images keep the paths programs on other machines start from (`/app/computer/pim-computer.ts`), whatever the repository's layout.

- `@pim/shared` (`packages/shared`): what the server, the web app and the other packages share and that needs no server runtime: locales, themes and Pim's own theme data, transcript projection, the Live client, base64url, HTTP routing, credential redaction, the coding harnesses' disclosures, Standard Webhooks signing.
- `@pim/ui-lang`: the `ui` block language, with its own unit, limits and fuzz tests.
- `@pim/triggers`: the triggers spec, conditions, validation and time scheduler, and pim-computer's protocol, which the application and the computer's triggers runtime share (`docs/triggers.md`).
- `@pim/coding`: the coding subsystem that needs no server: workspaces, harnesses, orbs, the git broker, the vault, tools and pools. Its `test/support/` holds fixtures and fakes that Forge's tests use too.
- `@pim/contracts`: the seams the server's packages share (identity, authorization, the runtime, live and forge seams, platform interfaces, process roles) and the foundation migration. It imports nothing from Pim.
- `@pim/runtime`: pi-durable's PostgreSQL storage, conversation-family partitions under fenced leases, and the Runner.
- `@pim/app`: the application: accounts, passkeys, the Gate HTTP API, agents, conversations, approvals, memory, apps, objects, Canvas and Relay. Its migrations are `0200`–`0299`.
- `@pim/live`: live delivery: PostgreSQL projections, the live event log and the `Live` WebSocket service. Its tests start a private PostgreSQL and NATS when installed (`packages/live/README.md`).
- `@pim/forge`: coding threads: the pool scheduler, harness ports, grants, the git broker and the model gateway.
- `@pim/ops`: backup and restore, the SQL migrator, observability and deployment checks.
- `@pim/server`: the integration of the packages: what joins the runtime and Forge to Live and Forge's wakes to the runtime's inboxes, the compatibility routes the web app calls (`src/compat/`), the agent's tools, the migrations that span packages (`0600`–`0799`), and the end-to-end tests against real PostgreSQL and NATS. CI installs both (`packages/runtime/scripts/ensure-postgres.sh`, `packages/server/scripts/ensure-nats.sh`) and sets `PIM_V2_REQUIRE_INFRA` so a missing binary fails instead of skipping.

A package imports `@pim/shared` and, for the server's packages, `@pim/contracts` (besides npm packages), never `web/`, and no `cloudflare:` module; each package's boundary test checks it. `web/` imports only `@pim/shared` and `@pim/ui-lang`. Import a package by its subpath, such as `@pim/coding/workspace/types`. `@pim/coding` reuses code written against a Workers-style runtime (a Durable Object's `SqlStorage`, the Fetch and Web Crypto types); `packages/coding/ambient.d.ts` declares the few names Node's types lack, and the packages that compile that code list it in their tsconfig, so none needs a runtime's generated types.

## Checks

Run them one at a time. An orb has 2 CPUs and 3 GB of memory, and parallel runs next to the preview and a browser have run out of memory; `pnpm test` is the exception, running its stages side by side — use `pnpm test:serial` where even that doesn't fit.

```sh
pnpm exec vitest run services/computer/test/displays.test.ts   # one file of the root's Node tests, while iterating
pnpm --filter pim-web test                # the web app's tests (seconds)
pnpm --filter @pim/ui-lang test           # a package's own tests, in seconds: also @pim/shared, @pim/triggers, @pim/coding
pnpm test:packages                        # every package's tests
pnpm test:packages:server               # only @pim/server, whose files run in parallel (PIM_V2_TEST_WORKERS, default 2)
pnpm typecheck                            # the root, each package and the web app
pnpm lint                                 # Biome, for web/; `pnpm --filter pim-web format` fixes formatting
pnpm test                                 # every test, its stages at once
pnpm check                                # typecheck, lint and test, as CI does
```

The root's Node tests (`vitest.config.ts`) are `services/computer/test/*.test.ts`, which start real processes to test what runs on a person's machine, and `scripts/*.test.ts`: the import rules (`architecture.test.ts`), `pnpm test:changed`'s choices, and the layout rules (`layout.test.ts`: no stale package, service or script paths). A package's own tests are in `packages/*/test/`; those of the server's packages run against a real PostgreSQL (and, where they need it, NATS, an S3 server and real processes), each file in a database of its own copied from a template. server tests script the model with pi-ai's faux provider (`faux.setResponses(...)`, and every scripted response must be used); see `packages/server/test/support/`. Extend an existing test file before adding one. The standalone daemons (`services/displayd/`, `services/sandbox-manager/`, `services/workspace-agentd/`) use `node --test`: `pnpm test:daemons`.

## Testing

Cut the wall-clock you spend waiting for tests. While iterating, run the one file that covers your change, or `pnpm test:changed`, plus any other file that covers it; never run tests in the background and poll for them with sleep. CI runs on the pull request (`.github/workflows/ci.yml`; a branch without one can be run from the Actions tab), only the jobs the change can reach (`scripts/ci-scope.mjs`, docs/operations.md "What CI runs"), and CI is the authority for whether they pass: don't run the full suite locally just to check a fix. After fixing one failing file, rerun only that file, and the files that cover a change to shared code.

```sh
pnpm exec vitest run services/computer/test/displays.test.ts   # one file, while iterating
(cd packages/server && pnpm exec vitest run test/hostops.test.ts)   # one file of a package
pnpm test:changed                         # what a diff since origin/main reaches
# the jobs a change reaches: GitHub CI, on the pull request
```

`pnpm test:changed` (`scripts/test-changed.mjs`) diffs against origin/main, or HEAD~1 without it, and runs the whole suite when `package.json`, `pnpm-lock.yaml` or any vitest or tsconfig config changed, or when nothing maps to a test; otherwise it runs vitest's own `--changed` over the root's Node tests, the web app's tests too when `web/`, `@pim/shared` or `@pim/ui-lang` changed, each changed package's own tests (all of them for `@pim/shared`), and the daemons' tests when one of them changed. CI selects its jobs from the diff and the repository's dependency graph, runs them side by side, and reports one check, `CI result`, that always runs (require that one in branch protection); a change to the toolchain, the lockfile or the workflows runs everything. The Compose smoke test (`.github/workflows/compose.yml`) runs after a push to `main`, when the stack's inputs changed. Images are built once per identity (`scripts/image-identity.mjs`), not per commit.

## Running Pim

Use the preview. `amp orb services ensure` starts it (`.amp/services.yaml`, `scripts/dev/preview.mjs`) at `http://localhost:8787` and prints a portal link that signs the viewer in. It is the stack without Docker: a private PostgreSQL cluster (`packages/runtime/scripts/ensure-postgres.sh` installs the binaries), nats-server, an S3 server, the stand-in model (`scripts/compose/fake-model.mjs`), one Pim process that runs every role (`all-in-one`) with `PIM_DEV_SIGN_IN=1`, the web host, and a small front door on 8787 that routes like Caddy. The first start migrates and builds the web app, which takes a minute; the web app is rebuilt when `web/src` changes on the next start (`amp orb service restart preview`, which is also a frontend-only release the backend process does not notice). Server code is not watched: restart after editing `packages/`. Check `amp orb service logs preview` after an edit. State persists in `.wrangler/state-v2-dev`; delete that directory (with the service stopped) for a fresh Pim. A deployment's variables are set as in `deploy/compose/env.example`: add them to the environment of `amp orb service restart preview`, which passes every `PIM_*` variable on.

- **Signing in:** open `/__dev/sign-in/<username>?returnTo=/path` in the browser. It makes the account if it's new (the first one is the admin) and sets the session cookie; add `&bot=<id>` to make a new account a guest of that shared bot. It exists only where `PIM_DEV_SIGN_IN=1`. For the API, `curl -c jar http://localhost:8787/__dev/sign-in/ada`, then make a token: `curl -b jar -X POST -H 'origin: http://localhost:8787' -H 'content-type: application/json' -d '{"name":"cli"}' http://localhost:8787/auth/tokens`, and send it as `Authorization: Bearer <token>`.
- **The stand-in model** echoes each message through `send_to_user`. `/tool <name> {json}` makes it call that tool, and it then sends the tool's result. For example, `/tool http_request {"method": "GET", "url": "https://example.com"}` files an approval, and `/tool note {"title": "Tea", "body": "Black tea"}` makes a memory; use it to reach approvals, apps, memory and widgets in the UI; behavior that depends on what a real model says belongs in tests with the faux model.
- **Traces:** the Runner reports pi's own spans (no content, no prompts) to an OTLP/HTTP endpoint when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. To see what the preview's agents did, set it to `http://localhost:4318`, run an OTLP backend there, such as Jaeger, and restart the preview. See Traces in `docs/reference.md` and "Traces and Langfuse" in `docs/operations.md`; `deploy/langfuse` self-hosts Langfuse, which `scripts/langfuse-smoke.mjs` qualifies.
- **Passkey screens:** to test the real WebAuthn flow, start Chrome with `--remote-debugging-port=9222`, run `node scripts/virtual-authenticator.mjs 9222` beside it, and drive that Chrome with `agent-browser --cdp 9222`.

For UI changes, follow `web/DESIGN.md`. Sign in with `agent-browser` through the portal link or `http://localhost:8787/__dev/sign-in/ada`, set the viewport to 2x (`agent-browser set viewport 1280 800 2`), and inspect screenshots of every state you changed. `.agents/setup` installs Inter so screenshots look right.

`docs/deployments/` is private and not in the repository. A deployment's own settings are variables in its `.env` (`deploy/compose/env.example`), read by `packages/server/src/deployment.ts` and `loadProcessConfig` (`@pim/contracts/platform`); the server tests set theirs in `packages/server/vitest.config.ts` and its test stack, and the preview in `scripts/dev/preview.mjs`. Don't run the Compose stack in an orb: use the preview.

## Code and docs

- Code in `packages/` and `services/computer/` uses tabs; `web/` uses 2 spaces and Biome. Follow each file's style.
- In code the older names remain: an app is still an artifact (`packages/app/src/apps.ts`, `/api/artifacts`) and a connector is still an app (`DirectoryApp`, `/api/app-directory`). Renaming the code and the API is a later change.
- Comments and docs are plain prose about what something is for, in full sentences, as in `packages/server/src/roles.ts` and `docs/`. Update the README or `docs/` when behavior they describe changes. Plans, proposals, design history and implementation handoffs belong in the [Pim Notion design page](https://www.notion.so/41beb0d9a8ce8155b3dcd428be73dd30), not in this repository. Do not open documentation-only PRs. Keep repository documentation focused on current usage, setup, operations and contributor instructions; update it alongside behavior changes.
- A tool with effects outside the conversation asks first: list its action in `NEEDS_APPROVAL` (`packages/app/src/authz.ts`) and use `askFirst` (`packages/server/src/tool-approval.ts`), so it runs only after approval. Tools are defined as the other `*-tools.ts` files in `packages/server/src/` do and registered in `agent-host.ts` (`docs/extensions.md`).
- A new migration takes the lowest unused number of its package's band (`ls packages/<package>/migrations` first), and is additive and compatible with the previous release (`docs/operations.md`, "Installing and updating").
- Commit messages are one short sentence in the imperative about what changes for people, such as "Let agents rename themselves and other agents through chat".
