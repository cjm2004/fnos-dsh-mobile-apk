# DSH 手机端（APK）构建契约 v1

目标：安卓 APK（Android 17 可安装）→ 通过 NAS 上的 Bridge 服务 → 控制本机 DSH（127.0.0.1:13080）的会话：
列出会话、看回复、继续回复、新建会话、系统通知。

## 组件

```
[ Android APK ]  --HTTP/JSON + SSE-->  [ dsh-bridge (Node, 0.0.0.0:18765) ]  --HTTP+cookie-->  [ DSH web (127.0.0.1:13080) ]
  WebView UI (assets/www)               纯 node:http，零依赖                      /api/session/*  Typert RPC
  Java: 通知服务 + JS Bridge
```

## 1. Bridge 对外移动 API（APK 只用这些）

Base: `http://<NAS_IP>:18765`。所有 `/m/*` 都要鉴权：请求头 `X-Auth: <token>`；SSE 可用 `?t=<token>`。
Header `Content-Type: application/json`。所有响应 JSON；错误用 `{"error":"..."}` + 非 2xx。

### GET /m/health  (无需鉴权)
`{ "ok": true, "bridge": "1.0.0", "dsh": true, "serverTime": 1730000000000 }`

### GET /m/state?limit=80
供列表页与通知轮询（同一份数据）。
```json
{
  "serverTime": 1730000000000,
  "sessions": [
    {
      "id": "session-abc",
      "title": "修复登录接口",
      "cwd": "/vol1/@appshare/Harness/dshapk",
      "running": false,
      "blank": false,
      "updatedAt": 1730000000123,
      "lastUserText": "帮我看看这个报错",
      "lastAssistantText": "已经修好了，原因是……",
      "lastAssistantTime": 1730000000000,
      "turnFinishedAt": 1730000000000,   // 最近一次 running true->false 的时间，null 表示没检测到
      "needsInput": false,              // 会话在等你输入/审批
      "parentSessionId": null,
      "archived": false
    }
  ]
}
```

### GET /m/session/<id>?limit=40   (聊天记录，倒序取最近 N 条后按时间正序返回)
```json
{ "session": { ...同 /m/state 里的对象... },
  "messages": [ { "id": "seq-12", "role": "user"|"assistant"|"tool"|"system",
                   "text": "...", "time": 1730000000000, "seq": 12 } ],
  "hasMore": true }
```

### POST /m/session/<id>/prompt   body: `{ "text": "...", "mode": "queue" }`
`{ "ok": true, "sessionId": "..." }`  — 会话空闲时直接开聊，正在跑时排队。

### POST /m/session/<id>/cancel → `{ "ok": true }`
### POST /m/session/<id>/rename  body `{ "title": "..." }` → `{ "ok": true }`
### POST /m/new  body `{ "text": "可选首条消息", "cwd": "可选工作目录", "preset": "可选" }`
`{ "ok": true, "sessionId": "..." }`

### GET /m/meta
`{ "defaultCwd": "/vol1/...", "recentCwds": ["..."], "bridgeVersion": "1.0.0", "uptimeSec": 12 }`

### GET /m/events  (SSE, `?t=<token>`，用于前台实时刷新)
事件行示例：
```
event: state
data: {"sessions":[ ...同 /m/state.sessions... ]}
```
每 3~5 秒推送一次（内容有变化时），并每 20 秒发 `: ping` 心跳。

## 2. DSH 上游（Bridge 内部，已实测可用）

- 启动令牌：`/vol1/@appdata/Harness/harness.log` 中最后一个 `http://127.0.0.1:13080/?token=XXXX`；
  `GET /connect?token=XXXX&interactions=answer` → 302 + `Set-Cookie`（API Peer，30 天）。
  之后所有调用带上该 Cookie。401 时重新换取。
- 调用格式：`POST http://127.0.0.1:13080/api/<ns>/<method>`
```json
{ "type":"client-request", "rpcId":"r1", "method":"session/list", "payload": { "args": { "_request": {} } } }
```
- 响应：`{"type":"server-response","rpcId":"r1","result":{"ok":true,"value":...}}`
- 已知命名空间 `session`，参数名严格匹配（错误信息会告诉你缺哪个）：
  | 方法 | args | 说明 |
  |---|---|---|
  | `session/list` | `{"_request":{}}` | `{items:[SessionSummary]}`，含 `sessionId,title,updatedAt,running,blank,cwd,parentSessionId` |
  | `session/state` | `{"request":{"sessionId":"..."}}` | `{cursor,active,running,queue,pendingInput}` |
  | `session/wait` | `{"request":{"sessionId","timeoutMs","afterSeq","maxMessages"}}` | `{reason:'idle'|'input-required'|'timeout',state,output}` |
  | `session/prompt` | `{"request":{"requestId","sessionId","mode":"queue","content":[{"type":"text","text":"..."}],"clientTimeZone":"Asia/Shanghai"}}` | `{accepted:true}` |
  | `session/create` | `{"request":{"cwd":"..."}}` | `{sessionId,agentPreset?}` |
  | `session/events` | `{"request":{"address":{"kind":"session","sessionId":"..."},"maxMessages":40}}` | `{records:[{type:'event',event:{type:'user/message'|'assistant/message'|...,seq,time,data}}],hasMore,cursor}` |
  | `session/cancel` | `{"request":{"sessionId":"..."}}` | `{}` |
  | `session/rename` | `{"request":{"sessionId":"...","title":"..."}}` | `{...}` |
  > 具体参数名以实测为准：故意传错会返回 `gateway/arguments-invalid` 并列出 missing/unexpected 字段名。
- 文本位置：`event.data` 里 user/message 与 assistant/message 的正文需要按实际结构提取（用 curl 实测一次真实会话确认）。

## 3. APK 内部约定

包名 `com.dshmobile.app`，应用名 `DSH 手机端`，minSdk 26 / targetSdk 36 / compileSdk 36。

### Java ↔ JS 接口（`window.DshHost`，由 MainActivity.addJavascriptInterface 注入）
```js
window.DshHost.getConfig()            // -> JSON 字符串 {serverUrl, token, notifyEnabled, pollSeconds, theme}
window.DshHost.saveConfig(jsonString) // -> void（SharedPreferences 持久化）
window.DshHost.httpRequest(method, url, bodyStringOrNull, requestId) // -> void，异步，结果回调 window.onHostHttp(requestId, statusCode, bodyText)
window.DshHost.startMonitor()         // 启动前台通知服务
window.DshHost.stopMonitor()
window.DshHost.isMonitorRunning()     // -> 'true'/'false'
window.DshHost.toast(text)
window.DshHost.vibrate()
window.DshHost.openExternal(url)
window.DshHost.getAppInfo()           // -> JSON {versionName, versionCode, sdkInt}
window.DshHost.replyFromNotification(sessionId, text) // 供 UI 测试通知回复通道
```
UI 也可用 WebView 内 fetch 直连 Bridge（需 CORS 允许 `file://` 的 Origin `null`：Bridge 必须回 `Access-Control-Allow-Origin: *` 并允许 `X-Auth` 头 + OPTIONS 预检）。
**两套通道都要能用**：优先 fetch；失败时退回 DshHost.httpRequest。

### 通知行为
- 前台服务每 `pollSeconds`（默认 15s）拉 `/m/state`；
- 某会话 `running` 由 true→false，或 `lastAssistantTime` 变新 → 发通知：标题=会话标题，正文=lastAssistantText（截断 120 字）；
- `needsInput` 由 false→true → 高优先级通知「等待你的输入」；
- 点击通知 → 打开 App 并跳转该会话（Intent extra `sessionId`）；
- 通知带「回复」RemoteInput 动作：直接在通知栏输入 → POST `/m/session/<id>/prompt`，成功后再发一条“已发送”通知；
- 前台服务常驻通知（低优先级、可关闭）；用户在设置里关掉通知即 stopMonitor。

### 文件布局
```
dshapk/
  tools/sdk/                 # 已装好 build-tools 36.0.0 / platforms/android-36 / platform-tools
  bridge/                    # bridge 服务（node，零依赖）+ config.json + start.sh
  android/                   # APK 工程（无 gradle，纯 aapt2+d8+apksigner 脚本）
    build.sh                 # 一键构建+签名 -> out/dsh-mobile-<ver>.apk
    keystore/dshmobile.jks   # 首次生成，密码固定见 build.sh
    app/src/main/AndroidManifest.xml
    app/src/main/java/com/dshmobile/app/*.java
    app/src/main/res/...
    app/src/main/assets/www/{index.html,app.js,style.css,manifest.json}
  out/                       # 交付物
  docs/                      # 文档
```

### 构建环境
```
SDK=/vol1/@appshare/Harness/dshapk/tools/sdk
JAVA: /usr/bin/javac (17)
$SDK/build-tools/36.0.0/{aapt2, d8, apksigner, zipalign}
$SDK/platforms/android-36/android.jar
```

## 4. 验收
- `bash android/build.sh` 产出可安装 APK，`aapt2 dump badging` 正常；
- `curl -H 'X-Auth: <token>' http://127.0.0.1:18765/m/health` 返回 ok；`/m/state` 返回真实会话；
- 端到端：APK 里能列会话→打开→看到消息→回复一句（Bridge 转发到 DSH，真出现回复）→新建会话；
- 通知：把某个会话跑到结束能收到系统通知，通知栏可直接回复。