#!/bin/bash
set -u
export PATH="/home/box/.acdev/versions/1.2.3/bin:$PATH"
export LD_LIBRARY_PATH="/home/box/.local/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
PROOF=/tmp/huly-stack-proof
LOG1=/tmp/huly-proof-owner.log
LOG2=/tmp/huly-proof-member.log
PORT1=19101
PORT2=19102
ROOT=/workspace/huly-dopame-migration
# `bun` on PATH can be an sh wrapper that does not exec: $! would be the
# wrapper and `kill $PID` would leave the real adapter running. Use the binary.
BUN_BIN=$(bun -e 'console.log(process.execPath)' 2>/dev/null || command -v bun)
# Everything this proof started (adapters and the services they spawn, which
# run in their own process groups) carries ACDE_APP_DATA=$PROOF.
proof_pids() {
  for p in /proc/[0-9]*; do
    { tr '\0' '\n' <"$p/environ"; } 2>/dev/null | grep -qx "ACDE_APP_DATA=$PROOF" && echo "${p#/proc/}"
  done
}
cleanup() {
  local sig pids
  for sig in TERM KILL; do
    pids=$(proof_pids)
    [ -n "$pids" ] || return 0
    kill -"$sig" $pids 2>/dev/null
    sleep 2
  done
}
trap cleanup EXIT

rm -rf "$PROOF"
mkdir -p "$PROOF"
rm -f "$LOG1" "$LOG2"

wait_log() {
  local file=$1 pat=$2 timeout=$3
  local start=$(date +%s)
  while true; do
    if rg -q "$pat" "$file" 2>/dev/null; then
      return 0
    fi
    if (( $(date +%s) - start >= timeout )); then
      echo "TIMEOUT waiting for /$pat/ in $file" >&2
      return 1
    fi
    sleep 0.4
  done
}

pg_count() {
  ps -eo pid,cmd | awk -v d="$PROOF/pgdata" 'index($0, "postgres") && index($0, d) && !/awk/ {c++} END{print c+0}'
}

pg_pids() {
  ps -eo pid,cmd | awk -v d="$PROOF/pgdata" 'index($0, "postgres") && index($0, "-D") && index($0, d) && !/awk/ {print $1}'
}

echo "== start owner on :$PORT1 =="
cd "$ROOT"
ACDE_APP_DATA="$PROOF" PORT="$PORT1" "$BUN_BIN" server.ts >"$LOG1" 2>&1 &
PID1=$!
echo "owner bun pid $PID1"
if ! wait_log "$LOG1" "adapter listening on port $PORT1" 90; then
  echo "OWNER LOG:"; tail -80 "$LOG1"
  kill -TERM "$PID1" 2>/dev/null || true
  exit 1
fi
# wait until stack ready (status or fulltext/core started)
if ! wait_log "$LOG1" "stack role owner|adapter listening" 10; then
  true
fi
# poll status
for i in $(seq 1 90); do
  if curl -sf "http://127.0.0.1:$PORT1/__huly/api/status" >/tmp/huly-proof-status1.json 2>/dev/null; then
    ready=$(python3 -c 'import json;d=json.load(open("/tmp/huly-proof-status1.json"));print(d.get("stackRole"), d.get("stackReady"))')
    echo "owner poll: $ready"
    if [ "$ready" = "owner True" ] || [ "$ready" = "owner true" ]; then
      break
    fi
  fi
  sleep 1
done
echo "owner status:"; cat /tmp/huly-proof-status1.json 2>/dev/null | python3 -m json.tool | head -40
C1=$(pg_count)
PIDS1=$(pg_pids)
echo "postgres count after owner: $C1 pids: $PIDS1"
if [ "$C1" -lt 1 ]; then
  echo "FAIL: owner did not start postgres"
  tail -80 "$LOG1"
  kill -TERM "$PID1" 2>/dev/null || true
  exit 1
fi

echo "== start second adapter on :$PORT2 (should attach, not start postgres) =="
ACDE_APP_DATA="$PROOF" PORT="$PORT2" "$BUN_BIN" server.ts >"$LOG2" 2>&1 &
PID2=$!
echo "member bun pid $PID2"
if ! wait_log "$LOG2" "attaching to existing stack" 90; then
  echo "MEMBER LOG:"; tail -80 "$LOG2"
  echo "OWNER LOG tail:"; tail -40 "$LOG1"
  kill -TERM "$PID2" "$PID1" 2>/dev/null || true
  exit 1
fi
for i in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:$PORT2/__huly/api/status" >/tmp/huly-proof-status2.json 2>/dev/null; then
    ready=$(python3 -c 'import json;d=json.load(open("/tmp/huly-proof-status2.json"));print(d.get("stackRole"), d.get("stackReady"))')
    echo "member poll: $ready"
    if [ "$ready" = "member True" ] || [ "$ready" = "member true" ]; then
      break
    fi
  fi
  sleep 0.5
done

echo "member log attach lines:"
rg -n 'attaching|stack role|PostgreSQL did not|initdb|started postgres' "$LOG2" || true
echo "member status:"; cat /tmp/huly-proof-status2.json 2>/dev/null | python3 -m json.tool | head -40

C2=$(pg_count)
PIDS2=$(pg_pids)
echo "postgres count after member: $C2 pids: $PIDS2"

python3 - <<'PY'
import json,sys
s1=json.load(open('/tmp/huly-proof-status1.json'))
s2=json.load(open('/tmp/huly-proof-status2.json'))
print('owner role', s1.get('stackRole'), 'pg', s1.get('postgres'), 'front', s1.get('ports',{}).get('front'))
print('member role', s2.get('stackRole'), 'pg', s2.get('postgres'), 'front', s2.get('ports',{}).get('front'))
ok=True
if s1.get('stackRole')!='owner':
    print('FAIL: first is not owner'); ok=False
if s2.get('stackRole')!='member':
    print('FAIL: second is not member'); ok=False
if s1.get('postgres')!=s2.get('postgres') or not s1.get('postgres'):
    print('FAIL: postgres ports differ or missing'); ok=False
if s1.get('ports')!=s2.get('ports'):
    print('FAIL: service ports differ'); ok=False
if ok:
    print('PORT_MATCH_OK')
PY

if [ "$C2" != "$C1" ]; then
  echo "FAIL: postgres process count changed ($C1 -> $C2)"
  FAIL=1
else
  echo "POSTGRES_COUNT_UNCHANGED $C2"
fi
if [ "$PIDS2" != "$PIDS1" ]; then
  echo "FAIL: postgres pids changed ($PIDS1 -> $PIDS2)"
  FAIL=1
else
  echo "POSTGRES_PIDS_UNCHANGED $PIDS2"
fi

# Ensure second log did not start postgres
if rg -q 'started postgres' "$LOG2"; then
  echo "FAIL: member log shows started postgres"
  FAIL=1
fi
if rg -q 'PostgreSQL did not become ready' "$LOG2"; then
  echo "FAIL: member hit waitPostgres timeout"
  FAIL=1
fi
if ! rg -q 'attaching to existing stack' "$LOG2"; then
  echo "FAIL: member did not log attach"
  FAIL=1
fi

echo "== stop member; postgres should stay =="
kill -TERM "$PID2" 2>/dev/null || true
for i in $(seq 1 15); do
  if ! kill -0 "$PID2" 2>/dev/null; then break; fi
  sleep 0.3
done
# if still alive, kill
if kill -0 "$PID2" 2>/dev/null; then
  echo "member ignored TERM, KILL"
  kill -KILL "$PID2" 2>/dev/null || true
  sleep 0.5
fi
C3=$(pg_count)
echo "postgres count after member exit: $C3"
if [ "$C3" -lt 1 ]; then
  echo "FAIL: postgres died when member exited"
  FAIL=1
else
  echo "POSTGRES_SURVIVED_MEMBER_EXIT"
fi

echo "== stop owner; postgres should stop =="
kill -TERM "$PID1" 2>/dev/null || true
for i in $(seq 1 20); do
  if ! kill -0 "$PID1" 2>/dev/null && [ "$(pg_count)" -eq 0 ]; then break; fi
  sleep 0.4
done
if kill -0 "$PID1" 2>/dev/null; then
  echo "owner ignored TERM, KILL"
  kill -KILL "$PID1" 2>/dev/null || true
  # also term leftover postgres in proof dir
  sleep 0.5
  pids=$(pg_pids)
  if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null || true; sleep 1; fi
fi
C4=$(pg_count)
echo "postgres count after owner exit: $C4"
if [ "$C4" -ne 0 ]; then
  echo "WARN: postgres still running after owner exit, cleaning"
  pids=$(pg_pids)
  if [ -n "$pids" ]; then kill -TERM $pids 2>/dev/null || true; sleep 1; fi
  pids=$(pg_pids)
  if [ -n "$pids" ]; then kill -KILL $pids 2>/dev/null || true; fi
fi

if [ "${FAIL:-0}" = 1 ]; then
  echo "PROOF_FAIL"
  exit 1
fi
echo "PROOF_OK"
exit 0
