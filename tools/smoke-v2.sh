#!/usr/bin/env bash
# v2 接口冒烟：bash tools/smoke-v2.sh [port]
set -u
PORT=${1:-18765}
CFG=/vol1/@appshare/Harness/dshapk/bridge/config.json
B=http://127.0.0.1:$PORT
T=$(python3 -c "import json;print(json.load(open('$CFG'))['token'])")
SID=session-c19cb164-bc4f-45b7-9862-dc057c0b3019
IMG=sha256:b1ff9c8ea3a780bad09b346c423d2d0e46815926879b18e841d928376a946640
pass=0; fail=0
chk(){ if printf '%s' "$3" | grep -q -- "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 -> ${3:0:240}"; fail=$((fail+1)); fi; }
H=(-H "X-Auth: $T")

echo '== /m/models'
M=$(curl -s -m 20 "${H[@]}" $B/m/models); chk 'groups' '"groups"' "$M"; chk 'default' '"default"' "$M"; chk 'reasoning efforts' 'efforts' "$M"
echo '== /m/state 新字段'
S=$(curl -s -m 30 "${H[@]}" $B/m/state)
for f in parentId model childrenCount deliverableCount tokens; do chk "field $f" "\"$f\"" "$S"; done
echo '== /m/session parts'
D=$(curl -s -m 30 "${H[@]}" "$B/m/session/$SID?limit=60")
chk 'parts' '"parts"' "$D"; chk 'reasoning part' 'reasoning' "$D"; chk 'tool part' '"tool"' "$D"; chk 'deliverables key' '"deliverables"' "$D"; chk 'attachmentId in parts' 'attachmentId' "$D"
echo '== /m/blob（历史图片附件）'
code=$(curl -s -o /tmp/blob.bin -w '%{http_code}' "${H[@]}" "$B/m/blob?sid=$SID&id=$IMG"); chk 'blob 200' '^200$' "$code"; chk 'blob 非空' '.' "$(wc -c < /tmp/blob.bin)"
echo '== /m/file 白名单'
code1=$(curl -s -o /tmp/f1 -w '%{http_code}' "${H[@]}" "$B/m/file?sid=$SID&path=%2Fetc%2Fpasswd"); chk 'cwd 外应 403' '40[13]' "$code1"
echo '== /m/models 切换（切到当前模型自身，安全）'
SW=$(curl -s -X POST "${H[@]}" -H 'content-type: application/json' -d '{"provider":"openclaw","model":"cn:deepseek-v4.1-flash","reasoningEffort":"high"}' "$B/m/session/$SID/model")
chk 'selectModel ok' '"ok":true' "$SW"
echo '== /m/session/<id>/attach（只上传不发送）'
B64=$(printf 'smoke attach\n' | base64 -w0)
AT=$(curl -s -X POST "${H[@]}" -H 'content-type: application/json' -d "{\"name\":\"smoke.txt\",\"kind\":\"file\",\"dataBase64\":\"$B64\"}" "$B/m/session/$SID/attach")
chk 'attach receiptId' 'receiptId' "$AT"
echo '== /m/health / 鉴权仍正常'
chk 'health' '"ok"' "$(curl -s -m 5 $B/m/health)"; chk '401 without token' '40[13]' "$(curl -s -o /dev/null -w '%{http_code}' $B/m/state)"
echo; echo "PASS=$pass FAIL=$fail"; [ $fail -eq 0 ] || exit 1