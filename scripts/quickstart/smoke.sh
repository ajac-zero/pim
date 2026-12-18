#!/usr/bin/env bash
# Isolated smoke of the packaged Quickstart stack (docs/operations.md, "Quickstart"): disposable project, synthetic secrets
# only, loopback only. It builds nothing itself — QS_BACKEND_IMAGE / QS_WEB_IMAGE / QS_SANDBOXD_IMAGE name the locally built images under test —
# then runs the real init.sh, migrates, checks edge HTTP (web and backend readiness through Caddy), least-privilege logins
# and credential scoping in the resolved and actual container environments, a database + object roundtrip across container
# recreation (no re-init), captures idle per-service resources, stops gracefully, and cleans up everything it created.
#
#   QS_BACKEND_IMAGE=pim-qs-backend:ci QS_WEB_IMAGE=pim-qs-web:ci QS_SANDBOXD_IMAGE=pim-qs-sandboxd:ci bash scripts/quickstart/smoke.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT/deploy/quickstart"
# Refuse before registering any cleanup, so a developer's real .env is never clobbered or removed by this smoke.
if [ -e .env ]; then
	echo "QS_SMOKE FAILED: deploy/quickstart/.env already exists; refusing to run so it is never clobbered" >&2
	exit 1
fi
PROJECT="pim-qs-${QS_RUN_ID:-$$}"
BACKEND="${QS_BACKEND_IMAGE:?set QS_BACKEND_IMAGE to the locally built backend image}"
WEB="${QS_WEB_IMAGE:?set QS_WEB_IMAGE to the locally built web image}"
SANDBOXD="${QS_SANDBOXD_IMAGE:?set QS_SANDBOXD_IMAGE to the locally built sandboxd image}"
COMPOSE=(docker compose --project-name "$PROJECT" -f "$ROOT/deploy/quickstart/compose.yaml")
QS_TMP="$(mktemp -d)"
CREATED_ENV=0

cleanup() {
	"${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
	leftover="$(docker volume ls -q --filter "name=^${PROJECT}" || true)"
	if [ -n "$leftover" ]; then
		echo "QS_SMOKE cleanup: removing leftover volumes for $PROJECT" >&2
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

fail() { echo "QS_SMOKE FAILED: $*" >&2; exit 1; }

wait_healthy() {
	for _ in $(seq 1 90); do
		all=1
		for svc in postgres pim web sandboxd; do
			cid="$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null || true)"
			[ -n "$cid" ] || { all=0; break; }
			health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid")"
			[ "$health" = "healthy" ] || { all=0; break; }
		done
		[ "$all" = "1" ] && return 0
		sleep 5
	done
	"${COMPOSE[@]}" ps || true
	"${COMPOSE[@]}" logs --tail=120 pim postgres web sandboxd || true
	fail "services did not become healthy in time"
}

from_env() { sed -n "s/^$1=//p" .env | head -n 1; }

echo "QS_SMOKE project=$PROJECT backend=$BACKEND web=$WEB sandboxd=$SANDBOXD"
CREATED_ENV=1
./init.sh http://localhost:8088 --image "$BACKEND" --web-image "$WEB" --sandboxd-image "$SANDBOXD" >/dev/null
[ -f runtime.env ] || fail "init.sh did not write runtime.env"
for forbidden in POSTGRES_SUPERUSER_PASSWORD PIM_MIGRATOR_DB_PASSWORD PIM_ALL_DB_PASSWORD; do
	grep -q "^${forbidden}=" runtime.env && fail "runtime.env carries $forbidden"
	[ -n "$(from_env "$forbidden")" ] || fail ".env is missing $forbidden (init did not run as expected)"
done

"${COMPOSE[@]}" up -d
wait_healthy
echo "QS_SMOKE healthy: postgres pim web sandboxd (caddy depends on pim+web health; pim depends on sandboxd health)"

# The sandbox sidecar: healthy by its own --healthcheck, and reachable from pim with the secret, as codemode reaches it.
"${COMPOSE[@]}" exec -T sandboxd sandboxd --healthcheck || fail "sandboxd --healthcheck failed"
"${COMPOSE[@]}" exec -T pim node -e 'fetch(process.env.PIM_SANDBOXD_URL + "/status", { headers: { authorization: "Bearer " + process.env.PIM_SANDBOXD_SECRET } }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' || fail "pim cannot reach sandboxd /status with PIM_SANDBOXD_SECRET"
echo "QS_SMOKE sandboxd: --healthcheck passes and pim reaches /status with the secret (codemode's path)"

# Edge HTTP, loopback only: the web app at the root, backend readiness through Caddy.
web_code="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8088/)"
web_type="$(curl -s -o /dev/null -w '%{content_type}' http://127.0.0.1:8088/)"
[ "$web_code" = "200" ] || fail "edge web returned $web_code"
case "$web_type" in text/html*) ;; *) fail "edge web content type is $web_type";; esac
# /health is routed to pim:8080 by the Caddyfile and returns 200 {"ok":true} (packages/app/src/routes/core.ts).
# Assert both: a bare 200 could be the web SPA's HTML fallback, and 401/403 could hide a misrouted request.
api_code="$(curl -s -o "$QS_TMP/health.json" -w '%{http_code}' http://127.0.0.1:8088/health || true)"
[ "$api_code" = "200" ] || fail "edge backend /health returned $api_code (want 200)"
QS_TMP="$QS_TMP" python3 - <<'PY' || fail "edge backend /health body is not JSON {\"ok\":true}"
import json, os
body = json.load(open(os.path.join(os.environ["QS_TMP"], "health.json")))
assert body.get("ok") is True, f"/health body is {body!r}"
PY
echo "QS_SMOKE edge: web=$web_code ($web_type) backend_health=$api_code ok=true"

# Credential scoping: the resolved configuration first (what compose would run), then the actual containers.
"${COMPOSE[@]}" config --format json > "$QS_TMP/compose-config.json"
QS_TMP="$QS_TMP" python3 - <<'PY'
import json, os
env = {}
for line in open(".env"):
    if "=" in line and not line.startswith("#"):
        k, v = line.strip().split("=", 1)
        env[k] = v
config = json.load(open(os.path.join(os.environ["QS_TMP"], "compose-config.json")))
services = config["services"]
operator = {k: env[k] for k in ("POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD") if env.get(k)}

def env_of(svc):
    return services[svc].get("environment") or {}

def assert_neither(svc, names):
    environ = env_of(svc)
    blob = json.dumps(environ)
    for name in names:
        assert operator[name] not in blob, f"{svc} resolved environment carries the value of {name}"
        assert name not in blob, f"{svc} resolved environment names {name}"

# pim intentionally holds PIM_ALL_DB_PASSWORD's value inside its pim_all_login URLs
# (PIM_DATABASE_URL, PIM_APP_DATABASE_URL, PIM_FORGE_DATABASE_URL in compose.yaml), so its
# value must appear there; what must not appear is the superuser or migrator credential, by
# name or by value, nor PIM_ALL_DB_PASSWORD as a standalone environment key.
assert_neither("pim", ("POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD"))
assert "PIM_ALL_DB_PASSWORD" not in env_of("pim"), "pim resolved environment names PIM_ALL_DB_PASSWORD as a standalone key"
# web and caddy hold no operator database password at all, by name or by value.
for svc in ("web", "caddy"):
    assert_neither(svc, ("POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD"))
# migrator holds only its own pim_migrator login URL: no superuser or pim_all_login credential.
assert_neither("migrator", ("POSTGRES_SUPERUSER_PASSWORD", "PIM_ALL_DB_PASSWORD"))
# sandboxd holds only its own secret (and its bind): no operator database password by name or value, and no env file.
sb = env_of("sandboxd")
assert set(sb) <= {"PIM_SANDBOXD_BIND", "PIM_SANDBOXD_SECRET"}, f"sandboxd resolved environment names { sorted(sb) }"
assert sb.get("PIM_SANDBOXD_SECRET") == env.get("PIM_SANDBOXD_SECRET"), "sandboxd resolved secret is not .env's PIM_SANDBOXD_SECRET"
assert_neither("sandboxd", ("POSTGRES_SUPERUSER_PASSWORD", "PIM_MIGRATOR_DB_PASSWORD", "PIM_ALL_DB_PASSWORD"))
assert not services["sandboxd"].get("env_file"), "sandboxd unexpectedly reads an env file"
assert env_of("pim").get("PIM_SANDBOXD_URL") == "http://sandboxd:8080", "pim resolved environment does not name sandboxd's address"
print("QS_SMOKE resolved config: pim carries no superuser/migrator credential and no standalone PIM_ALL_DB_PASSWORD key; web/caddy carry no operator DB passwords; migrator carries only its own login URL; sandboxd carries only its secret")
PY

env_names() { # service, how to list its environment variable names
	case "$1" in
		caddy|sandboxd) "${COMPOSE[@]}" exec -T "$1" env | cut -d= -f1 ;;
		*) "${COMPOSE[@]}" exec -T "$1" node -e 'console.log(Object.keys(process.env).join("\n"))' ;;
	esac
}
for svc in pim web caddy sandboxd; do
	names="$(env_names "$svc")"
	for forbidden in POSTGRES_SUPERUSER_PASSWORD PIM_MIGRATOR_DB_PASSWORD PIM_ALL_DB_PASSWORD; do
		case "$names" in *"$forbidden"*) fail "actual $svc container environment carries $forbidden";; esac
	done
done
echo "QS_SMOKE actual containers: pim/web/caddy/sandboxd environments carry none of the operator DB password names"

# Least-privilege login: pim_all_login is neither superuser nor BYPASSRLS, sees no tenant rows without an owner, and its
# password does not open the migrator login.
ALL_PW="$(from_env PIM_ALL_DB_PASSWORD)"
priv="$(PGPASSWORD="$ALL_PW" "${COMPOSE[@]}" exec -T -e PGPASSWORD postgres psql -h 127.0.0.1 -U pim_all_login -d pim -tAc "SELECT rolsuper::text || ',' || rolbypassrls::text FROM pg_roles WHERE rolname = 'pim_all_login'")"
[ "$priv" = "false,false" ] || fail "pim_all_login privileges are $priv (want false,false)"
visible="$(PGPASSWORD="$ALL_PW" "${COMPOSE[@]}" exec -T -e PGPASSWORD postgres psql -h 127.0.0.1 -U pim_all_login -d pim -tAc "SELECT count(*) FROM pim_app.accounts")"
[ "$visible" = "0" ] || fail "pim_all_login without an owner sees $visible account rows (want 0 under row-level security)"
# Password isolation is tested over the real container network, from inside pim, where postgres:5432 hits the
# scram-sha-256 host rule. psql on loopback inside postgres would prove nothing: the image's default pg_hba
# trusts 127.0.0.1, so any password appears to work there. The password is read only from pim's own
# PIM_DATABASE_URL, inside the container, so it is never on a command line or printed.
"${COMPOSE[@]}" exec -T pim node --input-type=module -e "
	import { createRequire } from 'node:module';
	const pg = createRequire('/app/packages/server/package.json')('pg');
	const url = new URL(process.env.PIM_DATABASE_URL ?? '');
	const configFor = (user) => ({ host: url.hostname, port: url.port || 5432, database: url.pathname.replace(/^\//, ''), user, password: decodeURIComponent(url.password), connectionTimeoutMillis: 5000 });
	(async () => {
		try {
			const own = new pg.Client(configFor('pim_all_login'));
			await own.connect();
			const me = await own.query('SELECT current_user AS u');
			await own.end();
			if (me.rows[0].u !== 'pim_all_login') throw new Error('connected as ' + me.rows[0].u);
		} catch (e) {
			console.error('pim_all_login could not connect with its own password from pim (' + (e && e.code ? e.code : 'error') + ')');
			process.exit(1);
		}
		for (const user of ['pim_migrator', 'postgres']) {
			const client = new pg.Client(configFor(user));
			try {
				await client.connect();
				await client.query('SELECT current_user');
				await client.end().catch(() => {});
				console.error('pim_all_login password opened the ' + user + ' login');
				process.exit(1);
			} catch (e) {
				if (!e || e.code !== '28P01') {
					console.error('want 28P01 for ' + user + ' with the pim_all_login password, got ' + (e && e.code ? e.code : 'error'));
					process.exit(1);
				}
			}
		}
	})().catch(() => process.exit(1));
" || fail "pim_all_login password isolation failed (see above)"
echo "QS_SMOKE privilege: pim_all_login is NOSUPERUSER NOBYPASSRLS, RLS-hidden without an owner, and its password opens neither pim_migrator nor postgres over the container network"

# Synthetic persistence: one account row and one file-store object survive full container recreation without re-init.
"${COMPOSE[@]}" exec -T postgres psql -U postgres -d pim -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
INSERT INTO pim_app.accounts (owner_id, username, role, status) VALUES ('o_qssmoke', 'qs-smoke', 'member', 'active')
ON CONFLICT (owner_id) DO NOTHING;
SQL
# The mode travels through the container environment: compose run's arguments follow the entrypoint, not the script.
object_write() {
	"${COMPOSE[@]}" run --rm --no-deps -e QSMODE=write --entrypoint node pim --import tsx -e "
		import('/app/packages/app/src/objects.ts').then(async (m) => {
			const store = new m.FileObjectStore('/data/objects');
			if (process.env.QSMODE === 'write') await store.put('o_qssmoke/probe.txt', Buffer.from('qs-object-bytes'), { contentType: 'text/plain' });
			else { const got = await store.get('o_qssmoke/probe.txt'); if (!got || Buffer.from(got.body).toString() !== 'qs-object-bytes') process.exit(3); }
		}).catch((e) => { console.error(String(e)); process.exit(4); });
	"
}
object_read() {
	"${COMPOSE[@]}" run --rm --no-deps --entrypoint node pim --import tsx -e "
		import('/app/packages/app/src/objects.ts').then(async (m) => {
			const store = new m.FileObjectStore('/data/objects');
			const got = await store.get('o_qssmoke/probe.txt');
			if (!got || Buffer.from(got.body).toString() !== 'qs-object-bytes') process.exit(3);
		}).catch((e) => { console.error(String(e)); process.exit(4); });
	"
}
object_write
echo "QS_SMOKE synthetic account + object written"

"${COMPOSE[@]}" up -d --force-recreate
wait_healthy
kept="$( "${COMPOSE[@]}" exec -T postgres psql -U postgres -d pim -tAc "SELECT count(*) FROM pim_app.accounts WHERE owner_id = 'o_qssmoke'" )"
[ "$kept" = "1" ] || fail "synthetic account did not survive recreation (count=$kept)"
object_read
echo "QS_SMOKE persistence: account row and file object survived --force-recreate with no re-init"

# Idle resources at rest (indicative only: a shared CI runner, one measurement, no load). No sizing claim is made from this.
resources() {
	docker stats --no-stream --format 'QS_RESOURCE {{.Name}} mem={{.MemUsage}} cpu={{.CPUPerc}}' $("${COMPOSE[@]}" ps -q) || true
	"${COMPOSE[@]}" exec -T postgres psql -U postgres -d pim -tAc "SELECT 'QS_RESOURCE postgres connections=' || count(*) FROM pg_stat_activity" || true
}
resources | tee "$QS_TMP/resources.txt"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
	{ echo "### Quickstart smoke resources (idle, one sample, shared runner — indicative only)"; cat "$QS_TMP/resources.txt"; } >> "$GITHUB_STEP_SUMMARY"
fi

# Graceful stop honours the runner's grace period, then nothing is left running.
"${COMPOSE[@]}" stop
running="$("${COMPOSE[@]}" ps --status running -q pim || true)"
[ -z "$running" ] || fail "pim still running after compose stop"
echo "QS_SMOKE PASS project=$PROJECT (cleanup runs on exit)"
