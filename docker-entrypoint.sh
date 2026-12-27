#!/bin/sh
set -e

# Render mounts the persistent disk over /app/data as root, which would leave
# the unprivileged `node` user unable to write the SQLite database. Fix the
# ownership while we still have root, then drop privileges for the real process.
if [ "$(id -u)" = "0" ]; then
  data_dir="${DATA_DIR:-/app/data}"
  mkdir -p "$data_dir"
  chown -R node:node "$data_dir"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
