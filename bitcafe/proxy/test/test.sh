#!/usr/bin/env bash
# test.sh: runs bitcafe/proxy/Caddyfile in the plane-proxy image's Caddy against an echo upstream and checks both
# listeners (check.py). Containers and network have a unique name and are removed by name on exit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
id=bitcafe-proxy-test-$$-$RANDOM
cleanup() { docker rm -f "$id-caddy" "$id-echo" >/dev/null 2>&1 || true; docker network rm "$id" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker network create "$id" >/dev/null
docker run -d --name "$id-echo" --network "$id" \
  --network-alias api --network-alias web --network-alias space --network-alias admin --network-alias live --network-alias pages \
  -v "$here/echo.py:/echo.py:ro" python:3.12-alpine python /echo.py >/dev/null
# once with the address of the source set, once with it empty (then it is this repository)
for source in https://source.example/tree/abc ""; do
docker rm -f "$id-caddy" >/dev/null 2>&1 || true
docker run -d --name "$id-caddy" --network "$id" -p 127.0.0.1::80 -p 127.0.0.1::8090 \
  -e BITCAFE_GATE_SECRET=test-gate-secret -e BITCAFE_FRAME_ANCESTORS=https://bitcafe.example \
  -e BITCAFE_SOURCE_URL="$source" \
  -v "$here/../Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.4-alpine >/dev/null
main=http://$(docker port "$id-caddy" 80/tcp | head -1)
gate=http://$(docker port "$id-caddy" 8090/tcp | head -1)
for _ in $(seq 50); do
  curl -sf -o /dev/null "$main/api/" && curl -sf -o /dev/null "$gate/api/" && break
  sleep 0.2
done
python3 "$here/check.py" "$main" "$gate" "${source:-https://github.com/callgideon/plane}" || { docker logs "$id-caddy" 2>&1 | tail -20; exit 1; }
done
