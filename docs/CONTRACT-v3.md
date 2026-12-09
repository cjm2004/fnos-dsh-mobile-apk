# CONTRACT v3（在 v1/v2 之上增补，旧接口全部保留）

目标：① 首页按状态分区+配色；② 性能（增量/瘦身/分页）；③ 服务端搜索、置顶/隐藏；④ 应用内升级；⑤ 准实时流；⑥（尽力）审批/提问应答。

## 一、/m/state 瘦身 + 增量

`GET /m/state?limit=200&slim=1`（**slim 为默认**，`slim=0` 回 v2 全量）
```json
{ "serverTime": 1, "full": true, "sessions": [{
  "id": "…", "parentId": null, "title": "…", "cwd": "…",
  "running": false, "blank": false, "updatedAt": 1,
  "lastAssistantTime": 1, "lastUserText": "…(≤120)", "lastAssistantText": "…(≤240)",
  "turnFinishedAt": 1, "lastTurnReason": "completed",
  "needsInput": ["approval"|"question"|"other"],   // 数组，空=不需要；取代旧布尔但有 needsInputBool 兼容字段
  "queueLen": 0, "tokens": 123456, "deliverableCount": 0,
  "pin": false, "hidden": false, "model": {…同 v2…}
}]}
```
要求：单条 JSON 压到 ≤1.1KB（现在 2.9KB）。`tokens` 由对象改成总数。

`GET /m/state?since=<上次的 serverTime>` → 增量：
```json
{ "serverTime": 2, "full": false,
  "changed": [ …同上结构的会话对象… ], "removed": ["session-id"] }
```
前端合并规则：按 id 覆盖，removed 里删除；无变化时 `changed` 为空数组（体积应 <1KB）。

## 二、分页与准实时

`GET /m/session/<id>?limit=40&beforeSeq=<seq>` → 更早一页（`hasMore` 表示还有更早）；不带 beforeSeq = 最新一页。
`GET /m/session/<id>/since?afterSeq=<seq>` → `{messages:[…新消息…], running, cursor}`（只增量，用于实时刷新）。
`GET /m/stream/<id>?t=<token>` → SSE，约 800ms 一跳，事件：
```
event: tick
data: {"running":true,"cursor":123,"lastSeq":120,"pending":["approval"],"queueLen":0}
```
仅在有变化时推；前端据此调 `/since` 或 `/m/session`。SSE 断开自动回退轮询。

## 三、搜索 / 置顶 / 隐藏

`GET /m/search?q=<urlencoded>` → 上游 `session/search`：
`{ "items": [{ "sessionId":"…", "title":"…", "snippet":"…", "time": 1 }], "hasMore": false }`
（上游不可用时回退为本地标题/预览过滤，并在响应里标 `fallback:true`）

`POST /m/session/<id>/pin  {"on":true}` → `{"ok":true,"pin":true}`；`POST /m/session/<id>/hide {"on":true}` 同理。
持久化到 bridge/.state.json（v3 段），重启保留。隐藏的会话不进 `/m/state`，但 `GET /m/hidden` 可列出以便恢复。

## 四、应用内升级

`GET /m/version` →
`{ "versionName":"1.4.0", "versionCode":5, "size":96000, "sha256":"…", "builtAt":1, "apkPath":"/m/apk" }`
（从 out/*.apk 里挑 versionCode 最大的；解析不出就返回 available:false）
`GET /m/apk?t=<token>` → 直接返回 APK 字节（`Content-Disposition: attachment; filename=dsh-mobile-<ver>.apk`，支持 Range）。

## 五、新建会话体验

`POST /m/new {"text":"","cwd":"","preset":"","provider":"","model":"","reasoningEffort":""}`
→ 建完若带 provider/model 顺便 `session/selectModel`；成功后在 bridge config 里记 `lastCwd`。
`GET /m/meta` 增加 `lastCwd`、`presets:[{id,name}]`（从 `agentPreset` 注册表拿不到就留空数组）。

## 六、（尽力）审批 / 提问

背景：`session/state.pendingInput` 只给类型（approval/question/other）。要真正应答必须接入 DSH 的交互通道。
已知：`user-questions` 有 `@Remote answer(agent, callId, answer)`（只对 timed ask 有效）；审批只能走 `/api/remote.mux` WebSocket + `interactions=answer`。

接口（能做就做，做不了返回 501 并在 `/m/capabilities` 里标 false）：
`GET /m/interactions` → `{ "items": [{ "id", "sessionId", "kind":"approval|question", "title", "detail", "options":[{id,label,kind:'allow|deny|answer'}] }] }`
`POST /m/interactions/<id>/answer {"optionId":"…","text":""}` → `{"ok":true}`
`GET /m/capabilities` → `{ "approvals":false, "questions":true, "stream":true, "search":true, "update":true }`

## 七、UI 首页重做（重点）

分区（自上而下，空区不显示）：
1. **置顶**（pin=true）：金色左侧竖条 + 📌
2. **需要你处理**（needsInput 非空）：橙红竖条 + 呼吸圆点 + 「审批 / 提问」标签按钮（有 interactions 能力时可点子项）
3. **进行中**（running=true）：蓝色竖条 + 脉冲 + 计时（如 `3m12s`）
4. **有新回复**（lastAssistantTime > 本地 readAt）：青色竖条 + 绿色未读点 + 条数
5. **今天 / 昨天 / 近 7 天 / 更早**：普通卡片，越老越淡（opacity .85/.75/.65）
每个分区标题 sticky、右侧显示数量；分区之间留 14px 空隙。卡片仍保留父子折叠。
配色规范：金 `#ffb648`、橙红 `#ff5f6d`、蓝 `#4f8cff`、青 `#3ddc97`；卡片左侧 3px 竖条 + 状态 chip 同色。
长按卡片：置顶/取消、隐藏、重命名。搜索框：输入 ≥1 字走 `/m/search`（300ms 防抖），结果显示片段并高亮。
设置页新增：隐藏的会话列表（可恢复）、检查更新（显示当前版本/最新版本/下载安装按钮）。

## 八、APK 侧新增

`DshHost.installApk(url, requestId)`：自下载 APK 到 cache + FileProvider 生成 content:// + `ACTION_VIEW`/`ACTION_INSTALL_PACKAGE` 拉起安装器；需要 `REQUEST_INSTALL_PACKAGES` 权限与 `res/xml/file_paths.xml`。
回调 `window.onHostInstall(requestId, ok, text)`；未授予「安装未知应用」时引导到设置页（`Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES`）。
`DshHost.getVersionInfo()` 可选，读自身 versionName/versionCode。