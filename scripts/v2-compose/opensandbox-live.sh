#!/usr/bin/env bash
# Proves the `opensandbox` profile against the real runtime: brings up the pinned OpenSandbox server, the socket proxy and the egress proxy from deploy/compose/compose.yaml (only those, not the rest of the stack),
# then runs packages/coding/test/live/opensandbox.live.ts, which makes gVisor containers through them and checks the runtime, the network, the tokens, streaming, cancellation, persistence and cleanup. Nothing is faked.
# Usage: scripts/v2-compose/opensandbox-live.sh [--keep] [vitest arguments, such as --reporter=verbose]    (Linux, Docker with compose and gVisor registered as the `runsc` runtime, Node and pnpm; PIM_LIVE_DOCKER="sudo docker" where the user is not in the docker group)
# Exit 3 means the machine cannot run it (no Docker, no gVisor): the tests did not run, and nothing was proven. It is meant for CI or a disposable machine and refuses to run beside a stack that already has these services.
# --keep leaves the services up afterwards, to look at them.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
COMPOSE_DIR="$ROOT/deploy/compose"
read -r -a DOCKER <<<"${PIM_LIVE_DOCKER:-docker}"
KEEP=0
if [ "${1:-}" = "--keep" ]; then KEEP=1; shift; fi
step() { printf '\n== %s\n' "$*"; }
blocked() { printf 'BLOCKED: %s\nThe live tests did not run, so nothing is proven.\n' "$*" >&2; exit 3; }
compose() { "${DOCKER[@]}" compose -f "$COMPOSE_DIR/compose.yaml" --project-name pim --profile opensandbox "$@"; }

step "prerequisites"
command -v "${DOCKER[0]}" >/dev/null || blocked "docker is not installed"
"${DOCKER[@]}" info >/dev/null 2>&1 || blocked "there is no Docker daemon to talk to"
"${DOCKER[@]}" compose version >/dev/null 2>&1 || blocked "docker compose is not installed"
"${DOCKER[@]}" info --format '{{json .Runtimes}}' | grep -q '"runsc"' || blocked "gVisor is not registered as the runsc runtime (runsc install, then restart Docker: docs/v2-operations.md)"
"${DOCKER[@]}" run --rm --runtime=runsc --network none busybox:1.36 true >/dev/null 2>&1 || blocked "a container does not start under runsc on this host"
echo "docker, compose and runsc are there; a container runs under runsc"

step "this must not run beside a real stack"
for name in opensandbox-server opensandbox-gate opensandbox-egress-proxy egress-proxy sandbox-manager; do
	if "${DOCKER[@]}" ps -a --format '{{.Names}}' | grep -qx "$name"; then echo "a container named $name exists; this script makes and removes the opensandbox profile's services and would collide with it" >&2; exit 2; fi
done
if "${DOCKER[@]}" network inspect pim-workspaces >/dev/null 2>&1; then echo "the network pim-workspaces exists; not touching it" >&2; exit 2; fi

CREATED_ENV=0
CREATED_SERVER_ENV=0
if [ ! -e "$COMPOSE_DIR/.env" ]; then
	"$COMPOSE_DIR/init-env.sh" http://localhost:8088 --image pim:v2-smoke >/dev/null
	CREATED_ENV=1
	CREATED_SERVER_ENV=1
fi
if [ ! -e "$COMPOSE_DIR/.opensandbox.env" ]; then
	key="$(openssl rand -hex 24)"
	printf 'OPENSANDBOX_SERVER_API_KEY=%s\nGATE_SERVER_KEY=%s\n' "$key" "$key" >"$COMPOSE_DIR/.opensandbox.env"
	CREATED_SERVER_ENV=1
fi
cleanup() {
	status=$?
	if [ "$KEEP" = 0 ]; then
		step "tearing down"
		"${DOCKER[@]}" ps -aq --filter 'name=^sandbox-' | xargs -r "${DOCKER[@]}" rm -f >/dev/null 2>&1 || true
		compose down --volumes --remove-orphans >/dev/null 2>&1 || true
		[ "$CREATED_ENV" = 1 ] && rm -f "$COMPOSE_DIR/.env"
		[ "$CREATED_SERVER_ENV" = 1 ] && rm -f "$COMPOSE_DIR/.opensandbox.env"
	fi
	exit "$status"
}
trap cleanup EXIT
envvar() { grep "^$1=" "$COMPOSE_DIR/.env" | tail -1 | cut -d= -f2- || true; }

step "up: the socket proxy, the workspace image, the networks, the egress proxy, the OpenSandbox server and its gate"
compose up -d --build --wait --no-deps docker-socket-proxy workspace-image opensandbox-networks opensandbox-egress-proxy opensandbox-server opensandbox-gate
API_IP="$(envvar PIM_OPENSANDBOX_API_GATEWAY)"; API_IP="${API_IP:-172.29.249.1}"
PROXY_IP="$(envvar PIM_WORKSPACE_GATEWAY)"; PROXY_IP="${PROXY_IP:-172.29.250.1}"
for _ in $(seq 1 30); do curl -fsS "http://$API_IP:8090/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://$API_IP:8090/health" | grep -q healthy && echo "the gate passes the OpenSandbox server's health on $API_IP:8090"
"${DOCKER[@]}" inspect opensandbox-server --format '{{.Config.Image}}' | grep -q '@sha256:' && echo "and it is the image pinned by digest"

step "the live tests"
cd "$ROOT"
export PIM_LIVE_OPENSANDBOX_URL="http://$API_IP:8090"
export PIM_LIVE_OPENSANDBOX_KEY="$(envvar PIM_CODING_OPENSANDBOX_KEY)"
export PIM_LIVE_EGRESS_KEY="$(envvar PIM_CODING_EGRESS_KEY)"
export PIM_LIVE_PROXY_URL="http://$PROXY_IP:3128"
export PIM_LIVE_SERVER_URL="http://127.0.0.1:8090"
export PIM_LIVE_SERVER_KEY="$(grep '^OPENSANDBOX_SERVER_API_KEY=' "$COMPOSE_DIR/.opensandbox.env" | cut -d= -f2-)"
export PIM_LIVE_MAX_WORKSPACES="$(envvar PIM_CODING_MAX_WORKSPACES)"; PIM_LIVE_MAX_WORKSPACES="${PIM_LIVE_MAX_WORKSPACES:-4}"
# No disk limit unless the host's Docker storage has project quotas (the live tests check both what a host with them does and what one without them does).
export PIM_LIVE_DISK="${PIM_LIVE_DISK:-none}"
export PIM_LIVE_IMAGE="pim-workspace:local"
export PIM_LIVE_SERVER_IMAGE="$("${DOCKER[@]}" inspect opensandbox-server --format '{{.Config.Image}}')"
export PIM_LIVE_CONTROL_NETWORK="pim_control"
export PIM_LIVE_DOCKER="${PIM_LIVE_DOCKER:-docker}"
pnpm --filter @pim/coding test:live "$@"
