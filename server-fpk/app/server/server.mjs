#!/usr/bin/env node
/* dsh-bridge 4.0.0 — DSH Web (127.0.0.1:13080) 的手机端 REST/SSE 网关。
 * 零第三方依赖，只用 node:http / node:fs / node:crypto / node:path。
 * 上游协议见 docs/CONTRACT.md 第 2 节。
 */
import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const BRIDGE_VERSION = '4.0.0'
const NL = String.fromCharCode(10)
const HERE = path.dirname(fileURLToPath(import.meta.url))
/* FPK 安装形态：数据目录与前端目录可由环境变量接管（cmd/main 里设置 TRIM_PKGVAR） */
const DATA_DIR = process.env.DSH_BRIDGE_DATA ? path.resolve(process.env.DSH_BRIDGE_DATA) : HERE
const CONFIG_PATH = path.join(DATA_DIR, 'config.json')
const COOKIE_PATH = path.join(DATA_DIR, '.dsh-cookie.json')
const STATE_PATH = path.join(DATA_DIR, '.state.json')
const WWW_DIR = process.env.DSH_BRIDGE_WWW
  ? path.resolve(process.env.DSH_BRIDGE_WWW)
  : path.resolve(HERE, '..', 'android', 'app', 'src', 'main', 'assets', 'www')
try { fs.mkdirSync(DATA_DIR, { recursive: true }) } catch {}
const STARTED_AT = Date.now()

const ENV_PORT = Number(process.env.DSH_BRIDGE_PORT || process.env.PORT || 0) || 0
const DEFAULTS = {
  port: ENV_PORT || 18765,
  host: process.env.DSH_BRIDGE_HOST || '0.0.0.0',
  token: '',
  dshUrl: 'http://127.0.0.1:13080',
  launchTokenLog: '/vol1/@appdata/Harness/harness.log',
  defaultCwd: '/vol1/@appshare/Harness/dshapk',
  pollSeconds: 5,
  clientTimeZone: 'Asia/Shanghai',
  attachmentsDir: '/vol1/@appshare/Harness/.dsh/attachments/v1',
  /* 应用更新来源：优先自建更新管理器（多个地址依次尝试），全失败再走 GitHub。
     这些地址只在服务端使用，客户端只会看到 /m/version 与 /m/apk。 */
  updateSources: ['http://nas.cjm666.cc.cd:18080', 'http://nas.192321.xyz:18080'],
  updateAppKey: 'dsh-mobile',
  githubRepo: 'cjm2004/fnos-dsh-mobile-apk',
}

/* ---------- 基础工具 ---------- */
function log(...parts) {
  const line = new Date().toISOString() + ' [bridge] ' + parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
  try { process.stdout.write(line + NL) } catch {}
}

function readJSONOr(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}

function writeJSONAtomic(file, value, mode) {
  const tmp = file + '.tmp-' + process.pid
  try {
    fs.writeFileSync(tmp, JSON.stringify(value))
    if (mode) { try { fs.chmodSync(tmp, mode) } catch {} }
    fs.renameSync(tmp, file)
  } catch (e) {
    log('write failed', file, String(e && e.message || e))
    try { fs.unlinkSync(tmp) } catch {}
  }
}

function clamp(n, lo, hi) { n = Number(n); if (!Number.isFinite(n)) n = lo; return Math.min(hi, Math.max(lo, Math.trunc(n))) }

function trunc(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  if (s.length <= n) return s
  return s.slice(0, n - 1) + '…'
}

function loadConfig() {
  const raw = readJSONOr(CONFIG_PATH, {})
  const cfg = Object.assign({}, DEFAULTS, raw)
  if (!/^[0-9a-f]{32}$/.test(String(cfg.token || '').toLowerCase())) cfg.token = crypto.randomBytes(16).toString('hex')
  // fnOS 通过 TRIM_SERVICE_PORT 指定端口时以它为准
  cfg.port = clamp(ENV_PORT || cfg.port, 1, 65535)
  cfg.pollSeconds = clamp(cfg.pollSeconds, 2, 60)
  if (!cfg.dshUrl) cfg.dshUrl = DEFAULTS.dshUrl
  cfg.dshUrl = String(cfg.dshUrl).replace(/\/+$/, '')
  try {
    const prev = JSON.stringify(raw)
    const next = JSON.stringify(cfg)
    if (prev !== next) fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + NL, { mode: 0o600 })
  } catch (e) { log('config persist failed', String(e && e.message || e)) }
  return cfg
}

const cfg = loadConfig()

/* ---------- 上游 DSH 客户端 ---------- */
class UpstreamError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.code = code || 'internal/upstream-error'
    this.details = details || null
  }
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 8, keepAliveMsecs: 5000 })
let dshHealthy = false
let dshLastOk = 0
let cookieCache = readJSONOr(COOKIE_PATH, null)

function saveCookieCache() { writeJSONAtomic(COOKIE_PATH, cookieCache, 0o600) }

function readTailFile(file, maxBytes) {
  const fd = fs.openSync(file, 'r')
  try {
    const st = fs.fstatSync(fd)
    const start = Math.max(0, st.size - maxBytes)
    const len = st.size - start
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, start)
    return buf.toString('utf8')
  } finally { try { fs.closeSync(fd) } catch {} }
}

function launchToken() {
  let text = ''
  try { text = readTailFile(cfg.launchTokenLog, 512 * 1024) } catch (e) { log('cannot read launch log', String(e && e.message || e)); return null }
  const re = /[?&]token=([A-Za-z0-9_-]{20,})/g
  let m, last = null
  while ((m = re.exec(text)) !== null) last = m[1]
  return last
}

function httpRaw(urlStr, opts) {
  const o = opts || {}
  const u = new URL(urlStr)
  return new Promise((resolve, reject) => {
    const headers = Object.assign({}, o.headers || {})
    const req = http.request({
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method: o.method || 'GET',
      headers,
      agent,
      timeout: o.timeoutMs || 20000,
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (c) => {
        size += c.length
        if (size > 24 * 1024 * 1024) { req.destroy(new Error('upstream response too large')); return }
        chunks.push(c)
      })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error('upstream timeout ' + urlStr)))
    req.on('error', reject)
    if (o.body) req.write(o.body)
    req.end()
  })
}

async function exchangeCookie() {
  const token = launchToken()
  if (!token) throw new UpstreamError('internal/no-launch-token', 'launch token not found in ' + cfg.launchTokenLog)
  const url = cfg.dshUrl + '/connect?token=' + encodeURIComponent(token) + '&interactions=answer'
  const res = await httpRaw(url, { timeoutMs: 15000 })
  const sc = res.headers['set-cookie']
  const list = Array.isArray(sc) ? sc : (sc ? [sc] : [])
  const pairs = list.map((c) => String(c).split(';')[0].trim()).filter(Boolean)
  if (!pairs.length) throw new UpstreamError('internal/no-cookie', '/connect did not set a cookie (status ' + res.status + ')')
  cookieCache = { value: pairs.join('; '), token, savedAt: Date.now(), expiresAt: Date.now() + 30 * 86400 * 1000 }
  saveCookieCache()
  log('upstream cookie refreshed', 'status=' + res.status, 'token=...' + token.slice(-6))
}

let cookiePromise = null

async function ensureCookie(force) {
  if (cookiePromise) { try { await cookiePromise } catch {} }
  const token = launchToken()
  const c = cookieCache
  const valid = c && c.value && (!c.expiresAt || c.expiresAt > Date.now() + 60000)
  const sameToken = valid && (!token || !c.token || c.token === token)
  if (!force && sameToken) return c.value
  if (!force && valid && !token) return c.value
  cookiePromise = exchangeCookie()
  try { await cookiePromise } finally { cookiePromise = null }
  return cookieCache.value
}

let rpcSeq = 0
async function rpc(method, args, opts) {
  const o = opts || {}
  const timeoutMs = o.timeoutMs || 25000
  const maxAttempts = o.retry === false ? 1 : 2
  let lastErr = null
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let cookie
    try { cookie = await ensureCookie(attempt > 0) } catch (e) { throw e instanceof UpstreamError ? e : new UpstreamError('internal/cookie-failed', String(e && e.message || e)) }
    const body = JSON.stringify({ type: 'client-request', rpcId: 'b-' + (++rpcSeq), method, payload: { args } })
    let res
    try {
      res = await httpRaw(cfg.dshUrl + '/api/' + method, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), cookie },
        body,
        timeoutMs,
      })
    } catch (e) {
      throw new UpstreamError('internal/upstream-unreachable', String((e && e.message) || e))
    }
    if (res.status === 401 || res.status === 403) {
      lastErr = new UpstreamError('internal/upstream-' + res.status, 'upstream rejected cookie')
      // 并发的另一个请求可能已经换好了新 cookie，那就直接用，不必重复换
      if (cookieCache && cookieCache.value && cookieCache.value !== cookie) continue
      cookieCache = null
      log('upstream ' + res.status + ', re-exchanging cookie')
      continue
    }
    if (res.status !== 200) {
      throw new UpstreamError('internal/http-' + res.status, 'upstream status ' + res.status + ': ' + trunc(res.body, 200))
    }
    let parsed = null
    try { parsed = JSON.parse(res.body) } catch { throw new UpstreamError('internal/bad-json', 'upstream returned non-JSON') }
    const result = parsed && parsed.result
    if (!result || result.ok !== true) {
      const err = (result && result.error) || {}
      throw new UpstreamError(err.code || 'internal/upstream-error', err.message || 'upstream error', err.details || null)
    }
    dshHealthy = true
    dshLastOk = Date.now()
    return result.value
  }
  throw lastErr || new UpstreamError('internal/auth-failed', 'upstream auth failed')
}

/* ---------- 会话缓存 ---------- */
const sessions = new Map()
let stateDirty = true

function blankSession(id) {
  return {
    id,
    cwd: null,
    blank: false,
    running: false,
    updatedAt: 0,
    parentSessionId: null,
    projTitle: null,
    tokenUsage: null,
    messages: [],
    hasMore: false,
    lastUserText: null,
    lastAssistantText: null,
    lastAssistantTime: null,
    firstUserText: null,
    lastTurnEnd: null,
    turnFinishedAt: null,
    lastTurnReason: null,
    needsInput: false,
    pendingInput: [],
    questionActive: [],
    changeSeq: 0,
    upstreamCursor: 0,
    queueLen: 0,
    userQuestionsActive: 0,
    detailUpdatedAt: 0,
    detailFetchedAt: 0,
    agentAvailable: false,
    archived: false,
    present: false,
    origin: null,
    subagentMode: null,
    subagentLabel: null,
    modelSelection: null,
    permission: null,
    deliverables: {},
  }
}

function loadStateFile() {
  const st = readJSONOr(STATE_PATH, null)
  if (!st || !st.sessions || typeof st.sessions !== 'object') return
  applyUiPrefs(st)
  let n = 0
  for (const id of Object.keys(st.sessions)) {
    const v = st.sessions[id]
    if (!v || typeof v !== 'object') continue
    const s = Object.assign(blankSession(id), v, { present: false, running: false, agentAvailable: false })
    s.deliverables = normalizeDeliverables(v.deliverables)
    if (!s.modelSelection || typeof s.modelSelection !== 'object') s.modelSelection = null
    sessions.set(id, s)
    n++
  }
  log('state restored', 'sessions=' + n, 'pin=' + uiPrefs.pin.size, 'hidden=' + uiPrefs.hidden.size)
}

let saveTimer = null
function scheduleSaveState() {
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
      const out = {
        version: 3,
        savedAt: Date.now(),
        sessions: {},
        ui: { pin: Array.from(uiPrefs.pin), hidden: Array.from(uiPrefs.hidden) },
      }
      for (const [id, s] of sessions) {
        out.sessions[id] = {
        cwd: s.cwd,
        blank: s.blank,
        updatedAt: s.updatedAt,
        parentSessionId: s.parentSessionId,
        projTitle: s.projTitle,
        lastUserText: s.lastUserText ? String(s.lastUserText).slice(0, 300) : null,
        lastAssistantText: s.lastAssistantText ? String(s.lastAssistantText).slice(0, 1500) : null,
        lastAssistantTime: s.lastAssistantTime,
        firstUserText: s.firstUserText,
        turnFinishedAt: s.turnFinishedAt,
        lastTurnReason: s.lastTurnReason,
          lastTurnEnd: s.lastTurnEnd,
          detailUpdatedAt: s.detailUpdatedAt,
          modelSelection: s.modelSelection || null,
          deliverables: Object.values(s.deliverables || {}),
        }
      }
      writeJSONAtomic(STATE_PATH, out)
  }, 6000)
  if (saveTimer.unref) saveTimer.unref()
}

/* ---------- 消息正文提取 ---------- */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const p of content) {
    if (!p || typeof p !== 'object') continue
    if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) parts.push(p.text)
  }
  return parts.join(NL).trim()
}

function capText(s, n) {
  const t = String(s == null ? '' : s)
  if (t.length <= n) return t
  return t.slice(0, n - 1) + '…'
}

// user 消息里要过滤掉的系统注入（时间上下文、技能目录、运行时上下文等）
const NOISE_USER_SOURCES = new Set(['time-context', 'tool-jobs', 'slash-command-output', 'runtime-context', 'skill-catalog'])

// 附件元信息缓存：attachmentId -> {name, mediaType, kind}（供 /m/blob 猜 mime）
const ATTACHMENT_META = new Map()

function attachmentOf(part) {
  const at = part.attachment && typeof part.attachment === 'object' ? part.attachment : part
  const id = typeof at.attachmentId === 'string' ? at.attachmentId : ''
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) return null
  const out = {
    kind: part.type === 'image' ? 'image' : 'file',
    attachmentId: id,
    name: typeof at.name === 'string' && at.name ? at.name : null,
    bytes: Number.isFinite(Number(at.bytes)) ? Number(at.bytes) : null,
    mediaType: typeof at.mediaType === 'string' && at.mediaType ? at.mediaType : null,
    width: Number.isFinite(Number(at.width)) ? Number(at.width) : null,
    height: Number.isFinite(Number(at.height)) ? Number(at.height) : null,
  }
  ATTACHMENT_META.set(id, { name: out.name, mediaType: out.mediaType, kind: out.kind })
  while (ATTACHMENT_META.size > 2000) {
    const first = ATTACHMENT_META.keys().next()
    if (first.done) break
    ATTACHMENT_META.delete(first.value)
  }
  return out
}

// 把上游 content[] 转成 v2 的 parts（text / reasoning / tool / image / file）
function contentParts(content, results) {
  const parts = []
  const attachments = []
  const list = Array.isArray(content) ? content : []
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    if (p.type === 'text') {
      if (typeof p.text === 'string' && p.text.trim()) parts.push({ type: 'text', text: p.text })
    } else if (p.type === 'reasoning') {
      if (typeof p.text === 'string' && p.text.trim()) parts.push({ type: 'reasoning', text: p.text })
    } else if (p.type === 'tool-call') {
      const callId = typeof p.id === 'string' ? p.id : (typeof p.callId === 'string' ? p.callId : null)
      const hit = callId && results ? results.get(callId) : null
      const rawArgs = typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments == null ? {} : p.arguments)
      parts.push({
        type: 'tool',
        name: typeof p.name === 'string' && p.name ? p.name : 'tool',
        args: capText(rawArgs, 800),
        result: hit ? capText(hit.text, 800) : null,
        isError: !!(hit && hit.isError),
        callId: callId,
      })
    } else if (p.type === 'image' || p.type === 'file') {
      const a = attachmentOf(p)
      if (a) { parts.push(Object.assign({ type: p.type }, a)); attachments.push(a) }
    }
  }
  return { parts: parts, attachments: attachments }
}

function textOfParts(parts) {
  return parts.filter((p) => p.type === 'text').map((p) => p.text).join(NL).trim()
}

function reasoningOfParts(parts) {
  const rs = parts.filter((p) => p.type === 'reasoning').map((p) => p.text)
  return rs.length ? rs.join(NL + NL).trim() : null
}

// v1 老 UI 直接用 text 渲染气泡；给「只有思考/工具」的消息一句占位摘要，避免空气泡
function syntheticTextFor(parts) {
  const bits = []
  for (const p of parts) {
    if (p.type === 'reasoning') bits.push('💭 思考过程（' + p.text.length + ' 字）')
    else if (p.type === 'tool') bits.push('🔧 ' + p.name + (p.result ? '' : '（运行中）'))
  }
  return bits.join(NL)
}

// tool/result 事件 → callId 索引（结果文本 + isError）
function toolResultMap(records) {
  const map = new Map()
  for (const rec of records) {
    const ev = rec && rec.event
    if (!ev || ev.type !== 'tool/result') continue
    const d = ev.data || {}
    const msg = d.message || {}
    const callId = d.toolCallId || msg.toolCallId || (msg.source && msg.source.callId) || null
    if (!callId) continue
    map.set(callId, { text: contentText(msg.content), isError: msg.isError === true || d.isError === true })
  }
  return map
}

function userEventMessage(ev) {
  const d = ev.data || {}
  const kind = d.source && d.source.kind
  if (kind && NOISE_USER_SOURCES.has(kind)) return null
  const got = contentParts(d.content, null)
  // 跳过注入到 user 消息里的系统提醒（技能目录、时间上下文等），但保留附件
  const parts = got.parts.filter((p) => !(p.type === 'text' && p.text.trimStart().startsWith('<system-reminder>')))
  if (!parts.length) return null
  const text = textOfParts(parts)
  if (!text && !got.attachments.length) return null
  return {
    id: d.id || 'seq-' + ev.seq,
    role: 'user',
    text: text,
    reasoning: null,
    parts: parts,
    attachments: got.attachments,
    time: ev.time,
    seq: ev.seq,
    source: kind || 'user',
  }
}

function assistantEventMessage(ev, results) {
  const d = ev.data || {}
  const msg = d.message || {}
  const got = contentParts(msg.content, results)
  if (!got.parts.length) return null
  const text = textOfParts(got.parts)
  const out = {
    id: msg.id || 'seq-' + ev.seq,
    role: 'assistant',
    text: text,
    reasoning: reasoningOfParts(got.parts),
    parts: got.parts,
    attachments: got.attachments,
    time: ev.time,
    seq: ev.seq,
  }
  if (!text) {
    const synth = syntheticTextFor(got.parts)
    if (synth) { out.text = synth; out.syntheticText = true }
  }
  return out
}

/* ---------- 成果文件（deliverables） ---------- */
function normalizeDeliverables(raw) {
  const out = {}
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.keys(raw).map((k) => raw[k]) : [])
  for (const d of list) {
    const p = d && typeof d.path === 'string' ? d.path : ''
    if (!p) continue
    out[p] = { path: p, description: typeof d.description === 'string' ? d.description : null, at: Number(d.at) || 0 }
  }
  return out
}

function recordDeliverables(s, ev) {
  const data = ev.data || {}
  const files = Array.isArray(data.files) ? data.files : null
  if (!files || !files.length) return false
  if (!s.deliverables || typeof s.deliverables !== 'object') s.deliverables = {}
  let changed = false
  for (const f of files) {
    if (!f || typeof f.path !== 'string') continue
    const p = f.path
    if (!path.isAbsolute(p)) continue
    const description = typeof f.description === 'string' && f.description ? f.description : null
    const prev = s.deliverables[p]
    if (!prev) {
      s.deliverables[p] = { path: p, description: description, at: Number(ev.time) || Date.now() }
      changed = true
    } else if (description && description !== prev.description) {
      s.deliverables[p] = { path: p, description: description, at: Number(ev.time) || prev.at || 0 }
      changed = true
    }
  }
  if (changed) stateDirty = true
  return changed
}

// 响应时再 stat，文件被删了就 exists=false（大小 0）
function deliverablesFor(s) {
  const out = []
  const map = (s && s.deliverables) || {}
  for (const p of Object.keys(map)) {
    const rec = map[p] || {}
    let size = 0
    let exists = false
    try {
      const st = fs.statSync(p)
      if (st.isFile()) { size = st.size; exists = true }
    } catch {}
    out.push({ path: p, name: path.basename(p), size: size, description: rec.description || null, exists: exists })
  }
  return out
}

/* ---------- 单会话详情刷新 ---------- */
function addressFor(s) {
  if (s.parentSessionId) {
    const mode = (s.subagentMode === 'one-shot' || s.subagentMode === 'continuable') ? s.subagentMode : 'unknown'
    return { kind: 'subagent', parentSessionId: s.parentSessionId, childSessionId: s.id, mode }
  }
  return { kind: 'session', sessionId: s.id }
}

async function refreshDetail(s, maxMessages) {
  const want = clamp(maxMessages || 40, 5, 200)
  const value = await rpc('session/events', {
    request: { address: addressFor(s), maxMessages: want },
  })
  const records = Array.isArray(value && value.records) ? value.records : []
  const results = toolResultMap(records)
  const ordered = records.slice().sort((a, b) => (((a && a.event && a.event.seq) || 0) - ((b && b.event && b.event.seq) || 0)))
  const messages = []
  let lastUserRaw = null
  let lastUserReal = null
  let lastAssistant = null
  let firstUser = null
  let lastTurnEnd = null
  for (const rec of ordered) {
    const ev = rec && rec.event
    if (!ev) continue
    if (ev.type === 'turn/end') { lastTurnEnd = ev; continue }
    if (ev.type === 'deliverables/presented' || ev.type === 'workspace/changes') { recordDeliverables(s, ev); continue }
    if (ev.type === 'assistant/message') {
      const m = assistantEventMessage(ev, results)
      if (!m) continue
      messages.push(m)
      // 通知/列表预览仍然只用真正的文本回复（不含思考与工具）
      const raw = textOfParts(m.parts)
      if (raw) lastAssistant = { text: raw, time: ev.time }
      continue
    }
    if (ev.type === 'user/message') {
      const m = userEventMessage(ev)
      if (!m) continue
      messages.push(m)
      lastUserRaw = { text: m.text, kind: m.source, seq: m.seq, time: m.time }
      if (m.source === 'user' && m.text) lastUserReal = lastUserRaw
    }
  }
  messages.sort((a, b) => a.seq - b.seq)
  if (!s.deliverables || typeof s.deliverables !== 'object') s.deliverables = {}
  if (!firstUser) {
    const fm = messages.find((m) => m.role === 'user' && m.text)
    if (fm) firstUser = fm
  }
  if (!firstUser && s.firstUserText) firstUser = { text: s.firstUserText }
  s.messages = messages
  s.hasMore = !!value.hasMore
  s.detailFetchedAt = Date.now()
  s.detailUpdatedAt = s.updatedAt
  if (firstUser) s.firstUserText = trunc(firstUser.text, 120)
  const lu = lastUserReal || lastUserRaw
  if (lu) s.lastUserText = trunc(lu.text, 500)
  if (lastAssistant) {
    s.lastAssistantText = trunc(lastAssistant.text, 4000)
    s.lastAssistantTime = Number(lastAssistant.time) || null
  }
  if (lastTurnEnd) {
    const seq = Number(lastTurnEnd.seq) || 0
    const prevSeq = (s.lastTurnEnd && Number(s.lastTurnEnd.seq)) || -1
    if (seq > prevSeq) {
      s.lastTurnEnd = { seq, time: Number(lastTurnEnd.time) || null }
      const reason = (lastTurnEnd.data && lastTurnEnd.data.reason) || {}
      s.lastTurnReason = reason.kind || s.lastTurnReason || null
      const t = Number(lastTurnEnd.time)
      if (Number.isFinite(t) && t > 0) s.turnFinishedAt = t
    }
  }
  stateDirty = true
  return s
}

async function refreshSessionState(s) {
  const value = await rpc('session/state', { request: { sessionId: s.id } })
  const pendingList = Array.isArray(value && value.pendingInput) ? value.pendingInput.filter((k) => typeof k === 'string') : []
  const queue = Array.isArray(value && value.queue) ? value.queue.length : 0
  s.pendingInput = pendingList
  s.needsInput = pendingList.length > 0
  s.queueLen = queue
  if (value && Number.isFinite(Number(value.cursor))) s.upstreamCursor = Number(value.cursor)
  if (value && typeof value.running === 'boolean') s.running = value.running
  return value
}

/* ---------- 轮询 ---------- */
let lastPollAt = 0
let lastPollError = null
let polling = false
let wakePoll = null

async function pool(items, size, fn) {
  const arr = items.slice()
  const workers = []
  for (let i = 0; i < Math.min(size, arr.length); i++) {
    workers.push((async () => {
      while (arr.length) {
        const item = arr.shift()
        try { await fn(item) } catch (e) { log('pool task failed', String(e && e.message || e)) }
      }
    })())
  }
  await Promise.all(workers)
}

async function pollOnce() {
  const value = await rpc('session/list', { _request: {} })
  const items = Array.isArray(value && value.items) ? value.items : []
  const seen = new Set()
  const edges = []
  const details = []
  for (const it of items) {
    const id = it.sessionId
    if (!id) continue
    seen.add(id)
    let s = sessions.get(id)
    if (!s) { s = blankSession(id); sessions.set(id, s) }
    const prevRunning = s.running
    const prevUpdated = s.updatedAt
    const prevPresent = s.present
    s.cwd = it.cwd || s.cwd
    s.blank = !!it.blank
    s.parentSessionId = it.parentSessionId || null
    s.agentAvailable = !!it.agentAvailable
    if (it.origin) s.origin = it.origin
    s.present = true
    s.archived = false
    const proj = (it.projections && it.projections.values) || {}
    if (typeof proj.title === 'string') s.projTitle = proj.title
    else if (proj.title === null) s.projTitle = s.projTitle === undefined ? null : s.projTitle
      if (proj.tokenUsage) s.tokenUsage = proj.tokenUsage
      if (proj.modelSelection && typeof proj.modelSelection === 'object') s.modelSelection = proj.modelSelection
      // v4：权限当前档位（read-only / workspace-write / danger-full-access / auto / custom）
      if (proj.permissions && typeof proj.permissions.currentValue === 'string' && proj.permissions.currentValue) {
        if (s.permission !== proj.permissions.currentValue) s.permission = proj.permissions.currentValue
      }
    if (proj.subagent && proj.subagent.mode) s.subagentMode = proj.subagent.mode
    if (proj.subagent && typeof proj.subagent.label === 'string' && proj.subagent.label) s.subagentLabel = proj.subagent.label
    s.userQuestionsActive = proj.userQuestions && Array.isArray(proj.userQuestions.active) ? proj.userQuestions.active.length : 0
    if (proj.userQuestions && Array.isArray(proj.userQuestions.active)) s.questionActive = proj.userQuestions.active
    else s.questionActive = []
    s.updatedAt = Number(it.updatedAt) || s.updatedAt
    s.running = !!it.running
    const changed = !prevPresent || s.updatedAt !== prevUpdated || prevRunning !== s.running
    if (changed || s.detailUpdatedAt === 0) details.push(s)
    if (prevRunning && !s.running) edges.push(s)
  }
  for (const [id, s] of sessions) {
    if (!seen.has(id) && s.present) { s.present = false; s.archived = true; s.running = false }
  }
  await pool(details, 6, async (s) => { await refreshDetail(s, 40) })
  // 正在跑的会话每个 tick 都查一次 state：needsInput(审批/提问) 不一定改 updatedAt
  const live = Array.from(sessions.values()).filter((s) => s.running && s.present)
  await pool(live, 3, async (s) => { await refreshSessionState(s) })
  for (const s of edges) {
    const now = Date.now()
    if (!s.turnFinishedAt || now - s.turnFinishedAt > 180000) {
      s.turnFinishedAt = now
      s.lastTurnReason = s.lastTurnReason || null
    }
  }
  for (const s of details) {
    if (s.userQuestionsActive > 0) s.needsInput = true
    if (!s.running) s.queueLen = 0
  }
  stateDirty = true
  lastPollAt = Date.now()
  lastPollError = null
  scheduleSaveState()
}

async function pollLoop() {
  for (;;) {
    if (!polling) {
      polling = true
      try { await pollOnce() } catch (e) {
        lastPollError = String((e && e.message) || e)
        if (e && e.code === 'internal/upstream-unreachable') dshHealthy = false
        log('poll failed', lastPollError)
      } finally { polling = false }
    }
    await new Promise((resolve) => {
      const t = setTimeout(resolve, cfg.pollSeconds * 1000)
      wakePoll = () => { clearTimeout(t); resolve() }
    })
    wakePoll = null
  }
}

function nudgePoll(delayMs) {
  setTimeout(() => { if (wakePoll) wakePoll() }, delayMs || 250)
}

/* ================= v3：瘦身/增量、置顶隐藏、分页流、搜索、升级、交互 ================= */

// v4：单条预算放宽到 1.2KB（新增 permission/permissionLabel 与扩展 tokens）
const SLIM_MAX_BYTES = 1200
let stateSeq = 1
const lastSigs = new Map()
const removedLog = []
const REMOVED_LOG_MAX = 4000

/* ---- 置顶/隐藏偏好（持久化在 .state.json 的 ui 段） ---- */
const uiPrefs = { pin: new Set(), hidden: new Set() }

function applyUiPrefs(st) {
  uiPrefs.pin.clear()
  uiPrefs.hidden.clear()
  const ui = st && typeof st === 'object' && st.ui && typeof st.ui === 'object' ? st.ui : null
  if (!ui) return
  for (const id of (Array.isArray(ui.pin) ? ui.pin : [])) if (typeof id === 'string' && id) uiPrefs.pin.add(id)
  for (const id of (Array.isArray(ui.hidden) ? ui.hidden : [])) if (typeof id === 'string' && id) uiPrefs.hidden.add(id)
}

function isPinned(id) { return uiPrefs.pin.has(id) }
function isHidden(id) { return uiPrefs.hidden.has(id) }

function setPin(id, on) {
  if (on) uiPrefs.pin.add(id); else uiPrefs.pin.delete(id)
  stateDirty = true
  scheduleSaveState()
}

function setHidden(id, on) {
  if (on) uiPrefs.hidden.add(id); else uiPrefs.hidden.delete(id)
  stateDirty = true
  scheduleSaveState()
}

/* ---- 变化序列：/m/state?since= 用 ---- */
function noteRemoved(id) {
  removedLog.push({ id: id, seq: ++stateSeq })
  while (removedLog.length > REMOVED_LOG_MAX) removedLog.shift()
}

function needsInputKinds(s) {
  const out = []
  for (const k of (Array.isArray(s.pendingInput) ? s.pendingInput : [])) {
    const kind = k === 'approval' ? 'approval' : (k === 'question' ? 'question' : 'other')
    if (out.indexOf(kind) < 0) out.push(kind)
  }
  if (Array.isArray(s.questionActive) && s.questionActive.length && out.indexOf('question') < 0) out.unshift('question')
  if (!out.length && s.needsInput) out.push('other')
  return out
}

// 单条 ≤1.2KB：先按契约截断（user≤120/assistant≤240 字符），中文 1 字 3 字节，
// 若仍超预算再按字节继续收，保证线上体积可控。
function slimSession(s, counts) {
  const kinds = needsInputKinds(s)
  const o = {
    id: s.id,
    parentId: s.parentSessionId || null,
    title: titleFor(s),
    cwd: s.cwd || null,
    running: !!s.running,
    blank: !!s.blank,
    updatedAt: Number(s.updatedAt) || 0,
    lastAssistantTime: s.lastAssistantTime || null,
    lastUserText: s.lastUserText ? trunc(s.lastUserText, 120) : null,
    lastAssistantText: s.lastAssistantText ? trunc(s.lastAssistantText, 240) : null,
    turnFinishedAt: s.turnFinishedAt || null,
    lastTurnReason: s.lastTurnReason || null,
    needsInput: kinds,
    needsInputBool: kinds.length > 0,
    queueLen: s.queueLen || 0,
    tokens: tokensFor(s),
    permission: s.permission || null,
    permissionLabel: permissionLabelOf(s.permission),
    deliverableCount: deliverableCountFor(s),
    pin: isPinned(s.id),
    hidden: false,
    model: modelFor(s),
    childrenCount: counts ? (counts.get(s.id) || 0) : countChildren(s.id),
    archived: !!s.archived,
  }
  let json = JSON.stringify(o)
  // 阈值必须比下限大 1，否则切到下限后「长度仍 > 阈值」会原地打转，永远轮不到 user/title
  for (let i = 0; i < 10 && Buffer.byteLength(json) > SLIM_MAX_BYTES; i++) {
    if (o.lastAssistantText && o.lastAssistantText.length > 25) {
      o.lastAssistantText = o.lastAssistantText.slice(0, Math.max(24, Math.floor(o.lastAssistantText.length / 2))) + '…'
    } else if (o.lastUserText && o.lastUserText.length > 17) {
      o.lastUserText = o.lastUserText.slice(0, Math.max(16, Math.floor(o.lastUserText.length / 2))) + '…'
    } else if (o.title && o.title.length > 9) {
      o.title = o.title.slice(0, Math.max(8, Math.floor(o.title.length / 2))) + '…'
    } else {
      break
    }
    json = JSON.stringify(o)
  }
  return o
}

function visibleSessions() {
  return sortedSessions().filter((s) => !s.archived && !isHidden(s.id))
}

function computeChangeSets() {
  const counts = childCountMap()
  const list = visibleSessions()
  const objs = new Map()
  const seen = new Set()
  for (const s of list) {
    const o = slimSession(s, counts)
    const sig = JSON.stringify(o)
    objs.set(s.id, o)
    seen.add(s.id)
    if (lastSigs.get(s.id) !== sig) {
      lastSigs.set(s.id, sig)
      s.changeSeq = ++stateSeq
    } else if (!s.changeSeq) {
      s.changeSeq = ++stateSeq
    }
  }
  for (const id of Array.from(lastSigs.keys())) {
    if (seen.has(id)) continue
    lastSigs.delete(id)
    noteRemoved(id)
  }
  return { list: list, objs: objs, serverTime: stateSeq }
}

function stateSlim(limit) {
  const r = computeChangeSets()
  const lim = clamp(limit || 200, 1, 500)
  return { serverTime: r.serverTime, full: true, sessions: r.list.slice(0, lim).map((s) => r.objs.get(s.id)) }
}

function stateSince(since) {
  const r = computeChangeSets()
  const changed = []
  for (const s of r.list) if ((s.changeSeq || 0) > since) changed.push(r.objs.get(s.id))
  const removed = []
  for (const rec of removedLog) if (rec.seq > since) removed.push(rec.id)
  return { serverTime: r.serverTime, full: false, changed: changed, removed: removed }
}

/* ---- agentPreset 注册表（/m/meta.presets） ---- */
let presetsCache = { at: 0, value: null }

async function loadPresets(force) {
  const now = Date.now()
  if (!force && presetsCache.value && now - presetsCache.at < 60000) return presetsCache.value
  const value = await rpc('agentPresets/list', {}, { timeoutMs: 8000, retry: false })
  const raw = Array.isArray(value && value.presets) ? value.presets : []
  const list = raw.map((p) => ({
    id: String(p && p.id || ''),
    name: typeof (p && p.name) === 'string' && p.name ? p.name : String(p && p.id || ''),
    isDefault: !!(p && p.isDefault),
  })).filter((p) => p.id)
  presetsCache = { at: Date.now(), value: list }
  return list
}

function persistConfig() {
  try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + NL, { mode: 0o600 }) } catch (e) { log('config persist failed', String(e && e.message || e)) }
}

/* ---- 搜索（上游 session/search 不可用时回退本地） ---- */
function makeSnippet(text, idx, len) {
  const start = Math.max(0, idx - 30)
  const end = Math.min(text.length, idx + len + 60)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return (start > 0 ? '…' : '') + body + (end < text.length ? '…' : '')
}

function localSearchSessions(q, limit) {
  const needle = String(q).toLowerCase()
  const out = []
  for (const s of sortedSessions()) {
    if (isHidden(s.id)) continue
    const title = titleFor(s)
    const fields = [title, s.lastUserText, s.lastAssistantText, s.firstUserText]
    let snippet = null
    let score = -1
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]
      if (!f) continue
      const idxInField = String(f).toLowerCase().indexOf(needle)
      if (idxInField < 0) continue
      const sc = i === 0 ? 100 : 60 - i
      if (sc > score) { score = sc; snippet = makeSnippet(String(f), idxInField, needle.length) }
    }
    if (score < 0) continue
    out.push({ sessionId: s.id, title: title, snippet: snippet, time: Number(s.lastAssistantTime) || Number(s.updatedAt) || 0 })
    if (out.length >= (limit || 20)) break
  }
  return out
}

async function upstreamSearch(q, limit) {
  const value = await rpc('session/search', { request: { query: q } }, { timeoutMs: 8000, retry: false })
  const raw = Array.isArray(value && value.items) ? value.items : (Array.isArray(value) ? value : [])
  const items = []
  for (const it of raw) {
    if (!it || typeof it !== 'object') continue
    const sid = it.sessionId || it.id || (it.session && it.session.id) || null
    if (!sid) continue
    items.push({
      sessionId: String(sid),
      title: String(it.title || it.name || ''),
      snippet: String(it.snippet || it.text || it.preview || ''),
      time: Number(it.time || it.at || it.updatedAt) || 0,
    })
    if (items.length >= (limit || 20)) break
  }
  return items
}

/* ---- 应用内升级：out/*.apk 里挑 versionCode 最大的 ---- */
const APK_MIME = 'application/vnd.android.package-archive'
const APK_DIRS = [
  path.join(DATA_DIR, 'apk'),
  ...(process.env.DSH_BRIDGE_APK_DIR ? String(process.env.DSH_BRIDGE_APK_DIR).split(':').filter(Boolean).map((d) => path.resolve(d)) : []),
  path.resolve(HERE, '..', 'out'),
  path.resolve(HERE, '..', 'android', 'out'),
  '/vol1/@appshare/Harness/dshapk/out',
  '/vol1/@appshare/Harness/dshapk/android/out',
]
const apkInfoCache = new Map()
let aapt2Path

function findAapt2() {
  if (aapt2Path !== undefined) return aapt2Path
  const cands = []
  if (process.env.DSH_AAPT2) cands.push(process.env.DSH_AAPT2)
  try {
    const bt = path.resolve(HERE, '..', 'tools', 'sdk', 'build-tools')
    const dirs = fs.readdirSync(bt).sort().reverse()
    for (const d of dirs) cands.push(path.join(bt, d, 'aapt2'))
  } catch {}
  cands.push('aapt2')
  for (const c of cands) {
    if (c === 'aapt2') {
      const r = spawnSync('aapt2', ['version'], { encoding: 'utf8', timeout: 5000 })
      if (r && !r.error && r.status === 0) { aapt2Path = 'aapt2'; return aapt2Path }
      continue
    }
    try { if (fs.statSync(c).isFile()) { aapt2Path = c; return c } } catch {}
  }
  aapt2Path = null
  return null
}

function parseBadgingText(text) {
  const t = String(text || '')
  const code = /versionCode='(\d+)'/.exec(t)
  const name = /versionName='([^']*)'/.exec(t)
  if (!code || !name) return null
  return { versionCode: Number(code[1]), versionName: name[1] }
}

function aaptBadging(apkPath) {
  const aapt2 = findAapt2()
  if (!aapt2) return null
  const r = spawnSync(aapt2, ['dump', 'badging', apkPath], { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024 })
  if (!r || r.error || r.status !== 0 || !r.stdout) return null
  const v = parseBadgingText(r.stdout)
  return v ? { versionCode: v.versionCode, versionName: v.versionName, from: 'aapt2' } : null
}

function filenameVersion(name) {
  const m = /-(\d+\.\d+(?:\.\d+)?(?:[-.][0-9A-Za-z]+)?)\.apk$/i.exec(String(name || ''))
  return m ? m[1] : null
}

function sidecarBadging(apkPath, name) {
  const dir = path.dirname(apkPath)
  const wantName = filenameVersion(name)
  const files = [apkPath.replace(/\.apk$/i, '') + '.badging.txt', path.join(dir, 'badging.txt')]
  for (const f of files) {
    let text = ''
    try { text = fs.readFileSync(f, 'utf8') } catch { continue }
    const v = parseBadgingText(text)
    if (!v) continue
    if (wantName && v.versionName && v.versionName !== wantName) continue
    return { versionCode: v.versionCode, versionName: v.versionName, from: 'badging' }
  }
  return null
}

function sourceManifestVersion(name) {
  const file = path.resolve(HERE, '..', 'android', 'app', 'src', 'main', 'AndroidManifest.xml')
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  const code = /android:versionCode="(\d+)"/.exec(text)
  const nm = /android:versionName="([^"]*)"/.exec(text)
  if (!code || !nm) return null
  const wantName = filenameVersion(name)
  if (wantName && nm[1] !== wantName) return null
  return { versionCode: Number(code[1]), versionName: nm[1], from: 'manifest' }
}

function sha256File(file) {
  try { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') } catch { return null }
}

function listApks() {
  const out = []
  for (const dir of APK_DIRS) {
    let names = []
    try { names = fs.readdirSync(dir) } catch { continue }
    for (const n of names) {
      if (!/\.apk$/i.test(n)) continue
      const abs = path.join(dir, n)
      let st
      try { st = fs.statSync(abs) } catch { continue }
      if (!st.isFile()) continue
      out.push({ path: abs, name: n, size: st.size, mtime: Math.floor(st.mtimeMs) })
    }
  }
  return out
}

function apkInfo(force) {
  const apks = listApks()
  if (!apks.length) return null
  let best = null
  for (const apk of apks) {
    const key = apk.path + '|' + apk.size + '|' + apk.mtime
    let info = force ? null : apkInfoCache.get(key)
    if (!info) {
      const parsed = aaptBadging(apk.path) || sidecarBadging(apk.path, apk.name) || sourceManifestVersion(apk.name)
      const fallbackName = filenameVersion(apk.name)
      const ok = parsed && Number.isFinite(parsed.versionCode)
      info = {
        path: apk.path,
        file: apk.name,
        size: apk.size,
        builtAt: apk.mtime,
        available: !!ok,
        versionCode: ok ? parsed.versionCode : null,
        versionName: ok ? (parsed.versionName || fallbackName) : fallbackName,
        versionFrom: ok ? parsed.from : null,
        sha256: ok ? sha256File(apk.path) : null,
      }
      apkInfoCache.set(key, info)
    }
    if (info.available && (!best || info.versionCode > best.versionCode || (info.versionCode === best.versionCode && info.builtAt > best.builtAt))) best = info
  }
  if (!best) {
    const any = apks[0]
    return { path: any.path, file: any.name, size: any.size, builtAt: any.mtime, available: false, versionCode: null, versionName: filenameVersion(any.name), versionFrom: null, sha256: null }
  }
  return best
}

/* ---------- 更新来源：服务端解析（客户端永远只看到 /m/*，看不到具体域名） ---------- */
function verTuple(v) {
  return String(v || '').split(/[^0-9]+/).filter(Boolean).map(function (n) { return Number(n) })
}
function verNewer(a, b) {
  const x = verTuple(a), y = verTuple(b)
  const n = Math.max(x.length, y.length)
  for (let i = 0; i < n; i++) {
    const p = x[i] || 0, q = y[i] || 0
    if (p !== q) return p > q
  }
  return false
}
function httpFetch(target, opts) {
  const o = opts || {}
  return new Promise(function (resolve, reject) {
    let u
    try { u = new URL(target) } catch (e) { return reject(e) }
    const mod = u.protocol === 'https:' ? https : http
    const headers = Object.assign({ 'User-Agent': 'dsh-bridge-update' }, o.headers || {})
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'GET', headers: headers,
    }, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        let next
        try { next = new URL(res.headers.location, u).toString() } catch (e) { return reject(e) }
        return resolve(httpFetch(next, o))
      }
      const chunks = []
      res.on('data', function (d) { chunks.push(d) })
      res.on('end', function () { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }) })
      res.on('error', reject)
    })
    req.setTimeout(Number(o.timeout) || 15000, function () { req.destroy(new Error('timeout')) })
    req.on('error', reject)
    req.end()
  })
}

/* 依次尝试：更新管理器（域名列表）→ GitHub Release */
async function remoteUpdate(localVersion) {
  const sources = Array.isArray(cfg.updateSources) ? cfg.updateSources : []
  const appKey = String(cfg.updateAppKey || 'dsh-mobile')
  const cur = String(localVersion || '0')
  for (const base of sources) {
    try {
      const url = String(base).replace(/\/+$/, '') + '/api/check-update?app_key=' + encodeURIComponent(appKey) + '&current_version=' + encodeURIComponent(cur)
      const r = await httpFetch(url, { timeout: 8000 })
      if (r.status !== 200) continue
      const d = JSON.parse(r.body.toString('utf8'))
      if (d && d.direct_url && d.version) {
        return { versionName: String(d.version), versionCode: Number(d.version_code) || null,
                 size: Number(d.file_size) || 0, sha256: String(d.sha256 || '').toLowerCase(),
                 url: d.direct_url, source: 'manager', notes: String(d.release_notes || '') }
      }
    } catch (e) { log('update source failed', String((e && e.message) || e)) }
  }
  try {
    const repo = String(cfg.githubRepo || 'cjm2004/dsh-mobile')
    const r = await httpFetch('https://api.github.com/repos/' + repo + '/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' }, timeout: 10000 })
    if (r.status === 200) {
      const d = JSON.parse(r.body.toString('utf8'))
      const tag = String(d.tag_name || '').replace(/^v/, '')
      const asset = (d.assets || []).filter(function (a) { return /\.apk$/i.test(a.name || '') })[0]
      if (tag && asset) return { versionName: tag, size: Number(asset.size) || 0, sha256: '',
                                url: asset.browser_download_url, source: 'github', notes: String(d.body || '') }
    }
  } catch (e) { log('github update failed', String((e && e.message) || e)) }
  return null
}

/* 需要时把远端安装包落到本地 apk 目录（校验 sha256） */
async function ensureRemoteApk(remote) {
  const dir = path.join(DATA_DIR, 'apk')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const name = 'dsh-mobile-' + remote.versionName + '.apk'
  const dest = path.join(dir, name)
  if (fs.existsSync(dest)) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex')
    if (!remote.sha256 || h === remote.sha256) return dest
  }
  const r = await httpFetch(remote.url, { timeout: 90000 })
  if (r.status !== 200) throw new Error('download failed ' + r.status)
  if (remote.sha256) {
    const h = crypto.createHash('sha256').update(r.body).digest('hex')
    if (h !== remote.sha256) throw new Error('sha256 mismatch')
  }
  fs.writeFileSync(dest, r.body)
  log('update apk cached', name, r.body.length)
  return dest
}

/* ---- 交互（问卷 / 审批） ---- */
const interactions = {
  // mux 通道拿到的待审批请求：eventId -> {sessionId, toolName, callId, reason, eventId, at}
  approvals: new Map(),
  // mux 通道拿到的待回答问卷：eventId -> {sessionId, callId, questions, answers, timer}
  questions: new Map(),
  mux: { enabled: false, connected: false, lastError: null, clientId: null, openedAt: 0 },
}

// 只有手机端最近确实在用时才认领审批/提问瀑布，否则交给桌面 UI/宿主兜底，避免把别人的会话卡住
let lastMobileAt = 0
const MOBILE_ACTIVE_MS = 45000
function mobileActive() { return Date.now() - lastMobileAt < MOBILE_ACTIVE_MS }

function interactionIdFor(kind, parts) {
  return [kind].concat(parts.map((p) => encodeURIComponent(String(p == null ? '' : p)))).join('~')
}

function questionInteractions(s) {
  const out = []
  for (const qa of (Array.isArray(s.questionActive) ? s.questionActive : [])) {
    const callId = qa && qa.callId ? String(qa.callId) : ''
    const qs = qa && Array.isArray(qa.questions) ? qa.questions : []
    for (const q of qs) {
      const qid = q && q.id ? String(q.id) : 'q'
      const opts = Array.isArray(q && q.options) ? q.options : []
      const base = interactionIdFor('q', [s.id, callId, qid])
      const options = opts.map((o, i) => ({ id: base + '~' + i, label: String((o && o.label) || ''), kind: 'answer' }))
      options.push({ id: base + '~custom', label: '自定义回答', kind: 'answer' })
      out.push({
        id: base,
        sessionId: s.id,
        kind: 'question',
        state: (qa && qa.state) || 'open',
        title: String((q && (q.header || q.question)) || '提问'),
        detail: q && q.detail ? String(q.detail) : (q && q.question ? String(q.question) : null),
        multiSelect: !!(q && q.multiSelect),
        options: options,
        callId: callId,
        questionId: qid,
      })
    }
  }
  return out
}

function approvalInteractions(s) {
  const out = []
  for (const a of Array.from(interactions.approvals.values())) {
    if (a.sessionId !== s.id) continue
    const base = interactionIdFor('a', [s.id, a.eventId || a.callId || ''])
    out.push({
      id: base,
      sessionId: s.id,
      kind: 'approval',
      title: '审批：' + (a.toolName || '工具调用'),
      detail: a.reason || a.displayReason || null,
      callId: a.callId || null,
      answerable: !!interactions.mux.connected,
      options: [
        { id: base + '~allowed-once', label: '允许一次', kind: 'allow' },
        { id: base + '~rejected', label: '拒绝', kind: 'deny' },
      ],
    })
  }
  return out
}

function muxQuestionInteractions(sidFilter) {
  const out = []
  for (const rec of interactions.questions.values()) {
    if (sidFilter && rec.sessionId !== sidFilter) continue
    for (const q of (rec.questions || [])) {
      const qid = String(q && q.id)
      const base = interactionIdFor('q', [rec.sessionId, rec.callId, qid])
      const opts = Array.isArray(q && q.options) ? q.options : []
      const options = opts.map((o, i) => ({ id: base + '~' + i, label: String((o && o.label) || ''), kind: 'answer' }))
      options.push({ id: base + '~custom', label: '自定义回答', kind: 'answer' })
      out.push({
        id: base,
        sessionId: rec.sessionId,
        kind: 'question',
        state: 'open',
        answerable: true,
        channel: 'mux',
        title: String((q && (q.header || q.question)) || '提问'),
        detail: q && q.detail ? String(q.detail) : (q && q.question ? String(q.question) : null),
        multiSelect: !!(q && q.multiSelect),
        options: options,
        callId: rec.callId || null,
        questionId: qid,
        waitingFor: (rec.questions || []).filter((x) => !rec.answers[String(x && x.id)]).map((x) => String(x && x.id)),
      })
    }
  }
  return out
}

function interactionItems(sidFilter) {
  const items = []
  const seen = new Set()
  for (const it of muxQuestionInteractions(sidFilter)) {
    items.push(it)
    seen.add(it.sessionId + '|' + String(it.callId || '') + '|' + it.questionId)
  }
  for (const it of muxApprovalItems(sidFilter)) items.push(it)
  for (const s of sortedSessions()) {
    if (sidFilter && s.id !== sidFilter) continue
    if (!s.present) continue
    for (const it of questionInteractions(s)) {
      if (seen.has(it.sessionId + '|' + String(it.callId || '') + '|' + it.questionId)) continue
      items.push(it)
    }
  }
  return items
}

function muxApprovalItems(sidFilter) {
  const out = []
  for (const s of sortedSessions()) {
    if (sidFilter && s.id !== sidFilter) continue
    for (const it of approvalInteractions(s)) out.push(it)
  }
  return out
}

function capabilities() {
  return {
    approvals: !!interactions.mux.connected,
    questions: true,
    interactions: true,
    stream: true,
    search: true,
    update: true,
    slim: true,
    incremental: true,
    pagination: true,
    pin: true,
    hide: true,
    permissions: true,
    usage: true,
    bridge: BRIDGE_VERSION,
  }
}

function lastSeqOf(s) {
  if (!s || !Array.isArray(s.messages) || !s.messages.length) return 0
  return Number(s.messages[s.messages.length - 1].seq) || 0
}

/* ---- 准实时流 /m/stream/<id> ---- */
const streams = new Map() // sessionId -> { clients: Set, lastKey, lastPollAt }

function streamSnapshot(s) {
  const lastSeq = s.messages.length ? s.messages[s.messages.length - 1].seq : 0
  return {
    running: !!s.running,
    cursor: Number(s.upstreamCursor) || Number(lastSeq) || 0,
    lastSeq: Number(lastSeq) || 0,
    pending: needsInputKinds(s),
    queueLen: s.queueLen || 0,
    needsInputBool: needsInputKinds(s).length > 0,
  }
}

function openStream(req, res, sid) {
  res.writeHead(200, corsHeaders({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Cache-Control': 'no-store',
  }))
  if (res.socket) { try { res.socket.setNoDelay(true); res.socket.setKeepAlive(true) } catch {} }
  res.write('retry: 1000' + NL + NL)
  let entry = streams.get(sid)
  if (!entry) { entry = { clients: new Set(), lastKey: '', lastPollAt: 0 }; streams.set(sid, entry) }
  const client = { res: res, sid: sid }
  entry.clients.add(client)
  const s = sessions.get(sid)
  if (s) {
    const snap = streamSnapshot(s)
    entry.lastKey = JSON.stringify(snap)
    try { res.write(sseFrame('tick', snap)) } catch {}
  }
  const drop = () => {
    const cur = streams.get(sid)
    if (cur) { cur.clients.delete(client); if (!cur.clients.size) streams.delete(sid) }
  }
  req.on('close', drop)
  req.on('error', drop)
  res.on('close', drop)
  log('stream client +', 'sid=' + sid, 'total=' + entry.clients.size)
}

let streamTickBusy = false
async function streamTick() {
  if (streamTickBusy || !streams.size) return
  streamTickBusy = true
  try {
    for (const entryPair of Array.from(streams)) {
      const sid = entryPair[0]
      const entry = entryPair[1]
      const s = sessions.get(sid)
      if (!s) continue
      const now = Date.now()
      if (s.running || now - entry.lastPollAt > 4000) {
        entry.lastPollAt = now
        try { await refreshDetail(s, 40) } catch (e) { log('stream detail failed', sid, String(e && e.message || e)) }
        try { await refreshSessionState(s) } catch (e) { log('stream state failed', sid, String(e && e.message || e)) }
      }
      const snap = streamSnapshot(s)
      const key = JSON.stringify(snap)
      if (key === entry.lastKey) continue
      entry.lastKey = key
      const frame = sseFrame('tick', snap)
      for (const c of Array.from(entry.clients)) {
        try { c.res.write(frame) } catch { entry.clients.delete(c) }
      }
    }
  } finally {
    streamTickBusy = false
  }
}

setInterval(() => { streamTick().catch(() => {}) }, 800).unref()
setInterval(() => {
  for (const entry of streams.values()) {
    for (const c of Array.from(entry.clients)) {
      try { c.res.write(': ping ' + Date.now() + NL + NL) } catch { entry.clients.delete(c) }
    }
  }
}, 20000).unref()

/* ---------- 对外会话对象 ---------- */
function titleFor(s) {
  const t = (s.projTitle || '').trim()
  if (t) return t
  if (s.parentSessionId && s.subagentLabel) return '子代理 · ' + trunc(s.subagentLabel, 30)
  if (s.blank) return '空白会话'
  if (s.firstUserText) return trunc(s.firstUserText, 40)
  if (s.cwd) {
    const base = path.basename(s.cwd)
    if (base) return base + (s.updatedAt ? ' · ' + new Date(s.updatedAt).toISOString().slice(5, 10) : '')
  }
  return '会话 ' + String(s.id).slice(0, 12)
}

function round3(n) {
  const v = Number(n)
  if (!Number.isFinite(v)) return null
  return Math.round(v * 1000) / 1000
}

// v4：缓存命中率 = cacheRead / (cacheRead + uncachedInput)，分母 0 → null
function cacheHitRateOf(u) {
  if (!u || typeof u !== 'object') return null
  const cacheRead = Number(u.cacheReadTokens) || 0
  const uncached = Number(u.uncachedInputTokens) || 0
  const den = cacheRead + uncached
  if (!den) return null
  return round3(cacheRead / den)
}

// v4：/m/state 的 tokens 由三元组扩成六字段（旧 input/output/total 保留）
function tokensFor(s) {
  const u = s.tokenUsage
  if (!u || typeof u !== 'object') return null
  const uncached = Number(u.uncachedInputTokens) || 0
  const cacheRead = Number(u.cacheReadTokens) || 0
  const cacheWrite = Number(u.cacheWriteTokens) || 0
  const inp = uncached + cacheRead + cacheWrite
  const out = Number(u.outputTokens) || 0
  if (!inp && !out) return null
  return {
    input: inp,
    output: out,
    total: inp + out,
    cacheRead: cacheRead,
    cacheWrite: cacheWrite,
    cacheHitRate: cacheHitRateOf(u),
  }
}

/* ---------- v4：权限预设（permissionPresets/catalog + set） ---------- */
const PERMISSION_LABELS = {
  'read-only': '仅可查看',
  'workspace-write': '文件夹内修改',
  'danger-full-access': '全部权限',
  'auto': '自动',
  'custom': '自定义',
}

function permissionLabelOf(value) {
  const v = String(value == null ? '' : value)
  if (!v) return null
  return PERMISSION_LABELS[v] || v
}

let permissionCatalogCache = { at: 0, value: null }
let permissionCatalogInflight = null

// 上游 catalog 60s 缓存；options 的 name 原样保留，label 由 bridge 映射成中文
async function loadPermissionCatalog(force) {
  const now = Date.now()
  if (!force && permissionCatalogCache.value && now - permissionCatalogCache.at < 60000) return permissionCatalogCache.value
  if (permissionCatalogInflight) return permissionCatalogInflight
  permissionCatalogInflight = (async () => {
    try {
      const value = await rpc('permissionPresets/catalog', {}, { timeoutMs: 8000, retry: false })
      const raw = Array.isArray(value && value.options) ? value.options : []
      const options = []
      for (const it of raw) {
        const v = String((it && it.value) || '')
        if (!v) continue
        const opt = { value: v, name: String((it && it.name) || v), label: permissionLabelOf(v) }
        const desc = it && (it.description || it.desc)
        if (typeof desc === 'string' && desc) { opt.desc = desc; opt.description = desc }
        options.push(opt)
      }
      const out = {
        options: options,
        defaultOptions: Array.isArray(value && value.defaultOptions) ? value.defaultOptions : null,
        defaultPreset: (value && value.defaultPreset) || null,
        cachedAt: Date.now(),
      }
      permissionCatalogCache = { at: out.cachedAt, value: out }
      return out
    } finally {
      permissionCatalogInflight = null
    }
  })()
  return permissionCatalogInflight
}

// /m/permissions 的 current：会话 id → 当前档位（来自轮询到的 permissions 投影）
function permissionCurrentMap() {
  const out = {}
  for (const s of sessions.values()) {
    if (!s.present || !s.permission) continue
    out[s.id] = s.permission
  }
  return out
}

/* ---------- v4：用量（session/projections） ---------- */
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

// 上游 session/projections 的 values → 契约二节的 usage 结构；缺字段就 null
function usageFromProjections(values) {
  const v = values && typeof values === 'object' ? values : {}
  const tu = v.tokenUsage && typeof v.tokenUsage === 'object' ? v.tokenUsage : null
  const uncachedInput = tu ? numOrNull(tu.uncachedInputTokens) : null
  const output = tu ? numOrNull(tu.outputTokens) : null
  const cacheRead = tu ? numOrNull(tu.cacheReadTokens) : null
  const cacheWrite = tu ? numOrNull(tu.cacheWriteTokens) : null
  // 上游 tokenUsage 不单列 reasoning token；缺就按 0
  const reasoning = tu ? 0 : null
  let total = null
  if (tu) total = (uncachedInput || 0) + (output || 0) + (cacheRead || 0) + (cacheWrite || 0) + (reasoning || 0)
  const tokens = {
    uncachedInput: uncachedInput,
    output: output,
    cacheRead: cacheRead,
    cacheWrite: cacheWrite,
    reasoning: reasoning,
    total: total,
  }
  const cp = v.contextPressure && typeof v.contextPressure === 'object' ? v.contextPressure : null
  const usedRaw = cp ? (cp.projectedTokens !== undefined && cp.projectedTokens !== null ? cp.projectedTokens : cp.pressureTokens) : null
  const usedTokens = numOrNull(usedRaw)
  const limitTokens = cp ? numOrNull(cp.contextWindow) : null
  const ratio = usedTokens !== null && limitTokens ? round3(usedTokens / limitTokens) : null
  const context = (cp && (usedTokens !== null || limitTokens !== null))
    ? { usedTokens: usedTokens, limitTokens: limitTokens, ratio: ratio }
    : null
  const ss = v.sessionStats && typeof v.sessionStats === 'object' ? v.sessionStats : null
  const stats = ss ? {
    turns: numOrNull(ss.turns),
    steps: numOrNull(ss.steps),
    llmMs: numOrNull(ss.llmMs),
    toolMs: numOrNull(ss.toolMs),
    ttftMs: numOrNull(ss.ttftMs),
    decodeTokens: numOrNull(ss.decodeTokens),
  } : null
  const ms = v.modelSelection && typeof v.modelSelection === 'object'
    ? (v.modelSelection.lastUsed || v.modelSelection.next || null)
    : null
  const model = ms && typeof ms === 'object' ? {
    provider: ms.provider ? String(ms.provider) : null,
    model: ms.model ? String(ms.model) : null,
    reasoningEffort: ms.reasoningEffort ? String(ms.reasoningEffort) : null,
  } : null
  return {
    tokens: tokens,
    cacheHitRate: tu ? cacheHitRateOf(tu) : null,
    context: context,
    stats: stats,
    model: model,
  }
}

/* ---------- 模型目录（session/modelCatalog，60s 缓存） ---------- */
let modelCatalogCache = { at: 0, value: null }
let modelCatalogInflight = null

async function loadModelCatalog(force) {
  const now = Date.now()
  if (!force && modelCatalogCache.value && now - modelCatalogCache.at < 60000) return modelCatalogCache.value
  if (modelCatalogInflight) return modelCatalogInflight
  modelCatalogInflight = (async () => {
    try {
      let value
      try { value = await rpc('models/catalog', {}) } catch (e) {
        if (e.code !== 'internal/http-404') throw e
        value = await rpc('session/modelCatalog', {})
      }
      const out = {
        default: (value && value.default) || null,
        routableProviders: Array.isArray(value && value.routableProviders) ? value.routableProviders : null,
        groups: Array.isArray(value && value.groups) ? value.groups : [],
        failures: Array.isArray(value && value.failures) ? value.failures : [],
        cachedAt: Date.now(),
      }
      modelCatalogCache = { at: out.cachedAt, value: out }
      return out
    } finally {
      modelCatalogInflight = null
    }
  })()
  return modelCatalogInflight
}

function modelEntry(provider, modelId) {
  const cat = modelCatalogCache.value
  if (!cat) return null
  for (const g of cat.groups || []) {
    if (provider && g.id !== provider) continue
    for (const m of g.models || []) if (m.id === modelId) return { provider: g.id, model: m }
  }
  return null
}

function prettyModelId(id) {
  const s = String(id || '')
  const tail = s.indexOf(':') >= 0 ? s.slice(s.indexOf(':') + 1) : s
  return tail || s
}

function modelSelectionPublic(sel) {
  if (!sel || typeof sel !== 'object' || !sel.model) return null
  const provider = sel.provider || null
  const model = String(sel.model)
  const effort = sel.reasoningEffort ? String(sel.reasoningEffort) : null
  const hit = modelEntry(provider, model)
  const name = (hit && hit.model && hit.model.name) || prettyModelId(model)
  return { provider: provider, model: model, reasoningEffort: effort, label: effort ? name + ' · ' + effort : name }
}

function modelFor(s) {
  const ms = s && s.modelSelection
  if (!ms || typeof ms !== 'object') return null
  return modelSelectionPublic(ms.next || ms.lastUsed || null)
}

// 上游 session/prompt 只接受内联图片，切模型时补一个默认强度避免 boundary 校验失败
function effortDefaultsFor(provider, modelId) {
  const hit = modelEntry(provider, modelId)
  const r = hit && hit.model && hit.model.reasoning
  if (!r) return null
  if (r.defaultEffort) return r.defaultEffort
  return Array.isArray(r.efforts) && r.efforts.length ? r.efforts[r.efforts.length - 1].id : null
}

function childCountMap() {
  const map = new Map()
  for (const s of sessions.values()) if (s.parentSessionId) map.set(s.parentSessionId, (map.get(s.parentSessionId) || 0) + 1)
  return map
}

function countChildren(id) {
  let n = 0
  for (const s of sessions.values()) if (s.parentSessionId === id) n++
  return n
}

function deliverableCountFor(s) {
  return s && s.deliverables ? Object.keys(s.deliverables).length : 0
}

function publicSession(s, ctx) {
  const counts = ctx && ctx.childCounts
  return {
    id: s.id,
    title: titleFor(s),
    cwd: s.cwd || null,
    running: !!s.running,
    blank: !!s.blank,
    updatedAt: Number(s.updatedAt) || 0,
    lastUserText: s.lastUserText || null,
    lastAssistantText: s.lastAssistantText || null,
    lastAssistantTime: s.lastAssistantTime || null,
    turnFinishedAt: s.turnFinishedAt || null,
    lastTurnReason: s.lastTurnReason || null,
    needsInput: !!s.needsInput,
    queueLen: s.queueLen || 0,
    parentSessionId: s.parentSessionId || null,
    parentId: s.parentSessionId || null,
    archived: !!s.archived,
    tokens: tokensFor(s),
    permission: s.permission || null,
    permissionLabel: permissionLabelOf(s.permission),
    model: modelFor(s),
    childrenCount: counts ? (counts.get(s.id) || 0) : countChildren(s.id),
    deliverableCount: deliverableCountFor(s),
    pin: isPinned(s.id),
    hidden: isHidden(s.id),
  }
}

function sortedSessions() {
  const all = Array.from(sessions.values())
  all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return all
}

function stateSnapshot(limit) {
  const lim = clamp(limit || 80, 1, 200)
  const list = sortedSessions()
  const counts = childCountMap()
  const active = list.filter((s) => !s.archived && !isHidden(s.id))
  const archived = list.filter((s) => s.archived && !isHidden(s.id))
  const chosen = active.slice(0, lim)
  if (chosen.length < lim) chosen.push(...archived.slice(0, lim - chosen.length))
  return { serverTime: Date.now(), sessions: chosen.map((s) => publicSession(s, { childCounts: counts })) }
}

function recentCwds(limit) {
  const seen = new Set()
  const out = []
  for (const s of sortedSessions()) {
    if (!s.cwd || seen.has(s.cwd)) continue
    seen.add(s.cwd)
    out.push(s.cwd)
    if (out.length >= (limit || 5)) break
  }
  if (cfg.defaultCwd && !seen.has(cfg.defaultCwd)) out.unshift(cfg.defaultCwd)
  return out.slice(0, limit || 5)
}

/* ---------- 附件与文件（/m/blob、/m/file、/m/session/<id>/attach） ---------- */
const ATTACH_ID_RE = /^sha256:[a-f0-9]{64}$/
const ATTACH_MAX_BYTES = 16 * 1024 * 1024
const FILE_MAX_BYTES = 200 * 1024 * 1024
const STAGED_MAX_BYTES = 24 * 1024 * 1024
const stagedUploads = new Map() // receiptId -> {buf,name,mediaType,kind,at}
let stagedBytes = 0

function stripDataUrl(s) {
  const t = String(s == null ? '' : s)
  const m = /^data:[^,]*,/.exec(t)
  return m ? t.slice(m[0].length) : t
}

// 缓存刚上传的原始字节：上游 session/prompt 只接受内联 base64 图片，
// 前端若按 "图片也走 receiptId" 的方式发，这里负责翻译回内联。
function stageUpload(receiptId, buf, name, mediaType, kind) {
  if (!receiptId || !buf || !buf.length) return
  stagedUploads.set(receiptId, { buf: buf, name: name || null, mediaType: mediaType || null, kind: kind || 'file', at: Date.now() })
  stagedBytes += buf.length
  while (stagedBytes > STAGED_MAX_BYTES && stagedUploads.size > 1) {
    const first = stagedUploads.keys().next()
    if (first.done) break
    const v = stagedUploads.get(first.value)
    stagedUploads.delete(first.value)
    stagedBytes -= v && v.buf ? v.buf.length : 0
  }
}

// 上游附件对象落盘路径：图片在 objects/，文件在 file-objects/（hex 前两位分目录）
function attachmentStorePath(id) {
  if (!ATTACH_ID_RE.test(String(id || ''))) return null
  const hex = String(id).slice(7)
  const candidates = [
    path.join(cfg.attachmentsDir, 'objects', hex.slice(0, 2), hex),
    path.join(cfg.attachmentsDir, 'file-objects', hex.slice(0, 2), hex),
  ]
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p } catch {}
  }
  return null
}

async function upstreamUpload(query, buf) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookie = await ensureCookie(attempt > 0)
    let res
    try {
      res = await httpRaw(cfg.dshUrl + query, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': buf.length, cookie },
        body: buf,
        timeoutMs: 60000,
      })
    } catch (e) {
      throw new UpstreamError('internal/upstream-unreachable', String((e && e.message) || e))
    }
    if (res.status === 401 || res.status === 403) {
      lastErr = new UpstreamError('internal/upstream-' + res.status, 'upstream rejected cookie')
      if (cookieCache && cookieCache.value && cookieCache.value !== cookie) continue
      cookieCache = null
      log('upload got ' + res.status + ', re-exchanging cookie')
      continue
    }
    if (res.status !== 200) throw new UpstreamError('internal/http-' + res.status, 'upload failed status ' + res.status + ': ' + trunc(res.body, 200))
    let parsed = null
    try { parsed = JSON.parse(res.body) } catch { throw new UpstreamError('internal/bad-json', 'upload returned non-JSON') }
    // uploadFileBinary 是普通 REST（顶层 {ok,value}），不是 RPC 的 {result:{ok,value}}
    const result = (parsed && parsed.result) || parsed
    if (!result || result.ok !== true) {
      const err = (result && result.error) || (parsed && parsed.error) || {}
      throw new UpstreamError(err.code || 'internal/upload-failed', err.message || 'upload failed', err.details || null)
    }
    dshHealthy = true
    dshLastOk = Date.now()
    return result.value
  }
  throw lastErr || new UpstreamError('internal/auth-failed', 'upstream auth failed')
}

async function uploadAttachment(sessionId, buf, name, mediaType, kind) {
  // 只有 image/* 才带 mediaType：上游一旦看到 mediaType 就走图片校验（text/plain 会被拒）
  const mt = /^image\//i.test(mediaType || '') ? mediaType : ''
  const query = '/api/session/uploadFileBinary?sessionId=' + encodeURIComponent(sessionId)
    + '&name=' + encodeURIComponent(name || (kind === 'image' ? 'image' : 'file'))
    + (mt ? '&mediaType=' + encodeURIComponent(mt) : '')
  const value = await upstreamUpload(query, buf)
  const receiptId = value && value.receiptId
  const att = (value && (value.image || value.file)) || null
  if (!receiptId) throw new UpstreamError('internal/upload-failed', 'upstream upload returned no receiptId')
  stageUpload(receiptId, buf, (att && att.name) || name, (att && att.mediaType) || mediaType, kind)
  if (att && att.attachmentId) ATTACHMENT_META.set(att.attachmentId, { name: (att && att.name) || name || null, mediaType: (att && att.mediaType) || mediaType || null, kind: kind })
  return {
    receiptId: receiptId,
    attachmentId: (att && att.attachmentId) || null,
    name: (att && att.name) || name || null,
    bytes: att && Number(att.bytes) ? Number(att.bytes) : buf.length,
    kind: kind,
    mediaType: (att && att.mediaType) || mediaType || null,
    width: (att && att.width) || null,
    height: (att && att.height) || null,
  }
}

const MIME_EXTRA = {
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.apk': 'application/vnd.android.package-archive',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function contentTypeForName(name) {
  const ext = path.extname(String(name || '')).toLowerCase()
  return MIME[ext] || MIME_EXTRA[ext] || null
}

function readHead(absPath, n) {
  const fd = fs.openSync(absPath, 'r')
  try {
    const buf = Buffer.alloc(n)
    const got = fs.readSync(fd, buf, 0, n, 0)
    return buf.subarray(0, got)
  } finally { try { fs.closeSync(fd) } catch {} }
}

function sniffMime(buf) {
  if (!buf || buf.length < 4) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif'
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (buf.subarray(0, 4).toString('latin1') === '%PDF') return 'application/pdf'
  if (buf.subarray(0, 2).toString('latin1') === 'PK') return 'application/zip'
  const text = buf.toString('utf8')
  if (!/[\x00-\x08\x0e-\x1f]/.test(text)) return 'text/plain; charset=utf-8'
  return null
}

function contentDisposition(kind, name) {
  const clean = String(name || 'file').replace(/[\x00-\x1f]/g, '').replace(/["\\]/g, '_') || 'file'
  let ascii = clean.replace(/[^\x20-\x7e]/g, '_')
  if (!/[A-Za-z0-9]/.test(ascii)) ascii = 'file'
  const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
  return kind + "; filename=\"" + ascii + "\"; filename*=UTF-8''" + encoded
}

function parseRangeHeader(header, size) {
  const h = String(header || '').trim()
  if (!h) return null
  if (!/^bytes=/i.test(h)) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(h)
  const sizeN = Number(size) || 0
  if (!m || sizeN <= 0) return 'invalid'
  let start
  let end
  if (m[1] === '') {
    if (m[2] === '') return 'invalid'
    const n = Number(m[2])
    if (!Number.isFinite(n) || n <= 0) return 'invalid'
    start = Math.max(0, sizeN - n)
    end = sizeN - 1
  } else {
    start = Number(m[1])
    end = m[2] === '' ? sizeN - 1 : Number(m[2])
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return 'invalid'
  if (start > end || start >= sizeN) return 'invalid'
  return { start: start, end: Math.min(end, sizeN - 1) }
}

function sendFileResponse(req, res, absPath, opts) {
  const o = opts || {}
  let st
  try { st = fs.statSync(absPath) } catch { sendError(res, 404, 'file not found', 'file/not-found'); return }
  if (!st.isFile()) { sendError(res, 404, 'not a regular file', 'file/not-file'); return }
  if (st.size > FILE_MAX_BYTES) { sendError(res, 413, 'file too large (max 200MB)', 'attachment/too-large'); return }
  const mime = o.mime || contentTypeForName(absPath) || 'application/octet-stream'
  const name = o.name || path.basename(absPath)
  const range = parseRangeHeader(req.headers.range, st.size)
  if (range === 'invalid') {
    res.writeHead(416, corsHeaders({ 'Content-Range': 'bytes */' + st.size, 'Content-Length': 0 }))
    res.end()
    return
  }
  const base = corsHeaders({
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': contentDisposition(o.download ? 'attachment' : 'inline', name),
  })
  const start = range ? range.start : 0
  const end = range ? range.end : st.size - 1
  const len = Math.max(0, end - start + 1)
  const headers = Object.assign({}, base, { 'Content-Length': len })
  if (range) headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + st.size
  res.writeHead(range ? 206 : 200, headers)
  if (req.method === 'HEAD' || len === 0) { res.end(); return }
  const stream = fs.createReadStream(absPath, { start: start, end: end })
  stream.on('error', (e) => { log('file stream error', String(e && e.message || e)); try { res.destroy() } catch {} })
  stream.pipe(res)
}

function realpathSafe(p) { try { return fs.realpathSync(p) } catch { return null } }

function isUnder(child, root) {
  if (!root) return false
  const r = String(root).replace(/\/+$/, '')
  const c = String(child).replace(/\/+$/, '')
  if (!r) return false
  return c === r || c.startsWith(r + path.sep)
}

// 白名单：会话 cwd 的子路径，或该会话 deliverables 记录过的路径（解析符号链接后再比）
function pathAllowedForSession(s, absPath, target) {
  if (s.cwd) {
    const root = realpathSafe(s.cwd) || s.cwd
    if (isUnder(target, root)) return true
  }
  const map = (s && s.deliverables) || {}
  for (const p of Object.keys(map)) {
    if (p === absPath || p === target) return true
    const rp = realpathSafe(p)
    if (rp && rp === target) return true
  }
  return false
}

async function handleFile(req, res, url, isBlob) {
  const download = url.searchParams.get('download') === '1' || url.searchParams.get('download') === 'true'
  if (isBlob) {
    const id = url.searchParams.get('id') || url.searchParams.get('attachmentId') || ''
    if (!ATTACH_ID_RE.test(id)) { sendError(res, 400, 'invalid attachment id', 'invalid-attachment'); return }
    const abs = attachmentStorePath(id)
    if (!abs) { sendError(res, 404, 'attachment not found', 'attachment/not-found'); return }
    const meta = ATTACHMENT_META.get(id) || {}
    const name = url.searchParams.get('name') || meta.name || (String(id).slice(7, 19) + '.bin')
    let mime = url.searchParams.get('mt') || meta.mediaType || contentTypeForName(name) || null
    if (!mime || mime === 'application/octet-stream') {
      let head = null
      try { head = readHead(abs, 512) } catch {}
      mime = (head && sniffMime(head)) || mime || 'application/octet-stream'
    }
    sendFileResponse(req, res, abs, { mime: mime, name: name, download: download })
    return
  }
  const sid = url.searchParams.get('sid') || url.searchParams.get('sessionId') || ''
  const rawPath = url.searchParams.get('path') || url.searchParams.get('p') || ''
  if (!sid) { sendError(res, 400, 'sid is required', 'invalid-sid'); return }
  if (!rawPath) { sendError(res, 400, 'path is required', 'invalid-path'); return }
  if (!path.isAbsolute(rawPath)) { sendError(res, 400, 'path must be absolute', 'invalid-path'); return }
  const s = sessions.get(sid)
  if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
  const absRaw = path.resolve(rawPath)
  const real = realpathSafe(absRaw)
  const target = real || absRaw
  if (!pathAllowedForSession(s, absRaw, target)) { sendError(res, 403, 'path is not allowed for this session', 'file/forbidden'); return }
  const name = path.basename(absRaw)
  sendFileResponse(req, res, target, { mime: contentTypeForName(name) || null, name: name, download: download })
}

async function applyModelSelection(s, provider, model, effortIn) {
  const id = s ? s.id : null
  let effort = effortIn || ''
  if (!effort) {
    try { await loadModelCatalog(false) } catch (e) { log('model catalog failed', String(e && e.message || e)) }
    effort = effortDefaultsFor(provider, model) || 'high'
  }
  const value = await rpc('session/selectModel', { request: { sessionId: id, provider: provider, model: model, reasoningEffort: effort } })
  const selected = (value && value.selected) || { provider: provider, model: model, reasoningEffort: effort }
  if (s) {
    const prev = s.modelSelection && typeof s.modelSelection === 'object' ? s.modelSelection : {}
    s.modelSelection = Object.assign({}, prev, { lastUsed: selected, next: selected })
    stateDirty = true
    scheduleSaveState()
  }
  nudgePoll(200)
  return { ok: true, selected: selected }
}

async function handleSelectModel(req, res, id, s) {
  const body = await readJSONBody(req)
  const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
  if (!provider || !model) { sendError(res, 400, 'provider and model are required', 'invalid-model'); return }
  const out = await applyModelSelection(s || sessions.get(id) || null, provider, model, effort)
  sendJSON(res, 200, out)
}

/* ---- /api/remote.mux WebSocket 客户端（审批应答通道，纯 node:http 手搓 WS 帧） ---- */
const MUX_PATH = '/api/remote.mux'
const MUX_APPROVAL_TTL_MS = 180000
const MUX_QUESTION_TTL_MS = 180000
let muxSocket = null
let muxConnecting = null
let muxBuf = Buffer.alloc(0)
const muxStreamId = 'bridge-events'

function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const len = data.length
  let header
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len])
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2) }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2) }
  const mask = crypto.randomBytes(4)
  const out = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) out[i] = data[i] ^ mask[i & 3]
  return Buffer.concat([header, mask, out])
}

function muxSend(obj) {
  const sock = muxSocket
  if (!sock || sock.destroyed) return false
  try { sock.write(encodeWsFrame(0x1, JSON.stringify(obj))); return true } catch { return false }
}

function muxDown(reason) {
  if (interactions.mux.connected) log('mux disconnected', reason || '')
  interactions.mux.connected = false
  interactions.mux.clientId = null
  muxSocket = null
  muxBuf = Buffer.alloc(0)
  for (const rec of Array.from(interactions.approvals.values())) {
    if (rec.timer) clearTimeout(rec.timer)
  }
  interactions.approvals.clear()
  for (const rec of Array.from(interactions.questions.values())) {
    if (rec.timer) clearTimeout(rec.timer)
  }
  interactions.questions.clear()
}

function muxDefer(eventId) {
  const clientId = interactions.mux.clientId
  if (!clientId || !eventId) return
  rpc('$events/result', { clientId: clientId, eventId: eventId, outcome: { kind: 'next' } }, { timeoutMs: 8000, retry: false })
    .catch((e) => log('mux defer failed', String((e && e.message) || e)))
}

function muxDeferQuestion(eventId) {
  const rec = interactions.questions.get(eventId)
  if (!rec) return
  if (rec.timer) clearTimeout(rec.timer)
  interactions.questions.delete(eventId)
  log('mux question expired, delegating', String(rec.sessionId), String(eventId).slice(0, 8))
  muxDefer(eventId)
}

function muxQuestionAnswer(rec) {
  const answers = []
  for (const q of rec.questions) {
    const qid = String(q && q.id)
    const a = rec.answers[qid]
    if (!a) return null
    answers.push(a)
  }
  return answers.length ? { answers: answers } : null
}

function muxQuestionRecordFor(sid, callId, qid) {
  for (const rec of interactions.questions.values()) {
    if (sid && rec.sessionId !== sid) continue
    if (callId && rec.callId && rec.callId !== callId) continue
    if (!callId && rec.callId) continue
    const q = (rec.questions || []).find((x) => String(x && x.id) === qid)
    if (q) return { rec: rec, question: q }
  }
  return null
}

function muxDeferApproval(eventId) {
  const rec = interactions.approvals.get(eventId)
  if (!rec) return
  if (rec.timer) clearTimeout(rec.timer)
  interactions.approvals.delete(eventId)
  log('mux approval expired, delegating', String(rec.toolName || ''), String(eventId).slice(0, 8))
  muxDefer(eventId)
}

function muxOnWaterfall(v) {
  const event = String(v.event || '')
  const eventId = String(v.eventId || '')
  const agentId = String(v.agentId || '')
  const req = v.request && typeof v.request === 'object' ? v.request : {}
  if (!eventId) return
  if (event === 'user-questions/request') {
    if (!mobileActive()) { muxDefer(eventId); return }
    const wait = req.wait && typeof req.wait === 'object' ? req.wait : {}
    const questions = Array.isArray(req.questions) ? req.questions : []
    if (!questions.length) { muxDefer(eventId); return }
    const rec = {
      eventId: eventId,
      sessionId: agentId,
      callId: wait.callId ? String(wait.callId) : '',
      timed: wait.timed === true,
      questions: questions,
      answers: {},
      at: Date.now(),
      timer: null,
    }
    rec.timer = setTimeout(() => muxDeferQuestion(eventId), MUX_QUESTION_TTL_MS)
    if (rec.timer.unref) rec.timer.unref()
    interactions.questions.set(eventId, rec)
    log('mux question pending', agentId, 'callId=' + (rec.callId || '-'), 'n=' + questions.length)
    nudgePoll(100)
    return
  }
  if (event !== 'approval/request') {
    // 其它瀑布交给桌面/宿主兜底，避免阻塞
    muxDefer(eventId)
    return
  }
  if (!mobileActive()) { muxDefer(eventId); return }
  const rec = {
    eventId: eventId,
    sessionId: agentId,
    toolName: typeof req.toolName === 'string' ? req.toolName : null,
    callId: req.callId || null,
    reason: typeof req.reason === 'string' ? req.reason : null,
    displayReason: typeof req.displayReason === 'string' ? req.displayReason : (req.displayReason && req.displayReason.zh) || null,
    at: Date.now(),
    timer: null,
  }
  rec.timer = setTimeout(() => muxDeferApproval(eventId), MUX_APPROVAL_TTL_MS)
  if (rec.timer.unref) rec.timer.unref()
  interactions.approvals.set(eventId, rec)
  log('mux approval pending', agentId, String(rec.toolName || ''), eventId.slice(0, 8))
  const s = sessions.get(agentId)
  if (s) refreshSessionState(s).catch(() => {})
  nudgePoll(100)
}

function muxOnMessage(text) {
  let msg = null
  try { msg = JSON.parse(text) } catch { return }
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'item') {
    const v = msg.value && typeof msg.value === 'object' ? msg.value : {}
    if (v.type === 'ready') {
      interactions.mux.clientId = v.clientId || null
      log('mux events ready', 'client=' + String(v.clientId || '').slice(0, 8))
    } else if (v.type === 'waterfall') {
      muxOnWaterfall(v)
    } else if (v.type === 'cancel') {
      const rec = interactions.approvals.get(String(v.eventId || ''))
      if (rec && rec.timer) clearTimeout(rec.timer)
      interactions.approvals.delete(String(v.eventId || ''))
    }
    return
  }
  if (msg.type === 'error') { log('mux stream error', JSON.stringify(msg.error || {}).slice(0, 240)); return }
  if (msg.type === 'end') { log('mux stream ended', String(msg.streamId || '')); return }
}

function muxOnData(chunk) {
  muxBuf = Buffer.concat([muxBuf, chunk])
  for (;;) {
    if (muxBuf.length < 2) return
    const op = muxBuf[0] & 0x0f
    const masked = (muxBuf[1] & 0x80) !== 0
    let len = muxBuf[1] & 0x7f
    let off = 2
    if (len === 126) { if (muxBuf.length < 4) return; len = muxBuf.readUInt16BE(2); off = 4 }
    else if (len === 127) { if (muxBuf.length < 10) return; len = Number(muxBuf.readBigUInt64BE(2)); off = 10 }
    const total = off + (masked ? 4 : 0) + len
    if (muxBuf.length < total) return
    const payload = muxBuf.subarray(off + (masked ? 4 : 0), total)
    muxBuf = muxBuf.subarray(total)
    if (op === 0x1) muxOnMessage(payload.toString('utf8'))
    else if (op === 0x9) { try { if (muxSocket) muxSocket.write(encodeWsFrame(0xa, payload)) } catch {} }
    else if (op === 0x8) { muxDown('server close'); return }
  }
}

async function muxConnect(force) {
  if (muxSocket && !muxSocket.destroyed && interactions.mux.clientId) return interactions.mux
  if (muxConnecting) return muxConnecting
  muxConnecting = (async () => {
    let cookie = ''
    try { cookie = await ensureCookie(!!force) } catch (e) {
      interactions.mux.lastError = String((e && e.message) || e)
      return interactions.mux
    }
    await new Promise((resolve) => {
      const url = new URL(cfg.dshUrl)
      const key = crypto.randomBytes(16).toString('base64')
      const req = http.request({
        hostname: url.hostname,
        port: url.port || 80,
        path: MUX_PATH,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
          Cookie: cookie,
        },
        timeout: 15000,
      })
      let settled = false
      const done = () => { if (!settled) { settled = true; resolve() } }
      req.on('upgrade', (res, socket, head) => {
        muxSocket = socket
        muxBuf = Buffer.alloc(0)
        interactions.mux.connected = true
        interactions.mux.openedAt = Date.now()
        interactions.mux.lastError = null
        try { socket.setNoDelay(true) } catch {}
        socket.on('data', (chunk) => { try { muxOnData(chunk) } catch (e) { log('mux data failed', String((e && e.message) || e)) } })
        socket.on('error', (e) => { interactions.mux.lastError = String((e && e.message) || e); muxDown('socket error') })
        socket.on('close', () => muxDown('socket closed'))
        if (head && head.length) muxOnData(head)
        muxSend({ type: 'open', streamId: muxStreamId, endpoint: '$events', payload: { args: {} } })
        log('mux connected', cfg.dshUrl + MUX_PATH)
        done()
      })
      req.on('response', (res) => { interactions.mux.lastError = 'upgrade rejected status=' + res.statusCode; try { res.resume() } catch {}; done() })
      req.on('error', (e) => { interactions.mux.lastError = String((e && e.message) || e); done() })
      req.on('timeout', () => { try { req.destroy() } catch {}; interactions.mux.lastError = 'upgrade timeout'; done() })
      req.end()
    })
    return interactions.mux
  })()
  try { return await muxConnecting } finally { muxConnecting = null }
}

async function answerQuestionViaMux(rec, answer) {
  const clientId = interactions.mux.clientId
  if (!clientId) throw new UpstreamError('not-implemented', 'mux events stream is not ready')
  await rpc('$events/result', { clientId: clientId, eventId: rec.eventId, outcome: { kind: 'result', value: answer } }, { timeoutMs: 10000 })
  if (rec.timer) clearTimeout(rec.timer)
  interactions.questions.delete(rec.eventId)
  log('mux question answered', String(rec.sessionId), String(rec.eventId).slice(0, 8))
}

// 审批应答通道（/api/remote.mux WebSocket）：result → $events/result HTTP RPC 回流
async function answerApprovalViaMux(sid, eventId, outcome) {
  const clientId = interactions.mux.clientId
  if (!clientId) throw new UpstreamError('not-implemented', 'mux events stream is not ready')
  await rpc('$events/result', { clientId: clientId, eventId: eventId, outcome: { kind: 'result', value: outcome } }, { timeoutMs: 10000 })
  const rec = interactions.approvals.get(eventId)
  if (rec && rec.timer) clearTimeout(rec.timer)
  interactions.approvals.delete(eventId)
  log('mux approval answered', sid, String(eventId).slice(0, 8), outcome)
}

setInterval(() => {
  if (interactions.mux.connected) return
  muxConnect(false).catch((e) => log('mux reconnect failed', String((e && e.message) || e)))
}, 30000).unref()


/* ---- 交互应答（问卷走 userQuestions/answer；审批需 mux 通道） ---- */
async function handleInteractionAnswer(req, res, rawId) {
  let id = rawId
  try { id = decodeURIComponent(rawId) } catch {}
  const body = await readJSONBody(req, 256 * 1024)
  const optionId = typeof body.optionId === 'string' ? body.optionId : ''
  const text = typeof body.text === 'string' ? body.text : ''
  const parts = String(id).split('~')
  const optionTail = optionId ? String(optionId).split('~').pop() : ''
  if (parts[0] === 'q') {
    const sid = decodeURIComponent(parts[1] || '')
    const callId = decodeURIComponent(parts[2] || '')
    const qid = decodeURIComponent(parts[3] || '')
    if (!sid || !qid) { sendError(res, 400, 'invalid interaction id', 'invalid-interaction'); return }
    const s = sessions.get(sid)
    const qa = s && Array.isArray(s.questionActive) ? s.questionActive.find((x) => String(x && x.callId) === callId) : null
    const q = qa && Array.isArray(qa.questions) ? qa.questions.find((x) => String(x && x.id) === qid) : null
    // 优先：这是 mux 通道认领的问卷瀑布 → 直接回 $events/result
    const hit = muxQuestionRecordFor(sid, callId, qid)
    const opts = hit && Array.isArray(hit.question.options) ? hit.question.options
      : (q && Array.isArray(q.options) ? q.options : [])
    let selected = []
    if (optionTail && optionTail !== 'custom') {
      const idx = Number(optionTail)
      if (Number.isFinite(idx) && opts[idx] && opts[idx].label) selected = [String(opts[idx].label)]
      else if (optionTail) selected = [String(optionTail)]
    }
    if (!selected.length && !text) { sendError(res, 400, 'optionId or text is required', 'invalid-interaction'); return }
    const answerItem = { id: qid, selected: selected }
    if (text) answerItem.custom = text
    if (hit) {
      const rec = hit.rec
      rec.answers[qid] = answerItem
      const full = muxQuestionAnswer(rec)
      if (!full) {
        sendJSON(res, 202, {
          ok: true,
          kind: 'question',
          channel: 'mux',
          pending: true,
          answeredQuestionId: qid,
          waitingFor: (rec.questions || []).filter((x) => !rec.answers[String(x && x.id)]).map((x) => String(x && x.id)),
        })
        return
      }
      await answerQuestionViaMux(rec, full)
      nudgePoll(150)
      sendJSON(res, 200, { ok: true, kind: 'question', channel: 'mux', sessionId: sid, callId: callId, answer: answerItem, answers: full.answers })
      return
    }
    // 兼容：timed ask 的 RPC 通道（需要 callId）
    if (!callId) { sendError(res, 409, 'this question has no tool call id; answer it via the mux channel', 'question/not-answerable'); return }
    const value = await rpc('userQuestions/answer', { agentId: sid, callId: callId, answer: { answers: [answerItem] } }, { timeoutMs: 15000 })
    nudgePoll(150)
    sendJSON(res, 200, { ok: true, kind: 'question', channel: 'rpc', sessionId: sid, callId: callId, answered: value === true, answer: answerItem })
    return
  }
  if (parts[0] === 'a') {
    const sid = decodeURIComponent(parts[1] || '')
    const eventId = decodeURIComponent(parts[2] || '')
    const outcome = optionTail === 'allowed-once' ? 'allowed-once' : (optionTail === 'rejected' ? 'rejected' : '')
    if (!interactions.mux.connected) {
      sendError(res, 501, 'approvals require the /api/remote.mux channel; it is not connected', 'not-implemented')
      return
    }
    if (!outcome) { sendError(res, 400, 'optionId must be allowed-once or rejected', 'invalid-interaction'); return }
    await answerApprovalViaMux(sid, eventId, outcome)
    nudgePoll(150)
    sendJSON(res, 200, { ok: true, kind: 'approval', sessionId: sid, outcome: outcome })
    return
  }
  sendError(res, 400, 'invalid interaction id', 'invalid-interaction')
}

async function handleAttach(req, res, id) {
  const body = await readJSONBody(req, 40 * 1024 * 1024)
  const raw = typeof body.dataBase64 === 'string' ? body.dataBase64 : ''
  if (!raw) { sendError(res, 400, 'dataBase64 is required', 'invalid-attachment'); return }
  let buf = null
  try { buf = Buffer.from(stripDataUrl(raw), 'base64') } catch { buf = null }
  if (!buf || !buf.length) { sendError(res, 400, 'dataBase64 is not valid base64', 'invalid-attachment'); return }
  if (buf.length > ATTACH_MAX_BYTES) { sendError(res, 413, 'attachment too large (max 16MB)', 'attachment/too-large'); return }
  const kind = body.kind === 'image' ? 'image' : 'file'
  const name = (typeof body.name === 'string' && body.name.trim()) || (kind === 'image' ? 'image' : 'file')
  const mediaType = typeof body.mediaType === 'string' ? body.mediaType.trim() : ''
  const up = await uploadAttachment(id, buf, name, mediaType, kind)
  sendJSON(res, 200, Object.assign({ ok: true }, up, {
    url: up.attachmentId ? '/m/blob?sid=' + encodeURIComponent(id) + '&id=' + encodeURIComponent(up.attachmentId) : null,
  }))
}

/* ---------- HTTP 层 ---------- */
function corsHeaders(extra) {
  return Object.assign({
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'X-Auth, Content-Type, Authorization, Accept, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition, Accept-Ranges, Retry-After',
    'Access-Control-Max-Age': '86400',
    'Cache-Control': 'no-store',
  }, extra || {})
}

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  res.writeHead(status, corsHeaders({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length }))
  res.end(body)
}

function sendError(res, status, message, code) {
  sendJSON(res, status, { error: message, code: code || undefined })
}

function tokenEquals(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length !== bb.length) {
    try { crypto.timingSafeEqual(ba, ba) } catch {}
    return false
  }
  try { return crypto.timingSafeEqual(ba, bb) } catch { return false }
}

function requestToken(req, url) {
  const h = req.headers['x-auth']
  if (h) return String(h).trim()
  const q = url.searchParams.get('t') || url.searchParams.get('token')
  if (q) return q.trim()
  const auth = req.headers['authorization']
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim()
  return ''
}

/* ---------- 公网暴露防护：失败限速 + 客户端 IP ---------- */
// 手机通过 IPv6 DDNS 直连时，令牌是明文过公网的，这里至少挡住暴力猜解与扫描。
const AUTH_FAIL = new Map();
const AUTH_FAIL_LIMIT = 20;             // 同一来源 10 分钟内失败 20 次后封禁（避免手滑输错令牌被锁）
const AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;
const AUTH_BAN_MS = 10 * 60 * 1000;

function clientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || '';
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  const fwd = req.headers['x-forwarded-for'];
  // 只有经本机反代（Lucky/nginx）进来的请求才信 X-Forwarded-For，否则可被伪造绕过封禁
  if (loopback && fwd) return String(fwd).split(',')[0].trim();
  return remote.replace(/^::ffff:/, '');
}

function authBanRemainingMs(ip) {
  const e = AUTH_FAIL.get(ip);
  if (!e) return 0;
  const now = Date.now();
  if (e.until > now) return e.until - now;
  if (now - e.last > AUTH_FAIL_WINDOW_MS) AUTH_FAIL.delete(ip);
  return 0;
}

function noteAuthFailure(ip) {
  const now = Date.now();
  const e = AUTH_FAIL.get(ip) || { count: 0, last: now, until: 0 };
  if (now - e.last > AUTH_FAIL_WINDOW_MS) e.count = 0;
  e.count += 1;
  e.last = now;
  if (e.count >= AUTH_FAIL_LIMIT) {
    e.until = now + AUTH_BAN_MS;
    log('auth banned', ip, 'for', Math.round(AUTH_BAN_MS / 60000) + 'min');
  }
  AUTH_FAIL.set(ip, e);
}

setInterval(() => {
  const now = Date.now();
  for (const [ip, e] of AUTH_FAIL) {
    if (e.until < now && now - e.last > AUTH_FAIL_WINDOW_MS) AUTH_FAIL.delete(ip);
  }
}, 60 * 1000).unref();

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const cap = maxBytes || 1024 * 1024
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > cap) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJSONBody(req, maxBytes) {
  const raw = await readBody(req, maxBytes)
  if (!raw || !raw.trim()) return {}
  try {
    const v = JSON.parse(raw)
    return v && typeof v === 'object' ? v : {}
  } catch { throw new Error('invalid JSON body') }
}

/* ---------- 静态文件 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
}

function resolveStatic(relPath) {
  let raw = String(relPath || '')
  try { raw = decodeURIComponent(raw) } catch {}
  const clean = raw.replace(/\\/g, '/').replace(/^\/+/, '')
  const norm = path.posix.normalize(clean)
  if (norm === '..' || norm.indexOf('../') === 0) return null
  const abs = path.join(WWW_DIR, norm)
  if (abs !== WWW_DIR && !abs.startsWith(WWW_DIR + path.sep)) return null
  return abs
}

function serveStaticFile(res, absPath) {
  fs.stat(absPath, (err, st) => {
    if (err || !st.isFile()) {
      const idx = path.join(WWW_DIR, 'index.html')
      if (absPath !== idx && fs.existsSync(idx)) return serveStaticFile(res, idx)
      sendError(res, 404, 'not found', 'not_found')
      return
    }
    const ext = path.extname(absPath).toLowerCase()
    const headers = corsHeaders({ 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size })
    res.writeHead(200, headers)
    fs.createReadStream(absPath).pipe(res)
  })
}

function serveStatic(res, relPath) {
  if (!fs.existsSync(WWW_DIR)) {
    sendError(res, 404, 'mobile web UI not installed (' + WWW_DIR + ')', 'no_www')
    return
  }
  const abs = resolveStatic(relPath)
  if (!abs) { sendError(res, 403, 'forbidden', 'forbidden'); return }
  serveStaticFile(res, abs)
}

/* ---------- SSE ---------- */
const sseClients = new Set()
let lastBroadcast = ''
let sseSeq = 0

function sseFrame(event, obj) {
  return 'event: ' + event + NL + 'data: ' + JSON.stringify(obj) + NL + NL
}

function openSSE(req, res) {
  res.writeHead(200, corsHeaders({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  }))
  if (res.socket) { try { res.socket.setNoDelay(true); res.socket.setKeepAlive(true) } catch {} }
  const client = { id: ++sseSeq, res, openedAt: Date.now() }
  sseClients.add(client)
  res.write('retry: 3000' + NL + NL)
  try {
    const snap = stateSnapshot(80)
    res.write(sseFrame('state', snap))
    lastBroadcast = JSON.stringify(snap.sessions)
  } catch (e) { log('sse initial failed', String(e && e.message || e)) }
  const drop = () => { sseClients.delete(client) }
  req.on('close', drop)
  req.on('error', drop)
  res.on('close', drop)
  log('sse client +', 'id=' + client.id, 'total=' + sseClients.size)
}

function broadcastTick() {
  if (!sseClients.size) return
  let snap
  try { snap = stateSnapshot(80) } catch { return }
  const key = JSON.stringify(snap.sessions)
  if (key === lastBroadcast) return
  lastBroadcast = key
  const frame = sseFrame('state', snap)
  for (const c of Array.from(sseClients)) {
    try { c.res.write(frame) } catch { sseClients.delete(c) }
  }
}

setInterval(() => {
  for (const c of Array.from(sseClients)) {
    try { c.res.write(': ping ' + Date.now() + NL + NL) } catch { sseClients.delete(c) }
  }
}, 20000)

setInterval(broadcastTick, 2000)

/* ---------- 路由 ---------- */
async function handleApi(req, res, url, method) {
  const p = url.pathname
  if (method === 'GET' && p === '/m/health') {
    sendJSON(res, 200, {
      ok: true,
      bridge: BRIDGE_VERSION,
      dsh: dshHealthy,
      serverTime: Date.now(),
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      lastPollAt: lastPollAt || null,
      lastPollError: lastPollError,
    })
    return
  }
  if (method === 'GET' && p === '/m/meta') {
    let presets = []
    let presetError = null
    try { presets = await loadPresets(url.searchParams.get('refresh') === '1') } catch (e) {
      presetError = String((e && e.message) || e)
      log('presets failed', presetError)
    }
    sendJSON(res, 200, {
      defaultCwd: cfg.defaultCwd,
      lastCwd: cfg.lastCwd || cfg.defaultCwd,
      recentCwds: recentCwds(6),
      presets: presets,
      presetError: presetError,
      capabilities: capabilities(),
      bridgeVersion: BRIDGE_VERSION,
      uptimeSec: Math.floor((Date.now() - STARTED_AT) / 1000),
      pollSeconds: cfg.pollSeconds,
    })
    return
  }
    if (method === 'GET' && p === '/m/state') {
      const rawSlim = url.searchParams.get('slim')
      const slim = rawSlim === null ? true : !(rawSlim === '0' || rawSlim === 'false')
      const sinceRaw = url.searchParams.get('since')
      const limit = url.searchParams.get('limit')
      if (!slim) {
        // v2 全量行为，保持完全一致（额外多 pin/hidden 两个字段）
        sendJSON(res, 200, stateSnapshot(limit))
        return
      }
      if (sinceRaw !== null && sinceRaw !== '') {
        const since = clamp(sinceRaw, 0, Number.MAX_SAFE_INTEGER)
        sendJSON(res, 200, stateSince(since))
        return
      }
      sendJSON(res, 200, stateSlim(limit))
      return
    }
    if (method === 'GET' && p === '/m/models') {
      const cat = await loadModelCatalog(url.searchParams.get('refresh') === '1')
      sendJSON(res, 200, {
        default: cat.default,
        routableProviders: cat.routableProviders,
        groups: cat.groups,
        failures: cat.failures,
        cachedAt: cat.cachedAt,
      })
      return
    }
    if (method === 'GET' && p === '/m/capabilities') {
      sendJSON(res, 200, capabilities())
      return
    }
    // v4：权限预设目录 + 各会话当前档位
    if (method === 'GET' && p === '/m/permissions') {
      let cat = null
      let err = null
      try { cat = await loadPermissionCatalog(url.searchParams.get('refresh') === '1') } catch (e) {
        err = String((e && e.message) || e)
        log('permission catalog failed', err)
      }
      if (!cat) { sendError(res, 502, err || 'permission catalog unavailable', 'upstream/permission-catalog'); return }
      sendJSON(res, 200, {
        options: cat.options,
        defaultPreset: cat.defaultPreset,
        current: permissionCurrentMap(),
      })
      return
    }
    if (method === 'GET' && p === '/m/version') {
      const local = apkInfo(url.searchParams.get('refresh') === '1')
      let remote = null
      try { remote = await remoteUpdate(local && local.versionName) } catch (e) { log('remote update check failed', String((e && e.message) || e)) }
      let pick = null
      if (local && local.available) {
        pick = { versionName: local.versionName, versionCode: local.versionCode, size: local.size,
                 sha256: local.sha256, builtAt: local.builtAt, file: local.file, source: 'local' }
      }
      if (remote && (!pick || verNewer(remote.versionName, pick.versionName))) {
        /* 远端版本命中：先把包下载/缓存到本地，再用 aapt2 解析出真实 versionCode，
           这样老版本 App（只认 versionCode）也能正确判断与安装。 */
        let cached = null
        try {
          const p2 = await ensureRemoteApk(remote)
          const inf = apkInfo(true)
          if (inf && inf.path === p2 && inf.available) cached = inf
        } catch (e) { log('remote cache failed', String((e && e.message) || e)) }
        pick = cached
          ? { versionName: cached.versionName || remote.versionName, versionCode: remote.versionCode || cached.versionCode,
              size: cached.size, sha256: cached.sha256, builtAt: cached.builtAt, file: cached.file, source: remote.source }
          : { versionName: remote.versionName, versionCode: remote.versionCode || null,
              size: remote.size || (pick && pick.size) || 0, sha256: remote.sha256 || '',
              builtAt: 0, file: null, source: remote.source }
      }
      if (!pick) {
        sendJSON(res, 200, {
          available: false,
          versionName: null,
          versionCode: null,
          apkPath: '/m/apk',
          reason: 'no apk found',
        })
        return
      }
      log('version request', (req.socket && req.socket.remoteAddress) || '-', 'ua=' + String((req.headers['user-agent'] || '')).slice(0, 40),
          'name=' + pick.versionName, 'code=' + pick.versionCode, 'source=' + pick.source, 'apkPath=' + ('/m/apk?v=' + pick.versionName))
      /* apkPath 带上版本标记：App 的原生安装器按 URL 缓存安装包，
         若所有版本共用 /m/apk，会复用上一次下载的旧包（安装后仍是旧版本）。 */
      const apkPath = '/m/apk?v=' + encodeURIComponent(String(pick.versionName || pick.versionCode || 'latest'))
      sendJSON(res, 200, {
        available: true,
        versionName: pick.versionName,
        versionCode: pick.versionCode,
        size: pick.size,
        sha256: pick.sha256,
        builtAt: pick.builtAt,
        apkPath: apkPath,
        file: pick.file,
        source: pick.source,
      })
      return
    }
    if ((method === 'GET' || method === 'HEAD') && p === '/m/apk') {
      const local = apkInfo(url.searchParams.get('refresh') === '1')
      let remote = null
      try { remote = await remoteUpdate(local && local.versionName) } catch (e) { log('remote update check failed', String((e && e.message) || e)) }
      let filePath = local ? local.path : null
      let name = 'dsh-mobile-' + ((local && local.versionName) || 'latest') + '.apk'
      const remoteNewer = !!remote && (!local || !local.available || verNewer(remote.versionName, local.versionName))
      if (remoteNewer) {
        try {
          filePath = await ensureRemoteApk(remote)
          name = 'dsh-mobile-' + remote.versionName + '.apk'
        } catch (e) { log('remote apk failed', String((e && e.message) || e)) }
      }
      if (!filePath) { sendError(res, 404, 'apk not found', 'apk/not-found'); return }
      let apkVer = '?'
      try {
        const st0 = fs.statSync(filePath)
        const sha = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
        apkVer = String((apkInfo(true) || {}).versionName || '?')
        log('apk served', (req.socket && req.socket.remoteAddress) || '-', path.basename(filePath),
            Math.floor(st0.size / 1024) + 'KB', 'ver=' + apkVer, 'sha=' + sha.slice(0, 12), 'requested-version=' + String(url.searchParams.get('v') || '').replace(/[^0-9.]/g, '').slice(0, 30))
      } catch (e) {}
      sendFileResponse(req, res, filePath, { mime: APK_MIME, name: name, download: true })
      return
    }
    if (method === 'GET' && p === '/m/search') {
      const q = (url.searchParams.get('q') || url.searchParams.get('query') || '').trim()
      if (!q) { sendError(res, 400, 'q is required', 'invalid-query'); return }
      const limit = clamp(url.searchParams.get('limit') || 20, 1, 50)
      let items = []
      let fallback = false
      let upstreamError = null
      try {
        items = await upstreamSearch(q, limit)
        if (!items.length) { items = localSearchSessions(q, limit); fallback = true }
      } catch (e) {
        upstreamError = String((e && e.message) || e)
        log('upstream search failed', upstreamError)
        items = localSearchSessions(q, limit)
        fallback = true
      }
      sendJSON(res, 200, {
        query: q,
        items: items.slice(0, limit),
        hasMore: items.length > limit,
        fallback: fallback,
        upstreamError: upstreamError,
      })
      return
    }
    if (method === 'GET' && p === '/m/hidden') {
      const counts = childCountMap()
      const items = Array.from(sessions.values())
        .filter((s) => isHidden(s.id))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map((s) => slimSession(s, counts))
      sendJSON(res, 200, { ok: true, items: items })
      return
    }
    if (method === 'GET' && p === '/m/interactions') {
      const sidFilter = url.searchParams.get('sid') || url.searchParams.get('sessionId') || ''
      sendJSON(res, 200, {
        ok: true,
        items: interactionItems(sidFilter),
        capabilities: capabilities(),
        mux: Object.assign({}, interactions.mux),
      })
      return
    }
    const im = p.match(/^\/m\/interactions\/([^/]+)\/answer$/)
    if (im && method === 'POST') {
      await handleInteractionAnswer(req, res, im[1])
      return
    }
    if ((method === 'GET' || method === 'HEAD') && (p === '/m/file' || p === '/m/blob')) {
      await handleFile(req, res, url, p === '/m/blob')
      return
    }
  if (method === 'GET' && p === '/m/events') {
    openSSE(req, res)
    return
  }
    const streamMatch = p.match(/^\/m\/stream\/([^/]+)$/)
    if (method === 'GET' && streamMatch) {
      const sid = decodeURIComponent(streamMatch[1])
      if (!sessions.get(sid)) { sendError(res, 404, 'session not found', 'session/not-found'); return }
      openStream(req, res, sid)
      return
    }
    if (method === 'POST' && p === '/m/new') {
      const body = await readJSONBody(req, 40 * 1024 * 1024)
      const cwd = (typeof body.cwd === 'string' && body.cwd.trim()) || cfg.lastCwd || cfg.defaultCwd
      const args = { request: { cwd } }
      if (typeof body.preset === 'string' && body.preset.trim()) args.request.agentPreset = body.preset.trim()
      const created = await rpc('session/create', args)
      const id = created && created.sessionId
      if (!id) throw new UpstreamError('internal/create-failed', 'session/create returned no sessionId')
      const s = sessions.get(id) || blankSession(id)
      s.cwd = cwd
      s.present = true
      sessions.set(id, s)
      // v3：建完顺手选模型/强度（失败不影响建会话结果）
      const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
      const model = typeof body.model === 'string' ? body.model.trim() : ''
      const effort = typeof body.reasoningEffort === 'string' ? body.reasoningEffort.trim() : ''
      let selected = null
      let modelError = null
      if (provider && model) {
        try {
          selected = (await applyModelSelection(s, provider, model, effort)).selected
        } catch (e) {
          modelError = String((e && e.message) || e)
          log('new session selectModel failed', modelError)
        }
      }
      const text = typeof body.text === 'string' ? body.text : ''
      const attachments = Array.isArray(body.attachments) ? body.attachments : []
      if (text.trim() || attachments.length) await promptSession(id, { text: text, mode: body.mode, attachments: attachments })
      cfg.lastCwd = cwd
      persistConfig()
      nudgePoll(200)
      sendJSON(res, 200, {
        ok: true,
        sessionId: id,
        agentPreset: (created && created.agentPreset) || null,
        cwd: cwd,
        lastCwd: cfg.lastCwd,
        selected: selected,
        modelError: modelError,
      })
      return
    }
    const m = p.match(/^\/m\/session\/([^/]+)(?:\/(prompt|cancel|rename|model|attach|deliverables|since|pin|hide|permission|usage))?$/)
    if (m) {
      const id = decodeURIComponent(m[1])
      const action = m[2] || ''
      const s = sessions.get(id)
      if (method === 'GET' && !action) {
        if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
        const lim = clamp(url.searchParams.get('limit') || 40, 1, 200)
        const cheap = s.detailFetchedAt && Date.now() - s.detailFetchedAt < 1200 && s.messages.length >= Math.min(lim, s.messages.length)
        if (!cheap) { try { await refreshDetail(s, lim + 10) } catch (e) { log('detail refresh failed', String(e && e.message || e)) } }
        const beforeSeqRaw = url.searchParams.get('beforeSeq')
        const beforeSeq = beforeSeqRaw === null || beforeSeqRaw === '' ? null : clamp(beforeSeqRaw, 0, Number.MAX_SAFE_INTEGER)
        if (beforeSeq !== null) {
          // 分页：取比 beforeSeq 更早的一页；缓存里没有更早的且上游说还有历史时，再拉深一点
          const hasOlder = s.messages.some((x) => x.seq < beforeSeq)
          if (!hasOlder && s.hasMore && s.messages.length < 200) {
            try { await refreshDetail(s, 200) } catch (e) { log('deep detail refresh failed', String(e && e.message || e)) }
          }
          const older = s.messages.filter((x) => x.seq < beforeSeq)
          const page = older.slice(-lim)
          sendJSON(res, 200, {
            session: publicSession(s, { childCounts: childCountMap() }),
            messages: page,
            deliverables: deliverablesFor(s),
            hasMore: older.length > page.length || (!!s.hasMore && !older.length),
            cursor: lastSeqOf(s),
            oldestSeq: page.length ? page[0].seq : null,
            lastSeq: lastSeqOf(s),
          })
          return
        }
        const msgs = s.messages.slice(-lim)
        sendJSON(res, 200, {
          session: publicSession(s, { childCounts: childCountMap() }),
          messages: msgs,
          deliverables: deliverablesFor(s),
          hasMore: !!s.hasMore || s.messages.length > lim,
          cursor: lastSeqOf(s),
          oldestSeq: msgs.length ? msgs[0].seq : null,
          lastSeq: lastSeqOf(s),
        })
        return
      }
      if (method === 'GET' && action === 'since') {
        if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
        const afterSeq = clamp(url.searchParams.get('afterSeq') || 0, 0, Number.MAX_SAFE_INTEGER)
        const stale = !s.detailFetchedAt || Date.now() - s.detailFetchedAt > 1200
        if (stale) { try { await refreshDetail(s, 60) } catch (e) { log('since detail refresh failed', String(e && e.message || e)) } }
        if (s.running || !s.pendingInput) { try { await refreshSessionState(s) } catch (e) { log('since state refresh failed', String(e && e.message || e)) } }
        const msgs = s.messages.filter((x) => x.seq > afterSeq)
        const pending = needsInputKinds(s)
        sendJSON(res, 200, {
          ok: true,
          sessionId: id,
          messages: msgs,
          running: !!s.running,
          cursor: Number(s.upstreamCursor) || lastSeqOf(s),
          lastSeq: lastSeqOf(s),
          pending: pending,
          needsInput: pending.length > 0,
          queueLen: s.queueLen || 0,
          hasMore: !!s.hasMore && !msgs.length && afterSeq < (s.messages.length ? s.messages[0].seq : 0),
        })
        return
      }
      if (method === 'POST' && action === 'pin') {
        if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
        const body = await readJSONBody(req)
        const on = body.on === undefined || body.on === null ? !isPinned(id) : !!body.on
        setPin(id, on)
        sendJSON(res, 200, { ok: true, sessionId: id, pin: on })
        return
      }
      if (method === 'POST' && action === 'hide') {
        if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
        const body = await readJSONBody(req)
        const on = body.on === undefined || body.on === null ? !isHidden(id) : !!body.on
        setHidden(id, on)
        sendJSON(res, 200, { ok: true, sessionId: id, hidden: on })
        return
      }
      if (method === 'GET' && action === 'deliverables') {
        if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
        if (!s.detailUpdatedAt) { try { await refreshDetail(s, 60) } catch (e) { log('detail refresh failed', String(e && e.message || e)) } }
        sendJSON(res, 200, { ok: true, sessionId: id, items: deliverablesFor(s) })
        return
      }
      if (method === 'POST' && action === 'prompt') {
        // 附件可能以 dataBase64 内联（≤16MB 原始字节），body 上限放宽
        const body = await readJSONBody(req, 40 * 1024 * 1024)
        const text = typeof body.text === 'string' ? body.text : ''
        const attachments = Array.isArray(body.attachments) ? body.attachments : []
        if (!text.trim() && !attachments.length) { sendError(res, 400, 'text or attachments is required', 'invalid-text'); return }
        const sent = await promptSession(id, { text: text, mode: body.mode, attachments: attachments })
        nudgePoll(200)
        sendJSON(res, 200, { ok: true, sessionId: id, accepted: sent.accepted })
        return
      }
    if (method === 'POST' && action === 'cancel') {
      await rpc('session/cancel', { request: { sessionId: id } })
      nudgePoll(200)
      sendJSON(res, 200, { ok: true, sessionId: id })
      return
    }
    if (method === 'POST' && action === 'model') {
      await handleSelectModel(req, res, id, s)
      return
    }
    if (method === 'POST' && action === 'attach') {
      await handleAttach(req, res, id)
      return
    }
    // v4：会话访问权限（上游 permissionPresets/set，只对 live 会话有效）
    if (method === 'POST' && action === 'permission') {
      if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
      const body = await readJSONBody(req)
      const preset = typeof body.preset === 'string' ? body.preset.trim()
        : (typeof body.value === 'string' ? body.value.trim() : '')
      if (!preset) { sendError(res, 400, 'preset is required', 'invalid-preset'); return }
      let value = null
      try {
        value = await rpc('permissionPresets/set', { request: { sessionId: id, preset: preset } }, { timeoutMs: 10000, retry: false })
      } catch (e) {
        const code = String((e && e.code) || '')
        // 非 live 会话 / 未知 preset 都是 gateway/bad-request：归一成 400，别当成上游故障
        if (code === 'gateway/bad-request') {
          sendError(res, 400, String((e && e.message) || 'cannot set permission'), code)
          return
        }
        throw e
      }
      const cur = value && typeof value.currentValue === 'string' && value.currentValue ? value.currentValue : preset
      // 立刻反映到 /m/state：直接改缓存对象 + 触发增量
      s.permission = cur
      stateDirty = true
      nudgePoll(150)
      sendJSON(res, 200, { ok: true, sessionId: id, currentValue: cur })
      return
    }
    // v4：用量与缓存（上游 session/projections）
    if (method === 'GET' && action === 'usage') {
      if (!s) { sendError(res, 404, 'session not found', 'session/not-found'); return }
      let value = null
      let upstreamError = null
      try {
        value = await rpc('session/projections', { request: { sessionId: id } }, { timeoutMs: 10000, retry: false })
      } catch (e) {
        upstreamError = String((e && e.message) || e)
        log('usage projections failed', id, upstreamError)
      }
      if (!value) {
        sendError(res, 502, upstreamError || 'usage unavailable', 'upstream/projections-failed')
        return
      }
      const values = value && typeof value.values === 'object' ? value.values : null
      // 顺手刷新权限档位（/m/state 与本接口保持一致）
      if (values && values.permissions && typeof values.permissions.currentValue === 'string' && values.permissions.currentValue) {
        s.permission = values.permissions.currentValue
        stateDirty = true
      }
      const usage = usageFromProjections(values)
      sendJSON(res, 200, usage)
      return
    }
      if (method === 'POST' && action === 'rename') {
      const body = await readJSONBody(req)
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      if (!title) { sendError(res, 400, 'title is required', 'invalid-title'); return }
      await rpc('session/rename', { request: { sessionId: id, title } })
      if (s) { s.projTitle = title; stateDirty = true; scheduleSaveState() }
      nudgePoll(200)
      sendJSON(res, 200, { ok: true, sessionId: id, title })
      return
    }
    sendError(res, 405, 'method not allowed', 'method_not_allowed')
    return
  }
  sendError(res, 404, 'unknown endpoint ' + p, 'not_found')
}

// v2：支持附件。上游 content[] 只能 text / 内联 image / 文件 receiptId 三种，
// 所以图片统一翻译成内联 base64（receiptId → 用 staged 缓存取回原始字节）。
async function promptSession(id, body) {
  const text = typeof body.text === 'string' ? body.text : ''
  const mode = body.mode === 'steer' ? 'steer' : 'queue'
  const atts = Array.isArray(body.attachments) ? body.attachments : []
  const content = []
  if (text.trim()) content.push({ type: 'text', text: String(text) })
  for (const a of atts) {
    if (!a || typeof a !== 'object') continue
    const kind = a.kind === 'image' ? 'image' : 'file'
    const receiptId = typeof a.receiptId === 'string' ? a.receiptId.trim() : ''
    const dataBase64 = typeof a.dataBase64 === 'string' ? a.dataBase64 : ''
    const mediaType = typeof a.mediaType === 'string' ? a.mediaType.trim() : ''
    const name = typeof a.name === 'string' ? a.name.trim() : ''
    if (kind === 'file') {
      if (receiptId) { content.push({ type: 'file', receiptId: receiptId }); continue }
      if (!dataBase64) throw new UpstreamError('gateway/input-invalid', 'file attachment requires receiptId or dataBase64')
      const buf = Buffer.from(stripDataUrl(dataBase64), 'base64')
      if (!buf.length) throw new UpstreamError('gateway/input-invalid', 'attachment dataBase64 is empty')
      if (buf.length > ATTACH_MAX_BYTES) throw new UpstreamError('attachment/too-large', 'attachment too large (max 16MB)')
      const up = await uploadAttachment(id, buf, name || 'file', mediaType, 'file')
      content.push({ type: 'file', receiptId: up.receiptId })
      continue
    }
    let data = ''
    let mt = mediaType
    let nm = name
    if (receiptId) {
      const st = stagedUploads.get(receiptId)
      if (!st) throw new UpstreamError('gateway/input-invalid', 'image receiptId is not staged by this bridge; re-upload via /m/session/<id>/attach')
      data = st.buf.toString('base64')
      mt = mt || st.mediaType || 'image/png'
      nm = nm || st.name || ''
    } else if (dataBase64) {
      data = stripDataUrl(dataBase64)
    }
    if (!data) throw new UpstreamError('gateway/input-invalid', 'image attachment requires dataBase64 or a staged receiptId')
    const part = { type: 'image', mediaType: mt || 'image/png', data: data }
    if (nm) part.name = nm
    content.push(part)
  }
  if (!content.length) throw new UpstreamError('gateway/input-invalid', 'text or attachments is required')
  const value = await rpc('session/prompt', {
    request: {
      requestId: crypto.randomUUID(),
      sessionId: id,
      mode: mode,
      content: content,
      clientTimeZone: cfg.clientTimeZone,
    },
  })
  return { accepted: !!(value && value.accepted), contentLength: content.length }
}

const server = http.createServer(async (req, res) => {
  const method = (req.method || 'GET').toUpperCase()
  let url
  try { url = new URL(req.url || '/', 'http://localhost') } catch { sendError(res, 400, 'bad url', 'bad-url'); return }
  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders({ 'Content-Length': 0 }))
    res.end()
    return
  }
  const p = url.pathname
  try {
    if (p.startsWith('/m/')) {
      if (!(p === '/m/health' && method === 'GET')) {
        const ip = clientIp(req)
        const banMs = authBanRemainingMs(ip)
        if (banMs > 0) {
          res.setHeader('Retry-After', String(Math.ceil(banMs / 1000)))
          sendError(res, 429, `尝试次数过多，请 ${Math.ceil(banMs / 60000)} 分钟后再试`, 'rate-limited')
          return
        }
        const given = requestToken(req, url)
        if (!given || !tokenEquals(given, cfg.token)) {
          noteAuthFailure(ip)
          log('auth failed from', ip, method, p)
          sendError(res, 401, 'unauthorized', 'unauthorized')
          return
        }
        AUTH_FAIL.delete(ip)
        lastMobileAt = Date.now()
      }
      await handleApi(req, res, url, method)
      return
    }
    if (method === 'GET' || method === 'HEAD') {
      if (p === '/' || p === '/index.html' || p === '/app' || p === '/app/') {
        serveStatic(res, 'index.html')
        return
      }
      if (p.startsWith('/app/')) {
        serveStatic(res, p.slice(5))
        return
      }
      serveStatic(res, p)
      return
    }
    sendError(res, 404, 'not found', 'not_found')
  } catch (e) {
    const code = (e && e.code) || 'internal/error'
    const msg = String((e && e.message) || e)
    log('request failed', method, p, code, msg)
    const status = code === 'session/not-found' ? 404
      : (code === 'gateway/input-invalid' || code === 'invalid-body' || code === 'invalid-attachment' ? 400
      : (code === 'session/conflict' ? 409
      : (code === 'attachment/too-large' || /body too large/i.test(msg) ? 413 : 502)))
    sendError(res, status, msg, code)
  }
})

server.on('clientError', (err, socket) => { try { socket.destroy() } catch {} })

server.listen(cfg.port, cfg.host, () => {
  log('dsh-bridge ' + BRIDGE_VERSION + ' listening on http://' + cfg.host + ':' + cfg.port)
  log('upstream', cfg.dshUrl, '| poll', cfg.pollSeconds + 's', '| defaultCwd', cfg.defaultCwd)
  log('mobile token', cfg.token)
    loadStateFile()
    muxConnect(false).catch((e) => log('mux connect failed', String(e && e.message || e)))
    loadModelCatalog().catch((e) => log('model catalog prefetch failed', String(e && e.message || e)))
    pollOnce().catch((e) => log('initial poll failed', String(e && e.message || e)))
  pollLoop().catch((e) => log('poll loop crashed', String(e && e.message || e)))
})

function shutdown(sig) {
  log('shutting down', sig)
  for (const c of Array.from(sseClients)) { try { c.res.end() } catch {} }
  try { scheduleSaveState() } catch {}
  setTimeout(() => process.exit(0), 200)
  server.close(() => process.exit(0))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
process.on('unhandledRejection', (e) => log('unhandledRejection', String((e && e.message) || e)))
process.on('uncaughtException', (e) => log('uncaughtException', String((e && e.stack) || e)))
