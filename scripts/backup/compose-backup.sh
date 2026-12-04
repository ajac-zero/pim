#!/usr/bin/env bash
# Logical backup of a Compose deployment: pg_dump (custom format, with ownership, so definer functions keep their non-superuser owner), the object
# store (Pim's bucket and celld's, through the S3 API on the stack's internal network, with Pim's own identity: celld's credentials are not used), the deploy broker's state, and checksums.
# The keys are NOT in this backup: keep deploy/compose/.env in a separate, access-controlled place. A restored database without its key ring cannot
# open any sealed secret.
# Usage: scripts/backup/compose-backup.sh <output-dir>        (restore: scripts/backup/compose-restore.sh <output-dir>/<stamp>)
set -euo pipefail
OUT="${1:?usage: compose-backup.sh <output-dir>}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DEST="$(mkdir -p "$OUT/$STAMP" && cd "$OUT/$STAMP" && pwd)"
COMPOSE="$(cd "$(dirname "$0")/../../deploy/compose" && pwd)/pim.sh"
set -a; . "$(dirname "$COMPOSE")/.env"; set +a
"$COMPOSE" exec -T postgres pg_dump -U postgres -d pim --format=custom > "$DEST/pim.pgdump"
"$COMPOSE" exec -T postgres pg_restore --list < "$DEST/pim.pgdump" > "$DEST/pim.toc"
PROJECT="${COMPOSE_PROJECT_NAME:-pim}"
CELLD_BUCKET="${CELLD_S3_BUCKET:-celld-fleet}"
mkdir -p "$DEST/objects"
sync_bucket() {
	# An empty bucket makes no folder by itself, and a restore tells "empty" from "not in this backup" by the folder.
	mkdir -p "$DEST/objects/$1"
	docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp --network "${PROJECT}_internal" -v "$DEST/objects:/objects" -e AWS_ACCESS_KEY_ID="$SEAWEED_ACCESS_KEY" -e AWS_SECRET_ACCESS_KEY="$SEAWEED_SECRET_KEY" -e AWS_DEFAULT_REGION=us-east-1 \
		amazon/aws-cli:2.22.35 --endpoint-url http://seaweedfs:8333 s3 sync "s3://$1" "/objects/$1" --only-show-errors
}
sync_bucket "${PIM_S3_BUCKET:-pim-objects}"
# What a deployed app is lives in two places that must match: celld's bucket (the app and its data) and the deploy broker's volume (who holds the fleet, the source a rollback returns to, the audit log).
# celld writes its bucket continuously (logs, then pointers), so a copy taken while it runs can be torn, and a deploy changes both places: the broker is stopped first, so none starts, then celld, and both
# are copied and started again, whatever happens. The app is down for the length of the copy.
trap '"$COMPOSE" start celld deploy-broker >/dev/null 2>&1 || true' EXIT
"$COMPOSE" stop deploy-broker >/dev/null
"$COMPOSE" stop celld >/dev/null
sync_bucket "$CELLD_BUCKET"
# Streamed out, so the archive is written by this user whoever owns /data inside the volume.
docker run --rm -v "${PROJECT}_deploy-broker-state:/data:ro" busybox:1.36 tar -C /data -cf - . > "$DEST/deploy-broker-state.tar"
"$COMPOSE" start celld deploy-broker >/dev/null
trap - EXIT
cat > "$DEST/README.txt" <<EON
Backup $STAMP of $PIM_PUBLIC_URL
  pim.pgdump   pg_dump custom format (with owners)
  objects/     the ${PIM_S3_BUCKET:-pim-objects} bucket and celld's ($CELLD_BUCKET: everything deployed apps keep)
  deploy-broker-state.tar   the deploy broker's volume, taken with celld's bucket: who holds the deploy address, the source a rollback returns to, the audit log
  Restore:     scripts/backup/compose-restore.sh $DEST   (stops the app and celld, restores, runs the post-restore safety pass, starts it again)
  Keys:        NOT here. Restore needs the same deploy/compose/.env (PIM_KEK_*) that wrote this data.
EON
(cd "$DEST" && find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
echo "Wrote $DEST ($(du -sh "$DEST" | cut -f1))"
