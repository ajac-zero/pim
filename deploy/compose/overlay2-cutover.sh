#!/usr/bin/env bash
# Moves this host's one Docker daemon to overlay2 with a quota-bounded XFS at /var/lib/docker/overlay2, which coding sandboxes need so that every container's disk is capped
# (docs/v2-operations.md, "Coding sandboxes"), and turns on one coding slot. Run as root, from systemd so that nothing about it depends on Docker or on a chat staying up:
#
#   systemd-run --unit=pim-cutover --collect --no-block <checkout>/deploy/compose/overlay2-cutover.sh run
#
#   check [--reuse-backup DIR]  every prerequisite, printed as PASS/FAIL (a scratch 512 MiB XFS is made, mounted with pquota and removed)
#   plan             what `run` would do, with the sizes; changes nothing
#   run [--rev SHA] [--reuse-backup DIR]
#                    allocate, stop the stack, back up, switch, restore the images, start the stack; any failure after the stack is stopped puts everything back. A retry reuses the image file, and with
#                    --reuse-backup the verified volumes.tgz and images.tgz of an earlier attempt instead of taking them again (they are then as old as that attempt: the volumes themselves are not touched)
#   rollback [DIR]   put the old storage back (the newest run's backup by default); the old containerd store and the volumes are never touched
#   status           the state and the tail of the log of the newest run
#   enable-coding    after the compose file with the coding profile is deployed: one slot, the gateway, the cap in .env; any failure puts .env back
#
# What is carried over: the volumes (not touched; also tarred) and the stack's images. A container's writable layer is NOT carried over: `check` lists, and `run` records in container-changes.txt, every changed path. The stack's
# own are generated again on each start (pgbouncer's /tmp/userlist.txt and SeaweedFS's /etc/seaweedfs/s3.json come from .env in the entrypoints of compose.yaml; the rest is sockets, logs and mount points).
# The old store, the volumes, the image file and the backups are never deleted by this script. Nothing secret is printed: the daemon.json keys, sizes and image names are.
set -Eeuo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
STACK="${PIM_COMPOSE_DIR:-$here}"
MNT=/var/lib/docker/overlay2
DROPIN=/etc/systemd/system/docker.service.d/overlay2-mount.conf
DJ="${PIM_CUTOVER_DAEMON_JSON:-/etc/docker/daemon.json}"
IMG="${PIM_CUTOVER_IMAGE_FILE:-/var/lib/pim-docker-overlay2.img}"
IMG_MIB="${PIM_CUTOVER_IMAGE_MIB:-12288}"
CAP_MIB="${PIM_CUTOVER_CAP_MIB:-4096}"
# What must be free on the host's own filesystem. `docker load` unpacks the whole images archive into /var/lib/docker/tmp first (moby's tarexport), on the data root's filesystem and not in the XFS: its uncompressed size
# is the third part below. A run needs the backups (volumes 3.5 GiB and images 2.8 GiB at most), that, and a margin; a retry that reuses a verified backup needs only that unpacked copy and the margin.
MIN_FREE_MIB="${PIM_CUTOVER_MIN_FREE_MIB:-10240}"   # after the image is allocated: 3.5 + 2.8 + 2.8 GiB and 1 GiB of margin
MIN_START_MIB="${PIM_CUTOVER_MIN_START_MIB:-22528}" # with no image file yet: that and the 12 GiB image
MIN_RETRY_MIB="${PIM_CUTOVER_MIN_RETRY_MIB:-2048}"  # the least a reusing retry ever needs
BASE="${PIM_CUTOVER_BACKUPS:-/var/backups/pim-cutover}"
LOGDIR="${PIM_CUTOVER_LOGDIR:-/var/log/pim-cutover}"
B="" # this run's backup directory
FAILED=0
REUSE_DIR=""
REV=""
IMG_MADE=0 # the image file is removed on an early failure only when this run made it

say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
pass() { say "PASS $*"; }
fail() { say "FAIL $*"; FAILED=1; }
# The stack is looked after as the owner of pim.sh (the user hostopsd runs as), not as root: root does not run code a user can rewrite.
stack() { local owner; owner="$(stat -c %U "$STACK/pim.sh")"; (cd "$STACK" && runuser -u "$owner" -- ./pim.sh "$@"); }
has_stack() { [ -f "$STACK/.env" ]; }
parse_args() {
	while [ $# -gt 0 ]; do
		case "$1" in
			--rev) REV="${2:?--rev needs a commit}"; shift 2 ;;
			--reuse-backup) REUSE_DIR="$(cd "${2:?--reuse-backup needs a backup directory}" && pwd)"; shift 2 ;;
			*) echo "unknown argument: $1" >&2; exit 2 ;;
		esac
	done
}
# What a retry that reuses a backup needs free: the images archive's real size once unpacked (the bytes of its decompressed stream, counted without storing them; gzip's own footer is only 32 bits and of the last member)
# and 1 GiB. If it cannot be read, what a run without a reused backup needs. Sets RETRY_NEED (MiB) and is computed once.
RETRY_NEED=""
compute_retry_need() {
	local bytes need
	if [ -n "$RETRY_NEED" ]; then return 0; fi
	if bytes="$(gzip -dc "$REUSE_DIR/images.tgz" 2> /dev/null | wc -c)" && [ "$bytes" -gt 0 ]; then
		need=$((bytes / 1048576 + 1024)); if [ "$need" -lt "$MIN_RETRY_MIB" ]; then need="$MIN_RETRY_MIB"; fi
		say "the images archive unpacks to $((bytes / 1048576)) MiB: a retry needs $need MiB free"
	else
		need="$MIN_FREE_MIB"; say "the images archive could not be measured: a retry needs $need MiB free"
	fi
	RETRY_NEED="$need"
}
# The named volumes (anonymous ones, which Docker names with 64 hex digits, come and go with containers) as: name driver mountpoint in-use-by-a-running-container.
volume_state() {
	local n used
	for n in $(docker volume ls -q | sort); do
		if [[ "$n" =~ ^[0-9a-f]{64}$ ]]; then continue; fi
		used=0; if [ -n "$(docker ps -q --filter "volume=$n")" ]; then used=1; fi
		echo "$(docker volume inspect -f '{{.Name}} {{.Driver}} {{.Mountpoint}}' "$n") $used"
	done
}
# Every named volume of before is still there, the same, and in use if it was; and no other named volume is in use by a running container now. Names only are printed.
volumes_same() {
	local bad=0 name drv mp used a
	while read -r name drv mp used; do
		a="$(awk -v n="$name" '$1 == n' "$2")"
		if [ -z "$a" ]; then say "volume $name is gone"; bad=1
		elif [ "${a% *}" != "$name $drv $mp" ]; then say "volume $name changed its driver or mountpoint"; bad=1
		elif [ "$used" = 1 ] && [ "${a##* }" != 1 ]; then say "volume $name was in use before and is not now"; bad=1; fi
	done < "$1"
	while read -r name drv mp used; do
		if [ "$used" = 1 ] && ! awk -v n="$name" '$1 == n { f = 1 } END { exit !f }' "$1"; then say "volume $name is in use now and was not a volume of the stack before"; bad=1; fi
	done < "$2"
	return "$bad"
}
mounted_under() { awk -v p="$1" '$5 == p || index($5, p "/") == 1 { f = 1 } END { exit !f }' /proc/self/mountinfo; }
# The nightly update (pim-update.timer) would stop and pull the stack under us: it is paused for the run and started again after it, or after a rollback, if it was active.
timer_pause() {
	if systemctl is-active --quiet pim-update.service; then say "pim-update is running now: try again after it"; return 1; fi
	if systemctl is-active --quiet pim-update.timer; then systemctl stop pim-update.timer; : > "$B/timer-was-active"; say "paused pim-update.timer"; fi
}
timer_resume() { if [ -f "$B/timer-was-active" ]; then systemctl start pim-update.timer && say "pim-update.timer is running again"; fi; }
free_mib() { df -BM --output=avail / | tail -1 | tr -dc 0-9; }
phase() {
	echo "$1" > "$B/state"; ln -sfn "$B" "$BASE/latest"; say "phase: $1"
	if [ "${PIM_CUTOVER_FAIL_AT:-}" = "$1" ]; then say "injected failure after $1"; return 1; fi
}

check() {
	FAILED=0
	if [ "$(id -u)" = 0 ]; then pass "root"; else fail "not root"; fi
	local c
	for c in docker python3 mkfs.xfs fallocate losetup findmnt blkid tar gzip sha256sum systemctl; do
		if command -v "$c" > /dev/null; then pass "$c present"; else fail "$c missing (xfsprogs provides mkfs.xfs)"; fi
	done
	if [ "$(docker info --format '{{.Driver}}' 2>/dev/null)" = overlayfs ]; then pass "Docker is on the containerd image store (overlayfs)"; else fail "Docker is not on overlayfs: nothing to move"; fi
	if [ "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)" = /var/lib/docker ]; then pass "data root /var/lib/docker"; else fail "data root is not /var/lib/docker"; fi
	say "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null), kernel $(uname -r), data root filesystem $(findmnt -no FSTYPE -T /var/lib/docker)"
	# A filesystem module is listed in /proc/filesystems only once loaded: xfs is proved by the scratch mount below, overlay by being loaded or loadable.
	if grep -qw overlay /proc/filesystems || modprobe -n overlay 2> /dev/null; then pass "kernel has overlay"; else fail "kernel has no overlay"; fi
	if [ -e /dev/loop-control ]; then pass "loop devices"; else fail "no /dev/loop-control"; fi
	if mountpoint -q "$MNT"; then fail "$MNT is already a mount"; else pass "$MNT is not a mount yet"; fi
	if [ -e "$DROPIN" ]; then fail "$DROPIN exists"; else pass "no $DROPIN yet"; fi
	# Docker keeps the layer metadata of overlay2 on the data root's own filesystem, so a second attempt must use the first attempt's image file: a new one would not have the layers that metadata names.
	if [ -e "$IMG" ]; then
		if [ "$(blkid -p -o value -s TYPE "$IMG" 2> /dev/null)" = xfs ]; then pass "$IMG exists and is XFS: a retry, it is reused as it is"; else fail "$IMG exists and is not an XFS image"; fi
	else pass "no image file at $IMG yet"; fi
	if has_stack; then pass "stack at $STACK"; elif [ "${PIM_CUTOVER_NO_STACK:-}" = 1 ]; then say "WARN no stack at $STACK (PIM_CUTOVER_NO_STACK=1)"; else fail "no stack at $STACK: set PIM_COMPOSE_DIR to the checkout's deploy/compose"; fi
	local c2 line
	for c2 in $(docker ps -a --format '{{.Names}}' 2> /dev/null); do
		# Changed paths that are not the stack's generated ones are not carried over by a cutover: listed here (names only) to be looked at first.
		docker diff "$c2" 2> /dev/null | grep -vE '^[ACD] /(tmp|run|var/run|var/log|etc/seaweedfs)(/|$)|^[ACD] /(etc|etc/pgbouncer|etc/nats|etc/postgresql|docker-entrypoint-initdb.d|data|var|var/lib|var/lib/postgresql|var/lib/postgresql/data)$' | while read -r line; do say "WARN $c2 has a changed path a cutover does not carry over: $line"; done || true
	done
	if [ -e "$DJ" ]; then
		if python3 -c "import json,sys; print('daemon.json keys:', sorted(json.load(open(sys.argv[1]))))" "$DJ"; then pass "daemon.json parses"; else fail "daemon.json does not parse"; fi
	else pass "no daemon.json"; fi
	# What must be free depends on what a run still has to write: the image (when it does not exist yet), and the backups (unless a verified earlier one is reused).
	local avail need="$MIN_START_MIB"; avail="$(free_mib)"
	if [ -e "$IMG" ]; then need="$MIN_FREE_MIB"; if [ -n "$REUSE_DIR" ]; then compute_retry_need; need="$RETRY_NEED"; fi; fi
	if [ "$avail" -ge "$need" ]; then pass "free ${avail} MiB >= ${need}"; else fail "free ${avail} MiB < ${need}"; fi
	if [ -n "$REUSE_DIR" ]; then
		if [ -f "$REUSE_DIR/SHA256SUMS" ] && grep -q ' volumes.tgz$' "$REUSE_DIR/SHA256SUMS" && grep -q ' images.tgz$' "$REUSE_DIR/SHA256SUMS" && (cd "$REUSE_DIR" && sha256sum -c --quiet SHA256SUMS); then pass "the backup in $REUSE_DIR verifies"; else fail "the backup in $REUSE_DIR does not verify"; fi
	fi
	if (ss -ltn 2>/dev/null || true) | grep -q ':8080 '; then fail "port 8080 is in use"; else pass "port 8080 is free"; fi
	say "Landlock ABI: $(python3 -c 'import ctypes;l=ctypes.CDLL(None,use_errno=True);print(l.syscall(444,None,0,1))' 2>/dev/null || echo unknown) (OpenShell probes Landlock, seccomp notification and task memory itself in every sandbox)"
	if systemctl is-active --quiet hostopsd 2>/dev/null; then pass "hostopsd is active"; else say "WARN hostopsd is not active (not required)"; fi
	say "timers: $(systemctl list-timers pim-update.timer --no-legend 2>/dev/null | head -1 | cut -c1-80)"
	# The feature everything rests on, on this kernel, in a scratch file.
	local s; s="$(mktemp -d /var/tmp/pim-quota.XXXXXX)"
	if fallocate -l 512M "$s/q.img" && mkfs.xfs -q "$s/q.img" && mkdir "$s/m" && mount -o loop,pquota "$s/q.img" "$s/m" && findmnt -no OPTIONS "$s/m" | grep -q prjquota; then pass "XFS mounts with pquota here"; else fail "XFS pquota mount failed here"; fi
	# The scratch directory is deleted only once nothing is mounted in it: a failed unmount leaves it, and the check fails.
	if mounted_under "$s"; then umount "$s/m" || true; fi
	if mounted_under "$s"; then fail "the scratch XFS at $s is still mounted: left in place; unmount it, then remove $s"; else rm -rf --one-file-system "$s"; fi
	return "$FAILED"
}

plan() {
	cat <<EOF
Image file       $IMG, ${IMG_MIB} MiB preallocated (all of it is taken from the host now; a file left by an earlier attempt is reused as it is)
Mount            $MNT, xfs, loop,pquota, made by the docker service's ExecStartPre ($DROPIN) before each start
Container cap    overlay2.size=${CAP_MIB}M on every container; container logs capped at 10m x 3
Gate             after the image is allocated at least ${MIN_FREE_MIB} MiB must be free, else the image file is removed and nothing else has changed
Backups          $BASE/<stamp>: volumes.tgz (cold, the stack stopped), images.tgz, daemon.json, env (mode 600), each container's changed paths
Free now         $(free_mib) MiB
Stack            $(if has_stack; then echo "$STACK (stopped, and started again on the new storage)"; else echo "none ($STACK/.env does not exist: run refuses unless PIM_CUTOVER_NO_STACK=1)"; fi)
Rollback         automatic on any failure once the stack is stopped; by hand: $0 rollback
EOF
}

merge_daemon_json() {
	python3 - "$DJ" "$CAP_MIB" <<'PY'
import json, os, sys
path, cap = sys.argv[1], sys.argv[2]
d = json.load(open(path)) if os.path.exists(path) else {}
d["storage-driver"] = "overlay2"
d["storage-opts"] = [o for o in d.get("storage-opts", []) if not o.startswith("overlay2.size=")] + ["overlay2.size=" + cap + "M"]
d.setdefault("log-driver", "json-file")
d.setdefault("log-opts", {}).setdefault("max-size", "10m")
d["log-opts"].setdefault("max-file", "3")
if isinstance(d.get("features"), dict):
    d["features"]["containerd-snapshotter"] = False
tmp = path + ".new"
with open(tmp, "w") as f:
    json.dump(d, f, indent=2)
os.replace(tmp, path)
print("daemon.json keys now:", sorted(d))
PY
}

docker_restart() {
	systemctl stop docker.socket docker
	systemctl daemon-reload
	systemctl reset-failed docker docker.socket 2> /dev/null || true
	systemctl start docker
}

rollback() {
	trap - ERR
	set +e
	[ -n "$B" ] || B="$(readlink -f "$BASE/latest")"
	say "ROLLBACK from $B"
	if has_stack; then stack stop; fi
	systemctl stop docker.socket docker
	if mountpoint -q "$MNT"; then umount "$MNT"; fi
	rm -f "$DROPIN"
	if [ -f "$B/daemon.json" ]; then cp -p "$B/daemon.json" "$DJ"; elif [ -f "$B/daemon.json.absent" ]; then rm -f "$DJ"; fi
	systemctl daemon-reload
	systemctl reset-failed docker docker.socket 2> /dev/null
	systemctl start docker
	if [ "$(docker info --format '{{.Driver}}' 2> /dev/null)" != overlayfs ]; then
		echo rollback-failed > "$B/state"; say "ROLLBACK FAILED: Docker is not back on overlayfs; the backups are in $B"; return 2
	fi
	if has_stack && ! stack up -d --wait --wait-timeout 300; then
		echo rollback-failed > "$B/state"; say "ROLLBACK: Docker is back on the old store but the stack did not become healthy"; return 2
	fi
	echo rolled-back > "$B/state"
	timer_resume
	say "ROLLED BACK: Docker is on the old store; the image file $IMG and the backups in $B are kept"
}

on_error() {
	local code=$? p
	p="$(cat "$B/state" 2> /dev/null || echo none)"
	say "FAILED (exit $code) after phase $p"
	case "$p" in
		none | preflight | allocated) if [ "$IMG_MADE" = 1 ]; then rm -f "$IMG"; fi; timer_resume; echo failed-before-changes > "$B/state"; say "nothing was changed"; exit 1 ;;
		rolled-back | rollback-failed) exit 1 ;;
		*) rollback; exit 1 ;;
	esac
}

run() {
	parse_args "$@"
	if [ -n "$REV" ]; then
		local have; have="$(git -C "$here" rev-parse HEAD 2> /dev/null || true)"
		case "$have" in "$REV"*) ;; *) echo "this checkout is at ${have:-unknown}, not $REV: refusing" >&2; exit 1 ;; esac
	fi
	mkdir -p "$BASE" "$LOGDIR"; chmod 700 "$BASE"
	B="$BASE/$(date -u +%Y%m%dT%H%M%SZ)"
	mkdir -p "$B"; chmod 700 "$B"
	exec > >(tee -a "$LOGDIR/$(basename "$B").log") 2>&1
	say "run: log $LOGDIR/$(basename "$B").log, backups $B"
	trap on_error ERR
	phase preflight
	check
	plan
	timer_pause
	if [ ! -e "$IMG" ]; then fallocate -l "${IMG_MIB}M" "$IMG"; IMG_MADE=1; fi
	phase allocated
	local need="$MIN_FREE_MIB"; if [ -n "$REUSE_DIR" ]; then compute_retry_need; need="$RETRY_NEED"; fi
	if [ "$(free_mib)" -lt "$need" ]; then say "only $(free_mib) MiB free after the image: not enough room (needs $need)"; false; fi
	if [ "$IMG_MADE" = 1 ]; then mkfs.xfs -q "$IMG"; fi
	docker volume ls -q | sort > "$B/volumes.txt"
	volume_state > "$B/volumes.tsv"
	if [ -f "$DJ" ]; then cp -p "$DJ" "$B/daemon.json"; else : > "$B/daemon.json.absent"; fi

	phase stopped
	if has_stack; then
		stack stop
		if [ -n "$(stack ps -q --status running)" ]; then say "stack containers are still running"; false; fi
		cp -p "$STACK/.env" "$B/env"; chmod 600 "$B/env"
	fi
	for c in $(docker ps -a --format '{{.Names}}'); do docker diff "$c" 2> /dev/null | sed "s#^#$c #"; done > "$B/container-changes.txt" || true
	phase backing-up
	local images="${PIM_CUTOVER_IMAGES:-}" saved="$B"
	if [ -z "$images" ] && has_stack; then images="$(stack config --images)"; fi
	if [ -z "$images" ]; then say "no images to carry over"; false; fi
	if [ -n "$REUSE_DIR" ]; then
		say "reusing the backup in $REUSE_DIR (taken $(stat -c %y "$REUSE_DIR/volumes.tgz" | cut -c1-19); the volumes are not touched by the switch, and anything written since is in them, not in it)"
		(cd "$REUSE_DIR" && sha256sum -c --quiet SHA256SUMS)
		saved="$REUSE_DIR"; ln -sfn "$REUSE_DIR" "$B/backup-reused"
	else
		tar --numeric-owner -C /var/lib/docker/volumes -czf "$B/volumes.tgz" .
		tar -tzf "$B/volumes.tgz" > /dev/null
		# shellcheck disable=SC2086
		docker save $images | gzip > "$B/images.tgz"
		gzip -t "$B/images.tgz"
		(cd "$B" && sha256sum volumes.tgz images.tgz > SHA256SUMS)
	fi
	phase backed-up

	merge_daemon_json
	mkdir -p /etc/systemd/system/docker.service.d "$MNT"
	printf '[Service]\nExecStartPre=/bin/sh -c "mountpoint -q %s || mount -o loop,pquota %s %s"\n' "$MNT" "$IMG" "$MNT" > "$DROPIN"
	docker_restart
	phase switched
	docker info --format '{{.Driver}} {{(index .DriverStatus 0)}}' | grep -q 'overlay2 \[Backing Filesystem xfs\]'
	findmnt -no OPTIONS "$MNT" | grep -q prjquota
	gunzip -c "$saved/images.tgz" | docker load
	phase loaded
	local img size out ok=0
	for img in $images; do
		out="$(docker run --rm --network none --entrypoint df "$img" -m / 2>&1)" || out="$(docker run --rm --network none "$img" df -m / 2>&1)" || { say "df in a container of $img failed: $(echo "$out" | head -c 400 | tr '\n' ' ')"; continue; }
		size="$(echo "$out" | tail -1 | awk '{print $2}')"
		say "a container of $img sees / of $size MiB (cap $CAP_MIB)"
		if [ "$size" -le "$CAP_MIB" ] && [ "$size" -ge $((CAP_MIB - 1)) ]; then ok=1; fi
		break
	done
	if [ "$ok" != 1 ]; then say "the container disk cap is not ${CAP_MIB} MiB"; false; fi
	if has_stack; then
		stack up -d --wait --wait-timeout 300
		volume_state > "$B/volumes.after.tsv"
		volumes_same "$B/volumes.tsv" "$B/volumes.after.tsv" || { say "the stack's volumes are not what they were (lists: $B/volumes.tsv, $B/volumes.after.tsv)"; false; }
	fi
	phase done
	timer_resume
	say "DONE: Docker runs overlay2 on XFS (cap ${CAP_MIB} MiB). Rollback: $0 rollback $B   Kept: $IMG, $B, and the old store."
}

enable_coding() {
	mkdir -p "$BASE" "$LOGDIR"
	B="$BASE/coding-$(date -u +%Y%m%dT%H%M%SZ)"
	mkdir -p "$B"; chmod 700 "$B"
	exec > >(tee -a "$LOGDIR/$(basename "$B").log") 2>&1
	if [ "$(docker info --format '{{.Driver}}')" != overlay2 ]; then say "Docker is not on overlay2: run the cutover first"; exit 1; fi
	if ! has_stack; then say "no $STACK/.env"; exit 1; fi
	if ! stack --profile coding config --services | grep -qx openshell-gateway; then say "this compose file has no coding profile: deploy the release that has it first"; exit 1; fi
	cp -p "$STACK/.env" "$B/env.pre-coding"
	trap 'say "FAILED: putting .env back"; cp -p "$B/env.pre-coding" "$STACK/.env"; stack up -d --wait --wait-timeout 300 || true; exit 1' ERR
	local kv k v
	for kv in "PIM_OPENSHELL_GATEWAY=https://openshell-gateway:8080" "PIM_CODING_DISK_QUOTA_MIB=$CAP_MIB" "PIM_CODING_POOL_SIZE=1" "COMPOSE_PROFILES=coding"; do
		k="${kv%%=*}"; v="${kv#*=}"
		awk -v k="$k" -v v="$v" 'BEGIN{FS=OFS="="} $1==k {print k "=" v; d=1; next} {print} END{if(!d) print k "=" v}' "$STACK/.env" > "$STACK/.env.tmp"
		cat "$STACK/.env.tmp" > "$STACK/.env"; rm -f "$STACK/.env.tmp"
		say "set $k"
	done
	stack up -d --wait --wait-timeout 600
	say "DONE: the gateway is up with one slot of ${CAP_MIB} MiB. The first sandbox checks its own disk; the real harness sign-in and the git broker are still to accept."
}

case "${1:-}" in
	check) shift; parse_args "$@"; check ;;
	plan) plan ;;
	run) shift; run "$@" ;;
	rollback)
		B="${2:-}"; [ -n "$B" ] || B="$(readlink -f "$BASE/latest")"
		mkdir -p "$LOGDIR"; exec > >(tee -a "$LOGDIR/rollback-$(date -u +%Y%m%dT%H%M%SZ).log") 2>&1
		rollback ;;
	status)
		b="$(readlink -f "$BASE/latest" 2> /dev/null || true)"
		if [ -n "$b" ]; then echo "run $b: $(cat "$b/state" 2> /dev/null)"; tail -n 25 "$LOGDIR/$(basename "$b").log" 2> /dev/null; else echo "no run yet"; fi ;;
	enable-coding) enable_coding ;;
	*) sed -n '2,14p' "$0"; exit 2 ;;
esac
