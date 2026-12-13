# Pim on Cloudflare Workers

`@pim/worker` runs Pim's backend natively in `workerd`: the Gate's fetch API, the Live
and Outpost WebSockets as hibernating Durable Objects, and the idle-quiet maintenance
and runner loops as Durable Object alarms — over PostgreSQL (a Neon `-pooler` URL or
Hyperdrive) and R2 (or any S3-compatible store). It reuses the Web-standard seams of
`@pim/app`, `@pim/live` and `@pim/server`; the Node Compose and Quickstart deployments
are unchanged.

## Pieces

- `src/index.ts` — the Worker entry: the fetch handler plus the Durable Object classes.
- `src/fetch.ts` — routing: `/healthz` and `/readyz` before anything else, then the
  ingress secret (`PIM_INGRESS_SECRET`, the header the proxy sets) when one is
  configured. Live (`/live`, `/api/ws`) and Outpost (`/api/computer/connect`,
  `/api/outpost/connect`) WebSocket upgrades go straight to `LiveRelayDO`;
  `/snapshot/...` reads answer from the Live hub; everything else is the Gate
  (`createFetchGate`). A successful mutating request wakes the Runner and Maintenance
  objects through `waitUntil`, after its writes have committed.
- `src/do/live-relay.ts` — `LiveRelayDO`: one hibernating object holding every Live
  browser socket and Outpost socket (`ctx.acceptWebSocket`, so idle sockets cost no
  compute). What a wake must rebuild — the Live principal, an Outpost's token — is
  sealed in its storage under the socket's tag. Internal endpoints (`/internal/pulse`,
  `/internal/notice`, `/internal/revoke`, `/internal/say`, `/internal/status`) are how
  the other isolates publish into its hub.
- `src/do/maintenance.ts` — `MaintenanceDO`: an exact-deadline alarm computed by
  `@pim/app`'s `nextMaintenanceDueAt` (the same computation the Node role's timer
  uses), a pass of the portable sweeps when it fires, and a `/wake` endpoint to
  reschedule when a schedule or trigger changes. Nothing polls.
- `src/do/runner.ts` — `RunnerDO`: woken on command admission or by maintenance, it
  drains the projector, the command relay, the runtime Runner (when a harness is
  supplied) and the task settler to idle, bridges live hints to `LiveRelayDO`, arms an
  alarm only while work remains, and closes its database connections so Neon can
  suspend.
- `src/r2-objects.ts` — `R2ObjectStore`, `ObjectStore` over the `OBJECTS` R2 binding.
  Without the binding, `PIM_S3_*` selects `S3ObjectStore`, so a self-hosted `workerd`
  against MinIO or SeaweedFS behaves identically.
- `src/codemode.ts` — QuickJS for workerd: Wrangler compiles `quickjs.wasm` ahead of
  time (Workers cannot compile WebAssembly from bytes at runtime) and the sandbox runs
  inline. `@pim/server`'s engine accepts the same compiled module through its `wasm`
  option; on Node it keeps its worker-thread default.
- `src/env.ts` — bindings and variables: `DB` (Hyperdrive) or `PIM_DATABASE_URL`,
  `OBJECTS` (R2) or `PIM_S3_*`, `PIM_PUBLIC_URL`, `PIM_INGRESS_SECRET`, and the
  `PIM_KEK_*` keys. Pools are small (`max: 4`, idle connections close after five
  seconds) and a drained object closes them before it sleeps.

## Running

```sh
pnpm --filter @pim/worker dev            # wrangler dev, locally in workerd
pnpm --filter @pim/worker deploy:dry-run # the bundle proof: wrangler deploy --dry-run
pnpm --filter @pim/worker test           # unit tests, the bundle build, and Miniflare
```

Before a real deploy, replace the placeholder Hyperdrive id in `wrangler.jsonc` (or
remove the block and set `PIM_DATABASE_URL` to the Neon pooler URL as a secret), set
`PIM_PUBLIC_URL`, and create the R2 bucket. The database must already be migrated;
the Worker does not run migrations.

## Not yet in workerd

- The agent harness (model providers, tools, coding sandboxes) and Forge's assembly:
  Forge's wakes and costs, the update check, and the watch renewals stay with the Node
  maintenance role, and `RunnerDO` moves commands to the runtime's inbox without
  supplying a harness (`createRunner` is where it plugs in).
- Compat routes that need them: the model and boot screens, connector screens and the
  app bridge, the admin screens, computer files and host operations, and diagnostics
  (`src/compat.ts` lists what is served). Their paths answer 404 here.
- The desktop-screen and browser-takeover sockets (`/api/computer/screen`,
  `/api/browser/live`), which the Node Gate bridges in-process.
- Presigned object URLs from an R2 binding (presigning needs the S3 API; set
  `PIM_S3_*` for those).
