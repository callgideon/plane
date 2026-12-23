#!/bin/bash
# No-phone-home test: start Plane's backend (built from this tree) with every PLANE_ALLOW_* unset, behind a
# DNS sink that logs every outside name, with forwarding out of its bridge dropped and captured. Drive the
# paths that call out upstream (instance registration on start and restart, the telemetry push, a link
# preview, directly and through the worker), then require zero outside names and zero outside packets.
# Controls, so a blind sink or capture cannot pass: a lookup the sink must log before Plane starts, a packet
# the capture must hold, and PLANE_ALLOW_UPDATES=1 seen by the sink only after Plane's own processes stopped.
# Any failed step fails the test, and ok is printed only after every resource it made is removed.
# Everything it makes carries this run's id: the compose project, the bridge, the nft table. Cleanup touches
# those names only, and runs no `down` unless docker answered. Needs docker, and sudo for nft and tcpdump.
set -euo pipefail
cd "$(dirname "$0")"
ID=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
PROJECT=plane-egress-$ID                 # compose labels every container, network and volume with it
export EGRESS_BRIDGE=bpe$ID              # compose.yml names the bridge from it (at most 15 chars)
TABLE=plane_egress_$ID                   # this run's own nft table: the drop rule, deleted by name
C="docker compose -p $PROJECT -f compose.yml"
CONTROL_IP=192.0.2.1                     # TEST-NET-1: never routed, so the control packet can only be seen in the capture
CONTROL_NAME=sink-ready-$ID.test         # new each run: the lookup that proves the sink logs before Plane starts
mkdir -p log
: > log/sink.log
rm -f log/egress.pcap log/tcpdump.err
TCPDUMP=

fail() { echo "FAIL: $*" >&2; exit 1; }

# The run's containers, or a failure if docker did not answer (then nothing may be removed on a guess).
mine() { docker ps -aq --filter "label=com.docker.compose.project=$PROJECT"; }

# tcpdump exits 0 on SIGINT after flushing; any other status means the capture cannot be trusted.
stop_capture() {
  [ -n "$TCPDUMP" ] || return 0
  local pid=$TCPDUMP rc=0
  TCPDUMP=
  sudo kill -INT "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  return $rc
}

# Every step runs and interrupts are held off. The table is looked up by its name, so an interrupt between
# making it and noting it cannot leave it behind; it is deleted only once docker confirms none of the run's
# containers is left, so a survivor never loses the drop. Returns 1 if any step failed or could not be checked.
cleanup() {
  trap '' INT TERM
  local rc=0 tables left
  stop_capture || true
  if mine >/dev/null; then
    $C down -v --remove-orphans >/dev/null 2>&1 || rc=1
  else
    echo "docker did not answer: project $PROJECT left as it is" >&2; rc=1
  fi
  if ! left=$(mine) || [ -n "$left" ]; then
    echo "containers of $PROJECT may remain: nft table inet $TABLE kept" >&2
    return 1
  fi
  if tables=$(sudo nft list tables); then
    if grep -qx "table inet $TABLE" <<<"$tables"; then sudo nft delete table inet "$TABLE" || rc=1; fi
  else
    rc=1                                    # nft itself failed: the table may still be there
  fi
  return $rc
}
on_exit() {
  local rc=$?
  cleanup || { echo "cleanup failed: check docker compose -p $PROJECT and nft table inet $TABLE" >&2; rc=1; }
  exit $rc
}
existing=$(mine) || fail "docker ps failed: not starting"
[ -z "$existing" ] || fail "compose project $PROJECT exists: not touching it"
trap on_exit EXIT
trap 'exit 130' INT TERM

# Plane's processes are healthy: api answers, worker and beat run, and the worker answers the broker.
healthy() {
  for _ in $(seq 120); do
    curl -sf -o /dev/null http://127.0.0.1:18000/api/instances/ && break
    sleep 3
  done
  curl -sf -o /dev/null http://127.0.0.1:18000/api/instances/ || { $C logs api | tail -40; fail "api did not come up"; }
  local running
  running=$($C ps --status running --services)
  for s in api worker beat-worker; do grep -qx "$s" <<<"$running" || { $C logs "$s" | tail -40; fail "$s is not running"; }; done
  for _ in $(seq 20); do
    $C exec -T worker celery -A plane inspect ping -t 5 >/dev/null 2>&1 && return 0
    sleep 3
  done
  $C logs worker | tail -40; fail "the worker does not answer the broker"
}

$C build -q
$C up --no-start
sudo nft "add table inet $TABLE; add chain inet $TABLE blockout { type filter hook forward priority -1; policy accept; }; add rule inet $TABLE blockout iifname \"$EGRESS_BRIDGE\" oifname != \"$EGRESS_BRIDGE\" counter drop"
sudo tcpdump -i "$EGRESS_BRIDGE" -n -U -w log/egress.pcap \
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

healthy
$C exec -T api python manage.py shell -c "
from plane.license.bgtasks.telemetry_metrics import push_instance_metrics
from plane.bgtasks.work_item_link_task import crawl_work_item_link_title
push_instance_metrics()
crawl_work_item_link_title('00000000-0000-0000-0000-000000000000', 'https://example.com/')
"
$C restart api worker beat-worker
healthy
# The same paths queued through the broker, so the worker runs them too. A task counts only on the worker's
# task-succeeded event for that task's own id (await_task.py; Plane has no result backend, and worker stats
# count a task when it is accepted, not when it finishes).
run_task() {  # run_task <task name> <args as JSON> [timeout s]
  $C exec -T worker python - "$1" "$2" "${3:-120}" < await_task.py  # run.sh works from its own folder
}
# the waiter is not blind: a real task the worker accepts but that fails (wrong arguments) must not count,
# and its task-failed event must be seen (so events do reach the waiter)
out=$(run_task plane.bgtasks.work_item_link_task.crawl_work_item_link_title '[]' 60) \
  && fail "a failing task counted as succeeded: the task waiter is blind"
case $out in *task-failed*) ;; *) fail "the waiter saw no task-failed for a failing task: $out" ;; esac
run_task plane.license.bgtasks.telemetry_metrics.push_instance_metrics '[]' || fail "queued push_instance_metrics did not succeed"
run_task plane.bgtasks.work_item_link_task.crawl_work_item_link_title \
  '["00000000-0000-0000-0000-000000000000", "https://example.com/"]' || fail "queued crawl_work_item_link_title did not succeed"
sleep 20
healthy  # again at the end: a worker or beat that died during the run fails it

# Plane's own processes stop before the negative verdict, so nothing of theirs can land after it.
$C stop api worker beat-worker >/dev/null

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

# Positive control: a fresh lookup, after the verdict's log, made by the opt-in command alone.
seen=$(wc -l < log/sink.log)
$C run --rm --no-deps -T -e PLANE_ALLOW_UPDATES=1 api python manage.py register_instance control >/dev/null
sleep 2
tail -n +"$((seen + 1))" log/sink.log | grep -q "DNS .* api.github.com" \
  || fail "the positive control (PLANE_ALLOW_UPDATES=1) was not seen by the sink"

trap - EXIT
cleanup || fail "cleanup failed: check docker compose -p $PROJECT and nft table inet $TABLE"
echo "ok: no outside names or packets with every seam off; all three controls were seen; all removed"
