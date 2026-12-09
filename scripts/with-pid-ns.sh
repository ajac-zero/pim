#!/usr/bin/env bash
# Runs a command inside an isolated Linux PID namespace with its own private /proc mount
# and `tini` as PID 1, matching the deployed `coding-box` container (`services/workspace-agentd/Dockerfile`).
# Drops back to the invoking non-root UID/GID before executing the command so strict fail-closed
# same-UID /proc quiescence checks run identically to production without host VM login daemons
# (such as `(sd-pam)`, `systemd --user`, or runner agents) polluting `/proc`.
set -euo pipefail

if [ "$#" -eq 0 ]; then
	echo "usage: scripts/with-pid-ns.sh <command> [args...]" >&2
	exit 2
fi

uid="$(id -u)"
gid="$(id -g)"

# Preserve the caller's environment (explicitly forwarding PATH and HOME, which sudo's secure_path resets).
exec sudo -E env "PATH=$PATH" "HOME=$HOME" \
	unshare --pid --fork --mount-proc -- \
	tini -- \
	setpriv --reuid="$uid" --regid="$gid" --init-groups -- \
	"$@"
