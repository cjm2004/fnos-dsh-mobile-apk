#!/usr/bin/env bash
# v4 接口冒烟：bash tools/smoke-v4.sh [port]
# 覆盖：/m/permissions、POST /m/session/<id>/permission、/m/session/<id>/usage、
#       /m/state 的 permission/permissionLabel 与扩展 tokens（slim ≤1.2KB/条）。
# 会临时把测试会话切到 read-only 再切回原档位（默认切回 danger-full-access）。
set -u
PORT=${1:-18765}
CFG=/vol1/@appshare/Harness/dshapk/bridge/config.json
B=http://127.0.0.1:$PORT
T=$(python3 -c "import json;print(json.load(open('$CFG'))['token'])")
SID=session-c19cb164-bc4f-45b7-9862-dc057c0b3019
NONLIVE=session-8020becf-38a6-4e83-beb1-e4fa35c72122   # 持久化但非 live 的老会话
pass=0; fail=0
chk(){ if printf '%s' "$3" | grep -q -- "$2"; then echo "  ok   $1"; pass=$((pass+1)); else echo "  FAIL $1 -> ${3:0:220}"; fail=$((fail+1)); fi; }
H=(-H "X-Auth: $T")
J=(-H 'content-type: application/json')

echo '== /m/permissions'
P=$(curl -s -m 10 "${H[@]}" "$B/m/permissions")
chk 'options 三档' 'read-only' "$P"
chk 'label 中文' '仅可查看' "$P"
chk 'defaultPreset' 'defaultPreset' "$P"
chk 'current 映射' '"current"' "$P"

echo '== /m/state 新字段 + slim 体积'
curl -s "${H[@]}" "$B/m/state" -o /tmp/s4.json -w '  bytes=%{size_download}\n'
python3 - <<'PY'
import json
d=json.load(open('/tmp/s4.json'))
sizes=[len(json.dumps(s,ensure_ascii=False,separators=(',',':')).encode()) for s in d['sessions']]
print('  会话数',len(sizes),'| 单条均值',round(sum(sizes)/max(len(sizes),1)),'B','| 单条最大',max(sizes),'B')
s=[x for x in d['sessions'] if x['id']=='session-c19cb164-bc4f-45b7-9862-dc057c0b3019']
if s:
    t=s[0].get('tokens') or {}
    print('  tokens 六字段:',sorted(t.keys()))
    print('  permission=',s[0].get('permission'),'| permissionLabel=',s[0].get('permissionLabel'))
PY
chk 'slim 含 permission' '"permission"' "$(cat /tmp/s4.json)"
chk 'slim 含 permissionLabel' 'permissionLabel' "$(cat /tmp/s4.json)"
chk 'tokens.cacheHitRate' 'cacheHitRate' "$(cat /tmp/s4.json)"
python3 - <<'PY'
import json,sys
d=json.load(open('/tmp/s4.json'))
sizes=[len(json.dumps(s,ensure_ascii=False,separators=(',',':')).encode()) for s in d['sessions']]
sys.exit(0 if max(sizes) <= 1228 else 1)
PY
chk 'slim ≤1.2KB/条' '^0$' "$?"

echo '== usage（真实缓存数据）'
U=$(curl -s -m 15 "${H[@]}" "$B/m/session/$SID/usage")
chk 'tokens' 'uncachedInput' "$U"
chk 'cacheHitRate' 'cacheHitRate' "$U"
chk 'context' 'usedTokens' "$U"
chk 'stats' 'ttftMs' "$U"
chk 'model' 'reasoningEffort' "$U"
python3 - "$U" <<'PY'
import json,sys
u=json.loads(sys.argv[1])
t=u.get('tokens') or {}
cr=float(t.get('cacheRead') or 0); un=float(t.get('uncachedInput') or 0)
den=cr+un
want=None if not den else round(cr/den,3)
got=u.get('cacheHitRate')
print('  命中率校验 cacheRead=%d uncached=%d -> %s (接口 %s)' % (cr,un,want,got))
ok=(want is None and got is None) or (want is not None and abs(float(got)-want)<0.001)
print('  命中率公式', 'OK' if ok else 'MISMATCH')
sys.exit(0 if ok else 1)
PY
chk '命中率公式一致' '^0$' "$?"

echo '== 切权限 read-only'
ORIG=$(python3 -c "import json;print((json.load(open('/tmp/s4.json'))['sessions'] or [{}])[0].get('permission') or '')" 2>/dev/null || true)
ORIG=$(python3 - <<'PY'
import json
d=json.load(open('/tmp/s4.json'))
for s in d['sessions']:
    if s['id']=='session-c19cb164-bc4f-45b7-9862-dc057c0b3019':
        print(s.get('permission') or '')
        break
PY
)
ORIG=${ORIG:-danger-full-access}
chk 'POST read-only ok' '"currentValue": *"read-only"' "$(curl -s "${H[@]}" "${J[@]}" -d '{"preset":"read-only"}' "$B/m/session/$SID/permission")"
ST=$(curl -s "${H[@]}" "$B/m/state")
chk 'state 立刻 read-only' '"permission": *"read-only"' "$ST"
chk 'state label 仅可查看' '仅可查看' "$ST"
echo '== 切回'
BACK=$(curl -s "${H[@]}" "${J[@]}" -d "{\"preset\":\"$ORIG\"}" "$B/m/session/$SID/permission")
chk 'POST 切回原档' "\"currentValue\": *\"$ORIG\"" "$BACK"
chk 'state 立刻恢复' "\"permission\": *\"$ORIG\"" "$(curl -s "${H[@]}" "$B/m/state")"

echo '== 错误路径'
code=$(curl -s -o /tmp/e1.json -w '%{http_code}' "${H[@]}" "${J[@]}" -d '{"preset":"read-only"}' "$B/m/session/$NONLIVE/permission")
chk '非 live 会话 400' '^400$' "$code"
chk '非 live 会话 code' 'bad-request' "$(cat /tmp/e1.json)"
code=$(curl -s -o /tmp/e2.json -w '%{http_code}' "${H[@]}" "${J[@]}" -d '{"preset":"nope"}' "$B/m/session/$SID/permission")
chk '未知 preset 400' '^400$' "$code"
code=$(curl -s -o /tmp/e3.json -w '%{http_code}' "${H[@]}" "${J[@]}" -d '{}' "$B/m/session/$SID/permission")
chk '缺 preset 400' '^400$' "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "${H[@]}" "$B/m/session/session-nope/usage")
chk '未知会话 usage 404' '^404$' "$code"

echo '== capabilities'
C=$(curl -s "${H[@]}" "$B/m/capabilities")
chk 'capabilities.permissions' '"permissions"' "$C"
chk 'capabilities.usage' '"usage"' "$C"
echo '  capabilities='$C
echo; echo "PASS=$pass FAIL=$fail"; [ $fail -eq 0 ] || exit 1
