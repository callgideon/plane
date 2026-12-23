#!/bin/bash
# No-phone-home test: start Plane's backend (built from this tree) with every PLANE_ALLOW_* unset, behind a
# DNS sink that logs every outside name, with forwarding out of its bridge dropped and captured. Drive the
# paths that call out upstream (instance registration on start and restart, the telemetry push, a link
# preview), then require zero outside names and zero outside packets. A positive control (PLANE_ALLOW_UPDATES=1)
# must be seen in the DNS log and a control packet in the capture, so a blind sink or capture cannot pass.
# Prints ok only after every resource it made is removed. Needs docker, and sudo for iptables and tcpdump.
set -euo pipefail
cd "$(dirname "$0")"
PROJECT=${EGRESS_PROJECT:-plane-egress}
BR=br-plane-egress
C="docker compose -p $PROJECT -f compose.yml"
mkdir -p log
: > log/sink.log
rm -f log/egress.pcap
TCPDUMP= RULE=
CONTROL_IP=192.0.2.1  # TEST-NET-1: never routed, so the control packet can only be seen in the capture
stop_capture() {
  [ -n "$TCPDUMP" ] || return 0
  sudo kill -INT "$TCPDUMP" 2>/dev/null || true
  wait "$TCPDUMP" || true
  TCPDUMP=
}
# Every step runs; returns 1 if any of them failed, so success is printed only after a clean teardown.
cleanup() {
  local rc=0
  stop_capture
  $C down -v --remove-orphans >/dev/null 2>&1 || rc=1
  if [ -n "$RULE" ]; then sudo iptables -D DOCKER-USER -i $BR ! -o $BR -j DROP && RULE= || rc=1; fi
  return $rc
}
trap 'cleanup || echo "cleanup failed: check docker compose -p $PROJECT and DOCKER-USER" >&2' EXIT
trap 'exit 130' INT TERM

$C build -q
$C up --no-start
sudo iptables -I DOCKER-USER -i $BR ! -o $BR -j DROP
RULE=1
sudo tcpdump -i $BR -n -U -w log/egress.pcap 'ip and not (src net 10.99.77.0/24 and dst net 10.99.77.0/24)' 2>log/tcpdump.err &
TCPDUMP=$!
for _ in $(seq 50); do grep -q "listening on" log/tcpdump.err && break; sleep 0.2; done
grep -q "listening on" log/tcpdump.err || { cat log/tcpdump.err >&2; echo "FAIL: tcpdump did not start" >&2; exit 1; }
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

# Packet control: the sink sends to an outside address; the capture must hold it, or it was blind.
ps -p "$TCPDUMP" >/dev/null || { cat log/tcpdump.err >&2; echo "FAIL: tcpdump died during the test" >&2; exit 1; }
$C exec -T sink python -c "import socket; s=socket.socket(); s.settimeout(2); s.connect_ex(('$CONTROL_IP', 9))" || true
sleep 1
stop_capture
read_pcap() { sudo tcpdump -n -r log/egress.pcap "$@" 2>/dev/null | wc -l; }
control=$(read_pcap "dst host $CONTROL_IP")
outside=$(awk '$2 == "DNS" || $2 == "TCP"' log/sink.log)
packets=$(read_pcap "not host $CONTROL_IP")
if [ "$control" = 0 ]; then
  echo "FAIL: the control packet to $CONTROL_IP is not in the capture: the capture is blind" >&2
  exit 1
fi
if [ -n "$outside" ] || [ "$packets" != 0 ]; then
  echo "FAIL: Plane called out with every egress seam off" >&2
  echo "$outside" >&2
  sudo tcpdump -n -r log/egress.pcap "not host $CONTROL_IP" 2>/dev/null | head -20 >&2
  exit 1
fi

$C run --rm -T -e PLANE_ALLOW_UPDATES=1 api python manage.py register_instance control >/dev/null
sleep 2
if ! grep -q "DNS .* api.github.com" log/sink.log; then
  echo "FAIL: the positive control (PLANE_ALLOW_UPDATES=1) was not captured: the capture is blind" >&2
  exit 1
fi
trap - EXIT
cleanup || { echo "FAIL: cleanup failed: check docker compose -p $PROJECT and DOCKER-USER" >&2; exit 1; }
echo "ok: no outside names or packets with every seam off; both controls were captured; all removed"
