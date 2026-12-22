/* DSH 手机端 Web UI v3 —— 原生 JS 单页应用
 * 无框架 / 无构建 / 无 CDN，完全离线运行在 Android WebView 里。
 * 契约：docs/CONTRACT.md（v1）+ CONTRACT-v2.md（v2）+ CONTRACT-v3.md（v3，第七节 UI）。
 * 通道策略：优先 window.DshHost.httpRequest（原生，无 CORS/混合内容问题），
 *           浏览器调试（无 DshHost）时走 fetch；DshHost 新方法一律先 typeof 检测。
 * v3 首页：置顶 / 需要你处理 / 进行中 / 有新回复 / 今天 / 昨天 / 近 7 天 / 更早 八分区，
 *          状态竖条配色、运行计时、服务端搜索高亮、长按动作面板、聊天页 SSE 准实时。
 * v1.5：① 自定义主题色（设置页「外观」，预设色板 + 取色器，派生 CSS 变量全站生效，
 *          持久化到 config.themeColor，并同步 DshHost.setStatusBarColor）；
 *       ② 在线更新（启动 + 每 6 小时 GET /m/version，顶部可关闭横幅，「暂不」24 小时静音，
 *          应用内 installApk 下载安装，老 bridge / 老 APK / 浏览器全部安全降级）。
 * v1.7：白天/夜间模式 —— 设置页「外观」加主题模式三选一（跟随系统 / 浅色 / 深色），
 *       首屏 render 之前写 <html data-theme>（配合 index.html 头部内联兜底不闪色）；
 *       跟随系统走 matchMedia + 原生 window.onHostUiMode + getAppInfo().darkMode 兜底；
 *       切模式 / 切主题色调 DshHost.setUiMode(isDark, accentHex)，老 APK 退回 setStatusBarColor；
 *       浅色下主题色派生的 accent-2 / 按钮文字按对比度自动加深或换深字。
 */
(function () {
  'use strict';

  var APP_VERSION = '1.7.4';
  var W = (typeof window !== 'undefined') ? window : {};
  var HOST = W.DshHost || null;
  var CONFIG_KEY = 'dshm.config.v1';
  var CACHE_KEY = 'dshm.cache.v1';
  var READ_KEY = 'dshm.read.v1';
  var DEFAULT_SERVER = 'http://192.168.2.240:18765';
  /* 主题色（v1.5）：默认蓝 + 七个预设；真正生效的派生色由 accentVars() 计算 */
  var ACCENT_DEFAULT = '#4f8cff';
  var ACCENT_PRESETS = [
    { hex: '#4f8cff', name: '蓝' },
    { hex: '#12b8a6', name: '青' },
    { hex: '#7c5cff', name: '紫' },
    { hex: '#ff5c8a', name: '粉' },
    { hex: '#ff8a3d', name: '橙' },
    { hex: '#3ddc97', name: '绿' },
    { hex: '#ffb648', name: '金' }
  ];
  var HEX_RE = /^#[0-9a-fA-F]{6}$/;
  var INK_LIGHT = '#ffffff';
  var INK_DARK = '#0b0e13';
  /* v1.7 主题模式（外观分组里的三选一）与两种页面底色的 meta theme-color */
  var THEME_MODES = [
    { id: 'system', name: '跟随系统' },
    { id: 'light', name: '浅色' },
    { id: 'dark', name: '深色' }
  ];
  var THEME_BG = { dark: '#0f1115', light: '#f5f6f8' };
  var LIGHT_BG_HEX = '#f5f6f8';   /* 与 style.css 浅色 --bg 一致，用于对比度校验 */
  var LIGHT_CARD_HEX = '#ffffff'; /* 与 style.css 浅色 --card 一致：chip / 链接文字落在白卡上 */
  /* 在线更新（v1.5）：检查频率 / 暂不静音时长 / localStorage 键 */
  var UPD_CHECK_KEY = 'dshm.updcheck.v1';
  var UPD_DISMISS_KEY = 'dshm.upddismiss.v1';
  var UPD_CHECK_MS = 6 * 60 * 60 * 1000;
  var UPD_TICK_MS = 10 * 60 * 1000;
  var UPD_DISMISS_MS = 24 * 60 * 60 * 1000;
  var DEFAULT_CONFIG = {
    serverUrl: DEFAULT_SERVER,
    token: '',
    notifyEnabled: false,
    pollSeconds: 3,
    theme: 'dark',
    themeColor: ACCENT_DEFAULT,
    themeMode: 'system',
    showSubagents: false
  };
  var MODELS_TTL = 5 * 60 * 1000;         /* 模型目录缓存 5 分钟 */
  var MAX_FILE_BYTES = 12 * 1024 * 1024;  /* 单个附件上限 12MB */
  var IMG_MAX_EDGE = 1600;                /* 图片长边压到 1600px */
  var IMG_QUALITY = 0.85;
  var TEXT_PREVIEW_BYTES = 200 * 1024;
  var bootTime = Date.now();

  var FENCE_RE = new RegExp('\\x60\\x60\\x60([a-zA-Z0-9_+\\-]*)\\n?([\\s\\S]*?)\\x60\\x60\\x60', 'g');
  var INLINE_RE = new RegExp('\\x60([^\\x60\\n]+)\\x60', 'g');

  /* ================================================================== *
   * 1. 基础工具
   * ================================================================== */

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function parseJson(text) {
    if (text == null) return null;
    if (typeof text !== 'string') return text;
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function truncate(s, n) {
    s = String(s == null ? '' : s);
    return s.length > n ? s.slice(0, n) + '\u2026' : s;
  }

  /* 占用字节（UTF-8 近似）——决定文本预览是否截断 */
  function utf8Bytes(s) {
    s = String(s == null ? '' : s);
    var n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function sliceByBytes(s, maxBytes) {
    s = String(s == null ? '' : s);
    if (utf8Bytes(s) <= maxBytes) return { text: s, clipped: false };
    var lo = 0, hi = s.length;
    while (lo < hi) {
      var mid = Math.floor((lo + hi + 1) / 2);
      if (utf8Bytes(s.slice(0, mid)) <= maxBytes) lo = mid; else hi = mid - 1;
    }
    return { text: s.slice(0, lo), clipped: true };
  }

  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(n < 102400 ? 1 : 0) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(1) + ' GB';
  }

  /* 8.9M tokens 这种紧凑写法 */
  function fmtTokens(n) {
    n = Number(n) || 0;
    if (n < 1000) return String(n);
    if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k';
    return (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + 'M';
  }

  function fmtDuration(ms) {
    var s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60);
    var r = s % 60;
    if (m < 60) return m + 'm' + (r ? pad2(r) + 's' : '');
    return Math.floor(m / 60) + 'h' + pad2(m % 60) + 'm';
  }

  /* 系统注入的 <system-reminder> 用户消息不显示 */
  function isSystemReminder(text) {
    return String(text == null ? '' : text).replace(/^\s+/, '').indexOf('<system-reminder>') === 0;
  }

  /* bridge 已过滤大部分注入；前端再兜一层（source.kind 白名单之外的来源） */
  var HIDDEN_SOURCES = { 'time-context': 1, 'tool-jobs': 1, 'runtime-context': 1, 'skill-catalog': 1 };

  function isHiddenSource(m) {
    var src = m && m.source;
    if (!src) return false;
    var kind = typeof src === 'string' ? src : src.kind;
    return !!(kind && HIDDEN_SOURCES[kind]);
  }

  function visibleMessages(list) {
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var m = list[i];
      if (!m) continue;
      if (m.role !== 'assistant' && isSystemReminder(m.text)) continue;
      if (isHiddenSource(m)) continue;
      out.push(m);
    }
    return out;
  }

  function closest(el, sel) {
    while (el && el.nodeType === 1) {
      if (el.matches && el.matches(sel)) return el;
      el = el.parentElement;
    }
    return null;
  }

  function storage() {
    try { return W.localStorage || null; } catch (e) { return null; }
  }

  function ApiError(message, status) {
    this.name = 'ApiError';
    this.message = message;
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype || {});
  ApiError.prototype.constructor = ApiError;

  function isApiError(e) { return !!e && e.name === 'ApiError'; }

  /* DshHost 新方法可能不存在：统一用这个探测，避免在老 APK 里抛错 */
  function hostHas(name) {
    return !!(HOST && typeof HOST[name] === 'function');
  }

  function haptic(ms) {
    if (hostHas('vibrate')) {
      try { HOST.vibrate(); return; } catch (e) { /* 回退 */ }
    }
    if (typeof navigator !== 'undefined' && navigator && navigator.vibrate) {
      try { navigator.vibrate(ms || 10); } catch (e) { /* 忽略 */ }
    }
  }

  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      if (ta.setSelectionRange) { try { ta.setSelectionRange(0, text.length); } catch (e) { /* 忽略 */ } }
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }

  function copyText(text) {
    text = String(text == null ? '' : text);
    if (!text) return Promise.resolve(false);
    if (hostHas('copy')) {
      try { HOST.copy(text); return Promise.resolve(true); } catch (e) { /* 回退 */ }
    }
    if (typeof navigator !== 'undefined' && navigator && navigator.clipboard && navigator.clipboard.writeText) {
      try {
        return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
      } catch (e) { /* 回退 */ }
    }
    return Promise.resolve(fallbackCopy(text));
  }

  /* ================================================================== *
   * 2. 纯函数：Markdown 子集 / 相对时间 / 配对串
   * ================================================================== */

  /* ---------- 表格 / 制表符块（v1.2：修 Markdown 表格错乱） ---------- */
  var TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;

  /* 拆一行表格：跳过行内代码里的竖线 */
  function splitTableRow(line) {
    var t = String(line == null ? '' : line).trim();
    if (t.charAt(0) === '|') t = t.slice(1);
    if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
    var out = [], buf = '', inCode = false;
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i);
      if (ch === '`') { inCode = !inCode; buf += ch; continue; }
      if (ch === '|' && !inCode) { out.push(buf.trim()); buf = ''; continue; }
      buf += ch;
    }
    out.push(buf.trim());
    return out;
  }

  function tableAligns(sepLine) {
    return splitTableRow(sepLine).map(function (c) {
      var left = c.charAt(0) === ':', right = c.charAt(c.length - 1) === ':';
      if (left && right) return 'center';
      if (right) return 'right';
      return 'left';
    });
  }

  function tableCellHtml(text) {
    var t = esc(String(text == null ? '' : text));
    t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
      return '<a href="' + url + '" data-ext="1">' + label + '</a>';
    });
    return t;
  }

  function tableHtml(rows, aligns) {
    if (!rows.length) return '';
    var head = rows[0];
    var h = '<div class="md-table"><table><thead><tr>';
    head.forEach(function (cell, idx) {
      h += '<th class="al-' + (aligns[idx] || 'left') + '">' + tableCellHtml(cell) + '</th>';
    });
    h += '</tr></thead><tbody>';
    rows.slice(1).forEach(function (row) {
      var any = false;
      row.forEach(function (c) { if (c) any = true; });
      if (!any) return;
      h += '<tr>';
      head.forEach(function (_, idx) {
        h += '<td class="al-' + (aligns[idx] || 'left') + '">' + tableCellHtml(row[idx] || '') + '</td>';
      });
      h += '</tr>';
    });
    return h + '</tbody></table></div>';
  }

  /* 从第 i 行起是不是一张表；返回占用的行数（0 = 不是） */
  function tableSpanAt(lines, i) {
    if (i + 1 >= lines.length) return 0;
    if (String(lines[i]).indexOf('|') < 0) return 0;
    if (!TABLE_SEP_RE.test(String(lines[i + 1]))) return 0;
    if (splitTableRow(lines[i]).length !== splitTableRow(lines[i + 1]).length) return 0;
    var j = i + 2;
    while (j < lines.length && String(lines[j]).trim() !== '' && String(lines[j]).indexOf('|') >= 0) j++;
    return j - i;
  }

  function mdToHtml(src) {
    var s = String(src == null ? '' : src);
    var blocks = [];
    s = s.replace(FENCE_RE, function (m, lang, code) {
      blocks.push('<pre class="code"><code>' + esc(code.replace(/\n+$/, '')) + '</code></pre>');
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    });
    // 表格与制表符块先抽成占位 HTML：否则 esc() 与 \n→<br> 会把对齐打散
    var lines = s.split('\n');
    var kept = [];
    for (var i = 0; i < lines.length; i++) {
      var span = tableSpanAt(lines, i);
      if (span) {
        var rows = [];
        for (var k = 0; k < span; k++) {
          if (k === 1) continue; /* 分隔行 */
          rows.push(splitTableRow(lines[i + k]));
        }
        blocks.push(tableHtml(rows, tableAligns(lines[i + 1])));
        kept.push('\u0000B' + (blocks.length - 1) + '\u0000');
        i += span - 1;
        continue;
      }
      if (String(lines[i]).indexOf('\t') >= 0) {
        var j = i;
        while (j < lines.length && String(lines[j]).indexOf('\t') >= 0) j++;
        blocks.push('<pre class="tsv">' + esc(lines.slice(i, j).join('\n')) + '</pre>');
        kept.push('\u0000B' + (blocks.length - 1) + '\u0000');
        i = j - 1;
        continue;
      }
      kept.push(lines[i]);
    }
    s = esc(kept.join('\n'));
    var inline = [];
    s = s.replace(INLINE_RE, function (m, code) {
      inline.push('<code>' + code + '</code>');
      return '\u0000I' + (inline.length - 1) + '\u0000';
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, text, url) {
      return '<a href="' + url + '" data-ext="1">' + text + '</a>';
    });
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<\)"]+)/g, function (m, pre, url) {
      return pre + '<a href="' + url + '" data-ext="1">' + url + '</a>';
    });
    s = s.replace(/\n/g, '<br>');
    s = s.replace(/\u0000I(\d+)\u0000/g, function (m, i) { return inline[+i]; });
    s = s.replace(/\u0000B(\d+)\u0000/g, function (m, i) { return blocks[+i]; });
    return s;
  }

  /* 把 Markdown/HTML 压成单行纯文本：列表预览、通知正文、复制回退共用 */
  function plainPreview(text, maxLen) {
    var raw = String(text == null ? '' : text);
    var s = raw.length > 4000 ? raw.slice(0, 4000) : raw;
    s = s.replace(FENCE_RE, ' ');
    s = s.replace(INLINE_RE, '$1');
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
    s = s.replace(/^[ \t]*[>#]+[ \t]*/gm, ' ');
    s = s.replace(/^[ \t]*[-*+][ \t]+/gm, ' ');
    s = s.replace(/^[ \t]*\d+\.[ \t]+/gm, ' ');
    s = s.replace(/\*\*|__|~~|\*/g, '');
    s = s.replace(/#{1,6}[ \t]/g, ' ');
    s = s.replace(/[|]/g, ' ');
    s = s.replace(/<[^>\n]{1,160}>/g, ' ');
    s = s.replace(/\x60+/g, ' ');
    s = s.replace(/\s+/g, ' ').trim();
    if (maxLen && s.length > maxLen) s = s.slice(0, maxLen) + '\u2026';
    return s;
  }

  function sameDay(a, b) {
    var x = new Date(a), y = new Date(b);
    return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
  }

  function fmtClock(ts) {
    var d = new Date(ts || 0);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtDate(ts) {
    var d = new Date(ts || 0), now = new Date();
    var md = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    return d.getFullYear() === now.getFullYear() ? md : (d.getFullYear() + '-' + md);
  }

  function dayLabel(ts) {
    var d = new Date(ts || 0), n = new Date();
    var d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var n0 = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    var diff = Math.round((n0 - d0) / 86400000);
    if (diff === 0) return '今天';
    if (diff === 1) return '昨天';
    if (diff > 1 && diff < 7) return diff + ' 天前';
    return fmtDate(ts);
  }

  function fmtRelative(ts, now) {
    if (!ts) return '';
    now = now || Date.now();
    var diff = now - ts;
    if (diff < 0) diff = 0;
    var sec = Math.floor(diff / 1000);
    if (sec < 60) return '刚刚';
    var min = Math.floor(sec / 60);
    if (min < 60 && sameDay(ts, now)) return min + ' 分钟前';
    var hour = Math.floor(min / 60);
    if (hour < 24 && sameDay(ts, now)) return hour + ' 小时前';
    var label = dayLabel(ts);
    if (label === '今天') return hour + ' 小时前';
    if (label === '昨天') return '昨天 ' + fmtClock(ts);
    if (/天前$/.test(label)) return label;
    return label + ' ' + fmtClock(ts);
  }

  function timeSep(ts) { return dayLabel(ts) + ' ' + fmtClock(ts); }

  function normalizeBaseUrl(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return '';
    s = s.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
    return s;
  }

  function parsePair(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return null;
    var nl = s.indexOf('\n');
    if (nl >= 0) s = s.slice(0, nl).trim();
    if (!/^dshm:\/\//i.test(s)) {
      if (/^https?:\/\//i.test(s)) return { serverUrl: normalizeBaseUrl(s), token: '' };
      if (s.indexOf('url=') >= 0 || s.indexOf('token=') >= 0) s = 'dshm://pair?' + s.replace(/^\?/, '');
      else return null;
    }
    var qi = s.indexOf('?');
    if (qi < 0) return null;
    var q = s.slice(qi + 1);
    var hi = q.indexOf('#');
    if (hi >= 0) q = q.slice(0, hi);
    var params = {};
    if (typeof URLSearchParams === 'function') {
      try {
        var sp = new URLSearchParams(q);
        sp.forEach(function (v, k) { params[k] = v; });
      } catch (e) { params = {}; }
    }
    if (!params.url) {
      q.split('&').forEach(function (kv) {
        var i = kv.indexOf('=');
        if (i < 0) return;
        var k = kv.slice(0, i);
        var v = kv.slice(i + 1);
        try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) { v = v; }
        params[k] = v;
      });
    }
    var url = params.url || params.server || params.u || '';
    var token = params.token || params.t || params.auth || '';
    if (!url) return null;
    return { serverUrl: normalizeBaseUrl(url), token: token };
  }

  /* ================================================================== *
   * 3. 全局状态
   * ================================================================== */

  function newChat() {
    return {
      sessionId: '',
      session: null,
      messages: [],
      pending: [],
      files: [],            /* 待发送的附件（上传中/已上传） */
      deliverables: [],
      hasMore: false,
      limit: 40,
      loading: false,
      loadingMore: false,
      sending: false,
      steer: false,          /* true=插话（steer），false=排队（queue） */
      error: null,
      draft: '',
      scrollPinned: true,
      adjustScroll: null,
      lastSig: '',
      reqSeq: 0,
      runStartAt: 0,
      cursor: 0,
      lastSeq: 0,
      stream: null
    };
  }

  var S = {
    config: null,
    route: 'boot',
    params: {},
    sessions: [],
    groupMode: 'workspace',   /* workspace=按工作区，time=按状态时间 */
    wsOpen: {},
    search: '',
    serverTime: 0,
    listSig: '',
    listLoading: false,
    health: { state: 'unknown', bridge: '', dsh: null, checkedAt: 0, channel: 'host' },
    banner: null,
    toast: null,
    modal: null,
    chat: newChat(),
    meta: { defaultCwd: '', recentCwds: [], bridgeVersion: '', uptimeSec: 0, loaded: false, loading: false },
    form: { newText: '', newCwd: '', creating: false, pairOpen: false, pairText: '' },
    sse: null,
    sseState: 'off',
    sseTries: 0,
    connTesting: false,
    appInfo: {},
    reads: {},
    readsSeeded: false,
    /* v2 */
    subOpen: {},           /* 父会话 -> 是否展开子会话（未设置时跟随 showSubagents） */
    fold: {},              /* 消息折叠状态：key = <msgId>:r|t */
    models: { loaded: false, loading: false, at: 0, groups: [], def: null, failures: [], unsupported: false, promise: null },
    pick: { provider: '', model: '', effort: '', busy: false },
    view: null,            /* 成果文件预览：{title,kind,src,text,loading,clipped} */
    /* v3 */
    srch: { results: null, q: '', loading: false, seq: 0, fallback: false, timer: null, err: '' },
    v3: { pin: false, hide: false, since: false, needsArr: false },
    hiddenList: { loaded: false, loading: false, items: [], err: '' },
    upd: { loaded: false, checking: false, info: null, installing: false, requestId: '', err: '', progress: null, done: false },
    /* v1.5 */
    theme: null,           /* {hex, vars, info}：当前主题色推导结果 */
    themeErr: '',          /* 自定义 hex 的校验错误文案 */
    /* v1.7 主题模式：mode=设置值，theme=实际渲染的 dark/light，how=深浅信号来源 */
    ui: { mode: 'system', theme: 'dark', dark: true, hostDark: null, mq: null, mqBound: false, how: 'default' },
    updTimer: 0,           /* 6 小时检查的定时器 */
    caps: null,
    runStart: {},
    actSheet: null,        /* 长按动作面板的会话 id */
    /* v1.6 访问权限 / 用量（CONTRACT-v4 第一、二节） */
    perm: { loaded: false, loading: false, options: [], defaultPreset: '', current: {}, unsupported: false, promise: null, busy: false, err: '' },
    usage: { loaded: false, loading: false, data: null, err: '', unsupported: false }
  };

  /* ================================================================== *
   * 4. 配置读写（DshHost 优先，localStorage 兜底）
   * ================================================================== */

  function loadConfig() {
    var rawHost = null;
    var rawLocal = null;
    if (hostHas('getConfig')) {
      try { rawHost = HOST.getConfig(); } catch (e) { rawHost = null; }
    }
    try {
      var st0 = storage();
      if (st0) rawLocal = st0.getItem(CONFIG_KEY);
    } catch (e) { rawLocal = null; }
    var cfg = parseJson(rawHost) || {};
    var localCfg = parseJson(rawLocal) || {};
    /* 老 APK 的 DshHost.getConfig() 只回白名单字段（serverUrl/token/notify/poll/theme），
       会把 themeColor / themeMode / showSubagents 丢掉 —— 用 localStorage 里那份补齐，
       保证换版本、重启都不会掉主题色。 */
    var lk;
    for (lk in localCfg) {
      if (!Object.prototype.hasOwnProperty.call(localCfg, lk)) continue;
      if (localCfg[lk] === undefined || localCfg[lk] === null) continue;
      if (cfg[lk] === undefined || cfg[lk] === null) cfg[lk] = localCfg[lk];
    }
    if (!rawHost && !rawLocal) cfg = {};
    var out = {};
    var k;
    for (k in DEFAULT_CONFIG) {
      if (Object.prototype.hasOwnProperty.call(DEFAULT_CONFIG, k)) out[k] = DEFAULT_CONFIG[k];
    }
    for (k in cfg) {
      if (Object.prototype.hasOwnProperty.call(cfg, k) && cfg[k] !== undefined && cfg[k] !== null) out[k] = cfg[k];
    }
    out.pollSeconds = Math.max(2, Math.min(60, Number(out.pollSeconds) || 3));
    out.serverUrl = String(out.serverUrl || '').trim();
    out.token = String(out.token || '').trim();
    out.showSubagents = !!out.showSubagents;
    /* 主题色：非法值（手改配置 / 老版本）一律回落默认蓝 */
    out.themeColor = normHex(out.themeColor) || ACCENT_DEFAULT;
    out.themeMode = normThemeMode(out.themeMode);
    return out;
  }

  function persistConfig() {
    var json = JSON.stringify(S.config);
    if (hostHas('saveConfig')) {
      try { HOST.saveConfig(json); } catch (e) { /* 原生失败时仍写 localStorage */ }
    }
    var st = storage();
    if (st) { try { st.setItem(CONFIG_KEY, json); } catch (e) { /* 忽略 */ } }
  }

  function getAppInfo() {
    if (hostHas('getAppInfo')) {
      try { return parseJson(HOST.getAppInfo()) || {}; } catch (e) { return {}; }
    }
    return {};
  }

  /* v3 APK：DshHost.getVersionInfo() 返回 JSON 字符串
   * {versionName, versionCode, packageName, sdkInt, canInstallPackages, apkProviderAuthority}
   * 与 getAppInfo() 合并（getVersionInfo 优先），老 APK 没有这个方法也不报错。 */
  function versionInfoOf() {
    var out = {};
    var app = S.appInfo || {};
    var k;
    for (k in app) { if (Object.prototype.hasOwnProperty.call(app, k)) out[k] = app[k]; }
    if (hostHas('getVersionInfo')) {
      try {
        var v = parseJson(HOST.getVersionInfo()) || {};
        for (k in v) { if (Object.prototype.hasOwnProperty.call(v, k)) out[k] = v[k]; }
      } catch (e) { /* 老 APK：忽略 */ }
    }
    return out;
  }

  /* ================================================================== *
   * 4.5 主题色（v1.5）：由选中的 hex 计算 CSS 变量并写入 <html style>
   *  style.css 只在 :root 里保留默认值，其余地方全部引用变量。
   * ================================================================== */

  function normHex(v) {
    var s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s) return '';
    if (s.charAt(0) !== '#') s = '#' + s;
    return HEX_RE.test(s) ? s : '';
  }

  function hexToRgb(hex) {
    var h = normHex(hex);
    if (!h) return null;
    return {
      r: parseInt(h.substr(1, 2), 16),
      g: parseInt(h.substr(3, 2), 16),
      b: parseInt(h.substr(5, 2), 16)
    };
  }

  function channelHex(n) {
    var v = Math.max(0, Math.min(255, Math.round(Number(n) || 0)));
    return (v < 16 ? '0' : '') + v.toString(16);
  }

  function rgbToHex(rgb) {
    rgb = rgb || { r: 0, g: 0, b: 0 };
    return '#' + channelHex(rgb.r) + channelHex(rgb.g) + channelHex(rgb.b);
  }

  function rgbToHsl(rgb) {
    var r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
    var max = Math.max(r, g, b), min = Math.min(r, g, b);
    var h = 0, s = 0, l = (max + min) / 2;
    var d = max - min;
    if (d) {
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
      else if (max === g) h = ((b - r) / d + 2) * 60;
      else h = ((r - g) / d + 4) * 60;
    }
    return { h: h, s: s, l: l };
  }

  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360;
    s = Math.max(0, Math.min(1, s));
    l = Math.max(0, Math.min(1, l));
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    var m = l - c / 2;
    var r = 0, g = 0, b = 0;
    if (h < 60) { r = c; g = x; }
    else if (h < 120) { r = x; g = c; }
    else if (h < 180) { g = c; b = x; }
    else if (h < 240) { g = x; b = c; }
    else if (h < 300) { r = x; b = c; }
    else { r = c; b = x; }
    return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
  }

  /* 派生色：只改 HSL 的亮度（色相不变）→ 同一主题的亮一档 / 暗一档 */
  function shiftAccent(hex, dL, sMul) {
    var hsl = rgbToHsl(hexToRgb(hex) || hexToRgb(ACCENT_DEFAULT));
    var l = Math.max(0.05, Math.min(0.92, hsl.l + dL));
    var s = Math.max(0, Math.min(1, hsl.s * (sMul == null ? 1 : sMul)));
    return rgbToHex(hslToRgb(hsl.h, s, l));
  }

  function channelLum(c) {
    var v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  }

  function relLuminance(rgb) {
    rgb = rgb || { r: 0, g: 0, b: 0 };
    return 0.2126 * channelLum(rgb.r) + 0.7152 * channelLum(rgb.g) + 0.0722 * channelLum(rgb.b);
  }

  function contrastRatio(a, b) {
    var la = relLuminance(a), lb = relLuminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  /* 把颜色沿亮度往暗处压，直到与底色对比度 ≥ target（浅色主题下压暗 accent-2 用） */
  function ensureContrast(hex, bgHex, target) {
    var bg = hexToRgb(bgHex);
    var rgb = hexToRgb(hex);
    if (!bg || !rgb) return hex;
    var hsl = rgbToHsl(rgb);
    var l = hsl.l;
    var guard = 0;
    while (contrastRatio(rgb, bg) < target && l > 0.02 && guard++ < 40) {
      l = Math.max(0.02, l - 0.03);
      rgb = hslToRgb(hsl.h, hsl.s, l);
    }
    return rgbToHex(rgb);
  }

  /* 把半透明色压在底色上，得到一个实色（用于校验 chip 那种 12%~18% 同色淡底） */
  function blendHex(hex, alpha, bgHex) {
    var a = Math.max(0, Math.min(1, Number(alpha) || 0));
    var fg = hexToRgb(hex) || hexToRgb(ACCENT_DEFAULT);
    var bg = hexToRgb(bgHex) || hexToRgb(LIGHT_CARD_HEX);
    return rgbToHex({
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a)
    });
  }

  /* 主色上的文字：按相对亮度算出的对比度选白字 / 深字。
     白字对比度 ≥ 3:1（大号粗体 / A11y 下限）用白字；浅色主题色（金 / 绿 / 橙 / 粉…）自动换深字，
     保证按钮文字始终可读（各预设最终对比度都 ≥ 3:1）。 */
  function pickAccentInk(rgb) {
    return contrastRatio(rgb, hexToRgb(INK_LIGHT)) >= 3 ? INK_LIGHT : INK_DARK;
  }

  function accentVars(hex, darkOverride) {
    var base = normHex(hex) || ACCENT_DEFAULT;
    /* 浅色主题下「亮一档」会看不清：accent-2 改往暗处走，并保证与浅底 ≥ 3:1 */
    var dark = (typeof darkOverride === 'boolean') ? darkOverride : (themeState().theme !== 'light');
    var rgb = hexToRgb(base);
    var ink = pickAccentInk(rgb);
    var darkInk = (ink === INK_DARK);
    /* 渐变终点：深字（浅主题色）时往亮里走，白字时往暗里走 —— 两端都不会吃掉文字对比度 */
    var deep = shiftAccent(base, darkInk ? 0.06 : (dark ? -0.14 : -0.12), darkInk ? 0.95 : 0.82);
    var accent2 = shiftAccent(base, dark ? 0.09 : -0.12);
    /* 浅色下 accent-2 是 chip / 链接 / 次按钮的文字色（11~13px）。
       最坏情况是落在「主题色 18% 淡底」的 chip 上（.chip.kids.open），
       所以按那个合成底的 4.5:1 压暗，浅底 chip / 白卡链接就都够读了。 */
    if (!dark) accent2 = ensureContrast(accent2, blendHex(base, 0.18, LIGHT_CARD_HEX), 4.5);
    var rgb2 = hexToRgb(accent2);
    var deepRgb = hexToRgb(deep);
    var wash = hexToRgb(ink);
    var inkContrast = Math.min(contrastRatio(rgb, wash), contrastRatio(deepRgb, wash));
    return {
      hex: base,
      accent: base,
      accent2: accent2,
      deep: deep,
      ink: ink,
      dark: dark,
      rgb: rgb.r + ', ' + rgb.g + ', ' + rgb.b,
      rgb2: rgb2.r + ', ' + rgb2.g + ', ' + rgb2.b,
      soft: 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', 0.12)',
      ring: 'rgba(' + rgb.r + ', ' + rgb.g + ', ' + rgb.b + ', 0.28)',
      luminance: relLuminance(rgb),
      inkContrast: inkContrast
    };
  }

  function accentCssVars(v) {
    return {
      '--accent': v.accent,
      '--accent-2': v.accent2,
      '--accent-deep': v.deep,
      '--accent-ink': v.ink,
      '--accent-rgb': v.rgb,
      '--accent-2-rgb': v.rgb2,
      '--accent-soft': v.soft,
      '--accent-ring': v.ring
    };
  }

  /* 同步原生状态栏；老 APK 没有 setStatusBarColor 时静默跳过（不报错） */
  function syncStatusBar(hex) {
    if (!hostHas('setStatusBarColor')) return false;
    try { HOST.setStatusBarColor(String(hex)); return true; } catch (e) { return false; }
  }

  /* v1.7：原生栏位同步 —— 新 APK 有 setUiMode(isDark, accentHex)，
     老 APK 退回 setStatusBarColor(主题色)（不报错，只是没有浅色状态栏效果）。 */
  function syncNativeBars(hex, theme) {
    var t = theme || themeState().theme;
    var isDark = t !== 'light';
    var accent = normHex(hex) || themeColorNow();
    if (hostHas('setUiMode')) {
      try { HOST.setUiMode(!!isDark, String(accent)); return true; } catch (e) { /* 老 APK：降级 */ }
    }
    return syncStatusBar(accent);
  }

  /* 应用主题色：boot 里在首屏 render 之前调用，不会先闪一下默认蓝 */
  function applyThemeColor(hex, opts) {
    opts = opts || {};
    var v = accentVars(hex, themeState().theme !== 'light');
    var vars = accentCssVars(v);
    var root = (typeof document !== 'undefined') ? document.documentElement : null;
    if (root && root.style && typeof root.style.setProperty === 'function') {
      for (var k in vars) {
        if (Object.prototype.hasOwnProperty.call(vars, k)) {
          try { root.style.setProperty(k, vars[k]); } catch (e) { /* 老 WebView 不支持 CSS 变量：忽略 */ }
        }
      }
    }
    S.theme = { hex: v.hex, vars: vars, info: v };
    if (opts.persist !== false && S.config) {
      S.config.themeColor = v.hex;
      if (opts.save !== false) persistConfig();
    }
    if (opts.native !== false) syncNativeBars(v.hex);
    return v;
  }

  function themeColorNow() {
    return normHex(S.config && S.config.themeColor) || ACCENT_DEFAULT;
  }

  /* 用户切换主题色：立即生效 + 持久化 + 只刷新外观分组的 DOM */
  function setThemeColor(hex, opts) {
    opts = opts || {};
    var v = normHex(hex);
    if (!v) { S.themeErr = '颜色格式应为 #RRGGBB（例如 #12b8a6）'; patchThemeErr(); return false; }
    S.themeErr = '';
    applyThemeColor(v);
    patchThemeUi();
    if (opts.notify) toast(opts.label || ('主题色已切换为 ' + v));
    return true;
  }

  function resetThemeColor() {
    S.themeErr = '';
    applyThemeColor(ACCENT_DEFAULT);
    patchThemeUi();
    toast('已恢复默认主题色');
  }

  /* 只改外观分组的局部 DOM：避免整页重渲染导致输入框失焦 / 键盘收起 */
  function patchThemeUi() {
    var cur = themeColorNow();
    var doc = (typeof document !== 'undefined') ? document : null;
    var app = doc ? doc.getElementById('app') : null;
    if (app && typeof app.querySelectorAll === 'function') {
      var sws = app.querySelectorAll('.sw');
      for (var i = 0; i < sws.length; i++) {
        var hex = normHex(sws[i].getAttribute('data-hex'));
        if (hex === cur) {
          sws[i].classList.add('on');
          sws[i].setAttribute('aria-pressed', 'true');
        } else {
          sws[i].classList.remove('on');
          sws[i].setAttribute('aria-pressed', 'false');
        }
      }
      /* v1.7：主题模式三个分段按钮的选中态 */
      var ui = themeState();
      var segs = app.querySelectorAll('[data-act="pick-theme-mode"]');
      for (var j = 0; j < segs.length; j++) {
        var on = segs[j].getAttribute('data-mode') === ui.mode;
        if (on) {
          segs[j].classList.add('on');
          segs[j].setAttribute('aria-pressed', 'true');
        } else {
          segs[j].classList.remove('on');
          segs[j].setAttribute('aria-pressed', 'false');
        }
      }
    }
    var curEl = doc ? doc.getElementById('s-theme-cur') : null;
    if (curEl) curEl.textContent = cur;
    var inkEl = doc ? doc.getElementById('s-theme-ink-note') : null;
    if (inkEl) inkEl.textContent = themeInkNote(accentVars(cur));
    var modeEl = doc ? doc.getElementById('s-theme-mode-note') : null;
    if (modeEl) modeEl.textContent = themeModeNote();
    var ci = doc ? doc.getElementById('s-theme-color') : null;
    if (ci && ci.value !== cur) ci.value = cur;
    var hi = doc ? doc.getElementById('s-theme-hex') : null;
    var ae = doc ? doc.activeElement : null;
    if (hi && hi !== ae && hi.value !== cur) hi.value = cur;
    patchThemeErr();
  }

  function patchThemeErr() {
    var doc = (typeof document !== 'undefined') ? document : null;
    if (!doc) return;
    var el = doc.getElementById('s-theme-err');
    if (el) {
      el.textContent = S.themeErr || '';
      el.hidden = !S.themeErr;
    }
    var hi = doc.getElementById('s-theme-hex');
    if (hi) {
      if (S.themeErr) hi.classList.add('bad');
      else hi.classList.remove('bad');
    }
  }

  function themeSwatchesHtml(cur) {
    var out = '<div class="sw-row" role="group" aria-label="预设主题色">';
    for (var i = 0; i < ACCENT_PRESETS.length; i++) {
      var p = ACCENT_PRESETS[i];
      var on = p.hex === cur;
      out += '<button class="sw' + (on ? ' on' : '') + '" data-act="pick-theme" data-hex="' + p.hex + '"'
        + ' style="--sw:' + p.hex + '" aria-pressed="' + (on ? 'true' : 'false') + '" aria-label="' + esc(p.name) + '">'
        + '<span class="sw-dot"></span><span class="sw-n">' + esc(p.name) + '</span></button>';
    }
    return out + '</div>';
  }

  function appearanceGroupHtml() {
    var cur = themeColorNow();
    var v = accentVars(cur);
    var inkText = v.ink === INK_LIGHT ? '白字' : '深色文字';
    return '<div class="set-group"><h2>外观</h2>'
      + '<div class="lbl app-lbl">主题模式</div>'
      + themeModeSegHtml()
      + '<div class="set-note" id="s-theme-mode-note">' + esc(themeModeNote()) + '</div>'
      + '<div class="lbl app-lbl">主题色（点一下立即生效）</div>'
      + themeSwatchesHtml(cur)
      + '<div class="set-row"><div class="set-label">自定义</div>'
      + '<input id="s-theme-color" class="color-input" type="color" value="' + cur + '" aria-label="自定义主题色">'
      + '<input id="s-theme-hex" class="hex-input' + (S.themeErr ? ' bad' : '') + '" type="text" inputmode="text"'
      + ' autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="7" placeholder="' + ACCENT_DEFAULT + '" value="' + cur + '">'
      + '</div>'
      + '<div id="s-theme-err" class="theme-err"' + (S.themeErr ? '' : ' hidden') + '>' + esc(S.themeErr || '') + '</div>'
      + '<div class="set-actions"><button class="btn ghost block" data-act="reset-theme">恢复默认主题色</button></div>'
      + '<div class="set-note">当前 <span class="theme-cur"><span class="theme-cur-dot"></span>'
      + '<b id="s-theme-cur">' + cur + '</b></span>'
      + '<span id="s-theme-ink-note">' + themeInkNote(v, inkText) + '</span></div>'
      + '</div>';
  }

  function themeInkNote(v, inkText) {
    return ' · 按钮文字按亮度自动选' + (inkText || (v.ink === INK_LIGHT ? '白字' : '深色文字'))
      + '（对比度 ' + v.inkContrast.toFixed(1) + ':1）；'
      + '主题色会一并同步到状态栏，按钮 / 开关 / 链接 / 用户气泡全站跟随。';
  }

  /* ================================================================== *
   * 4.6 主题模式（v1.7）：跟随系统 / 浅色 / 深色
   *  · 只改 <html data-theme>，具体配色由 style.css 的变量块决定；
   *  · 浅色下主题色派生的 --accent-2 会压暗（见 accentVars），保证文字可读；
   *  · 深浅信号优先级：原生 onHostUiMode / getAppInfo().darkMode > matchMedia > 默认深色
   *    （WebView 的 activity 主题是深色，matchMedia 可能恒为 dark，所以原生值优先）。
   * ================================================================== */

  function themeState() {
    if (!S.ui || typeof S.ui !== 'object') {
      S.ui = { mode: 'system', theme: 'dark', dark: true, hostDark: null, mq: null, mqBound: false, how: 'default' };
    }
    if (!S.ui.how) S.ui.how = 'default';
    return S.ui;
  }

  function normThemeMode(v) {
    var s = String(v == null ? '' : v).trim().toLowerCase();
    for (var i = 0; i < THEME_MODES.length; i++) {
      if (THEME_MODES[i].id === s) return s;
    }
    return 'system';
  }

  function themeModeName(id) {
    var m = normThemeMode(id);
    for (var i = 0; i < THEME_MODES.length; i++) {
      if (THEME_MODES[i].id === m) return THEME_MODES[i].name;
    }
    return '跟随系统';
  }

  /* matchMedia 在很老的 WebView / 测试环境里可能不存在 */
  function systemMQ() {
    if (typeof W.matchMedia !== 'function') return null;
    try { return W.matchMedia('(prefers-color-scheme: dark)'); } catch (e) { return null; }
  }

  /* 原生报告的深浅：onHostUiMode 推过来的最准，启动时用 getAppInfo().darkMode 兜底；
     纯浏览器（没有 DshHost）返回 null，交给 matchMedia。 */
  function hostDarkNow() {
    var ui = themeState();
    if (typeof ui.hostDark === 'boolean') return ui.hostDark;
    var info = S.appInfo || {};
    if (typeof info.darkMode === 'boolean') return info.darkMode;
    return null;
  }

  function systemDarkNow() {
    var ui = themeState();
    var h = hostDarkNow();
    if (h !== null) { ui.how = 'host'; return h; }
    var mq = ui.mq || systemMQ();
    if (mq && typeof mq.matches === 'boolean') { ui.how = 'media'; return !!mq.matches; }
    ui.how = 'default';
    return true;   /* 没有任何信号时与改版前一致：深色 */
  }

  /* 写 <html data-theme="dark|light">；dataset 不可用时退回 setAttribute */
  function applyRootTheme(theme) {
    var t = (theme === 'light') ? 'light' : 'dark';
    var doc = (typeof document !== 'undefined') ? document : null;
    var root = doc ? doc.documentElement : null;
    if (!root) return false;
    try {
      if (root.dataset && typeof root.dataset === 'object') root.dataset.theme = t;
      else if (typeof root.setAttribute === 'function') root.setAttribute('data-theme', t);
    } catch (e) { return false; }
    return true;
  }

  /* <meta name="theme-color"> 跟主题走（浏览器地址栏 / 系统栏取色） */
  function themeColorMeta(theme) {
    var doc = (typeof document !== 'undefined') ? document : null;
    if (!doc || typeof doc.querySelector !== 'function') return false;
    var meta = null;
    try { meta = doc.querySelector('meta[name="theme-color"]'); } catch (e) { meta = null; }
    if (!meta || typeof meta.setAttribute !== 'function') return false;
    try { meta.setAttribute('content', theme === 'light' ? THEME_BG.light : THEME_BG.dark); } catch (e) { return false; }
    return true;
  }

  /* 应用主题模式：写 data-theme + meta，重算主题色派生色，再同步原生栏位 */
  function applyThemeMode(mode, opts) {
    opts = opts || {};
    var ui = themeState();
    var m = normThemeMode(mode);
    var dark = (m === 'dark') ? true : (m === 'light') ? false : systemDarkNow();
    var theme = dark ? 'dark' : 'light';
    ui.mode = m;
    ui.dark = dark;
    ui.theme = theme;
    applyRootTheme(theme);
    themeColorMeta(theme);
    if (S.config) S.config.themeMode = m;
    /* 派生色与底色有关（浅色下 --accent-2 要压暗），模式一变必须重算 */
    applyThemeColor(themeColorNow(), { persist: false, native: opts.native !== false });
    if (opts.persist === true) persistConfig();
    return theme;
  }

  /* 用户点「跟随系统 / 浅色 / 深色」 */
  function setThemeMode(mode, opts) {
    opts = opts || {};
    var m = normThemeMode(mode);
    applyThemeMode(m, { persist: true });
    var ui = themeState();
    patchThemeUi();
    S.listSig = '';
    if (opts.render !== false && typeof document !== 'undefined' && S.route && !isInputFocused()) render();
    if (opts.notify !== false) {
      toast('主题模式：' + themeModeName(m) + (m === 'system' ? '（当前' + (ui.dark ? '深色' : '浅色') + '）' : ''));
    }
    return ui.theme;
  }

  /* 监听系统深浅色变化（matchMedia change；老 WebView 用 addListener） */
  function watchSystemTheme() {
    var ui = themeState();
    var mq = systemMQ();
    ui.mq = mq;
    if (!mq || ui.mqBound) return false;
    var handler = function () { onSystemThemeChange('media'); };
    try {
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', handler);
      else if (typeof mq.addListener === 'function') mq.addListener(handler);
      else return false;
    } catch (e) { return false; }
    ui.mqBound = true;
    return true;
  }

  /* 系统 / 原生深浅色变了：只有「跟随系统」才切页面，其它模式只把深浅同步给原生栏位 */
  function onSystemThemeChange(source) {
    var ui = themeState();
    if (ui.mode === 'system') {
      applyThemeMode('system', { persist: false });
      patchThemeUi();
      S.listSig = '';
      /* 输入框聚焦时不重绘（避免 Android 软键盘被收起），只靠 CSS 变量换色 */
      if (typeof document !== 'undefined' && !isInputFocused()) render();
      return true;
    }
    syncNativeBars(themeColorNow(), ui.theme);
    return false;
  }

  /* boot 里在首屏 render 之前调用：定主题模式 → 写 data-theme / meta → 应用主题色 */
  function initTheme() {
    var ui = themeState();
    var info = S.appInfo || {};
    ui.hostDark = (typeof info.darkMode === 'boolean') ? info.darkMode : null;
    ui.mode = normThemeMode(S.config && S.config.themeMode);
    watchSystemTheme();
    applyThemeMode(ui.mode, { persist: false });
    return ui.theme;
  }

  function themeModeNote() {
    var ui = themeState();
    var now = ui.theme === 'dark' ? '深色' : '浅色';
    var src = ui.how === 'host' ? '原生上报' : ui.how === 'media' ? 'prefers-color-scheme'
      : '无系统信号，默认深色';
    if (ui.mode !== 'system') return '当前 ' + now + '（固定，不跟随系统）· 状态栏与窗口底色一并跟随。';
    return '当前 ' + now + '（跟随系统 · ' + src + '）· 系统切换深浅色时自动更新。';
  }

  function themeModeSegHtml() {
    var ui = themeState();
    var out = '<div class="seg-row small" role="group" aria-label="主题模式">';
    for (var i = 0; i < THEME_MODES.length; i++) {
      var d = THEME_MODES[i];
      var on = d.id === ui.mode;
      out += '<button class="seg' + (on ? ' on' : '') + '" data-act="pick-theme-mode" data-mode="' + d.id + '"'
        + ' aria-pressed="' + (on ? 'true' : 'false') + '">' + esc(d.name) + '</button>';
    }
    return out + '</div>';
  }

  /* ================================================================== *
   * 5. 网络层：DshHost.httpRequest 优先，fetch 兜底
   * ================================================================== */

  var hostSeq = 0;
  var hostPending = Object.create(null);

  function hostRequest(method, url, body, timeout, headers) {
    return new Promise(function (resolve, reject) {
      var id = 'h' + (++hostSeq);
      var timer = setTimeout(function () {
        delete hostPending[id];
        reject(new Error('timeout'));
      }, (timeout || 12000) + 2000);
      hostPending[id] = { resolve: resolve, reject: reject, timer: timer };
      var payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
      var headersJson = null;
      try { headersJson = headers && Object.keys(headers).length ? JSON.stringify(headers) : null; } catch (e) { headersJson = null; }
      try {
        if (typeof HOST.httpRequestEx === 'function') {
          HOST.httpRequestEx(method, url, payload, headersJson, id);
        } else {
          HOST.httpRequest(method, url, payload, id);
        }
      } catch (e) {
        clearTimeout(timer);
        delete hostPending[id];
        reject(e);
      }
    });
  }

  /* 供 Java 侧异步回调：statusCode=0 表示网络失败 */
  W.onHostHttp = function (requestId, statusCode, bodyText) {
    var p = hostPending[requestId];
    if (!p) return;
    delete hostPending[requestId];
    clearTimeout(p.timer);
    var code = Number(statusCode) || 0;
    if (code === 0) { p.reject(new Error('network')); return; }
    p.resolve({ status: code, text: bodyText == null ? '' : String(bodyText) });
  };

  function apiUrl(path) {
    var base = normalizeBaseUrl(S.config && S.config.serverUrl);
    if (!base) throw new ApiError('还没有配置服务器地址');
    return base + (path.charAt(0) === '/' ? path : '/' + path);
  }

  function fetchT(url, init, timeout) {
    if (typeof fetch !== 'function') return Promise.reject(new Error('fetch-unavailable'));
    var ctl = null;
    var timer = null;
    var opts = {};
    var k;
    for (k in init) opts[k] = init[k];
    if (typeof AbortController === 'function') {
      ctl = new AbortController();
      opts.signal = ctl.signal;
    }
    return new Promise(function (resolve, reject) {
      timer = setTimeout(function () {
        if (ctl) { try { ctl.abort(); } catch (e) { /* 忽略 */ } }
        reject(new Error('timeout'));
      }, timeout || 12000);
      fetch(url, opts).then(function (res) {
        clearTimeout(timer);
        resolve(res);
      }, function (err) {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  function netErrorText(err) {
    var base = normalizeBaseUrl(S.config && S.config.serverUrl);
    if (err && err.message === 'timeout') return '请求超时，请检查 NAS 是否在线（' + base + '）';
    return '连不上服务器，请检查 NAS 地址与网络（' + base + '）';
  }

  function interpret(response, channel) {
    var data = parseJson(response.text);
    var status = response.status;
    if (status < 200 || status >= 300) {
      var msg = (data && (data.error || data.message)) || ('HTTP ' + status);
      var err = new ApiError(String(msg), status);
      if (status === 401 || status === 403) setHealth('auth');
      else if (status >= 500) setHealth('down');
      else setHealth('ok');
      throw err;
    }
    S.health.channel = channel;
    setHealth('ok');
    return data == null ? {} : data;
  }

  function api(path, opts) {
    opts = opts || {};
    var method = String(opts.method || 'GET').toUpperCase();
    var body = opts.body === undefined ? null : opts.body;
    var timeout = opts.timeout || 12000;
    var tries = Math.max(1, opts.retries || 2);
    var url;
    try { url = apiUrl(path); } catch (e) { return Promise.reject(e); }

    var headers = {};
    if (S.config && S.config.token) headers['X-Auth'] = String(S.config.token).trim();
    if (body != null) headers['Content-Type'] = 'application/json';
    var init = { method: method, headers: headers, cache: 'no-store' };
    if (body != null) init.body = typeof body === 'string' ? body : JSON.stringify(body);

    var useHost = !!(HOST && typeof HOST.httpRequest === 'function');
    if (useHost) {
      return hostTry(1).catch(function (err) {
        if (isApiError(err)) throw err;
        return fetchTry(1).catch(function (err2) {
          if (isApiError(err2)) throw err2;
          throw new ApiError(netErrorText(err), 0);
        });
      });
    }
    return fetchTry(1).catch(function (err) {
      if (isApiError(err)) throw err;
      throw new ApiError(netErrorText(err), 0);
    });

    function hostTry(attempt) {
      S.health.channel = 'host';
      return hostRequest(method, url, body, timeout, headers).then(function (res) {
        return interpret(res, 'host');
      }).catch(function (err) {
        if (isApiError(err)) throw err;
        if (attempt < tries) return sleep(300 * attempt).then(function () { return hostTry(attempt + 1); });
        throw err;
      });
    }

    function fetchTry(attempt) {
      return fetchT(url, init, timeout).then(function (res) {
        return res.text().then(function (text) {
          return interpret({ status: res.status, text: text }, 'fetch');
        });
      }).catch(function (err) {
        if (isApiError(err)) throw err;
        if (attempt < tries) return sleep(300 * attempt).then(function () { return fetchTry(attempt + 1); });
        throw err;
      });
    }
  }

  /* 读原始文本（成果文件预览用）：不解析 JSON，返回字符串 */
  function apiRaw(path, timeout) {
    var url;
    try { url = apiUrl(path); } catch (e) { return Promise.reject(e); }
    var headers = {};
    if (S.config && S.config.token) headers['X-Auth'] = String(S.config.token).trim();
    timeout = timeout || 20000;
    if (HOST && typeof HOST.httpRequest === 'function') {
      return hostRequest('GET', url, null, timeout, headers).then(function (res) {
        if (res.status < 200 || res.status >= 300) throw new ApiError('HTTP ' + res.status, res.status);
        return res.text;
      });
    }
    return fetchT(url, { method: 'GET', headers: headers, cache: 'no-store' }, timeout).then(function (res) {
      return res.text().then(function (text) {
        if (res.status < 200 || res.status >= 300) throw new ApiError('HTTP ' + res.status, res.status);
        return text;
      });
    });
  }

  /* ================================================================== *
   * 6. 提示条 / Toast / 弹窗（含底部抽屉）
   * ================================================================== */

  var bannerTimer = null;

  function setBanner(kind, text, opts) {
    opts = opts || {};
    S.banner = { kind: kind || 'info', text: text, retry: !!opts.retry, auto: opts.auto !== false };
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
    if (S.banner.auto) {
      bannerTimer = setTimeout(function () {
        if (S.banner && S.banner.text === text) { S.banner = null; renderBanner(); }
      }, 8000);
    }
    renderBanner();
  }

  function clearBanner() {
    if (!S.banner) return;
    S.banner = null;
    if (bannerTimer) { clearTimeout(bannerTimer); bannerTimer = null; }
    renderBanner();
  }

  function clearErrorBanner() {
    if (S.banner && S.banner.kind === 'error') clearBanner();
  }

  function renderBanner() {
    var el = document.getElementById('banner');
    if (!el) return;
    var b = S.banner;
    if (!b) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'banner banner-' + (b.kind || 'info');
    el.innerHTML = '<span class="banner-text">' + esc(b.text) + '</span>'
      + (b.retry ? '<button class="banner-btn" data-act="banner-retry">重试</button>' : '')
      + '<button class="banner-btn ghost" data-act="banner-close" aria-label="关闭">\u2715</button>';
  }

  var toastTimer = null;

  function toast(text) {
    S.toast = { text: text };
    renderToast();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { S.toast = null; renderToast(); }, 2400);
  }

  function renderToast() {
    var el = document.getElementById('toast');
    if (!el) return;
    if (!S.toast) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = S.toast.text;
  }

  /* 抽屉类弹层（模型 / 成果文件 / 预览 / 长按动作 / 审批）：从底部弹起 */
  function isSheet(kind) {
    return kind === 'model' || kind === 'deliverables' || kind === 'viewer'
      || kind === 'card-actions' || kind === 'interactions'
      || kind === 'permission' || kind === 'usage';
  }

  function modalHtml(m) {
    if (!m) return '';
    if (m.kind === 'rename') {
      return '<div class="modal-card"><h2>重命名会话</h2>'
        + '<input id="m-input" class="input" type="text" placeholder="输入新标题" value="' + esc(m.value || '') + '" autocomplete="off" spellcheck="false">'
        + '<div class="modal-actions"><button class="btn ghost" data-act="modal-cancel">取消</button>'
        + '<button class="btn primary" data-act="modal-ok">保存</button></div></div>';
    }
    if (m.kind === 'confirm') {
      return '<div class="modal-card"><h2>' + esc(m.title || '确认') + '</h2>'
        + '<p>' + esc(m.message || '') + '</p>'
        + '<div class="modal-actions"><button class="btn ghost" data-act="modal-cancel">取消</button>'
        + '<button class="btn danger" data-act="modal-ok">' + esc(m.okText || '确定') + '</button></div></div>';
    }
    if (m.kind === 'model') return modelSheetHtml();
    if (m.kind === 'deliverables') return deliverableSheetHtml();
    if (m.kind === 'viewer') return viewerSheetHtml();
    if (m.kind === 'card-actions') return cardActionsSheetHtml(m);
    if (m.kind === 'interactions') return interactionsSheetHtml(m);
    if (m.kind === 'permission') return permissionSheetHtml();
    if (m.kind === 'usage') return usageSheetHtml();
    return '';
  }

  function renderModal() {
    var el = document.getElementById('modal');
    if (!el) return;
    var m = S.modal;
    if (!m) { el.hidden = true; el.innerHTML = ''; return; }
    var existing = document.getElementById('m-input');
    if (existing && m.kind === 'rename') m.value = existing.value;
    el.hidden = false;
    el.className = 'modal' + (isSheet(m.kind) ? ' sheet-wrap' : '');
    el.innerHTML = modalHtml(m);
    if (m.kind === 'rename') {
      var input = document.getElementById('m-input');
      if (input) {
        try {
          input.focus();
          var len = (m.value || '').length;
          input.setSelectionRange(len, len);
        } catch (e) { /* 忽略 */ }
      }
    }
  }

  function openModal(m) { S.modal = m; renderModal(); }
  function closeModal() { S.modal = null; renderModal(); }

  /* ================================================================== *
   * 7. 健康状态
   * ================================================================== */

  function setHealth(state) {
    var prev = S.health.state;
    S.health.state = state;
    S.health.checkedAt = Date.now();
    if (state === 'down') {
      if (!S.banner || S.banner.kind !== 'error') {
        setBanner('error', netErrorText(null), { retry: true });
      }
    } else if (state === 'auth') {
      setBanner('error', '访问令牌无效或已过期，请到设置里重新填写', { retry: true });
    } else if (state === 'ok' && prev !== 'ok') {
      clearErrorBanner();
    }
  }

  /* ================================================================== *
   * 8. 会话数据（含父子分组）
   * ================================================================== */

  function findSession(id) {
    if (!id) return null;
    for (var i = 0; i < S.sessions.length; i++) {
      if (S.sessions[i].id === id) return S.sessions[i];
    }
    return null;
  }

  function sessionParentId(s) {
    if (!s) return '';
    return String(s.parentId || s.parentSessionId || '');
  }

  /* 子代理会话：parentId / parentSessionId 非空，或 origin=subagent */
  function isSubagent(s) {
    if (!s) return false;
    return !!sessionParentId(s) || s.origin === 'subagent' || s.isSubagent === true;
  }

  /* 父会话展开状态：未手动切换时跟随设置里的「显示子代理会话」 */
  function subOpen(id) {
    if (!id) return false;
    var v = S.subOpen[id];
    if (v === undefined) return !!(S.config && S.config.showSubagents);
    return !!v;
  }

  function toggleSubOpen(id) {
    if (!id) return;
    S.subOpen[id] = !subOpen(id);
    S.listSig = '';
    render();
  }

  /**
   * 把（已过滤的）会话列表按 parentId 分组成树：
   * roots 按 updatedAt 倒序；kids[parentId] 同样倒序。
   * 父会话不在列表里（被搜索过滤掉）时，子会话自动升级为根，避免丢失。
   */
  function sessionTree(list) {
    var byId = Object.create(null);
    var i, s;
    for (i = 0; i < list.length; i++) byId[list[i].id] = list[i];
    var roots = [];
    var kids = Object.create(null);
    for (i = 0; i < list.length; i++) {
      s = list[i];
      var pid = sessionParentId(s);
      if (pid && byId[pid] && pid !== s.id) {
        if (!kids[pid]) kids[pid] = [];
        kids[pid].push(s);
      } else {
        roots.push(s);
      }
    }
    var byTime = function (a, b) { return (b.updatedAt || 0) - (a.updatedAt || 0); };
    roots.sort(byTime);
    for (var k in kids) { if (Object.prototype.hasOwnProperty.call(kids, k)) kids[k].sort(byTime); }
    return { roots: roots, kids: kids };
  }

  function childCountOf(s, kidsMap) {
    var server = Number(s && s.childrenCount) || 0;
    var local = kidsMap && kidsMap[s.id] ? kidsMap[s.id].length : 0;
    return Math.max(server, local);
  }

  /* ---------- v3：状态分区 ---------- */

  /* 分区定义（顺序即渲染顺序；空区不渲染） */
  var SECTION_DEFS = [
    { key: 'pin', title: '置顶', cls: 'pin', tone: 'gold', dim: 1 },
    { key: 'needs', title: '需要你处理', cls: 'needs', tone: 'red', dim: 1 },
    { key: 'running', title: '进行中', cls: 'running', tone: 'blue', dim: 1 },
    { key: 'unread', title: '有新回复', cls: 'unread', tone: 'mint', dim: 1 },
    { key: 'today', title: '今天', cls: 'today', tone: 'plain', dim: 1 },
    { key: 'yesterday', title: '昨天', cls: 'yesterday', tone: 'plain', dim: 0.85 },
    { key: 'week', title: '近 7 天', cls: 'week', tone: 'plain', dim: 0.75 },
    { key: 'older', title: '更早', cls: 'older', tone: 'plain', dim: 0.65 }
  ];
  var SECTION_KEYS = (function () {
    var o = Object.create(null);
    for (var i = 0; i < SECTION_DEFS.length; i++) o[SECTION_DEFS[i].key] = SECTION_DEFS[i];
    return o;
  })();

  function sectionDefOf(key) { return SECTION_KEYS[key] || SECTION_KEYS.today; }

  /* needsInput：v3 是数组（approval/question/other），v2 是布尔，两种都认 */
  function needsKinds(s) {
    var n = s && s.needsInput;
    if (Array.isArray(n)) {
      var out = [];
      for (var i = 0; i < n.length; i++) if (n[i]) out.push(String(n[i]));
      return out;
    }
    if (n === true) return ['other'];
    return [];
  }

  function needsAny(s) { return needsKinds(s).length > 0; }

  var NEED_LABEL = { approval: '审批', question: '提问', other: '处理' };

  function needsChipText(s) {
    var ks = needsKinds(s);
    var labels = [];
    for (var i = 0; i < ks.length; i++) {
      var l = NEED_LABEL[ks[i]] || ks[i];
      if (labels.indexOf(l) < 0) labels.push(l);
    }
    return '等待输入' + (labels.length ? ' · ' + labels.join(' / ') : '');
  }

  function updatedAtOf(s) {
    return Number(s && s.updatedAt) || Number(s && s.lastAssistantTime) || 0;
  }

  function byUpdatedDesc(a, b) { return updatedAtOf(b) - updatedAtOf(a); }

  function startOfDay(ts) {
    var d = new Date(ts || 0);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }

  /* 今天 / 昨天 / 近 7 天 / 更早（按自然日算） */
  function ageBucket(ts) {
    if (!ts) return 'older';
    var diff = Math.round((startOfDay(Date.now()) - startOfDay(ts)) / 86400000);
    if (diff <= 0) return 'today';
    if (diff === 1) return 'yesterday';
    if (diff < 7) return 'week';
    return 'older';
  }

  /* 老 bridge 没有 pin/hide 字段：只有返回过这些字段才认为支持（见 noteStateCaps） */
  function pinSupported() { return !!(S.v3 && S.v3.pin); }
  function hideSupported() { return !!(S.v3 && S.v3.hide); }

  /* 一个会话只进第一个命中的分区 */
  function sectionKeyOf(s) {
    if (!s) return 'older';
    if (pinSupported() && s.pin) return 'pin';
    if (needsAny(s)) return 'needs';
    if (s.running) return 'running';
    if (isUnread(s)) return 'unread';
    return ageBucket(updatedAtOf(s));
  }

  /* 把（已过滤的）会话按状态分区，空区跳过 */
  function groupSections(list) {
    var buckets = Object.create(null);
    var i, j;
    for (i = 0; i < SECTION_DEFS.length; i++) buckets[SECTION_DEFS[i].key] = [];
    for (j = 0; j < list.length; j++) {
      var s = list[j];
      if (!s || !s.id) continue;
      buckets[sectionKeyOf(s)].push(s);
    }
    var out = [];
    for (i = 0; i < SECTION_DEFS.length; i++) {
      var def = SECTION_DEFS[i];
      var items = buckets[def.key];
      if (!items || !items.length) continue;
      items.sort(byUpdatedDesc);
      out.push({ def: def, items: items, total: items.length });
    }
    return out;
  }

  /* 运行中计时起点：首次看到 running 时记下（updatedAt 近似） */
  function runStartFor(s) {
    var id = (s && s.id) || '';
    if (!id) return Date.now();
    var t = Number(S.runStart[id]) || 0;
    if (!t) {
      t = Math.min(Date.now(), updatedAtOf(s) || Date.now());
      S.runStart[id] = t;
    }
    return t;
  }

  function dimClass(def) {
    if (!def || def.dim === 1) return '';
    return 'dim-' + Math.round(def.dim * 100);
  }

  /* v3 字段探测：/m/state 是否带 pin/hidden/needsInput 数组/full 标记 */
  function noteStateCaps(list, data) {
    if (!S.v3) S.v3 = { pin: false, hide: false, since: false, needsArr: false };
    if (data && typeof data.full === 'boolean') S.v3.since = true;
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var s = list[i];
      if (!s) continue;
      if (Object.prototype.hasOwnProperty.call(s, 'pin')) S.v3.pin = true;
      if (Object.prototype.hasOwnProperty.call(s, 'hidden')) S.v3.hide = true;
      if (Array.isArray(s.needsInput)) S.v3.needsArr = true;
    }
  }

  function srchState() {
    if (!S.srch) S.srch = { results: null, q: '', loading: false, seq: 0, fallback: false, timer: null, err: '' };
    return S.srch;
  }

  function updState() {
    if (!S.upd) S.upd = { loaded: false, checking: false, info: null, installing: false, requestId: '', err: '', progress: null, done: false };
    if (S.upd.progress === undefined) S.upd.progress = null;
    if (S.upd.done === undefined) S.upd.done = false;
    if (S.upd.collapsed === undefined) S.upd.collapsed = false;
    return S.upd;
  }

  function hiddenState() {
    if (!S.hiddenList) S.hiddenList = { loaded: false, loading: false, items: [], err: '' };
    return S.hiddenList;
  }

  /* ---------- v3：搜索 / 置顶 / 隐藏 / 升级 / 交互能力 ---------- */

  function capsState() { return S.caps || {}; }
  function interactionsSupported() { return capsState().approvals === true; }

  /* 换服务器 / 断开时清空 v3 能力标记、能力表与增量游标 */
  function resetServerCaps() {
    S.v3 = { pin: false, hide: false, since: false, needsArr: false };
    S.caps = {};
    S.capsLoading = false;
    S.serverTime = 0;
    S.upd = { loaded: false, checking: false, info: null, installing: false, requestId: '', err: '', progress: null, done: false };
    S.hiddenList = { loaded: false, loading: false, items: [], err: '' };
    S.srch = { results: null, q: '', loading: false, seq: 0, fallback: false, timer: null, err: '' };
    /* v1.6：换服务器后权限能力与用量缓存都要重新探测 */
    S.perm = { loaded: false, loading: false, options: [], defaultPreset: '', current: {}, unsupported: false, promise: null, busy: false, err: '' };
    S.usage = { loaded: false, loading: false, data: null, err: '', unsupported: false };
    /* 换服务器 / 断开：清掉「上次检查更新」时间，下次进列表会立刻重新查版本 */
    var st = storage();
    if (st) { try { st.removeItem(UPD_CHECK_KEY); } catch (e) { /* 忽略 */ } }
  }

  /* GET /m/capabilities：老 bridge 返回 404 时静默忽略 */
  function loadCaps() {
    if (S.capsLoading) return Promise.resolve(S.caps);
    S.capsLoading = true;
    return api('/m/capabilities', { timeout: 6000, retries: 1 }).then(function (c) {
      S.capsLoading = false;
      S.caps = c && typeof c === 'object' ? c : {};
      return S.caps;
    }).catch(function () {
      S.capsLoading = false;
      S.caps = {};
      return S.caps;
    });
  }

  /* 服务端搜索（300ms 防抖由 onInput 负责）；fallback:true 或请求失败 → 本地过滤 */
  function runSearch(q) {
    q = String(q || '').trim();
    var sr = srchState();
    if (!q) { sr.results = null; sr.loading = false; sr.fallback = false; sr.q = ''; return Promise.resolve(null); }
    var seq = ++sr.seq;
    sr.q = q;
    sr.loading = true;
    sr.err = '';
    rerenderListScroll();
    return api('/m/search?q=' + encodeURIComponent(q), { timeout: 9000, retries: 1 }).then(function (d) {
      if (seq !== sr.seq) return null;
      sr.loading = false;
      if (String(S.search || '').trim() !== q) return null;
      var items = d && Array.isArray(d.items) ? d.items : [];
      /* fallback:true = bridge 侧已本地过滤，结果照样可用（只换标签）；
         真正不可用时才在本端按标题/预览过滤 */
      sr.fallback = !!(d && d.fallback);
      sr.results = items;
      rerenderListScroll();
      return d;
    }).catch(function (err) {
      if (seq !== sr.seq) return null;
      sr.loading = false;
      sr.results = null;          /* 老 bridge 没有 /m/search：本地过滤兜底 */
      sr.fallback = true;
      sr.err = fallbackMsg(err);
      rerenderListScroll();
      return null;
    });
  }

  function clearSearch() {
    var sr = srchState();
    if (sr.timer) { clearTimeout(sr.timer); sr.timer = null; }
    sr.seq++;
    sr.results = null;
    sr.loading = false;
    sr.fallback = false;
    sr.err = '';
    sr.q = '';
    S.search = '';
    var input = document.getElementById('f-search');
    if (input) input.value = '';
    render();
  }

  /* POST /m/session/<id>/pin */
  function togglePin(id) {
    var s = findSession(id);
    if (!id || !s) { toast('找不到这个会话'); return Promise.resolve(null); }
    var on = !s.pin;
    return api('/m/session/' + encodeURIComponent(id) + '/pin', {
      method: 'POST', body: { on: on }, timeout: 12000, retries: 1
    }).then(function (r) {
      var val = (r && typeof r.pin === 'boolean') ? r.pin : on;
      s.pin = val;
      if (S.chat.session && S.chat.session.id === id) S.chat.session.pin = val;
      toast(val ? '已置顶' : '已取消置顶');
      haptic(10);
      render();
      return val;
    }).catch(function (err) {
      setBanner('error', '置顶失败：' + fallbackMsg(err), { retry: false });
      return null;
    });
  }

  /* POST /m/session/<id>/hide —— 隐藏后从列表移除，可在设置页恢复 */
  function setHidden(id, on) {
    if (!id) return Promise.resolve(null);
    return api('/m/session/' + encodeURIComponent(id) + '/hide', {
      method: 'POST', body: { on: !!on }, timeout: 12000, retries: 1
    }).then(function () {
      var s = findSession(id);
      if (s) s.hidden = !!on;
      if (on) {
        S.sessions = S.sessions.filter(function (x) { return x.id !== id; });
        toast('已隐藏会话，可到设置页恢复');
      } else {
        toast('已恢复会话');
      }
      haptic(10);
      loadHidden();
      refreshState({ silent: true });
      render();
      return true;
    }).catch(function (err) {
      setBanner('error', (on ? '隐藏' : '恢复') + '失败：' + fallbackMsg(err), { retry: false });
      return null;
    });
  }

  /* GET /m/hidden：隐藏的会话列表（设置页恢复用） */
  function loadHidden() {
    var h = hiddenState();
    if (h.loading) return Promise.resolve(h);
    h.loading = true;
    return api('/m/hidden', { timeout: 8000, retries: 1 }).then(function (d) {
      h.loading = false;
      h.loaded = true;
      h.err = '';
      var items = d && (Array.isArray(d.items) ? d.items : (Array.isArray(d.sessions) ? d.sessions : null));
      h.items = items || [];
      if (S.route === 'settings') render();
      return h;
    }).catch(function (err) {
      h.loading = false;
      h.loaded = true;
      h.items = [];
      h.err = fallbackMsg(err);
      if (S.route === 'settings') render();
      return h;
    });
  }

  /* ---------- v1.5 在线更新：版本比较 / 顶部横幅 / 检查频率 ---------- */

  /* 版本名逐段比较：1.5.1 > 1.5.0 > 1.4.0（浏览器调试没有 versionCode 时使用） */
  function cmpVersionName(a, b) {
    var pa = String(a == null ? '' : a).replace(/^v/i, '').split(/[.\-+_]/);
    var pb = String(b == null ? '' : b).replace(/^v/i, '').split(/[.\-+_]/);
    var n = Math.max(pa.length, pb.length);
    for (var i = 0; i < n; i++) {
      var na = parseInt(pa[i], 10);
      var nb = parseInt(pb[i], 10);
      if (isNaN(na) || isNaN(nb)) {
        var sa = String(pa[i] || '');
        var sb = String(pb[i] || '');
        if (sa === sb) continue;
        return sa > sb ? 1 : -1;
      }
      if (na !== nb) return na > nb ? 1 : -1;
    }
    return 0;
  }

  function curVersionLabel() {
    var v = versionInfoOf();
    var name = String(v.versionName || APP_VERSION);
    var code = Number(v.versionCode) || 0;
    return 'v' + name + (code ? ' (' + code + ')' : '');
  }

  /* GET /m/version：APK 按 versionCode 比较；浏览器 / 老 APK 没有 versionCode 时按版本名比较，
     避免把服务器上的任何版本都当成「有新版本」弹横幅。 */
  function isNewerAvailable() {
    var info = updState().info;
    if (!info) return false;
    var code = Number(info.versionCode) || 0;
    var cur = Number(versionInfoOf().versionCode) || 0;
    if (cur > 0) return code > cur;
    if (!code) return false;
    return cmpVersionName(info.versionName, APP_VERSION) > 0;
  }

  function installProgressText(u) {
    var p = u.progress;
    if (!p) return '正在下载安装包…';
    var got = Number(p.received) || 0;
    var tot = Number(p.total);
    if (tot > 0) {
      return '正在下载安装包 ' + Math.min(100, Math.round((got / tot) * 100)) + '%（'
        + fmtBytes(got) + ' / ' + fmtBytes(tot) + '）';
    }
    return '正在下载安装包…（已收到 ' + fmtBytes(got) + '）';
  }

  function updProgressPercent(u) {
    var p = u && u.progress;
    if (!p) return null;
    var got = Number(p.received) || 0;
    var tot = Number(p.total);
    if (!(tot > 0)) return null;
    return Math.max(0, Math.min(100, Math.round((got / tot) * 100)));
  }

  /* 本地更新元数据（上次检查时间 / 「暂不」时间） */
  function loadUpdMeta(key) {
    var st = storage();
    if (!st) return null;
    try { return parseJson(st.getItem(key)) || null; } catch (e) { return null; }
  }

  function saveUpdMeta(key, data) {
    var st = storage();
    if (!st) return;
    try { st.setItem(key, JSON.stringify(data || {})); } catch (e) { /* 忽略 */ }
  }

  function updCheckDue() {
    var m = loadUpdMeta(UPD_CHECK_KEY);
    if (!m || !Number(m.at)) return true;
    return (Date.now() - Number(m.at)) >= UPD_CHECK_MS;
  }

  function updMarkCheck() {
    var info = updState().info || {};
    saveUpdMeta(UPD_CHECK_KEY, { at: Date.now(), code: Number(info.versionCode) || 0 });
  }

  /* 「暂不」后 24 小时内不再自动弹；服务器出现更高 versionCode 时重新提醒 */
  function updBannerDismissed() {
    var m = loadUpdMeta(UPD_DISMISS_KEY);
    if (!m || !Number(m.at)) return false;
    var infoCode = Number(updState().info && updState().info.versionCode) || 0;
    if (infoCode && infoCode > (Number(m.code) || 0)) return false;
    return (Date.now() - Number(m.at)) < UPD_DISMISS_MS;
  }

  function updBannerVisible() {
    var u = updState();
    if (S.route === 'connect') return false;
    if (!u.loaded || !u.info) return false;
    if (u.done) return false;
    /* 下载中可以点「收起」临时隐藏（重新点「立即更新」会再显示） */
    if (u.installing) return !u.collapsed;
    if (!isNewerAvailable()) return false;
    return !updBannerDismissed();
  }

  function updBannerHtml(u) {
    var info = u.info || {};
    var vname = String(info.versionName || info.versionCode || '');
    var size = Number(info.size) > 0 ? '（' + fmtBytes(info.size) + '）' : '';
    if (u.installing) {
      var pct = updProgressPercent(u);
      return '<span class="upd-ic">' + ICON.download + '</span>'
        + '<span class="upd-text"><b>正在下载更新</b> <span class="upd-prog">'
        + esc(pct == null ? installProgressText(u) : (pct + '%')) + '</span></span>'
        + '<button class="upd-btn ghost" data-act="upd-dismiss">收起</button>';
    }
    return '<span class="upd-ic">' + ICON.download + '</span>'
      + '<span class="upd-text"><b>有新版本 v' + esc(vname) + '</b><span class="upd-size">' + esc(size) + '</span></span>'
      + '<button class="upd-btn" data-act="upd-install">立即更新</button>'
      + '<button class="upd-btn ghost" data-act="upd-dismiss">暂不</button>';
  }

  function renderUpdBanner() {
    var el = (typeof document !== 'undefined') ? document.getElementById('upd-banner') : null;
    if (!el) return;
    if (!updBannerVisible()) {
      if (!el.hidden) { el.hidden = true; el.innerHTML = ''; }
      return;
    }
    el.hidden = false;
    el.className = 'upd-banner';
    el.innerHTML = updBannerHtml(updState());
  }

  /* 下载进度只改百分比文本，不整条重建（横幅按钮不闪） */
  function patchUpdBannerProgress() {
    var doc = (typeof document !== 'undefined') ? document : null;
    if (!doc) return;
    var el = doc.getElementById('upd-banner');
    if (!el || el.hidden) return;
    var u = updState();
    if (!u.installing) return;
    var p = (typeof el.querySelector === 'function') ? el.querySelector('.upd-prog') : null;
    if (!p) { renderUpdBanner(); return; }
    var pct = updProgressPercent(u);
    p.textContent = pct == null ? installProgressText(u) : (pct + '%');
  }

  function dismissUpdateBanner() {
    var u = updState();
    u.collapsed = true;
    saveUpdMeta(UPD_DISMISS_KEY, { at: Date.now(), code: Number(u.info && u.info.versionCode) || 0 });
    renderUpdBanner();
    toast('已隐藏更新提示，24 小时内不再提醒');
  }

  /* 启动时（首次 render 后）异步检查一次；每 6 小时一次（localStorage 记上次检查时间） */
  function startupUpdateCheck() {
    if (!S.config || !S.config.serverUrl || !S.config.token) return;
    if (S.route === 'connect') return;
    if (!updCheckDue()) { renderUpdBanner(); return; }
    checkUpdate(false).then(function () {
      updMarkCheck();
      renderUpdBanner();
    });
  }

  function startUpdateTicker() {
    if (S.updTimer) return;
    S.updTimer = setInterval(function () {
      if (!S.config || !S.config.token) return;
      if (!updCheckDue()) return;
      checkUpdate(false).then(function () {
        updMarkCheck();
        renderUpdBanner();
      });
    }, UPD_TICK_MS);
  }

  /* 进度回调只改一行文本，避免整页重渲染 */
  function patchInstallProgress() {
    var el = document.querySelector('.install-progress');
    if (!el) return;
    el.textContent = installProgressText(updState());
  }

  function checkUpdate(loud) {
    var u = updState();
    if (u.checking) return Promise.resolve(u.info);
    u.checking = true;
    u.err = '';
    u.done = false;
    if (S.route === 'settings') render();
    return api('/m/version', { timeout: 8000, retries: 1 }).then(function (v) {
      u.checking = false;
      u.loaded = true;
      u.info = (v && Number(v.versionCode)) ? v : null;
      u.err = u.info ? '' : '服务器没有可用的安装包';
      renderUpdBanner();
      if (S.route === 'settings') render();
      if (loud) {
        if (!u.info) toast('服务器没有可用的安装包');
        else if (isNewerAvailable()) toast('发现新版本 v' + String(u.info.versionName || u.info.versionCode));
        else toast('已是最新版本');
      }
      return u.info;
    }).catch(function (err) {
      u.checking = false;
      u.loaded = true;
      u.info = null;
      u.err = fallbackMsg(err);
      renderUpdBanner();
      if (S.route === 'settings') render();
      if (loud) toast('检查更新失败：' + u.err);
      return null;
    });
  }

  function apkUrl() {
    var info = updState().info || {};
    var p = String(info.apkPath || '/m/apk');
    /* 安装器按 URL 缓存安装包：把版本塞进 query，避免「下载了新版却装了旧包」 */
    if (!/[?&]v=/.test(p)) {
      var tag = String(info.versionName || info.versionCode || '').trim();
      if (tag) p += (p.indexOf('?') >= 0 ? '&' : '?') + 'v=' + encodeURIComponent(tag);
    }
    var url;
    try { url = apiUrl(p); } catch (e) { return ''; }
    if (url.indexOf('t=') < 0) {
      url += (url.indexOf('?') >= 0 ? '&' : '?') + 't=' + encodeURIComponent(S.config.token || '');
    }
    return url;
  }

  /* 应用内安装：DshHost.installApk 存在则走原生；否则退回浏览器打开 /m/apk */
  function installUpdate() {
    var u = updState();
    var url = apkUrl();
    if (!url) { toast('还没有配置服务器地址'); return; }
    var rid = 'apk-' + Date.now();
    u.installing = true;
    u.done = false;
    u.collapsed = false;
    u.requestId = rid;
    u.err = '';
    u.progress = null;
    renderUpdBanner();
    if (S.route === 'settings') render();
    if (hostHas('installApk')) {
      try {
        HOST.installApk(url, rid);
        toast('开始下载安装包…');
        return;
      } catch (e) { /* 老 APK 调用失败 → 退回浏览器 */ }
    }
    u.installing = false;
    renderUpdBanner();
    if (hostHas('openExternal')) {
      try {
        HOST.openExternal(url);
        toast('已用浏览器打开安装包，下载后请手动安装');
        if (S.route === 'settings') render();
        return;
      } catch (e) { /* 回退 */ }
    }
    try {
      if (typeof W.open === 'function') {
        W.open(url, '_blank');
        toast('已在新窗口打开安装包，请在浏览器里下载安装');
      } else {
        toast('当前环境无法应用内安装，请用浏览器下载：' + url);
      }
    } catch (e) { toast('当前环境无法应用内安装，请用浏览器下载：' + url); }
    if (S.route === 'settings') render();
  }

  /* ---------- 审批 / 提问（bridge 支持 interactions 时） ---------- */
  function openInteractions(id) {
    if (!id) return;
    api('/m/interactions', { timeout: 8000, retries: 1 }).then(function (d) {
      var all = d && Array.isArray(d.items) ? d.items : [];
      var mine = all.filter(function (it) { return !it.sessionId || it.sessionId === id; });
      if (!mine.length) { toast('这个会话暂时没有可应答的审批/提问'); return; }
      openModal({ kind: 'interactions', sessionId: id, items: mine });
    }).catch(function () {
      toast('当前 Bridge 还不支持应答审批，请到电脑上处理');
    });
  }

  function answerInteraction(iid, optId) {
    if (!iid || !optId) return;
    api('/m/interactions/' + encodeURIComponent(iid) + '/answer', {
      method: 'POST', body: { optionId: optId, text: '' }, timeout: 12000, retries: 1
    }).then(function () {
      toast('已提交');
      closeModal();
      refreshState({ silent: true });
      if (S.chat.sessionId) loadChat(S.chat.sessionId, { silent: true });
      render();
    }).catch(function (err) {
      setBanner('error', '提交失败：' + fallbackMsg(err), { retry: false });
    });
  }

  /* 长按卡片 → 底部动作面板 */
  function openCardActions(id) {
    var s = findSession(id);
    if (!s) return;
    S.actSheet = id;
    openModal({ kind: 'card-actions', sessionId: id, title: s.title || '' });
  }

  function actRowHtml(act, id, title, sub, tone, icon) {
    return '<button class="act-row tone-' + (tone || 'plain') + '" data-act="' + act + '" data-id="' + esc(id) + '">'
      + '<span class="act-ic">' + (icon || '') + '</span>'
      + '<span class="act-main"><span class="act-t">' + esc(title) + '</span>'
      + (sub ? '<span class="act-s">' + esc(sub) + '</span>' : '') + '</span></button>';
  }

  function cardActionsSheetHtml(m) {
    var sid = m.sessionId || '';
    var s = findSession(sid) || {};
    var rows = [];
    if (pinSupported()) {
      rows.push(actRowHtml('card-pin', sid, s.pin ? '取消置顶' : '置顶会话',
        s.pin ? '移出「置顶」分区' : '固定到首页最上方', 'gold', ICON.pin));
    }
    if (hideSupported()) {
      rows.push(actRowHtml('card-hide', sid, '隐藏会话', '从首页移除，设置页可恢复', 'red', ICON.hide));
    }
    rows.push(actRowHtml('card-rename', sid, '重命名', '修改会话标题', 'plain', '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M4.5 19.5h4l10-10-4-4-10 10z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M13.8 6.2l4 4" fill="none" stroke="currentColor" stroke-width="1.7"/></svg>'));
    return '<div class="sheet actions-sheet">'
      + '<div class="sheet-head"><div class="sheet-title ellipsis">' + esc(truncate(m.title || '会话', 18)) + '</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>'
      + '<div class="act-list">' + rows.join('') + '</div>'
      + '<div class="sheet-foot"><button class="btn ghost grow" data-act="sheet-close">取消</button></div></div>';
  }

  function interactionsSheetHtml(m) {
    var items = m.items || [];
    var out = ['<div class="sheet">'
      + '<div class="sheet-head"><div class="sheet-title">需要你处理</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>'];
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      out.push('<div class="ix-item"><div class="ix-title">' + esc(it.title || (it.kind === 'question' ? '提问' : '审批')) + '</div>'
        + (it.detail ? '<div class="ix-detail">' + esc(truncate(it.detail, 240)) + '</div>' : '')
        + '<div class="ix-opts">');
      var opts = Array.isArray(it.options) ? it.options : [];
      for (var j = 0; j < opts.length; j++) {
        var op = opts[j] || {};
        out.push('<button class="btn ' + (op.kind === 'deny' ? 'danger' : 'primary') + ' sm"'
          + ' data-act="ix-answer" data-id="' + esc(it.id || '') + '" data-opt="' + esc(op.id || '') + '">'
          + esc(op.label || op.id || '确定') + '</button>');
      }
      out.push('</div></div>');
    }
    out.push('<div class="sheet-foot"><button class="btn ghost grow" data-act="sheet-close">关闭</button></div></div>');
    return out.join('');
  }

  function visibleSessions() {
    var show = !!(S.config && S.config.showSubagents);
    return S.sessions.filter(function (s) {
      if (s && s.hidden && hideSupported()) return false;
      return show || !isSubagent(s);
    });
  }

  function hiddenSubagentCount() {
    var n = 0;
    for (var i = 0; i < S.sessions.length; i++) if (isSubagent(S.sessions[i])) n++;
    return n;
  }

  function filteredSessions() {
    var q = String(S.search || '').trim().toLowerCase();
    var list = visibleSessions();
    if (!q) return list;
    return list.filter(function (s) {
      var hay = [s.title, s.lastUserText, s.lastAssistantText, s.cwd].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }

  function sessionsSig() {
    return S.sessions.map(function (s) {
    return [s.id, s.title, s.updatedAt, s.running ? 1 : 0, needsAny(s) ? needsKinds(s).join('+') : 0,
        s.pin ? 1 : 0, s.hidden ? 1 : 0, Number(S.reads[s.id]) || 0,
        sessionParentId(s), Number(s.childrenCount) || 0, Number(s.queueLen) || 0,
        (s.model && (s.model.label || s.model.model)) || '', tokensOf(s),
        Number(s.deliverableCount) || 0,
        /* v1.6：权限档位与缓存命中率变化也要触发重渲染 */
        String(s.permission || ''), cacheRateOf(s),
        String(s.lastAssistantText || '').length, String(s.lastUserText || '').length].join('~');
    }).join('|');
  }

  function msgsSig() {
    var all = msgsForRender();
    return all.map(function (m) {
      var parts = Array.isArray(m.parts) ? m.parts.length : 0;
      return String(m.id || '') + ':' + String((m.text || '').length) + ':' + parts + ':'
        + String((m.reasoning || '').length) + ':' + (m.pending ? 'p' : '') + (m.failed ? 'f' : '');
    }).join('|');
  }

  function chatSig() {
    var s = S.chat.session || {};
    return msgsSig() + '#' + [s.running ? 1 : 0, needsAny(s) ? needsKinds(s).join('+') : 0, s.title || '',
      s.updatedAt || 0, S.chat.hasMore ? 1 : 0, S.chat.loadingMore ? 1 : 0, S.chat.sending ? 1 : 0,
      S.chat.files.length, tokensOf(s), Number(s.queueLen) || 0, modelLabelOf(s),
      String(s.permission || ''), cacheRateOf(s),
      S.chat.deliverables.length, deliverableCount()].join('~');
  }

  function msgsForRender() {
    var out = visibleMessages(S.chat.messages);
    for (var i = 0; i < S.chat.pending.length; i++) out.push(S.chat.pending[i]);
    return out;
  }

  function shortCwd(cwd) {
    var s = String(cwd || '');
    if (!s) return '';
    var parts = s.replace(/\/+$/, '').split('/');
    if (parts.length <= 2) return s;
    return '\u2026/' + parts.slice(-2).join('/');
  }

  function tokensOf(s) {
    var t = (s && s.tokens) || null;
    if (!t) return 0;
    /* v1.6：slim 模式下 tokens 可能是纯数字（老 APK 兼容），直接当总数用 */
    if (typeof t === 'number') return t > 0 ? t : 0;
    var n = Number(t.total);
    if (!n) n = (Number(t.input) || 0) + (Number(t.output) || 0);
    return n || 0;
  }

  function modelDisplayName(m) {
    m = m || {};
    var id = String(m.model || '');
    var groups = (S.models && S.models.groups) || [];
    for (var i = 0; i < groups.length; i++) {
      if (m.provider && groups[i].id !== m.provider) continue;
      var ms = groups[i].models || [];
      for (var j = 0; j < ms.length; j++) {
        if (ms[j] && ms[j].id === id && ms[j].name) return String(ms[j].name);
      }
    }
    if (!id) return '';
    var tail = id.indexOf(':') >= 0 ? id.slice(id.lastIndexOf(':') + 1) : id;
    return tail;
  }

  function modelLabelOf(s) {
    var m = (s && s.model) || null;
    if (m && m.label) return String(m.label);
    if (m && (m.model || m.provider)) {
      var name = modelDisplayName(m) || m.model || '';
      return name + (m.reasoningEffort ? ' \u00b7 ' + m.reasoningEffort : '');
    }
    var d = S.models && S.models.def;
    if (d && (d.model || d.provider)) {
      return (modelDisplayName(d) || d.model || '') + (d.reasoningEffort ? ' \u00b7 ' + d.reasoningEffort : '');
    }
    return '';
  }

  /* running=false 不等于完成：用 bridge 的 turnFinishedAt / lastAssistantTime 判断刚结束 */
  function recentFinish(s) {
    var t = Math.max(Number(s && s.turnFinishedAt) || 0, Number(s && s.lastAssistantTime) || 0);
    return !!t && (Date.now() - t) < 120000;
  }

  function applySessions(list, serverTime) {
    if (!Array.isArray(list)) return;
    var prev = Object.create(null);
    var i;
    for (i = 0; i < S.sessions.length; i++) prev[S.sessions[i].id] = S.sessions[i];
    noteStateCaps(list);
    var clean = [];
    for (i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || !item.id) continue;
      if (item.hidden && hideSupported()) { delete S.runStart[item.id]; continue; }
      clean.push(item);
    }
    S.sessions = clean.sort(byUpdatedDesc);
    trackRunStarts();
    if (serverTime) S.serverTime = serverTime;
    if (S.chat.sessionId) {
      var cur = findSession(S.chat.sessionId);
      if (cur) S.chat.session = cur;
    }
    if (!S.readsSeeded) {
      S.readsSeeded = true;
      var hasReads = false;
      for (var rk in S.reads) { if (Object.prototype.hasOwnProperty.call(S.reads, rk)) { hasReads = true; break; } }
      if (!hasReads) markAllRead();
    }
    if (Date.now() - bootTime > 6000) {
      for (i = 0; i < S.sessions.length; i++) {
        var s = S.sessions[i];
        var p = prev[s.id];
        if (needsAny(s) && (!p || !needsAny(p)) && s.id !== S.chat.sessionId) {
          toast('\u300c' + truncate(s.title || '会话', 14) + '\u300d等待你的输入');
          haptic(15);
          break;
        }
      }
    }
  }

  /* 运行中会话的计时起点：开始跑就记，停下就清 */
  function trackRunStarts() {
    if (!S.runStart) S.runStart = {};
    for (var i = 0; i < S.sessions.length; i++) {
      var s = S.sessions[i];
      if (s && s.running) {
        if (!S.runStart[s.id]) S.runStart[s.id] = Math.min(Date.now(), updatedAtOf(s) || Date.now());
      } else if (s && s.id) {
        delete S.runStart[s.id];
      }
    }
  }

  /* /m/state?since= 增量：changed 覆盖、removed 删除 */
  function applyDelta(changed, removed, serverTime) {
    var map = Object.create(null);
    var i;
    for (i = 0; i < S.sessions.length; i++) map[S.sessions[i].id] = S.sessions[i];
    for (i = 0; i < removed.length; i++) delete map[String(removed[i])];
    var list = [];
    for (i = 0; i < changed.length; i++) {
      var c = changed[i];
      if (!c || !c.id) continue;
      map[c.id] = c;
    }
    for (var k in map) { if (Object.prototype.hasOwnProperty.call(map, k)) list.push(map[k]); }
    applySessions(list, serverTime);
    S.lastDeltaAt = Date.now();
  }

  function refreshState(opts) {
    opts = opts || {};
    S.listLoading = true;
    /* v3：带 since 走增量；老 bridge 忽略 since 返回全量，两种都在下面兼容 */
    var since = (!opts.full && S.serverTime) ? Number(S.serverTime) || 0 : 0;
    var path = '/m/state?limit=200&slim=1' + (since ? '&since=' + encodeURIComponent(since) : '');
    return api(path, { timeout: 12000, retries: 2 }).then(function (data) {
      S.listLoading = false;
      if (data && data.full === false && (Array.isArray(data.changed) || Array.isArray(data.removed))) {
        applyDelta(data.changed || [], data.removed || [], data.serverTime);
      } else {
        applySessions(data.sessions, data.serverTime);
      }
      var sig = sessionsSig();
      if (S.route === 'list' && (sig !== S.listSig || !opts.silent)) {
        S.listSig = sig;
        render();
      } else {
        S.listSig = sig;
      }
      return data;
    }).catch(function (err) {
      S.listLoading = false;
      if (!opts.silent) setBanner('error', fallbackMsg(err), { retry: true });
      if (S.route === 'list') render();
      return null;
    });
  }

  function fallbackMsg(err) {
    if (!err) return '请求失败';
    if (isApiError(err)) return err.message || '请求失败';
    return netErrorText(err);
  }

  /* ================================================================== *
   * 9. 聊天数据
   * ================================================================== */

  function setChatSession(id) {
    S.chat = newChat();
    S.chat.sessionId = id || '';
    S.chat.session = findSession(id) || null;
    S.chat.loading = true;
  }

  function openSession(id, opts) {
    if (!id) return;
    markRead(id);
    setChatSession(id);
    nav('chat', { sessionId: id }, opts);
  }

  function loadChat(sid, opts) {
    opts = opts || {};
    if (!sid) return Promise.resolve(null);
    var seq = ++S.chat.reqSeq;
    S.chat.loading = true;
    if (!opts.silent) render();
    return api('/m/session/' + encodeURIComponent(sid) + '?limit=' + S.chat.limit, {
      timeout: 14000,
      retries: 2
    }).then(function (data) {
      if (seq !== S.chat.reqSeq || S.chat.sessionId !== sid) return null;
      S.chat.loading = false;
      S.chat.error = null;
      S.chat.session = data.session || S.chat.session;
      S.chat.messages = Array.isArray(data.messages) ? data.messages.slice() : [];
      S.chat.hasMore = !!data.hasMore;
      /* v3：记住增量游标，供 /m/stream + /since 续拉 */
      var seqMax = maxSeqOf(S.chat.messages);
      S.chat.lastSeq = Number(data.lastSeq) || seqMax;
      S.chat.cursor = Math.max(Number(data.cursor) || 0, S.chat.lastSeq);
      if (Array.isArray(data.deliverables)) S.chat.deliverables = data.deliverables;
      /* 思考中计时：进入已在运行的会话时，用 updatedAt 近似起点（限最近 3 小时） */
      if (S.chat.session && S.chat.session.running) {
        if (!S.chat.runStartAt) {
          var startedAt = Number(S.chat.session.updatedAt) || Date.now();
          S.chat.runStartAt = Math.max(Date.now() - 3 * 3600000, Math.min(Date.now(), startedAt));
        }
      } else {
        S.chat.runStartAt = 0;
      }
      if (S.chat.sessionId === sid && S.route === 'chat' && !document.hidden) markRead(sid);
      if (S.chat.sessionId === sid && S.route === 'chat') startChatStream(sid);
      prunePending();
      var sig = chatSig();
      if (S.route === 'chat' && (sig !== S.chat.lastSig || !opts.silent)) {
        S.chat.lastSig = sig;
        render();
      } else {
        S.chat.lastSig = sig;
      }
      return data;
    }).catch(function (err) {
      if (seq !== S.chat.reqSeq || S.chat.sessionId !== sid) return null;
      S.chat.loading = false;
      S.chat.error = fallbackMsg(err);
      if (!opts.silent) setBanner('error', '加载消息失败：' + S.chat.error, { retry: true });
      if (S.route === 'chat') render();
      return null;
    });
  }

  function prunePending() {
    if (!S.chat.pending.length) return;
    var server = S.chat.messages;
    S.chat.pending = S.chat.pending.filter(function (p) {
      for (var i = server.length - 1; i >= 0 && i >= server.length - 8; i--) {
        var m = server[i];
        var sameText = String(m.text || '').trim() === String(p.text || '').trim();
        if (m.role === 'user' && (sameText || (!m.text && p.onlyAttachments))
          && Math.abs((m.time || 0) - p.time) < 5 * 60000) return false;
      }
      return true;
    });
  }

  function loadMoreHistory() {
    var c = S.chat;
    if (!c.sessionId || c.loadingMore) return;
    if (!c.hasMore && !c.forceMore) { hidePull(); return; }
    var sc = document.querySelector('#app [data-scroll="chat"]');
    c.adjustScroll = sc ? { height: sc.scrollHeight, top: sc.scrollTop } : null;
    c.loadingMore = true;
    c.limit = Math.min(600, c.limit + 40);
    c.scrollPinned = false;
    loadChat(c.sessionId, { silent: false }).then(function () { c.loadingMore = false; });
  }

  function attachmentsReady() {
    var out = [];
    for (var i = 0; i < S.chat.files.length; i++) {
      var f = S.chat.files[i];
      if (f && f.status === 'done' && f.receiptId) out.push(f);
    }
    return out;
  }

  function hasUploading() {
    for (var i = 0; i < S.chat.files.length; i++) {
      if (S.chat.files[i] && S.chat.files[i].status === 'uploading') return true;
    }
    return false;
  }

  function sendPrompt() {
    var sid = S.chat.sessionId;
    if (!sid) return;
    if (S.chat.sending) return;
    var text = String(S.chat.draft || '').trim();
    var atts = attachmentsReady();
    if (!text && !atts.length) {
      if (hasUploading()) toast('附件还在上传，稍等一下');
      return;
    }
    if (hasUploading()) { toast('附件还在上传，稍等一下'); return; }
    var body = { mode: S.chat.steer ? 'steer' : 'queue' };
    if (text) body.text = text;
    if (atts.length) {
      body.attachments = atts.map(function (f) { return { kind: f.kind, receiptId: f.receiptId }; });
    }
    var pendingAtts = atts.map(function (f) {
      return { kind: f.kind, name: f.name, bytes: f.bytes, receiptId: f.receiptId, localThumb: f.thumb || '' };
    });
    S.chat.draft = '';
    S.chat.sending = true;
    S.chat.scrollPinned = true;
    S.chat.pending.push({
      id: 'local-' + Date.now(),
      role: 'user',
      text: text,
      onlyAttachments: !text && !!pendingAtts.length,
      time: Date.now(),
      pending: true,
      attachments: pendingAtts
    });
    S.chat.files = [];
    render();
    api('/m/session/' + encodeURIComponent(sid) + '/prompt', {
      method: 'POST',
      body: body,
      timeout: 30000,
      retries: 2
    }).then(function () {
      S.chat.sending = false;
      if (S.chat.session) S.chat.session.running = true;
      if (!S.chat.runStartAt) S.chat.runStartAt = Date.now();
      haptic(8);
      return loadChat(sid, { silent: true });
    }).catch(function (err) {
      S.chat.sending = false;
      var last = S.chat.pending[S.chat.pending.length - 1];
      if (last && last.text === text) { last.pending = false; last.failed = true; }
      setBanner('error', '发送失败：' + fallbackMsg(err), { retry: false });
      render();
    });
  }

  function cancelRun() {
    var sid = S.chat.sessionId;
    if (!sid) return;
    api('/m/session/' + encodeURIComponent(sid) + '/cancel', {
      method: 'POST', timeout: 15000, retries: 2
    }).then(function () {
      toast('已请求停止');
      if (S.chat.session) S.chat.session.running = false;
      S.chat.runStartAt = 0;
      return loadChat(sid, { silent: true });
    }).catch(function (err) {
      setBanner('error', '停止失败：' + fallbackMsg(err), { retry: false });
    });
  }

  function openRename(id, title) {
    if (!id) return;
    openModal({ kind: 'rename', sessionId: id, value: String(title || '') });
  }

  function doRename(sid, title) {
    title = String(title || '').trim();
    if (!sid) return;
    if (!title) { toast('标题不能为空'); return; }
    api('/m/session/' + encodeURIComponent(sid) + '/rename', {
      method: 'POST', body: { title: title }, timeout: 15000, retries: 2
    }).then(function () {
      var s = findSession(sid);
      if (s) s.title = title;
      if (S.chat.sessionId === sid && S.chat.session) S.chat.session.title = title;
      toast('已重命名');
      render();
    }).catch(function (err) {
      setBanner('error', '重命名失败：' + fallbackMsg(err), { retry: false });
    });
  }

  function loadMeta() {
    if (S.meta.loading) return;
    S.meta.loading = true;
    api('/m/meta', { timeout: 10000, retries: 2 }).then(function (m) {
      S.meta.loading = false;
      S.meta.defaultCwd = m.defaultCwd || '';
      S.meta.recentCwds = Array.isArray(m.recentCwds) ? m.recentCwds : [];
      S.meta.bridgeVersion = m.bridgeVersion || '';
      S.meta.uptimeSec = m.uptimeSec || 0;
      S.meta.loaded = true;
      if (!S.form.newCwd && S.meta.defaultCwd) S.form.newCwd = S.meta.defaultCwd;
      if (S.route === 'new') render();
    }).catch(function (err) {
      S.meta.loading = false;
      if (S.route === 'new') setBanner('error', '读取默认目录失败：' + fallbackMsg(err), { retry: true });
    });
  }

  function createSession() {
    if (S.form.creating) return;
    var text = String(S.form.newText || '').trim();
    var cwd = String(S.form.newCwd || '').trim();
    var body = {};
    if (text) body.text = text;
    if (cwd) body.cwd = cwd;
    S.form.creating = true;
    render();
    api('/m/new', { method: 'POST', body: body, timeout: 30000, retries: 2 }).then(function (res) {
      S.form.creating = false;
      var sid = res && (res.sessionId || res.id);
      if (!sid) throw new ApiError('服务器没有返回会话 ID', 0);
      S.form.newText = '';
      toast('会话已创建');
      openSession(sid, { replace: true });
      refreshState({ silent: true });
    }).catch(function (err) {
      S.form.creating = false;
      setBanner('error', '创建会话失败：' + fallbackMsg(err), { retry: false });
      render();
    });
  }

  function testConnection() {
    if (S.connTesting) return;
    syncConnectForm();
    if (!normalizeBaseUrl(S.config.serverUrl)) { toast('请填写服务器地址'); return; }
    if (!String(S.config.token || '').trim()) { toast('请填写访问令牌'); return; }
    S.connTesting = true;
    S.health.state = 'checking';
    render();
    api('/m/health', { timeout: 7000, retries: 2 }).then(function (h) {
      S.health.bridge = h.bridge || '';
      S.health.dsh = !!h.dsh;
      setHealth('ok');
      return api('/m/state?limit=1', { timeout: 10000, retries: 2 }).then(function () {
        S.config.serverUrl = normalizeBaseUrl(S.config.serverUrl);
        persistConfig();
        S.connTesting = false;
        toast('连接成功');
        nav('list', null, { replace: true });
        refreshState({ silent: true });
        startSse();
      });
    }).catch(function (err) {
      S.connTesting = false;
      var st = isApiError(err) ? err.status : 0;
      if (st === 401 || st === 403) {
        setHealth('auth');
        toast('令牌无效，请检查访问令牌');
      } else if (st === 429) {
        setHealth('auth');
        toast('尝试次数过多，请等 15 分钟再试（或重启 NAS 上的 dsh-bridge）');
      } else {
        setHealth('down');
      }
      render();
    });
  }

  /* ================================================================== *
   * 10. 模型目录与切换（GET /m/models，缓存 5 分钟）
   * ================================================================== */

  function loadModels(force) {
    var now = Date.now();
    if (!force && S.models.at && now - S.models.at < MODELS_TTL) return Promise.resolve(S.models);
    if (S.models.loading && S.models.promise) return S.models.promise;
    S.models.loading = true;
    S.models.promise = api('/m/models', { timeout: 12000, retries: 1 }).then(function (data) {
      S.models.loading = false;
      S.models.at = Date.now();
      S.models.def = (data && data.default) || null;
      S.models.groups = Array.isArray(data && data.groups) ? data.groups : [];
      S.models.failures = Array.isArray(data && data.failures) ? data.failures : [];
      S.models.unsupported = false;
      S.models.loaded = true;
      return S.models;
    }).catch(function (err) {
      S.models.loading = false;
      S.models.at = 0;
      if (isApiError(err) && (err.status === 404 || err.status === 405)) S.models.unsupported = true;
      return S.models;
    });
    return S.models.promise;
  }

  function currentGroupModels() {
    var groups = S.models.groups || [];
    for (var i = 0; i < groups.length; i++) {
      if (groups[i].id === S.pick.provider) return groups[i].models || [];
    }
    return groups.length ? (groups[0].models || []) : [];
  }

  function currentModelEntry() {
    var list = currentGroupModels();
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === S.pick.model) return list[i];
    return null;
  }

  function effortListOf(entry) {
    var r = entry && entry.reasoning;
    if (!r || !Array.isArray(r.efforts)) return [];
    var out = [];
    for (var i = 0; i < r.efforts.length; i++) if (r.efforts[i] && r.efforts[i].id) out.push(r.efforts[i]);
    return out;
  }

  function effortIds(entry) {
    var list = effortListOf(entry);
    var out = [];
    for (var i = 0; i < list.length; i++) out.push(String(list[i].id));
    return out;
  }

  function pickProvider(pid) {
    S.pick.provider = String(pid || '');
    var list = currentGroupModels();
    var keep = false;
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === S.pick.model) keep = true;
    if (!keep) {
      S.pick.model = list.length && list[0] ? String(list[0].id) : '';
      S.pick.effort = '';
      var e = currentModelEntry();
      var def = (e && e.reasoning && e.reasoning.defaultEffort) || '';
      var ids = effortIds(e);
      S.pick.effort = ids.length ? (def && ids.indexOf(def) >= 0 ? def : ids[0]) : '';
    }
    renderModal();
  }

  function pickModelOption(mid) {
    S.pick.model = String(mid || '');
    var e = currentModelEntry();
    var ids = effortIds(e);
    var def = (e && e.reasoning && e.reasoning.defaultEffort) || '';
    if (!ids.length) S.pick.effort = '';
    else if (ids.indexOf(S.pick.effort) < 0) S.pick.effort = ids.indexOf(def) >= 0 ? def : ids[0];
    renderModal();
  }

  function pickEffort(eid) {
    S.pick.effort = String(eid || '');
    renderModal();
  }

  function openModelPicker() {
    if (!S.chat.sessionId) return;
    var cur = (S.chat.session && S.chat.session.model) || S.models.def || {};
    S.pick = {
      provider: String(cur.provider || ''),
      model: String(cur.model || ''),
      effort: String(cur.reasoningEffort || ''),
      busy: false
    };
    openModal({ kind: 'model' });
    loadModels(false).then(function () {
      var groups = S.models.groups || [];
      if (!S.pick.provider) {
        if (S.models.def && S.models.def.provider) S.pick.provider = S.models.def.provider;
        else if (groups.length) S.pick.provider = groups[0].id;
      }
      if (!S.pick.model && groups.length) {
        var list = currentGroupModels();
        var dw = S.models.def && S.models.def.model;
        var pick = '';
        for (var i = 0; i < list.length; i++) { if (dw && list[i].id === dw) { pick = dw; break; } }
        S.pick.model = pick || (list[0] ? String(list[0].id) : '');
      }
      var e = currentModelEntry();
      var ids = effortIds(e);
      if (ids.length && ids.indexOf(S.pick.effort) < 0) {
        var def = (e && e.reasoning && e.reasoning.defaultEffort) || '';
        S.pick.effort = ids.indexOf(def) >= 0 ? def : ids[0];
      }
      if (S.modal && S.modal.kind === 'model') renderModal();
    });
  }

  function confirmModel() {
    var p = S.pick;
    var sid = S.chat.sessionId;
    if (!sid || !p || !p.model || p.busy) return;
    p.busy = true;
    renderModal();
    var body = { provider: p.provider, model: p.model };
    if (p.effort) body.reasoningEffort = p.effort;
    api('/m/session/' + encodeURIComponent(sid) + '/model', {
      method: 'POST', body: body, timeout: 20000, retries: 1
    }).then(function (res) {
      p.busy = false;
      var sel = (res && res.selected) || body;
      var label = sel.label || ((modelDisplayName(sel) || sel.model || '') + (sel.reasoningEffort ? ' \u00b7 ' + sel.reasoningEffort : ''));
      var mm = {
        provider: sel.provider || body.provider,
        model: sel.model || body.model,
        reasoningEffort: sel.reasoningEffort || body.reasoningEffort || '',
        label: label
      };
      if (S.chat.session) S.chat.session.model = mm;
      var s = findSession(sid);
      if (s) s.model = mm;
      S.chat.lastSig = '';
      closeModal();
      toast('已切换：' + label);
      render();
    }).catch(function (err) {
      p.busy = false;
      setBanner('error', '切换模型失败：' + fallbackMsg(err), { retry: false });
      if (S.modal && S.modal.kind === 'model') renderModal();
    });
  }

  /* ================================================================== *
   * 11. 附件：选择 / 压缩 / 上传
   * ================================================================== */

  var attSeq = 0;

  function attachKey() { return 'att' + (++attSeq) + '-' + Date.now().toString(36); }

  function pickFileInput(which) {
    var id = which === 'image' ? 'f-image' : 'f-file';
    var el = document.getElementById(id);
    if (el) {
      try { el.value = ''; } catch (e) { /* 忽略 */ }
      try { el.click(); return; } catch (e) { /* 回退原生选择器 */ }
    }
    /* 老 WebView 不响应 <input type=file> 时用原生选择器（DshHost.pickFile，可选接口） */
    if (hostHas('pickFile')) {
      try {
        HOST.pickFile(which === 'image' ? 'image/*' : '*/*', true, 'pick-' + Date.now());
        return;
      } catch (e2) { /* 回退 */ }
    }
    toast('当前环境不支持选择文件');
  }

  function jpegName(name) {
    var s = String(name || 'image');
    var dot = s.lastIndexOf('.');
    if (dot > 0) s = s.slice(0, dot);
    return s + '.jpg';
  }

  function readFileBase64(file) {
    return new Promise(function (resolve, reject) {
      if (typeof FileReader !== 'function') { reject(new Error('当前环境不支持读取文件')); return; }
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result || '');
        var comma = s.indexOf(',');
        resolve(comma >= 0 ? s.slice(comma + 1) : s);
      };
      fr.onerror = function () { reject(new Error('读取文件失败')); };
      fr.readAsDataURL(file);
    });
  }

  function makeThumb(srcCanvas) {
    try {
      var w = srcCanvas.width, h = srcCanvas.height;
      var scale = Math.min(1, 120 / Math.max(w, h));
      var c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(w * scale));
      c.height = Math.max(1, Math.round(h * scale));
      var ctx = c.getContext && c.getContext('2d');
      if (!ctx) return '';
      ctx.drawImage(srcCanvas, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.7);
    } catch (e) { return ''; }
  }

  /* 图片先 canvas 压到长边 <=1600px、JPEG 0.85，再 base64 上传 */
  function compressImage(file) {
    return new Promise(function (resolve) {
      if (typeof Image !== 'function' || typeof document === 'undefined' || !document.createElement) { resolve(null); return; }
      if (typeof URL === 'undefined' || !URL.createObjectURL) { resolve(null); return; }
      var url;
      try { url = URL.createObjectURL(file); } catch (e) { resolve(null); return; }
      var img = new Image();
      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        try { URL.revokeObjectURL(url); } catch (e) { /* 忽略 */ }
        resolve(v);
      }
      img.onload = function () {
        try {
          var w = img.naturalWidth || img.width || 0;
          var h = img.naturalHeight || img.height || 0;
          if (!w || !h) { finish(null); return; }
          var scale = Math.min(1, IMG_MAX_EDGE / Math.max(w, h));
          var tw = Math.max(1, Math.round(w * scale));
          var th = Math.max(1, Math.round(h * scale));
          var canvas = document.createElement('canvas');
          canvas.width = tw;
          canvas.height = th;
          var ctx = canvas.getContext && canvas.getContext('2d');
          if (!ctx) { finish(null); return; }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, tw, th);
          ctx.drawImage(img, 0, 0, tw, th);
          var dataUrl = canvas.toDataURL('image/jpeg', IMG_QUALITY);
          var b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
          finish({
            dataBase64: b64,
            mediaType: 'image/jpeg',
            bytes: Math.round(b64.length * 0.75),
            thumb: makeThumb(canvas),
            name: jpegName(file.name)
          });
        } catch (e) { finish(null); }
      };
      img.onerror = function () { finish(null); };
      img.src = url;
    });
  }

  function uploadAttachment(item) {
    var sid = S.chat.sessionId;
    if (!sid) { item.status = 'error'; item.err = '会话已关闭'; render(); return Promise.resolve(item); }
    item.status = 'uploading';
    render();
    return api('/m/session/' + encodeURIComponent(sid) + '/attach', {
      method: 'POST',
      body: {
        name: item.name,
        mediaType: item.mediaType,
        kind: item.kind,
        dataBase64: item.dataBase64
      },
      timeout: 90000,
      retries: 1
    }).then(function (res) {
      item.receiptId = String((res && (res.receiptId || res.id)) || '');
      item.status = item.receiptId ? 'done' : 'error';
      if (!item.receiptId) item.err = '服务器没有返回 receiptId';
      if (res && res.bytes) item.bytes = Number(res.bytes) || item.bytes;
      if (res && res.name) item.name = String(res.name);
      item.dataBase64 = '';
      S.chat.scrollPinned = true;
      render();
      return item;
    }).catch(function (err) {
      item.status = 'error';
      item.err = fallbackMsg(err);
      item.dataBase64 = '';
      render();
      return item;
    });
  }

  function prepareAttachment(item, file) {
    var isImg = item.kind === 'image';
    var task = isImg ? compressImage(file) : Promise.resolve(null);
    task.then(function (res) {
      if (res && res.dataBase64) {
        item.dataBase64 = res.dataBase64;
        item.mediaType = res.mediaType || item.mediaType;
        item.bytes = res.bytes || item.bytes;
        item.thumb = res.thumb || '';
        item.name = res.name || item.name;
        return uploadAttachment(item);
      }
      return readFileBase64(file).then(function (b64) {
        item.dataBase64 = b64;
        if (!item.mediaType && isImg) item.mediaType = 'image/jpeg';
        return uploadAttachment(item);
      });
    }).catch(function (err) {
      item.status = 'error';
      item.err = (err && err.message) || '读取失败';
      render();
    });
  }

  function handlePickedFiles(list, kind) {
    if (!list || !list.length) return;
    if (!S.chat.sessionId) { toast('先打开一个会话'); return; }
    var i;
    for (i = 0; i < list.length; i++) {
      var file = list[i];
      if (!file) continue;
      var item = {
        key: attachKey(),
        kind: kind === 'image' ? 'image' : 'file',
        name: file.name || ('附件' + (i + 1)),
        mediaType: file.type || '',
        bytes: file.size || 0,
        status: 'reading',
        receiptId: '',
        err: '',
        thumb: '',
        dataBase64: ''
      };
      S.chat.files.push(item);
      if (item.bytes > MAX_FILE_BYTES) {
        item.status = 'error';
        item.err = '超过 12MB';
        toast('「' + truncate(item.name, 16) + '」超过 12MB，已跳过');
        continue;
      }
      prepareAttachment(item, file);
    }
    S.chat.scrollPinned = true;
    render();
  }

  function removeAttachment(key) {
    var out = [];
    for (var i = 0; i < S.chat.files.length; i++) {
      if (S.chat.files[i] && S.chat.files[i].key !== key) out.push(S.chat.files[i]);
    }
    S.chat.files = out;
    render();
  }

  function composerFilesHtml() {
    var files = S.chat.files || [];
    if (!files.length) return '';
    var out = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f) continue;
      var busy = f.status === 'uploading' || f.status === 'reading';
      var cls = busy ? ' uploading' : (f.status === 'error' ? ' bad' : '');
      var size = busy ? '上传中…' : (f.status === 'error' ? (f.err || '上传失败') : fmtBytes(f.bytes));
      var spin = busy ? '<span class="att-spin"><span class="spinner"></span></span>' : '';
      var xBtn = '<button class="att-x" data-act="rm-att" data-key="' + esc(f.key) + '" aria-label="移除附件">✕</button>';
      if (f.kind === 'image') {
        var src = f.thumb || '';
        out.push('<div class="att-chip img' + cls + '">'
          + (src ? '<img class="att-thumb" src="' + esc(src) + '" alt="">' : '<span class="att-ph">图片</span>')
          + spin + xBtn + '</div>');
      } else {
        out.push('<div class="att-chip file' + cls + '">'
          + '<span class="att-icon">' + ICON.file + '</span>'
          + '<span class="att-main"><span class="att-name ellipsis">' + esc(f.name) + '</span>'
          + '<span class="att-size">' + esc(size) + '</span></span>'
          + xBtn + '</div>');
      }
    }
    return '<div class="attach-row">' + out.join('') + '</div>';
  }

  /* ================================================================== *
   * 12. 成果文件
   * ================================================================== */

  var IMG_EXT = { png: 1, jpg: 1, jpeg: 1, gif: 1, webp: 1, bmp: 1, svg: 1, avif: 1 };
  var TXT_EXT = { txt: 1, md: 1, markdown: 1, json: 1, jsonl: 1, js: 1, mjs: 1, cjs: 1, ts: 1, css: 1,
    html: 1, htm: 1, log: 1, sh: 1, bash: 1, py: 1, yml: 1, yaml: 1, xml: 1, csv: 1, tsv: 1,
    toml: 1, ini: 1, conf: 1, env: 1, sql: 1, java: 1, c: 1, h: 1, cpp: 1, go: 1, rs: 1, rb: 1, php: 1, tsx: 1, jsx: 1, vue: 1, svelte: 1, kt: 1, swift: 1, cs: 1, ps1: 1 };

  function extOf(name) {
    var s = String(name || '');
    var dot = s.lastIndexOf('.');
    if (dot < 0 || dot === s.length - 1) return '';
    return s.slice(dot + 1).toLowerCase();
  }

  function deliverableKind(name) {
    var ext = extOf(name);
    if (IMG_EXT[ext]) return 'image';
    if (TXT_EXT[ext]) return 'text';
    return 'other';
  }

  function deliverableIcon(name) {
    var k = deliverableKind(name);
    if (k === 'image') return ICON.image;
    if (k === 'text') return ICON.file;
    return ICON.pkg;
  }

  function deliverables() {
    return Array.isArray(S.chat.deliverables) ? S.chat.deliverables : [];
  }

  function deliverableCount() {
    var n = deliverables().length;
    var s = S.chat.session || findSession(S.chat.sessionId) || {};
    var server = Number(s.deliverableCount) || 0;
    return Math.max(n, server);
  }

  function fileUrlOf(sid, p, download) {
    var base = normalizeBaseUrl(S.config && S.config.serverUrl);
    var q = 'sid=' + encodeURIComponent(sid || '') + '&path=' + encodeURIComponent(String(p || ''));
    if (download) q += '&download=1';
    var t = String((S.config && S.config.token) || '');
    if (t) q += '&t=' + encodeURIComponent(t);
    return base + '/m/file?' + q;
  }

  function blobUrlOf(sid, attachmentId, download) {
    var base = normalizeBaseUrl(S.config && S.config.serverUrl);
    var q = 'sid=' + encodeURIComponent(sid || '') + '&id=' + encodeURIComponent(String(attachmentId || ''));
    if (download) q += '&download=1';
    var t = String((S.config && S.config.token) || '');
    if (t) q += '&t=' + encodeURIComponent(t);
    return base + '/m/blob?' + q;
  }

  function downloadFile(url, name, requestId) {
    if (hostHas('download')) {
      try { HOST.download(String(url), String(name || ''), String(requestId || ('dl-' + Date.now()))); return true; } catch (e) { /* 回退 */ }
    }
    try {
      if (typeof W.open === 'function') { W.open(String(url), '_blank'); return true; }
    } catch (e) { /* 忽略 */ }
    toast('当前环境无法下载，请复制链接在浏览器打开');
    return false;
  }

  W.onHostDownload = function (requestId, ok, text) {
    if (ok) toast('已保存到下载目录');
    else setBanner('error', '下载失败' + (text ? '：' + String(text) : ''), { retry: false });
  };

  function openDeliverables() {
    openModal({ kind: 'deliverables' });
    if (!deliverables().length && S.chat.sessionId) {
      loadChat(S.chat.sessionId, { silent: true }).then(function () {
        if (S.modal && S.modal.kind === 'deliverables') renderModal();
      });
    }
  }

  function openDeliverableByIdx(idx) {
    var items = deliverables();
    var it = items[Number(idx)];
    if (!it) return;
    if (it.exists === false) { toast('文件已被删除：' + truncate(String(it.name || ''), 16)); return; }
    var sid = S.chat.sessionId;
    var kind = deliverableKind(it.name);
    if (kind === 'image' && it.path) {
      S.view = { title: String(it.name || '图片'), kind: 'image', src: fileUrlOf(sid, it.path), path: it.path, name: it.name, text: '', loading: false, clipped: false };
      openModal({ kind: 'viewer' });
      return;
    }
    if (kind === 'text' && it.path) {
      S.view = { title: String(it.name || '文本'), kind: 'text', src: '', path: it.path, name: it.name, text: '', loading: true, clipped: false };
      openModal({ kind: 'viewer' });
      var pendingView = S.view;
      apiRaw('/m/file?sid=' + encodeURIComponent(sid) + '&path=' + encodeURIComponent(it.path), 25000)
        .then(function (text) {
          if (S.view !== pendingView) return;
          var cut = sliceByBytes(text, TEXT_PREVIEW_BYTES);
          S.view.text = cut.text;
          S.view.isHtml = /[.]html?$/i.test(String(it.name || '')) && !cut.clipped;
          S.view.showHtml = S.view.isHtml;
          S.view.clipped = cut.clipped;
          S.view.loading = false;
          if (S.modal && S.modal.kind === 'viewer') renderModal();
        })
        .catch(function (err) {
          S.view.loading = false;
          if (S.view !== pendingView) return;
          S.view.text = '读取失败：' + fallbackMsg(err);
          if (S.modal && S.modal.kind === 'viewer') renderModal();
        });
      return;
    }
    if (!it.path) { toast('这个成果没有可下载的路径'); return; }
    if (downloadFile(fileUrlOf(sid, it.path, true), it.name, 'dl-' + Date.now())) toast('已开始下载 ' + truncate(it.name || '', 18));
  }

  /* 成果文件：直接下载（不经过预览） */
  function saveDeliverable(idx) {
    var it = deliverables()[Number(idx)];
    if (!it) { toast('这个成果已经不在列表里'); return; }
    if (it.exists === false) { toast('文件已被删除：' + truncate(String(it.name || ''), 16)); return; }
    if (!it.path) { toast('这个成果没有可下载的路径'); return; }
    var name = String(it.name || it.path.split('/').pop() || 'deliverable');
    downloadFile(fileUrlOf(S.chat.sessionId, it.path, true), name, 'dl-' + Date.now());
    toast('开始下载 ' + truncate(name, 18));
  }

  /* 预览弹层里的「下载到手机」：成果文件走 /m/file，聊天附件走 /m/blob */
  function saveView() {
    var v = S.view || {};
    var name = String(v.name || v.title || 'download');
    var url = '';
    if (v.path) url = fileUrlOf(S.chat.sessionId, v.path, true);
    else if (v.src) url = String(v.src).indexOf('download=1') >= 0 ? String(v.src) : (String(v.src) + (String(v.src).indexOf('?') >= 0 ? '&' : '?') + 'download=1');
    if (!url) { toast('没有可下载的地址'); return; }
    downloadFile(url, name, 'dl-' + Date.now());
    toast('开始下载 ' + truncate(name, 18));
  }

  function deliverableSheetHtml() {
    var items = deliverables();
    var head = '<div class="sheet-head"><div class="sheet-title">成果文件 · ' + deliverableCount() + '</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>';
    var body;
    if (!items.length) {
      body = '<div class="sheet-note">这个会话还没有成果文件。'
        + (deliverableCount() ? '服务器报告 ' + deliverableCount() + ' 个，正在刷新…' : '') + '</div>';
    } else {
      var rows = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i] || {};
        var desc = String(it.description || '');
        var missing = it.exists === false;
        var canDl = !!it.path && !missing;
        rows.push('<div class="deliv-item' + (missing ? ' missing' : '') + '">'
          + '<button class="deliv-open" data-act="open-deliverable" data-idx="' + i + '">'
          + '<span class="deliv-icon">' + deliverableIcon(it.name) + '</span>'
          + '<span class="deliv-main"><span class="deliv-name ellipsis">' + esc(it.name || it.path || '未命名') + '</span>'
          + (desc ? '<span class="deliv-desc ellipsis">' + esc(truncate(desc, 80)) + '</span>' : '')
          + '</span>'
          + '</button>'
          + '<span class="deliv-size">' + esc(missing ? '已删除' : fmtBytes(it.size)) + '</span>'
          + (canDl ? '<button class="icon-btn deliv-dl" data-act="save-deliv" data-idx="' + i + '" aria-label="下载 ' + esc(it.name || '') + '" title="下载到手机">' + ICON.download + '</button>' : '')
          + '</div>');
      }
      body = '<div class="sheet-list">' + rows.join('') + '</div>';
    }
    return '<div class="sheet">' + head + body + '</div>';
  }

  function viewerSheetHtml() {
    var v = S.view || {};
    var head = '<div class="sheet-head"><div class="sheet-title ellipsis">' + esc(v.title || '预览') + '</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>';
    var body;
    if (v.kind === 'image') {
      body = '<div class="viewer-body image"><img class="view-img" src="' + esc(v.src) + '" alt="' + esc(v.title || '图片') + '"></div>';
    } else if (v.loading) {
      body = '<div class="viewer-body"><div class="center-hint"><span class="spinner"></span> 读取中…</div></div>';
    } else {
      body = '<div class="viewer-body"><pre class="view-text">' + esc(v.text || '') + '</pre></div>';
    }
    var toggle = '';
    if (v.isHtml) {
      toggle = '<div class="sheet-note"><button class="btn ghost" data-act="toggle-html-preview">' + (v.showHtml ? '查看源码' : '预览网页') + '</button> · 离线预览：不运行脚本、不加载外部资源。</div>';
      if (v.showHtml) {
        var policy = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'";
        var staticDoc = document.createElement('template');
        staticDoc.innerHTML = v.text;
        staticDoc.content.querySelectorAll('meta, script, link, base, a, area, form, iframe, frame, object, embed, svg, template').forEach(function (node) {
          if (node.matches('a, area')) { node.removeAttribute('href'); node.removeAttribute('ping'); }
          else if (node.matches('form')) { node.removeAttribute('action'); }
          else node.remove();
        });
        var doc = '<!doctype html><meta http-equiv="Content-Security-Policy" content="' + policy + '">' + staticDoc.innerHTML;
        body = '<div class="viewer-body"><iframe class="view-html" sandbox="" referrerpolicy="no-referrer" title="静态 HTML 预览" srcdoc="' + esc(doc) + '"></iframe></div>';
      }
    }
    var note = (!v.loading && v.clipped) ? '<div class="sheet-note">只显示前 200KB，完整内容请下载。</div>' : '';
    var dl = (v.path || v.src)
      ? '<div class="sheet-foot"><button class="btn ghost grow" data-act="sheet-close">关闭</button>'
        + '<button class="btn primary grow" data-act="save-view">' + ICON.download + ' 下载到手机</button></div>'
      : '';
    return '<div class="sheet viewer-sheet">' + head + toggle + body + note + dl + '</div>';
  }

  /* ================================================================== *
   * 13. 消息 parts：思考过程 / 工具调用 / 附件
   * ================================================================== */

  function msgKey(m) {
    if (!m) return '';
    if (m.id) return String(m.id);
    if (m.seq != null) return 's' + m.seq;
    return String(m.role || 'm') + '-' + String(m.time || 0);
  }

  function partsOf(m) {
    if (!m) return [];
    if (Array.isArray(m.parts) && m.parts.length) return m.parts;
    var out = [];
    if (m.reasoning) out.push({ type: 'reasoning', text: String(m.reasoning) });
    if (m.text) out.push({ type: 'text', text: String(m.text) });
    var atts = Array.isArray(m.attachments) ? m.attachments : [];
    for (var i = 0; i < atts.length; i++) {
      var a = atts[i] || {};
      var kind = a.type || a.kind;
      if (kind === 'image' || kind === 'file') out.push({ type: kind, attachment: a.attachment || a });
    }
    if (!out.length && m.text) out.push({ type: 'text', text: String(m.text) });
    return out;
  }

  /* 把 parts 合并成渲染块：多个 reasoning 合并、多个 tool 合并成一组、相邻 text 合并 */
  function blocksOf(m) {
    var parts = partsOf(m);
    var out = [];
    var toolBlock = null;
    var reasoningBlock = null;
    var i;
    for (i = 0; i < parts.length; i++) {
      var p = parts[i] || {};
      var last = out.length ? out[out.length - 1] : null;
      if (p.type === 'reasoning') {
        var text = String(p.text == null ? '' : p.text);
        if (!text) continue;
        /* 多个 reasoning 段合并成一条折叠条 */
        if (reasoningBlock) reasoningBlock.text += '\n\n' + text;
        else {
          reasoningBlock = { type: 'reasoning', text: text };
          out.push(reasoningBlock);
        }
      } else if (p.type === 'tool') {
        if (!toolBlock) {
          toolBlock = { type: 'tool', items: [] };
          out.push(toolBlock);
        }
        toolBlock.items.push(p);
      } else if (p.type === 'image' || p.type === 'file') {
        out.push({ type: 'att', kind: p.type, att: p.attachment || p });
      } else if (p.type === 'text') {
        var tx = String(p.text == null ? '' : p.text);
        if (!tx) continue;
        if (last && last.type === 'text') last.text += '\n\n' + tx;
        else out.push({ type: 'text', text: tx });
      }
    }
    return out;
  }

  function foldOpen(key) { return !!S.fold[key]; }

  function toggleFold(key) {
    S.fold[key] = !S.fold[key];
    render();
  }

  function reasoningFoldHtml(key, text) {
    var body = String(text == null ? '' : text);
    var len = body.replace(/\s+/g, '').length;
    var k = key + ':r';
    var open = foldOpen(k);
    return '<div class="fold reasoning' + (open ? ' open' : '') + '">'
      + '<button class="fold-btn" data-act="toggle-fold" data-key="' + esc(k) + '" aria-expanded="' + (open ? 'true' : 'false') + '">'
      + '<span class="fold-title">' + ICON.think + ' 思考过程 · ' + len + ' 字</span>'
      + '<span class="fold-caret">' + (open ? '▾' : '▸') + '</span></button>'
      + (open ? '<div class="fold-body mono">' + esc(body) + '</div>' : '')
      + '</div>';
  }

  function toolHeadLabel(items) {
    var names = [];
    var i;
    for (i = 0; i < items.length; i++) {
      var n = items[i] && items[i].name ? String(items[i].name) : '工具';
      if (names.indexOf(n) < 0) names.push(n);
    }
    var first = names.length ? names[0] : '工具';
    return items.length > 1 ? first + ' 等 ' + items.length + ' 步' : first;
  }

  function toolFoldHtml(key, items) {
    var k = key + ':t';
    var open = foldOpen(k);
    var body = '';
    if (open) {
      var rows = [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i] || {};
        var args = it.args == null ? '' : String(it.args);
        var res = it.result == null ? '' : String(it.result);
        rows.push('<div class="tool-item' + (it.isError ? ' bad' : '') + '">'
          + '<div class="tool-name">' + (i + 1) + '. ' + esc(it.name || '工具') + '</div>'
          + (args ? '<div class="tool-args mono">' + esc(truncate(args, 400)) + '</div>' : '')
          + (res ? '<div class="tool-res mono">' + esc(truncate(res, 400)) + '</div>'
            : '<div class="tool-res mono dim">（无结果）</div>')
          + '</div>');
      }
      body = '<div class="fold-body tools">' + rows.join('') + '</div>';
    }
    return '<div class="fold tools' + (open ? ' open' : '') + '">'
      + '<button class="fold-btn" data-act="toggle-fold" data-key="' + esc(k) + '" aria-expanded="' + (open ? 'true' : 'false') + '">'
      + '<span class="fold-title">' + ICON.tool + ' 工具 · ' + esc(toolHeadLabel(items)) + '</span>'
      + '<span class="fold-caret">' + (open ? '▾' : '▸') + '</span></button>'
      + body
      + '</div>';
  }

  /* 用户消息的附件可能出现在 attachments[] 或 parts[]（bridge 两种都给） */
  function collectAttachments(m) {
    var out = [];
    var atts = Array.isArray(m && m.attachments) ? m.attachments : [];
    var i, j;
    for (i = 0; i < atts.length; i++) if (atts[i]) out.push(atts[i]);
    var parts = Array.isArray(m && m.parts) ? m.parts : [];
    for (i = 0; i < parts.length; i++) {
      var p = parts[i] || {};
      if (p.type !== 'image' && p.type !== 'file') continue;
      var att = p.attachment || p;
      var id = String(att.attachmentId || att.id || '');
      var dup = false;
      for (j = 0; j < out.length; j++) {
        var a = out[j] || {};
        var aa = a.attachment || a;
        if (id && String(aa.attachmentId || aa.id || '') === id) { dup = true; break; }
      }
      if (!dup) out.push({ type: p.type, attachment: att });
    }
    return out;
  }

  function msgAttachmentsHtml(list, sid) {
    if (!list || !list.length) return '';
    var out = ['<div class="att-grid">'];
    for (var i = 0; i < list.length; i++) {
      var a = list[i] || {};
      var att = a.attachment || a;
      var id = String(att.attachmentId || att.id || '');
      var name = String(att.name || a.name || ('附件' + (i + 1)));
      var mt = String(att.mediaType || a.mediaType || '');
      var kind = (a.type === 'image' || a.kind === 'image' || mt.indexOf('image/') === 0) ? 'image' : 'file';
      if (kind === 'image' && id) {
        var src = a.localThumb || blobUrlOf(sid, id);
        out.push('<button class="att-thumb-btn" data-act="view-image" data-src="' + esc(src) + '" data-name="' + esc(name) + '">'
          + '<img class="att-img" src="' + esc(src) + '" alt="' + esc(name) + '"></button>');
      } else if (id) {
        out.push('<button class="att-file" data-act="save-file" data-src="' + esc(blobUrlOf(sid, id, true)) + '" data-name="' + esc(name) + '">'
          + '<span class="att-icon">' + ICON.file + '</span>'
          + '<span class="att-name ellipsis">' + esc(name) + '</span>'
          + (att.bytes ? '<span class="att-size">' + esc(fmtBytes(att.bytes)) + '</span>' : '')
          + '</button>');
      } else if (name) {
        out.push('<span class="att-file ghost">' + ICON.file + ' ' + esc(name) + '</span>');
      }
    }
    out.push('</div>');
    return out.join('');
  }

  function msgCopyText(m) {
    if (!m) return '';
    var text = String(m.text || '').trim();
    if (text) return text;
    var blocks = blocksOf(m);
    var out = [];
    for (var i = 0; i < blocks.length; i++) if (blocks[i].type === 'text') out.push(blocks[i].text);
    return out.join('\n\n').trim();
  }

  function msgHtml(m, sid) {
    var role = m.role || 'assistant';
    var key = msgKey(m);
    var ts = m.time || 0;
    var meta = esc(fmtClock(ts)) + (m.failed ? ' · 发送失败' : (m.pending ? ' · 发送中' : ''));
    var cls = 'msg ' + role + (m.pending ? ' pending' : '') + (m.failed ? ' failed' : '');
    if (role === 'user') {
      var bubbles = [];
      if (m.text && String(m.text).trim()) bubbles.push('<div class="bubble md">' + mdToHtml(m.text) + '</div>');
      var attHtml = msgAttachmentsHtml(collectAttachments(m), sid);
      if (attHtml) bubbles.push(attHtml);
      if (!bubbles.length) bubbles.push('<div class="bubble md">（空消息）</div>');
      return '<div class="' + cls + '" data-mid="' + esc(key) + '">' + bubbles.join('')
        + '<div class="meta">' + meta + '</div></div>';
    }
    if (role === 'assistant') {
      var blocks = blocksOf(m);
      var inner = '';
      for (var i = 0; i < blocks.length; i++) {
        var b = blocks[i];
        if (b.type === 'reasoning') inner += reasoningFoldHtml(key, b.text);
        else if (b.type === 'tool') inner += toolFoldHtml(key, b.items);
        else if (b.type === 'text') inner += '<div class="bubble md">' + mdToHtml(b.text) + '</div>';
        else if (b.type === 'att') inner += msgAttachmentsHtml([b.att], sid);
      }
      if (!inner) inner = '<div class="bubble md">（无内容）</div>';
      return '<div class="' + cls + '" data-mid="' + esc(key) + '">' + inner
        + '<div class="meta">' + meta + '</div></div>';
    }
    if (role === 'tool') {
      return '<div class="' + cls + '" data-mid="' + esc(key) + '">'
        + '<div class="bubble">' + ICON.tool + ' ' + esc(truncate(m.text, 400)) + '</div></div>';
    }
    return '<div class="sysline">' + esc(truncate(m.text, 200)) + '</div>';
  }

  function msgsHtml(msgs, sid) {
    sid = sid || (S.chat.session && S.chat.session.id) || S.chat.sessionId || '';
    var out = [];
    var lastTs = 0;
    for (var i = 0; i < msgs.length; i++) {
      var m = msgs[i];
      var ts = m.time || 0;
      if (!lastTs || ts - lastTs > 5 * 60000) out.push('<div class="tsep">' + esc(timeSep(ts)) + '</div>');
      lastTs = ts;
      out.push(msgHtml(m, sid));
    }
    return out.join('');
  }

  /* ================================================================== *
   * 14. 模型选择弹层（provider 分段 -> model 列表 -> 强度）
   * ================================================================== */

  function providerSegsHtml() {
    var groups = S.models.groups || [];
    var out = ['<div class="seg-row">'];
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i] || {};
      var on = g.id === S.pick.provider;
      out.push('<button class="seg' + (on ? ' on' : '') + '" data-act="pick-provider" data-p="' + esc(g.id) + '">'
        + esc(g.name || g.id) + '</button>');
    }
    out.push('</div>');
    return out.join('');
  }

  function modelListHtml() {
    var list = currentGroupModels();
    if (!list.length) return '<div class="sheet-note">这个 provider 下没有模型。</div>';
    var out = ['<div class="model-list">'];
    for (var i = 0; i < list.length; i++) {
      var m2 = list[i] || {};
      var on = m2.id === S.pick.model;
      var desc = String(m2.description || '');
      out.push('<button class="model-item' + (on ? ' on' : '') + '" data-act="pick-model" data-m="' + esc(m2.id) + '">'
        + '<span class="model-main"><span class="model-name">' + esc(m2.name || m2.id) + '</span>'
        + (desc ? '<span class="model-desc ellipsis">' + esc(truncate(desc, 90)) + '</span>' : '')
        + '</span><span class="model-check">' + (on ? '✓' : '') + '</span></button>');
    }
    out.push('</div>');
    return out.join('');
  }

  function effortRowHtml() {
    var e = currentModelEntry();
    var list = effortListOf(e);
    if (!list.length) return '';
    var out = ['<div class="effort-row"><span class="effort-label">强度</span><div class="seg-row small">'];
    for (var i = 0; i < list.length; i++) {
      var ef = list[i];
      var on = String(ef.id) === String(S.pick.effort);
      out.push('<button class="seg' + (on ? ' on' : '') + '" data-act="pick-effort" data-e="' + esc(ef.id) + '">'
        + esc(ef.name || ef.id) + '</button>');
    }
    out.push('</div></div>');
    return out.join('');
  }

  function modelSheetHtml() {
    var head = '<div class="sheet-head"><div class="sheet-title">模型与强度</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>';
    var body = '';
    var groups = S.models.groups || [];
    if (!groups.length) {
      if (S.models.loading) {
        body = '<div class="sheet-note"><span class="spinner"></span> 正在读取模型目录…</div>';
      } else {
        body = '<div class="sheet-note">服务器没有返回模型目录（GET /m/models）'
          + (S.models.unsupported ? '，当前 Bridge 可能还是 v1' : '')
          + '。可以在网页端切换模型，或升级 NAS 上的 dsh-bridge。</div>';
      }
    } else {
      body = providerSegsHtml() + modelListHtml() + effortRowHtml();
    }
    var p = S.pick || {};
    var foot = '<div class="sheet-foot">'
      + '<button class="btn ghost grow" data-act="sheet-close">取消</button>'
      + '<button class="btn primary grow" data-act="model-confirm"' + (p.model ? '' : ' disabled') + '>'
      + (p.busy ? '切换中…' : '确定') + '</button></div>';
    return '<div class="sheet model-sheet">' + head + body + foot + '</div>';
  }

  /* ================================================================== *
   * 14.6 v1.6：访问权限 / 用量与缓存（CONTRACT-v4 第一、二、三节）
   *   · 权限胶囊：/m/permissions 探测 → 胶囊 → 底部弹层三选一 → POST 切换
   *   · 用量抽屉：/m/session/<id>/usage → 命中率 / 四项 token / 上下文 / 耗时
   *   · 缓存徽标：/m/state 的 tokens.cacheHitRate → 列表卡片小徽标
   * 全部降级安全：老 bridge 没有接口时胶囊不出现、抽屉显示「不支持」。
   * ================================================================== */

  /* 三档预设的中文名兜底（bridge /m/permissions 带 label 时以它为准） */
  var PERM_FALLBACK = [
    { value: 'read-only', label: '仅可查看', desc: '只能读取文件，不会修改任何内容' },
    { value: 'workspace-write', label: '文件夹内修改', desc: '只能改会话所在文件夹里的文件' },
    { value: 'danger-full-access', label: '全部权限', desc: '可以执行任意命令、改写任意文件，风险很高' }
  ];

  function permState() {
    if (!S.perm) {
      S.perm = { loaded: false, loading: false, options: [], defaultPreset: '', current: {}, unsupported: false, promise: null, busy: false, err: '' };
    }
    return S.perm;
  }

  function usageState() {
    if (!S.usage) S.usage = { loaded: false, loading: false, data: null, err: '', unsupported: false };
    return S.usage;
  }

  function permFallbackEntry(value) {
    for (var i = 0; i < PERM_FALLBACK.length; i++) {
      if (PERM_FALLBACK[i].value === value) return PERM_FALLBACK[i];
    }
    return null;
  }

  function permLabelOf(value) {
    var v = String(value == null ? '' : value);
    if (!v) return '';
    var ps = permState();
    for (var i = 0; i < ps.options.length; i++) {
      if (String(ps.options[i].value) === v) return String(ps.options[i].label || ps.options[i].name || v);
    }
    var fb = permFallbackEntry(v);
    return fb ? fb.label : v;
  }

  /* 弹层里的三档：优先用 bridge 给的顺序 / 文案，bridge 缺字段时用兜底文案 */
  function permOptions() {
    var ps = permState();
    var src = Array.isArray(ps.options) ? ps.options : [];
    var out = [];
    var i;
    for (i = 0; i < src.length; i++) {
      var v = String(src[i] && src[i].value || '');
      if (!v) continue;
      var fb = permFallbackEntry(v) || {};
      out.push({
        value: v,
        label: String(src[i].label || src[i].name || fb.label || v),
        desc: String(src[i].desc || src[i].description || fb.desc || ''),
        danger: v === 'danger-full-access'
      });
    }
    if (out.length) return out;
    for (i = 0; i < PERM_FALLBACK.length; i++) {
      out.push({
        value: PERM_FALLBACK[i].value,
        label: PERM_FALLBACK[i].label,
        desc: PERM_FALLBACK[i].desc,
        danger: PERM_FALLBACK[i].value === 'danger-full-access'
      });
    }
    return out;
  }

  /* 老 bridge 没有 /m/permissions（404 / 网络失败）→ 不显示权限胶囊 */
  function permissionsSupported() {
    var ps = permState();
    return !!ps.loaded && !ps.unsupported && ps.options.length > 0;
  }

  function loadPermissions(force) {
    var ps = permState();
    if (!S.config || !S.config.serverUrl) return Promise.resolve(ps);
    if (ps.loading && ps.promise && !force) return ps.promise;
    if (ps.loaded && !force) return Promise.resolve(ps);
    ps.loading = true;
    ps.promise = api('/m/permissions', { timeout: 8000, retries: 1 }).then(function (data) {
      ps.loading = false;
      ps.loaded = true;
      var list = data && Array.isArray(data.options) ? data.options : [];
      var opts = [];
      for (var i = 0; i < list.length; i++) {
        var it = list[i] || {};
        var v = String(it.value || '');
        if (!v) continue;
        opts.push({ value: v, label: String(it.label || it.name || v) });
      }
      ps.options = opts;
      ps.unsupported = opts.length === 0;
      ps.defaultPreset = String((data && data.defaultPreset) || '');
      ps.current = (data && data.current && typeof data.current === 'object') ? data.current : {};
      ps.err = '';
      rerenderAfterPerms();
      return ps;
    }).catch(function () {
      ps.loading = false;
      ps.loaded = true;
      ps.unsupported = true;
      ps.options = [];
      ps.defaultPreset = '';
      ps.current = {};
      rerenderAfterPerms();
      return ps;
    });
    return ps.promise;
  }

  function rerenderAfterPerms() {
    if (S.route !== 'list' && S.route !== 'chat') return;
    S.listSig = '';
    S.chat.lastSig = '';
    render();
  }

  /* 会话当前档位：/m/state 的 permission 优先，其次 /m/permissions 的 current 映射 */
  function sessionPermissionOf(s, id) {
    var sid = String(id || (s && s.id) || S.chat.sessionId || '');
    if (s && s.permission) return String(s.permission);
    var ls = sid ? findSession(sid) : null;
    if (ls && ls.permission) return String(ls.permission);
    var ps = permState();
    if (sid && ps.current && ps.current[sid]) return String(ps.current[sid]);
    return '';
  }

  /* 会话没有显式值时，按 bridge 的 defaultPreset 展示（服务端就是这个默认值） */
  function effectivePermission(v) {
    var s = String(v || '');
    if (s) return s;
    return String(permState().defaultPreset || '');
  }

  function permissionPillHtml(s) {
    if (!permissionsSupported()) return '';
    var sid = String((s && s.id) || S.chat.sessionId || '');
    var cur = effectivePermission(sessionPermissionOf(s, sid));
    var label = permLabelOf(cur) || '访问权限';
    var danger = cur === 'danger-full-access';
    return '<button class="perm-chip' + (danger ? ' danger' : '') + '" data-act="open-permission"'
      + ' data-id="' + esc(sid) + '" aria-label="访问权限：' + esc(label) + '">'
      + esc(label) + ' <span class="caret">▾</span></button>';
  }

  function openPermissionSheet(sid) {
    var ps = permState();
    ps.busy = false;
    ps.err = '';
    var id = String(sid || S.chat.sessionId || '');
    var s = findSession(id) || (S.chat.session && S.chat.session.id === id ? S.chat.session : null);
    openModal({ kind: 'permission', sessionId: id, currentValue: effectivePermission(sessionPermissionOf(s, id)) });
  }

  function permissionSheetHtml() {
    var m = S.modal || {};
    var ps = permState();
    var sid = String(m.sessionId || '');
    var s = findSession(sid) || (S.chat.session && S.chat.session.id === sid ? S.chat.session : null);
    var cur = effectivePermission(m.currentValue || sessionPermissionOf(s, sid));
    var opts = permOptions();
    var out = [];
    out.push('<div class="sheet-head"><div class="sheet-title">访问权限</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>');
    out.push('<div class="sheet-note">决定这个会话里的智能体能改哪些文件，选中后立即生效。</div>');
    out.push('<div class="perm-list">');
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      var on = o.value === cur;
      out.push('<button class="perm-item' + (on ? ' on' : '') + (o.danger ? ' danger' : '') + '"'
        + ' data-act="pick-permission" data-p="' + esc(o.value) + '" aria-pressed="' + (on ? 'true' : 'false') + '">'
        + '<span class="perm-main"><span class="perm-name">' + esc(o.label) + '</span>'
        + (o.desc ? '<span class="perm-desc">' + esc(o.desc) + '</span>' : '')
        + '</span><span class="perm-check">' + (on ? '\u2713' : '') + '</span></button>');
    }
    out.push('</div>');
    if (ps.err) out.push('<div class="perm-err">' + esc(ps.err) + '</div>');
    out.push('<div class="sheet-foot"><button class="btn ghost grow" data-act="sheet-close">'
      + (ps.busy ? '切换中…' : '关闭') + '</button></div>');
    return '<div class="sheet perm-sheet">' + out.join('') + '</div>';
  }

  /* 选中一档：危险档位先二次确认；其余立即 POST */
  function pickPermission(value) {
    var m = S.modal;
    if (!m || m.kind !== 'permission') return;
    var sid = String(m.sessionId || '');
    var v = String(value || '');
    if (!sid || !v) return;
    if (v === effectivePermission(m.currentValue || '')) { closeModal(); return; }
    if (v === 'danger-full-access') {
      openModal({
        kind: 'confirm',
        action: 'set-permission',
        sessionId: sid,
        preset: v,
        title: '开启全部权限？',
        message: '开启后这个会话里的智能体可以执行任意命令、改写任意文件，出错无法回滚。确定要开启吗？',
        okText: '确认开启'
      });
      return;
    }
    doSetPermission(sid, v);
  }

  function doSetPermission(sid, preset) {
    var ps = permState();
    if (!sid || !preset) return Promise.resolve(null);
    ps.busy = true;
    ps.err = '';
    /* 统一回到权限弹层的「切换中」态（确认弹窗关掉后也复用这里） */
    openModal({ kind: 'permission', sessionId: sid, currentValue: effectivePermission(sessionPermissionOf(findSession(sid), sid)) });
    return api('/m/session/' + encodeURIComponent(sid) + '/permission', {
      method: 'POST',
      body: { preset: preset },
      timeout: 12000,
      retries: 1
    }).then(function (data) {
      ps.busy = false;
      ps.err = '';
      var val = String((data && data.currentValue) || preset);
      ps.current[sid] = val;
      var s = findSession(sid);
      if (s) s.permission = val;
      if (S.chat.session && S.chat.session.id === sid) S.chat.session.permission = val;
      closeModal();
      toast('访问权限已切换为「' + (permLabelOf(val) || val) + '」');
      haptic(12);
      S.listSig = '';
      S.chat.lastSig = '';
      render();
      refreshState({ silent: true });
      return val;
    }).catch(function (err) {
      ps.busy = false;
      ps.err = '切换失败：' + fallbackMsg(err);
      if (S.modal && S.modal.kind === 'permission') renderModal();
      else setBanner('error', ps.err);
      toast(ps.err);
      return null;
    });
  }

  /* ---------- 缓存命中率（0–1；bridge 无输入时为 null） ---------- */
  function cacheRateOf(s) {
    var t = (s && s.tokens) || null;
    var raw = null;
    if (t && t.cacheHitRate !== undefined && t.cacheHitRate !== null) raw = t.cacheHitRate;
    else if (s && s.cacheHitRate !== undefined && s.cacheHitRate !== null) raw = s.cacheHitRate;
    if (raw === null) return null;
    var v = Number(raw);
    if (!isFinite(v)) return null;
    if (v > 1 && v <= 100) v = v / 100;   /* 兼容直接给百分数的 bridge */
    if (v < 0 || v > 1) return null;
    return v;
  }

  function cachePctText(rate) {
    if (rate === null || rate === undefined) return '';
    var n = Number(rate);
    if (!isFinite(n)) return '';
    return Math.round(n * 100) + '%';
  }

  /* 列表卡片徽标：running 或最近 24h 且有 cacheHitRate 才显示 */
  function cacheBadgeHtml(s) {
    if (!s) return '';
    var rate = cacheRateOf(s);
    if (rate === null) return '';
    var at = updatedAtOf(s);
    var recent = !!s.running || (!!at && (Date.now() - at) < 24 * 3600000);
    if (!recent) return '';
    return '<span class="chip cache">缓存 ' + esc(cachePctText(rate)) + '</span>';
  }

  /* ---------- 用量抽屉 ---------- */
  function openUsageDrawer(sid) {
    var us = usageState();
    us.data = null;
    us.err = '';
    us.unsupported = false;
    us.loading = true;
    us.loaded = false;
    openModal({ kind: 'usage', sessionId: String(sid || S.chat.sessionId || '') });
    return loadUsage();
  }

  function loadUsage() {
    var m = S.modal;
    if (!m || m.kind !== 'usage') return Promise.resolve(null);
    var sid = String(m.sessionId || '');
    if (!sid) return Promise.resolve(null);
    var us = usageState();
    us.loading = true;
    us.err = '';
    us.unsupported = false;
    if (S.modal && S.modal.kind === 'usage') renderModal();
    return api('/m/session/' + encodeURIComponent(sid) + '/usage', { timeout: 10000, retries: 1 }).then(function (data) {
      us.loading = false;
      us.loaded = true;
      /* 字段缺失（老 bridge 只返回空对象）也按「不支持」处理 */
      if (!data || typeof data !== 'object' || !data.tokens || typeof data.tokens !== 'object') {
        us.unsupported = true;
        us.data = null;
      } else {
        us.unsupported = false;
        us.data = data;
      }
      if (S.modal && S.modal.kind === 'usage') renderModal();
      return us.data;
    }).catch(function (err) {
      us.loading = false;
      us.loaded = true;
      us.data = null;
      var code = isApiError(err) ? Number(err.status) || 0 : 0;
      if (code === 404 || code === 405 || code === 501) us.unsupported = true;
      else us.err = fallbackMsg(err);
      if (S.modal && S.modal.kind === 'usage') renderModal();
      return null;
    });
  }

  function usageSheetHtml() {
    var us = usageState();
    var head = '<div class="sheet-head"><div class="sheet-title">用量与缓存</div>'
      + '<button class="icon-btn" data-act="sheet-close" aria-label="关闭">✕</button></div>';
    var body;
    if (us.loading) {
      body = '<div class="usage-body"><div class="usage-skel">'
        + '<div class="skel a"></div><div class="skel b"></div><div class="skel c"></div>'
        + '</div></div>';
    } else if (us.unsupported) {
      body = '<div class="sheet-note">该 bridge 不支持用量统计。把 NAS 上的 dsh-bridge 升级到 v4 后，可以查看缓存命中率、上下文占用与耗时。</div>';
    } else if (us.err) {
      body = '<div class="sheet-note">读取用量失败：' + esc(us.err) + '</div>'
        + '<div class="perm-list"><button class="btn ghost block" data-act="usage-retry">重试</button></div>';
    } else if (!us.data) {
      body = '<div class="sheet-note">还没有用量数据。</div>';
    } else {
      body = '<div class="usage-body">' + usageBodyHtml(us.data) + '</div>';
    }
    var foot = '<div class="sheet-foot"><button class="btn ghost grow" data-act="sheet-close">关闭</button>'
      + (us.loading ? '' : '<button class="btn primary grow" data-act="usage-retry">刷新</button>')
      + '</div>';
    return '<div class="sheet usage-sheet">' + head + body + foot + '</div>';
  }

  function usageCellHtml(k, n) {
    return '<div class="usage-cell"><div class="k">' + esc(k) + '</div>'
      + '<div class="v">' + esc(fmtTokens(Number(n) || 0)) + '</div></div>';
  }

  function usageStatHtml(k, v) {
    return '<div class="usage-stat"><span class="k">' + esc(k) + '</span>'
      + '<span class="v">' + esc(v) + '</span></div>';
  }

  function usageBodyHtml(d) {
    d = d || {};
    var t = d.tokens || {};
    var rate = (d.cacheHitRate === null || d.cacheHitRate === undefined) ? null : Number(d.cacheHitRate);
    if (rate !== null && !isFinite(rate)) rate = null;
    if (rate !== null && rate > 1 && rate <= 100) rate = rate / 100;
    var uncached = Number(t.uncachedInput) || 0;
    var output = Number(t.output) || 0;
    var cacheRead = Number(t.cacheRead) || 0;
    var cacheWrite = Number(t.cacheWrite) || 0;
    var out = [];
    /* ① 缓存命中率大数字 + 一行说明 */
    out.push('<div class="usage-hit">'
      + '<div class="usage-hit-num' + (rate === null ? ' none' : '') + '">'
      + (rate === null ? '\u2014' : pctTextOf(rate)) + '</div>'
      + '<div class="usage-hit-label">缓存命中率</div>'
      + '<div class="usage-hit-line">'
      + (rate === null
        ? '暂无缓存数据'
        : '缓存读 ' + esc(fmtTokens(cacheRead)) + ' / 未缓存 ' + esc(fmtTokens(uncached)))
      + '</div></div>');
    /* ② 输入 / 输出 / 缓存读 / 缓存写 */
    out.push('<div class="usage-grid">'
      + usageCellHtml('输入（未缓存）', uncached)
      + usageCellHtml('输出', output)
      + usageCellHtml('缓存读', cacheRead)
      + usageCellHtml('缓存写', cacheWrite)
      + '</div>');
    /* ③ 上下文占用条 */
    var ctx = d.context || null;
    var used = ctx ? Number(ctx.usedTokens) || 0 : 0;
    var limit = ctx ? Number(ctx.limitTokens) || 0 : 0;
    var ratio = ctx ? Number(ctx.ratio) : NaN;
    if (!ctx || (!used && !limit && !isFinite(ratio))) {
      out.push('<div class="usage-none">这个会话还没有上下文占用数据。</div>');
    } else {
      if (!isFinite(ratio)) ratio = limit ? used / limit : 0;
      if (ratio < 0) ratio = 0;
      if (ratio > 1) ratio = 1;
      var rp = Math.round(ratio * 100);
      out.push('<div class="usage-ctx"><div class="usage-row"><span>上下文占用</span>'
        + '<span class="usage-ctx-txt">' + rp + '% \u00b7 ' + esc(fmtTokens(used)) + ' / ' + esc(fmtTokens(limit)) + '</span></div>'
        + '<div class="usage-ctx-bar"><div class="usage-ctx-fill' + (ratio >= 0.8 ? ' hot' : '')
        + '" style="width:' + Math.max(2, Math.min(100, rp)) + '%"></div></div></div>');
    }
    /* ④ 轮次 / 步骤 / 平均首字延迟 / 工具耗时 */
    var st = d.stats || null;
    if (st) {
      var turns = Number(st.turns) || 0;
      var steps = Number(st.steps) || 0;
      var ttft = Number(st.ttftMs) || 0;
      var toolMs = Number(st.toolMs) || 0;
      var rows = [];
      if (turns) rows.push(usageStatHtml('轮次', String(turns)));
      if (steps) rows.push(usageStatHtml('步骤', String(steps)));
      if (ttft) rows.push(usageStatHtml('平均首字延迟', fmtDuration(turns ? ttft / turns : ttft)));
      if (toolMs) rows.push(usageStatHtml('工具耗时', fmtDuration(toolMs)));
      if (rows.length) out.push('<div class="usage-stats">' + rows.join('') + '</div>');
    }
    return out.join('');
  }

  function pctTextOf(rate) {
    var n = Number(rate);
    if (!isFinite(n)) return '\u2014';
    return Math.round(n * 100) + '%';
  }
  /* ================================================================== *
   * 15. 渲染骨架
   * ================================================================== */

  var ICON = {
    back: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    plus: '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    gear: '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 3.6v2.1M12 18.3v2.1M3.6 12h2.1M18.3 12h2.1M6.1 6.1l1.5 1.5M16.4 16.4l1.5 1.5M17.9 6.1l-1.5 1.5M7.6 16.4l-1.5 1.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
    send: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M4 11.5L20 4l-7.5 16-2.2-6.3L4 11.5z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/></svg>',
    stop: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2.4" fill="currentColor"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9M20 4.5V10h-5.4" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    down: '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M6 10l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    folder: '<svg viewBox="0 0 24 24" width="21" height="21" aria-hidden="true"><path d="M3.5 7.5h6l1.6 2h9.4v8.2a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V7.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>'
  };

  /* 补充小图标：不用 emoji，避免个别设备字体缺字变豆腐块 */
  ICON.download = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 4v10m0 0l-4-4m4 4l4-4M5 18.5h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  ICON.think = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.6 10.8c.5.4.8 1 .8 1.7V16h5.6v-.5c0-.7.3-1.3.8-1.7A6 6 0 0 0 12 3z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  ICON.tool = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M15.5 5.5a3.7 3.7 0 0 0 4.8 4.8l-9 9a2.6 2.6 0 0 1-3.7-3.7z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
  ICON.image = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.7"/><circle cx="8.6" cy="9.6" r="1.6" fill="currentColor"/><path d="M4.5 17l4.8-5 3.6 3.6 2.6-2.4 4 4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>';
  ICON.paperclip = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7.1-7.1L13 4.3a3.4 3.4 0 0 1 4.8 4.8l-8.3 8.3a1.8 1.8 0 0 1-2.5-2.5l7.6-7.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  ICON.file = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M6 3.5h7l5 5V20a.9.9 0 0 1-.9.9H6a.9.9 0 0 1-.9-.9V4.4A.9.9 0 0 1 6 3.5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M13 3.5V9h4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  ICON.pkg = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 3.5l8 4.2v8.6l-8 4.2-8-4.2V7.7z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M4 7.7l8 4.3 8-4.3M12 12v8" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>';
  /* v3 图标：置顶图钉 / 隐藏（眼睛划掉）/ 更新 / 检查 */
  ICON.pin = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="M9 3.6h6l-.7 4.2 3.1 3.1H6.6l3.1-3.1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M12 10.9V20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
  ICON.hide = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M3.5 12s3.2-5.2 8.5-5.2 8.5 5.2 8.5 5.2-3.2 5.2-8.5 5.2S3.5 12 3.5 12z" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4.5 19.5l15-15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  ICON.update = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 4v9m0 0l-3.5-3.5M12 13l3.5-3.5M5 18.5h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  ICON.restore = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M4.5 12a7.5 7.5 0 1 0 2.4-5.5M4.5 4.5V10h5.3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function captureView() {
    var app = document.getElementById('app');
    var cap = { scrollTop: 0, focusId: null, selStart: null, selEnd: null, scrollKey: null };
    if (!app) return cap;
    var sc = app.querySelector('[data-scroll]');
    if (sc) {
      cap.scrollTop = sc.scrollTop;
      cap.scrollKey = sc.getAttribute('data-scroll');
    }
    var ae = document.activeElement;
    if (ae && ae.id && app.contains(ae)) {
      cap.focusId = ae.id;
      try {
        cap.selStart = ae.selectionStart;
        cap.selEnd = ae.selectionEnd;
      } catch (e) { /* 忽略 */ }
    }
    return cap;
  }

  function scrollBottomNow(sc) {
    if (!sc) return;
    try { sc.scrollTop = sc.scrollHeight + 2000; } catch (e) { /* 忽略 */ }
  }

  function restoreView(cap) {
    var app = document.getElementById('app');
    if (!app) return;
    var sc = app.querySelector('[data-scroll]');
    if (sc) {
      var key = sc.getAttribute('data-scroll');
      if (key === 'chat') {
        if (S.chat.adjustScroll) {
          sc.scrollTop = Math.max(0, sc.scrollHeight - S.chat.adjustScroll.height + S.chat.adjustScroll.top);
          S.chat.adjustScroll = null;
        } else if (S.chat.scrollPinned) {
          scrollBottomNow(sc);
        } else if (cap.scrollKey === 'chat') {
          sc.scrollTop = cap.scrollTop;
        }
        updateFab(sc);
      } else if (cap.scrollKey === key) {
        sc.scrollTop = cap.scrollTop;
      }
    }
    if (cap.focusId) {
      var el = document.getElementById(cap.focusId);
      if (el) {
        try { el.focus({ preventScroll: true }); } catch (e) { try { el.focus(); } catch (e2) { /* 忽略 */ } }
        if (cap.selStart != null && el.setSelectionRange) {
          try { el.setSelectionRange(cap.selStart, cap.selEnd); } catch (e3) { /* 忽略 */ }
        }
      }
    }
    var draft = document.getElementById('f-draft');
    if (draft) autosize(draft);
  }

  function render() {
    var app = document.getElementById('app');
    if (!app) return;
    if (patchIfFocused(app)) return;
    var cap = captureView();
    app.innerHTML = viewHtml();
    restoreView(cap);
    bindScroller();
    renderBanner();
    renderUpdBanner();
    renderToast();
    renderModal();
  }

  /* 输入框聚焦时（列表搜索框 / 聊天输入框）只做局部更新：
     整页 innerHTML 重建会重建 textarea，在 Android WebView 上可能把软键盘收起。 */
  function patchIfFocused(app) {
    var ae = document.activeElement;
    if (!ae || !ae.id) return false;
    if (S.route === 'chat' && ae.id === 'f-draft') {
      if (!patchChatView(app)) return false;
      renderBanner();
      renderUpdBanner();
      renderModal();
      return true;
    }
    if (S.route === 'list' && ae.id === 'f-search') {
      if (!patchListCards(app)) return false;
      renderBanner();
      renderUpdBanner();
      renderModal();
      return true;
    }
    return false;
  }

  function viewHtml() {
    var r = S.route;
    if (r === 'connect') return viewConnect();
    if (r === 'chat') return viewChat();
    if (r === 'new') return viewNew();
    if (r === 'settings') return viewSettings();
    if (r === 'list') return viewList();
    return '<section class="screen"><div class="center-hint">正在启动…</div></section>';
  }

  function topbar(title, opts) {
    opts = opts || {};
    var left = opts.back
      ? '<button class="icon-btn" data-act="back" aria-label="返回">' + ICON.back + '</button>'
      : '';
    return '<header class="topbar">' + left
      + '<div class="tb-main"><div class="tb-title ellipsis">' + esc(title) + '</div>'
      + (opts.sub ? '<div class="tb-sub">' + opts.sub + '</div>' : '') + '</div>'
      + (opts.right || '') + '</header>';
  }

  /* ---------- 连接页 ---------- */
  function viewConnect() {
    var h = S.health;
    var status = '';
    if (h.state === 'ok') status = '已连接 · Bridge ' + esc(h.bridge || '-') + ' · DSH ' + (h.dsh ? '在线' : '未知');
    else if (h.state === 'auth') status = '服务器可达，但令牌无效';
    else if (h.state === 'down') status = '连不上，请检查地址与网络';
    else if (h.state === 'checking') status = '正在测试连接…';
    else status = '尚未连接';
    var cls = h.state === 'ok' ? 'ok' : (h.state === 'auth' || h.state === 'down') ? 'bad' : '';
    var pairPanel = S.form.pairOpen
      ? '<div class="pair-box"><label class="lbl" for="f-pair">配对串</label>'
        + '<textarea id="f-pair" class="input" rows="3" placeholder="dshm://pair?url=http://192.168.2.240:18765&amp;token=xxxx" spellcheck="false">' + esc(S.form.pairText) + '</textarea>'
        + '<div class="spacer"></div><button class="btn block" data-act="parse-pair">解析并填入</button></div>'
      : '';
    return '<section class="screen"><div class="scroll"><div class="connect-wrap">'
      + '<div class="brand"><div class="brand-logo">DSH</div><h1>DSH 手机端</h1>'
      + '<p>连接 NAS 上的 DSH 智能体</p></div>'
      + '<div class="card">'
      + '<label class="lbl" for="f-url">服务器地址</label>'
      + '<input id="f-url" class="input" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="http://192.168.2.240:18765" value="' + esc(S.config.serverUrl) + '">'
      + '<label class="lbl" for="f-token">访问令牌</label>'
      + '<input id="f-token" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="X-Auth 令牌" value="' + esc(S.config.token) + '">'
      + '<div class="spacer"></div>'
      + '<div class="row gap"><button class="btn primary grow" data-act="test-conn"' + (S.connTesting ? ' disabled' : '') + '>' + (S.connTesting ? '连接中…' : '测试连接') + '</button>'
      + '<button class="btn ghost" data-act="toggle-pair">配对码</button></div>'
      + pairPanel
      + '<div class="conn-status ' + cls + '">' + (h.state === 'checking' ? '<span class="spinner"></span>' : '') + esc(status) + '</div>'
      + '</div>'
      + '<p class="hint">在 NAS 上运行 dsh-bridge 后，用局域网地址（如 192.168.2.240:18765）或 Tailscale 地址（如 100.99.92.48:18765）访问。令牌见 bridge/config.json。也可以直接粘贴一行配对串：<br>dshm://pair?url=http://192.168.2.240:18765&amp;token=你的令牌</p>'
      + '<p class="hint">v' + esc(APP_VERSION) + '</p>'
      + '</div></div></section>';
  }

  /* ---------- 列表页 ---------- */
  function listSubText() {
    var running = 0;
    var list = visibleSessions();
    for (var i = 0; i < list.length; i++) if (list[i].running) running++;
    var unread = unreadCount();
    var sub = S.health.state === 'ok'
      ? (S.sseState === 'on' ? '实时连接' : '已连接')
      : (S.health.state === 'down' ? '离线' : S.health.state === 'auth' ? '令牌无效' : '连接中…');
    if (unread) sub = unread + ' 条未读 · ' + sub;
    if (running) sub = running + ' 个会话思考中 · ' + sub;
    return sub;
  }

  var SUB_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><circle cx="12" cy="8" r="3.1" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5.5 19.5c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

  function subagentToggleHtml() {
    var total = hiddenSubagentCount();
    var on = !!(S.config && S.config.showSubagents);
    if (!on && !total) return '';
    var label = '子代理 ' + total;
    return '<button class="chip-toggle' + (on ? ' active' : '') + '" data-act="toggle-subagents" aria-pressed="' + (on ? 'true' : 'false') + '">'
      + SUB_ICON + '<span>' + esc(label) + '</span></button>';
  }

  function unreadHintHtml() {
    var n = unreadCount();
    return n ? '<span class="hint-unread">' + n + ' 条未读</span>' : '';
  }

  function subBadgeHtml(s, count) {
    if (!count) return '';
    var on = !!(S.config && S.config.showSubagents);
    // 关闭子代理显示时，角标改成可点：点一下直接打开显示（避免用户找不到开关）
    if (!on) return '<button class="chip kids" data-act="toggle-subagents" title="点一下显示子会话">' + count + ' 个子会话</button>';
    var open = subOpen(s.id);
    return '<button class="chip kids' + (open ? ' open' : '') + '" data-act="toggle-subs" data-id="' + esc(s.id)
      + '" aria-expanded="' + (open ? 'true' : 'false') + '">' + count + ' 个子会话 ' + (open ? '▾' : '▸') + '</button>';
  }

  /* ---------- v3：八分区渲染 ---------- */

  function groupHeadHtml(g) {
    var suffix = g.def.key === 'unread' ? ' 条' : '';
    return '<h2 class="grp-h grp-h-' + g.def.cls + '">'
      + '<span class="grp-dot ' + g.def.tone + '"></span>'
      + '<span class="grp-t">' + esc(g.def.title) + '</span>'
      + '<span class="grp-n">' + g.total + suffix + '</span></h2>';
  }

  /* 分区内部仍保留父子折叠（父卡片 + N 个子会话） */
  function groupCardsHtml(g) {
    var tree = sessionTree(g.items);
    var showSubs = !!(S.config && S.config.showSubagents);
    var out = [];
    for (var i = 0; i < tree.roots.length; i++) {
      var r = tree.roots[i];
      var kids = tree.kids[r.id] || [];
      out.push(cardHtml(r, childCountOf(r, tree.kids), g.def));
      if (showSubs && kids.length && subOpen(r.id)) {
        out.push('<div class="sub-list" data-parent="' + esc(r.id) + '">');
        for (var j = 0; j < kids.length; j++) out.push(cardHtml(kids[j], 0, g.def));
        out.push('</div>');
      }
    }
    return out.join('');
  }

  /* ---------- 工作区分组（主页按 cwd 折叠） ---------- */
  function wsName(cwd) {
    var t = String(cwd || '').replace(/\/+$/, '');
    if (!t) return '未指定工作区';
    var parts = t.split('/').filter(Boolean);
    return parts.length ? parts[parts.length - 1] : t;
  }

  function workspaceGroups(items) {
    var map = {}, order = [];
    for (var i = 0; i < items.length; i++) {
      var s = items[i];
      var key = String(s.cwd || '') || '(none)';
      var g = map[key];
      if (!g) {
        g = { key: key, cwd: String(s.cwd || ''), items: [], last: 0, total: 0,
              def: { key: key, title: wsName(s.cwd), cls: 'ws', tone: 'plain' } };
        map[key] = g; order.push(g);
      }
      g.items.push(s);
      g.last = Math.max(g.last, Number(s.updatedAt) || 0, Number(s.lastAssistantTime) || 0);
    }
    order.sort(function (a, b) { return b.last - a.last; });
    for (var j = 0; j < order.length; j++) {
      order[j].items.sort(function (a, b) { return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0); });
      order[j].total = order[j].items.length;
    }
    return order;
  }

  function wsHeadHtml(g, open) {
    return '<h2 class="grp-h grp-h-ws ws-head" data-act="ws-toggle" data-ws="' + esc(g.key) + '">'
      + '<span class="ws-chev">' + (open ? '▾' : '▸') + '</span>'
      + '<span class="grp-t">' + esc(g.def.title) + '</span>'
      + '<span class="grp-n">' + g.total + '</span>'
      + (g.cwd ? '<span class="ws-path">' + esc(shortCwd(g.cwd)) + '</span>' : '')
      + '</h2>';
  }

  function workspaceSectionsHtml(items) {
    var groups = workspaceGroups(items);
    var out = ['<div class="cards">'];
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      var open = (S.wsOpen[g.key] !== undefined) ? !!S.wsOpen[g.key] : (i === 0);
      out.push('<section class="grp grp-ws" data-ws="' + esc(g.key) + '">'
        + wsHeadHtml(g, open)
        + (open ? '<div class="grp-body">' + groupCardsHtml(g) + '</div>' : '')
        + '</section>');
    }
    out.push('</div>');
    return out.join('');
  }

  function sectionsHtml(items) {
    var groups = groupSections(items);
    var out = ['<div class="cards">'];
    for (var i = 0; i < groups.length; i++) {
      var g = groups[i];
      out.push('<section class="grp grp-' + g.def.cls + '" data-sec="' + g.def.key + '">'
        + groupHeadHtml(g)
        + '<div class="grp-body ' + dimClass(g.def) + '">' + groupCardsHtml(g) + '</div>'
        + '</section>');
    }
    out.push('</div>');
    return out.join('');
  }

  function emptyListHtml() {
    var hidden = hiddenSubagentCount();
    var hid = (hideSupported() && hiddenState().items) ? hiddenState().items.length : 0;
    var tip = S.search ? '没有匹配的会话'
      : (hidden ? '还没有会话（' + hidden + ' 个子代理会话已隐藏）'
        : (hid ? '会话都在「隐藏」里（' + hid + ' 个，设置页可恢复）' : '还没有会话'));
    return '<div class="empty">' + tip
      + '<div><button class="btn primary" data-act="goto-new">新建会话</button></div></div>';
  }

  /* 关键词高亮（先转义再包 <mark>，不会破坏 HTML） */
  function highlightHtml(text, q) {
    var t = String(text == null ? '' : text);
    var needle = String(q || '').trim();
    if (!needle || !t) return esc(t);
    var lower = t.toLowerCase();
    var nl = needle.toLowerCase();
    var out = '';
    var i = 0;
    var guard = 0;
    while (i < t.length && guard++ < 400) {
      var j = lower.indexOf(nl, i);
      if (j < 0) { out += esc(t.slice(i)); break; }
      out += esc(t.slice(i, j)) + '<mark>' + esc(t.slice(j, j + needle.length)) + '</mark>';
      i = j + needle.length;
    }
    return out || esc(t);
  }

  function searchResultsHtml() {
    var sr = srchState();
    var q = String(S.search || '').trim();
    var items = Array.isArray(sr.results) ? sr.results : [];
    var tag = sr.fallback
      ? '<span class="sr-tag">本地过滤</span>'
      : '<span class="sr-tag ok">服务端搜索</span>';
    var head = '<div class="sr-bar"><span class="sr-q">「' + esc(truncate(q, 20)) + '」</span>' + tag
      + '<span class="sr-n">' + items.length + ' 条</span></div>';
    if (!items.length) {
      return '<div class="sr-wrap">' + head
        + '<div class="empty">没有找到匹配的会话'
        + '<div class="empty-sub">换个关键词试试，或清空搜索框</div>'
        + '<div><button class="btn ghost sm" data-act="search-clear">清空搜索</button></div></div></div>';
    }
    var rows = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      var sid = String(it.sessionId || it.id || '');
      if (!sid) continue;
      var title = String(it.title || '');
      var snip = String(it.snippet || '');
      var t = Number(it.time) || 0;
      var live = findSession(sid);
      rows.push('<article class="sr-item" data-act="open-session" data-id="' + esc(sid) + '">'
        + '<div class="sr-top"><span class="sr-title">' + highlightHtml(title || '未命名会话', q) + '</span>'
        + (t ? '<time class="sr-time">' + esc(fmtRelative(t)) + '</time>' : '') + '</div>'
        + (snip ? '<div class="sr-snip">' + highlightHtml(snip, q) + '</div>' : '')
        + '<div class="sr-foot"><span class="sr-sid">' + esc(truncate(sid, 22)) + '</span>'
        + (live && live.running ? '<span class="chip st tone-blue"><i class="dot"></i>思考中</span>' : '')
        + (live && needsAny(live) ? '<span class="chip st tone-red"><i class="dot"></i>等待输入</span>' : '')
        + '</div></article>');
    }
    return '<div class="sr-wrap">' + head + '<div class="sr-list">' + rows.join('') + '</div></div>';
  }

  /* 列表主体：搜索命中 → 搜索结果；否则 → 八分区卡片（总是返回单根节点） */
  function listBodyHtml() {
    var q = String(S.search || '').trim();
    var sr = srchState();
    if (q && Array.isArray(sr.results)) return searchResultsHtml();
    var items = filteredSessions();
    if (!items.length) {
      if (q && sr.loading) return '<div class="center-hint"><span class="spinner"></span> 正在搜索…</div>';
      return emptyListHtml();
    }
    return (S.groupMode === 'workspace' ? workspaceSectionsHtml(items) : sectionsHtml(items));
  }

  function listCardsHtml() { return listBodyHtml(); }

  function searchHintHtml() {
    var q = String(S.search || '').trim();
    var sr = srchState();
    if (!q) return '';
    if (sr.loading) return '<span class="srch-hint"><span class="spinner"></span> 搜索中…</span>';
    /* 只有「上游 search 不可用、本端过滤」时才提示；bridge 侧 fallback 已在结果条上标注 */
    if (sr.fallback && !Array.isArray(sr.results)) return '<span class="srch-hint">服务端搜索不可用，已按本地过滤</span>';
    return '';
  }

  function patchListCards(app) {
    var sc = app.querySelector('[data-scroll="list"]');
    if (!sc) return false;
    var box = sc.querySelector('.list-body');
    if (!box) return false;
    box.innerHTML = listBodyHtml();
    var subEl = app.querySelector('.tb-sub');
    if (subEl) subEl.textContent = listSubText();
    var countEl = app.querySelector('.count');
    if (countEl) countEl.textContent = String(visibleSessions().length);
    var xBtn = app.querySelector('.searchbar [data-act="search-clear"]');
    if (xBtn) xBtn.hidden = !String(S.search || '').trim();
    var hintEl = app.querySelector('.list-hint .srch-hint');
    var want = searchHintHtml();
    if (hintEl && !want && hintEl.parentNode) hintEl.parentNode.removeChild(hintEl);
    else if (hintEl) { var hh = document.createElement('span'); hh.innerHTML = want; hintEl.parentNode.replaceChild(hh.firstChild, hintEl); }
    var ul = app.querySelector('.list-hint .hint-unread');
    if (ul) ul.textContent = unreadCount() ? unreadCount() + ' 条未读' : '';
    S.listSig = sessionsSig();
    return true;
  }

  function viewList() {
    var sub = listSubText();
    var body = listBodyHtml();
    return '<section class="screen">'
      + '<header class="topbar">'
      + '<div class="tb-main"><div class="tb-title">会话<span class="count">' + visibleSessions().length + '</span></div>'
      + '<div class="tb-sub">' + esc(sub) + '</div></div>'
      + '<button class="icon-btn" data-act="goto-settings" aria-label="设置">' + ICON.gear + '</button>'
      + '<button class="icon-btn accent" data-act="goto-new" aria-label="新建会话">' + ICON.plus + '</button>'
      + '</header>'
      + '<div class="searchbar"><div class="search-row">'
      + '<input id="f-search" class="input search" type="search" placeholder="搜索会话、消息…" value="' + esc(S.search) + '" autocomplete="off">'
      + '<button class="chip-toggle srch-x" data-act="search-clear" aria-label="清空搜索"'
      + (String(S.search || '').trim() ? '' : ' hidden') + '>✕</button>'
      + groupToggleHtml()
      + subagentToggleHtml()
      + '</div></div>'
      + '<div class="scroll" data-scroll="list">' + pullHtml()
      + '<div class="list-hint"><span>下拉刷新 · 长按会话管理</span>' + searchHintHtml() + unreadHintHtml() + '</div>'
      + '<div class="list-body">' + body + '</div></div>'
      + '</section>';
  }

  function groupToggleHtml() {
    var ws = S.groupMode === 'workspace';
    return '<button class="chip-toggle" data-act="group-toggle">' + (ws ? '按工作区' : '按时间') + '</button>';
  }

  function pullHtml() {
    return '<div class="pull" data-pull><span class="spinner"></span><span class="pull-text">'
      + (S.route === 'chat' ? '下拉加载更早的消息' : '下拉刷新') + '</span></div>';
  }

  function previewText(s) {
    var a = String(s.lastAssistantText || '').replace(/\s+/g, ' ').trim();
    var u = String(s.lastUserText || '').replace(/\s+/g, ' ').trim();
    if (isSystemReminder(u)) u = '';
    return a || u;
  }

  function loadReads() {
    var st = storage();
    var raw = st ? st.getItem(READ_KEY) : null;
    return parseJson(raw) || {};
  }

  function saveReads() {
    var st = storage();
    if (!st) return;
    try { st.setItem(READ_KEY, JSON.stringify(S.reads)); } catch (e) { /* 忽略 */ }
  }

  function isUnread(s) {
    if (!s || !S.reads) return false;
    var t = Number(s.lastAssistantTime) || 0;
    return t > (Number(S.reads[s.id]) || 0);
  }

  function markRead(id) {
    if (!id) return false;
    var s = findSession(id);
    var t = s ? Math.max(Number(s.lastAssistantTime) || 0, Number(s.updatedAt) || 0) : Date.now();
    if ((Number(S.reads[id]) || 0) >= t) return false;
    S.reads[id] = t;
    saveReads();
    return true;
  }

  function markAllRead() {
    for (var i = 0; i < S.sessions.length; i++) {
      var s = S.sessions[i];
      S.reads[s.id] = Math.max(Number(s.lastAssistantTime) || 0, Number(s.updatedAt) || 0);
    }
    saveReads();
  }

  function unreadCount() {
    var list = visibleSessions();
    var n = 0;
    for (var i = 0; i < list.length; i++) if (isUnread(list[i])) n++;
    return n;
  }

  /* 卡片：左侧 3px 状态竖条 + 同色状态 chip（CONTRACT-v3 第七节） */
  function cardHtml(s, kidsCount, sec) {
    var sub = isSubagent(s);
    var unread = isUnread(s);
    var def = sec || sectionDefOf(sectionKeyOf(s));
    var tone = def.tone || 'plain';
    var preview = plainPreview(previewText(s), 220);
    if (!preview) preview = s.blank ? '空会话' : '（暂无消息）';
    var chips = '';
    if (tone === 'gold') chips += '<span class="chip st tone-gold">' + ICON.pin + '置顶</span>';
    if (needsAny(s)) {
      chips += '<span class="chip st tone-red"><i class="dot breathe"></i>' + esc(needsChipText(s)) + '</span>';
      if (interactionsSupported()) {
        chips += '<button class="chip st tone-red act" data-act="open-interactions" data-id="' + esc(s.id) + '">去处理</button>';
      }
    }
    if (s.running) {
      var started = runStartFor(s);
      chips += '<span class="chip st tone-blue"><i class="dot"></i>思考中…'
        + '<b class="run-clock" data-run="' + started + '">' + esc(fmtDuration(Date.now() - started)) + '</b></span>';
    }
    if (unread) chips += '<span class="chip st tone-mint"><i class="dot"></i>未读</span>';
    if (sub) chips += '<span class="chip sub">子代理</span>';
    if (s.archived) chips += '<span class="chip">已归档</span>';
    var badge = kidsCount ? subBadgeHtml(s, kidsCount) : '';
    /* v1.6：缓存命中率徽标（running 或最近 24h 才显示） */
    badge += cacheBadgeHtml(s);
    if (!chips && !badge) chips = '<span class="chip">' + (s.blank ? '待开始' : '空闲') + '</span>';
    return '<article class="card-item tone-' + tone + (sub ? ' sub' : '') + (unread ? ' unread' : '') + '"'
      + ' data-act="open-session" data-id="' + esc(s.id) + '">'
      + '<div class="card-top">'
      + (unread ? '<span class="unread-dot" aria-label="未读"></span>' : '')
      + '<div class="card-title">' + esc(s.title || '未命名会话') + '</div>'
      + '<time class="card-time">' + esc(fmtRelative(updatedAtOf(s))) + '</time></div>'
      + '<div class="card-preview' + (s.running ? ' breathing' : '') + '">' + esc(preview) + '</div>'
      + '<div class="card-foot">' + chips + badge
      + (sub ? '' : '<span class="card-cwd">' + esc(shortCwd(s.cwd)) + '</span>') + '</div>'
      + '</article>';
  }

  /* 列表里运行中会话的计时：每秒只改文本，不整页重渲染 */
  function patchCardClocks() {
    var clocks = document.querySelectorAll('.card-item .run-clock');
    if (!clocks || !clocks.length) return;
    for (var i = 0; i < clocks.length; i++) {
      var ts = Number(clocks[i].getAttribute('data-run')) || 0;
      if (ts) clocks[i].textContent = fmtDuration(Date.now() - ts);
    }
  }

  /* ---------- 聊天页 ---------- */
  function runElapsed() {
    if (!S.chat.runStartAt) return 0;
    return Date.now() - S.chat.runStartAt;
  }

  function chatStatusText(s) {
    if (s && s.running) return '思考中';
    if (s && needsAny(s)) return '等待输入';
    return recentFinish(s) ? '刚完成' : '空闲';
  }

  function chatSubHtml(s) {
    s = s || {};
    var running = !!s.running;
    var status = chatStatusText(s);
    var statusCls = running ? 'badge-warn' : (needsAny(s) ? 'badge-bad' : 'badge-ok');
    var sub = '<span class="' + statusCls + '">' + esc(status) + '</span>';
    if (running) sub += '<span class="run-clock">' + esc(fmtDuration(runElapsed())) + '</span>';
    var tokens = tokensOf(s);
    /* v1.6：token 数字变成可点按钮 → 打开用量抽屉（点击区靠 CSS ::after 撑到 44px） */
    if (tokens) sub += '<span class="meta-dot">·</span><button class="meta-tokens" data-act="open-usage" aria-label="查看用量与缓存">' + fmtTokens(tokens) + ' tokens</button>';
    var queue = Number(s.queueLen) || 0;
    if (queue) sub += '<span class="meta-dot">·</span><span class="meta-queue">排队 ' + queue + '</span>';
    return sub;
  }

  function chatTopInner(s) {
    s = s || {};
    var label = modelLabelOf(s);
    return '<button class="icon-btn" data-act="back" aria-label="返回">' + ICON.back + '</button>'
      + '<div class="tb-main">'
      + '<div class="tb-title ellipsis"><span class="title-text">' + esc(s.title || '会话') + '</span>'
      + '<button class="edit-mini" data-act="rename-current" aria-label="重命名">✎</button></div>'
      + '<div class="tb-sub">' + chatSubHtml(s) + '</div>'
      + '<div class="tb-sub tb-model"><button class="model-chip" data-act="open-model" aria-label="切换模型">'
      + esc(label || '选择模型') + ' <span class="caret">▾</span></button>'
      + permissionPillHtml(s) + '</div>'
      + '</div>'
      + '<button class="icon-btn deliv-btn" data-act="open-deliverables" aria-label="成果文件">'
      + '<span class="deliv-label">成果</span>'
      + '<span class="deliv-badge">' + deliverableCount() + '</span></button>'
      + '<button class="icon-btn" data-act="refresh-chat" aria-label="刷新">' + ICON.refresh + '</button>';
  }

  function runningBarHtml(s) {
    s = s || {};
    var label = s.running ? '智能体正在思考…' : '处理中…';
    return '<div class="running-bar"><span class="pulse-dot"></span><span>' + label
      + ' <span class="run-clock">' + esc(fmtDuration(runElapsed())) + '</span></span>'
      + '<button class="btn danger sm" data-act="cancel">' + ICON.stop + ' 停止</button></div>';
  }

  function chatMsgsHtml() {
    var msgs = msgsForRender();
    if (!msgs.length) return '';
    return loadMoreHtml() + msgsHtml(msgs);
  }

  function loadMoreHtml() {
    if (!S.chat.hasMore) return '';
    return '<button class="load-more-btn" data-act="load-more"' + (S.chat.loadingMore ? ' disabled' : '') + '>'
      + (S.chat.loadingMore ? '加载中…' : '加载更早的消息') + '</button>';
  }

  function composerInnerHtml() {
    var draft = S.chat.draft || '';
    var canSend = !!draft.trim() || attachmentsReady().length > 0;
    return '<div class="composer">'
      + '<button class="icon-btn pick" data-act="pick-image" aria-label="发送图片">' + ICON.image + '</button>'
      + '<button class="icon-btn pick" data-act="pick-file" aria-label="发送文件">' + ICON.paperclip + '</button>'
      + '<textarea id="f-draft" class="draft" rows="1" placeholder="发消息…" autocomplete="off" spellcheck="false">' + esc(draft) + '</textarea>'
      + '<button class="chip-toggle steer-chip' + (S.chat.steer ? ' on' : '') + '" data-act="steer-toggle" title="插话：不等当前回复结束，直接插入">' + (S.chat.steer ? '插话' : '排队') + '</button>'
      + '<button class="send-btn" data-act="send" aria-label="发送"' + (canSend ? '' : ' disabled') + '>' + ICON.send + '</button>'
      + '<input id="f-image" type="file" accept="image/*" multiple hidden>'
      + '<input id="f-file" type="file" accept="*/*" multiple hidden>'
      + '</div>';
  }

  function viewChat() {
    var s = S.chat.session || findSession(S.chat.sessionId) || {};
    var running = !!s.running;
    var msgs = msgsForRender();
    var body;
    if (S.chat.loading && !msgs.length) {
      body = '<div class="center-hint"><span class="spinner"></span> 加载消息…</div>';
    } else if (!msgs.length) {
      body = '<div class="center-hint">' + (S.chat.error ? esc(S.chat.error) : '还没有消息，说点什么吧') + '</div>';
    } else {
      body = '<div class="msgs">' + chatMsgsHtml() + '</div>';
    }
    return '<section class="screen">'
      + '<header class="topbar chat-top">' + chatTopInner(s) + '</header>'
      + '<div class="chat-body">'
      + '<div class="scroll" data-scroll="chat">' + pullHtml() + body + '</div>'
      + (running ? runningBarHtml(s) : '')
      + '<div class="composer-wrap">' + composerFilesHtml() + composerInnerHtml() + '</div>'
      + '<button class="fab-down" data-act="scroll-bottom" aria-label="回到底部" hidden>' + ICON.down + '</button>'
      + '</div></section>';
  }

  function patchChatView(app) {
    var sc = app.querySelector('[data-scroll="chat"]');
    if (!sc) return false;
    var s = S.chat.session || findSession(S.chat.sessionId) || {};
    var html = chatMsgsHtml();
    var box = sc.querySelector('.msgs');
    var hint = sc.querySelector('.center-hint');
    if (box) {
      box.innerHTML = html;
    } else if (html) {
      if (hint && hint.parentNode) hint.parentNode.removeChild(hint);
      var div = document.createElement('div');
      div.className = 'msgs';
      div.innerHTML = html;
      sc.appendChild(div);
    }
    var hdr = app.querySelector('.chat-top');
    if (hdr) hdr.innerHTML = chatTopInner(s);
    var wrap = app.querySelector('.composer-wrap');
    if (wrap) {
      var ar = wrap.querySelector('.attach-row');
      var fresh = composerFilesHtml();
      if (fresh) {
        var holder = document.createElement('div');
        holder.innerHTML = fresh;
        if (ar && ar.parentNode) ar.parentNode.replaceChild(holder.firstChild, ar);
      } else if (ar && ar.parentNode) {
        ar.parentNode.removeChild(ar);
      }
    }
    var bar = app.querySelector('.running-bar');
    if (s.running && !bar && wrap && wrap.parentNode) {
      var holder2 = document.createElement('div');
      holder2.innerHTML = runningBarHtml(s);
      wrap.parentNode.insertBefore(holder2.firstChild, wrap);
    } else if (!s.running && bar && bar.parentNode) {
      bar.parentNode.removeChild(bar);
    }
    var draftEl = document.getElementById('f-draft');
    if (draftEl) {
      var want = String(S.chat.draft || '');
      if (draftEl.value !== want) {
        draftEl.value = want;
        autosize(draftEl);
      }
      var sendBtn = app.querySelector('.send-btn');
      if (sendBtn) sendBtn.disabled = !want.trim() && !attachmentsReady().length;
    }
    if (S.chat.scrollPinned) scrollBottomNow(sc);
    updateFab(sc);
    S.chat.lastSig = chatSig();
    return true;
  }

  /* ---------- 新建会话 ---------- */
  function viewNew() {
    var cwd = S.form.newCwd || S.meta.defaultCwd || '';
    var chips = '';
    var recent = S.meta.recentCwds || [];
    if (recent.length) {
      var parts = [];
      for (var i = 0; i < recent.length && i < 5; i++) {
        parts.push('<button class="chip" data-act="pick-cwd" data-cwd="' + esc(recent[i]) + '">' + esc(shortCwd(recent[i])) + '</button>');
      }
      chips = '<div class="row" style="flex-wrap:wrap;gap:8px;margin-top:10px">' + parts.join('') + '</div>';
    }
    return '<section class="screen">'
      + topbar('新建会话', { back: true, sub: '选择工作目录并发送第一条消息' })
      + '<div class="scroll"><div class="settings-wrap">'
      + '<div class="card">'
      + '<label class="lbl" for="f-msg">首条消息（可留空）</label>'
      + '<textarea id="f-msg" class="input" rows="4" placeholder="想让智能体做什么？" spellcheck="false">' + esc(S.form.newText) + '</textarea>'
      + '<label class="lbl" for="f-cwd">工作目录</label>'
      + '<input id="f-cwd" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="/vol1/@appshare/Harness/dshapk" value="' + esc(cwd) + '">'
      + chips
      + '<div class="spacer"></div>'
      + '<button class="btn primary block" data-act="create-session"' + (S.form.creating ? ' disabled' : '') + '>'
      + (S.form.creating ? '创建中…' : '创建会话') + '</button>'
      + '<p class="hint">默认目录来自 /m/meta 的 defaultCwd' + (S.meta.bridgeVersion ? '，Bridge ' + esc(S.meta.bridgeVersion) : '') + '。</p>'
      + '</div>'
      + '</div></div></section>';
  }

  /* ---------- 设置页 ---------- */
  function sseText() {
    if (S.sseState === 'on') return 'SSE 已连接';
    if (S.sseState === 'connecting') return 'SSE 连接中…';
    if (S.sseState === 'unsupported') return '轮询（SSE 不可用）';
    return '轮询';
  }

  function pollOptions() {
    var opts = [2, 3, 5, 10, 15, 30];
    var out = [];
    for (var i = 0; i < opts.length; i++) {
      out.push('<option value="' + opts[i] + '"' + (Number(S.config.pollSeconds) === opts[i] ? ' selected' : '') + '>每 ' + opts[i] + ' 秒</option>');
    }
    return out.join('');
  }

  /* ---------- 设置页 v3：隐藏的会话 / 检查更新 ---------- */

  function verText(info) {
    if (!info) return '';
    var v = String(info.versionName || '');
    if (info.versionCode) v += (v ? ' (' : '(') + info.versionCode + ')';
    return v;
  }

  function hiddenGroupHtml() {
    var hs = hiddenState();
    var items = hs.items || [];
    if (!hideSupported() && !items.length) return '';
    var rows = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      var sid = String(it.id || it.sessionId || '');
      if (!sid) continue;
      rows += '<div class="set-row hidden-row"><div class="set-label ellipsis">' + esc(it.title || sid) + '</div>'
        + '<button class="btn ghost sm" data-act="unhide-session" data-id="' + esc(sid) + '">'
        + ICON.restore + ' 恢复</button></div>';
    }
    if (!rows) {
      rows = '<div class="set-note">'
        + (hs.loading ? '读取中…'
          : (hs.err ? '读取失败：' + esc(hs.err) : '没有隐藏的会话')) + '</div>';
    }
    return '<div class="set-group"><h2>隐藏的会话</h2>' + rows
      + '<div class="set-note">隐藏只影响手机端列表，会话本身不受影响；长按卡片可再次隐藏。</div></div>';
  }

  function updateGroupHtml() {
    var u = updState();
    var app = versionInfoOf();
    var cur = curVersionLabel();
    var info = u.info || null;
    var newer = isNewerAvailable();
    var latest = info ? ('v' + String(info.versionName || info.versionCode || '')) : '—';
    var note;
    if (u.checking) note = '<div class="set-note"><span class="spinner"></span> 正在检查更新…</div>';
    else if (u.err && !info) note = '<div class="set-note">' + esc(u.err) + '</div>';
    else if (info && newer) {
      note = '<div class="set-note">发现新版本 <b>' + esc(verText(info)) + '</b>'
        + (Number(info.size) > 0 ? ' · ' + esc(fmtBytes(info.size)) : '')
        + (info.builtAt ? ' · ' + esc(fmtDate(info.builtAt)) : '') + '</div>';
    } else if (info) note = '<div class="set-note ok-note">已是最新版本（' + esc(verText(info)) + '）</div>';
    else note = '<div class="set-note">点「检查更新」查询服务器上的安装包（GET /m/version）。</div>';
    if (u.installing) {
      note += '<div class="set-note install-progress">' + esc(installProgressText(u)) + '</div>';
    }
    var html = '<div class="set-group"><h2>版本与更新</h2>'
      + '<div class="set-row"><div class="set-label">版本</div><div class="set-value">当前 ' + esc(cur) + ' · 最新 ' + esc(latest) + '</div></div>'
      + '<div class="set-row"><div class="set-label">检查更新</div>'
      + '<button class="btn ghost sm" data-act="check-update"' + (u.checking ? ' disabled' : '') + '>'
      + (u.checking ? '检查中…' : '检查') + '</button></div>'
      + note;
    if (newer) {
      html += '<div class="set-actions"><button class="btn primary block" data-act="install-update"'
        + (u.installing ? ' disabled' : '') + '>' + ICON.update + ' '
        + (u.installing ? '正在下载安装包…' : '下载并安装') + '</button></div>';
    }
    if (app.canInstallPackages === false) {
      html += '<div class="set-note">还没授予「安装未知应用」权限：点「下载并安装」会跳到系统设置页，允许后返回再点一次即可。</div>';
    }
    if (!hostHas('installApk')) {
      html += '<div class="set-note">当前 APK 没有 installApk 能力：会退回用系统浏览器 / 下载管理器打开安装包。</div>';
    }
    return html + '</div>';
  }

  function viewSettings() {
    var h = S.health;
    var stateText = h.state === 'ok' ? '已连接' : h.state === 'auth' ? '令牌无效'
      : h.state === 'checking' ? '检测中…' : h.state === 'down' ? '无法连接' : '未检测';
    var stateCls = h.state === 'ok' ? 'badge-ok' : 'badge-bad';
    var app = S.appInfo || {};
    var ver = app.versionName
      ? app.versionName + (app.versionCode ? ' (' + app.versionCode + ')' : '')
      : ('浏览器调试 · v' + APP_VERSION);
    var notifyOn = !!S.config.notifyEnabled;
    var subWin = app.screenWidth && app.screenHeight ? (app.screenWidth + '×' + app.screenHeight) : '-';
    return '<section class="screen">'
      + topbar('设置', { back: true, sub: '服务器、外观、通知与本地缓存' })
      + '<div class="scroll"><div class="settings-wrap">'
      + '<div class="set-group"><h2>连接</h2>'
      + '<label class="lbl" for="s-url">服务器地址</label>'
      + '<input id="s-url" class="input" type="url" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="http://192.168.2.240:18765" value="' + esc(S.config.serverUrl) + '">'
      + '<label class="lbl" for="s-token">访问令牌</label>'
      + '<input id="s-token" class="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" value="' + esc(S.config.token) + '">'
      + '<div class="row gap" style="margin-top:12px">'
      + '<button class="btn primary grow" data-act="save-settings">保存并重连</button>'
      + '<button class="btn ghost" data-act="test-conn">测试</button></div>'
      + '<div class="set-note">状态：<span class="' + stateCls + '">' + esc(stateText) + '</span>'
      + ' · 通道 ' + (h.channel === 'host' ? '原生 httpRequest' : 'fetch')
      + (h.bridge ? ' · Bridge ' + esc(h.bridge) : '') + '</div>'
      + '</div>'
      + appearanceGroupHtml()
      + '<div class="set-group"><h2>通知与刷新</h2>'
      + '<div class="set-row"><div class="set-label">通知提醒</div>'
      + '<button class="switch ' + (notifyOn ? 'on' : '') + '" data-act="toggle-notify" role="switch" aria-checked="' + (notifyOn ? 'true' : 'false') + '"><span class="knob"></span></button></div>'
      + '<div class="set-note">开启后由前台服务每 ' + esc(String(S.config.pollSeconds)) + ' 秒检查新回复；有新回复或需要输入时发系统通知。' + (HOST ? '' : '（仅 APK 内可用）') + '</div>'
      + '<div class="set-row"><div class="set-label">显示子代理会话</div>'
      + '<button class="switch ' + (S.config.showSubagents ? 'on' : '') + '" data-act="toggle-subagents" role="switch" aria-checked="' + (S.config.showSubagents ? 'true' : 'false') + '"><span class="knob"></span></button></div>'
      + '<div class="set-note">关闭时列表只显示父会话及「N 个子会话」数量；开启后子会话折叠在父卡片下方，点角标展开/收起。</div>'
      + '<div class="set-row"><div class="set-label">轮询间隔</div>'
      + '<select id="s-poll" class="select">' + pollOptions() + '</select></div>'
      + '<div class="set-note">前台列表默认 3 秒；SSE /m/events 可用时优先实时推送，当前：' + esc(sseText()) + '。</div>'
      + '</div>'
      + hiddenGroupHtml()
      + updateGroupHtml()
      + '<div class="set-group"><h2>缓存与信息</h2>'
      + '<div class="set-row"><div class="set-label">本地缓存</div><button class="btn ghost sm" data-act="clear-cache">清空</button></div>'
      + '<div class="set-row"><div class="set-label">应用版本</div><div class="set-value">' + esc(ver) + '</div></div>'
      + '<div class="set-row"><div class="set-label">Bridge 版本</div><div class="set-value">' + esc(h.bridge || S.meta.bridgeVersion || '-') + '</div></div>'
      + '<div class="set-row"><div class="set-label">DSH 状态</div><div class="set-value">' + (h.dsh ? '在线' : '离线 / 未知') + '</div></div>'
      + '<div class="set-row"><div class="set-label">实时通道</div><div class="set-value">' + esc(sseText()) + '</div></div>'
      + '<div class="set-row"><div class="set-label">首页分区</div><div class="set-value">' + (pinSupported() ? '置顶 / 隐藏 可用' : '仅状态分区') + '</div></div>'
      + '<div class="set-row"><div class="set-label">服务端搜索</div><div class="set-value">' + (srchState().fallback ? '本地过滤（降级）' : '可用') + '</div></div>'
      + '<div class="set-row"><div class="set-label">屏幕</div><div class="set-value">' + esc(subWin) + ' · ' + (themeState().theme === 'dark' ? '深色' : '浅色') + '主题</div></div>'
      + '<div class="set-row"><div class="set-label">主题模式</div><div class="set-value">' + esc(themeModeName(themeState().mode)) + '</div></div>'
      + '<div class="set-row"><div class="set-label">断开并返回连接页</div><button class="btn ghost sm" data-act="disconnect">退出</button></div>'
      + '</div>'
      + '</div></div></section>';
  }

  /* ================================================================== *
   * 16. 交互：滚动 / 下拉刷新 / 右滑重命名 / 长按复制
   * ================================================================== */

  var PULL = {
    active: false, startY: 0, startX: 0, pull: 0, swipe: 0,
    card: null, cardId: '', msgId: '', mode: null,
    lpTimer: null, lpFired: false, atTop: false
  };
  var suppressUntil = 0;

  function suppressClick() { suppressUntil = Date.now() + 700; }

  function clearLongPress() {
    if (PULL.lpTimer) { clearTimeout(PULL.lpTimer); PULL.lpTimer = null; }
  }

  function showPull(h) {
    var el = document.querySelector('[data-pull]');
    if (!el) return;
    el.style.height = Math.round(Math.max(0, h)) + 'px';
    el.classList.toggle('armed', h >= 50);
    var t = el.querySelector('.pull-text');
    if (t) {
      var more = h >= 50;
      if (S.route === 'chat') t.textContent = more ? '松开加载更早的消息' : '下拉加载更早的消息';
      else t.textContent = more ? '松开刷新' : '下拉刷新';
    }
  }

  function hidePull() {
    var el = document.querySelector('[data-pull]');
    if (!el) return;
    el.style.height = '0px';
    el.classList.remove('armed', 'refreshing');
  }

  function triggerPull() {
    var el = document.querySelector('[data-pull]');
    if (el) {
      el.classList.add('refreshing');
      el.style.height = '46px';
      var t = el.querySelector('.pull-text');
      if (t) t.textContent = S.route === 'chat' ? '加载中…' : '刷新中…';
    }
    function done() {
      var e2 = document.querySelector('[data-pull]');
      if (e2) {
        e2.classList.remove('refreshing', 'armed');
        e2.style.height = '0px';
      }
    }
    if (S.route === 'chat') {
      loadMoreHistory();
      setTimeout(done, 700);
    } else {
      refreshState({ silent: true }).then(done, done);
    }
  }

  function bindScroller() {
    var sc = document.querySelector('#app [data-scroll]');
    if (!sc || sc.__bound) return;
    sc.__bound = true;
    sc.addEventListener('scroll', onScroll, { passive: true });
    sc.addEventListener('touchstart', onTouchStart, { passive: true });
    sc.addEventListener('touchmove', onTouchMove, { passive: false });
    sc.addEventListener('touchend', onTouchEnd, { passive: true });
    sc.addEventListener('touchcancel', onTouchEnd, { passive: true });
  }

  function updateFab(sc) {
    var fab = document.querySelector('.fab-down');
    if (!fab) return;
    var dist = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    fab.hidden = dist < 240;
  }

  function onScroll(e) {
    var sc = e.currentTarget;
    if (sc.getAttribute('data-scroll') === 'chat') {
      var dist = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      S.chat.scrollPinned = dist < 80;
      updateFab(sc);
    }
  }

  function copyMessage(mid) {
    var list = msgsForRender();
    for (var i = 0; i < list.length; i++) {
      if (msgKey(list[i]) !== mid) continue;
      var text = msgCopyText(list[i]);
      if (!text) { toast('这条消息没有可复制的文字'); return; }
      copyText(text).then(function (ok) { toast(ok ? '已复制' : '复制失败，长按可手动选择'); });
      return;
    }
  }

  function onTouchStart(e) {
    var sc = e.currentTarget;
    var t = e.touches && e.touches[0];
    if (!t) return;
    PULL.active = true;
    PULL.startY = t.clientY;
    PULL.startX = t.clientX;
    PULL.pull = 0;
    PULL.swipe = 0;
    PULL.mode = null;
    PULL.card = null;
    PULL.cardId = '';
    PULL.msgId = '';
    PULL.lpFired = false;
    PULL.atTop = sc.scrollTop <= 0;
    clearLongPress();
    var card = closest(e.target, '.card-item');
    if (card && S.route === 'list') {
      PULL.card = card;
      PULL.cardId = card.getAttribute('data-id') || '';
      PULL.lpTimer = setTimeout(function () {
        if (!PULL.active || !PULL.card) return;
        PULL.lpFired = true;
        openCardActions(PULL.cardId);
        haptic(15);
      }, 520);
    }
    var msgEl = closest(e.target, '.msg[data-mid]');
    if (msgEl && S.route === 'chat' && !closest(e.target, 'button')) {
      PULL.msgId = msgEl.getAttribute('data-mid') || '';
      var mid = PULL.msgId;
      PULL.lpTimer = setTimeout(function () {
        if (!PULL.active || !mid) return;
        PULL.lpFired = true;
        copyMessage(mid);
        haptic(15);
      }, 520);
    }
  }

  function onTouchMove(e) {
    if (!PULL.active) return;
    if (PULL.lpFired) return;
    var t = e.touches && e.touches[0];
    if (!t) return;
    var dy = t.clientY - PULL.startY;
    var dx = t.clientX - PULL.startX;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) clearLongPress();
    if (PULL.card && dx > 0 && Math.abs(dx) > Math.abs(dy) + 4) {
      PULL.swipe = dx;
      PULL.card.style.transform = 'translateX(' + Math.min(96, dx) + 'px)';
      PULL.card.classList.add('swiping');
      if (e.cancelable) e.preventDefault();
      return;
    }
    if (PULL.atTop && dy > 0 && Math.abs(dy) > Math.abs(dx)) {
      if (dy > 10 && e.cancelable) e.preventDefault();
      PULL.mode = 'pull';
      PULL.pull = Math.min(88, dy * 0.5);
      showPull(PULL.pull);
    }
  }

  function onTouchEnd() {
    clearLongPress();
    if (PULL.card) {
      PULL.card.style.transform = '';
      PULL.card.classList.remove('swiping');
      if (PULL.swipe > 72) {
        suppressClick();
        var s = findSession(PULL.cardId);
        openRename(PULL.cardId, s ? s.title : '');
      }
    }
    if (PULL.mode === 'pull') {
      if (PULL.pull >= 50) triggerPull();
      else hidePull();
    }
    if (PULL.lpFired) suppressClick();
    PULL.active = false;
    PULL.card = null;
    PULL.swipe = 0;
    PULL.pull = 0;
    PULL.mode = null;
    PULL.msgId = '';
  }

  /* ================================================================== *
   * 17. 事件绑定
   * ================================================================== */

  function onInput(e) {
    var el = e.target;
    if (!el || !el.id) return;
    var v = el.value;
    if (el.id === 'f-url') {
      S.config.serverUrl = v.trim();
      if (/^dshm:\/\//i.test(v.trim())) applyPair(v);
    } else if (el.id === 'f-token') {
      S.config.token = v.trim();
    } else if (el.id === 's-url') {
      S.config.serverUrl = v.trim();
    } else if (el.id === 's-token') {
      S.config.token = v.trim();
    } else if (el.id === 'f-search') {
      S.search = v;
      rerenderListScroll();
      var sr = srchState();
      if (sr.timer) { clearTimeout(sr.timer); sr.timer = null; }
      var q = String(v || '').trim();
      if (!q) {
        sr.seq++;
        sr.results = null;
        sr.loading = false;
        sr.fallback = false;
        sr.q = '';
        rerenderListScroll();
      } else {
        /* 先立刻本地过滤给反馈，300ms 后再走服务端搜索 */
        sr.timer = setTimeout(function () {
          sr.timer = null;
          runSearch(q);
        }, 300);
      }
    } else if (el.id === 'f-draft') {
      S.chat.draft = v;
      var btn = document.querySelector('.send-btn');
      if (btn) btn.disabled = !v.trim() && !attachmentsReady().length;
      autosize(el);
    } else if (el.id === 'f-msg') {
      S.form.newText = v;
    } else if (el.id === 'f-cwd') {
      S.form.newCwd = v;
    } else if (el.id === 'f-pair') {
      S.form.pairText = v;
    } else if (el.id === 's-theme-hex') {
      /* 自定义 hex：边输入边校验；合法就立即生效（非法只提示，不改主题色） */
      var raw = String(v || '').trim();
      var norm = normHex(raw);
      if (norm) {
        S.themeErr = '';
        applyThemeColor(norm);
        patchThemeUi();
      } else {
        S.themeErr = raw ? '颜色格式应为 #RRGGBB（例如 #12b8a6）' : '';
        patchThemeErr();
      }
    }
  }

  function applyPair(raw) {
    var p = parsePair(raw);
    if (!p || !p.serverUrl) { toast('配对串格式不正确'); return false; }
    S.config.serverUrl = p.serverUrl;
    if (p.token) S.config.token = p.token;
    S.form.pairOpen = false;
    S.form.pairText = '';
    toast('已填入服务器与令牌');
    render();
    return true;
  }

  function rerenderListScroll() {
    var app = document.getElementById('app');
    if (!app || S.route !== 'list') return;
    if (patchListCards(app)) return;
    var cap = captureView();
    app.innerHTML = viewList();
    restoreView(cap);
    bindScroller();
  }

  function onChange(e) {
    var el = e.target;
    if (!el || !el.id) return;
    if (el.id === 's-poll') {
      S.config.pollSeconds = Math.max(2, Math.min(60, Number(el.value) || 3));
      persistConfig();
      toast('轮询间隔已改为 ' + S.config.pollSeconds + ' 秒');
      render();
      return;
    }
    if (el.id === 'f-image') { handlePickedFiles(el.files, 'image'); return; }
    if (el.id === 'f-file') { handlePickedFiles(el.files, 'file'); return; }
    if (el.id === 's-theme-color' || el.id === 's-theme-hex') {
      /* 取色器 / hex 文本框确认：合法就应用，非法给出校验提示 */
      var hv = normHex(el.value);
      if (hv) {
        S.themeErr = '';
        applyThemeColor(hv);
        patchThemeUi();
      } else {
        S.themeErr = '颜色格式应为 #RRGGBB（例如 #12b8a6）';
        patchThemeErr();
      }
      return;
    }
  }

  function onKeyDown(e) {
    var el = e.target;
    if (el && el.id === 'f-draft' && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendPrompt();
      return;
    }
    if (el && el.id === 'm-input' && e.key === 'Enter' && S.modal && S.modal.kind === 'rename') {
      e.preventDefault();
      submitModal();
      return;
    }
    if (e.key === 'Escape' && S.modal) { closeModal(); }
  }

  function submitModal() {
    var m = S.modal;
    if (!m) return;
    if (m.kind === 'rename') {
      var input = document.getElementById('m-input');
      var title = input ? input.value : '';
      var sid = m.sessionId;
      closeModal();
      doRename(sid, title);
    } else if (m.kind === 'confirm' && m.action === 'clear-cache') {
      closeModal();
      performClearCache();
    } else if (m.kind === 'confirm' && m.action === 'disconnect') {
      closeModal();
      doDisconnect();
    } else if (m.kind === 'confirm' && m.action === 'set-permission') {
      /* 危险档位二次确认后：重新打开权限弹层（切换中态）再发请求 */
      doSetPermission(String(m.sessionId || ''), String(m.preset || ''));
    }
  }

  function doDisconnect() {
    S.config.token = '';
    persistConfig();
    stopSse();
    stopChatStream();
    resetServerCaps();
    S.sessions = [];
    S.chat = newChat();
    S.listSig = '';
    S.health.state = 'unknown';
    S.route = 'connect';
    S.params = {};
    try { history.replaceState({ route: 'connect', params: {} }, '', '#/connect'); } catch (e) { /* 忽略 */ }
    render();
  }

  function onClick(e) {
    var link = closest(e.target, 'a[data-ext]');
    if (link) {
      e.preventDefault();
      openExternal(link.getAttribute('href') || '');
      return;
    }
    if (e.target && e.target.id === 'modal') { closeModal(); return; }
    var el = closest(e.target, '[data-act]');
    if (!el) return;
    if (Date.now() < suppressUntil) return;
    var act = el.getAttribute('data-act');
    var id = el.getAttribute('data-id');

    if (act === 'back') { goBack(); return; }
    if (act === 'goto-new') { nav('new', null); return; }
    if (act === 'goto-settings') { nav('settings', null); return; }
    if (act === 'ws-toggle') {
      var wk = el.getAttribute('data-ws') || '';
      if (wk) { S.wsOpen[wk] = !((S.wsOpen[wk] !== undefined) ? S.wsOpen[wk] : true); render(); }
      return;
    }
    if (act === 'group-toggle') {
      S.groupMode = (S.groupMode === 'workspace') ? 'time' : 'workspace';
      render(); return;
    }
    if (act === 'steer-toggle') {
      S.chat.steer = !S.chat.steer;
      toast(S.chat.steer ? '插话模式：回复进行中也会立即插入' : '排队模式：等当前回复结束后再发');
      render(); return;
    }
    if (act === 'open-session') { openSession(id); return; }
    if (act === 'rename-current') {
      var s0 = S.chat.session || findSession(S.chat.sessionId);
      openRename(S.chat.sessionId, s0 ? s0.title : '');
      return;
    }
    if (act === 'send') { sendPrompt(); return; }
    if (act === 'cancel') { cancelRun(); return; }
    if (act === 'refresh-chat') {
      toast('刷新中…');
      loadChat(S.chat.sessionId, { silent: false });
      return;
    }
    if (act === 'load-more') { loadMoreHistory(); return; }
    if (act === 'scroll-bottom') {
      var sc = document.querySelector('#app [data-scroll="chat"]');
      S.chat.scrollPinned = true;
      scrollBottomNow(sc);
      return;
    }
    if (act === 'create-session') { createSession(); return; }
    if (act === 'pick-cwd') {
      S.form.newCwd = el.getAttribute('data-cwd') || '';
      var cwdInput = document.getElementById('f-cwd');
      if (cwdInput) cwdInput.value = S.form.newCwd;
      return;
    }
    if (act === 'test-conn') { testConnection(); return; }
    if (act === 'toggle-pair') { S.form.pairOpen = !S.form.pairOpen; render(); return; }
    if (act === 'parse-pair') { applyPair(S.form.pairText || ''); return; }
    if (act === 'save-settings') { saveSettings(); return; }
    if (act === 'toggle-notify') { toggleNotify(); return; }
    if (act === 'toggle-subagents') { toggleSubagents(); return; }
    if (act === 'toggle-subs') { toggleSubOpen(id || ''); return; }
    if (act === 'clear-cache') { clearCache(); return; }
    if (act === 'disconnect') {
      openModal({
        kind: 'confirm',
        title: '断开连接',
        message: '将清除本机保存的访问令牌并返回连接页，服务器上的数据不受影响。',
        okText: '退出',
        action: 'disconnect'
      });
      return;
    }
    if (act === 'modal-cancel') { closeModal(); return; }
    if (act === 'modal-ok') { submitModal(); return; }
    if (act === 'sheet-close') { closeModal(); return; }
    if (act === 'open-model') { openModelPicker(); return; }
    if (act === 'pick-provider') { pickProvider(el.getAttribute('data-p') || ''); return; }
    if (act === 'pick-model') { pickModelOption(el.getAttribute('data-m') || ''); return; }
    if (act === 'pick-effort') { pickEffort(el.getAttribute('data-e') || ''); return; }
    if (act === 'model-confirm') { confirmModel(); return; }
    if (act === 'open-deliverables') { openDeliverables(); return; }
    if (act === 'open-deliverable') { openDeliverableByIdx(el.getAttribute('data-idx')); return; }
    if (act === 'view-image') {
      S.view = {
        title: el.getAttribute('data-name') || '图片',
        kind: 'image',
        src: el.getAttribute('data-src') || '',
        text: '',
        loading: false,
        clipped: false
      };
      openModal({ kind: 'viewer' });
      return;
    }
    if (act === 'save-deliv') { saveDeliverable(el.getAttribute('data-idx')); return; }
    if (act === 'toggle-html-preview' && S.view && S.view.isHtml) { S.view.showHtml = !S.view.showHtml; renderModal(); return; }
    if (act === 'save-view') { saveView(); return; }
    if (act === 'save-file') {
      downloadFile(el.getAttribute('data-src') || '', el.getAttribute('data-name') || '附件', 'dl-' + Date.now());
      return;
    }
    if (act === 'pick-image') { pickFileInput('image'); return; }
    if (act === 'pick-file') { pickFileInput('file'); return; }
    if (act === 'rm-att') { removeAttachment(el.getAttribute('data-key') || ''); return; }
    if (act === 'toggle-fold') { toggleFold(el.getAttribute('data-key') || ''); return; }
    /* ---------- v3 ---------- */
    if (act === 'card-pin') {
      var pinId = id || (S.modal && S.modal.sessionId) || '';
      closeModal();
      togglePin(pinId);
      return;
    }
    if (act === 'card-hide') {
      var hideId = id || (S.modal && S.modal.sessionId) || '';
      closeModal();
      setHidden(hideId, true);
      return;
    }
    if (act === 'card-rename') {
      var renId = id || (S.modal && S.modal.sessionId) || '';
      var renS = findSession(renId);
      closeModal();
      openRename(renId, renS ? renS.title : '');
      return;
    }
    if (act === 'unhide-session') { setHidden(id || '', false); return; }
    if (act === 'search-clear') { clearSearch(); return; }
    if (act === 'check-update') { checkUpdate(true); return; }
    if (act === 'install-update') { installUpdate(); return; }
    /* ---------- v1.5 外观 / 更新横幅 ---------- */
    if (act === 'pick-theme') { setThemeColor(el.getAttribute('data-hex') || '', { notify: true }); return; }
    if (act === 'pick-theme-mode') { setThemeMode(el.getAttribute('data-mode') || 'system'); return; }
    if (act === 'reset-theme') { resetThemeColor(); return; }
    if (act === 'upd-install') { installUpdate(); return; }
    if (act === 'upd-dismiss') { dismissUpdateBanner(); return; }
    if (act === 'open-interactions') { openInteractions(id || ''); return; }
    /* ---------- v1.6 访问权限 / 用量 ---------- */
    if (act === 'open-permission') { openPermissionSheet(id || S.chat.sessionId); return; }
    if (act === 'pick-permission') { pickPermission(el.getAttribute('data-p') || ''); return; }
    if (act === 'open-usage') { openUsageDrawer(id || S.chat.sessionId); return; }
    if (act === 'usage-retry') { loadUsage(); return; }
    if (act === 'ix-answer') {
      answerInteraction(el.getAttribute('data-id') || '', el.getAttribute('data-opt') || '');
      return;
    }
    if (act === 'banner-close') { clearBanner(); return; }
    if (act === 'banner-retry') {
      clearBanner();
      if (S.route === 'list') refreshState({ silent: false });
      else if (S.route === 'chat') loadChat(S.chat.sessionId, { silent: false });
      else if (S.route === 'settings' || S.route === 'connect') checkHealth();
      else if (S.route === 'new') loadMeta();
      return;
    }
  }

  function saveSettings() {
    S.config.serverUrl = normalizeBaseUrl(S.config.serverUrl);
    S.config.pollSeconds = Math.max(2, Math.min(60, Number(S.config.pollSeconds) || 3));
    persistConfig();
    toast('已保存');
    S.sseTries = 0;
    stopSse();
    /* 换服务器后清掉 v3 能力探测与增量游标（避免把旧 bridge 的 since 发给新 bridge） */
    resetServerCaps();
    refreshState({ silent: true }).then(function () {
      if (S.route === 'settings') render();
    });
    startSse();
    render();
  }

  function toggleSubagents() {
    S.config.showSubagents = !S.config.showSubagents;
    S.subOpen = {};
    persistConfig();
    S.listSig = '';
    toast(S.config.showSubagents ? '已显示子会话（折叠在父卡片下方）' : '已隐藏子代理会话');
    render();
  }

  function toggleNotify() {
    var on = !S.config.notifyEnabled;
    if (!HOST || typeof HOST.startMonitor !== 'function') {
      toast('通知功能仅在 APK 内可用');
      return;
    }
    try {
      if (on) HOST.startMonitor();
      else if (typeof HOST.stopMonitor === 'function') HOST.stopMonitor();
      S.config.notifyEnabled = on;
      persistConfig();
      toast(on ? '已开启通知监控' : '已关闭通知监控');
    } catch (e) {
      toast('操作失败：' + (e && e.message ? e.message : '未知错误'));
    }
    render();
  }

  function clearCache() {
    openModal({
      kind: 'confirm',
      title: '清空本地缓存',
      message: '将清除本机缓存的会话列表与消息记录，服务器上的数据不受影响。',
      okText: '清空',
      action: 'clear-cache'
    });
  }

  function performClearCache() {
    var st = storage();
    if (st) { try { st.removeItem(CACHE_KEY); } catch (e) { /* 忽略 */ } }
    S.sessions = [];
    S.chat = newChat();
    S.search = '';
    S.listSig = '';
    toast('本地缓存已清空');
    nav('list', null, { replace: true });
  }

  function openExternal(url) {
    if (!/^https?:\/\//i.test(url)) return;
    if (hostHas('openExternal')) {
      try { HOST.openExternal(url); return; } catch (e) { /* 回退 */ }
    }
    try { W.open(url, '_blank'); } catch (e) { /* 忽略 */ }
  }

  function autosize(el) {
    if (!el) return;
    try {
      el.style.height = 'auto';
      el.style.height = Math.min(120, Math.max(44, el.scrollHeight)) + 'px';
    } catch (e) { /* 忽略 */ }
  }

  function bindGlobalEvents() {
    document.addEventListener('click', onClick, false);
    document.addEventListener('input', onInput, false);
    document.addEventListener('change', onChange, false);
    document.addEventListener('keydown', onKeyDown, false);
    W.addEventListener('popstate', onPopState, false);
    document.addEventListener('visibilitychange', onVisibility, false);
  }

  function onVisibility() {
    if (document.hidden) return;
    if (S.route === 'list') {
      refreshState({ silent: true });
      if (S.sseState === 'off') startSse();
    } else if (S.route === 'chat') {
      loadChat(S.chat.sessionId, { silent: true });
    }
  }

  /* ================================================================== *
   * 18. 路由
   * ================================================================== */

  function routeHash(route, params) {
    if (route === 'chat' && params && params.sessionId) return '#/chat/' + encodeURIComponent(params.sessionId);
    return '#/' + route;
  }

  function nav(route, params, opts) {
    S.route = route;
    S.params = params || {};
    opts = opts || {};
    try {
      var st = { route: route, params: S.params };
      if (opts.replace) history.replaceState(st, '', routeHash(route, S.params));
      else history.pushState(st, '', routeHash(route, S.params));
    } catch (e) { /* file:// 下 history 可能受限 */ }
    routeEnter();
    render();
  }

  function goBack() {
    if (S.route === 'list' || S.route === 'connect') return;
    try {
      if (history.length > 1) { history.back(); return; }
    } catch (e) { /* 忽略 */ }
    nav('list', null, { replace: true });
  }

  function routeEnter() {
    if (S.route !== 'chat') stopChatStream();
    if (S.route === 'chat') {
      if (S.params && S.params.sessionId && S.params.sessionId !== S.chat.sessionId) {
        setChatSession(S.params.sessionId);
      }
      if (S.chat.sessionId) loadChat(S.chat.sessionId, { silent: false });
      loadPermissions();
    } else if (S.route === 'list') {
      refreshState({ silent: true });
      loadPermissions();
      startSse();
      /* 首次连接后也补一次启动检查（6 小时内已检查过会自动跳过） */
      startupUpdateCheck();
    } else if (S.route === 'new') {
      loadMeta();
    } else if (S.route === 'settings') {
      checkHealth();
      loadCaps();
      if (hideSupported()) loadHidden();
      if (!updState().loaded) checkUpdate(false);
    }
  }

  function onPopState(ev) {
    var st = ev && ev.state;
    if (st && st.route) {
      S.route = st.route;
      S.params = st.params || {};
    } else {
      S.route = (S.config && S.config.token) ? 'list' : 'connect';
      S.params = {};
    }
    routeEnter();
    render();
  }

  function deepLinkSessionId() {
    try {
      var m = /sessionId=([^&#]+)/.exec(String(W.location && W.location.search) + String(W.location && W.location.hash));
      if (m) return decodeURIComponent(m[1]);
      var h = /^#\/chat\/(.+)$/.exec(String((W.location && W.location.hash) || ''));
      if (h) return decodeURIComponent(h[1]);
    } catch (e) { /* 忽略 */ }
    return '';
  }

  function checkHealth() {
    return api('/m/health', { timeout: 7000, retries: 2 }).then(function (h) {
      S.health.bridge = h.bridge || S.health.bridge;
      S.health.dsh = !!h.dsh;
      setHealth('ok');
      if (S.route === 'settings' || S.route === 'connect') render();
    }).catch(function () {
      if (S.route === 'settings' || S.route === 'connect') render();
    });
  }

  /* ================================================================== *
   * 19. SSE 与轮询
   * ================================================================== */

  function stopSse() {
    if (S.sse) {
      try { S.sse.close(); } catch (e) { /* 忽略 */ }
      S.sse = null;
    }
    S.sseState = 'off';
  }

  function startSse() {
    if (S.sseState === 'on' || S.sseState === 'connecting') return;
    if (typeof EventSource !== 'function') { S.sseState = 'unsupported'; return; }
    if (!S.config || !S.config.token || !normalizeBaseUrl(S.config.serverUrl)) return;
    if (S.sseTries >= 3) { S.sseState = 'off'; return; }
    stopSse();
    var url = normalizeBaseUrl(S.config.serverUrl) + '/m/events?t=' + encodeURIComponent(S.config.token);
    var es;
    try { es = new EventSource(url); } catch (e) { S.sseState = 'off'; return; }
    S.sse = es;
    S.sseState = 'connecting';
    function onState(ev) {
      var data = parseJson(ev.data);
      if (data && data.sessions) {
        applySessions(data.sessions, data.serverTime);
        var sig = sessionsSig();
        if (S.route === 'list' && sig !== S.listSig) {
          S.listSig = sig;
          render();
        } else {
          S.listSig = sig;
        }
      }
    }
    es.addEventListener('state', onState);
    es.addEventListener('message', onState);
    es.addEventListener('open', function () {
      S.sseState = 'on';
      S.sseTries = 0;
      if (S.route === 'list') render();
    });
    es.addEventListener('error', function () {
      S.sseTries++;
      if (S.sse) { try { S.sse.close(); } catch (e) { /* 忽略 */ } S.sse = null; }
      S.sseState = 'off';
      if (S.route === 'list') render();
      if (S.sseTries < 3) {
        setTimeout(function () {
          if (!document.hidden && S.route === 'list') startSse();
        }, 15000);
      }
    });
  }

  /* ================================================================== *
   * 19.5 v3：聊天页准实时 —— /m/stream/<id> SSE + /since 增量
   *       SSE 不通时自动退回原来的 loadChat 轮询（旧逻辑保留）
   * ================================================================== */

  function chatStream() {
    var c = S.chat;
    var def = function () {
      return { es: null, sid: '', state: 'off', tries: 0, pulling: false, timer: null };
    };
    if (!c) return def();
    if (!c.stream) c.stream = def();
    return c.stream;
  }

  function closeChatStream() {
    var st = chatStream();
    if (st.es) { try { st.es.close(); } catch (e) { /* 忽略 */ } st.es = null; }
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.sid = '';
    st.state = 'off';
  }

  function stopChatStream() { closeChatStream(); }

  function startChatStream(sid) {
    if (!sid) return;
    var st = chatStream();
    if (st.sid === sid && (st.state === 'on' || st.state === 'connecting')) return;
    closeChatStream();
    st.sid = sid;
    st.tries = 0;
    S.chat.cursor = Math.max(Number(S.chat.cursor) || 0, Number(S.chat.lastSeq) || 0);
    connectChatStream(sid);
  }

  function connectChatStream(sid) {
    var st = chatStream();
    if (typeof EventSource !== 'function') { st.state = 'unsupported'; return; }
    var base = normalizeBaseUrl(S.config && S.config.serverUrl);
    if (!base || !(S.config && S.config.token)) { st.state = 'off'; return; }
    var url = base + '/m/stream/' + encodeURIComponent(sid) + '?t=' + encodeURIComponent(S.config.token);
    var es;
    try { es = new EventSource(url); } catch (e) { st.state = 'unsupported'; return; }
    st.es = es;
    st.state = 'connecting';
    es.addEventListener('open', function () {
      if (chatStream().sid !== sid) return;
      st.state = 'on';
      st.tries = 0;
    });
    var onTick = function (ev) {
      if (chatStream().sid !== sid) return;
      if (S.route !== 'chat' || S.chat.sessionId !== sid) return;
      st.state = 'on';
      st.tries = 0;
      var d = parseJson(ev && ev.data) || {};
      if (d && d.running !== undefined && S.chat.session) S.chat.session.running = !!d.running;
      var lastSeq = Number(d && d.lastSeq) || Number(d && d.cursor) || 0;
      if (lastSeq > (Number(S.chat.cursor) || 0)) pullSince(sid, S.chat.cursor);
    };
    es.addEventListener('tick', onTick);
    es.addEventListener('message', onTick);
    es.addEventListener('error', function () {
      if (chatStream().sid !== sid) return;
      closeChatStream();
      st.sid = sid;
      st.tries++;
      if (st.tries > 3) { st.state = 'fallback'; return; }  /* 退回轮询 */
      st.state = 'off';
      st.timer = setTimeout(function () {
        st.timer = null;
        if (S.route === 'chat' && S.chat.sessionId === sid) connectChatStream(sid);
      }, 2500 * st.tries);
    });
  }

  function maxSeqOf(list) {
    var n = 0;
    for (var i = 0; i < (list || []).length; i++) {
      var q = Number(list[i] && list[i].seq) || 0;
      if (q > n) n = q;
    }
    return n;
  }

  /* /since 返回的新消息按 id 去重追加 */
  function mergeSinceMsgs(msgs, cursor) {
    var i;
    if (!Array.isArray(msgs) || !msgs.length) {
      if (cursor) S.chat.cursor = Math.max(Number(cursor) || 0, Number(S.chat.cursor) || 0);
      return 0;
    }
    var seen = Object.create(null);
    for (i = 0; i < S.chat.messages.length; i++) {
      var old = S.chat.messages[i];
      if (old && old.id) seen[String(old.id)] = true;
    }
    var added = 0;
    var maxSeq = Number(S.chat.lastSeq) || 0;
    for (i = 0; i < msgs.length; i++) {
      var n = msgs[i];
      if (!n) continue;
      if (n.id && seen[String(n.id)]) continue;
      S.chat.messages.push(n);
      added++;
      if (n.id) seen[String(n.id)] = true;
      var sq = Number(n.seq) || 0;
      if (sq > maxSeq) maxSeq = sq;
    }
    S.chat.messages.sort(function (a, b) {
      var sa = Number(a && a.seq) || 0;
      var sb = Number(b && b.seq) || 0;
      if (sa && sb && sa !== sb) return sa - sb;
      return (Number(a && a.time) || 0) - (Number(b && b.time) || 0);
    });
    if (added) S.chat.messages = S.chat.messages.slice(-Math.max(120, S.chat.limit * 6));
    S.chat.lastSeq = Math.max(maxSeq, Number(S.chat.lastSeq) || 0);
    S.chat.cursor = Math.max(Number(cursor) || 0, S.chat.lastSeq);
    return added;
  }

  function pullSince(sid, afterSeq) {
    var st = chatStream();
    if (st.pulling) return;
    st.pulling = true;
    api('/m/session/' + encodeURIComponent(sid) + '/since?afterSeq=' + encodeURIComponent(Number(afterSeq) || 0),
      { timeout: 9000, retries: 1 }).then(function (d) {
      st.pulling = false;
      if (S.chat.sessionId !== sid) return;
      var msgs = d && Array.isArray(d.messages) ? d.messages : [];
      var added = mergeSinceMsgs(msgs, d && d.cursor);
      if (d && d.running !== undefined && S.chat.session) S.chat.session.running = !!d.running;
      prunePending();
      if (S.route === 'chat') markRead(sid);
      var sig = chatSig();
      if (S.route === 'chat' && (added || sig !== S.chat.lastSig)) {
        S.chat.lastSig = sig;
        render();
      } else {
        S.chat.lastSig = sig;
      }
    }).catch(function (err) {
      st.pulling = false;
      var code = isApiError(err) ? err.status : 0;
      if (code === 404 || code === 501) {   /* 老 bridge 没有 /since：彻底退回轮询 */
        stopChatStream();
        chatStream().state = 'fallback';
      }
    });
  }

  function chatStreamText() {
    var st = chatStream();
    if (st.state === 'on') return 'SSE 准实时';
    if (st.state === 'connecting') return 'SSE 连接中…';
    if (st.state === 'unsupported') return '轮询（无 EventSource）';
    if (st.state === 'fallback') return '轮询（SSE 不可用）';
    return '轮询';
  }

  var lastListPoll = 0;
  var lastChatPoll = 0;
  var lastClockRender = 0;

  /* 思考中计时只改 DOM 文本，不做整页渲染 */
  function patchRunClock() {
    var clocks = document.querySelectorAll('.run-clock');
    if (!clocks || !clocks.length) return;
    var txt = fmtDuration(runElapsed());
    for (var i = 0; i < clocks.length; i++) clocks[i].textContent = txt;
  }

  function tick() {
    if (typeof document !== 'undefined' && document.hidden) return;
    var now = Date.now();
    var pollMs = Math.max(2, Number(S.config && S.config.pollSeconds) || 3) * 1000;
    if (S.route === 'list') {
      if (S.sseState !== 'on' && now - lastListPoll >= pollMs) {
        lastListPoll = now;
        refreshState({ silent: true });
      } else if (S.sseState === 'on' && now - lastListPoll >= 30000) {
        lastListPoll = now;
        refreshState({ silent: true });
      }
      /* v3：运行中卡片计时每秒 tick（只改文本） */
      patchCardClocks();
      if (now - lastClockRender >= 30000 && !isInputFocused()) {
        lastClockRender = now;
        render();
      }
    } else if (S.route === 'chat' && S.chat.sessionId) {
      var running = !!(S.chat.session && S.chat.session.running);
      /* v3：SSE 通道通着就放宽轮询（安全兜底），否则完全保持旧的轮询节奏 */
      var st = chatStream();
      var streamOn = st.state === 'on' || st.state === 'connecting';
      var due = streamOn ? 20000 : (running ? 2200 : Math.max(6000, pollMs * 2));
      if (now - lastChatPoll >= due) {
        lastChatPoll = now;
        loadChat(S.chat.sessionId, { silent: true });
      }
      if (running) patchRunClock();
    }
  }

  function isInputFocused() {
    var ae = document.activeElement;
    if (!ae) return false;
    var tag = String(ae.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }

  /* ================================================================== *
   * 20. 启动
   * ================================================================== */

  function syncConnectForm() {
    var u = document.getElementById('f-url');
    var t = document.getElementById('f-token');
    if (u) S.config.serverUrl = u.value.trim();
    if (t) S.config.token = t.value.trim();
  }

  function boot() {
    S.config = loadConfig();
    S.reads = loadReads();
    S.appInfo = getAppInfo();
    /* v1.7：首屏 render 之前先定主题模式（<html data-theme> + meta theme-color）再应用主题色，
       两者都写在 <html> 上，所以不会先闪一下默认深色 / 默认蓝。 */
    initTheme();
    bindGlobalEvents();
    setInterval(tick, 1000);
    renderBanner();
    var deep = deepLinkSessionId();
    if (!S.config.serverUrl || !S.config.token) {
      S.route = 'connect';
      try { history.replaceState({ route: 'connect', params: {} }, '', '#/connect'); } catch (e) { /* 忽略 */ }
      render();
      return;
    }
    S.route = 'list';
    try { history.replaceState({ route: 'list', params: {} }, '', '#/list'); } catch (e) { /* 忽略 */ }
    render();
    refreshState({ silent: true });
    startSse();
    loadCaps();
    /* v1.5：首次 render 后异步检查更新（6 小时内检查过就跳过），失败静默 */
    startupUpdateCheck();
    startUpdateTicker();
    if (deep) {
      setTimeout(function () { openSession(deep); }, 80);
    }
  }

  /* Java 原生安装回调（DshHost.installApk 完成后调用） */
  /* Java 原生安装进度回调：约 4 次/秒；total < 0 表示总大小未知 */
  W.onHostInstallProgress = function (requestId, received, total) {
    var u = updState();
    if (String(requestId || '') !== String(u.requestId || '')) return;
    var got = Number(received) || 0;
    var tot = Number(total);
    u.progress = { received: got, total: tot >= 0 ? tot : -1 };
    patchInstallProgress();
    patchUpdBannerProgress();
  };

  W.onHostInstall = function (requestId, ok, text) {
    var u = updState();
    if (String(requestId || '') !== String(u.requestId || '')) return;
    u.installing = false;
    if (ok) {
      u.err = '';
      u.done = true;
      toast('已调起安装器');
    } else {
      /* 原生侧文案已是可直接展示的中文（例如「未授权安装未知应用」） */
      u.err = String(text || '安装未完成');
      setBanner('error', u.err, { retry: false });
      toast(u.err);
    }
    renderUpdBanner();
    if (S.route === 'settings') render();
  };

  /* 供 Java / 通知点击 / 调试调用 */
  W.dshOpenSession = function (id) {
    if (id) openSession(String(id));
  };
  W.DshHostOpenSession = W.dshOpenSession;
  W.openSession = W.dshOpenSession;
  W.dshGoBack = goBack;
  W.dshHandleIntent = function (json) {
    var data = parseJson(json) || {};
    if (data.sessionId) openSession(String(data.sessionId));
    else if (data.action === 'new') nav('new', null);
    else if (data.action === 'list') nav('list', null);
  };
  W.dshNotify = function (kind, text) {
    if (kind === 'error') setBanner('error', String(text || '出错了'), { retry: false });
    else toast(String(text || ''));
  };
  W.dshIsReady = function () { return true; };
  W.dshPlainText = function (text, maxLen) { return plainPreview(text, maxLen || 120); };

  /* v1.7：Java 在系统深浅色切换时回调（MainActivity.onConfigurationChanged）。
     主线程 WebView 里调用 → 更新 signal → 跟随系统模式下立刻换主题。 */
  W.onHostUiMode = function (isDark) {
    var ui = themeState();
    ui.hostDark = !!isDark;
    return onSystemThemeChange('host');
  };

  /* Java 原生选择器回调（可选）：[{name,mime,base64}] */
  W.onHostFilePick = function (requestId, payload) {
    var arr = typeof payload === 'string' ? parseJson(payload) : payload;
    if (!arr || !arr.length) return;
    if (!S.chat.sessionId) { toast('先打开一个会话'); return; }
    for (var i = 0; i < arr.length; i++) {
      var f = arr[i] || {};
      var mt = String(f.mime || '');
      var item = {
        key: attachKey(),
        kind: mt.indexOf('image/') === 0 ? 'image' : 'file',
        name: String(f.name || ('附件' + (i + 1))),
        mediaType: mt,
        bytes: Number(f.bytes) || 0,
        status: 'reading',
        receiptId: '',
        err: '',
        thumb: String(f.thumb || ''),
        dataBase64: String(f.base64 || f.dataBase64 || '')
      };
      if (item.bytes > MAX_FILE_BYTES) {
        item.status = 'error';
        item.err = '超过 12MB';
        toast('「' + truncate(item.name, 16) + '」超过 12MB，已跳过');
      } else if (!item.dataBase64) {
        item.status = 'error';
        item.err = '没有收到文件内容';
      }
      S.chat.files.push(item);
      if (item.status !== 'error') uploadAttachment(item);
    }
    render();
  };

  /* 纯函数 / 调试导出，供 tests/ 在 node 里直接验证 */
  W.__dshDiag = {
    version: APP_VERSION,
    esc: esc,
    mdToHtml: mdToHtml,
    fmtRelative: fmtRelative,
    fmtClock: fmtClock,
    dayLabel: dayLabel,
    timeSep: timeSep,
    parsePair: parsePair,
    normalizeBaseUrl: normalizeBaseUrl,
    truncate: truncate,
    parseJson: parseJson,
    shortCwd: shortCwd,
    isSystemReminder: isSystemReminder,
    visibleMessages: visibleMessages,
    fmtBytes: fmtBytes,
    fmtTokens: fmtTokens,
    fmtDuration: fmtDuration,
    sliceByBytes: sliceByBytes,
    utf8Bytes: utf8Bytes,
    renderRoute: function (route, params) {
      S.route = route;
      S.params = params || {};
      return viewHtml();
    },
    renderNow: function () { render(); },
    plainPreview: plainPreview,
    filteredSessions: filteredSessions,
    isSubagent: isSubagent,
    isUnread: isUnread,
    visibleSessions: visibleSessions,
    getState: function () { return S; },
    sessionTree: sessionTree,
    sessionParentId: sessionParentId,
    childCountOf: childCountOf,
    subOpen: subOpen,
    toggleSubOpen: toggleSubOpen,
    listCardsHtml: listCardsHtml,
    /* v3 */
    listBodyHtml: listBodyHtml,
    sectionsHtml: sectionsHtml,
    groupSections: groupSections,
    sectionKeyOf: sectionKeyOf,
    sectionDefs: SECTION_DEFS,
    sectionsOf: function () {
      return groupSections(filteredSessions()).map(function (g) {
        return {
          key: g.def.key, title: g.def.title, tone: g.def.tone, dim: g.def.dim, total: g.total,
          ids: g.items.map(function (x) { return x.id; })
        };
      });
    },
    needsKinds: needsKinds,
    needsAny: needsAny,
    needsChipText: needsChipText,
    highlightHtml: highlightHtml,
    runStartFor: runStartFor,
    srchState: srchState,
    updState: updState,
    /* v1.5 主题色 */
    normHex: normHex,
    hexToRgb: hexToRgb,
    accentVars: accentVars,
    accentCssVars: accentCssVars,
    loadConfig: loadConfig,
    applyThemeColor: applyThemeColor,
    setThemeColor: setThemeColor,
    resetThemeColor: resetThemeColor,
    themeColorNow: themeColorNow,
    themeState: function () { return S.theme; },
    appearanceGroupHtml: appearanceGroupHtml,
    /* v1.7 主题模式 */
    themeModes: THEME_MODES,
    uiState: themeState,
    normThemeMode: normThemeMode,
    themeModeName: themeModeName,
    applyThemeMode: applyThemeMode,
    setThemeMode: setThemeMode,
    initTheme: initTheme,
    watchSystemTheme: watchSystemTheme,
    onSystemThemeChange: onSystemThemeChange,
    systemDarkNow: systemDarkNow,
    systemMQ: systemMQ,
    applyRootTheme: applyRootTheme,
    themeColorMeta: themeColorMeta,
    themeModeNote: themeModeNote,
    themeModeSegHtml: themeModeSegHtml,
    syncNativeBars: syncNativeBars,
    ensureContrast: ensureContrast,
    pickAccentInk: pickAccentInk,
    THEME_BG: THEME_BG,
    /* v1.5 在线更新 */
    cmpVersionName: cmpVersionName,
    curVersionLabel: curVersionLabel,
    updBannerVisible: updBannerVisible,
    updBannerDismissed: updBannerDismissed,
    updBannerHtml: function () { return updBannerHtml(updState()); },
    renderUpdBanner: renderUpdBanner,
    dismissUpdateBanner: dismissUpdateBanner,
    updCheckDue: updCheckDue,
    updMarkCheck: updMarkCheck,
    startupUpdateCheck: startupUpdateCheck,
    updProgressPercent: function () { return updProgressPercent(updState()); },
    syncStatusBar: syncStatusBar,
    hiddenState: hiddenState,
    runSearch: runSearch,
    clearSearch: clearSearch,
    searchResultsHtml: searchResultsHtml,
    togglePin: togglePin,
    setHidden: setHidden,
    loadHidden: loadHidden,
    checkUpdate: checkUpdate,
    installUpdate: installUpdate,
    isNewerAvailable: isNewerAvailable,
    cardActionsSheetHtml: cardActionsSheetHtml,
    openCardActions: openCardActions,
    chatStream: chatStream,
    chatStreamText: chatStreamText,
    startChatStream: startChatStream,
    stopChatStream: stopChatStream,
    pullSince: pullSince,
    mergeSinceMsgs: mergeSinceMsgs,
    pinSupported: pinSupported,
    hideSupported: hideSupported,
    applyDelta: applyDelta,
    loadCaps: loadCaps,
    patchCardClocks: patchCardClocks,
    cardHtml: cardHtml,
    subBadgeHtml: subBadgeHtml,
    msgsHtml: msgsHtml,
    msgHtml: msgHtml,
    msgKey: msgKey,
    msgCopyText: msgCopyText,
    partsOf: partsOf,
    blocksOf: blocksOf,
    toggleFold: toggleFold,
    foldOpen: foldOpen,
    composerFilesHtml: composerFilesHtml,
    /* v1.6 访问权限 / 用量 / 缓存 */
    permState: permState,
    usageState: usageState,
    permOptions: permOptions,
    permLabelOf: permLabelOf,
    permissionsSupported: permissionsSupported,
    loadPermissions: loadPermissions,
    sessionPermissionOf: sessionPermissionOf,
    permissionPillHtml: permissionPillHtml,
    permissionSheetHtml: permissionSheetHtml,
    openPermissionSheet: openPermissionSheet,
    pickPermission: pickPermission,
    doSetPermission: doSetPermission,
    cacheRateOf: cacheRateOf,
    cacheBadgeHtml: cacheBadgeHtml,
    openUsageDrawer: openUsageDrawer,
    loadUsage: loadUsage,
    usageSheetHtml: usageSheetHtml,
    usageBodyHtml: usageBodyHtml,
    chatTopInner: chatTopInner,
    modalHtml: modalHtml,
    modelSheetHtml: modelSheetHtml,
    deliverableSheetHtml: deliverableSheetHtml,
    viewerSheetHtml: viewerSheetHtml,
    deliverableKind: deliverableKind,
    deliverables: deliverables,
    deliverableCount: deliverableCount,
    modelLabelOf: modelLabelOf,
    modelDisplayName: modelDisplayName,
    fileUrlOf: fileUrlOf,
    blobUrlOf: blobUrlOf,
    loadModels: loadModels,
    openModelPicker: openModelPicker,
    pickProvider: pickProvider,
    pickModelOption: pickModelOption,
    pickEffort: pickEffort,
    confirmModel: confirmModel,
    openDeliverables: openDeliverables,
    openDeliverableByIdx: openDeliverableByIdx,
    openSession: openSession,
    loadChat: loadChat,
    sendPrompt: sendPrompt,
    handlePickedFiles: handlePickedFiles,
    removeAttachment: removeAttachment,
    copyMessage: copyMessage,
    selectModel: function (provider, model, effort) {
      pickProvider(provider);
      pickModelOption(model);
      pickEffort(effort);
      return S.pick;
    }
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', boot, false);
    } else {
      boot();
    }
  }
})();
