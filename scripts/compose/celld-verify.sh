#!/usr/bin/env bash
# Boots the Compose stack from this checkout and proves what the celld service (deploy/compose/compose.yaml) is meant to guarantee, over the real SeaweedFS, Caddy, PostgreSQL and NATS:
#   a. celld is healthy, and `celld diagnose` (its conditional-write conformance probe) passes against this SeaweedFS, on a throwaway bucket;
#   b. celld's S3 identity can use its own bucket and nothing of Pim's: no list, read, write or bucket creation elsewhere;
#   c. inside the celld container there is no route to the internet, to 169.254.169.254, to PostgreSQL, NATS, or SeaweedFS's master, filer and volume ports; only the S3 relay answers;
#   d. a Worker deployed with `celld deploy` answers through Caddy on PIM_DEPLOY_DOMAIN, without any Pim header and with the public URL;
#   e. a Dynamic Worker tenant that allocates without end gets the celld container OOM-killed at its cgroup limit while every other service stays healthy and unrestarted,
#      and celld is restarted and serves again.
# Usage: scripts/compose/celld-verify.sh [--keep]    (needs Docker with compose, curl and about 3 GiB of free memory)
# It runs as its own Compose project (pim-celld-verify) on 127.0.0.1:8088, and refuses to start when deploy/compose/.env exists, because that file may be a deployment's: it makes a throwaway .env
# and removes it, the project and its volumes afterwards. PIM_SMOKE_PREBUILT=1 uses the images already tagged pim:v2-celld-verify, pim-web:v2-celld-verify and pim-sandboxd:v2-celld-verify instead of building them.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE_DIR="$ROOT/deploy/compose"
FIXTURES="$ROOT/scripts/compose/celld"
export COMPOSE_PROJECT_NAME=pim-celld-verify
export PIM_LOCAL=1
P="$COMPOSE_PROJECT_NAME"
C="$COMPOSE_DIR/pim.sh"
HOST_HEADER='Host: deploy.localhost:8088'
INGRESS=http://127.0.0.1:8088
AWSCLI=amazon/aws-cli:2.17.0
step() { printf '\n== %s\n' "$*"; }
pass() { printf 'ok   %s\n' "$*"; }
die() { printf 'FAIL %s\n' "$*" >&2; exit 1; }
# Runs a command that must fail.
refused() { local what="$1"; shift; if out="$("$@" 2>&1)"; then printf '%s\n' "$out" | sed 's/^/     /'; die "$what: it worked, and must not"; else pass "$what: refused"; fi; }

[ ! -e "$COMPOSE_DIR/.env" ] || die "$COMPOSE_DIR/.env exists and may be a deployment's; this script makes its own, so move it away first"
if (exec 3<>/dev/tcp/127.0.0.1/8088) 2>/dev/null; then die "127.0.0.1:8088 is in use"; fi
docker compose version >/dev/null || die "needs the docker compose plugin"

WORK="$(mktemp -d)"
KEEP=0
[ "${1:-}" = "--keep" ] && KEEP=1
cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then
		echo "-- failed; the state of the stack:" >&2
		"$C" ps -a --format '{{.Service}}\t{{.Status}}' >&2 || true
		"$C" logs --no-color --tail 25 celld >&2 || true
	fi
	if [ "$KEEP" != 1 ]; then
		"$C" down -v --remove-orphans >/dev/null 2>&1 || true
		rm -f "$COMPOSE_DIR/.env"
	fi
	rm -rf "$WORK"
	exit "$status"
}
trap cleanup EXIT

"$COMPOSE_DIR/init-env.sh" http://localhost:8088 --image pim:v2-celld-verify --web-image pim-web:v2-celld-verify --sandboxd-image pim-sandboxd:v2-celld-verify >/dev/null
printf 'PIM_DEPLOY_DOMAIN=http://deploy.localhost:8088\nPIM_DEPLOY_SITE=http://*.deploy.localhost:8088\n' >> "$COMPOSE_DIR/.env"
env_get() { sed -n "s/^$1=//p" "$COMPOSE_DIR/.env" | tail -1; }
CELLD_KEY="$(env_get CELLD_S3_ACCESS_KEY)"; CELLD_SECRET="$(env_get CELLD_S3_SECRET_KEY)"
ADMIN_KEY="$(env_get SEAWEED_ACCESS_KEY)"; ADMIN_SECRET="$(env_get SEAWEED_SECRET_KEY)"
[ -n "$CELLD_KEY" ] && [ -n "$CELLD_SECRET" ] || die "init-env.sh did not make celld's credentials"

if [ -z "${PIM_SMOKE_PREBUILT:-}" ]; then
	step "build the images"
	docker build -q -f "$ROOT/deploy/Dockerfile.server" -t pim:v2-celld-verify "$ROOT"
	docker build -q -f "$ROOT/deploy/Dockerfile.web" -t pim-web:v2-celld-verify "$ROOT"
	docker build -q -f "$ROOT/deploy/Dockerfile.sandboxd" -t pim-sandboxd:v2-celld-verify "$ROOT"
fi

step "up: the whole stack, as a deployment starts it, with celld before any app is deployed"
"$C" up -d --build --wait
"$C" ps --format '{{.Service}}\t{{.Status}}'
CID="$("$C" ps -q celld)"
[ "$(docker inspect -f '{{.State.Health.Status}}' "$CID")" = healthy ] && pass "celld is healthy with no application deployed"
docker inspect -f 'mem_limit={{.HostConfig.Memory}} memswap={{.HostConfig.MemorySwap}} nano_cpus={{.HostConfig.NanoCpus}} pids={{.HostConfig.PidsLimit}} readonly={{.HostConfig.ReadonlyRootfs}} capdrop={{.HostConfig.CapDrop}} secopt={{.HostConfig.SecurityOpt}} user={{.Config.User}} restart={{.HostConfig.RestartPolicy.Name}}' "$CID"
[ "$(docker inspect -f '{{.HostConfig.Memory}}' "$CID")" = "$(docker inspect -f '{{.HostConfig.MemorySwap}}' "$CID")" ] && pass "swap is off: the memory limit is the limit"
# The internal listener (peer and operator API, with no authentication) must be on the container's loopback only: port 8081 (1F91) listening on 127.0.0.1 (0100007F) and not on 0.0.0.0.
LISTENING="$(docker exec "$CID" awk 'NR>1 && $4=="0A" {print $2}' /proc/net/tcp)"
printf '%s\n' "$LISTENING" | grep -qx '0100007F:1F91' && pass "the internal listener is on 127.0.0.1:8081"
printf '%s\n' "$LISTENING" | grep -qx '00000000:1F91' && die "the internal listener is on every interface"

s3cli() { docker run --rm --network "${P}_deploy" -e AWS_ACCESS_KEY_ID="$1" -e AWS_SECRET_ACCESS_KEY="$2" -e AWS_DEFAULT_REGION=us-east-1 -e AWS_REQUEST_CHECKSUM_CALCULATION=when_required -e AWS_RESPONSE_CHECKSUM_VALIDATION=when_required "$AWSCLI" --endpoint-url http://deploy-s3:8333 "${@:3}"; }
weed() { "$C" exec -T seaweedfs sh -c "echo '$1' | weed shell -master=localhost:9333 -filer=localhost:8888"; }

step "(a) celld diagnose against the real SeaweedFS, on a throwaway bucket"
THROWAWAY="celld-verify-$RANDOM$RANDOM"
weed "s3.bucket.create -name $THROWAWAY" >/dev/null
DIAG="$("$C" run --rm --no-deps -T -e CELLD_BUCKET="s3://$THROWAWAY" -e AWS_ACCESS_KEY_ID="$ADMIN_KEY" -e AWS_SECRET_ACCESS_KEY="$ADMIN_SECRET" celld diagnose 2>&1)" || { echo "$DIAG"; die "celld diagnose failed"; }
echo "$DIAG" | grep -E '^(ok|fail|skip)' | sed 's/^/     /'
echo "$DIAG" | grep -q '^ok bucket conditional write' || die "the conditional-write probe did not pass"
pass "celld diagnose passes: $("$C" exec -T seaweedfs weed version 2>/dev/null | head -1)"
weed "s3.bucket.delete -name $THROWAWAY" >/dev/null || true

step "(b) celld's credentials reach its own bucket and no other"
s3cli "$ADMIN_KEY" "$ADMIN_SECRET" s3api put-object --bucket pim-objects --key celld-verify-sentinel --body /etc/hostname >/dev/null
s3cli "$CELLD_KEY" "$CELLD_SECRET" s3 ls s3://celld-fleet >/dev/null && pass "its own bucket: list works"
s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api put-object --bucket celld-fleet --key verify-own --body /etc/hostname >/dev/null
s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api delete-object --bucket celld-fleet --key verify-own >/dev/null && pass "its own bucket: write and delete work"
refused "list Pim's bucket" s3cli "$CELLD_KEY" "$CELLD_SECRET" s3 ls s3://pim-objects
refused "read an object of Pim's bucket" s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api get-object --bucket pim-objects --key celld-verify-sentinel /dev/null
refused "write to Pim's bucket" s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api put-object --bucket pim-objects --key celld-verify-evil --body /etc/hostname
refused "delete from Pim's bucket" s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api delete-object --bucket pim-objects --key celld-verify-sentinel
refused "create a bucket" s3cli "$CELLD_KEY" "$CELLD_SECRET" s3api create-bucket --bucket celld-verify-evil
if s3cli "$CELLD_KEY" "$CELLD_SECRET" s3 ls 2>&1 | grep -q pim-objects; then die "the bucket listing shows pim-objects"; else pass "the bucket listing does not show pim-objects"; fi
s3cli "$ADMIN_KEY" "$ADMIN_SECRET" s3api head-object --bucket pim-objects --key celld-verify-sentinel >/dev/null && pass "control: the sentinel is still there for Pim's own identity"
s3cli "$ADMIN_KEY" "$ADMIN_SECRET" s3api delete-object --bucket pim-objects --key celld-verify-sentinel >/dev/null

step "(c) the network around celld"
[ "$(docker network inspect -f '{{.Internal}}' "${P}_deploy")" = true ] && pass "the deploy network is internal"
networks_of() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$1"; }
[ "$(networks_of "$CID")" = "${P}_deploy " ] && pass "celld is on the deploy network and no other"
for service in postgres nats pgbouncer gate runner seaweedfs; do
	networks_of "$("$C" ps -q $service)" | grep -q "${P}_deploy " && die "$service is on the deploy network"
done
pass "postgres, nats, pgbouncer, gate, runner and seaweedfs are not on it"
ip_of() { docker inspect -f "{{(index .NetworkSettings.Networks \"${P}_internal\").IPAddress}}" "$("$C" ps -q "$1")"; }
dial() { docker exec "$CID" timeout 4 bash -c "echo > /dev/tcp/$1/$2"; }
lookup() { docker exec "$CID" getent hosts "$1"; }
docker exec "$CID" cat /proc/net/route | sed 's/^/     route table: /'
if docker exec "$CID" awk 'NR>1 && $2=="00000000" {found=1} END {exit !found}' /proc/net/route; then die "celld has a default route"; else pass "celld has no default route"; fi
refused "the internet by address (1.1.1.1:443)" dial 1.1.1.1 443
refused "the internet by name (example.com)" lookup example.com
refused "the cloud metadata address (169.254.169.254:80)" dial 169.254.169.254 80
refused "the Docker host (172.17.0.1:22)" dial 172.17.0.1 22
refused "postgres by name" lookup postgres
refused "nats by name" lookup nats
refused "seaweedfs by name" lookup seaweedfs
refused "postgres by address (:5432)" dial "$(ip_of postgres)" 5432
refused "pgbouncer by address (:6432)" dial "$(ip_of pgbouncer)" 6432
refused "nats by address (:4222)" dial "$(ip_of nats)" 4222
for port in 9333 8888 8080 8333 19333 18888; do refused "seaweedfs by address (:$port)" dial "$(ip_of seaweedfs)" "$port"; done
dial deploy-s3 8333 && pass "control: the S3 relay (deploy-s3:8333) answers"
refused "the S3 relay on another port (deploy-s3:9333)" dial deploy-s3 9333

step "(d) a Worker deployed to celld answers through Caddy"
docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$WORK:/w" -w /w node:26-bookworm-slim sh -c 'npm install --silent --no-audit --no-fund esbuild@0.28.2' >/dev/null
ESBUILD="$(ls "$WORK"/node_modules/@esbuild/*/bin/esbuild)"
deploy() {
	docker run --rm --network "${P}_deploy" -e AWS_ACCESS_KEY_ID="$CELLD_KEY" -e AWS_SECRET_ACCESS_KEY="$CELLD_SECRET" -e CELLD_ESBUILD=/esbuild -v "$ESBUILD:/esbuild:ro" -v "$FIXTURES/$1:/proj:ro" --tmpfs /tmp \
		pim-celld:0.6.3 deploy /proj --bucket s3://celld-fleet --endpoint http://deploy-s3:8333 --region us-east-1 | tail -1
}
ask() { curl -sS -m "${2:-20}" -H "$HOST_HEADER" "$INGRESS$1"; }
wait_for() { out=""; for _ in $(seq 1 60); do out="$(ask "$1" 2>/dev/null || true)"; case "$out" in *"$2"*) return 0 ;; esac; sleep 1; done; echo "never saw '$2' at $1; last answer: $out" >&2; return 1; }
deploy hello
wait_for / '"hello":"celld"' && pass "the deployed Worker answers through Caddy"
ask / | sed 's/^/     /'; echo
ask / | grep -q '"url":"http://deploy.localhost:8088/"' && pass "request.url is the public URL (Caddy's forwarded headers)"
if ask / | grep -qi 'x-pim-ingress-secret\|x-pim-client-ip'; then die "Pim's ingress secret or client header reached the Worker"; else pass "no Pim ingress header reached the Worker"; fi

step "(e) a tenant that allocates without end is stopped by the container's memory limit, and nothing else notices"
deploy dynamic
wait_for /ok 'tenant ok' && pass "a Dynamic Worker tenant runs"
others() { for s in $("$C" ps --format '{{.Service}}' | grep -vx celld); do echo "$s $(docker inspect -f '{{.RestartCount}} {{.State.StartedAt}}' "$("$C" ps -q "$s")")"; done | sort; }
others > "$WORK/others-before"
RESTARTS="$(docker inspect -f '{{.RestartCount}}' "$CID")"
STARTED="$(docker inspect -f '{{.State.StartedAt}}' "$CID")"
SINCE="$(date +%s)"
( while :; do docker exec "$CID" cat /sys/fs/cgroup/memory.current 2>/dev/null || true; sleep 0.2; done > "$WORK/celld-mem" ) &
SAMPLER=$!
echo "     the tenant allocates 16 MiB chunks in a loop, requested through Caddy"
STATUS="$(curl -sS -m 120 -o /dev/null -w '%{http_code}' -H "$HOST_HEADER" "$INGRESS/alloc" 2>&1 || true)"
echo "     the request ended with: $STATUS (Caddy's 502 or a reset: the connection died with the process)"
for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.RestartCount}}' "$CID")" -gt "$RESTARTS" ] && break; sleep 1; done
kill "$SAMPLER" 2>/dev/null || true
EVENTS="$(docker events --since "$SINCE" --until "$(($(date +%s) + 1))" --filter container="$CID" --filter type=container --format '{{.Action}} exitCode={{index .Actor.Attributes "exitCode"}}' 2>&1 | grep -E '^(oom|die|start)' || true)"
printf '%s\n' "$EVENTS" | sed 's/^/     docker event: /'
printf '%s\n' "$EVENTS" | grep -q '^oom' && pass "the kernel OOM-killed celld at its cgroup limit"
printf '%s\n' "$EVENTS" | grep -q '^die exitCode=137' && pass "celld exited 137 (SIGKILL)"
echo "     celld's cgroup memory.current, sampled every 0.2 s while the tenant ran: peak $(sort -n "$WORK/celld-mem" | tail -1 | awk '{printf "%d MiB", $1/1048576}') of the 1024 MiB limit"
[ "$(docker inspect -f '{{.RestartCount}}' "$CID")" -gt "$RESTARTS" ] && [ "$(docker inspect -f '{{.State.StartedAt}}' "$CID")" != "$STARTED" ] && pass "restart: always started celld again (restart count $RESTARTS -> $(docker inspect -f '{{.RestartCount}}' "$CID"))"
for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Health.Status}}' "$CID")" = healthy ] && break; sleep 2; done
[ "$(docker inspect -f '{{.State.Health.Status}}' "$CID")" = healthy ] && pass "celld is healthy again"
wait_for /ok 'tenant ok' && pass "celld serves again through Caddy, the well-behaved tenant included"
others > "$WORK/others-after"
if diff "$WORK/others-before" "$WORK/others-after" >/dev/null; then pass "no other service restarted"; else diff "$WORK/others-before" "$WORK/others-after"; die "another service restarted"; fi
UNHEALTHY="$("$C" ps --format '{{.Service}} {{.Health}}' | grep -v '^celld ' | grep -v ' healthy$' | grep -v '^[a-z-]* $' || true)"
if [ -z "$UNHEALTHY" ]; then pass "every other service with a healthcheck is healthy"; else echo "$UNHEALTHY"; die "a service is not healthy"; fi
"$C" ps --format '{{.Service}}\t{{.Status}}'

step "resource use of the new services"
docker stats --no-stream --format '{{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}\t{{.PIDs}}' | grep -E -- '-(celld|deploy-s3)-1'
step "PASS"
