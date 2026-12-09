#!/usr/bin/env bash
# v3 接口冒烟：bash tools/smoke-v3.sh [port]
set -u
PORT=${1:-18765}
CFG=/vol1/@appshare/Harness/dshapk/bridge/config.json
B=http://127.0.0.1:$PORT
T=$(python3 -c "import json;print(json.load(open('$CFG'))['token'])")
SID=session-c19cb164-bc4f-45b7-9862-dc057c0b3019
pass=0; fail=0
chk(){ if printf '%s' "$3" | grep -q -- "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 -> ${3:0:220}"; fail=$((fail+1)); fi; }
H=(-H "X-Auth: $T")

echo '== /m/state slim 体积'
curl -s "${H[@]}" "$B/m/state" -o /tmp/s3.json -w '  bytes=%{size_download}\n'
python3 - <<'PY'
import json
d=json.load(open('/tmp/s3.json'))
n=len(d['sessions'])
print('  会话数', n, '| 单条均值', round(len(open('/tmp/s3.json','rb').read())/max(n,1)), 'B')
PY
chk 'slim 含 needsInput' 'needsInput' "$(cat /tmp/s3.json)"
chk 'slim 含 pin' 'pin' "$(cat /tmp/s3.json)"
ST=$(python3 -c "import json;print(json.load(open('/tmp/s3.json'))['serverTime'])")
echo '== 增量 since'
D=$(curl -s "${H[@]}" "$B/m/state?since=$ST"); chk 'full:false' '"full": *false' "$D"
echo '== 分页 / since 消息'
PG=$(curl -s "${H[@]}" "$B/m/session/$SID?limit=5"); chk '分页 hasMore' 'hasMore' "$PG"
SN=$(curl -s "${H[@]}" "$B/m/session/$SID/since?afterSeq=0"); chk 'since 有 messages' 'messages' "$SN"
echo '== 搜索'
SR=$(curl -s "${H[@]}" "$B/m/search?q=pong"); chk 'search items' 'items' "$SR"
echo '== 置顶/隐藏'
chk 'pin on' '"ok": *true' "$(curl -s -X POST "${H[@]}" -H 'content-type: application/json' -d '{"on":true}' "$B/m/session/$SID/pin")"
chk 'pin off' '"ok": *true' "$(curl -s -X POST "${H[@]}" -H 'content-type: application/json' -d '{"on":false}' "$B/m/session/$SID/pin")"
chk 'hidden list' 'items' "$(curl -s "${H[@]}" "$B/m/hidden")"
echo '== 版本/升级'
V=$(curl -s "${H[@]}" "$B/m/version"); chk 'version' 'versionCode' "$V"
code=$(curl -s -o /tmp/apk.bin -w '%{http_code}' "$B/m/apk?t=$T"); chk 'apk 200' '^200$' "$code"
echo '== 流'
SS=$(curl -s -m 3 -N "$B/m/stream/$SID?t=$T" | head -c 300); chk 'stream 有事件' 'event:\|data:' "$SS"
echo '== meta / capabilities'
chk 'meta lastCwd' 'lastCwd' "$(curl -s "${H[@]}" "$B/m/meta")"
C=$(curl -s "${H[@]}" "$B/m/capabilities"); chk 'capabilities' 'stream' "$C"; echo "  capabilities=$C"
echo; echo "PASS=$pass FAIL=$fail"; [ $fail -eq 0 ] || exit 1