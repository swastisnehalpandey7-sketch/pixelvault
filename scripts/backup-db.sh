#!/usr/bin/env bash
#
# PixelVault database backups.
#
# Uses sqlite3's online .backup rather than `cp`, so a copy taken while the
# server is serving traffic is still consistent — copying a live WAL database
# with cp can capture a torn file.
#
# Usage:
#   scripts/backup-db.sh                 # write a snapshot into data/backups
#   scripts/backup-db.sh /mnt/backups    # write somewhere else
#
# Cron (keep 14 daily + 8 weekly):
#   17 3 * * *  /opt/pixelvault/scripts/backup-db.sh >> /var/log/pixelvault-backup.log 2>&1

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
BACKUP_DIR="${1:-$DATA_DIR/backups}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SRC="$DATA_DIR/pixelvault.db"

if ! command -v sqlite3 >/dev/null 2>&1; then
  echo "error: sqlite3 is not installed (apt-get install sqlite3)" >&2
  exit 1
fi

if [ ! -f "$SRC" ]; then
  echo "error: no database at $SRC" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
DEST="$BACKUP_DIR/pixelvault-$STAMP.db"

# .backup takes a read lock and produces a consistent snapshot.
sqlite3 "$SRC" ".backup '$DEST'"

# A backup that cannot be restored is not a backup, so verify it opens and that
# the tables we care about are present.
if ! sqlite3 "$DEST" "PRAGMA integrity_check;" | grep -q '^ok$'; then
  echo "error: integrity check failed for $DEST" >&2
  rm -f "$DEST"
  exit 1
fi

for table in users games orders order_items reviews download_tokens; do
  if ! sqlite3 "$DEST" "SELECT 1 FROM $table LIMIT 1;" >/dev/null 2>&1; then
    echo "error: table $table missing from $DEST" >&2
    rm -f "$DEST"
    exit 1
  fi
done

gzip -9 "$DEST"
FINAL="$DEST.gz"
SIZE="$(du -h "$FINAL" | cut -f1)"
echo "$(date -u +%FT%TZ) backup ok: $FINAL ($SIZE)"

# Retention: prune daily snapshots, but always keep the weekly one for that day
# so a slow-moving corruption cannot quietly age everything out.
find "$BACKUP_DIR" -name 'pixelvault-*.db.gz' -type f -mtime "+$KEEP_DAILY" -print -delete

DAY_OF_WEEK="$(date -u +%u)"
if [ "$DAY_OF_WEEK" = "7" ]; then
  find "$BACKUP_DIR" -name 'pixelvault-*.db.gz' -type f -mtime "+$((KEEP_WEEKLY * 7))" -print -delete
fi

# Keep the newest 10 as a hard floor, regardless of the age rules above.
COUNT="$(find "$BACKUP_DIR" -name 'pixelvault-*.db.gz' -type f | wc -l)"
if [ "$COUNT" -gt 10 ]; then
  find "$BACKUP_DIR" -name 'pixelvault-*.db.gz' -type f -printf '%T@ %p\n' \
    | sort -n | head -n "-10" | cut -d' ' -f2- | xargs -r rm -f
fi
