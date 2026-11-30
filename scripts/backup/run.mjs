#!/usr/bin/env node
// Physical backup, point-in-time restore and the post-restore safety pass: `node scripts/backup/run.mjs backup|restore|post-restore ...` (docs/operations.md, Backup and restore).
import "../../packages/ops/src/cli/backup.ts";
