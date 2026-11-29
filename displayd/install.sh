#!/usr/bin/env bash
# Transitional: the old path of displayd's installer (docs/operations.md, "Transitional paths"). Runs the installer from its new place.
exec "$(dirname "${BASH_SOURCE[0]}")/../services/displayd/install.sh" "$@"
