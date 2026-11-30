#!/usr/bin/env bash
# Transitional: the old path of hostopsd's installer (docs/operations.md, "Transitional paths").
# Runs services/hostopsd/install.sh, which rewrites the systemd unit to point at services/hostopsd/hostopsd.js.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
echo "install.sh: started through the transitional path sandbox-manager/hostopsd/install.sh; forwarding to services/hostopsd/install.sh" >&2
exec "$here/../../services/hostopsd/install.sh" "$@"
