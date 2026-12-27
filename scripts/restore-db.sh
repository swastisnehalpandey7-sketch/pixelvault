#!/usr/bin/env bash
#
# Restores a snapshot taken by scripts/backup-db.sh.
#
#   scripts/restore-db.sh data/backups/pixelvault-20260928T031500Z.db.gz
#
# Stop the service first — this overwrites the live database.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${DATA_DIR:-$ROOT/data}"
SRC="${1:-}"
DEST="$DATA_DIR/pixelvault.db"

if [ -z "$SRC" ] || [ ! -f "$SRC" ]; then
  echo "usage: $0 <backup.db.gz>" >&2
  exit 1
fi

case "$SRC" in
  *.gz) gunzip -c "$SRC" > "$DEST.restore" ;;
  *)    cp "$SRC" "$DEST.restore" ;;
esac

if ! sqlite3 "$DEST.restore" "PRAGMA integrity_check;" | grep -q '^ok$'; then
  echo "error: snapshot failed its integrity check; nothing was changed" >&2
  rm -f "$DEST.restore"
  exit 1
fi

# Keep the current database rather than overwriting it outright.
if [ -f "$DEST" ]; then
  mv "$DEST" "$DEST.pre-restore.$(date -u +%Y%m%dT%H%M%SZ)"
  echo "previous database kept as $DEST.pre-restore.*"
fi

mv "$DEST.restore" "$DEST"
echo "restored $DEST"
echo "start the service again to pick it up"
