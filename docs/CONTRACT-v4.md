# CONTRACT v4（在 v1–v3 之上增补，旧接口全部保留）

目标：① 会话访问权限（仅可查看 / 文件夹内修改 / 全部权限）可读可切；② 缓存与用量可视化（命中率、上下文占用、耗时）。

## 一、权限（上游已实测）

- 上游 `POST /api/permissionPresets/catalog` args `{}` → `{options:[{value,name}], defaultOptions, defaultPreset}`；实测三档：`read-only` / `workspace-write` / `danger-full-access`，defaultPreset = workspace-write。
- 上游 `POST /api/permissionPresets/set` args `{request:{sessionId,preset}}` → `{currentValue}`；对持久化（非 live）会话会报 `gateway/bad-request`。
- 会话当前值来自 `session/projections` 的 `values.permissions.currentValue`（`session/list` 的 projections 里也有）。

### 新接口
`GET /m/permissions` →
`{ "options":[{"value":"read-only","name":"read-only","label":"仅可查看"}, …], "defaultPreset":"workspace-write", "current":{"<sessionId>":"danger-full-access", …} }`
（label 由 bridge 映射成中文；未知值回退原值）

`POST /m/session/<id>/permission  {"preset":"read-only"}` → `{"ok":true,"sessionId":"…","currentValue":"read-only"}`；
失败（非 live 会话/未知 preset）→ 400 + `{"error":"…","code":"…"}`。

`/m/state` 每条会话增加 `permission`（字符串或 null）与 `permissionLabel`（中文）。

## 二、用量与缓存（上游已实测）

`GET /m/session/<id>/usage` →
```json
{
  "tokens": { "uncachedInput": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0, "total": 0 },
  "cacheHitRate": 0.82,          // cacheRead / (cacheRead + uncachedInput)，无输入时为 null
  "context": { "usedTokens": 0, "limitTokens": 0, "ratio": 0.42 },   // 来自 contextPressure 投影，缺字段就 null
  "stats": { "turns": 20, "steps": 26, "llmMs": 54750, "toolMs": 161121, "ttftMs": 43586, "decodeTokens": 1671 },
  "model": { "provider":"…", "model":"…", "reasoningEffort":"…" }
}
```
上游取数：`session/projections` args `{request:{sessionId}}` 的 `values.tokenUsage` / `values.contextPressure` / `values.sessionStats` / `values.modelSelection`（字段名以实测为准，缺什么就返回 null，不要报错）。

`/m/state` 的 `tokens` 对象扩展为 `{input, output, total, cacheRead, cacheWrite, cacheHitRate}`（旧字段 input/output/total 保留）。

缓存命中率计算：`cacheRead / (cacheRead + uncachedInput)`，四舍五入到 3 位小数；分母 0 → null。

## 三、UI 需求

1. **会话页顶部加权限胶囊**：显示当前档位中文（仅可查看 / 文件夹内修改 / 全部权限），点击弹层三选一 + 一句说明（危险档位标红）；选中即 `POST /m/session/<id>/permission`，成功后胶囊与列表同步刷新，失败弹错误。`danger-full-access` 需要二次确认。
2. **用量抽屉**：点顶部 token 数字打开，显示：
   - 缓存命中率大数字（如 `82%`）+ 一行说明（`缓存读 8.2M / 未缓存 1.8M`）
   - 输入 / 输出 / 缓存读 / 缓存写 四项
   - 上下文占用条（有 context 时）：`42% · 128k / 300k`
   - 轮次 / 步骤 / 平均首字延迟 / 工具耗时（有 stats 时）
3. **列表卡片**：`running` 或最近会话卡片底部显示小徽标 `缓存 82%`（有 cacheHitRate 时；无则不显示）。
4. 全部降级安全：老 bridge 无 /m/permissions → 不显示权限胶囊；无 usage → 用量抽屉显示「该 bridge 不支持」。