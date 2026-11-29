# hostopsd

The host half of host operations: a small daemon on the machine that runs a Pim stack on Docker
Compose ([`deploy/compose`](../../deploy/compose)). It runs the operations the admin's agent queues
in Pim: deploying, rolling back and updating the stack, restarting a service, reading logs and stats.
The stack's containers cannot run git or `docker compose` on the host, so those need a process on
it. hostopsd dials out to Pim; nothing listens for it. Plain Node 22 ESM, no dependencies. (The
directory is named `sandbox-manager/` for the sandbox manager it once belonged to, which OpenShell
replaced; an installed unit points at this path, so it stays.)

It looks after one stack: `HOSTOPSD_STACK=compose` is required, and a host still set up for the
source-built sandbox manager stack, which was removed, stops with a message that says so.

## Install

Run the installer as root from the Pim checkout, with the stack's `.env` holding
`PIM_HOSTOPS_ENROLL_TOKEN` (else `PIM_CODING_MANAGER_TOKEN`):

```sh
sudo sandbox-manager/hostopsd/install.sh --url https://pim.example.com
```

**The credential** is not pasted from anywhere. `install.sh` enrolls: it sends `POST
/api/hostops/agent/enroll` with that token and stores the credential Pim returns only in
`/etc/hostopsd/env` (never printed, never on a command line). It enrolls again only when there is no
credential or Pim rejects the installed one (401 on a poll); running it again otherwise keeps the
credential. If the admin revoked hostopsd in Settings, Pim answers 403: the unit is installed but
left stopped, and the installer says so. After re-enabling it in Settings, run the installer again.

`install.sh` also:

- creates the system user `hostopsd` and adds it to the `docker` group (and `systemd-journal`, so
  `logs hostopsd` can read its own journal);
- gives `hostopsd` read and write access to the checkout through ACLs (`setfacl`, package `acl`),
  which new files inherit, and traverse access to the directories above it, and marks the
  checkout a git `safe.directory` for it;
- checks the stack's directory (`--compose-dir`, default `deploy/compose` in the checkout): `pim.sh`
  is there and `hostopsd` can read its `.env`;
- finds the Node.js the unit runs: `--node PATH`, else the invoking user's nvm (root's PATH does
  not see it), else `/usr/local/bin/node`, `/usr/bin/node` or the `/opt/hostopsd/node` an earlier
  run left, and when the host has none at all it installs the official Node.js 22 LTS tarball in
  `/opt/hostopsd`, verifying its SHA256 against `SHASUMS256.txt` from the same download. A node
  under a home directory is copied to the root-owned `/opt/hostopsd/node` (mode 0755) so the
  `hostopsd` user can execute it;
- writes `/etc/hostopsd/env` (mode 0640, `root:hostopsd`) with `HOSTOPSD_STACK=compose` and
  `PIM_COMPOSE_DIR`, and `/etc/hostopsd/installed`, a world-readable note of which installer and
  unit are installed (no secret), installs `/etc/systemd/system/hostopsd.service`, enables and
  restarts it;
- verifies the credential end to end, by reading the daemon's journal for it polling Pim, and
  prints one summary line such as `hostopsd: enrolled with Pim, running and polling https://...`.

Options: `--url`, `--checkout`, `--compose-dir`, `--node`, and `--token-file PATH` (or `-` for
stdin) to install a credential you already have instead of enrolling. To revoke access, revoke it in
Pim: hostopsd then logs that it was rejected and retries every few minutes. `sudo systemctl disable
--now hostopsd` stops it on the host.

hostopsd runs from the checkout (`ExecStart` points at `sandbox-manager/hostopsd/hostopsd.js`), so a
deploy that changes this directory makes it exit after reporting, and systemd starts the new
version. The checkout is left on a detached HEAD after each deploy.

## Configuration

`/etc/hostopsd/env` (systemd passes it as the environment; the process environment wins over the
file when hostopsd is run by hand):

| Variable | Meaning |
| --- | --- |
| `HOSTOPS_URL` | Pim's origin, `https://` (plain `http://` only for localhost) |
| `HOSTOPS_TOKEN` | hostopsd's own credential, revocable in Pim |
| `HOSTOPSD_STACK` | `compose`, required |
| `PIM_CHECKOUT` | The checkout |
| `PIM_COMPOSE_DIR` | Where `pim.sh` and the stack's `.env` are; default `$PIM_CHECKOUT/deploy/compose` |
| `NODE_BIN` | The Node.js the unit runs |
| `HOSTOPSD_STATE_FILE` | Default `/var/lib/hostopsd/state.json` |

`HOSTOPSD_HEALTH_TIMEOUT_MS` (120000), `HOSTOPSD_HEALTH_INTERVAL_MS` (2000),
`HOSTOPSD_BACKOFF_MIN_MS` (1000), `HOSTOPSD_BACKOFF_MAX_MS` (60000) and
`HOSTOPSD_UNAUTHORIZED_RETRY_MS` (300000) tune timing; the tests shorten them.

## Protocol

- **Poll:** `POST $HOSTOPS_URL/api/hostops/agent/poll` with `Authorization: Bearer $HOSTOPS_TOKEN`
  and `{agentVersion, commit, waitMs: 25000}` (`commit` is the checkout's full HEAD). 200 is
  `{op: {id, name, args, deadlineMs}}`, 204 is nothing to do. Errors back off exponentially with
  jitter up to a minute; a 401 is logged as a rejected (possibly revoked) credential and retried
  every 2.5 to 5 minutes.
- **Result:** `POST /api/hostops/agent/result` with `{id, ok, state, summary, data}`: `state` is
  `succeeded`, `failed` or `rolled_back`, `summary` at most 2000 characters, `data` an object of at
  most 64 KB. The result is written to the state file before it is sent and retried until Pim
  answers 2xx, so a crash does not lose it; no new op is taken while one is pending. A 400, 404,
  409, 410, 413 or 422 drops it (Pim will never take it).
- An op whose `deadlineMs` (milliseconds since the epoch) has passed when it arrives fails without
  running.

## Operations

Every op is validated again here ([`validate.js`](validate.js)); an unknown op, a missing or
malformed argument or any extra argument fails it before anything runs.

| Op | Args | What it does |
| --- | --- | --- |
| `stats` | none | CPUs, load, memory, swap, free disk of `/` and of Docker's data root, `docker system df`, containers and their states, the stack's services (`pim.sh ps`), the checkout's commit, uptimes, hostopsd's version |
| `deploy` | `ref?` (`^[A-Za-z0-9._/-]{1,100}$`, default `origin/main`) | `git fetch origin`, resolves `ref`, requires a fast-forward from the current commit unless `ref` is a commit hash, checks it out detached, builds `deploy/Dockerfile.v2` as the `.env`'s `PIM_IMAGE` and `deploy/Dockerfile.web` as its `PIM_WEB_IMAGE` (both required; `PIM_WEB_IMAGE` must be a tag to build, not a digest, so the backend is never deployed without the interface of the same commit), runs `pim.sh up -d --wait`, and goes back to the previous commit when a build or the wait fails (`rolled_back`) |
| `rollback` | `commit` (7 to 40 hex) | The same for a commit that is an ancestor of HEAD or one an earlier deploy recorded; no second rollback when it fails |
| `update` | `tag?` (an image tag) | `pim.sh update [tag]`: pulls the channel's image, backs up, pins it in `.env` and recreates the stack, going back to the previous image when it does not come up healthy |
| `restart` | `service`: one of `COMPOSE_SERVICES` in `validate.js`, or `hostopsd` | `pim.sh restart <service>`; `hostopsd` exits after reporting and systemd restarts it |
| `logs` | `service` as above, `lines?` 1 to 500 (200) | `pim.sh logs --no-color --tail N <service>`, or `journalctl -u hostopsd -n N`; redacted, last 60 KB |
| `exec` | `command` (1 to 2000 characters), `timeoutSeconds?` 1 to 300 (60), `maxOutputBytes?` 1 to 65536 (the most) | `/bin/sh -c <command>` as hostopsd's own user, in its home directory, with only `PATH`, `HOME` and `LANG`; no stdin, no terminal, no sudo. Stdout and stderr together, redacted, cut to the last `maxOutputBytes`; the timeout kills the whole process group |

The stack is healthy when `pim.sh ps` lists services and every one is running and, where it has a
health check, healthy. Replacing the OpenShell gateway (a deploy recreates it) interrupts the
commands running in sandboxes; the files and sessions stay, and the next turn resumes.

**Lock and crash recovery.** One op runs at a time. A deploy or rollback is recorded in the state
file (`deploy`: kind, op id, previous and target commit, status, pid) before the checkout changes,
and that record is the deploy lock: while it is there no other deploy or rollback starts. When
hostopsd starts and finds one (it crashed or was stopped mid-deploy), a checkout at the target is
brought up again (the stack does not say which commit it runs): if it comes up healthy the op
succeeded; otherwise a deploy goes back to the previous commit (a rollback is only reported as
failed); a checkout still at the previous commit is only checked. The result is reported under the
op's id. Successful deploys are kept in `deploys` (the last 50), which `rollback` accepts.

## Security

- **The docker group is root-equivalent.** Anyone who can talk to the Docker socket can start a
  privileged container that mounts the host's root filesystem. hostopsd runs as its own user in
  that group, so it is effectively root on the host. What limits it is the allowlist above, the
  argument checks, and a credential Pim can revoke. It runs no shell: every command is a fixed
  argv array through `spawn` without a shell, from a fixed directory, with a timeout that kills
  its process group. The one exception is `exec`, which runs the one command the person approved
  in Pim, through `/bin/sh -c`; with the docker group above, that command can do anything root
  can, so Pim asks the person for every one. It never runs as root, and its command is kept out
  of this daemon's log. Refs and commits go to git as single arguments and cannot start with `-`.
- The token is never logged or passed to the commands hostopsd runs; `pim.sh` and `docker compose`
  get only `PATH`, `HOME` and the stack's own `.env`. Log output and command errors
  in results are redacted: known secret values, `Bearer ...`, runs of 32 or more hex characters
  and base64-looking runs of 32 or more characters (with a digit and 16 characters without a
  separator, so paths and container names stay readable).
- The unit sets `NoNewPrivileges`, `ProtectSystem=full`, `PrivateTmp` and the kernel protections;
  it cannot protect `/home`, where the checkout usually is.
- The checkout's `origin` must be fetchable by `hostopsd` without credentials (the repository is
  public over https); the installer warns when it is not.

## Tests

`node --test` here (or in `sandbox-manager/`, which includes these). `test/install.test.js` runs
`install.sh` with fake `curl`, `systemctl` and friends on `PATH`. The rest run the daemon against a
fake Pim, with a real git repository cloned from a local origin and wrappers for git (which log and
then run the real git), docker, journalctl and the stack's `pim.sh` (see `support/`). No Docker or
systemd needed.
