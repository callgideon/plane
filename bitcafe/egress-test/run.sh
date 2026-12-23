#!/bin/bash
# No-phone-home test: start Plane's backend (built from this tree) with every PLANE_ALLOW_* unset, behind a
# DNS sink that logs every outside name, with forwarding out of its bridge dropped and captured. Drive the
# paths that call out upstream (instance registration on start and restart, the telemetry push, a link
# preview), then require zero outside names and zero outside packets.
# Controls, so a blind sink or capture cannot pass: a lookup the sink must log before Plane starts, a packet
# the capture must hold, and PLANE_ALLOW_UPDATES=1 seen by the sink at the end. Any failed step fails the test,
# and ok is printed only after every resource it made is removed. Needs docker, and sudo for iptables and tcpdump.
set -euo pipefail
cd "$(dirname "$0")"
PROJECT=${EGRESS_PROJECT:-plane-egress-$$-$RANDOM}  # its own project: cleanup removes only what this run made
BR=br-plane-egress
RULE=(DOCKER-USER -i "$BR" ! -o "$BR" -j DROP)
C="docker compose -p $PROJECT -f compose.yml"
CONTROL_IP=192.0.2.1          # TEST-NET-1: never routed, so the control packet can only be seen in the capture
CONTROL_NAME=sink-ready.test  # the lookup that proves the sink logs before Plane starts
mkdir -p log
: > log/sink.log
rm -f log/egress.pcap log/tcpdump.err
TCPDUMP=

fail() { echo "FAIL: $*" >&2; exit 1; }

# tcpdump exits 0 on SIGINT after flushing; any other status means the capture cannot be trusted.
stop_capture() {
  [ -n "$TCPDUMP" ] || return 0
  local pid=$TCPDUMP rc=0
  TCPDUMP=
  sudo kill -INT "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  return $rc
}

# Every step runs, interrupts are held off, and the rule is removed wherever it is present, so an interrupt
# between inserting it and noting it cannot leave it behind. Returns 1 if any step failed.
cleanup() {
  trap '' INT TERM
  local rc=0
  stop_capture || true
  $C down -v --remove-orphans >/dev/null 2>&1 || rc=1
  local check
  while :; do
    check=0
    sudo iptables -C "${RULE[@]}" 2>/dev/null || check=$?
    [ "$check" = 1 ] && break                      # absent
    [ "$check" = 0 ] && sudo iptables -D "${RULE[@]}" && continue
    rc=1; break                                    # iptables itself failed: the rule may still be there
  done
  return $rc
}
on_exit() {
  local rc=$?
  cleanup || { echo "cleanup failed: check docker compose -p $PROJECT and the DOCKER-USER chain" >&2; rc=1; }
  exit $rc
}
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")" ] || fail "compose project $PROJECT exists: not touching it"
trap on_exit EXIT
trap 'exit 130' INT TERM

$C build -q
$C up --no-start
sudo iptables -I "${RULE[@]}"
sudo tcpdump -i "$BR" -n -U -w log/egress.pcap \
  'ip and not src host 10.99.77.1 and not (src net 10.99.77.0/24 and dst net 10.99.77.0/24)' 2>log/tcpdump.err &
TCPDUMP=$!
for _ in $(seq 50); do grep -q "listening on" log/tcpdump.err && break; sleep 0.2; done
grep -q "listening on" log/tcpdump.err || { cat log/tcpdump.err >&2; fail "tcpdump did not start"; }

# The sink first, proven to log a lookup, so no early lookup by Plane can go unseen.
$C up -d sink
looked=
for _ in $(seq 30); do
  if $C run --rm --no-deps -T migrator python -c "import socket; socket.getaddrinfo('$CONTROL_NAME', 80)" >/dev/null 2>&1 \
    && grep -q "DNS .* $CONTROL_NAME" log/sink.log; then looked=1; break; fi
  sleep 1
done
[ -n "$looked" ] || fail "no answered control lookup logged by the sink: the DNS capture is blind"
$C up -d

up() {
  for _ in $(seq 120); do
    curl -sf -o /dev/null http://127.0.0.1:18000/api/instances/ && return 0
    sleep 3
  done
  $C logs api | tail -40
  fail "api did not come up"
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
ps -p "$TCPDUMP" >/dev/null || { cat log/tcpdump.err >&2; fail "tcpdump died during the test"; }
$C exec -T sink python -c "import socket; s=socket.socket(); s.settimeout(2); s.connect_ex(('$CONTROL_IP', 9))"
sleep 1
stop_capture || { cat log/tcpdump.err >&2; fail "tcpdump did not exit cleanly"; }
read_pcap() { sudo tcpdump -n -r log/egress.pcap "$@" 2>/dev/null | wc -l; }
control=$(read_pcap "dst host $CONTROL_IP")
packets=$(read_pcap "not host $CONTROL_IP")
outside=$(awk -v c="$CONTROL_NAME" '($2 == "DNS" && $4 != c) || $2 == "TCP"' log/sink.log)
[ "$control" != 0 ] || fail "the control packet to $CONTROL_IP is not in the capture: the capture is blind"
if [ -n "$outside" ] || [ "$packets" != 0 ]; then
  echo "$outside" >&2
  sudo tcpdump -n -r log/egress.pcap "not host $CONTROL_IP" 2>/dev/null | head -20 >&2
  fail "Plane called out with every egress seam off"
fi

$C run --rm -T -e PLANE_ALLOW_UPDATES=1 api python manage.py register_instance control >/dev/null
sleep 2
grep -q "DNS .* api.github.com" log/sink.log || fail "the positive control (PLANE_ALLOW_UPDATES=1) was not seen by the sink"

trap - EXIT
cleanup || fail "cleanup failed: check docker compose -p $PROJECT and the DOCKER-USER chain"
echo "ok: no outside names or packets with every seam off; all three controls were seen; all removed"
