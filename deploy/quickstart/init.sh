#!/bin/sh
# Writes deploy/quickstart/.env from env.example with every CHANGE_ME replaced by a fresh random value, once: an existing .env is never overwritten, because its keys open what is already
# stored (PIM_KEK_K1 above all) and every browser's push subscription is bound to the VAPID public key. Then it prints what to run.
# It also writes runtime.env beside it: .env with the operator database passwords (superuser, migrator, pim_all_login as a
# standalone variable) removed — and, for an external managed database (compose.external.yaml), PIM_MIGRATOR_DATABASE_URL and
# EXTERNAL_PG_ADMIN_URL too, so the long-lived pim process holds only its own pooled login. Only the pim service reads
# runtime.env, so a compromised app process never holds credentials for logins more powerful than its own; PostgreSQL and the
# one-shot migrator keep their own scoped environment in compose.yaml / compose.external.yaml.
#
#   ./init.sh http://localhost:8088                 # a trial on this machine: plain HTTP on 127.0.0.1:8088 (a browser treats localhost as secure, so passkeys work)
#   ./init.sh https://pim.example.com               # a VPS whose DNS points here and whose ports 80 and 443 are open: Caddy gets the certificate
#   ./init.sh http://localhost:8088 --image pim:local --web-image pim-web:local --sandboxd-image pim-sandboxd:local    # images built from this checkout
set -eu
cd "$(dirname "$0")"
usage() { echo "usage: init.sh <public URL, such as http://localhost:8088 or https://pim.example.com> [--image <pim image>] [--web-image <web image>] [--sandboxd-image <sandboxd image>]" >&2; exit 2; }
[ $# -ge 1 ] || usage
url="${1%/}"
shift
image="ghcr.io/ajac-zero/pim:stable"
web="ghcr.io/ajac-zero/pim-web:stable"
sandboxd="ghcr.io/ajac-zero/pim-sandboxd:stable"
while [ $# -gt 0 ]; do
	case "$1" in
		--image) [ $# -ge 2 ] || usage; image="$2"; shift 2 ;;
		--web-image) [ $# -ge 2 ] || usage; web="$2"; shift 2 ;;
		--sandboxd-image) [ $# -ge 2 ] || usage; sandboxd="$2"; shift 2 ;;
		*) usage ;;
	esac
done
case "$url" in
	http://*|https://*) ;;
	*) usage ;;
esac
# runtime.env is derived from .env every time (never the other way round), so an install made before it existed gains it by
# re-running init.sh: .env itself is still never overwritten, and this still exits 1 to say so.
write_runtime_env() {
	umask 077
	# Write beside runtime.env, force mode 600 on the new file, then rename over it: refreshing an existing
	# runtime.env with looser permissions would otherwise keep them, because umask only applies at creation.
	tmp="runtime.env.tmp.$$"
	{ echo "# Derived by init.sh from .env for the pim service only: the operator database passwords are removed (see init.sh). Do not edit; edit .env and re-run init.sh."; grep -v -E '^[[:space:]]*(export[[:space:]]+)?(POSTGRES_SUPERUSER_PASSWORD|PIM_MIGRATOR_DB_PASSWORD|PIM_ALL_DB_PASSWORD|PIM_MIGRATOR_DATABASE_URL|EXTERNAL_PG_ADMIN_URL)=' .env || true; } > "$tmp"
	chmod 600 "$tmp"
	mv "$tmp" runtime.env
}
if [ -e .env ]; then
	write_runtime_env
	echo ".env exists in $(pwd); not overwriting it. Refreshed runtime.env from it: restart with: docker compose up -d" >&2
	exit 1
fi
scheme="${url%%://*}"
host="$(printf %s "$url" | sed -E 's|^[a-z]+://||; s|/.*$||')"
name="${host%%:*}"
case "$host" in *:*) port="${host##*:}" ;; *) port="" ;; esac
case "$url" in */*/*/*) echo "The public URL is an address without a path, such as https://pim.example.com" >&2; exit 2 ;; esac
if [ "$scheme" = https ]; then
	[ -z "$port" ] || { echo "An https address is served on port 443: leave the port out of $url" >&2; exit 2; }
	domain="$name"
	http_map="80:80"
	https_map="443:443"
else
	port="${port:-80}"
	domain=":$port"
	# A trial on this machine is not published to the network; any other host name or address is.
	case "$name" in
		localhost|127.0.0.1) http_map="127.0.0.1:$port:$port" ;;
		*) http_map="$port:$port" ;;
	esac
	https_map="127.0.0.1:8443:443"
fi
rand() { node -e 'process.stdout.write(require("crypto").randomBytes(24).toString("base64url"))' 2>/dev/null || openssl rand -hex 24; }
kek() { node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))' 2>/dev/null || openssl rand -base64 32; }
# The Web Push key pair (VAPID, ES256): the public point and the private scalar, base64url. Without node, push stays off until the two variables are set by hand.
vapid="$(node -e 'const e=require("crypto").createECDH("prime256v1");e.generateKeys();process.stdout.write(e.getPublicKey().toString("base64url")+" "+e.getPrivateKey().toString("base64url"))' 2>/dev/null || true)"
umask 077
while IFS= read -r line; do
	case "$line" in
		PIM_KEK_K1=CHANGE_ME) echo "PIM_KEK_K1=$(kek)" ;;
		PIM_VAPID_PUBLIC_KEY=) echo "PIM_VAPID_PUBLIC_KEY=${vapid%% *}" ;;
		PIM_VAPID_PRIVATE_KEY=) echo "PIM_VAPID_PRIVATE_KEY=${vapid#* }" ;;
		*=CHANGE_ME) echo "${line%%=*}=$(rand)" ;;
		PIM_IMAGE=*) echo "PIM_IMAGE=$image" ;;
		PIM_WEB_IMAGE=*) echo "PIM_WEB_IMAGE=$web" ;;
		PIM_SANDBOXD_IMAGE=*) echo "PIM_SANDBOXD_IMAGE=$sandboxd" ;;
		PIM_PUBLIC_URL=*) echo "PIM_PUBLIC_URL=$url" ;;
		PIM_DOMAIN=*) echo "PIM_DOMAIN=$domain" ;;
		PIM_HTTP_PORT_MAP=*) echo "PIM_HTTP_PORT_MAP=$http_map" ;;
		PIM_HTTPS_PORT_MAP=*) echo "PIM_HTTPS_PORT_MAP=$https_map" ;;
		*) echo "$line" ;;
	esac
done < env.example > .env
write_runtime_env
echo "Wrote $(pwd)/.env and $(pwd)/runtime.env for $url."
echo "Keep a copy of .env with your backups: without PIM_KEK_K1 sealed keys cannot be opened. runtime.env is derived from it (operator DB passwords removed) and can be regenerated by re-running init.sh."
cat <<NEXT

Start Pim (postgres, pim, web, sandboxd and caddy; the first start pulls the images and migrates the database, which takes a minute, and docker compose ps shows when pim is healthy):

  cd $(pwd) && docker compose up -d

Then make the first account, which is the admin's (it needs a one-time setup link from Pim's log):

  curl -s -X POST -H 'origin: $url' $url/auth/setup-link
  docker compose logs pim | grep -o 'http[^ "]*#claim=[^ "]*'

Open that link, make a passkey and save the recovery codes.

Give Pim a model, either way:
  - in the app: Settings → Model → sign in with ChatGPT (a Plus or Pro plan), or add a provider and its API key; or
  - in $(pwd)/.env: remove the # before PIM_DEFAULT_MODEL and a provider key (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY),
    then run: docker compose up -d

Optional: pair a computer for a shell, a browser and desktop control (Settings → Computer shows the command; it connects out, so nothing here needs an open port).
NEXT
if [ "$scheme" = http ] && [ "$name" != localhost ] && [ "$name" != 127.0.0.1 ]; then
	echo
	echo "Note: Pim answers only at its public address, and browsers offer passkeys only on https or localhost, so nobody can sign in at $url. Run init.sh again with https://<a host name> or, on this machine, http://localhost:$port."
fi
