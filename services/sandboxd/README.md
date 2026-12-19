# sandboxd

A standalone Rust sidecar that embeds [psychoscript](https://github.com/anomalyco/psychoscript)
(pinned by git rev `48cdcf4` in `Cargo.toml`; the crate lives in `rust/crates/psychoscript`
in that repo and Cargo resolves it from the rev directly) and serves it over WebSocket:
stateless execution with bidirectional host-tool callbacks, persistent REPL sessions whose
top-level state survives across turns, and snapshot save/restore for sessions that outlive
this process's memory.

It exists because psychoscript in Rust (128 MiB heap cap) measured on an M1 Mac at 0.03 ms
p50 startup/simple tool calls against QuickJS-WASM's 10.42 ms, 4× faster on 5k-row JSON
analysis, and 0.16–0.39 ms per query across 5-turn iterative REPL work (~600 KB snapshots).
Deployments that want a horizontally scalable sandbox run this sidecar and point Pim at it
with `PIM_SANDBOXD_URL` (see `packages/server/src/codemode/sandboxd-client.ts`); without
that variable Pim keeps using its in-process QuickJS sandbox.

## Running

```sh
cargo run --release            # needs the pinned Rust 1.99.1 toolchain (rust-toolchain.toml)
PIM_SANDBOXD_SECRET=... PIM_SANDBOXD_BIND=0.0.0.0:8080 sandboxd
docker build -f deploy/Dockerfile.sandboxd -t pim-sandboxd:0.1.0 .
```

`sandboxd --healthcheck` probes its own `GET /healthz` on loopback at the configured
bind's port and exits 0 only on a 200 answer; it is the container healthcheck (the slim
runtime image has no curl or wget).

Environment: `PIM_SANDBOXD_BIND` (or `PORT`), `PIM_SANDBOXD_SECRET`,
`PIM_SANDBOXD_MAX_HEAP_BYTES` (default 64 MiB, hard ceiling 128 MiB),
`PIM_SANDBOXD_SLICE_MS` (500), `PIM_SANDBOXD_TIMEOUT_MS` (30000; an active-execution budget —
thread CPU time, so time waiting on host calls such as a human approval is not charged to it,
up to Psychoscript's ten-times backstop on waits),
`PIM_SANDBOXD_MAX_OUTPUT_BYTES`, `PIM_SANDBOXD_MAX_SOURCE_BYTES`,
`PIM_SANDBOXD_MAX_CONCURRENT_EXECUTIONS` (32), `PIM_SANDBOXD_MAX_SESSIONS` (256),
`PIM_SANDBOXD_SESSION_IDLE_TTL_SECS` (600). Requests authenticate with
`Authorization: Bearer <secret>` or the `x-pim-sandboxd-secret` header (the `secret` query
parameter is also accepted on the WebSocket upgrade for clients that cannot send headers);
with no secret configured, no authentication is required.

## Protocol

One WebSocket at `/v1/ws` carries multiplexed JSON frames. Requests are
`{"type":"request","id":…,"op":…}` and answers `{"type":"response","id":…,"ok":true,"result":…}`
(or `ok:false` with `error:{kind,message,code?}`). While a request runs, the script's host
calls arrive as `{"type":"tool_call","requestId":…,"toolCallId":…,"target":"tool"|"global","name":…,"args":…}`;
the client answers `tool_result` (with `value`) or `tool_error` (with `message`, and optional
`name`/`properties` that become the error's name and own properties in the script). Whenever the
VM stalls — every host call it has made is awaiting a reply — it also sends
`{"type":"idle","requestId":…,"issued":…,"settled":…}` with the total calls made and replies
consumed so far, which lets a deterministic host journal a batch of calls before answering any
of them. A client
may send `{"type":"cancel","requestId":…}` to abandon an execution. Idle sessions evicted by
the TTL sweep arrive unsolicited as `session_evicted` frames carrying their snapshot bytes.

Operations:

- `execute` — `{code, typescript?, tools?, globals?, prelude?, store?, startedAt?, seed?, limits?}`.
  Runs one program whose `await tools.<name>(args)` calls (and bare global calls) round-trip
  to the client. Tools are declared as `[{name, jsName?, description?}]` and reach the script
  as `tools.<jsName>` (plus `ALL_TOOLS`); globals as `[{name, spread?}]`. With `prelude: true`
  the script also gets Pim codemode's `text`/`image`/`exit`/`store`/`load` helpers and a
  reporting `console`. Returns `{ok, value, output, logs, warnings, error, stats:{durationMs,
  heapBytes}, storeWrites, limits}`; a script failure is a successful response with
  `ok:false` and an `error` diagnostic.
- `session_create` — `{sessionId?, …execute decls}` → `{sessionId, created, buildHash, limits}`.
  Declared tools/globals are fixed for the session's life.
- `session_eval` — `{sessionId, code, typescript?, limits?}` → the execute result shape plus
  `{sessionId, turns, live}`. Top-level `let`/`const`/`var`/`function`/`class` bindings persist
  across turns (see below); a failed turn is rolled back.
- `session_save` — `{sessionId}` → `{sessionId, snapshotBase64, buildHash, bytes}`.
- `session_restore` — `{sessionId?, snapshotBase64, turns?, …decls, limits?}` → validates the
  snapshot against this build (`SnapshotError`/`snapshot_mismatch` on a build-hash or hosts
  mismatch), then rebuilds the live session from the turn history (the request's `turns`, or
  the retained copy for that session id). Snapshots from another build never resume; clients
  persist the turns alongside the snapshot for exactly this rebuild.
- `session_close` — `{sessionId}` drops the live session (its turn history is retained for a
  later restore in this process).
- `session_info` — `{sessionId}` → `{heapBytes, turns, live, idleMs, buildHash, limits}`.

Ops endpoints: `GET /healthz` (200) and `GET /status` (active/live sessions, active
executions, total heap bytes, uptime, psychoscript build hash; authenticated when a secret
is set).

## Persistent REPL semantics

Psychoscript's durable `Session` keeps its top-level program's state, but each
`eval_module` turn would run in its own module scope. sandboxd therefore accumulates the
transformed turns into one session program (see `src/transform.rs`): top-level declarations
lose their keyword and become assignments to predeclared `var` cells, each turn runs inside
an async arrow so its `return`/`await` behaves like a REPL turn, and a trailing expression
is the turn's value. Because the live state is the session heap, `Session::save` snapshots
it directly. Each new turn rebuilds that program and replays the earlier turns inside it;
host calls made by replayed turns are answered from a memo recorded when they first ran, so
replay never repeats a client-visible side effect (a replay that diverges from the record
drops the stale tail and goes live).

Known divergences from a native cell-based REPL: `const` bindings can be reassigned,
earlier closures observe a later redeclaration (one shared cell, not a fresh cell per
turn), and a function cannot be called above its declaration point within the same turn.
`undefined` results cross the boundary as `null`, as psychoscript's `Data` has no undefined.

## Limits

Every execution and turn runs under `Limits` resolved from the request clamped to the
server ceilings: `maxHeapBytes` (default 64 MiB, max 128 MiB), `sliceMs` (500),
`timeoutMs` (30000), `maxOutputBytes`, and `maxSourceBytes`. Concurrent executions and live
sessions are bounded (`PIM_SANDBOXD_MAX_CONCURRENT_EXECUTIONS`, `PIM_SANDBOXD_MAX_SESSIONS`);
idle sessions past the TTL are evicted (their owner connection receives the snapshot), and
the map evicts least-recently-used sessions when full.
