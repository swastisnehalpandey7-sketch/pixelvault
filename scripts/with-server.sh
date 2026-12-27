#!/usr/bin/env bash
# Start the API, run a check, stop it — all in one shot.
# Background processes do not survive between tool invocations here, so every
# verification has to own the server lifecycle.
set -uo pipefail
cd /home/nick/Work/nexus-vault

PORT=8787
# Free the port if something is holding it.
for p in $(ss -ltnp 2>/dev/null | grep ":$PORT " | grep -oP 'pid=\K[0-9]+' | sort -u); do
  kill -9 "$p" 2>/dev/null
done
sleep 1

setsid nohup ./node_modules/.bin/tsx server/index.ts > /tmp/nv.log 2>&1 < /dev/null &
SRV=$!

for i in $(seq 1 25); do
  if curl -sf --max-time 2 "127.0.0.1:$PORT/api/health" > /dev/null 2>&1; then break; fi
  sleep 1
done

if ! curl -sf --max-time 2 "127.0.0.1:$PORT/api/health" > /dev/null 2>&1; then
  echo "server failed to start:"
  tail -20 /tmp/nv.log
  kill -9 $SRV 2>/dev/null
  exit 1
fi

STATUS=0
./node_modules/.bin/tsx "$@" || STATUS=$?

kill -9 $SRV 2>/dev/null
exit $STATUS
