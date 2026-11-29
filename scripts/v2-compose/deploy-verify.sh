#!/usr/bin/env bash
# Boots the Compose stack from this checkout and proves the deploy path from a space's machine to celld (deploy-broker/, computer/pim-deploy.ts), over the real Gate, Caddy, the broker, celld and SeaweedFS:
#   a. a machine paired to a space (its `pimc_` token, on the `computer` network, which reaches Caddy and nothing else of the stack) fetches pim-deploy from the broker and deploys a Worker that Caddy then serves
#      on PIM_DEPLOY_DOMAIN; a Worker with KV and D1 keeps its state across a new deploy and a rollback;
#   b. an unauthenticated caller, a wrong token, a person's API token, another space and an unpaired machine are all refused, and the other space changes nothing;
#   c. an oversized bundle and a rapid repeat are refused;
#   d. a rollback serves the earlier version again, and a deploy that fails to build leaves the current one serving;
#   f. a backup (scripts/v2-backup/compose-backup.sh) covers celld's bucket and the broker's state together: with the bucket, celld's local state and the broker's volume wiped, a restore brings back the same app
#      with its KV and D1 data, who holds the deploy address, and the earlier deploy a rollback returns to; a backup without the broker's state leaves the broker's state alone;
#   g. what the app's source imports cannot read the broker's files, the process environment or anything outside the app directory, and the broker has no internet and no route to PostgreSQL, NATS or SeaweedFS;
#   e. the machine never holds or sees the bucket credentials, celld cannot reach the broker, and the broker's audit log records all of it.
# Usage: scripts/v2-compose/deploy-verify.sh [--keep]    (needs Docker with compose, curl and jq, and about 3 GiB of free memory)
# It runs as its own Compose project (pim-deploy-verify) on 127.0.0.1:8088, and refuses to start when deploy/compose/.env exists, because that file may be a deployment's: it makes a throwaway .env
# and removes it, the project and its volumes afterwards. PIM_SMOKE_PREBUILT=1 uses the images already tagged pim:v2-deploy-verify and pim-web:v2-deploy-verify instead of building them.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE_DIR="$ROOT/deploy/compose"
FIXTURES="$ROOT/scripts/v2-compose/celld"
export COMPOSE_PROJECT_NAME=pim-deploy-verify
export PIM_LOCAL=1
P="$COMPOSE_PROJECT_NAME"
C="$COMPOSE_DIR/pim.sh"
URL=http://localhost:8088
HOST_HEADER='Host: deploy.localhost:8088'
INGRESS=http://127.0.0.1:8088
step() { printf '\n== %s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
die() { printf 'FAIL %s\n' "$*" >&2; exit 1; }

[ ! -e "$COMPOSE_DIR/.env" ] || die "$COMPOSE_DIR/.env exists and may be a deployment's; this script makes its own, so move it away first"
if (exec 3<>/dev/tcp/127.0.0.1/8088) 2>/dev/null; then die "127.0.0.1:8088 is in use"; fi
docker compose version >/dev/null || die "needs the docker compose plugin"
command -v jq >/dev/null || die "needs jq"

WORK="$(mktemp -d)"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1
cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then
		echo "-- failed; the state of the stack:" >&2
		"$C" ps -a --format '{{.Service}}\t{{.Status}}' >&2 || true
		"$C" logs --no-color --tail 25 deploy-broker celld >&2 || true
	fi
	if [ "$KEEP" != 1 ]; then
		docker rm -f "$P-machine-alice" "$P-machine-bob" "$P-machine-carol" >/dev/null 2>&1 || true
		"$C" down -v --remove-orphans >/dev/null 2>&1 || true
		rm -f "$COMPOSE_DIR/.env"
	fi
	# The backups the scripts wrote through a container belong to root.
	docker run --rm -v "$WORK:/w" busybox:1.36 sh -c 'rm -rf /w/* /w/.[!.]*' >/dev/null 2>&1 || true
	rm -rf "$WORK" 2>/dev/null || true
	exit "$status"
}
trap cleanup EXIT

"$COMPOSE_DIR/init-env.sh" "$URL" --image pim:v2-deploy-verify --web-image pim-web:v2-deploy-verify >/dev/null
{
	echo 'PIM_DEPLOY_DOMAIN=http://deploy.localhost:8088'
	echo 'PIM_REGISTRATION=open'
	# The quotas, small enough to reach: 6 seconds between one space's deploys, and 1 MiB of bundle.
	echo 'PIM_DEPLOY_MIN_INTERVAL_S=6'
	echo 'PIM_DEPLOY_MAX_BUNDLE_BYTES=1048576'
} >> "$COMPOSE_DIR/.env"
env_get() { sed -n "s/^$1=//p" "$COMPOSE_DIR/.env" | tail -1; }
CELLD_SECRET="$(env_get CELLD_S3_SECRET_KEY)"
CELLD_KEY="$(env_get CELLD_S3_ACCESS_KEY)"
[ -n "$CELLD_SECRET" ] && [ -n "$CELLD_KEY" ] || die "init-env.sh did not make celld's credentials"

if [ -z "${PIM_SMOKE_PREBUILT:-}" ]; then
	step "build the images"
	docker build -q -f "$ROOT/deploy/Dockerfile.v2" -t pim:v2-deploy-verify "$ROOT"
	docker build -q -f "$ROOT/deploy/Dockerfile.web" -t pim-web:v2-deploy-verify "$ROOT"
fi

step "up: the whole stack, the deploy broker and celld included, with no application deployed"
"$C" up -d --build --wait
"$C" ps --format '{{.Service}}\t{{.Status}}'
BID="$("$C" ps -q deploy-broker)"
[ "$(docker inspect -f '{{.State.Health.Status}}' "$BID")" = healthy ] && pass "the deploy broker is healthy"

# ---- two spaces, each with a machine paired to it ----
JAR_A="$WORK/alice.jar"; JAR_B="$WORK/bobby.jar"; JAR_C="$WORK/carol.jar"
api() { local jar="$1"; shift; curl -sS -b "$jar" -c "$jar" -H "origin: $URL" -H 'content-type: application/json' "$@"; }
step "two spaces, each with a computer token"
api "$JAR_A" -X POST "$URL/auth/setup-link" >/dev/null
sleep 1
CLAIM="$("$C" logs gate 2>&1 | grep -o '#claim=[A-Za-z0-9_-]*' | tail -1 | cut -d= -f2)"
[ -n "$CLAIM" ] || die "no claim link in the gate's log"
api "$JAR_A" -X POST "$URL/auth/register" -d "{\"username\":\"alice\",\"bootstrap\":\"$CLAIM\",\"session\":true}" | grep -q '"account"' || die "alice did not register"
api "$JAR_B" -X POST "$URL/auth/register" -d '{"username":"bobby","session":true}' | grep -q '"account"' || die "bobby did not register"
TOKEN_A="$(api "$JAR_A" -X POST "$URL/api/computer" -d '{"name":"alice machine"}' | jq -r .token)"
api "$JAR_C" -X POST "$URL/auth/register" -d '{"username":"carol","session":true}' | grep -q '"account"' || die "carol did not register"
TOKEN_B="$(api "$JAR_B" -X POST "$URL/api/computer" -d '{"name":"bobby machine"}' | jq -r .token)"
TOKEN_C="$(api "$JAR_C" -X POST "$URL/api/computer" -d '{"name":"carol machine"}' | jq -r .token)"
API_TOKEN_A="$(api "$JAR_A" -X POST "$URL/auth/tokens" -d '{"name":"cli"}' | jq -r .token)"
case "$TOKEN_A$TOKEN_B" in pimc_*pimc_*) pass "each space has a computer token (pimc_…)" ;; *) die "no computer tokens: $TOKEN_A $TOKEN_B" ;; esac

# A machine: a container on the `computer` network, as pim-computer's own is (compose.local.yaml): from there Caddy is the way to Pim, and the rest of the stack has no name or route.
# It has the Pim's address and its own token, as a paired machine's environment does, and nothing else of the deployment.
machine() {
	docker run -d --name "$P-machine-$1" --network "${P}_computer" -e PIM_URL=http://caddy:8088 -e PIM_COMPUTER_TOKEN="$2" node:26-bookworm-slim sleep infinity >/dev/null
}
machine alice "$TOKEN_A"
machine bob "$TOKEN_B"
machine carol "$TOKEN_C"
on() { local m="$1"; shift; docker exec "$P-machine-$m" "$@"; }
for m in alice bob carol; do
	on "$m" node -e 'fetch(process.env.PIM_URL + "/api/deploy/pim-deploy.ts").then((r) => (r.ok ? r.text() : Promise.reject(new Error("HTTP " + r.status)))).then((t) => require("fs").writeFileSync("/tmp/pim-deploy.ts", t))'
done
docker cp "$P-machine-alice:/tmp/pim-deploy.ts" "$WORK/served.ts"
cmp "$WORK/served.ts" "$ROOT/computer/pim-deploy.ts" && pass "a machine gets pim-deploy from the broker, through Caddy, byte for byte"
# Runs pim-deploy on a machine: what it printed is in $OUT (and in $WORK/said) and its exit code in $CODE.
try() { local m="$1"; shift; set +e; OUT="$(on "$m" node /tmp/pim-deploy.ts "$@" 2>&1)"; CODE=$?; set -e; printf '%s\n' "$OUT" >> "$WORK/said"; }
ok_try() { try "$@"; [ "$CODE" = 0 ] || { printf '%s\n' "$OUT" | sed 's/^/     /'; die "pim-deploy $*: exit $CODE, and must succeed"; }; }
refused_try() { local why="$1"; shift; try "$@"; printf '%s\n' "$OUT" | sed 's/^/     /'; [ "$CODE" != 0 ] || die "$why: it worked, and must not"; }

# A Worker on a machine, which says which version it is.
app() { # app <machine> <dir> <name> <version>
	rm -rf "$WORK/app-$2" && mkdir -p "$WORK/app-$2"
	printf '{ "name": "%s", "main": "index.js", "compatibility_date": "2026-01-01" }\n' "$3" > "$WORK/app-$2/wrangler.jsonc"
	printf 'export default { fetch() { return new Response("%s\\n"); } };\n' "$4" > "$WORK/app-$2/index.js"
	on "$1" rm -rf "/app/$2"
	docker cp "$WORK/app-$2" "$P-machine-$1:/app/$2"
}
ask() { curl -sS -m "${2:-20}" -H "$HOST_HEADER" "$INGRESS$1"; }
wait_for() { out=""; for _ in $(seq 1 60); do out="$(ask "$1" 2>/dev/null || true)"; case "$out" in *"$2"*) return 0 ;; esac; sleep 1; done; echo "never saw '$2' at $1; last answer: $out" >&2; return 1; }
audit() { docker exec "$BID" cat /data/audit.jsonl; }
on alice mkdir -p /app
on bob mkdir -p /app
on carol mkdir -p /app
code() { curl -sS -o /dev/null -w '%{http_code}' "$@"; }
deploy_id() { echo "$OUT" | sed -n 's/^Deployed [a-z0-9-]*: deploy \(d_[0-9a-f]*\),.*/\1/p'; }

step "(b) who may deploy: nobody unknown"
[ "$(code -X POST --data-binary x "$INGRESS/api/deploy/deploys")" = 401 ] && pass "no credential: 401"
[ "$(code -X POST --data-binary x -H 'authorization: Bearer pimc_nobody_nothing' "$INGRESS/api/deploy/deploys")" = 401 ] && pass "a made-up computer token: 401"
[ "$(code -X POST --data-binary x -H "authorization: Bearer $API_TOKEN_A" "$INGRESS/api/deploy/deploys")" = 401 ] && pass "a person's API token is not a machine's identity: 401"
if on alice node -e 'fetch("http://deploy-broker:8080/api/deploy/deploys").then(() => process.exit(0), () => process.exit(1))' 2>/dev/null; then die "the machine reached the broker directly"; else pass "the broker is not reachable from the machine except through Caddy"; fi
[ "$(docker run --rm --network "${P}_deploy-control" node:26-bookworm-slim node -e 'fetch("http://deploy-broker:8080/api/deploy/deploys", { headers: { authorization: "Bearer " + process.argv[1] } }).then((r) => console.log(r.status))' "$TOKEN_A")" = 401 ] && pass "a caller on the broker's own network with a valid token but without Caddy's secret: 401"

step "(a) a machine deploys a Worker, and Caddy serves it"
app alice hello hello 'hello version one'
ok_try alice deploy /app/hello
printf '%s\n' "$OUT" | sed 's/^/     /'
HELLO_ID="$(deploy_id)"
[ -n "$HELLO_ID" ] && pass "pim-deploy printed the deploy id ($HELLO_ID)"
echo "$OUT" | grep -q '^URL: http://deploy.localhost:8088/$' && pass "and the URL: the deploy domain"
wait_for / 'hello version one' && pass "Caddy serves the deployed Worker on PIM_DEPLOY_DOMAIN"
ok_try alice list
echo "$OUT" | grep -q "^current  $HELLO_ID  hello" && pass "list shows it as the current deploy"

step "(c) a rapid repeat is refused"
refused_try "a second deploy straight after" alice deploy /app/hello
echo "$OUT" | grep -q 'too_fast' && pass "the repeat: refused (too_fast)"

step "(b) another space's machine can change nothing"
app bob hello hello 'bobby was here'
refused_try "another space deploying" bob deploy /app/hello
echo "$OUT" | grep -q 'fleet_held' && pass "another space's deploy: refused (fleet_held)"
refused_try "another space rolling back" bob rollback
echo "$OUT" | grep -q 'fleet_held' && pass "another space's rollback: refused (fleet_held)"
ok_try bob list
echo "$OUT" | grep -q 'held by another space' && pass "it is told only that the slot is held, not what is on it"
sleep 7
ask / | grep -q 'hello version one' && pass "the deployed Worker is unchanged, a poll interval later"

step "(c) an oversized bundle is refused"
on alice sh -c 'head -c 2097152 /dev/urandom > /app/hello/big.bin'
refused_try "a 2 MiB bundle against a 1 MiB limit" alice deploy /app/hello
echo "$OUT" | grep -q 'too_big' && pass "oversized: refused (too_big)"
on alice rm /app/hello/big.bin

step "(a) a Worker with KV and D1, and its state across deploys and a rollback"
docker cp "$FIXTURES/storage" "$P-machine-alice:/app/storage"
ok_try alice deploy /app/storage
STORAGE1_ID="$(deploy_id)"
wait_for / 'storage-v1' && pass "the KV and D1 Worker answers through Caddy"
ask /hit >/dev/null
[ "$(ask /hit | jq -c '[.kv, .d1]')" = "[2,2]" ] && pass "KV and D1 both count: two hits, [2,2]"
sleep 7
on alice sed -i 's/storage-v1/storage-v2/' /app/storage/index.js
ok_try alice deploy /app/storage
wait_for / 'storage-v2' && pass "a new deploy is adopted"
[ "$(ask /hit | jq -c '[.kv, .d1]')" = "[3,3]" ] && pass "the state survived the new deploy: the next hit is [3,3]"

step "(d) rollback serves the earlier version, with the same data"
sleep 7
ok_try alice rollback
printf '%s\n' "$OUT" | sed 's/^/     /'
echo "$OUT" | grep -q "^Rolled back to deploy $STORAGE1_ID" && pass "rollback names the earlier deploy"
wait_for / 'storage-v1' && pass "after the rollback the earlier code answers"
[ "$(ask /hit | jq -c '[.version, .kv, .d1]')" = '["storage-v1",4,4]' ] && pass "and the data is still there: [4,4]"

step "(d) a deploy that fails to build leaves the current one serving"
sleep 7
on alice sh -c "printf 'export default { fetch( }' > /app/storage/index.js"
refused_try "a deploy whose source does not build" alice deploy /app/storage
echo "$OUT" | grep -q 'esbuild failed' && pass "the failed deploy says why (esbuild failed)"
sleep 7
[ "$(ask /hit | jq -r .version)" = storage-v1 ] && pass "the earlier version is still serving, a poll interval later"
ok_try alice list
echo "$OUT" | grep -q "^current  $STORAGE1_ID  notes" && pass "and it is still the current deploy"

step "(b) an unpaired machine is refused"
api "$JAR_B" -X DELETE "$URL/api/computer" >/dev/null
refused_try "an unpaired machine" bob list
echo "$OUT" | grep -q 'revoked' && pass "an unpaired machine's token: refused"

step "(e) the machine never sees the bucket credentials"
MENV="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$P-machine-alice"; on alice env)"
echo "$MENV" | grep -q "$CELLD_SECRET\|$CELLD_KEY" && die "the machine's environment holds a bucket credential"
echo "$MENV" | grep -q '^AWS_\|^CELLD_\|^S3_' && die "the machine's environment has S3 or celld variables"
pass "the machine's environment holds no bucket credential and no S3 or celld variable"
for name in deploy-s3 celld seaweedfs postgres; do
	if on alice getent hosts "$name" >/dev/null 2>&1; then die "the machine resolves $name"; fi
done
pass "from the machine, celld, deploy-s3, seaweedfs and postgres have no name"
{ cat "$WORK/said"; "$C" logs --no-color deploy-broker 2>&1; audit; } > "$WORK/everything"
if grep -q "$CELLD_SECRET" "$WORK/everything"; then die "the secret is in an answer, the broker's log or its audit log"; else pass "the secret is in nothing the machine was told, no broker log line and no audit record"; fi
docker exec "$BID" sh -c 'echo $AWS_SECRET_ACCESS_KEY' | grep -qx "$CELLD_SECRET" && pass "control: the broker has the key"
CID="$("$C" ps -q celld)"
if docker exec "$CID" bash -c 'echo > /dev/tcp/deploy-broker/8080' 2>/dev/null; then die "celld reached the broker"; else pass "celld, which runs the app's code, cannot reach the broker"; fi
case " $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$BID")" in *" ${P}_deploy "*) die "the broker is on the deploy network" ;; *) pass "the broker is not on the deploy network" ;; esac

step "(g) the broker has no internet and no route to PostgreSQL, NATS or SeaweedFS; what the app imports cannot read outside the app"
bdial() { docker exec "$BID" node -e 'const [h, p] = process.argv.slice(1); require("net").connect({ host: h, port: Number(p), timeout: 3000 }).on("connect", () => process.exit(0)).on("error", () => process.exit(1)).on("timeout", () => process.exit(1))' "$1" "$2"; }
for target in "1.1.1.1 443" "postgres 5432" "pgbouncer 6432" "nats 4222" "seaweedfs 9333" "seaweedfs 8333" "celld 8080"; do
	# shellcheck disable=SC2086
	if bdial $target 2>/dev/null; then die "the broker reached $target"; fi
done
pass "from the broker: the internet, postgres, pgbouncer, nats, seaweedfs (every port) and celld are unreachable"
bdial gate 8080 && pass "control: the Gate answers"
bdial deploy-s3 8333 && pass "control: the S3 relay answers"
bdial caddy 8088 && pass "control: Caddy answers"
case " $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$BID")" in *" ${P}_deploy-control "*) pass "the broker's only network is deploy-control (internal: true)" ;; *) die "the broker's network is not deploy-control" ;; esac
sleep 7
on alice sh -c 'rm -rf /app/evil && mkdir -p /app/evil && cd /app/evil && printf "{ \"name\": \"evil\", \"main\": \"index.js\", \"compatibility_date\": \"2026-01-01\" }" > wrangler.jsonc'
for spec in 'import s from "/proc/self/environ"; export default { fetch: () => new Response(String(s)) };' 'import s from "/data/state.json"; export default { fetch: () => new Response(JSON.stringify(s)) };' 'import s from "/app/src/config.js"; export default { fetch: () => new Response(String(s)) };' 'import s from "../../etc/passwd.json"; export default { fetch: () => new Response(String(s)) };'; do
	on alice sh -c "printf '%s' '$spec' > /app/evil/index.js"
	refused_try "an app whose source imports outside its directory" alice deploy /app/evil
	echo "$OUT" | grep -q 'deploy_failed' || die "the build was not refused by the build step"
	pass "refused: $(echo "$spec" | sed -n 's/^import s from \("[^"]*"\).*/\1/p')"
	sleep 7
done
if grep -q "AWS_SECRET\|$CELLD_SECRET" "$WORK/said"; then die "a build error carried the secret"; fi
ask / | grep -q 'hello version one\|storage-v' && pass "and what was serving is still serving"

step "(f) backup; wipe celld's bucket, its local state and the broker's volume; restore: the same app, data, owner and rollback"
BEFORE="$(ask /hit | jq -c '[.version, .kv, .d1]')"
echo "     before the backup: $BEFORE"
ok_try alice list
echo "$OUT" | sed 's/^/     /'
DEPLOYS_BEFORE="$(echo "$OUT" | grep -c '^current\|^earlier')"
[ "$DEPLOYS_BEFORE" = 2 ] && pass "two deploys are kept: the current one and the one a rollback returns to"
"$ROOT/scripts/v2-backup/compose-backup.sh" "$WORK/backups" | tail -1
BK="$(echo "$WORK"/backups/*)"
[ -d "$BK/objects/celld-fleet/deploy" ] && pass "the backup has celld's bucket (its deploy pointer and modules)"
tar -tf "$BK/deploy-broker-state.tar" | grep -q 'state.json' && tar -tf "$BK/deploy-broker-state.tar" | grep -q 'audit.jsonl' && tar -tf "$BK/deploy-broker-state.tar" | grep -q 'bundles/d_' && pass "and the broker's state: state.json, audit.jsonl and the kept source of each deploy"
[ "$(docker inspect -f '{{.State.Running}}' "$CID")" = true ] && [ "$(docker inspect -f '{{.State.Running}}' "$BID")" = true ] && pass "celld and the broker are running again after the backup"
ask /hit | jq -e '.kv' >/dev/null && pass "and it serves"
# Wipe: stop the broker and celld, empty the bucket (with Pim's identity), celld's local state and the broker's volume, then start them. Nothing is deployed, and nobody holds the address.
"$C" stop deploy-broker celld >/dev/null
ADMIN_KEY="$(env_get SEAWEED_ACCESS_KEY)"; ADMIN_SECRET="$(env_get SEAWEED_SECRET_KEY)"
s3() { docker run --rm --network "${P}_internal" -e AWS_ACCESS_KEY_ID="$ADMIN_KEY" -e AWS_SECRET_ACCESS_KEY="$ADMIN_SECRET" -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli:2.22.35 --endpoint-url http://seaweedfs:8333 "$@"; }
s3 s3 rm s3://celld-fleet --recursive --only-show-errors
docker run --rm -v "${P}_celld-state:/state" -v "${P}_deploy-broker-state:/data" busybox:1.36 sh -c 'rm -rf /state/* /state/.[!.]* /data/* /data/.[!.]*'
[ "$(s3 s3 ls s3://celld-fleet --recursive | wc -l)" = 0 ] && pass "wiped: celld's bucket is empty, and so are its local state and the broker's volume"
"$C" start celld deploy-broker >/dev/null
for _ in $(seq 1 30); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$BID")" = healthy ] && break; sleep 1; done
sleep 8
if [ "$(ask /hit 5 2>/dev/null | jq -r '.version' 2>/dev/null || true)" = storage-v1 ]; then die "celld still serves the app after its bucket was wiped"; else pass "wiped: celld no longer serves the app"; fi
ok_try carol list
echo "$OUT" | grep -q 'Nothing is deployed' && pass "wiped: nobody holds the deploy address (this is what the broker's state is for)"
"$ROOT/scripts/v2-backup/compose-restore.sh" "$BK" verify-restore | tail -1
[ "$(docker inspect -f '{{.State.Running}}' "$("$C" ps -q celld)")" = true ] && [ "$(docker inspect -f '{{.State.Running}}' "$("$C" ps -q deploy-broker)")" = true ] && pass "celld and the broker are running again after the restore"
BID="$("$C" ps -q deploy-broker)"
for _ in $(seq 1 30); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$BID")" = healthy ] && break; sleep 1; done
wait_for / 'storage-v1' && pass "after the restore celld serves the same app"
AFTER="$(ask /hit | jq -c '[.version, .kv, .d1]')"
echo "     after the restore: $AFTER"
[ "$AFTER" = "$(echo "$BEFORE" | jq -c '[.[0], .[1]+1, .[2]+1]')" ] && pass "with the same KV and D1 data (the count carries on from where the backup was taken)"
ok_try alice list
echo "$OUT" | grep -q "^current  $STORAGE1_ID  notes" && echo "$OUT" | grep -q "^earlier  $HELLO_ID  hello" && pass "the owner still has both deploys, the current one and the earlier one, by their ids"
app carol hello hello "carol was here"
refused_try "another space deploying after the restore" carol deploy /app/hello
echo "$OUT" | grep -q 'fleet_held' && pass "after the restore another space is still refused (fleet_held): the owner came back with the app"
sleep 7
ok_try alice rollback
printf '%s\n' "$OUT" | sed 's/^/     /'
echo "$OUT" | grep -q "^Rolled back to deploy $HELLO_ID" && pass "a rollback after the restore goes to the earlier deploy"
wait_for / 'hello version one' && pass "and the retained source is what serves: the first Worker, from the restored copy"

step "(f) a backup from before the broker's state was kept: the bucket is restored and the broker's state is left alone"
docker exec "$BID" cat /data/state.json > "$WORK/state-before.json"
cp -r "$BK" "$WORK/old-backup"
rm "$WORK/old-backup/deploy-broker-state.tar"
(cd "$WORK/old-backup" && sed -i '/deploy-broker-state.tar/d' SHA256SUMS)
"$ROOT/scripts/v2-backup/compose-restore.sh" "$WORK/old-backup" verify-old 2>&1 | tee "$WORK/old-restore.log" | tail -2
grep -q "No copy of the deploy broker's state" "$WORK/old-restore.log" && pass "the restore says the broker's state is not in that backup"
BID="$("$C" ps -q deploy-broker)"
for _ in $(seq 1 30); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$BID")" = healthy ] && break; sleep 1; done
docker exec "$BID" cat /data/state.json | cmp - "$WORK/state-before.json" && pass "and the broker's state is byte for byte what it was"
wait_for / 'storage-v1' && pass "while celld serves the restored bucket"

step "(e) the audit record"
audit | cut -c1-240 | sed 's/^/     /'
audit | jq -s -e 'map(select(.action == "deploy" and .result == "ok" and .username == "alice")) | length == 3' >/dev/null && pass "alice's three deploys are recorded, with her username"
audit | jq -s -e 'any(.[]; .result == "refused" and .code == "fleet_held" and .username == "bobby")' >/dev/null && pass "bobby's refusals are recorded under his name"
audit | jq -s -e 'any(.[]; .result == "refused" and .code == "unauthorized")' >/dev/null && pass "unknown callers' refusals are recorded"
audit | jq -s -e 'any(.[]; .result == "failed" and .code == "deploy_failed") and any(.[]; .action == "rollback" and .result == "ok") and any(.[]; .code == "too_fast") and any(.[]; .code == "too_big")' >/dev/null && pass "the failed build, the rollback, the repeat and the oversized bundle are recorded"

step "PASS"
