# @pim/runtime

Pim's portable persistent runtime: pi-durable on PostgreSQL, partitioned by conversation family, with fenced ownership and
a Runner that hosts the partitions. It imports no Cloudflare module and nothing from `src/` or `web/`.

Pinned to `@earendil-works/pi-durable` 1.10.0 plus Pim's patch (`Harness.resumeTask`, `control.suspend` for held tool calls,
the `suspend` retry policy for held failed generations, and queued inputs that carry their content). Everything below is
built on `Harness.open`, `inspect()`, `resume()`, `resumeTask()`, `observeCommits()` and `close()`; Pim does not use pi's
`wake()` or `onWake`.

## What is in it

| Module | What it is for |
|---|---|
| `storage.ts` | `PgPiStorage`: pi's `Storage` implemented directly on PostgreSQL, one instance per partition and fenced owner. `reconcileAmbiguousCommit` answers whether a batch whose `COMMIT` acknowledgement was lost landed. |
| `sqlite-storage.ts` | `SqlitePiStorage`: the same `Storage` on a Durable Object's embedded SQLite, one database per partition. Nothing hosts it yet. |
| `sqlite-outbox.ts` | `readSourcePage`, `readSourceOutbox` and `trimSourceOutbox`: what each SQLite commit wrote, read and dropped in bounded pages. |
| `sqlite-db.ts` | `DurableSqliteStorage`, the part of `ctx.storage` the adapter uses; its tables; records too large for one row. |
| `records.ts` | The storage rules both adapters share: batch checks, paging, document replay. |
| `ids.ts`, `id-allocator.ts` | The owner-wide pi id sequence in PostgreSQL, and `IdAllocator`, which mints from blocks of any `IdSource`. |
| `ownership.ts` | `Steward` and `Lease`: epoch fencing, TTL leases, heartbeat, release with a new-work check, hand-off. |
| `runner.ts` | `Runner` and `ResidentPartition`: claim, host, deliver commands and signals, quiesce, evict, recover, drain. |
| `quiescence.ts` | Decides from `inspect()` and `pi.live` whether a partition needs a process, and until when it may sleep. |
| `signals.ts` | `PartitionInbox`: durable commands and signals; each write wakes the partition in the same transaction. |
| `directory.ts` | `PartitionDirectory`: conversation to partition routing, and the home rule. |
| `splitter.ts` | `planFamilies` and `importLegacySpace`: split a legacy single-SQLite space into families and import it. |
| `admission.ts` | Per-owner and per-provider admission for model calls, with fairness between owners. |
| `durability.ts` | Refuses a server whose `synchronous_commit` is weaker than the declared profile. |
| `external.ts` | `ExternalOperations`: durable records of tool calls with outside effects, reconciled after a crash, not repeated. |
| `migrate.ts`, `migrations/0100-0106` | The `pim_runtime` schema; applied under an advisory lock into the canonical ledger, with names checked against the runtime's band. |

## Contracts

The package implements `@pim/contracts` (`runtime-seam.ts`, `identity.ts`, `db.ts`) directly:

- **Identity.** The tenancy key is `OwnerId` (`owner_id`); `PartitionId` is a UUID. Row-level security compares `owner_id` with
  `public.pim_current_owner_id()`, which `withTenantTransaction` sets with SET LOCAL semantics, so it is safe behind a
  transaction-pooling proxy. Every read is a one-statement transaction for that reason.
- **`PartitionLease`.** `Lease` implements it: `epoch` is a `bigint`, `holderId` names the Runner, and `activationSeq`,
  `dueAt` and `leaseExpiresAt` are filled when the lease is taken. `epochCurrent` is the fence the commit statement applies.
- **`CommandSubmission`.** `PartitionInbox.enqueueCommand` validates and stores it; `commandId` deduplicates a
  resubmission and `piRequestId` is pi's submission request id. The Runner handles every kind: `user_message`,
  `trigger_fire` and `coding_wake` submit input; `approval_decision` and `task_wake` become durable signals;
  `abort` aborts the conversation; `compaction_handoff` resets it with the handoff. A new family's first conversation is
  made by the runtime's own `create_conversation` command, because there is nothing to address yet.
- **`RuntimeOutboxEvent`.** One `runtime_outbox` row per conversation a commit touched, written in the commit's
  transaction, with a gapless `commit_seq` per partition, `projection_version` 1, and the conversation's `public_chat_id`
  (every conversation has one from the commit that creates it; `PgPiStorage.reservePublicChatId` chooses it). Changes to
  session-scope documents belong to no conversation and have no event.
- **`ExternalOperationRecord`.** `ExternalOperations.begin` is idempotent by operation id and idempotency key;
  `transition` enforces the state machine; `recordEarlySignal` stores the early decision and also writes the durable
  signal the owner re-applies; `markInterrupted` runs when a Runner opens a partition.
- **Migrations.** Files are numbered 0100-0199, create only `pim_runtime` tables, and are recorded in
  `public.pim_schema_migrations`. They require `0001_foundation.sql` (schemas, roles, ledger, `pim_current_owner_id()`).
  Tables get the `pim_runtime` role's privileges from the foundation's default privileges.

## Model

- A **partition** is a conversation family: a conversation and every fork of it. One partition is one pi storage, one
  Harness, one mutation line and one lease owner. Unrelated chats, delegated task chats, trigger chats,
  reviews, visits and post-idle continuations are separate partitions, so a person's active threads run concurrently.
- **pi ids are one owner-wide namespace.** A `PartitionId` only says where a record is stored. Ids are minted from
  blocks (default 256) leased from `owner_id_allocators`, so minting touches the shared row once per block, gaps are
  allowed, and ids stay increasing within a partition because an owner's block is dropped when it closes. A commit that
  writes an id above the allocator's mark (an import, an explicit id) raises the mark and drops the block. Everything is
  bounded by `Number.MAX_SAFE_INTEGER`; the last block is short, and then minting fails with "ID space is exhausted".
- **Seq is per partition.** It strictly increases and may have gaps. The import keeps every original commit Seq.
- **Home.** Only a owner's `home` partition holds conversation 1 and the root-attached `optmem.nap`. Three layers keep
  it so: the Runner never calls `Harness.root()` on another partition (the Harness it hands out throws), the storage
  rejects a commit that creates conversation 1 anywhere else, and a trigger on the directory table refuses the row.
  `ROOT_SESSION` routes to home through `PartitionDirectory.routeConversation`.
- **Closure.** A commit is rejected when a fork parent, entry, task, submission or document names a conversation outside
  its partition.
- **Records are stored as the JSON text pi wrote** (`text` columns), so key order survives and strings with lone
  surrogates round-trip, which `json` and `jsonb` refuse. Indexed identities (task and document kinds, document keys,
  request ids) go through `ident()`, an injective encoding that PostgreSQL accepts for any JavaScript string.
- **Session-scope documents** live in the partition that wrote them. The import puts the legacy ones in home. Pim has none.

## Ownership

`Steward.acquire` and `claimNext` bump `partitions.epoch` when the lease is free or expired (database clock only).
`PgPiStorage.openForOwner` checks `(holder_id, epoch, lease_expires_at)` in PostgreSQL before `Harness.open`, which
rewrites `running` tasks to `pending`. Every commit starts with one `UPDATE partitions ... WHERE epoch = $e AND
lease_expires_at > clock_timestamp() RETURNING next_seq - 1`, which is the fence and the Seq at once; a stale owner gets no
row and fails with `OwnershipLost` (a `StorageRejected`, so pi knows nothing committed and the Session is not poisoned).

A `Lease` measures its own deadline on the local monotonic clock from the database's remaining time, minus a safety
margin, so clock skew never extends it. When renewal is refused, or the deadline passes, the lease aborts its signal:
the Harness closes, and model calls (through `admitModels`) and tool invocations are aborted.

## Commit

One transaction: fence and Seq; claim ids in `record_ids`; conversations (and their directory rows); closure check;
entries; tasks; submissions; documents and revisions (copies read the source as committed before the batch); a
`commit_receipts` row; a `runtime_outbox` row listing the changed records; `pg_notify('pim_runtime_outbox')`. The
transaction sets `synchronous_commit` to `on`. The Seq is returned only after `COMMIT` is acknowledged.

A failure before `COMMIT` is sent, or an error answer to `COMMIT`, is a `StorageRejected` (rolled back). A transport
failure after `COMMIT` is sent is `AmbiguousCommit`: pi poisons the Session, the storage refuses further work, and the
Runner closes the Harness, runs `reconcileAmbiguousCommit` (lock the partition row with a timeout; terminate the old
backend if it will not release it; look up the receipt), and reopens on the same lease. A command being delivered is
retried with the same request id, which pi deduplicates, so the batch is neither lost nor applied twice.

## Activation without `wake()`

A partition is claimable unless its owner declared it quiescent with a conditional write on `due_work.activation_seq`.
Everything that gives a partition work (`PartitionInbox.enqueueCommand`, `recordSignal`, hand-off) bumps that sequence in
its own transaction, so `Steward.release` (one statement checking the sequence, the command inbox, the unsettled
signals and the outbox) cannot release a partition work has just reached. A notification (`pim_runtime_wake`) is a hint
only; polling the due-work table is enough.

`assessInspection` treats `suspended` and `blocked` tasks as parked, a `waiting` task as parked when everything it waits
on is, and a running or ready task as parked only when its checkpoint (`until`, `pollAt`) or `pi.live`
(`generation.retry.at`, `deferred.pollAt`) says it sleeps at least `longWaitMs`; that time becomes `due_work.next_due_at`.
A new task kind that sleeps long and does not put its due time in its checkpoint will pin a Runner.

**Early approvals.** Patched pi-durable remembers a `resumeTask` for a task that has not suspended yet only in memory. A
decision is recorded in `durable_signals` first, and the owner calls `resumeTask` for every unsettled signal at every
activation. A signal is settled when `resumeTask` returns `resumed` or `terminal`, or, after `requested`, when the task is
seen to wait and wake (or end). A tool's `beforeTool` hook should read the decision from `PartitionInbox.signalByKey`, so
it gives the same answer after a restart.

## SQLite in a Durable Object

`SqlitePiStorage.open({ storage: ctx.storage, ownerId, partitionId, kind, ids, media?, sourcePolicy?, enqueue? })` holds one partition in
one database, and only for the owner, partition and kind that created it. It behaves as `PgPiStorage` does for batches,
refusals, scans and documents; `sqlite-parity.test.ts` compares the two. It differs where the database does:

- **Ids.** PostgreSQL refuses an id another partition of the owner wrote. One partition's database cannot, so `ids` must be
  the owner's one central sequence (`pgIdSource`, or a remote call to it).
- **Fence.** `open` takes the next epoch in the database, and every commit checks it, so an earlier instance writes nothing.
  There is no lease to expire.
- **Commit.** Pictures go to the object store and explicit ids to the sequence first; then one `transactionSync` writes the
  records, the receipt, the source outbox and the caller's `enqueue`. Receipts are handed to pi after `sync()`.
- **Unconfirmed commits.** If `sync()` fails, the commit is `UnconfirmedCommit` (an `AmbiguousCommit`). One call can write
  several batches, and any first part of them may have landed, so the error and `storage.ambiguousBatches` list each
  batch's id and Seq. After a reopen, ask `reconcileSqliteCommit(storage, batchId)` about each. Go by the id: the Seq of a
  lost batch is given out again.
- **`enqueue(commit, sql)`** is where a caller adds its own rows to the commit's transaction. It must be synchronous.
  Throwing `StorageRejected` refuses the batch; anything else fails the commit.
- **Source outbox.** One `SourceCommit` per Seq, with the records as written, each changed document's whole value after
  that commit and each chat's public id, so a consumer never reads later state.
- **Pages.** `readSourcePage(storage, { after, limit, maxBytes })` returns commits up to 100 (at most 1,000) and 4 MiB of
  stored changes (at most 16 MiB), with the bounds applied, `more` and `oversized`: a first commit larger than the budget
  comes alone, so a reader always moves on. `readSourceOutbox` returns just the commits. A short page is not the end.
- **Trimming.** `trimSourceOutbox(storage, through, { limit, maxBytes })` drops one such page per call, once it is durable
  downstream. Call it until it answers `done`; it resumes where it stopped after a restart.
- **`sourcePolicy`.** The default, `full`, copies a changed document at every commit, so streaming an answer costs the
  square of its length until trimmed. With `progress-markers`, a commit that only streamed more of an answer or of a
  tool's output into `pi.live` has empty `changes` and a `progress` list naming the document and chat. Any commit with an
  entry, task, submission, conversation or other document change (approvals, tool status and the final answer among them)
  is copied in full. pi's own records are the same under both. A marker's value cannot be had from the outbox later: show
  live text from `Storage.document(id, "current")`, and if a run dies mid-answer, the partial reaches the outbox only when
  the reopened Harness writes it as an entry.
- **Size.** A Durable Object refuses a row over 8 MB, so larger records are split into parts.
- **Host.** pi uses `FinalizationRegistry`: the Worker needs compatibility date 2025-05-05 or later.

The media sweeps and account erasure in `@pim/server` find pictures through PostgreSQL entries only, so a host of this
adapter has to delete its partitions' pictures itself.

## Running it

`new Runner({ db, harnessOptions, homeRoot, chatAgent, maxResident, admission, ... })`, then `start()`. Built-in command
kinds: `submit` and `create_conversation`; more through `commands`. `drain(deadlineMs)` stops claiming, releases quiet
partitions atomically, and closes and hands off busy ones with their wake intent. At `maxResident` a resident that needs
no owner is released at once, least recently used first.

## Tests

The tests need PostgreSQL. `test/support/global-setup.ts` starts a throwaway cluster on a free port from the installed
binaries (`scripts/ensure-postgres.sh` installs them), or uses `PIM_V2_PG_URL`. Each file creates its own database.

```sh
pnpm --filter @pim/runtime test
```

The `sqlite-*.test.ts` files run `SqlitePiStorage` on `node:sqlite`, against PostgreSQL, under pi's Harness, and in workerd
(Miniflare).

`conformance.test.ts` runs pi's `registerStorageConformance` (its cases for the pinned version) and the benchmark seeds against
`PgPiStorage`. The rest cover fencing, split brain, lease expiry mid-stream, early signals and crashes, the deactivation
race, ambiguous `COMMIT` (a TCP proxy drops the connection around a real `COMMIT`), the legacy import, eviction, drain,
admission, row-level security and migrations.

## Deployment notes

- Row-level security is a second fence: every query also filters by owner. Connect as a role that is a member of
  `pim_runtime`, not a superuser. `partitions` and `due_work` also admit a transaction that sets `pim.scope` to `all`,
  which is how a Runner claims work across owners.
- Run with `synchronous_commit = on` (and a synchronous standby for failover safety). `Runner.start()` checks it.
- The outbox is written but not pruned or consumed here; consumers keep `(partition_id, last_seq)` in `outbox_consumers`.
- A very large fork tree is one partition; splitting a family is not done here.
