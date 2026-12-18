#!/usr/bin/env bash
# Isolated proof of the Quickstart on external persistence (deploy/quickstart/compose.external.yaml): a managed-style
# PostgreSQL + transaction PgBouncer + S3-compatible store, every one of them a local CI container — no live Neon, R2 or
# Azure account is ever contacted, and every credential is synthetic. It builds nothing itself — QS_BACKEND_IMAGE /
# QS_WEB_IMAGE / QS_SANDBOXD_IMAGE name the locally built images under test — then bootstraps PostgreSQL twice as a non-superuser CREATEROLE
# database owner (`neondb_owner`, as Neon provides), boots the external stack (migrator on the direct endpoint, `pim` on
# the pooled endpoint and the bucket), checks edge HTTP, least-privilege and credential scoping in the resolved config
# and the live containers, row security through the pooler, and an account + object (verified in the bucket itself)
# surviving a `pim` recreation with no local database or object volume. Everything it creates is removed on exit.
#
#   QS_BACKEND_IMAGE=pim-qs-backend:ci QS_WEB_IMAGE=pim-qs-web:ci QS_SANDBOXD_IMAGE=pim-qs-sandboxd:ci bash scripts/quickstart/smoke-external.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/deploy/quickstart"
# Refuse before registering any cleanup, so a developer's real .env is never clobbered or removed by this smoke.
if [ -e .env ]; then
	echo "QS_EXT_SMOKE FAILED: deploy/quickstart/.env already exists; refusing to run so it is never clobbered" >&2
	exit 1
fi
PROJECT="pim-qs-ext-${QS_RUN_ID:-$$}"
BACKEND="${QS_BACKEND_IMAGE:?set QS_BACKEND_IMAGE to the locally built backend image}"
WEB="${QS_WEB_IMAGE:?set QS_WEB_IMAGE to the locally built web image}"
SANDBOXD="${QS_SANDBOXD_IMAGE:?set QS_SANDBOXD_IMAGE to the locally built sandboxd image}"
COMPOSE=(docker compose --project-name "$PROJECT" -f "$ROOT/deploy/quickstart/compose.external.yaml")
EXT_NET="${PROJECT}-extnet"
PG_CONTAINER="${PROJECT}-postgres"
PGB_CONTAINER="${PROJECT}-pgbouncer"
S3_CONTAINER="${PROJECT}-s3"
PG_IMAGE="postgres:17.2-alpine"
# The pinned Chainguard MinIO the Langfuse stack uses (deploy/langfuse/compose.yaml): it ships both `minio` and `mc`,
# and upstream `minio/minio` is no longer pullable without a login.
MINIO_IMAGE="cgr.dev/chainguard/minio@sha256:b9b1cce81a4a6cc9bf250e68d621cc0b9fb8ed15aefe18fcd1840525eab6a81a"
# Synthetic, URL-safe credentials for the local containers only.
SUPER_PASSWORD="qs-ext-super-secret"
OWNER_PASSWORD="qs-ext-owner-secret"
MIGRATOR_PASSWORD="qs-ext-migrator-secret"
ALL_PASSWORD="qs-ext-all-secret"
PGBOUNCER_PASSWORD="qs-ext-pooler-secret"
S3_ACCESS_KEY="pim-smoke-access"
S3_SECRET_KEY="qs-ext-s3-secret-value"
S3_BUCKET="pim-objects"
QS_TMP="$(mktemp -d)"
CREATED_ENV=0

cleanup() {
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
	docker rm -f "$PG_CONTAINER" "$PGB_CONTAINER" "$S3_CONTAINER" >/dev/null 2>&1 || true
	docker network rm "$EXT_NET" >/dev/null 2>&1 || true
	leftover="$(docker volume ls -q --filter "name=^${PROJECT}" || true)"
	if [ -n "$leftover" ]; then
		echo "QS_EXT_SMOKE cleanup: removing leftover volumes for $PROJECT" >&2
		docker volume rm $leftover >/dev/null 2>&1 || true
	fi
	if [ "$CREATED_ENV" = "1" ]; then
		rm -f .env runtime.env
	fi
	if [ -n "${QS_TMP:-}" ] && [ -d "$QS_TMP" ]; then
		rm -rf "$QS_TMP"
	fi
}
trap cleanup EXIT

fail() { echo "QS_EXT_SMOKE FAILED: $*" >&2; exit 1; }

wait_healthy() {
	for _ in $(seq 1 90); do
		all=1
		for svc in pim web sandboxd; do
			cid="$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null || true)"
			[ -n "$cid" ] || { all=0; break; }
			health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid")"
			[ "$health" = "healthy" ] || { all=0; break; }
		done
		[ "$all" = "1" ] && return 0
		sleep 5
	done
	"${COMPOSE[@]}" ps || true
	"${COMPOSE[@]}" logs --tail=120 pim web sandboxd || true
	fail "services did not become healthy in time"
}

from_env() { sed -n "s/^$1=//p" .env | head -n 1; }

echo "QS_EXT_SMOKE project=$PROJECT backend=$BACKEND web=$WEB sandboxd=$SANDBOXD (local containers only; no live accounts)"

# The managed-style PostgreSQL: PostgreSQL 17 whose databases' owner is a non-superuser with CREATEROLE, as Neon's
# `neondb_owner` is. The superuser exists only to set that owner up (and to read rows back for the checks that must see
# past row-level security, as a provider console would); Pim itself never uses it.
docker network create "$EXT_NET" >/dev/null
docker run -d --name "$PG_CONTAINER" --network "$EXT_NET" \
	-e POSTGRES_PASSWORD="$SUPER_PASSWORD" -e POSTGRES_DB=pim "$PG_IMAGE" >/dev/null
for _ in $(seq 1 60); do
	docker exec "$PG_CONTAINER" pg_isready -U postgres -d pim >/dev/null 2>&1 && break
	sleep 2
done
docker exec "$PG_CONTAINER" pg_isready -U postgres -d pim >/dev/null 2>&1 || fail "external PostgreSQL did not become ready"
docker exec -i "$PG_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 >/dev/null <<SQL
CREATE ROLE neondb_owner LOGIN PASSWORD '${OWNER_PASSWORD}' CREATEROLE NOSUPERUSER NOBYPASSRLS NOCREATEDB;
ALTER DATABASE pim OWNER TO neondb_owner;
SQL
echo "QS_EXT_SMOKE external PostgreSQL ready; neondb_owner (non-superuser, CREATEROLE) owns the pim database"

# The pooler's own auth login and lookup, as a managed pooler provides: only `pgbouncer_auth` may read password hashes.
docker exec -i "$PG_CONTAINER" psql -U postgres -d pim -v ON_ERROR_STOP=1 >/dev/null <<SQL
CREATE ROLE pgbouncer_auth LOGIN PASSWORD '${PGBOUNCER_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
GRANT CONNECT ON DATABASE pim TO pgbouncer_auth;
CREATE SCHEMA pgbouncer AUTHORIZATION postgres;
CREATE FUNCTION pgbouncer.get_auth(p_usename TEXT) RETURNS TABLE(usename name, passwd text) AS
\$\$ SELECT usename::name, passwd::text FROM pg_catalog.pg_shadow WHERE usename = p_usename \$\$
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog;
REVOKE ALL ON FUNCTION pgbouncer.get_auth(TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA pgbouncer TO pgbouncer_auth;
GRANT EXECUTE ON FUNCTION pgbouncer.get_auth(TEXT) TO pgbouncer_auth;
SQL
# The auth user's entry is its PLAINTEXT password, as in deploy/compose: PgBouncer logs into PostgreSQL as
# `pgbouncer_auth` to run auth_query, and client-side SCRAM-SHA-256 to the server cannot be done with the server-side
# verifier hash stored in pg_authid.
printf '"pgbouncer_auth" "%s"\n' "$PGBOUNCER_PASSWORD" > "$QS_TMP/userlist.txt"
chmod 644 "$QS_TMP/userlist.txt"

# PgBouncer in transaction mode with strict startup parameters — crucially no `statement_timeout` in
# ignore_startup_parameters, so a client sending it at startup fails exactly as it would on Neon's `-pooler` endpoint.
cat > "$QS_TMP/pgbouncer.ini" <<EOF
[databases]
pim = host=${PG_CONTAINER} port=5432 dbname=pim

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = 6432
auth_type = scram-sha-256
auth_user = pgbouncer_auth
auth_query = SELECT usename, passwd FROM pgbouncer.get_auth(\$1)
auth_file = /etc/pgbouncer/userlist.txt
pool_mode = transaction
default_pool_size = 20
max_client_conn = 200
server_reset_query = DISCARD ALL
max_prepared_statements = 200
admin_users = pgbouncer_auth
stats_users = pgbouncer_auth
log_connections = 0
log_disconnections = 0
EOF
chmod 644 "$QS_TMP/pgbouncer.ini"
# The compose stack's pinned pooler image (deploy/compose/compose.yaml), with the entrypoint overridden to the binary
# itself: the image's default entrypoint would write /etc/pgbouncer/pgbouncer.ini, which fails on the read-only mount.
docker run -d --name "$PGB_CONTAINER" --network "$EXT_NET" --entrypoint pgbouncer \
	-v "$QS_TMP/pgbouncer.ini:/etc/pgbouncer/pgbouncer.ini:ro" \
	-v "$QS_TMP/userlist.txt:/etc/pgbouncer/userlist.txt:ro" \
	edoburu/pgbouncer:v1.23.1-p2 /etc/pgbouncer/pgbouncer.ini >/dev/null
echo "QS_EXT_SMOKE PgBouncer started in transaction mode (strict startup parameters)"

# The S3-compatible store and its bucket, with synthetic root access keys for this run alone.
docker run -d --name "$S3_CONTAINER" --network "$EXT_NET" -v "${PROJECT}-s3-data:/data" \
	-e MINIO_ROOT_USER="$S3_ACCESS_KEY" -e MINIO_ROOT_PASSWORD="$S3_SECRET_KEY" \
	--entrypoint sh "$MINIO_IMAGE" -c 'minio server --address ":9000" --console-address ":9001" /data' >/dev/null
docker run --rm --network "$EXT_NET" --entrypoint sh "$MINIO_IMAGE" -c '
	until mc alias set ext "http://'"$S3_CONTAINER"':9000" "$1" "$2" >/dev/null 2>&1; do sleep 2; done
	mc mb "ext/'"$S3_BUCKET"'" >/dev/null
' sh "$S3_ACCESS_KEY" "$S3_SECRET_KEY" || fail "could not create the S3 bucket"
echo "QS_EXT_SMOKE S3-compatible store ready with bucket $S3_BUCKET"

# The role bootstrap, twice, as the non-superuser owner: idempotency and non-superuser compatibility are the point.
for run in 1 2; do
	docker run --rm --network "$EXT_NET" -v "$ROOT/deploy/quickstart:/qs:ro" \
		-e PIM_MIGRATOR_DB_PASSWORD="$MIGRATOR_PASSWORD" -e PIM_ALL_DB_PASSWORD="$ALL_PASSWORD" \
		-e PGHOST="$PG_CONTAINER" -e PGUSER=neondb_owner -e PGPASSWORD="$OWNER_PASSWORD" -e PGDATABASE=pim \
		--entrypoint sh "$PG_IMAGE" /qs/bootstrap-external-pg.sh \
		|| fail "bootstrap-external-pg.sh failed on run $run as neondb_owner"
done
echo "QS_EXT_SMOKE bootstrap-external-pg.sh succeeded twice as neondb_owner"

# The pooler answers with pim_all_login's password (the roles exist now, after the bootstrap).
for _ in $(seq 1 30); do
	docker run --rm --network "$EXT_NET" -e PGPASSWORD="$ALL_PASSWORD" "$PG_IMAGE" \
		psql -h "$PGB_CONTAINER" -p 6432 -U pim_all_login -d pim -tAc "SELECT 1" >/dev/null 2>&1 && break
	sleep 2
done
if ! docker run --rm --network "$EXT_NET" -e PGPASSWORD="$ALL_PASSWORD" "$PG_IMAGE" \
	psql -h "$PGB_CONTAINER" -p 6432 -U pim_all_login -d pim -tAc "SELECT 1" >/dev/null 2>&1; then
	docker logs "$PGB_CONTAINER" >&2 || true
	fail "PgBouncer did not answer as pim_all_login"
fi
echo "QS_EXT_SMOKE PgBouncer answers as pim_all_login"

# The real init.sh writes .env (its local database passwords stay unused by the external stack), then the external values
# join it; re-running init.sh refreshes runtime.env from the edited .env, as an operator would.
echo "QS_EXT_SMOKE project=$PROJECT backend=$BACKEND web=$WEB sandboxd=$SANDBOXD"
CREATED_ENV=1
./init.sh http://localhost:8088 --image "$BACKEND" --web-image "$WEB" --sandboxd-image "$SANDBOXD" >/dev/null
cat >> .env <<EOF
PIM_DATABASE_URL=postgres://pim_all_login:${ALL_PASSWORD}@${PGB_CONTAINER}:6432/pim
PIM_MIGRATOR_DATABASE_URL=postgres://pim_migrator:${MIGRATOR_PASSWORD}@${PG_CONTAINER}:5432/pim
EXTERNAL_PG_ADMIN_URL=postgres://neondb_owner:${OWNER_PASSWORD}@${PG_CONTAINER}:5432/pim
PIM_S3_ENDPOINT=http://${S3_CONTAINER}:9000
PIM_S3_BUCKET=${S3_BUCKET}
PIM_S3_REGION=auto
PIM_S3_ACCESS_KEY=${S3_ACCESS_KEY}
PIM_S3_SECRET_KEY=${S3_SECRET_KEY}
EOF
init_status=0
./init.sh http://localhost:8088 >/dev/null 2>&1 || init_status=$?
[ "$init_status" = "1" ] || fail "re-running init.sh against an existing .env exited $init_status (want 1, the not-overwriting refusal)"
for forbidden in PIM_MIGRATOR_DATABASE_URL EXTERNAL_PG_ADMIN_URL POSTGRES_SUPERUSER_PASSWORD PIM_MIGRATOR_DB_PASSWORD PIM_ALL_DB_PASSWORD; do
	grep -q "^${forbidden}=" runtime.env && fail "runtime.env carries $forbidden"
	[ -n "$(from_env "$forbidden" || true)" ] || fail ".env is missing $forbidden (init did not run as expected)"
done
grep -q "^PIM_DATABASE_URL=postgres://pim_all_login:[^@]*@${PGB_CONTAINER}:6432/pim$" runtime.env || fail "runtime.env does not carry the pooled PIM_DATABASE_URL"
grep -q "^PIM_S3_ENDPOINT=http://${S3_CONTAINER}:9000$" runtime.env || fail "runtime.env does not carry PIM_S3_ENDPOINT"
echo "QS_EXT_SMOKE runtime.env: pooled PIM_DATABASE_URL + PIM_S3_* present; migrator URL and EXTERNAL_PG_ADMIN_URL stripped"

# Boot: compose creates its networks and containers first, so the external containers can join the stack's internal
# network (where `pim` and the migrator reach them by container name) before anything starts.
"${COMPOSE[@]}" create >/dev/null
for container in "$PG_CONTAINER" "$PGB_CONTAINER" "$S3_CONTAINER"; do
	docker network connect "${PROJECT}_internal" "$container" || fail "could not attach $container to the stack network"
done
"${COMPOSE[@]}" up -d
wait_healthy
echo "QS_EXT_SMOKE healthy: pim web sandboxd (migrator completed on the direct endpoint; pim booted through the pooler + S3)"

# The sandbox sidecar: healthy by its own --healthcheck, and reachable from pim with the secret, as codemode reaches it.
"${COMPOSE[@]}" exec -T sandboxd sandboxd --healthcheck || fail "sandboxd --healthcheck failed"
"${COMPOSE[@]}" exec -T pim node -e 'fetch(process.env.PIM_SANDBOXD_URL + "/status", { headers: { authorization: "Bearer " + process.env.PIM_SANDBOXD_SECRET } }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' || fail "pim cannot reach sandboxd /status with PIM_SANDBOXD_SECRET"
echo "QS_EXT_SMOKE sandboxd: --healthcheck passes and pim reaches /status with the secret (codemode's path)"

# Edge HTTP, loopback only: the web app at the root, backend readiness through Caddy.
web_code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8088/)"
web_type="$(curl -s -o /dev/null -w '%{content_type}' http://127.0.0.1:8088/)"
[ "$web_code" = "200" ] || fail "edge web returned $web_code"
case "$web_type" in text/html*) ;; *) fail "edge web content type is $web_type";; esac
api_code="$(curl -s -o "$QS_TMP/health.json" -w '%{http_code}' http://127.0.0.1:8088/health || true)"
[ "$api_code" = "200" ] || fail "edge backend /health returned $api_code (want 200)"
QS_TMP="$QS_TMP" python3 - <<'PY' || fail "edge backend /health body is not JSON {\"ok\":true}"
import json, os
body = json.load(open(os.path.join(os.environ["QS_TMP"], "health.json")))
assert body.get("ok") is True, f"/health body is {body!r}"
PY
echo "QS_EXT_SMOKE edge: web=$web_code ($web_type) backend_health=$api_code ok=true"

# Credential scoping: the resolved configuration first (what compose would run), then the actual containers.
"${COMPOSE[@]}" config --format json > "$QS_TMP/compose-config.json"
QS_TMP="$QS_TMP" PG_CONTAINER="$PG_CONTAINER" PGB_CONTAINER="$PGB_CONTAINER" S3_CONTAINER="$S3_CONTAINER" \
	MIGRATOR_PASSWORD="$MIGRATOR_PASSWORD" ALL_PASSWORD="$ALL_PASSWORD" OWNER_PASSWORD="$OWNER_PASSWORD" \
	SUPER_PASSWORD="$SUPER_PASSWORD" S3_BUCKET="$S3_BUCKET" S3_ACCESS_KEY="$S3_ACCESS_KEY" S3_SECRET_KEY="$S3_SECRET_KEY" python3 - <<'PY'
import json, os
env = {}
for line in open(".env"):
    if "=" in line and not line.startswith("#"):
        k, v = line.strip().split("=", 1)
        env[k] = v
config = json.load(open(os.path.join(os.environ["QS_TMP"], "compose-config.json")))
services = config["services"]
assert "postgres" not in services, "external stack unexpectedly defines a local postgres service"
volumes = config.get("volumes") or {}
for name in ("pim-objects", "postgres-data"):
    assert name not in volumes, f"external stack unexpectedly defines the local volume {name}"
# Values that must never reach the long-lived pim process: the migrator's direct URL, the bootstrap admin URL, every
# operator password (by value, which also covers URLs built from them), and a local object directory.
forbidden_values = [env["PIM_MIGRATOR_DATABASE_URL"], env["EXTERNAL_PG_ADMIN_URL"],
                    os.environ["MIGRATOR_PASSWORD"], os.environ["OWNER_PASSWORD"], os.environ["SUPER_PASSWORD"],
                    env.get("PIM_MIGRATOR_DB_PASSWORD", ""), env.get("POSTGRES_SUPERUSER_PASSWORD", "")]
forbidden_values = [v for v in forbidden_values if v]

def env_of(svc):
    return services[svc].get("environment") or {}

pim = env_of("pim")
blob = json.dumps(pim)
assert "@%s:6432/pim" % os.environ["PGB_CONTAINER"] in blob, "pim resolved environment does not carry the pooled PIM_DATABASE_URL"
assert "http://%s:9000" % os.environ["S3_CONTAINER"] in blob, "pim resolved environment does not carry PIM_S3_ENDPOINT"
assert pim.get("PIM_S3_BUCKET") == os.environ["S3_BUCKET"], "pim resolved PIM_S3_BUCKET is wrong"
assert pim.get("PIM_S3_REGION") == "auto", "pim resolved PIM_S3_REGION is not auto"
for name in ("PIM_MIGRATOR_DATABASE_URL", "EXTERNAL_PG_ADMIN_URL", "PIM_OBJECT_STORE_DIR", "POSTGRES_SUPERUSER_PASSWORD"):
    assert name not in pim, f"pim resolved environment names {name}"
for value in forbidden_values:
    assert value not in blob, "pim resolved environment carries a migrator/admin credential value"
# The migrator alone holds its direct URL, unwrapped, on the direct port (never the pooler).
migrator = json.dumps(env_of("migrator"))
assert "@%s:5432/pim" % os.environ["PG_CONTAINER"] in migrator, "migrator resolved environment does not carry the direct PIM_MIGRATOR_DATABASE_URL"
assert "pim_migrator" in migrator, "migrator resolved environment does not name its own login"
assert os.environ["ALL_PASSWORD"] not in migrator, "migrator resolved environment carries the pim_all_login password"
for svc in ("web", "caddy"):
    assert not services[svc].get("env_file"), f"{svc} unexpectedly reads an env file"
    blob = json.dumps(env_of(svc))
    for value in forbidden_values + [os.environ["ALL_PASSWORD"], os.environ["S3_SECRET_KEY"]]:
        assert value not in blob, f"{svc} resolved environment carries a credential value"
# sandboxd holds only its own secret (and its bind), and pim names its address: codemode's wiring.
sb = env_of("sandboxd")
assert set(sb) <= {"PIM_SANDBOXD_BIND", "PIM_SANDBOXD_SECRET"}, f"sandboxd resolved environment names {sorted(sb)}"
assert sb.get("PIM_SANDBOXD_SECRET") == env.get("PIM_SANDBOXD_SECRET"), "sandboxd resolved secret is not .env's PIM_SANDBOXD_SECRET"
assert not services["sandboxd"].get("env_file"), "sandboxd unexpectedly reads an env file"
for value in forbidden_values + [os.environ["ALL_PASSWORD"], os.environ["S3_SECRET_KEY"]]:
    assert value not in json.dumps(sb), "sandboxd resolved environment carries a credential value"
assert pim.get("PIM_SANDBOXD_URL") == "http://sandboxd:8080", "pim resolved environment does not name sandboxd's address"
print("QS_EXT_SMOKE resolved config: no local postgres/volume; pim carries pooled DB + S3 only; migrator carries only its direct URL; web/caddy carry no credentials; sandboxd carries only its secret")
PY

"${COMPOSE[@]}" exec -T pim node -e '
	const names = Object.keys(process.env);
	for (const forbidden of ["PIM_MIGRATOR_DATABASE_URL", "EXTERNAL_PG_ADMIN_URL", "PIM_OBJECT_STORE_DIR", "POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD"]) {
		if (names.includes(forbidden)) { console.error("live pim environment carries " + forbidden); process.exit(1); }
	}
	if (!(process.env.PIM_DATABASE_URL ?? "").includes(":6432/pim")) { console.error("live pim PIM_DATABASE_URL is not the pooled endpoint"); process.exit(1); }
	if (process.env.PIM_S3_REGION !== "auto" || !(process.env.PIM_S3_ENDPOINT ?? "").includes(":9000")) { console.error("live pim S3 configuration is missing"); process.exit(1); }
' || fail "live pim container environment check failed (see above)"
echo "QS_EXT_SMOKE actual containers: live pim carries the pooled URL + S3 config and none of the migrator/admin names"

# sandboxd's live environment by name (the slim image has `env`, no node): only its secret, no operator credential.
SB_NAMES="$("${COMPOSE[@]}" exec -T sandboxd env | cut -d= -f1)"
for forbidden in POSTGRES_SUPERUSER_PASSWORD PIM_MIGRATOR_DB_PASSWORD PIM_ALL_DB_PASSWORD PIM_MIGRATOR_DATABASE_URL PIM_S3_SECRET_KEY PIM_S3_ACCESS_KEY; do
	case "$SB_NAMES" in *"$forbidden"*) fail "actual sandboxd container environment carries $forbidden";; esac
done
echo "QS_EXT_SMOKE actual containers: sandboxd carries none of the operator/migrator/S3 credential names"

# Least privilege: pim_all_login is neither superuser nor BYPASSRLS, row security hides every account through the
# transaction pooler, and its password does not open the migrator login on the direct endpoint.
priv="$(docker exec "$PG_CONTAINER" psql -U postgres -d pim -tAc "SELECT rolsuper::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname = 'pim_all_login'")"
[ "$priv" = "false,false" ] || fail "pim_all_login privileges are $priv (want false,false)"
visible="$(docker run --rm --network "${PROJECT}_internal" -e PGPASSWORD="$ALL_PASSWORD" "$PG_IMAGE" psql -h "$PGB_CONTAINER" -p 6432 -U pim_all_login -d pim -tAc "SELECT count(*) FROM pim_app.accounts")"
[ "$visible" = "0" ] || fail "pim_all_login through the pooler without an owner sees $visible account rows (want 0 under row-level security)"
"${COMPOSE[@]}" exec -T -e QS_PG_HOST="$PG_CONTAINER" -e QS_ALL_PASSWORD="$ALL_PASSWORD" pim node --input-type=module -e "
	import { createRequire } from 'node:module';
	const pg = createRequire('/app/packages/server/package.json')('pg');
	const configFor = (user, password) => ({ host: process.env.QS_PG_HOST, port: 5432, database: 'pim', user, password, connectionTimeoutMillis: 5000 });
	(async () => {
		try {
			const own = new pg.Client(configFor('pim_all_login', process.env.QS_ALL_PASSWORD));
			await own.connect();
			const me = await own.query('SELECT current_user AS u');
			await own.end();
			if (me.rows[0].u !== 'pim_all_login') throw new Error('connected as ' + me.rows[0].u);
		} catch (e) {
			console.error('pim_all_login could not connect with its own password direct (' + (e && e.code ? e.code : 'error') + ')');
			process.exit(1);
		}
		const client = new pg.Client(configFor('pim_migrator', process.env.QS_ALL_PASSWORD));
		try {
			await client.connect();
			await client.query('SELECT current_user');
			await client.end().catch(() => {});
			console.error('pim_all_login password opened the pim_migrator login');
			process.exit(1);
		} catch (e) {
			if (!e || e.code !== '28P01') {
				console.error('want 28P01 for pim_migrator with the pim_all_login password, got ' + (e && e.code ? e.code : 'error'));
				process.exit(1);
			}
		}
	})().catch(() => process.exit(1));
" || fail "pim_all_login password isolation failed (see above)"
echo "QS_EXT_SMOKE privilege: pim_all_login is NOSUPERUSER NOBYPASSRLS, RLS-hidden through the pooler, and its password is rejected (28P01) by pim_migrator"

# Synthetic persistence: one account row in the external database and one object written through Pim's own
# S3ObjectStore (region auto, as R2) into the bucket — verified by reading the bucket directly, bypassing Pim.
docker exec -i "$PG_CONTAINER" psql -U postgres -d pim -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
INSERT INTO pim_app.accounts (owner_id, username, role, status) VALUES ('o_extsmoke', 'ext-smoke', 'member', 'active')
ON CONFLICT (owner_id) DO NOTHING;
SQL
"${COMPOSE[@]}" run --rm --no-deps --entrypoint node pim --import tsx -e "
	import('/app/packages/app/src/objects.ts').then(async (m) => {
		const store = new m.S3ObjectStore(process.env.PIM_S3_BUCKET, { endpoint: process.env.PIM_S3_ENDPOINT, region: process.env.PIM_S3_REGION, credentials: { accessKeyId: process.env.PIM_S3_ACCESS_KEY, secretAccessKey: process.env.PIM_S3_SECRET_KEY } });
		await store.put('o_extsmoke/probe.txt', Buffer.from('ext-object-bytes'), { contentType: 'text/plain' });
	}).catch((e) => { console.error(String(e)); process.exit(4); });
" || fail "could not write the probe object through S3ObjectStore"
s3_cat() {
	docker run --rm --network "${PROJECT}_internal" --entrypoint sh "$MINIO_IMAGE" -c '
		mc alias set ext "http://'"$S3_CONTAINER"':9000" "$1" "$2" >/dev/null 2>&1 && mc cat "ext/'"$S3_BUCKET"'/o_extsmoke/probe.txt"
	' sh "$S3_ACCESS_KEY" "$S3_SECRET_KEY"
}
[ "$(s3_cat)" = "ext-object-bytes" ] || fail "probe object is not in the S3 bucket as written through Pim"
echo "QS_EXT_SMOKE synthetic account + object written (object verified directly in the bucket)"

# Recreate only pim, as an image update or restart would: with no local database or object volume, everything must
# still be there afterwards — in PostgreSQL and in the bucket.
"${COMPOSE[@]}" up -d --force-recreate pim
wait_healthy
kept="$(docker exec "$PG_CONTAINER" psql -U postgres -d pim -tAc "SELECT count(*) FROM pim_app.accounts WHERE owner_id = 'o_extsmoke'")"
[ "$kept" = "1" ] || fail "synthetic account did not survive pim recreation (count=$kept)"
[ "$(s3_cat)" = "ext-object-bytes" ] || fail "probe object did not survive pim recreation"
if docker volume ls --format '{{.Name}}' | grep -E "^${PROJECT}_(pim-objects|postgres-data)$" >/dev/null; then
	fail "a local database/object volume exists for the external stack"
fi
echo "QS_EXT_SMOKE persistence: account row and bucket object survived --force-recreate pim, with no local volumes"

# Graceful stop honours the runner's grace period, then nothing is left running (the trap removes the rest).
"${COMPOSE[@]}" stop
running="$("${COMPOSE[@]}" ps --status running -q pim || true)"
[ -z "$running" ] || fail "pim still running after compose stop"
echo "QS_EXT_SMOKE PASS project=$PROJECT (cleanup runs on exit)"
