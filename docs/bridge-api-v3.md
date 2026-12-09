# Bridge v3 API 增补（在 v1/v2 之上，旧接口全部保留）

`bridge/server.mjs` 3.0.0。所有 `/m/*` 都需要 `X-Auth: <token>`（或 `?t=<token>`）。
`T` 见 `bridge/config.json` 的 `token`。

## 1. /m/state 瘦身 + 增量

- 默认 **slim**：单条 ≤1.1KB（实测 avg 817B / max 1062B，60 个会话总体积 49KB）。
- `slim=0` → 与 v2 完全一致的全量字段（`slim=0` 实测 172KB）。
- `since=<上次的 serverTime>` → 增量：`{serverTime, full:false, changed:[…], removed:[…]}`，无变化时只有 56 字节。

```bash
T=$(python3 -c "import json;print(json.load(open('bridge/config.json'))['token'])")
B=http://127.0.0.1:18765

# 首屏（slim 默认，200 条）
curl -s -H "X-Auth: $T" $B/m/state
# 老 UI / 需要全量字段
curl -s -H "X-Auth: $T" "$B/m/state?slim=0"
# 增量：先记下 serverTime，再轮询
ST=$(curl -s -H "X-Auth: $T" $B/m/state | python3 -c 'import json,sys;print(json.load(sys.stdin)["serverTime"])')
curl -s -H "X-Auth: $T" "$B/m/state?since=$ST"
```

slim 单条字段：
```json
{ "id", "parentId", "title", "cwd", "running", "blank", "updatedAt",
  "lastAssistantTime", "lastUserText"(≤120 字), "lastAssistantText"(≤240 字),
  "turnFinishedAt", "lastTurnReason",
  "needsInput": ["approval"|"question"|"other"],  "needsInputBool": bool,
  "queueLen", "tokens": 123456, "deliverableCount", "pin", "hidden", "model",
  "childrenCount", "archived" }
```
注意：`tokens` 在 slim 里是**总数**（数字），`slim=0` 里仍是 `{input,output,total}`。
`needsInput` 在 slim 里是**数组**（空数组=不需要处理），兼容字段 `needsInputBool`。

## 2. 分页 / 增量消息 / 准实时流

```bash
SID=session-xxxx
# 最新一页
curl -s -H "X-Auth: $T" "$B/m/session/$SID?limit=40"
# 更早一页（beforeSeq 用上一页返回的 oldestSeq 或 oldest-1）
curl -s -H "X-Auth: $T" "$B/m/session/$SID?limit=40&beforeSeq=120"
# 只取新消息（用于 800ms 轮询）
curl -s -H "X-Auth: $T" "$B/m/session/$SID/since?afterSeq=166"
# SSE：有变化才推 tick 帧
curl -N -H "X-Auth: $T" "$B/m/stream/$SID?t=$T"
```

`/m/session/<id>` 新增 `cursor` / `lastSeq` / `oldestSeq`；`/since` 返回 `{messages, running, cursor, lastSeq, pending, needsInput, queueLen, hasMore}`。
`/m/stream/<id>` 事件：`event: tick`，`data: {running,cursor,lastSeq,pending:[…],queueLen,needsInputBool}`（800ms 一跳，仅变化时推，20s 心跳注释行）。

## 3. 搜索 / 置顶 / 隐藏

```bash
curl -s -H "X-Auth: $T" --get --data-urlencode 'q=手机' $B/m/search
curl -s -X POST -H "X-Auth: $T" -H 'content-type: application/json' -d '{"on":true}' "$B/m/session/$SID/pin"
curl -s -X POST -H "X-Auth: $T" -H 'content-type: application/json' -d '{"on":true}' "$B/m/session/$SID/hide"
curl -s -H "X-Auth: $T" $B/m/hidden    # 隐藏的会话（可恢复）
```

`/m/search` 返回 `{query, items:[{sessionId,title,snippet,time}], hasMore, fallback, upstreamError}`。
上游 `session/search` 本机部署未启用索引（`session-query index openAt=never`），所以 `fallback:true` 走本地标题/预览过滤。
`pin`/`hide` 落 `bridge/.state.json` 的 `ui` 段（`version:3`），重启保留；隐藏的会话不进 `/m/state`（含 `slim=0`）也不进 `/m/events`，增量里以 `removed` 出现。

## 4. 应用内升级

```bash
curl -s -H "X-Auth: $T" $B/m/version
curl -s -H "X-Auth: $T" -H 'Range: bytes=0-1023' "$B/m/apk?t=$T" -o part.bin
```

`/m/version` 从 `out/*.apk` 取 versionCode 最大的一个（`aapt2 dump badging` → `.badging.txt` → `android/.../AndroidManifest.xml` 三级解析）：
`{available, versionName, versionCode, size, sha256, builtAt, apkPath:"/m/apk", file, versionFrom}`；解析不出返回 `available:false`。
`/m/apk?t=` 直接回二进制（`Content-Disposition: attachment; filename=dsh-mobile-<ver>.apk`，支持 Range/206，HEAD 可用）。

## 5. 新建会话 + meta

```bash
curl -s -X POST -H "X-Auth: $T" -H 'content-type: application/json' \
  -d '{"text":"","cwd":"","preset":"standard","provider":"openclaw","model":"cn:deepseek-v4.1-flash","reasoningEffort":"high"}' $B/m/new
curl -s -H "X-Auth: $T" $B/m/meta   # 多了 lastCwd / presets / capabilities
```
`/m/new` 建完若带 provider+model 会顺手 `session/selectModel`（失败只回 `modelError`，不影响建会话），成功后 bridge config 记 `lastCwd`。
`/m/meta`：`{defaultCwd, lastCwd, recentCwds, presets:[{id,name,isDefault}], capabilities, …}`（presets 来自 `agentPresets/list`）。

## 6. 交互：提问 / 审批（mux）

```bash
curl -s -H "X-Auth: $T" $B/m/interactions
curl -s -X POST -H "X-Auth: $T" -H 'content-type: application/json' \
  -d '{"optionId":"<options[i].id>"}' "$B/m/interactions/<id>/answer"
curl -s -H "X-Auth: $T" $B/m/capabilities
```

`/m/interactions` → `{items:[{id, sessionId, kind:'question'|'approval', title, detail, options:[{id,label,kind}], callId, questionId, answerable, channel}], capabilities, mux}`。
回答接口只用两个字段：`optionId`（取 `options[i].id`）+ 可选 `text`（自定义回答）。
多题一次问时，逐题回答：未答完返回 202 `{pending:true, waitingFor:[…]}`，答完最后一题返回 200。

实现：`/api/remote.mux` WebSocket（手搓 WS 帧，Cookie 复用）+ `POST /api/$events/result` 回流。
问卷结果值 = `AskUserQuestionAnswer`（`{answers:[{id,selected,custom}]}`）；审批结果值 = `ApprovalOutcome`（`allowed-once`/`rejected`）。
**只有手机端最近 45 秒内调用过 `/m/*` 时才认领瀑布**，否则 `next()` 交给桌面 UI/宿主兜底，未答的瀑布 180 秒 TTL 后同样 `next()`，避免把别人的会话卡住。
`/m/capabilities`：`{approvals, questions, interactions, stream, search, update, slim, incremental, pagination, pin, hide, bridge}`。