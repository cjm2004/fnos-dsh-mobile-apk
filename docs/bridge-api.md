# DSH 手机端 Bridge API v1

`bridge/server.mjs` 把本机 DSH Web（`127.0.0.1:13080`，Typert RPC + Cookie 鉴权）包装成手机端可直接用的 REST/SSE 接口。
零第三方依赖，只需 Node 18+（本机用 Node 24）。APK 侧的字段需求见文末「APK 侧字段说明」。

## 1. 部署与运行

| 项目 | 值 |
|---|---|
| 监听 | `0.0.0.0:18765`（`config.json` 的 `port`；18080/18081 已被 fnOS 占用） |
| 局域网 | `http://192.168.2.240:18765`（Tailscale: `http://100.99.92.48:18765`） |
| 目录 | `/vol1/@appshare/Harness/dshapk/bridge` |
| 日志 | `bridge/bridge.log` |
| 运行时文件 | `.bridge.pid`、`.dsh-cookie.json`（上游 Cookie 缓存）、`.state.json`（turnFinishedAt 等持久化） |
| 静态 UI | `android/app/src/main/assets/www` 挂在 `/` 与 `/app/*`（无需鉴权） |

```bash
cd /vol1/@appshare/Harness/dshapk/bridge
./start.sh        # nohup 后台启动 + 自动重启循环 + 写 .bridge.pid
./stop.sh         # 停止（含清理残留子进程）
./status.sh       # 进程/端口/token/健康检查/最近日志
./install-autostart.sh   # 尝试 crontab @reboot，失败打印手动方案
tail -f bridge.log
```

### config.json
```json
{
  "port": 18765,
  "host": "0.0.0.0",
  "token": "<32 位 hex，首次启动自动生成>",
  "dshUrl": "http://127.0.0.1:13080",
  "launchTokenLog": "/vol1/@appdata/Harness/harness.log",
  "defaultCwd": "/vol1/@appshare/Harness/dshapk",
  "pollSeconds": 5,
  "clientTimeZone": "Asia/Shanghai"
}
```
`token` 是**移动端**访问令牌，与 DSH 启动令牌无关；首次启动若为空会自动生成并写回文件。

## 2. 鉴权与 CORS

- 除 `GET /m/health` 外，所有 `/m/*` 都要令牌：请求头 `X-Auth: <token>`，或查询参数 `?t=<token>`（SSE 必须用 `?t=`，因为 EventSource 不能带头）。也接受 `Authorization: Bearer <token>`。
- 比较用 `crypto.timingSafeEqual`（常数时间）；长度不同直接失败。
- 每个响应（含错误）都带 `Access-Control-Allow-Origin: *`、允许 `X-Auth, Content-Type, Authorization, Accept`、`OPTIONS` 预检返回 204 —— WebView 的 `file://` 源（Origin: null）可直接 fetch。
- 错误统一 `{"error":"...","code":"..."}` + 非 2xx。

```bash
TOKEN=$(node -p "require('/vol1/@appshare/Harness/dshapk/bridge/config.json').token")
```

## 3. 接口

### GET /m/health （无需鉴权）
```bash
curl -s http://127.0.0.1:18765/m/health
```
```json
{"ok":true,"bridge":"1.0.0","dsh":true,"serverTime":1796402354814,"uptimeSec":32,"lastPollAt":1796402536294,"lastPollError":null}
```
`dsh` = 最近一次上游 RPC 是否成功；`lastPollError` 给排错用。

### GET /m/state?limit=80
列表页 + 通知轮询共用。按 `updatedAt` 倒序，`limit` 1~200。
```bash
curl -s -H "X-Auth: $TOKEN" 'http://127.0.0.1:18765/m/state?limit=20'
```
```json
{"serverTime":1796402541000,"sessions":[{
  "id":"session-c96cd88c-b564-42de-86f9-a89f91c3f39d",
  "title":"APK 测试",
  "cwd":"/vol1/@appshare/Harness/dshapk",
  "running":false,
  "blank":false,
  "updatedAt":1796402538644,
  "lastUserText":"只回复：pong",
  "lastAssistantText":"ping 收到。\n\npong",
  "lastAssistantTime":1796402540864,
  "turnFinishedAt":1796402540865,
  "lastTurnReason":"completed",
  "needsInput":false,
  "queueLen":0,
  "parentSessionId":null,
  "archived":false,
  "tokens":{"input":10745,"output":8,"total":10753}
}]}
```

### GET /m/session/&lt;id&gt;?limit=40
最近 N 条消息（上游取最近 40 条消息后按 `seq` 正序返回）。
```bash
curl -s -H "X-Auth: $TOKEN" 'http://127.0.0.1:18765/m/session/session-c96cd88c-b564-42de-86f9-a89f91c3f39d?limit=20'
```
```json
{"session":{ ...同 /m/state 的会话对象... },
 "messages":[
  {"id":"5d74e8cb-...","role":"user","text":"只回复：pong","time":1796402538644,"seq":8,"source":"user"},
  {"id":"fedff437-...","role":"assistant","text":"ping 收到。\n\npong","time":1796402540864,"seq":17}],
 "hasMore":false}
```

### POST /m/session/&lt;id&gt;/prompt
body `{"text":"...","mode":"queue"}`，`mode` 可选 `queue`（默认，排队）或 `steer`。
```bash
curl -s -X POST -H "X-Auth: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"只回复：pong"}' \
  http://127.0.0.1:18765/m/session/<id>/prompt
```
`{"ok":true,"sessionId":"..."}`

### POST /m/session/&lt;id&gt;/cancel → `{"ok":true}`
### POST /m/session/&lt;id&gt;/rename  body `{"title":"APK 测试"}` → `{"ok":true,"sessionId":...,"title":"APK 测试"}`
### POST /m/new
body `{"text":"可选首条消息","cwd":"可选","preset":"可选"}`（`cwd` 缺省用 `config.defaultCwd`，`preset` 映射上游 `agentPreset`）
```bash
curl -s -X POST -H "X-Auth: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"cwd":"/vol1/@appshare/Harness/dshapk","text":"只回复：pong"}' http://127.0.0.1:18765/m/new
```
`{"ok":true,"sessionId":"session-...","agentPreset":"standard","cwd":"..."}`

### GET /m/meta
```json
{"defaultCwd":"/vol1/@appshare/Harness/dshapk","recentCwds":["/vol1/@appshare/Harness/dshapk","/vol1/@appshare/Harness/123webdav"],"bridgeVersion":"1.0.0","uptimeSec":38,"pollSeconds":5}
```

### GET /m/events?t=&lt;token&gt; （SSE）
```bash
curl -N "http://127.0.0.1:18765/m/events?t=$TOKEN"
```
```
retry: 3000

event: state
data: {"serverTime":1796402560786,"sessions":[ ...同 /m/state.sessions... ]}

: ping 1796402580786
```
连上先推一帧完整快照，之后内容变化就推（内部 2s 比对一次），每 20s 一发 `: ping` 心跳。

### 静态 UI（可选通道）
`GET /`、`GET /app/*` 直接返回 `android/app/src/main/assets/www` 里的文件（正确 MIME、无需鉴权、API 仍需鉴权）。
所以 APK 装不上时，手机浏览器打开 `http://192.168.2.240:18765/` 也是同一套界面。

## 4. 上游实现要点（排错时看这里）

1. **启动令牌**：每次需要时从 `harness.log` 尾部 512KB 抓最后一个 `?token=XXXX`，所以 DSH 重启后令牌变化能自愈。
2. **Cookie**：`GET /connect?token=...&interactions=answer` → 302 + `Set-Cookie: dsh-auth-<authority>=...`（30 天，HttpOnly）。**不跟随 302**。Cookie 缓存在 `.dsh-cookie.json`；令牌变了或上游回 401/403 就重新换取（并发请求只换一次）。
3. **RPC**：`POST http://127.0.0.1:13080/api/<method>`，body `{"type":"client-request","rpcId":"b-1","method":"session/list","payload":{"args":{...}}}`，响应 `result.ok/value`。
4. **参数名（实测）**：`session/list` `{"_request":{}}`；`session/state` `{"request":{"sessionId"}}`；`session/events` `{"request":{"address":{"kind":"session","sessionId"},"maxMessages":40}}`（子代理会话必须是 `{"kind":"subagent","parentSessionId","childSessionId","mode"}`，否则报 `subagent Sessions require their durable parent address`）；`session/prompt` `{"request":{"requestId","sessionId","mode","content":[{"type":"text","text"}],"clientTimeZone"}}`；`session/create` `{"request":{"cwd","agentPreset?"}}`；`session/cancel` `{"request":{"sessionId"}}`；`session/rename` `{"request":{"sessionId","title"}}`。
5. **标题**：`session/list` 的 `items[].projections.values.title`（可能是 `null`）。回退顺序：projection 标题 → 首条真实用户消息（截 40 字）→ `cwd` 目录名 → `会话 <id前12位>`；`blank` 会话直接叫「空白会话」。
6. **正文**：`assistant/message` 取 `data.message.content[]` 里 `type==='text'` 的项（`reasoning`/`tool-call` 忽略）；`user/message` 取 `data.content[]` 的 text 项。过滤两类噪音：`data.source.kind ∈ {time-context, tool-jobs, slash-command-output}`，以及正文以 `<system-reminder>` 开头的系统注入。
7. **完成信号**：`turn/end` 的 `data.reason.kind`（`completed` / 取消 / 失败）。`turnFinishedAt` = `turn/end.time`（持久化到 `.state.json`）；若只观测到 `running` true→false 且没有新的 `turn/end`，则用当时时间兜底。`lastTurnReason` 即该 kind。
8. **needsInput**：`session/state.pendingInput` 非空 → true（只在会话 `running` 时查询，避免唤醒冷会话）；另外 `projections.values.userQuestions.active` 非空也算。
9. **轮询**：每 `pollSeconds` 拉一次 `session/list`，仅对「`updatedAt` 变了 / `running` 变了 / 从没拉过详情」的会话拉 `session/events`（并发 6）；其余走缓存。冷启动首轮会慢（会话多时约 1 分钟），之后 `.state.json` 里带 `detailUpdatedAt` 可直接复用。
10. **不碰的东西**：本服务只读上游、只写自己的 `bridge/` 目录；不重启 DSH、不改 `~/.dsh`、不删除任何会话。

## 5. APK 侧字段说明

| 字段 | 用途 |
|---|---|
| `id` | 会话主键，拼 `/m/session/<id>/...`；通知 Intent extra 也用它 |
| `title` | 列表标题/通知标题（已做回退，永不为空） |
| `cwd` | 会话工作目录，新建会话时作为默认值 |
| `running` | true→false 边沿 = 一轮结束 → 发通知（正文用 `lastAssistantText`）；**不要**用 `!active` 判断 |
| `blank` | 空白会话（没说过话），列表可置灰或隐藏 |
| `updatedAt` | 会话活动时间，用于列表排序/相对时间 |
| `lastUserText` | 列表第二行预览（用户侧） |
| `lastAssistantText` | 列表预览 + 通知正文（建议截 120 字） |
| `lastAssistantTime` | 变大 = 有新回复，可作为通知去重条件 |
| `turnFinishedAt` | 最近一次「running true→false」的时间，用于通知去重（同一次结束只通知一次）；`null` = 没检测到 |
| `lastTurnReason` | `completed` / `cancelled` / `failed` / `null`；决定通知文案（失败/取消可静默） |
| `needsInput` | false→true 发「等待你的输入」高优先级通知 |
| `queueLen` | 排队中的消息条数（可为 0） |
| `parentSessionId` | 非空表示这是子代理会话（建议列表折叠） |
| `archived` | 上游列表里已消失但 Bridge 还留着的会话，可隐藏 |
| `tokens` | `{input,output,total}` 会话累计用量，可显示在详情页；`null` 表示未知 |
| `messages[].role` | `user` / `assistant`（当前只出这两类） |
| `messages[].text` | 已提取的纯文本，可直接渲染（可保留换行） |
| `messages[].seq` | 会话内单调递增序号，用于增量/去重 |
| `hasMore` | 还有更早的消息（暂不支持翻页，可只提示） |

通知轮询推荐逻辑（每 `pollSeconds` 拉 `/m/state`）：
1. 对每个会话记录上次的 `running`；`running: true→false` 且 `lastTurnReason==='completed'` 且 `turnFinishedAt` 与上次通知不同 → 发通知（标题 `title`，正文 `lastAssistantText` 截 120 字，Intent extra `sessionId=id`）。
2. `needsInput` false→true → 高优先级通知「等待你的输入」。
3. 通知栏直接回复：POST `/m/session/<id>/prompt`，成功后发「已发送」通知。

## 6. 快速自检

```bash
T=$(node -p "require('/vol1/@appshare/Harness/dshapk/bridge/config.json').token")
curl -s http://127.0.0.1:18765/m/health
curl -s -H "X-Auth: $T" "http://127.0.0.1:18765/m/state?limit=5" | head -c 300
curl -s -H "X-Auth: $T" "http://127.0.0.1:18765/m/meta"
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18765/m/state    # 401 = 鉴权生效

---

# 附：Bridge v2.0.0 增补接口（v1 全部保留）

v2 把手机端补齐到接近网页端：思考过程 / 工具步骤、模型与强度切换、附件（图片+文件）、成果文件、blob 直读。
所有接口鉴权、CORS、错误格式与 v1 相同；新增响应头 `Access-Control-Expose-Headers: Content-Length, Content-Range, Content-Disposition, Accept-Ranges, Retry-After`，允许 `Range` 请求头。

## 1. GET /m/state（字段扩充）

在原字段之外，每条会话多出：

| 字段 | 说明 |
|---|---|
| `parentId` | 与旧 `parentSessionId` 同义（v2 名字），非空即子代理会话 |
| `model` | `{provider, model, reasoningEffort, label}`；来源 `session/list` 的 `projections.values.modelSelection.next`（缺失退 `lastUsed`）；`label` 用 `session/modelCatalog` 的模型名拼 ` · 强度`，如 `DeepSeek-V4.1-Flash · high` |
| `childrenCount` | 直接子会话数（子会话本身也在 `sessions` 里） |
| `deliverableCount` | 该会话记录到的成果文件数 |

排序仍为 `updatedAt` 倒序；父子分组由前端按 `parentId` 自己做。

## 2. GET /m/session/&lt;id&gt;?limit=80

```json
{"session":{ …同 /m/state 单条… },
 "messages":[{"id":"6e8f…","seq":96,"role":"user","time":1796405…,
   "text":"附件回执测试：只回复『收到回执文件』",
   "reasoning":null,
   "parts":[{"type":"text","text":"…"},{"type":"file","kind":"file","attachmentId":"sha256:c5a1…","name":"v2-attach.txt","bytes":47,"mediaType":null,"width":null,"height":null}],
   "attachments":[{"kind":"file","attachmentId":"sha256:c5a1…","name":"v2-attach.txt","bytes":47,"mediaType":null,"width":null,"height":null}]},
  {"id":"8f1…","seq":98,"role":"assistant",
   "text":"收到回执文件","reasoning":"…思考正文…",
   "parts":[{"type":"reasoning","text":"…"},
            {"type":"tool","name":"bash","args":"{\"command\":\"…\"}","result":"…","isError":false,"callId":"call_…"}],
   "attachments":[]}],
 "deliverables":[{"path":"/abs","name":"报表.xlsx","size":12345,"description":"…","exists":true}],
 "hasMore":false}
```

要点：
- `parts` 按上游原始顺序：`text` / `reasoning` / `tool` / `image` / `file`（后两者带 `attachmentId/name/bytes/mediaType/width/height`，图片缩略图走 `GET /m/blob`）。
- `tool` part 已把同一 turn 的 `tool/call` 与 `tool/result` 按 `callId` 合并；`args`、`result` 各截断 800 字，没有结果时 `result:null`，失败时 `isError:true`。
- 只有思考/工具、没有正文的 assistant 消息：`text` 会填一句占位摘要（如 `💭 思考过程（81 字）\n🔧 bash`）并带 `"syntheticText":true`，避免 v1 老 UI 出现空气泡；v2 UI 请直接渲染 `parts`。
- `attachments` 是扁平的附件数组（等价于 `parts` 里的 image/file 项），独立字段方便老代码直接用。
- 仍过滤 `<system-reminder>` 注入与 `source.kind ∈ {time-context, tool-jobs, slash-command-output, runtime-context, skill-catalog}`。
- `hasMore` 与 v1 语义一致（还有更早消息）。

## 3. GET /m/models（上游 session/modelCatalog，60 秒缓存，失败不缓存）

```bash
curl -s -H "X-Auth: $TOKEN" 'http://127.0.0.1:18765/m/models'            # 命中缓存
curl -s -H "X-Auth: $TOKEN" 'http://127.0.0.1:18765/m/models?refresh=1'  # 强制刷新
```
```json
{"default":{"provider":"openclaw","model":"cn:deepseek-v4.1-flash","reasoningEffort":"high"},
 "routableProviders":["deepseek-account","openclaw","shangtang"],
 "groups":[{"id":"openclaw","name":"workbuddy","models":[{"id":"cn:deepseek-v4.1-flash","name":"DeepSeek-V4.1-Flash",
   "reasoning":{"efforts":[{"id":"off","name":"Off"},{"id":"low","name":"Low"},{"id":"medium","name":"Medium"},{"id":"high","name":"High"}],"defaultEffort":"high"}}]}],
 "failures":[], "cachedAt":1796406030030}
```

## 4. POST /m/session/&lt;id&gt;/model

```bash
curl -s -X POST -H "X-Auth: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"provider":"deepseek-account","model":"deepseek-flash","reasoningEffort":"high"}' \
  http://127.0.0.1:18765/m/session/<id>/model
# → {"ok":true,"selected":{"provider":"deepseek-account","model":"deepseek-flash","reasoningEffort":"high"}}
```
`reasoningEffort` 可省略（按模型 `reasoning.defaultEffort` 补）；缺 `provider`/`model` 返回 400；上游拒绝（模型不可用）返回非 2xx + `code`。

## 5. POST /m/session/&lt;id&gt;/attach（base64 → 原始字节 → 上游 uploadFileBinary）

```bash
B64=$(base64 -w0 ./dot.png)
curl -s -X POST -H "X-Auth: $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"dot.png\",\"mediaType\":\"image/png\",\"kind\":\"image\",\"dataBase64\":\"$B64\"}" \
  http://127.0.0.1:18765/m/session/<id>/attach
# → {"ok":true,"receiptId":"2e17…","attachmentId":"sha256:b1ff…","name":"dot.png","bytes":69,
#    "kind":"image","mediaType":"image/png","width":1,"height":1,"url":"/m/blob?sid=…&id=sha256%3Ab1ff…"}
```
- `dataBase64` 解码后 ≤ 16MB，超出 413（`attachment/too-large`）。
- 只有 `mediaType` 是 `image/*` 才透传给上游（上游一旦看到 mediaType 就走图片校验，`text/plain` 会被拒）。
- 上传的原始字节会在内存里按 `receiptId` 缓存（最多 24MB，LRU），用于下面图片的自动翻译。

## 6. POST /m/session/&lt;id&gt;/prompt（兼容旧纯文本 body）

```bash
curl -s -X POST -H "X-Auth: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"text":"看下这个文件","mode":"queue","attachments":[{"kind":"file","receiptId":"6e8f…"}]}' \
  http://127.0.0.1:18765/m/session/<id>/prompt
# → {"ok":true,"sessionId":"…","accepted":true}
```
- `text` 可为空，但 `text` 与 `attachments` 不能同时为空（否则 400）。
- 上游 content 顺序：文本在前，附件在后。
- **重要**：上游 `session/prompt` 只接受文字 / **内联 base64 图片** / **文件 receiptId**；`{"type":"image","receiptId":…}` 会 boundary 校验失败。
  所以本桥对图片做了翻译：`{"kind":"image","receiptId":"…"}` → 用 staged 缓存还原成 `{"type":"image","mediaType":…,"data":"<base64>","name":…}`；
  也可以直接传 `{"kind":"image","dataBase64":"…","mediaType":"image/png","name":"…"}` 免上传。
  文件：`{"kind":"file","receiptId":"…"}`，或 `{"kind":"file","dataBase64":"…","name":"…"}`（桥自己先上传再引用）。

## 7. GET /m/file?sid=&lt;id&gt;&path=&lt;urlencode 绝对路径&gt;[&download=1][&t=token]

- 白名单：路径必须是该会话 `cwd` 的子路径（解析符号链接后比较），或出现在该会话 `deliverables`（`deliverables/presented` 事件）里；否则 403。相对路径 400，不存在 404。
- `download=1` → `Content-Disposition: attachment`；否则文本/图片/其它一律 `inline`（`Content-Type` 按扩展名猜）。
- 支持 `Range`（206 + `Content-Range`），越界 416，单文件上限 200MB（413）。
- 鉴权同全局：`X-Auth` 头或 `?t=`。

```bash
curl -s -H "X-Auth: $TOKEN" -H 'Range: bytes=0-99' \
  "http://127.0.0.1:18765/m/file?sid=<id>&path=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1]))' /abs/path)"
curl -s -o /dev/null -w '%{http_code}\n' -H "X-Auth: $TOKEN" \
  "http://127.0.0.1:18765/m/file?sid=<id>&path=%2Fetc%2Fpasswd"   # 403
```

## 8. GET /m/blob?sid=&lt;id&gt;&id=&lt;attachmentId&gt;[&name=&mt=&download=1][&t=token]

直接读上游附件对象盘的字节（不用再走 RPC）：
`<attachmentsDir>/objects/<hex前2位>/<hex>`（图片）、`<attachmentsDir>/file-objects/<hex前2位>/<hex>`（文件），
`attachmentsDir` 默认 `/vol1/@appshare/Harness/.dsh/attachments/v1`（`config.json` 可覆盖）。

- `id` 必须是 `sha256:<64 hex>`，否则 400；文件不存在 404。
- `Content-Type`：`mt` 参数 → 该 attachmentId 已见过的 `mediaType` → 扩展名 → 文件头嗅探（PNG/JPEG/GIF/WebP/PDF/ZIP/纯文本）。
- 支持 `Range` 与 `download=1`，其余同 `/m/file`。

```bash
curl -s -H "X-Auth: $TOKEN" -o dot.png \
  "http://127.0.0.1:18765/m/blob?sid=<id>&id=sha256:b1ff9c8e…"
# 图片可直接给 <img src> 用 ?t= 鉴权：
# <img src="/m/blob?sid=<id>&id=sha256:…&t=$TOKEN">
```

## 9. GET /m/session/&lt;id&gt;/deliverables

```json
{"ok":true,"sessionId":"…","items":[{"path":"/abs","name":"报表.xlsx","size":12345,"description":"…","exists":true}]}
```
`exists`/`size` 是响应时实时 `stat` 的结果（文件被删则 `exists:false, size:0`）。
来源是 `session/events` 的 `deliverables/presented` 事件（`data.files[]`）；`workspace/changes` 事件目前只带 `{turn}`，没有文件列表。

## 10. 实现注意（排错用）

1. `/m/models`、`session/selectModel`、`/m/session/<id>/model` 用到的上游参数：`session/modelCatalog`（`{}` 空对象）、`session/selectModel`（`{request:{sessionId,provider,model,reasoningEffort}}`）。
2. 上传是普通 REST（不是 RPC）：`POST /api/session/uploadFileBinary?sessionId=&name=[&mediaType=]`，body 原始字节，返回顶层 `{ok,value:{receiptId, file|image}}`。
3. `.state.json` 升到 `version: 2`，新增持久化 `modelSelection` 与 `deliverables`（重启后 `deliverableCount` 仍然在）。
4. assistant 正文、思考、工具都来自 `assistant/message` 的 `data.message.content[]`（`text` / `reasoning` / `tool-call`）；工具结果来自 `tool/result` 的 `data.message.content[].text` + `data.message.isError`；`tool/call` 事件的 `callId` 与 message 里的 `tool-call.id` 一一对应。
5. user 消息正文在 `data.content[]`（附件是 `{type:'file'|'image',attachment:{attachmentId,name,bytes,mediaType?,width?,height?}}`）。

```
+
---

# 附：Bridge v4.0.0 增补接口（v1–v3 全部保留）

`bridge/server.mjs` 4.0.0：会话**访问权限**可读可切 + **用量/缓存**可视化。
所有 `/m/*` 仍需 `X-Auth: <token>`（或 `?t=<token>`）。

```bash
T=$(python3 -c "import json;print(json.load(open('bridge/config.json'))['token'])")
B=http://127.0.0.1:18765
```

## 1. GET /m/permissions

上游 `permissionPresets/catalog`（args `{}`，bridge 缓存 60 秒，`?refresh=1` 强制刷新）。
`label` 由 bridge 映射成中文；`name` 保留上游原值。

```bash
curl -s -H "X-Auth: $T" $B/m/permissions
```

```json
{
  "options": [
    { "value": "read-only",        "name": "read-only",        "label": "仅可查看" },
    { "value": "workspace-write",  "name": "workspace-write",  "label": "文件夹内修改" },
    { "value": "danger-full-access","name": "danger-full-access","label": "全部权限" }
  ],
  "defaultPreset": "workspace-write",
  "current": { "session-c19cb164-…": "danger-full-access", "…": "workspace-write" }
}
```

- `options[]` 额外可能带 `desc` / `description`（上游配置了说明时才有）。
- `defaultPreset` 为上游默认档位（本机实测 `workspace-write`）。
- `current` 是**所有 live 会话**的当前档位（来自 `session/list` / `session/projections` 的 `permissions.currentValue`），bridge 重启后会随第一轮轮询补齐。
- 上游不可达 → 502 `{"error":…,"code":"upstream/permission-catalog"}`；老 bridge 无此路由 → 404（UI 据此隐藏权限胶囊）。

## 2. POST /m/session/&lt;id&gt;/permission   body `{"preset":"read-only"}`

```bash
curl -s -H "X-Auth: $T" -H 'content-type: application/json' \
  -d '{"preset":"read-only"}' $B/m/session/session-c19cb164-bc4f-45b7-9862-dc057c0b3019/permission
# → {"ok":true,"sessionId":"session-c19cb164-…","currentValue":"read-only"}
```

成功后会**立刻**把新档位写进本地会话缓存并触发 `/m/state` 增量（不用等 5 秒轮询）：

```bash
curl -s -H "X-Auth: $T" $B/m/session/session-c19cb164-…/permission \
  -H 'content-type: application/json' -d '{"preset":"read-only"}' >/dev/null
curl -s -H "X-Auth: $T" $B/m/state | python3 -c 'import json,sys
d=json.load(sys.stdin)
s=[x for x in d["sessions"] if x["id"].startswith("session-c19cb164")][0]
print(s["permission"], s["permissionLabel"])'   # → read-only 仅可查看
```

失败一律 400 + `{"error":"<上游原文>","code":"gateway/bad-request"}`：

| 场景 | 上游行为 | 实测响应 |
|---|---|---|
| 持久化但非 live 的会话 | `gateway/bad-request`: `permission: no live session "…"` | 400 |
| 未知 preset | `gateway/bad-request`: `permission: unknown preset "nope" (known: read-only, workspace-write, danger-full-access)` | 400 |
| body 缺 `preset` | bridge 自己拦 | 400 `invalid-preset` |
| 会话不存在（本机缓存没有） | bridge 自己拦 | 404 `session/not-found` |

其它上游故障（不可达、401 换 cookie 失败等）仍是 502，不会伪装成 400。

## 3. GET /m/session/&lt;id&gt;/usage

上游 `session/projections` `{request:{sessionId}}` 的 `values.tokenUsage` / `contextPressure` / `sessionStats` / `modelSelection`。

```bash
curl -s -H "X-Auth: $T" $B/m/session/session-c19cb164-bc4f-45b7-9862-dc057c0b3019/usage
```

实测响应（测试会话 20 轮 / 26 步）：

```json
{
  "tokens": { "uncachedInput": 39915, "output": 1671, "cacheRead": 283520,
              "cacheWrite": 0, "reasoning": 0, "total": 325106 },
  "cacheHitRate": 0.877,
  "context": { "usedTokens": 14601, "limitTokens": 1000000, "ratio": 0.015 },
  "stats": { "turns": 20, "steps": 26, "llmMs": 54750, "toolMs": 161121,
             "ttftMs": 43586, "decodeTokens": 1671 },
  "model": { "provider": "openclaw", "model": "cn:deepseek-v4.1-flash", "reasoningEffort": "high" }
}
```

字段口径：

- `tokens.uncachedInput` ← `tokenUsage.uncachedInputTokens`；`output` ← `outputTokens`；`cacheRead` ← `cacheReadTokens`；`cacheWrite` ← `cacheWriteTokens`。
- `tokens.reasoning`：上游 `tokenUsage` 投影不单列 reasoning token，固定 0（不伪造数据）。
- `tokens.total` = 四项之和（含 reasoning）。
- `cacheHitRate` = `cacheRead / (cacheRead + uncachedInput)`，四舍五入 3 位小数；分母 0 → `null`（新会话实测 `null`）。
- `context.usedTokens` = `contextPressure.projectedTokens`（缺失时退 `pressureTokens`，与 DSH 前端一致）；`limitTokens` = `contextPressure.contextWindow`；`ratio` = used/limit（3 位小数）。整段缺失 → `context: null`。
- `stats` 由 `sessionStats` 六项直译；缺失字段 → `null`；整段缺失 → `stats: null`。
- `model` 取 `modelSelection.lastUsed`（缺失取 `next`）；无 → `null`。
- 会话不在 bridge 缓存 → 404；上游报错 → 502 `upstream/projections-failed`。
- 本接口会顺手用 `values.permissions.currentValue` 刷新本地权限档位，`/m/state` 与它保持一致。

## 4. /m/state 变化（slim 与全量都有）

每条会话新增：

- `permission`：`read-only` / `workspace-write` / `danger-full-access` / `auto` / `custom` / `null`（还没轮询到）。
- `permissionLabel`：中文档位（见下表），未知值回退原值，`null` 表示无。
- `tokens` **由数字扩成对象**（旧 `input`/`output`/`total` 保留）：

```json
{ "input": 323435, "output": 1671, "total": 325106,
  "cacheRead": 283520, "cacheWrite": 0, "cacheHitRate": 0.877 }
```

`input` = 未缓存输入 + 缓存读 + 缓存写（与 v1–v3 口径一致）；无用量时 `tokens: null`（老字段行为不变）。

体积（实测 65 个会话，2026-12-07）：整体 63736 B，**单条均值 979 B / 最大 1200 B**（预算 SLIM_MAX_BYTES=1200，≤1.2KB/条）。
`slim=0` 全量同样带 `permission` / `permissionLabel` / 六字段 `tokens`。

### 档位中文映射

| value | label |
|---|---|
| `read-only` | 仅可查看 |
| `workspace-write` | 文件夹内修改 |
| `danger-full-access` | 全部权限 |
| `auto` | 自动 |
| `custom` | 自定义 |
| 其它未知值 | 原值 |

## 5. GET /m/capabilities（新增两项）

```json
{"approvals":true,"questions":true,"interactions":true,"stream":true,"search":true,
 "update":true,"slim":true,"incremental":true,"pagination":true,"pin":true,"hide":true,
 "permissions":true,"usage":true,"bridge":"4.0.0"}
```

## 6. 上游实现要点（排错用）

1. `permissionPresets/catalog` args 必须是 `{}`（空对象），返回 `{options:[{value,name,description?}],defaultOptions,defaultPreset}`。
2. `permissionPresets/set` args `{request:{sessionId,preset}}`，返回 `{currentValue}`；**只对 live 会话有效**，持久化会话报 `gateway/bad-request`。切换会写 `permission/preset` + `sandbox/mode` + `approval/policy` 三条事件，所以切完再读投影就能看到新值。
3. 会话当前档位：`session/list` 与 `session/projections` 的 `values.permissions.currentValue`；`session/state` **不带**这个字段。
4. `session/projections` 返回值形如 `{kind:"sequenced",asOfSeq,values:{…}}`；values 里的键实测有 `permissions, tokenUsage, contextPressure, contextBreakdown, sessionStats, modelSelection, turnOutline, title, todos, plan, goal, inbox, userQuestions, subagent, agentTeam, workingDirectory, actionCards, conversationContinuation, imageLimits, sessionListMetadata, subagentCatalog, subagentTiming, agentPreset`。
5. `tokenUsage` 字段名是 `uncachedInputTokens / outputTokens / cacheReadTokens / cacheWriteTokens`（没有 reasoning）。
6. `contextPressure` 字段名是 `pressureTokens / projectedTokens / contextWindow`；契约里的 `usedTokens/limitTokens` 由 bridge 映射，别直接透传。

## 7. 自检

```bash
bash tools/smoke-v4.sh 18765        # 26 项：权限目录/切换/错误路径/usage/命中率公式/slim 体积
bash tools/smoke.sh 18765          # 7  项（v1）
bash tools/smoke-v2.sh 18765       # 20 项（v2）
bash tools/smoke-v3.sh 18765       # 14 项（v3）
```
