#!/usr/bin/env bash
# Transitional: the old path of the sandbox manager's update script (docs/operations.md, "Transitional paths"). An installed
# hostopsd runs `<checkout>/sandbox-manager/up.sh` for a deploy, and the manager's `.env` stays beside it on an existing host;
# this links that file into the new directory, where Compose reads it, and runs the script from its new place.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
new=$here/../services/sandbox-manager
if [ -f "$here/.env" ] && [ ! -e "$new/.env" ]; then ln -s "$here/.env" "$new/.env"; fi
exec "$new/up.sh" "$@"
