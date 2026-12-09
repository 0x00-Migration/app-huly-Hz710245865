#!/usr/bin/env bash
# Fix 4: Huly starts while Redpanda is down, Redpanda comes up later.
# Expect the owner to restart transactor/workspace against the broker and a
# new workspace to be created (workspace service talks to Kafka).
# Usage: bash notes/prove-queue-late-redpanda.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
D=$(mktemp -d /tmp/q4-XXXX); RPD=$(mktemp -d /tmp/q4rp-XXXX)
PORT=${PORT:-13471}; KPORT=${KPORT:-19092}
RP=$ROOT/testdeps/redpanda-image/opt/redpanda
mkdir -p "$D"
cat > "$D/config.json" <<J
{"redpanda":"127.0.0.1:$KPORT","elasticsearch":"http://127.0.0.1:19299","minioUser":"huly","secret":"q4secret0123456789","minioPassword":"q4minio0123456789"}
J
# Bundled services are spawned detached (own process groups) and their
# cmdlines do not contain $D, so the group kill and pkill -f miss them; they
# all inherit ACDE_APP_DATA=$D.
run_pids() { for p in /proc/[0-9]*; do { tr '\0' '\n' <"$p/environ"; } 2>/dev/null | grep -qx "ACDE_APP_DATA=$D" && echo "${p#/proc/}"; done; }
cleanup() {
  kill -- -$SRV 2>/dev/null; sleep 3; pkill -INT -f "$D/pgdata" 2>/dev/null; pkill -f "$D" 2>/dev/null; kill $RPPID 2>/dev/null; pkill -f "$RPD" 2>/dev/null
  local sig pids
  for sig in TERM KILL; do pids=$(run_pids); [ -n "$pids" ] || break; kill -$sig $pids 2>/dev/null; sleep 2; done
}
trap cleanup EXIT
ACDE_APP_DATA=$D PORT=$PORT setsid bash "$ROOT/scripts/run-standalone.sh" > "$D/server.out" 2>&1 & SRV=$!
for i in $(seq 1 240); do grep -q '"status": "ready"' "$D/stack-state.json" 2>/dev/null && break; sleep 1; done
echo "stack ready after ${i}s"; python3 -c "import json;print('queue', json.load(open('$D/stack-state.json')).get('queue'))"
sleep 20
echo "workspace ECONNREFUSED before redpanda: $(grep -c ECONNREFUSED $D/logs/workspace.log)"
cat > "$RPD/rp.yaml" <<Y
redpanda:
    data_directory: $RPD/data
    empty_seed_starts_cluster: true
    seed_servers: []
    rpc_server: {address: 127.0.0.1, port: 0}
    admin: [{address: 127.0.0.1, port: ${APORT:-19644}}]
    kafka_api: [{address: 127.0.0.1, port: $KPORT}]
    advertised_kafka_api: [{address: 127.0.0.1, port: $KPORT}]
    developer_mode: true
    auto_create_topics_enabled: true
rpk: {overprovisioned: true}
Y
mkdir -p "$RPD/data"
$RP/lib/ld.so --library-path $RP/lib $RP/libexec/redpanda --redpanda-cfg "$RPD/rp.yaml" --smp 1 --memory 1G --overprovisioned --unsafe-bypass-fsync=true --reserve-memory 0M > "$RPD/out.log" 2>&1 & RPPID=$!
T0=$(date +%s)
for i in $(seq 1 120); do grep -q 'queue services restarted' "$D/server.out" && break; sleep 1; done
echo "restart log after $(( $(date +%s) - T0 ))s:"; grep -E 'redpanda reachable|queue services restarted|restart failed' "$D/server.out"
python3 -c "import json;print('queue', json.load(open('$D/stack-state.json')).get('queue'))"
# create a workspace through the adapter -> account -> workspace service (Kafka)
A="http://127.0.0.1:$PORT/_accounts"
TOK=$(curl -s -H 'content-type: application/json' -d '{"method":"signUp","params":{"email":"q4@example.com","password":"Q4pass12345","firstName":"Q","lastName":"Four"}}' $A | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["token"])')
curl -s -H 'content-type: application/json' -H "authorization: Bearer $TOK" -d '{"method":"createWorkspace","params":{"workspaceName":"Q4"}}' $A | head -c 300; echo
for i in $(seq 1 120); do grep -qE 'CREATE-DONE|CREATE-FAILED' $D/logs/workspace.log && break; sleep 1; done
sleep 3
grep -E 'CREATE-DONE|CREATE-FAILED' $D/logs/workspace.log | cut -c1-120
if grep -q 'queue services restarted' "$D/server.out" && grep -q 'CREATE-DONE' $D/logs/workspace.log && ! grep -q 'CREATE-FAILED' $D/logs/workspace.log; then echo PROVE_QUEUE_LATE_REDPANDA_OK; else echo PROVE_QUEUE_LATE_REDPANDA_FAIL; tail -30 "$D/server.out"; fi
