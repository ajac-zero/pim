#!/usr/bin/env bash
# Boots the Compose stack from this checkout and proves the deploy path from a space's machine to celld (services/deploy-broker/, services/computer/pim-deploy.ts), over the real Gate, Caddy, the broker, celld and SeaweedFS:
#   a. a machine paired to a space (its `pimc_` token, on the `computer` network, which reaches Caddy and nothing else of the stack) fetches pim-deploy from the broker and deploys a Worker that Caddy then serves
#      on PIM_DEPLOY_DOMAIN; a Worker with KV and D1 keeps its state across a new deploy and a rollback;
#   b. an unauthenticated caller, a wrong token, a person's API token, another space and an unpaired machine are all refused, and the other space changes nothing;
#   c. an oversized bundle and a rapid repeat are refused;
#   d. a rollback serves the earlier version again, and a deploy that fails to build leaves the current one serving;
#   f. a backup (scripts/backup/compose-backup.sh) covers celld's bucket and the broker's state together: with the bucket, celld's local state and the broker's volume wiped, a restore brings back the same app
#      with its KV and D1 data, who holds the deploy address, and the earlier deploy a rollback returns to; a backup without the broker's state leaves the broker's state alone;
#   g. what the app's source imports cannot read the broker's files, the process environment or anything outside the app directory, and the broker has no internet and no route to PostgreSQL, NATS or SeaweedFS;
#   e. the machine never holds or sees the bucket credentials, celld cannot reach the broker, and the broker's audit log records all of it.
# Usage: scripts/compose/deploy-verify.sh [--keep]    (needs Docker with compose, curl and jq, and about 3 GiB of free memory)
# It runs as its own Compose project (pim-deploy-verify) on 127.0.0.1:8088, and refuses to start when deploy/compose/.env exists, because that file may be a deployment's: it makes a throwaway .env
# and removes it, the project and its volumes afterwards. PIM_SMOKE_PREBUILT=1 uses the images already tagged pim:v2-deploy-verify, pim-web:v2-deploy-verify and pim-sandboxd:v2-deploy-verify instead of building them.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE_DIR="$ROOT/deploy/compose"
FIXTURES="$ROOT/scripts/compose/celld"
export COMPOSE_PROJECT_NAME=pim-deploy-verify
export PIM_LOCAL=1
P="$COMPOSE_PROJECT_NAME"
C="$COMPOSE_DIR/pim.sh"
URL=http://localhost:8088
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

"$COMPOSE_DIR/init-env.sh" "$URL" --image pim:v2-deploy-verify --web-image pim-web:v2-deploy-verify --sandboxd-image pim-sandboxd:v2-deploy-verify >/dev/null
{
	echo 'PIM_DEPLOY_DOMAIN=http://deploy.localhost:8088'
	echo 'PIM_DEPLOY_SITE=http://*.deploy.localhost:8088'
	echo 'PIM_REGISTRATION=open'
	# The quotas, small enough to reach: 6 seconds between one space's deploys of one app, 1 MiB of bundle, 4 apps for a space and 8 in all.
	echo 'PIM_DEPLOY_MIN_INTERVAL_S=6'
	echo 'PIM_DEPLOY_MAX_BUNDLE_BYTES=1048576'
	echo 'PIM_DEPLOY_MAX_APPS_PER_SPACE=4'
	echo 'PIM_DEPLOY_MAX_APPS=8'
	echo 'PIM_DEPLOY_MAX_PER_HOUR=60'
} >> "$COMPOSE_DIR/.env"
env_get() { sed -n "s/^$1=//p" "$COMPOSE_DIR/.env" | tail -1; }
CELLD_SECRET="$(env_get CELLD_S3_SECRET_KEY)"
CELLD_KEY="$(env_get CELLD_S3_ACCESS_KEY)"
[ -n "$CELLD_SECRET" ] && [ -n "$CELLD_KEY" ] || die "init-env.sh did not make celld's credentials"

if [ -z "${PIM_SMOKE_PREBUILT:-}" ]; then
	step "build the images"
	docker build -q -f "$ROOT/deploy/Dockerfile.server" -t pim:v2-deploy-verify "$ROOT"
	docker build -q -f "$ROOT/deploy/Dockerfile.web" -t pim-web:v2-deploy-verify "$ROOT"
	docker build -q -f "$ROOT/deploy/Dockerfile.sandboxd" -t pim-sandboxd:v2-deploy-verify "$ROOT"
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
cmp "$WORK/served.ts" "$ROOT/services/computer/pim-deploy.ts" && pass "a machine gets pim-deploy from the broker, through Caddy, byte for byte"
# Runs pim-deploy on a machine: what it printed is in $OUT (and in $WORK/said) and its exit code in $CODE.
try() { local m="$1"; shift; set +e; OUT="$(on "$m" node /tmp/pim-deploy.ts "$@" 2>&1)"; CODE=$?; set -e; printf '%s\n' "$OUT" >> "$WORK/said"; }
ok_try() { try "$@"; [ "$CODE" = 0 ] || { printf '%s\n' "$OUT" | sed 's/^/     /'; die "pim-deploy $*: exit $CODE, and must succeed"; }; }
refused_try() { local why="$1"; shift; try "$@"; printf '%s\n' "$OUT" | sed 's/^/     /'; [ "$CODE" != 0 ] || die "$why: it worked, and must not"; }

# A dashboard on a machine: the fixture under one name and version.
dash() { # dash <machine> <name> <version>
	rm -rf "$WORK/dash-$2" && cp -r "$FIXTURES/dashboard" "$WORK/dash-$2"
	sed -i "s/__NAME__/$2/g; s/__VERSION__/$3/g" "$WORK/dash-$2/wrangler.jsonc" "$WORK/dash-$2/public/index.html"
	on "$1" rm -rf "/app/$2"
	docker cp "$WORK/dash-$2" "$P-machine-$1:/app/$2"
}
# What an app answers through Caddy, by its own address.
aget() { curl -sS -m "${3:-20}" -H "Host: $1.deploy.localhost:8088" "$INGRESS$2"; }
wait_who() { out=""; for _ in $(seq 1 60); do out="$(aget "$1" /who 2>/dev/null || true)"; case "$out" in *"\"version\":\"$2\""*) return 0 ;; esac; sleep 1; done; echo "never saw version $2 of $1; last answer: $out" >&2; return 1; }
hit() { aget "$1" /hit | jq -c '[.version, .kv, .d1]'; }
audit() { docker exec "$BID" cat /data/audit.jsonl; }
code() { curl -sS -o /dev/null -w '%{http_code}' "$@"; }
deploy_id() { echo "$OUT" | sed -n 's/^Deployed [a-z0-9-]*: deploy \(d_[0-9a-f]*\),.*/\1/p'; }
healthy() { local id="$1"; for _ in $(seq 1 40); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$id")" = healthy ] && return 0; sleep 1; done; return 1; }
for m in alice bob carol; do on "$m" mkdir -p /app; done

step "(g) the broker has no internet and no route to PostgreSQL, NATS or SeaweedFS"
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
case " $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$BID")" in *" ${P}_deploy "*) die "the broker is on the deploy network" ;; *) pass "and not on the deploy network, where celld is" ;; esac
if docker exec "$("$C" ps -q celld)" bash -c 'echo > /dev/tcp/deploy-broker/8080' 2>/dev/null; then die "celld reached the broker"; else pass "celld, which runs the apps' code, cannot reach the broker"; fi

step "(b) who may deploy: nobody unknown"
[ "$(code -X POST --data-binary x "$INGRESS/api/deploy/deploys")" = 401 ] && pass "no credential: 401"
[ "$(code -X POST --data-binary x -H 'authorization: Bearer pimc_nobody_nothing' "$INGRESS/api/deploy/deploys")" = 401 ] && pass "a made-up computer token: 401"
[ "$(code -X POST --data-binary x -H "authorization: Bearer $API_TOKEN_A" "$INGRESS/api/deploy/deploys")" = 401 ] && pass "a person's API token is not a machine's identity: 401"
[ "$(code "$INGRESS/api/deploy/apps")" = 401 ] && pass "listing needs a machine's token too: 401"
if on alice node -e 'fetch("http://deploy-broker:8080/api/deploy/apps").then(() => process.exit(0), () => process.exit(1))' 2>/dev/null; then die "the machine reached the broker directly"; else pass "the broker is not reachable from the machine except through Caddy"; fi
[ "$(docker run --rm --network "${P}_deploy-control" node:26-bookworm-slim node -e 'fetch("http://deploy-broker:8080/api/deploy/apps", { headers: { authorization: "Bearer " + process.argv[1] } }).then((r) => console.log(r.status))' "$TOKEN_A")" = 401 ] && pass "a caller on the broker's own network with a valid token but without Caddy's secret: 401"

step "(a) the single app of an earlier broker is carried over as a named app, with its owner and history"
OWNER_A="$(curl -sS "$URL/api/deploy-identity" -H "authorization: Bearer $TOKEN_A" | jq -r .ownerId)"
"$C" stop deploy-broker >/dev/null
docker run --rm -v "${P}_deploy-broker-state:/data" busybox:1.36 sh -c "
	mkdir -p /data/bundles/d_old0 && cd /data/bundles/d_old0 &&
	printf '{ \"name\": \"legacy\", \"main\": \"index.js\" }' > wrangler.jsonc &&
	printf 'export default { fetch() { return new Response(\"legacy from before\\\\n\") } };' > index.js &&
	printf '{\"holder\":\"$OWNER_A\",\"deploys\":[{\"id\":\"d_old0\",\"version\":\"ov0\",\"worker\":\"legacy\",\"at\":\"2026-11-01T00:00:00.000Z\",\"files\":2,\"bytes\":100,\"by\":\"$OWNER_A\"}],\"attempts\":{}}' > /data/state.json &&
	chown -R 1000:1000 /data"
"$C" start deploy-broker >/dev/null
BID="$("$C" ps -q deploy-broker)"
healthy "$BID" || die "the broker did not start"
out=""; for _ in $(seq 1 90); do out="$(aget legacy / 2>/dev/null || true)"; case "$out" in *"legacy from before"*) break ;; esac; sleep 1; done
case "$out" in *"legacy from before"*) pass "the old app serves at its own address, legacy.deploy.localhost" ;; *) die "the old app does not serve: $out" ;; esac
ok_try alice list
echo "$OUT" | grep -q '^legacy  http://legacy.deploy.localhost:8088/  d_old0' && pass "and is listed for its owner under its own id"
ok_try bob list
echo "$OUT" | grep -q 'Nothing is deployed' && pass "and not for another space"
docker exec "$BID" test ! -e /data/bundles && pass "the sources it kept are no longer needed"

step "(a) two dashboards, deployed from one machine, at the same time"
dash alice sales v1
dash alice ops v1
ok_try alice deploy /app/sales
SALES1="$(deploy_id)"
echo "$OUT" | grep -q '^URL: http://sales.deploy.localhost:8088/$' && pass "sales has its own address: sales.deploy.localhost"
ok_try alice deploy /app/ops
OPS1="$(deploy_id)"
echo "$OUT" | grep -q '^URL: http://ops.deploy.localhost:8088/$' && pass "ops has its own, and was not held up by sales' deploy a moment before"
wait_who sales v1 && wait_who ops v1 && pass "both answer, each as itself"
aget sales / | grep -q '<h1>sales v1</h1>' && aget ops / | grep -q '<h1>ops v1</h1>' && pass "each serves its own static page"
aget sales /hit >/dev/null
[ "$(hit sales)" = '["v1",2,2]' ] && pass "sales counts in KV and D1: two hits, [2,2]"
aget sales /d1 | jq -e '.rolledBack == true and (.failed | test("NOT NULL")) and .contiguous == true and .exec.count == 2 and .internal == [] and (.errors.begin | test("batch")) and (.errors.several | test("exec")) and (.errors.undef | test("D1_TYPE_ERROR")) and (.errors.attach | test("D1_ERROR")) and (.errors.column | test("No such column"))' >/dev/null && pass "D1 on the real runtime: a failing batch undoes its first statement, concurrent batches are never interleaved, exec counts its statements, and what D1 refuses is refused by name"
[ "$(hit ops)" = '["v1",1,1]' ] && pass "ops, with the same binding names and the same namespace and database names, starts from nothing: its storage is its own"
aget sales /hit | jq -e '.keys == ["hits"]' >/dev/null && pass "and a KV list shows only an app's own keys"
[ "$(code -H 'Host: nope.deploy.localhost:8088' "$INGRESS/who")" = 404 ] && pass "a name no one holds is a 404"
for h in 'evil.sales.deploy.localhost:8088' 'sales.deploy.localhost.evil.test' 'sales%2f.deploy.localhost:8088' 'sales.evil.deploy.localhost:8088' 'deploy.localhost:8088'; do
	body="$(curl -sS -m 10 -H "Host: $h" "$INGRESS/who" 2>/dev/null || true)"
	case "$body" in *'"app":"sales"'*) die "host $h reached an app" ;; esac
done
pass "a host with another label in front or after, an escape, or the bare domain reaches no app"
[ "$(curl -sS -m 10 -H "Host: SALES.deploy.localhost:8088" "$INGRESS/who")" = '{"app":"sales","version":"v1"}' ] && pass "while host names are not case-sensitive: SALES is the same app, at the same address"

step "(a) update one dashboard: the other keeps its content, address and history"
ok_try alice list ops
OPS_LIST_BEFORE="$OUT"
ok_try alice list
LIST_BEFORE="$OUT"
sleep 7
dash alice sales v2
ok_try alice deploy /app/sales
SALES2="$(deploy_id)"
wait_who sales v2 && pass "sales serves its new version"
aget sales / | grep -q '<h1>sales v2</h1>' && pass "and its new page"
[ "$(hit sales)" = '["v2",3,3]' ] && pass "its data came through the deploy: the next hit is [3,3]"
[ "$(aget ops /who)" = '{"app":"ops","version":"v1"}' ] && aget ops / | grep -q '<h1>ops v1</h1>' && pass "ops still answers as version 1, page and all"
ok_try alice list ops
[ "$OUT" = "$OPS_LIST_BEFORE" ] && pass "ops' history is exactly what it was"
refused_try "sales deployed again straight after" alice deploy /app/sales
echo "$OUT" | grep -q 'too_fast' && pass "a repeat of the same app straight away: refused (too_fast)"
dash alice notes v1
ok_try alice deploy /app/notes
pass "while another app of the same space is not held back by it"

step "(d) roll back one dashboard: the other is not touched"
sleep 7
ok_try alice rollback sales
echo "$OUT" | grep -q "^Rolled back sales to deploy $SALES1" && pass "rollback names the earlier deploy of sales"
wait_who sales v1 && pass "sales serves its first version again"
[ "$(hit sales)" = '["v1",4,4]' ] && pass "with the same data: [4,4]"
[ "$(aget ops /who)" = '{"app":"ops","version":"v1"}' ] && pass "ops is still version 1"
ok_try alice list ops
[ "$OUT" = "$OPS_LIST_BEFORE" ] && pass "and its history, current deploy and address did not change"
ok_try alice list sales
[ "$(echo "$OUT" | grep -c '^current\|^earlier')" = 1 ] && pass "sales' history is the one deploy it went back to"
refused_try "a second rollback with nothing before" alice rollback sales
echo "$OUT" | grep -q 'nothing_to_roll_back' && pass "and with nothing earlier a rollback is refused"

step "(b) another space: its own apps, and no way into someone else's"
dash bob hr v1
dash bob wiki v1
ok_try bob deploy /app/hr
ok_try bob deploy /app/wiki
wait_who hr v1 && wait_who wiki v1 && pass "bobby has two apps of his own, each at its own address"
ok_try bob list
[ "$(echo "$OUT" | wc -l)" = 2 ] && echo "$OUT" | grep -q '^hr ' && echo "$OUT" | grep -q '^wiki ' && ! echo "$OUT" | grep -q 'sales\|ops' && pass "and sees only those"
dash bob sales evil
refused_try "another space deploying over sales" bob deploy /app/sales
echo "$OUT" | grep -q 'app_taken' && pass "his deploy of the name sales: refused (app_taken)"
refused_try "another space deploying over ops by --name" bob deploy /app/hr --name ops
echo "$OUT" | grep -q 'app_taken' && pass "and of ops by --name: refused (app_taken)"
refused_try "another space rolling back sales" bob rollback sales
echo "$OUT" | grep -q 'app_taken' && pass "his rollback of sales: refused (app_taken)"
refused_try "another space reading sales" bob list sales
echo "$OUT" | grep -q 'no_such_app' && pass "he cannot list what is not his"
refused_try "a name that belongs to the migrated app" bob deploy /app/hr --name legacy
echo "$OUT" | grep -q 'app_taken' && pass "the migrated app's name is its owner's too"
sleep 7
[ "$(aget sales /who)" = '{"app":"sales","version":"v1"}' ] && [ "$(aget ops /who)" = '{"app":"ops","version":"v1"}' ] && pass "sales and ops are exactly as they were"
dash carol probe v1
for bad in 'Sales' 'a.b' '../x' 'a--b' 'www' "$(printf 'a%.0s' $(seq 1 40))"; do
	refused_try "an app name that is not a name" carol deploy /app/probe --name "$bad"
	echo "$OUT" | grep -q 'bad_name\|reserved' || die "$bad was not refused as a name"
done
pass "names with a capital, a dot, a slash, a double hyphen, a reserved word or too long are refused, however they are given"

step "(b) the same new name asked for by two spaces at once: one has it"
dash bob race bob-v1
dash carol race carol-v1
( set +e; on bob node /tmp/pim-deploy.ts deploy /app/race > "$WORK/race-bob" 2>&1; echo $? > "$WORK/race-bob.code" ) &
( set +e; on carol node /tmp/pim-deploy.ts deploy /app/race > "$WORK/race-carol" 2>&1; echo $? > "$WORK/race-carol.code" ) &
wait
RB="$(cat "$WORK/race-bob.code")"; RC="$(cat "$WORK/race-carol.code")"
cat "$WORK/race-bob" "$WORK/race-carol" >> "$WORK/said"
[ "$((RB + RC))" -ge 1 ] && [ "$RB" != "$RC" ] && pass "exactly one of them got race (bobby exit $RB, carol exit $RC)"
if [ "$RB" = 0 ]; then WINNER=bob; LOSER=carol; else WINNER=carol; LOSER=bob; fi
grep -q 'busy\|app_taken' "$WORK/race-$LOSER" && pass "the other was told the name is busy or taken, and nothing was replaced"
sleep 7
refused_try "the loser deploying over the winner" "$LOSER" deploy /app/race
echo "$OUT" | grep -q 'app_taken' && pass "and afterwards it is the winner's: app_taken"

step "(c) quotas: apps per space, apps in all, bundle size"
dash carol c1 v1
ok_try carol deploy /app/c1
dash alice fifth v1
refused_try "a fifth app for a space with four" alice deploy /app/fifth
echo "$OUT" | grep -q 'quota_apps' && pass "alice has four apps, the most a space may have: a fifth is refused (quota_apps)"
dash carol c2 v1
refused_try "a ninth app in all" carol deploy /app/c2
echo "$OUT" | grep -q 'quota_apps_total' && pass "and with eight apps in all the broker refuses another, whoever asks (quota_apps_total)"
on alice sh -c 'head -c 2097152 /dev/urandom > /app/sales/big.bin'
refused_try "a 2 MiB bundle against a 1 MiB limit" alice deploy /app/sales
echo "$OUT" | grep -q 'too_big' && pass "an oversized bundle: refused (too_big)"
on alice rm /app/sales/big.bin

step "(d) many deploys at once: the same app is changed once, and different apps are built together"
sleep 7
dash alice sales v3
dash alice ops v2
( set +e; on alice node /tmp/pim-deploy.ts deploy /app/sales > "$WORK/p1" 2>&1; echo $? > "$WORK/p1.code" ) &
( set +e; on alice node /tmp/pim-deploy.ts deploy /app/sales > "$WORK/p2" 2>&1; echo $? > "$WORK/p2.code" ) &
( set +e; on alice node /tmp/pim-deploy.ts deploy /app/ops > "$WORK/p3" 2>&1; echo $? > "$WORK/p3.code" ) &
wait
cat "$WORK/p1" "$WORK/p2" "$WORK/p3" >> "$WORK/said"
[ "$(cat "$WORK/p3.code")" = 0 ] && pass "ops deployed while sales was being deployed"
[ "$(($(cat "$WORK/p1.code") + $(cat "$WORK/p2.code")))" -ge 1 ] && [ "$(cat "$WORK/p1.code")" != "$(cat "$WORK/p2.code")" ] && pass "and of the two deploys of sales, one went through and the other was turned away"
grep -q 'busy\|too_fast' "$WORK/p1" "$WORK/p2" && pass "(busy or too_fast, as it came first or second)"
wait_who sales v3 && wait_who ops v2 && pass "sales is at v3 and ops at v2, once each"
ok_try alice list sales
[ "$(echo "$OUT" | grep -c '^current\|^earlier')" = 2 ] && pass "sales' history has one new deploy, not two"

step "(d) a deploy that fails to build, or asks for more than an app can have, leaves the app as it was"
sleep 7
ok_try alice list sales
HIST_SALES="$OUT"
on alice sh -c "printf 'export default { fetch( }' > /app/sales/index.js"
refused_try "a deploy whose source does not build" alice deploy /app/sales
echo "$OUT" | grep -q 'esbuild failed' && pass "a deploy that does not build says why (esbuild failed)"
sleep 7
wait_who sales v3 && pass "sales is still serving"
ok_try alice list sales
[ "$OUT" = "$HIST_SALES" ] && pass "and its history is as it was"
dash alice sales v3
on alice sh -c "printf '{ \"name\": \"sales\", \"main\": \"index.js\", \"durable_objects\": { \"bindings\": [] } }' > /app/sales/wrangler.jsonc"
refused_try "a config with Durable Objects" alice deploy /app/sales
echo "$OUT" | grep -q 'durable_objects" is not supported' && pass "an app that asks for Durable Objects is refused, saying what an app can have"

step "(g) what an app imports cannot read outside its directory"
for spec in 'import s from "/proc/self/environ"; export default { fetch: () => new Response(String(s)) };' 'import s from "/data/state.json"; export default { fetch: () => new Response(JSON.stringify(s)) };' 'import s from "/app/src/config.js"; export default { fetch: () => new Response(String(s)) };' 'import s from "../../etc/passwd.json"; export default { fetch: () => new Response(String(s)) };'; do
	sleep 7
	on alice sh -c "rm -rf /app/evil && mkdir -p /app/evil && cd /app/evil && printf '{ \"name\": \"evil\", \"main\": \"index.js\" }' > wrangler.jsonc && printf '%s' '$spec' > index.js"
	refused_try "an app whose source imports outside its directory" alice deploy /app/evil --name sales
	echo "$OUT" | grep -q 'deploy_failed' || die "the build was not refused by the build step"
	pass "refused: $(echo "$spec" | sed -n 's/^import s from \("[^"]*"\).*/\1/p')"
done
if grep -q "AWS_SECRET\|$CELLD_SECRET" "$WORK/said"; then die "a build error carried the secret"; fi
[ "$(aget sales /who)" = '{"app":"sales","version":"v3"}' ] && pass "and what was serving is still serving"

step "(b) an unpaired machine is refused"
api "$JAR_C" -X DELETE "$URL/api/computer" >/dev/null
refused_try "an unpaired machine" carol list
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

step "(f) a restarted broker and a restarted celld: every app, owner and history is still there"
ok_try alice list
LIST_ALICE="$OUT"
ok_try bob list
LIST_BOB="$OUT"
HITS_SALES="$(hit sales)"; HITS_OPS="$(hit ops)"
docker restart "$BID" >/dev/null
healthy "$BID" || die "the broker did not come back"
ok_try alice list
[ "$OUT" = "$LIST_ALICE" ] && ok_try bob list && [ "$OUT" = "$LIST_BOB" ] && pass "after a restart of the broker both spaces list exactly what they did"
refused_try "another space after the broker restarted" bob deploy /app/hr --name sales
echo "$OUT" | grep -q 'app_taken' && pass "and ownership is as it was (app_taken)"
CID="$("$C" ps -q celld)"
docker restart "$CID" >/dev/null
wait_who sales v3 && wait_who ops v2 && wait_who hr v1 && wait_who wiki v1 && pass "after celld is restarted every app serves again"
[ "$(hit sales)" = "$(echo "$HITS_SALES" | jq -c '[.[0], .[1]+1, .[2]+1]')" ] && [ "$(hit ops)" = "$(echo "$HITS_OPS" | jq -c '[.[0], .[1]+1, .[2]+1]')" ] && pass "with the data each had: the counts carry on"

step "(f) backup; wipe celld's bucket, its local state and the broker's volume; restore: every app, its data, owner and history"
ok_try alice list sales
SALES_LIST_BK="$OUT"
BEFORE_SALES="$(hit sales)"; BEFORE_OPS="$(hit ops)"
echo "     before the backup: sales $BEFORE_SALES, ops $BEFORE_OPS"
"$ROOT/scripts/backup/compose-backup.sh" "$WORK/backups" | tail -1
BK="$(echo "$WORK"/backups/*)"
[ -f "$BK/objects/celld-fleet/r2/apps/sales/current.json" ] && [ -f "$BK/objects/celld-fleet/r2/apps/ops/current.json" ] && pass "the backup has every app's objects in celld's bucket"
tar -tf "$BK/deploy-broker-state.tar" | grep -q 'state.json' && tar -tf "$BK/deploy-broker-state.tar" | grep -q 'audit.jsonl' && pass "and the broker's registry and audit log"
[ "$(docker inspect -f '{{.State.Running}}' "$CID")" = true ] && [ "$(docker inspect -f '{{.State.Running}}' "$BID")" = true ] && pass "celld and the broker are running again after the backup"
"$C" stop deploy-broker celld >/dev/null
ADMIN_KEY="$(env_get SEAWEED_ACCESS_KEY)"; ADMIN_SECRET="$(env_get SEAWEED_SECRET_KEY)"
s3() { docker run --rm --network "${P}_internal" -e AWS_ACCESS_KEY_ID="$ADMIN_KEY" -e AWS_SECRET_ACCESS_KEY="$ADMIN_SECRET" -e AWS_DEFAULT_REGION=us-east-1 amazon/aws-cli:2.22.35 --endpoint-url http://seaweedfs:8333 "$@"; }
s3 s3 rm s3://celld-fleet --recursive --only-show-errors
docker run --rm -v "${P}_celld-state:/state" -v "${P}_deploy-broker-state:/data" busybox:1.36 sh -c 'rm -rf /state/* /state/.[!.]* /data/* /data/.[!.]*'
[ "$(s3 s3 ls s3://celld-fleet --recursive | wc -l)" = 0 ] && pass "wiped: celld's bucket is empty, and so are its local state and the broker's volume"
"$C" start celld deploy-broker >/dev/null
BID="$("$C" ps -q deploy-broker)"
healthy "$BID" || die "the broker did not start after the wipe"
sleep 12
[ "$(code -H 'Host: sales.deploy.localhost:8088' "$INGRESS/who")" = 404 ] && pass "wiped: sales is gone"
ok_try alice list
echo "$OUT" | grep -q 'Nothing is deployed' && pass "wiped: the registry is empty, and any space could take any name (this is what the broker's state is for)"
"$ROOT/scripts/backup/compose-restore.sh" "$BK" verify-restore | tail -1
BID="$("$C" ps -q deploy-broker)"
healthy "$BID" || die "the broker did not come back after the restore"
wait_who sales v3 && wait_who ops v2 && wait_who hr v1 && wait_who wiki v1
aget legacy / | grep -q 'legacy from before' && pass "after the restore the migrated app serves too"
[ "$(aget sales /who)" = '{"app":"sales","version":"v3"}' ] && [ "$(aget ops /who)" = '{"app":"ops","version":"v2"}' ] && [ "$(aget notes /who)" = '{"app":"notes","version":"v1"}' ] && [ "$(aget hr /who)" = '{"app":"hr","version":"v1"}' ] && pass "after the restore every app serves its own current version"
[ "$(hit sales)" = "$(echo "$BEFORE_SALES" | jq -c '[.[0], .[1]+1, .[2]+1]')" ] && [ "$(hit ops)" = "$(echo "$BEFORE_OPS" | jq -c '[.[0], .[1]+1, .[2]+1]')" ] && pass "with each one's own data: the counts carry on from where the backup was taken"
ok_try alice list sales
[ "$OUT" = "$SALES_LIST_BK" ] && pass "sales' history is the same, by id"
ok_try alice list
[ "$OUT" = "$LIST_ALICE" ] && ok_try bob list && [ "$OUT" = "$LIST_BOB" ] && pass "both spaces list the apps they had"
refused_try "another space deploying over sales after the restore" bob deploy /app/hr --name sales
echo "$OUT" | grep -q 'app_taken' && pass "another space is still refused after the restore (app_taken): the owners came back with the apps"
sleep 7
ok_try alice rollback sales
wait_who sales v1
pass "a rollback after the restore goes to the earlier deploy of sales, from the restored objects"
[ "$(aget ops /who)" = '{"app":"ops","version":"v2"}' ] && pass "and ops is untouched by it"

step "(f) a backup from before the broker's state was kept: the bucket is restored and the registry is left as it is, and the bucket is made to agree with it"
docker exec "$BID" cat /data/state.json > "$WORK/state-before.json"
cp -r "$BK" "$WORK/old-backup"
rm "$WORK/old-backup/deploy-broker-state.tar"
(cd "$WORK/old-backup" && sed -i '/deploy-broker-state.tar/d' SHA256SUMS)
"$ROOT/scripts/backup/compose-restore.sh" "$WORK/old-backup" verify-old 2>&1 | tee "$WORK/old-restore.log" | tail -2
grep -q "No copy of the deploy broker's state" "$WORK/old-restore.log" && pass "the restore says the broker's state is not in that backup"
BID="$("$C" ps -q deploy-broker)"
healthy "$BID" || die "the broker did not come back"
docker exec "$BID" cat /data/state.json | cmp - "$WORK/state-before.json" && pass "and the registry is byte for byte what it was"
wait_who sales v1 && pass "while the bucket, restored to the backup's, is made to serve what the registry decided (sales after its rollback)"

step "(e) the audit record"
audit | cut -c1-200 | tail -14 | sed 's/^/     /'
audit | jq -s -e 'any(.[]; .action == "migrate" and .result == "ok" and .app == "legacy")' >/dev/null && pass "the migration of the earlier app is recorded"
audit | jq -s -e '[.[] | select(.action == "deploy" and .result == "ok" and .username == "alice")] | map(.app) | unique | length >= 4' >/dev/null && pass "alice's deploys are recorded per app, under her username"
audit | jq -s -e 'any(.[]; .result == "refused" and .code == "app_taken" and .username == "bobby")' >/dev/null && pass "bobby's refusals are recorded under his name"
audit | jq -s -e 'any(.[]; .result == "refused" and .code == "unauthorized") and any(.[]; .code == "quota_apps") and any(.[]; .code == "quota_apps_total") and any(.[]; .code == "too_fast") and any(.[]; .code == "too_big") and any(.[]; .code == "bad_name")' >/dev/null && pass "unknown callers, the quotas, the repeat, the oversized bundle and the bad names are recorded"
audit | jq -s -e 'any(.[]; .result == "failed" and .code == "deploy_failed") and any(.[]; .action == "rollback" and .result == "ok")' >/dev/null && pass "the failed builds and the rollbacks are recorded"

step "PASS"
