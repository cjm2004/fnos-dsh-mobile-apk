#!/usr/bin/env bash
# 移动 API 冒烟测试（lead 验收用）。用法: bash tools/smoke.sh [port]
set -u
PORT=${1:-18765}
CFG=/vol1/@appshare/Harness/dshapk/bridge/config.json
BASE=http://127.0.0.1:$PORT
TOKEN=$(python3 -c "import json;print(json.load(open('$CFG'))['token'])" 2>/dev/null)
if [ -z "$TOKEN" ]; then echo "FAIL: no token in $CFG"; exit 1; fi
pass=0; fail=0
chk() { # name expected_substr body
  if printf '%s' "$3" | grep -q "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 -> ${3:0:200}"; fail=$((fail+1)); fi
}
echo '== health (no auth)'
chk 'health' '"ok"' "$(curl -s -m 5 $BASE/m/health)"
echo '== auth required'
code=$(curl -s -o /dev/null -w '%{http_code}' $BASE/m/state)
chk 'rejects missing token' '40[13]' "$code"
echo '== state'
STATE=$(curl -s -m 15 -H "X-Auth: $TOKEN" $BASE/m/state)
chk 'state.sessions' 'sessions' "$STATE"
SID=$(printf '%s' "$STATE" | python3 -c "import json,sys;d=json.load(sys.stdin);s=d['sessions'];print(s[0]['id'] if s else '')" 2>/dev/null)
chk 'has session id' '.' "$SID"
echo '== session detail'
DET=$(curl -s -m 20 -H "X-Auth: $TOKEN" "$BASE/m/session/$SID?limit=10")
chk 'detail.messages' 'messages' "$DET"
echo '== meta'
chk 'meta' 'defaultCwd' "$(curl -s -m 10 -H "X-Auth: $TOKEN" $BASE/m/meta)"
echo '== SSE (2s)'
SSE=$(curl -s -m 2 -N -H "X-Auth: $TOKEN" "$BASE/m/events?t=$TOKEN" | head -c 400)
chk 'sse streams' 'sessions\|event:' "$SSE"
echo
echo "PASS=$pass FAIL=$fail"
[ $fail -eq 0 ] || exit 1