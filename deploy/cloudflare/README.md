# Deploying Pim on Cloudflare Workers, Neon and R2

This is the operator's path from a checkout to a live deployment on Cloudflare Workers:
one Worker (`packages/worker`) holding the Gate's fetch API and four Durable Objects
(`LiveRelayDO`, `MaintenanceDO`, `RunnerDO`, `SandboxdContainerDO`, `ConversationFamilyDO`,
which keeps every new chat, and `UserIndexDO`), PostgreSQL on Neon reached over its pooled
endpoint, objects in an R2 bucket, and the static web app (`web/`) served as Cloudflare
Assets or from a Pages project. It is a playbook, not automation: every step is run by
hand, nothing here touches a live deployment, and the Node Compose and Quickstart
deployments remain fully supported alternatives (`docs/operations.md`).

The Worker bundle is proven before it reaches anyone's account: the `Workerd smoke` CI
job builds it exactly as a deploy would and runs it in real workerd (Miniflare) against
a real migrated PostgreSQL 17 and MinIO, through probes, ingress and auth, an object
round-trip, a chat turn whose codemode tool runs on the sandboxd sidecar, a Live projection over
a real WebSocket, an Outpost reconnect, and a maintenance alarm firing on its deadline
(`packages/worker/test/workerd-e2e.test.ts`). A clean local rehearsal of the same suite
needs only a PostgreSQL catalogue and, optionally, an S3 endpoint:

```sh
PIM_WORKERD_E2E_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres \
PIM_S3_ENDPOINT=http://127.0.0.1:9000 PIM_S3_ACCESS_KEY=... PIM_S3_SECRET_KEY=... \
pnpm --filter @pim/worker exec vitest run test/workerd-e2e.test.ts
```

Codemode scripts and a chat's interactive REPL run on the sandboxd sidecar
(`services/sandboxd`). By default this deployment is self-contained on Cloudflare: the
`SANDBOXD` binding routes each owner's traffic to their `SandboxdContainerDO` shard
(`sandboxd:<ownerId>`), a Cloudflare Container running the sidecar image built from
`deploy/Dockerfile.sandboxd` — airgapped (`enableInternet: false`), `basic` sized
(1/4 vCPU, 1 GiB RAM, 4 GB disk), and asleep after five idle minutes, so an unused
deployment runs no container. No external container host is required. To run sandboxd
elsewhere instead, delete the `SANDBOXD` binding and the `containers` block and set
`PIM_SANDBOXD_URL` (and `PIM_SANDBOXD_SECRET`) as in step 5; the Worker then dials that
sidecar directly, as the Node deployment does.

## Before you start

You need a Cloudflare account with Workers Paid (the bundle is about 13 MiB raw /
2.6 MiB gzip, inside the Paid limits with room to spare), a Neon project, `wrangler`
(commands below run it through `pnpm --filter @pim/worker exec wrangler ...` from
`packages/worker`), `psql`, and an S3 CLI (`aws` or `rclone`) for the object sync. Keep
the deployment's secrets with its backups, as with any other Pim deployment: the key
ring below seals people's provider keys and connector credentials, and losing it makes
them unreadable.

Two facts about the Worker shape everything below:

- Postgres is reached with `pg` over Neon's `-pooler` endpoint (transaction pooling),
  or a Hyperdrive connection string bound as `DB`. A client connection is not reused
  after its transaction in workerd (a reused client's next `BEGIN` never answers), so
  the Worker opens a fresh connection per checkout and the pooler absorbs that; pools
  still close entirely when a Durable Object goes quiet, so Neon can suspend.
- There is no filesystem or host daemon in workerd (codemode's sidecar runs beside it
  as a Cloudflare Container, as above). What needs them stays out:
  Forge's coding sandboxes (the coding tools answer that they cannot run here),
  host-operations tools, and the desktop-screen and browser-takeover sockets. The
  compat routes that need them answer 404 (`packages/worker/README.md` lists what is
  served). Paired Outposts (`pim-computer` on a person's own machine) work as they do
  anywhere: they connect out to the Worker over a WebSocket.

## 1. Provision the pieces

Create, in your Cloudflare account: the R2 bucket `pim-objects`
(`wrangler r2 bucket create pim-objects`), the search export's queue
(`wrangler queues create pim-search`), and, only if you use Hyperdrive instead of
`PIM_DATABASE_URL`, a Hyperdrive config pointing at the Neon **direct** endpoint.
Create the Neon project and database (the direct endpoint is
`ep-<id>.<region>.aws.neon.tech:5432/neondb`; the pooled endpoint inserts `-pooler` in
the host). Note the owner login's password (`neondb_owner` on Neon) for step 2.

## 2. Prepare and migrate the database

Create the process roles and the one login the Worker uses, as the database's owner
login (Neon's `neondb_owner`, never a superuser), exactly as the external-persistence
Quickstart does (`docs/operations.md`, "External persistence"):

```sh
cd deploy/quickstart
PIM_MIGRATOR_DB_PASSWORD=... PIM_ALL_DB_PASSWORD=... \
EXTERNAL_PG_ADMIN_URL='postgres://neondb_owner:...@<direct-host>:5432/neondb?sslmode=require' \
sh bootstrap-external-pg.sh   # idempotent; safe to re-run
```

`bootstrap-external-pg.sh` creates the five process roles, `pim_migrator`, and
`pim_all_login` (a member of all five) if absent, and asserts the grants. The Worker
runs Gate, Runner and Maintenance from one isolate over one URL, so it connects as
`pim_all_login` — the same login the Quickstart's all-in-one process uses.

Then migrate, once, from a checkout, as `pim_migrator` on the **direct** endpoint (the
migrator takes session-level advisory locks, which transaction pooling cannot carry):

```sh
PIM_DATABASE_URL='postgres://pim_migrator:...@<direct-host>:5432/neondb?sslmode=require' \
pnpm --filter @pim/server exec node --import tsx src/main.ts migrate
```

If this deployment replaces an existing one, restore its dump into the Neon database
first (as the owner login, `pg_restore` into the empty database), and only then run the
migrate above: migrations are additive and compatible with the previous release. The
Worker itself never runs migrations; a migrated-but-empty database and a restored one
are both correct starting points.

## 3. Sync the objects to R2

Every object a person uploaded, every workspace file behind `/workspace`, and every
codemode spill lives in one bucket under keys prefixed by owner. Point the bucket at
`pim-objects` and copy the existing deployment's objects across with an S3 CLI against
R2's S3 endpoint (`https://<account-id>.r2.cloudflarestorage.com`), for example:

```sh
aws s3 sync s3://<old-bucket> s3://pim-objects \
  --endpoint-url https://<account-id>.r2.cloudflarestorage.com
# or, from a local object directory:
aws s3 sync ./objects s3://pim-objects \
  --endpoint-url https://<account-id>.r2.cloudflarestorage.com
```

Sync without `--delete`, then check the object counts match before going further. For
a fresh deployment there is nothing to copy; the bucket just needs to exist.

## 4. Configure and deploy the Worker

Copy the example configuration into place and fill in your identifiers:

```sh
cp deploy/cloudflare/wrangler.example.jsonc packages/worker/wrangler.jsonc
```

Set `PIM_PUBLIC_URL` to the exact public `https://` origin people will open (session
cookies and passkey relying parties derive from it), replace the Hyperdrive id or
delete that block when using `PIM_DATABASE_URL` instead (step 5), and uncomment the
`assets` block if the web app is served from this Worker (step 6). Then prove the
bundle and deploy it:

```sh
pnpm --filter @pim/worker deploy:dry-run   # wrangler deploy --dry-run: report the size
pnpm --filter @pim/worker exec wrangler deploy
```

`wrangler deploy` creates the Durable Object classes on first deploy (the `v1`
migration in the configuration; `v2` adds `SandboxdContainerDO`, `v3` and `v4` the
conversation family and search index classes), binds the R2 bucket and the queue,
and builds and pushes the sandboxd container image — that build needs a Docker daemon
on the machine running Wrangler (or a Docker-compatible CLI via `WRANGLER_DOCKER_BIN`).
The `deploy:dry-run` proof above passes `--containers-rollout none` so it needs no
Docker: Wrangler 4.173.1 otherwise builds the image even for a dry run. Point the deployment's custom
domain (for example `pim.example.com`) at the Worker in the Cloudflare dashboard, and
confirm `PIM_PUBLIC_URL` is that same origin.

**Rolling back.** Chats made since this Worker keeps new chats in family objects live only there. A Worker without
that routing leaves their commands queued and shows no transcript, so roll forward instead (`packages/worker/README.md`,
"Conversation families").

## 5. Set the secrets

Secrets go in with `wrangler secret put <name>` from `packages/worker`, never into
`wrangler.jsonc`:

| Secret | Value |
| --- | --- |
| `PIM_DATABASE_URL` | Neon's **pooled** endpoint as `pim_all_login`, with `?sslmode=require`. Omit it only when Hyperdrive is bound as `DB`. |
| `PIM_SANDBOXD_URL`, `PIM_SANDBOXD_SECRET` | Only when codemode runs on an external sidecar (the `SANDBOXD` binding and `containers` block deleted). With the self-contained Cloudflare Containers path, leave both unset. |
| `PIM_KEK_k1` | The deployment's sealed-key material: 32 random bytes, base64 (`openssl rand -base64 32`). **When replacing an existing deployment, this must be the same key as the old deployment's** — sealed provider keys and connector credentials open only under it. |
| `PIM_KEK_CURRENT` | `k1` (a plain var is fine; it is not secret). |
| `PIM_INGRESS_SECRET` | Only when a proxy that injects the `x-pim-ingress-secret` header fronts the Worker (next section); otherwise leave it unset. |
| `PIM_AI_GATEWAY_URL`, `PIM_AI_GATEWAY_KEY`, `PIM_AI_GATEWAY_MODELS`, `PIM_DEFAULT_MODEL` | The deployment's model gateway and default model, as in `deploy/compose/env.example`. People's own providers are set in Settings and need no secret here. |
| `PIM_S3_ENDPOINT`, `PIM_S3_BUCKET`, `PIM_S3_REGION`, `PIM_S3_ACCESS_KEY`, `PIM_S3_SECRET_KEY` | Only when objects must also be reachable through the S3 API (presigned URLs need it; an R2 binding alone cannot presign). With these set and no R2 binding, the Worker uses S3 instead, as in the MinIO conformance run. |

Generate each secret value once and keep it with the deployment's backups, as with
`.env` in the Quickstart.

**The ingress secret.** The Node deployment's proxy (Caddy) sets
`x-pim-ingress-secret` on every request, and the Worker refuses everything else when
`PIM_INGRESS_SECRET` is set — including the WebSocket upgrades a browser makes, which
cannot set headers. Behind Cloudflare there are two honest shapes: leave the secret
unset and let the Worker's own session/token auth (plus Cloudflare's edge protections)
guard the public origin, or front the Worker with a small proxy that injects the
header, as Caddy does for the Node stack. Never set the secret on a directly public
Worker: browsers would lock everyone out.

## 6. Serve the web app

Build the web app and serve `web/dist` either from this Worker (the `assets` block in
step 4, with `not_found_handling: "single-page-application"` so client routes fall
through to the app while API paths reach the Worker) or from a separate Cloudflare
Pages project pointed at the same output. The two must be the same public origin for
cookies and passkeys to line up with `PIM_PUBLIC_URL`; if Pages uses its own origin,
put the Worker on that origin's API paths through a route instead of inventing a
second origin.

## 7. Re-point paired Outposts

A paired Outpost (`pim-computer`, for example on an M1 Mac) connects out to the Gate;
nothing on that machine changes except where it connects. Update its `PIM_URL` to the
new public origin and restart it:

```sh
PIM_URL=https://pim.example.com PIM_COMPUTER_TOKEN=pimc_... # its existing token
```

When the database was migrated or restored (step 2), the existing `pimc_` token stays
valid — the computer and token rows moved with the data — so only the URL changes. On
a fresh database, pair the Outpost again from Settings → Computers (or the pairing
flow), and replace the token it runs with. The Outpost then reconnects on its own
retry; confirm it appears connected in Settings before declaring the cutover done.

## 8. Verify, then cut over

```sh
curl https://pim.example.com/healthz   # ok
curl https://pim.example.com/readyz    # ready (PostgreSQL answers through the Worker)
```

On a fresh database, request the one-time admin bootstrap claim link with
POST /auth/setup-link (logged as <origin>/#claim=<code> in wrangler tail), open it
to register the first passkey, then sign in, open a chat and send a message: the reply should stream over Live, and a
`RunnerDO` status read (its `/status` endpoint, with the ingress secret when one is
set) should show the last drain with `runnerWorked: true`. Open an app or a canvas
file to prove the object path, and check the paired Outpost (step 7). Only then move
people's DNS or bookmarks to the new origin.

Rollback is the old deployment, untouched: stop writing to the new one, point the
origin back, and restart the old stack. Keep the old stack stopped but intact until
the new one has carried real use; a database restored again from the old side is a
fresh restore, not a sync back, so decide the direction before people write on both.
