# CONTRACT v2 增补（在 v1 基础上，v1 全部保留不变）

目标：把手机端补齐到「接近网页端」——思考过程、切换模型/强度、附件（图片+文件）、成果文件、会话分组排序。

## 一、移动 API 新增/变更

### GET /m/state?limit=200（字段扩充）
```json
{ "serverTime": 1, "sessions": [{
  "id": "session-x", "parentId": null, "title": "…", "cwd": "…",
  "running": false, "blank": false, "updatedAt": 1,
  "lastUserText": "…", "lastAssistantText": "…", "lastAssistantTime": 1,
  "turnFinishedAt": 1, "lastTurnReason": "completed",
  "needsInput": false, "queueLen": 0, "archived": false,
  "tokens": {"input":0,"output":0,"total":0},
  "model": {"provider":"openclaw","model":"cn:deepseek-v4.1-flash","reasoningEffort":"high","label":"DeepSeek-V4.1-Flash · high"},
  "childrenCount": 2,          // 直接子会话数量（子会话本身也在 sessions 里，parentId 指向父）
  "deliverableCount": 3
}]}
```
排序约定：后端按 `updatedAt` 倒序返回；父子关系靠 `parentId`，前端自己分组。

### GET /m/session/<id>?limit=80
```json
{
 "session": { …同 /m/state 单条… },
 "messages": [{
   "id": "seq-15", "seq": 15, "role": "user|assistant|tool|system", "time": 1,
   "text": "纯文本正文（搜索/通知用，可含 markdown）",
   "reasoning": "思考正文或 null",
   "parts": [
     {"type":"text","text":"…"},
     {"type":"reasoning","text":"…"},
     {"type":"tool","name":"run_code","args":"JSON 字符串(截断 800 字)","result":"结果文本(截断 800 字)|null","isError":false}
   ],
   "attachments": [{"kind":"image|file","name":"dot.png"}]
 }],
 "deliverables": [{"path":"/abs/path","name":"报表.xlsx","size":12345,"description":"…","exists":true}],
 "hasMore": false
}
```
说明：
- 一条 assistant 消息的 `parts` 按原始顺序；`reasoning` 段单独成 part，前端折叠显示「思考过程 N 字」。
- `tool` part：把同一 turn 里 `tool/call` 与对应 `tool/result` 合并；没有结果的给 `result: null`。
- 继续过滤 `<system-reminder>` 注入，以及 `source.kind ∈ {time-context, tool-jobs}`。

### GET /m/models
```json
{ "default": {"provider":"openclaw","model":"cn:deepseek-v4.1-flash","reasoningEffort":"high"},
  "groups": [{ "id":"openclaw", "name":"workbuddy", "models": [
      { "id":"cn:deepseek-v4.1-flash", "name":"DeepSeek-V4.1-Flash", "description":"…",
        "reasoning": { "efforts":[{"id":"off","name":"off"},{"id":"low","name":"low"},{"id":"medium","name":"medium"},{"id":"high","name":"high"}], "defaultEffort":"high" } }]}],
  "failures": [] }
```
上游：`session/modelCatalog`（args 为空对象）。缓存 60 秒，失败不缓存。

### POST /m/session/<id>/model  body: `{"provider":"…","model":"…","reasoningEffort":"high"}`
→ `{"ok":true,"selected":{...}}`；上游 `session/selectModel`（args: request{sessionId,provider,model,reasoningEffort}）。

### POST /m/session/<id>/attach  body: `{"name":"a.png","mediaType":"image/png","kind":"image|file","dataBase64":"…"}`
→ `{"ok":true,"receiptId":"…","attachmentId":"sha256:…","name":"…","bytes":123}`
上游：`POST /api/session/uploadFileBinary?sessionId=<id>&name=<name>[&mediaType=<mt>]`，body 为原始字节，`Content-Type: application/octet-stream`；返回 `{ok:true,value:{receiptId, file|image}}`。
限制：`dataBase64` 解码后 ≤ 16MB，超出返回 413。

### POST /m/session/<id>/prompt（兼容旧字段）
body: `{"text":"…","mode":"queue|steer","attachments":[{"kind":"file","receiptId":"…"}|{"kind":"image","receiptId":"…"}]}`
规则：`text` 可为空，但 `text` 与 `attachments` 不能同时为空。上游 content 数组顺序：文本在前、附件在后。

### GET /m/file?sid=<sessionId>&path=<urlencode 绝对路径>&download=1[&t=<token>]
- 鉴权：`X-Auth` 头或 `?t=`（图片 `<img src>` 用后者）。
- 白名单：路径必须是该会话 cwd 的子路径，或出现在该会话 deliverables/workspace-changes 记录里；否则 403。
- `download=1` → `Content-Disposition: attachment`；否则文本(text/*, json) inline，图片 inline，其他 `application/octet-stream` inline。
- 支持 `Range` 头（大文件分段），单文件上限 200MB。

### GET /m/session/<id>/deliverables（单独取，可选）
`{"items":[{path,name,size,description,exists}]}`

## 二、APK Java 侧新增接口（window.DshHost）
```js
// 文件选择：走 WebView 的 <input type=file>（WebChromeClient.onShowFileChooser 必须实现）
//   <input type="file" accept="image/*" capture?>  —— 图片
//   <input type="file" multiple>                     —— 任意文件
window.DshHost.download(url, fileName, requestId)   // DownloadManager 下载（自动带 X-Auth），完成回调 window.onHostDownload(requestId, ok, text)
window.DshHost.copy(text)                           // 复制到剪贴板
window.DshHost.pickFile(accept, multiple, requestId) // 可选：原生选择器，回调 window.onHostFilePick(requestId, [{name,mime,base64}])
window.DshHost.getAppInfo()                          // 增加 screenWidth/screenHeight/darkMode
```
要求：
- `onShowFileChooser` 支持多选、任意 MIME；结果通过 `onActivityResult` 回填 WebView。
- `download()` 用系统 DownloadManager，加 `X-Auth` 请求头；失败要回调。
- `httpRequest` 的 body 可能达到 ~16MB（base64 附件），实现要能处理（不要用 8KB buffer 拼接截断）。

## 三、UI 需求（按优先级）
1. **列表分组**：父会话卡片 + 其子会话（`parentId`）折叠在卡片下方，缩进样式；子会话数量角标；开关沿用设置里的「显示子代理会话」。排序：`updatedAt` 倒序（最新最前）。
2. **模型/强度切换**：会话页顶部显示当前 `model.label`，点开底部弹层：provider → model → reasoningEffort 三级选择，选中即 `POST /m/session/<id>/model`。
3. **思考过程**：assistant 气泡内 `reasoning` part 折叠成「💭 思考过程（N 字）」，默认收起，可展开；工具调用折叠成「🔧 run_code 等 N 步」，展开看 args/result 摘要。
4. **附件**：输入框左侧 📎（文件）/ 🖼（图片）；图片先 canvas 压到长边 1600px、JPEG 0.85 再上传；上传中显示缩略图 + 进度/转圈；发送时带 `attachments`。
5. **成果文件**：会话页显示「成果文件 N」，点开列表（名称/大小），点条目 → 文本/图片内联预览弹层，其他类型走 `DshHost.download`。
6. **会话页顶部**：标题、状态、token 用量、排队数、模型；操作：停止/重命名/刷新。
7. 消息长按 → 复制。