#!/bin/bash
# No-phone-home test: start Plane's backend (built from this tree) with every PLANE_ALLOW_* unset, behind a
# DNS sink that logs every outside name, with forwarding out of its bridge dropped and captured. Drive the
# paths that call out upstream (instance registration on start and restart, the telemetry push, a link
# preview), then require zero outside names and zero outside packets. A positive control (PLANE_ALLOW_UPDATES=1)
# must be seen, so a blind capture cannot pass. Needs docker, and sudo for iptables and tcpdump.
set -euo pipefail
cd "$(dirname "$0")"
PROJECT=${EGRESS_PROJECT:-plane-egress}
BR=br-plane-egress
C="docker compose -p $PROJECT -f compose.yml"
mkdir -p log
: > log/sink.log
TCPDUMP=
cleanup() {
  $C down -v --remove-orphans >/dev/null 2>&1 || true
  sudo iptables -D DOCKER-USER -i $BR ! -o $BR -j DROP 2>/dev/null || true
  [ -n "$TCPDUMP" ] && sudo kill "$TCPDUMP" 2>/dev/null || true
}
trap cleanup EXIT

$C build -q
$C up --no-start
sudo iptables -I DOCKER-USER -i $BR ! -o $BR -j DROP
sudo tcpdump -i $BR -n -U -w log/egress.pcap 'ip and not (src net 10.99.77.0/24 and dst net 10.99.77.0/24)' >/dev/null 2>&1 &
TCPDUMP=$!
$C up -d

up() {
  for _ in $(seq 120); do
    curl -sf -o /dev/null http://127.0.0.1:18000/api/instances/ && return 0
    sleep 3
  done
  $C logs api | tail -40
  echo "api did not come up" >&2
  return 1
}
up
$C exec -T api python manage.py shell -c "
from plane.license.bgtasks.telemetry_metrics import push_instance_metrics
from plane.bgtasks.work_item_link_task import crawl_work_item_link_title
push_instance_metrics()
crawl_work_item_link_title('00000000-0000-0000-0000-000000000000', 'https://example.com/')
"
$C restart api worker beat-worker
up
sleep 30

outside=$(awk '$2 == "DNS" || $2 == "TCP"' log/sink.log)
packets=$(sudo tcpdump -n -r log/egress.pcap 2>/dev/null | wc -l)
if [ -n "$outside" ] || [ "$packets" != 0 ]; then
  echo "FAIL: Plane called out with every egress seam off" >&2
  echo "$outside" >&2
  sudo tcpdump -n -r log/egress.pcap 2>/dev/null | head -20 >&2
  exit 1
fi

$C run --rm -T -e PLANE_ALLOW_UPDATES=1 api python manage.py register_instance control >/dev/null
sleep 2
if ! grep -q "DNS .* api.github.com" log/sink.log; then
  echo "FAIL: the positive control (PLANE_ALLOW_UPDATES=1) was not captured: the capture is blind" >&2
  exit 1
fi
echo "ok: no outside names or packets with every seam off; the control call was captured"
