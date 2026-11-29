#!/usr/bin/env bash
# Transitional: the old path of hostopsd's installer (docs/operations.md, "Transitional paths"). The manager's `.env` stays beside
# the old scripts on an existing host; this links it into the new directory, where the installer looks, and runs the installer from there.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
new=$here/../services/sandbox-manager
if [ -f "$here/.env" ] && [ ! -e "$new/.env" ]; then ln -s "$here/.env" "$new/.env"; fi
exec "$new/hostopsd/install.sh" "$@"
