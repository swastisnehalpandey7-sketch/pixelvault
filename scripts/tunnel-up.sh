#!/usr/bin/env bash
# Starts the Cloudflare quick tunnel and keeps the Vercel rewrite in sync.
#
# A quick tunnel gets a random hostname every time it starts, so after a reboot
# the site keeps calling a dead hostname until vercel.json is updated and
# redeployed. This wrapper closes that gap: it starts the tunnel, reads the new
# URL from the log, rewrites vercel.json and pushes, so Vercel redeploys on its
# own. It runs in the foreground under systemd (see pixelvault-tunnel.service)
# and is restarted automatically if cloudflared exits.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG="/tmp/opencode/cloudflared.log"
CLOUDFLARED="${CLOUDFLARED:-$HOME/.local/bin/cloudflared}"
TUNNEL_TARGET="${TUNNEL_TARGET:-http://127.0.0.1:8787}"
GIT_EMAIL="swastisnehalpandey7-sketch@users.noreply.github.com"
GIT_NAME="Swasti Pandey"

mkdir -p "$(dirname "$LOG")"
: >"$LOG"

if [ ! -x "$CLOUDFLARED" ]; then
  echo "[tunnel] cloudflared not found at $CLOUDFLARED" >&2
  exit 1
fi

echo "[tunnel] starting quick tunnel to $TUNNEL_TARGET"
"$CLOUDFLARED" tunnel --url "$TUNNEL_TARGET" --no-autoupdate >"$LOG" 2>&1 &
CF_PID=$!
trap 'kill "$CF_PID" 2>/dev/null || true' INT TERM

TUNNEL_URL=""
for _ in $(seq 1 90); do
  TUNNEL_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOG" | head -1 || true)"
  [ -n "$TUNNEL_URL" ] && break
  kill -0 "$CF_PID" 2>/dev/null || break
  sleep 1
done

if [ -z "$TUNNEL_URL" ]; then
  echo "[tunnel] could not determine the tunnel URL" >&2
  kill "$CF_PID" 2>/dev/null || true
  exit 1
fi

echo "[tunnel] URL: $TUNNEL_URL"

python3 - "$ROOT/vercel.json" "$TUNNEL_URL" <<'PY'
import re
import sys

path, url = sys.argv[1], sys.argv[2]
host = re.sub(r'^https?://', '', url).split('/')[0]
with open(path, encoding='utf-8') as fh:
    raw = fh.read()
new, count = re.subn(r'https://[a-z0-9-]+\.trycloudflare\.com', 'https://' + host, raw)
if count:
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write(new)
    print(f"[tunnel] vercel.json updated ({count} rewrite{'s' if count != 1 else ''})")
else:
    print('[tunnel] warning: no trycloudflare rewrite found in vercel.json')
PY

cd "$ROOT" || exit 1
if git diff --quiet -- vercel.json; then
  echo "[tunnel] vercel.json already points at this tunnel"
else
  for attempt in 1 2 3 4 5; do
    git add vercel.json
    if git -c user.email="$GIT_EMAIL" -c user.name="$GIT_NAME" commit -q -m "Point API rewrite at the restarted tunnel" \
      && git push -q origin main; then
      echo "[tunnel] vercel.json pushed (attempt $attempt)"
      break
    fi
    echo "[tunnel] push failed (attempt $attempt), retrying" >&2
    sleep 10
  done
fi

wait "$CF_PID"
