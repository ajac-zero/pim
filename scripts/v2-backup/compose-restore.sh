#!/usr/bin/env bash
# Restores a compose-backup.sh backup into the running Compose stack's PostgreSQL and object store (Pim's bucket and celld's), then runs the post-restore safety pass before any
# Runner starts: in-flight and pending external operations go to needs_reconciliation (never re-sent), unfinished tool tasks are held, and overdue
# schedules are recomputed without a catch-up. Everything written after the backup is replaced: take a fresh backup first if it matters.
# Usage: scripts/v2-backup/compose-restore.sh <backup-dir> [restore-id]
set -euo pipefail
SRC="$(cd "${1:?usage: compose-restore.sh <backup-dir> [restore-id]}" && pwd)"
RESTORE_ID="${2:-restore-$(date -u +%Y%m%dT%H%M%SZ)}"
COMPOSE="$(cd "$(dirname "$0")/../../deploy/compose" && pwd)/pim.sh"
set -a; . "$(dirname "$COMPOSE")/.env"; set +a
PROJECT="${COMPOSE_PROJECT_NAME:-pim}"
CELLD_BUCKET="${CELLD_S3_BUCKET:-celld-fleet}"
(cd "$SRC" && sha256sum --quiet -c SHA256SUMS)
# Nothing may run against the database while it is replaced; Runners stay stopped until the safety pass has run.
# celld and the deploy broker write the same bucket the restore replaces, so they stop too.
"$COMPOSE" stop caddy deploy-broker celld gate live runner forge maintenance
"$COMPOSE" exec -T postgres psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'pim' AND pid <> pg_backend_pid()" >/dev/null
"$COMPOSE" exec -T postgres pg_restore -U postgres -d pim --clean --if-exists --exit-on-error < "$SRC/pim.pgdump"
sync_bucket() {
	docker run --rm --network "${PROJECT}_internal" -v "$SRC/objects:/objects:ro" -e AWS_ACCESS_KEY_ID="$SEAWEED_ACCESS_KEY" -e AWS_SECRET_ACCESS_KEY="$SEAWEED_SECRET_KEY" -e AWS_DEFAULT_REGION=us-east-1 \
		amazon/aws-cli:2.22.35 --endpoint-url http://seaweedfs:8333 s3 sync "/objects/$1" "s3://$1" --delete --only-show-errors
}
sync_bucket "${PIM_S3_BUCKET:-pim-objects}"
# celld's bucket and the deploy broker's state are one thing (what is deployed, who holds it, what a rollback returns to), so they are restored together, both stopped. A backup from before celld was backed
# up has neither; one from before the broker's state was has only the bucket. A part that is not in the backup is left as it is, never emptied.
if [ -d "$SRC/objects/$CELLD_BUCKET" ]; then
	sync_bucket "$CELLD_BUCKET"
	# celld's local working state (SQLite and replication logs) may be newer than the restored bucket; the bucket is the long-term store, so it is dropped and celld rebuilds from it.
	docker run --rm -v "${PROJECT}_celld-state:/state" busybox:1.36 sh -c 'rm -rf /state/* /state/.[!.]*'
	if [ -f "$SRC/deploy-broker-state.tar" ]; then
		docker run --rm -v "${PROJECT}_deploy-broker-state:/data" -v "$SRC:/in:ro" busybox:1.36 sh -c 'rm -rf /data/* /data/.[!.]* && tar -C /data -xf /in/deploy-broker-state.tar'
	else
		echo "No copy of the deploy broker's state in this backup: it is left as it is, so who holds the deploy address and what a rollback returns to may not match the restored bucket." >&2
	fi
else
	echo "No copy of celld's bucket ($CELLD_BUCKET) or of the deploy broker's state in this backup: both are left as they are." >&2
fi
# Migrations the restored dump predates, then the safety pass, as the schema owner.
"$COMPOSE" run --rm migrator migrate
"$COMPOSE" run --rm -e PIM_RESTORE_ID="$RESTORE_ID" migrator post-restore
"$COMPOSE" up -d
echo "Restored $SRC as $RESTORE_ID"
