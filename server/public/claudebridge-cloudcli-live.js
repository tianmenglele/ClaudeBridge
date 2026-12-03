/* ClaudeBridge · CloudCLI 运行期实时显示守护（由 quota proxy 注入；不改 CloudCLI 安装文件）
 * 1) 主 bundle 由代理打补丁（window.__TAKT_LIVE_PATCH__）。浏览器/Service Worker 若仍握着旧的
 *    immutable 未补丁副本，则每个版本每个标签页只清一次缓存并重载。
 * 2) 「正在加载会话消息…」转圈超过阈值：立即在原位显示已等待时长、首屏请求进度（来自补丁 P5 的
 *    window.__taktLiveNet.log）和「重试加载」按钮；再在后台直连探测消息接口，结果回来后补充原因。
 *    面板绝不等探测返回才出现（live-1 的缺陷：探测与页面首拉卡在同一处时，面板永远出不来）。
 */
(function () {
  if (window.__taktLiveInit) return;
  window.__taktLiveInit = true;

  var EXPECT = window.__TAKT_LIVE_EXPECT__ || '';
  var SPIN_THRESHOLD_MS = 8000;
  var PROBE_INTERVAL_MS = 10000;
  var PROBE_TIMEOUT_MS = 8000;
  var RUNNING_TIMEOUT_MS = 6000;
  var AUTO_RELOAD_AFTER_MS = 30000;
  var state = { patch: window.__TAKT_LIVE_PATCH__, purge: 'none', spinSince: 0, probes: 0, probe: null, probing: false, last: null, autoReload: '' };
  window.__taktLive = state;

  function findBundleSrc() {
    var nodes = document.querySelectorAll('script[type="module"][src]');
    for (var i = 0; i < nodes.length; i += 1) {
      var src = nodes[i].getAttribute('src') || '';
      if (/\/assets\/index-[A-Za-z0-9_-]+\.js$/.test(src.split('?')[0])) return src;
    }
    return '';
  }

  function purgeStaleBundleOnce() {
    var mark = window.__TAKT_LIVE_PATCH__;
    if (!EXPECT || mark === EXPECT || mark === 'skip') { state.purge = 'not-needed'; return; }
    var key = 'takt-live-purge-' + EXPECT;
    try {
      if (sessionStorage.getItem(key)) { state.purge = 'already-tried'; return; }
      sessionStorage.setItem(key, String(Date.now()));
    } catch (e) { state.purge = 'no-session-storage'; return; }
    state.purge = 'running';
    var src = findBundleSrc();
    var jobs = [];
    try {
      if (window.caches && caches.keys) {
        jobs.push(caches.keys().then(function (names) {
          return Promise.all(names.map(function (n) { return caches.delete(n); }));
        }));
      }
    } catch (e) { /* ignore */ }
    Promise.all(jobs).catch(function () {}).then(function () {
      if (!src) return null;
      return fetch(src, { cache: 'reload', credentials: 'same-origin' }).catch(function () {});
    }).then(function () {
      state.purge = 'reloading';
      location.reload();
    });
  }

  function currentSessionId() {
    var m = /\/session\/([^/?#]+)/.exec(location.pathname || '');
    return m ? decodeURIComponent(m[1]) : '';
  }

  // 与 CloudCLI 1.37.x 转圈结构一致：.chat-messages-pane > … > div.mt-8.text-center > … > .animate-spin
  function findSpinner() {
    var pane = document.querySelector('.chat-messages-pane');
    if (!pane) return null;
    var spin = pane.querySelector('div.mt-8.text-center .animate-spin');
    if (!spin) return null;
    var box = spin.closest('div.mt-8.text-center');
    return box && box.offsetParent !== null ? box : null;
  }

  function authHeaders() {
    var h = {};
    try {
      var tok = localStorage.getItem('auth-token');
      if (tok) h.Authorization = 'Bearer ' + tok;
    } catch (e) { /* ignore */ }
    return h;
  }

  function fetchWithTimeout(url, ms) {
    var ctl = typeof AbortController === 'function' ? new AbortController() : null;
    var t0 = Date.now();
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms);
    return fetch(url, { headers: authHeaders(), credentials: 'same-origin', cache: 'no-store', signal: ctl ? ctl.signal : undefined })
      .then(function (res) {
        return res.text().then(function (txt) {
          clearTimeout(timer);
          var json = null;
          try { json = JSON.parse(txt); } catch (e) { /* ignore */ }
          return { ok: res.ok, status: res.status, json: json, text: txt, ms: Date.now() - t0 };
        });
      }).then(null, function (err) {
        clearTimeout(timer);
        return { ok: false, status: 0, ms: Date.now() - t0, error: err && err.name === 'AbortError' ? 'timeout' : String(err && err.message || err) };
      });
  }

  function fmtDur(ms) {
    var sec = Math.max(0, Math.round(ms / 1000));
    return sec < 60 ? sec + ' 秒' : Math.floor(sec / 60) + ' 分 ' + (sec % 60) + ' 秒';
  }

  function probe(sessionId) {
    state.probes += 1;
    var base = '/api/providers/sessions/' + encodeURIComponent(sessionId);
    return Promise.all([
      fetchWithTimeout(base + '/messages?limit=1&offset=0', PROBE_TIMEOUT_MS),
      fetchWithTimeout('/api/providers/sessions/running', RUNNING_TIMEOUT_MS),
    ]).then(function (r) {
      var msg = r[0];
      var run = r[1];
      var running = null;
      if (run.ok && run.text) running = run.text.indexOf(sessionId) >= 0;
      var startedAt = 0;
      try {
        var list = run.json && (run.json.data || run.json.sessions || run.json);
        if (list && !Array.isArray(list) && Array.isArray(list.sessions)) list = list.sessions;
        if (Array.isArray(list)) {
          for (var i = 0; i < list.length; i += 1) {
            if (list[i] && list[i].sessionId === sessionId) { startedAt = Number(list[i].startedAt) || 0; break; }
          }
        }
      } catch (e) { /* ignore */ }
      var data = msg.json && (msg.json.data || msg.json);
      var total = data && typeof data.total === 'number' ? data.total : null;
      return { sid: sessionId, at: Date.now(), msg: msg, running: running, startedAt: startedAt, total: total };
    });
  }

  /** 补丁 P5 记录的本会话分页请求 → 一行进度说明（无补丁/无记录时返回 null）。 */
  function netLine(sid, now) {
    var net = window.__taktLiveNet;
    if (!net || !net.log) return null;
    var recs = [];
    for (var i = 0; i < net.log.length; i += 1) {
      var r = net.log[i];
      if (r && r.page && r.sid === sid) recs.push(r);
    }
    if (!recs.length) {
      return { cls: 'warn', text: '页面还没发出会话消息请求（会话/项目信息仍在解析）。' };
    }
    var timeouts = 0;
    var errors = [];
    var pending = null;
    for (var j = 0; j < recs.length; j += 1) {
      if (!recs[j].end) pending = recs[j];
      else if (recs[j].error === 'timeout') timeouts += 1;
      else if (recs[j].error) errors.push(recs[j].error);
      else if (recs[j].status && recs[j].status >= 400) errors.push('HTTP ' + recs[j].status);
    }
    var parts = ['首屏请求第 ' + recs.length + ' 次'];
    if (timeouts) parts.push('此前 ' + timeouts + ' 次超时');
    if (errors.length) parts.push('失败：' + errors[errors.length - 1]);
    if (pending) parts.push('本次已等 ' + fmtDur(now - pending.start) + '（' + Math.round(pending.timeoutMs / 1000) + ' 秒超时后自动重试）');
    else parts.push('等待自动重试');
    return { cls: timeouts || errors.length ? 'err' : 'info', text: parts.join('，') + '。' };
  }

  function probeLines(p) {
    var lines = [];
    if (!p) return [{ cls: 'info', text: '正在直连探测消息接口…' }];
    var m = p.msg;
    if (!m.ok) {
      var why = m.status === 0
        ? (m.error === 'timeout' ? '请求超时（' + Math.round(PROBE_TIMEOUT_MS / 1000) + ' 秒无响应，CloudCLI 或隧道暂时无响应）' : '网络错误：' + (m.error || '未知'))
        : 'HTTP ' + m.status + ((m.json && (m.json.error || m.json.message)) ? '：' + String(m.json.error || m.json.message).slice(0, 120) : '');
      lines.push({ cls: 'err', text: '会话消息加载失败 —— ' + why });
    } else if (p.total === 0) {
      lines.push({ cls: 'warn', text: '会话已登记，但 Claude CLI 还没写入可显示的消息。' });
    } else {
      lines.push({ cls: 'warn', text: '直连探测正常（共 ' + (p.total == null ? '?' : p.total) + ' 条，用时 ' + (m.ms / 1000).toFixed(1) + ' 秒），页面会自动重试载入。' });
    }
    if (p.running === true) {
      var patched = window.__TAKT_LIVE_PATCH__ === EXPECT;
      lines.push({
        cls: 'info',
        text: '主脑正在 Claude CLI 中运行' + (p.startedAt ? '（已运行 ' + fmtDur(Date.now() - p.startedAt) + '）' : '')
          + (patched ? '，载入后每 3 秒自动重拉。' : '。'),
      });
    } else if (p.running === false) {
      lines.push({ cls: 'info', text: '会话当前未在运行。' });
    }
    return lines;
  }

  function buildLines(sid, waitedMs, now) {
    var lines = [{ cls: 'warn', text: '已等待 ' + fmtDur(waitedMs) + '，仍在加载会话消息。' }];
    if (!sid) {
      lines.push({ cls: 'err', text: '地址栏里没有会话 ID，无法探测。' });
      return lines;
    }
    var nl = netLine(sid, now);
    if (nl) lines.push(nl);
    var p = state.probe && state.probe.sid === sid ? state.probe : null;
    return lines.concat(probeLines(p));
  }

  function ensureBanner(box) {
    var b = document.getElementById('takt-live-banner');
    if (b && b.parentNode !== box) { b.parentNode.removeChild(b); b = null; }
    if (b) return b;
    b = document.createElement('div');
    b.id = 'takt-live-banner';
    b.setAttribute('role', 'alert');
    b.style.cssText = 'margin:12px auto 0;max-width:36rem;text-align:left;font-size:13px;line-height:1.5;'
      + 'border:1px solid rgba(239,68,68,.45);background:rgba(239,68,68,.08);border-radius:8px;padding:8px 12px;color:inherit;';
    var body = document.createElement('div');
    body.className = 'takt-live-lines';
    b.appendChild(body);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'takt-live-retry';
    btn.textContent = '重试加载';
    btn.style.cssText = 'margin-top:6px;padding:2px 10px;border-radius:6px;border:1px solid currentColor;background:transparent;cursor:pointer;font-size:12px;';
    btn.addEventListener('click', function () { location.reload(); });
    b.appendChild(btn);
    box.appendChild(b);
    return b;
  }

  function renderBanner(box, lines) {
    var b = ensureBanner(box);
    var body = b.firstChild;
    var sig = JSON.stringify(lines);
    if (b.getAttribute('data-sig') === sig) return b;
    b.setAttribute('data-sig', sig);
    while (body.firstChild) body.removeChild(body.firstChild);
    for (var i = 0; i < lines.length; i += 1) {
      var p = document.createElement('div');
      p.textContent = (lines[i].cls === 'err' ? '⚠️ ' : lines[i].cls === 'warn' ? '⏳ ' : 'ℹ️ ') + lines[i].text;
      if (lines[i].cls === 'err') p.style.color = '#ef4444';
      body.appendChild(p);
    }
    return b;
  }

  var lastProbeAt = 0;

  /** 无 P6 自动重试（补丁未生效）时的兜底：探测正常但页面仍转圈 ≥30s → 每标签页每会话自动刷新一次。 */
  function maybeAutoReload(sid, waitedMs) {
    var fl = window.__TAKT_LIVE_FIRSTLOAD__;
    if (fl && fl.p6) return;
    var p = state.probe;
    if (!sid || !p || p.sid !== sid || !p.msg.ok || !(p.total > 0) || waitedMs < AUTO_RELOAD_AFTER_MS) return;
    var key = 'takt-live-autoreload-' + sid;
    try {
      if (sessionStorage.getItem(key)) { state.autoReload = 'already'; return; }
      sessionStorage.setItem(key, String(Date.now()));
    } catch (e) { return; }
    state.autoReload = 'reloading';
    location.reload();
  }

  function tick() {
    var box = findSpinner();
    if (!box) {
      state.spinSince = 0;
      var old = document.getElementById('takt-live-banner');
      if (old && old.parentNode) old.parentNode.removeChild(old);
      return;
    }
    var now = Date.now();
    if (!state.spinSince) state.spinSince = now;
    var waited = now - state.spinSince;
    if (waited < SPIN_THRESHOLD_MS) return;
    var sid = currentSessionId();
    renderBanner(box, buildLines(sid, waited, now));
    if (sid && !state.probing && now - lastProbeAt >= PROBE_INTERVAL_MS) {
      state.probing = true;
      lastProbeAt = now;
      probe(sid).then(function (p) {
        state.probe = p;
        state.last = { status: p.msg.status, error: p.msg.error || '', ms: p.msg.ms, total: p.total, running: p.running };
        var live = findSpinner();
        if (live && state.spinSince) {
          var t = Date.now();
          renderBanner(live, buildLines(currentSessionId(), t - state.spinSince, t));
        }
      }).then(null, function () { /* ignore */ }).then(function () { state.probing = false; });
    }
    maybeAutoReload(sid, waited);
  }

  state.tick = tick;
  state.buildLines = buildLines;

  /* ---------- 聊天输入框上方常驻状态条（Shadow DOM 挂在 documentElement，不碰 React 子树） ---------- */
  var BAR_HEALTH_MS = 4000;
  var BAR_COLLAB_MS = 4000;
  var BAR_RUNNING_MS = 5000;
  var BAR_PROBE_MS = 3000;
  var BAR_CLOSED_MS = 5000;
  var BAR_QUIET_MS = 10000;
  var BAR_TOOL_SLOW_S = 45;
  var BAR_HINT_TTL_MS = 90000;
  var STALE_TITLE = '状态已失步，可点「同步」对齐最新进度';
  var COLLAPSE_KEY = 'takt.live.bar.collapsed';

  var barHost = null;
  var barRoot = null;
  var elBar = null;
  var elMain = null;
  var elHint = null;
  var elCap = null;
  var elTunnel = null;
  var elStream = null;
  var elMcp = null;
  var elSync = null;
  var elFold = null;
  var barCollapsed = false;
  var barVisible = false;
  var lastAnchor = null;
  var lastView = null;
  var lastDots = { tunnel: null, stream: null, mcp: null };
  var staleCount = 0;
  var nextHealthAt = 0;
  var nextCollabAt = 0;
  var nextRunAt = 0;
  var healthBusy = false;
  var collabBusy = false;
  var runBusy = false;
  var healthCache = { down: false, unavailable: false, tunnel: null, mcp: null };
  var collabCache = { sessions: null };
  var runCache = { known: false, running: null, startedAt: 0 };
  var closedSince = 0;
  var closedSid = '';
  var reconnectTrack = { sid: '', open: null, close: null, hint: '', at: 0 };
  var wsQuietAnchor = 0;
  var wsWatchSince = 0;
  var stampKey = '';
  var stampAt = 0;
  var domToolKey = '';
  var domToolAt = 0;
  var placeQueued = false;

  state.bar = { mounted: false, text: '', tick: function () {} };

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function parseTime(v) {
    if (isNum(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
    if (typeof v === 'string' && typeof Date.parse === 'function') {
      var t = Date.parse(v);
      if (typeof t === 'number' && isFinite(t)) return t;
    }
    return 0;
  }

  function fmtMinSec(ms) {
    var sec = Math.max(0, Math.round(ms / 1000));
    return Math.floor(sec / 60) + '分' + (sec % 60) + '秒';
  }

  function phaseStamp(key, now) {
    if (stampKey !== key) { stampKey = key; stampAt = now; }
    return stampAt;
  }

  function pageHidden() {
    if (document.hidden) return true;
    if (document.visibilityState === 'hidden') return true;
    return false;
  }

  function hasAuth() {
    try { return !!localStorage.getItem('auth-token'); } catch (e) { return false; }
  }

  function readCollapsed() {
    try { return localStorage.getItem(COLLAPSE_KEY) === '1'; } catch (e) { return false; }
  }

  function writeCollapsed(v) {
    try { localStorage.setItem(COLLAPSE_KEY, v ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  function elKids(el) {
    var out = [];
    if (!el || !el.children || !el.children.length) return out;
    for (var i = 0; i < el.children.length; i += 1) {
      var c = el.children[i];
      if (c && c.tagName) out.push(c);
    }
    return out;
  }

  function walkEls(root, fn) {
    var kids = elKids(root);
    for (var i = 0; i < kids.length; i += 1) {
      fn(kids[i]);
      walkEls(kids[i], fn);
    }
  }

  function exactText(el) {
    return String((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  function readWs() {
    var w = window.__taktWsState;
    if (!w || typeof w !== 'object') return null;
    return w;
  }

  function wsConnState(ws) {
    if (!ws) return '';
    if (ws.ws && typeof ws.ws.state === 'string') return ws.ws.state;
    if (typeof ws.wsState === 'string') return ws.wsState;
    return typeof ws.state === 'string' ? ws.state : '';
  }

  function countOf(ws, key) {
    if (!ws) return null;
    if (isNum(ws[key])) return ws[key];
    if (ws.ws && isNum(ws.ws[key])) return ws.ws[key];
    return null;
  }

  function noteReconnect(ws, sid, now) {
    if (reconnectTrack.sid !== sid) {
      reconnectTrack.sid = sid;
      reconnectTrack.open = ws ? countOf(ws, 'openCount') : null;
      reconnectTrack.close = ws ? countOf(ws, 'closeCount') : null;
      reconnectTrack.hint = '';
      reconnectTrack.at = 0;
      return;
    }
    if (!ws) return;
    var oc = countOf(ws, 'openCount');
    var cc = countOf(ws, 'closeCount');
    if (oc != null && reconnectTrack.open != null && oc > reconnectTrack.open && cc != null && cc > 0) {
      reconnectTrack.hint = '刚恢复连接，可点「同步」对齐最新进度';
      reconnectTrack.at = now;
    }
    if (oc != null) reconnectTrack.open = oc;
    if (cc != null) reconnectTrack.close = cc;
  }

  /** 重连提示只是轻提示：换会话、点过「同步」或超过 TTL 后自动收起，不长期占着状态条。 */
  function hintFor(sid, now) {
    if (!sid || reconnectTrack.sid !== sid || !reconnectTrack.hint) return '';
    if (reconnectTrack.at && now - reconnectTrack.at >= BAR_HINT_TTL_MS) return '';
    return reconnectTrack.hint;
  }

  function trackClosed(st, sid, now) {
    if (closedSid !== sid) { closedSid = sid; closedSince = 0; }
    if (st === 'closed') { if (!closedSince) closedSince = now; }
    else closedSince = 0;
  }

  function closedLong(now) {
    return !!(closedSince && (now - closedSince >= BAR_CLOSED_MS));
  }

  function tunnelOf(ws) {
    var t = (ws && ws.tunnel && typeof ws.tunnel === 'object') ? ws.tunnel : {};
    var h = (healthCache.tunnel && typeof healthCache.tunnel === 'object') ? healthCache.tunnel : {};
    var alive = null;
    if (t.alive === false || h.alive === false) alive = false;
    else if (t.alive === true || h.alive === true) alive = true;
    var rtt = null;
    if (isNum(t.rttMs)) rtt = t.rttMs;
    else if (isNum(t.rtt)) rtt = t.rtt;
    else if (isNum(t.lastProbeMs)) rtt = t.lastProbeMs;
    else if (isNum(h.rttMs)) rtt = h.rttMs;
    else if (isNum(h.rtt)) rtt = h.rtt;
    else if (isNum(h.lastProbeMs)) rtt = h.lastProbeMs;
    return {
      alive: alive,
      reconnecting: t.reconnecting === true || h.reconnecting === true,
      rttMs: rtt,
    };
  }

  function mcpOf(ws) {
    var a = ws && ws.mcp;
    var b = healthCache.mcp;
    var src = (a && typeof a.tunnelAlive === 'boolean') ? a : ((b && typeof b.tunnelAlive === 'boolean') ? b : null);
    if (!src) return null;
    var out = { tunnelAlive: src.tunnelAlive };
    if (typeof src.localHealthy === 'boolean') out.localHealthy = src.localHealthy;
    else if (b && typeof b.localHealthy === 'boolean') out.localHealthy = b.localHealthy;
    if (typeof src.remoteHealthy === 'boolean') out.remoteHealthy = src.remoteHealthy;
    else if (b && typeof b.remoteHealthy === 'boolean') out.remoteHealthy = b.remoteHealthy;
    if (isNum(src.lastProbeMs)) out.lastProbeMs = src.lastProbeMs;
    else if (b && isNum(b.lastProbeMs)) out.lastProbeMs = b.lastProbeMs;
    if (src.error) out.error = String(src.error);
    else if (b && b.error) out.error = String(b.error);
    return out;
  }

  function pickActivity(ws, sid) {
    if (!ws) return null;
    var a = null;
    if (ws.sessionActivity && typeof ws.sessionActivity === 'object') {
      // WS 钩子写入的是「会话 ID → 活动」字典（无会话 ID 时落在 _active）；扁平活动对象也要继续兼容。
      var sa = ws.sessionActivity;
      var flat = typeof sa.kind === 'string' || typeof sa.phase === 'string' || typeof sa.status === 'string' || typeof sa.toolName === 'string';
      a = flat ? sa : ((sid && sa[sid]) || sa._active || null);
    }
    if (!a && ws.activity && typeof ws.activity === 'object') a = ws.activity;
    if (!a && ws.sessions && sid && ws.sessions[sid] && typeof ws.sessions[sid] === 'object') a = ws.sessions[sid];
    if (!a) {
      if (ws.toolName) a = { kind: 'tool', toolName: ws.toolName, since: ws.since || ws.at };
      else if (ws.working) a = { kind: 'working', since: ws.since || ws.at, cli: ws.cli === true };
      else return null;
    }
    if (a.sessionId && sid && String(a.sessionId) !== String(sid)) return null;
    var kind = a.kind || a.phase || a.status || '';
    var toolName = a.toolName || a.tool || a.name || '';
    if (!kind && toolName) kind = 'tool';
    if (!kind && (a.working || a.busy)) kind = 'working';
    return {
      kind: kind,
      toolName: toolName,
      since: parseTime(a.since || a.startedAt || a.at),
      updatedAt: parseTime(a.updatedAt || a.at || 0),
      cli: a.cli === true || a.source === 'cli',
    };
  }

  function noteWsQuiet(ws, act, now) {
    var active = act && (act.kind === 'tool' || act.kind === 'working');
    if (active) {
      var at = act.updatedAt || act.since || (ws && parseTime(ws.lastMessageAt || ws.at)) || now;
      if (at > wsQuietAnchor) wsQuietAnchor = at;
      return;
    }
    if (ws && ws.working === true) {
      var wAt = parseTime(ws.at) || now;
      if (wAt > wsQuietAnchor) wsQuietAnchor = wAt;
    }
  }

  function wsQuietFor(now) {
    var ws = readWs();
    if (!ws) return null;
    var act = pickActivity(ws, currentSessionId());
    noteWsQuiet(ws, act, now);
    var anchor = wsQuietAnchor;
    var at = parseTime(ws.lastMessageAt || ws.at || ws.updatedAt);
    if (at > anchor) anchor = at;
    if (act && act.updatedAt > anchor) anchor = act.updatedAt;
    if (anchor) return now - anchor;
    if (!wsWatchSince) wsWatchSince = now;
    return now - wsWatchSince;
  }

  function composerBox(node) {
    if (!node) return null;
    var form = node.closest ? node.closest('form') : null;
    return form || node.parentNode || node;
  }

  /** 页面可能有多个 textarea（侧栏搜索、设置项），取视口内最靠下、最宽的那个当聊天输入区。 */
  function findComposer() {
    if (!document.querySelectorAll) return null;
    var nodes = document.querySelectorAll('textarea');
    var best = null;
    var bestRect = null;
    for (var i = 0; i < nodes.length; i += 1) {
      var box = composerBox(nodes[i]);
      var r = box ? composerRect(box) : null;
      if (!r) continue;
      if (!bestRect || r.top > bestRect.top || (r.top === bestRect.top && r.width > bestRect.width)) {
        best = box;
        bestRect = r;
      }
    }
    return best;
  }

  function composerRect(box) {
    if (!box || typeof box.getBoundingClientRect !== 'function') return null;
    var r = null;
    try { r = box.getBoundingClientRect(); } catch (e) { return null; }
    if (!r || !(r.width >= 8) || !(r.height >= 4)) return null;
    var vh = window.innerHeight || 0;
    var vw = window.innerWidth || 0;
    if (vh && (r.bottom <= 0 || r.top >= vh)) return null;
    if (vw && (r.right <= 0 || r.left >= vw)) return null;
    return r;
  }

  /** 真实 bundle 会在消息列表外再套多层单子 div：逐层下钻到最深一层「有多个并列子块」的容器（最多 8 层防环）。
   *  整条链都是单子节点时退回单层解包，否则会一路钻进消息块自身，把兄弟消息判断弄丢。 */
  function listRoot(pane) {
    var cur = pane;
    var fallback = pane;
    for (var d = 0; d < 8; d += 1) {
      var k = elKids(cur);
      if (k.length >= 2) return cur;
      if (k.length !== 1 || elKids(k[0]).length < 1) break;
      if (d === 0) fallback = k[0];
      cur = k[0];
    }
    return fallback;
  }

  function blockOf(el, root) {
    var n = el;
    var guard = 0;
    while (n && n.parentNode && n.parentNode !== root && guard < 40) {
      n = n.parentNode;
      guard += 1;
    }
    if (n && n.parentNode === root) return n;
    return null;
  }

  function hasLaterBlock(block) {
    if (!block || !block.parentNode) return false;
    var kids = elKids(block.parentNode);
    var seen = false;
    for (var i = 0; i < kids.length; i += 1) {
      if (seen) return true;
      if (kids[i] === block) seen = true;
    }
    return false;
  }

  function hasRunningDescendant(el) {
    var kids = elKids(el);
    for (var i = 0; i < kids.length; i += 1) {
      if (exactText(kids[i]) === 'Running') return true;
      if (hasRunningDescendant(kids[i])) return true;
    }
    return false;
  }

  function collectRunning(root, out) {
    walkEls(root, function (el) {
      if (exactText(el) !== 'Running') return;
      if (hasRunningDescendant(el)) return;
      out.push(el);
    });
  }

  function attrTool(el) {
    if (!el || !el.getAttribute) return '';
    var direct = el.getAttribute('data-tool-name');
    if (direct) return String(direct);
    var found = '';
    walkEls(el, function (n) {
      if (found || !n.getAttribute) return;
      var v = n.getAttribute('data-tool-name');
      if (v) found = String(v);
    });
    return found;
  }

  function findDomTool() {
    var pane = document.querySelector ? document.querySelector('.chat-messages-pane') : null;
    if (!pane) return null;
    var root = listRoot(pane);
    var kids = elKids(root);
    if (!kids.length) return null;
    var last = kids[kids.length - 1];
    if (hasLaterBlock(last)) return null;
    var name = attrTool(last);
    if (!name) return null;
    var live = last.getAttribute && last.getAttribute('data-tool-live') === '1';
    if (!live) {
      var badges = [];
      collectRunning(last, badges);
      live = badges.length > 0;
    }
    if (!live) return null;
    return { toolName: name };
  }

  function domToolSince(name, now) {
    if (domToolKey !== name) { domToolKey = name; domToolAt = now; }
    return domToolAt;
  }

  function hasStopButton() {
    var box = findComposer();
    if (!box) return false;
    var found = false;
    walkEls(box, function (el) {
      if (found || !el.tagName || String(el.tagName).toUpperCase() !== 'BUTTON') return;
      var t = exactText(el).toLowerCase();
      if (t === 'cancel' || t === 'stop' || t === '停止' || t === '取消') found = true;
    });
    return found;
  }

  function draftText() {
    var box = findComposer();
    if (!box) return '';
    var chunks = [];
    walkEls(box, function (el) {
      var tag = el.tagName ? String(el.tagName).toUpperCase() : '';
      if (tag === 'TEXTAREA' || tag === 'INPUT') {
        if (String(el.value || '').trim()) chunks.push(String(el.value));
      } else if (el.getAttribute && el.getAttribute('contenteditable') === 'true' && exactText(el)) {
        chunks.push(exactText(el));
      }
    });
    return chunks.join('\n');
  }

  function collabForSid(sid) {
    if (!sid || !collabCache.sessions) return null;
    var s = collabCache.sessions[sid];
    if (!s || !s.phase || s.phase === 'woken') return null;
    return s;
  }

  function parseRunning(run, sid) {
    var hit = false;
    var startedAt = 0;
    try {
      var list = run.json && (run.json.data || run.json.sessions || run.json);
      if (list && !Array.isArray(list) && Array.isArray(list.sessions)) list = list.sessions;
      if (Array.isArray(list)) {
        for (var i = 0; i < list.length; i += 1) {
          var row = list[i];
          if (!row) continue;
          if (row.sessionId === sid || row.id === sid) {
            hit = true;
            startedAt = Number(row.startedAt) || 0;
            break;
          }
        }
      } else if (run.text && run.text.indexOf(sid) >= 0) hit = true;
    } catch (e) {
      if (run.text && run.text.indexOf(sid) >= 0) hit = true;
    }
    return { running: hit, startedAt: startedAt };
  }

  function applyHealth(r) {
    if (!r || r.status === 404) {
      healthCache.down = false;
      healthCache.unavailable = true;
      return;
    }
    if (!r.ok) {
      healthCache.down = true;
      healthCache.unavailable = false;
      return;
    }
    healthCache.down = false;
    healthCache.unavailable = false;
    var j = r.json || {};
    if (j.tunnel && typeof j.tunnel === 'object') healthCache.tunnel = j.tunnel;
    if (j.mcp && typeof j.mcp === 'object') healthCache.mcp = j.mcp;
    if (j.ok === false && !(j.tunnel && typeof j.tunnel.alive === 'boolean')) healthCache.down = true;
  }

  function afterNet() {
    if (!barHost) return;
    var now = Date.now();
    renderBar(now);
    markStaleRunning(now);
    publishBar();
  }

  function pollHealth() {
    if (healthBusy) return;
    healthBusy = true;
    fetchWithTimeout('/__takt/bridge-health', BAR_PROBE_MS).then(function (r) {
      applyHealth(r);
      afterNet();
    }).then(function () { healthBusy = false; });
  }

  function pollCollab() {
    if (collabBusy) return;
    collabBusy = true;
    fetchWithTimeout('/__takt/collab-status', BAR_PROBE_MS).then(function (r) {
      if (r && r.status === 404) collabCache.sessions = null;
      else if (r && r.ok && r.json && r.json.sessions) collabCache.sessions = r.json.sessions;
      else if (r && r.ok) collabCache.sessions = {};
      afterNet();
    }).then(function () { collabBusy = false; });
  }

  function pollRunning() {
    if (runBusy) return;
    var sid = currentSessionId();
    if (!sid || !hasAuth()) return;
    runBusy = true;
    fetchWithTimeout('/api/providers/sessions/running', BAR_PROBE_MS).then(function (r) {
      if (r && r.ok) {
        var parsed = parseRunning(r, sid);
        runCache.known = true;
        runCache.running = parsed.running;
        runCache.startedAt = parsed.startedAt || 0;
      }
      afterNet();
    }).then(function () { runBusy = false; });
  }

  function schedulePolls(now) {
    if (pageHidden()) return;
    if (now >= nextHealthAt) { nextHealthAt = now + BAR_HEALTH_MS; pollHealth(); }
    if (now >= nextCollabAt) { nextCollabAt = now + BAR_COLLAB_MS; pollCollab(); }
    if (currentSessionId() && hasAuth() && now >= nextRunAt) { nextRunAt = now + BAR_RUNNING_MS; pollRunning(); }
  }

  function buildView(now) {
    var sid = currentSessionId();
    var ws = readWs();
    noteReconnect(ws, sid, now);
    var st = wsConnState(ws);
    trackClosed(st, sid, now);
    var tun = tunnelOf(ws);
    var mcp = mcpOf(ws);
    var act = pickActivity(ws, sid);
    var domTool = findDomTool();
    var stop = hasStopButton();
    var collab = collabForSid(sid);
    var level = 'idle';
    var text = '🟢 主脑空闲 · 可随时提问';
    var emoji = '🟢';
    var toolName = '';
    var syncHot = false;
    var disconnected = tun.alive === false || healthCache.down || closedLong(now);
    if (disconnected) {
      level = 'disconnect';
      emoji = '🔴';
      text = '🔴 连接已断开（网页隧道或推流断连）';
      syncHot = true;
    } else if (tun.reconnecting || st === 'connecting') {
      level = 'reconnect';
      emoji = '🟡';
      text = '🟡 隧道/推流重连中…';
    } else if ((act && act.kind === 'tool' && act.toolName) || (domTool && domTool.toolName)) {
      var fromWs = act && act.kind === 'tool' && act.toolName;
      toolName = fromWs ? act.toolName : domTool.toolName;
      var since = fromWs && act.since ? act.since : domToolSince(toolName, now);
      var sec = Math.max(0, Math.round((now - since) / 1000));
      level = 'tool';
      emoji = '🟠';
      text = '🟠 正在执行工具：' + toolName + ' · 已 ' + sec + 's';
      if (sec > BAR_TOOL_SLOW_S) text += ' · 耗时较长';
    } else if ((act && act.kind === 'working') || (runCache.known && runCache.running) || stop) {
      level = 'working';
      emoji = '🔵';
      var cli = false;
      var wsince = 0;
      if (runCache.known && runCache.running && runCache.startedAt) {
        cli = true;
        wsince = runCache.startedAt;
      } else if (act && act.cli && act.since) {
        cli = true;
        wsince = act.since;
      } else if (act && act.since) wsince = act.since;
      else wsince = phaseStamp('working', now);
      var wms = Math.max(0, now - wsince);
      text = cli
        ? ('🔵 主脑在 Claude CLI 运行中 · 已 ' + fmtMinSec(wms))
        : ('🔵 主脑正在工作 · 已 ' + Math.round(wms / 1000) + 's');
    } else if (collab) {
      level = 'collab';
      var agent = collab.agent || '子 AI';
      if (collab.phase === 'working') {
        emoji = '🟣';
        var cms = Math.max(0, now - (parseTime(collab.since) || phaseStamp('collab:' + agent, now)));
        text = '🟣 已派 ' + agent + ' 干活，等待回执' + (collab.task ? (' · ' + collab.task) : '') + ' · 已 ' + fmtMinSec(cms);
      } else if (collab.phase === 'delivered') {
        emoji = '🟢';
        text = '🟢 ' + agent + ' 回执已送达，待主脑验收';
      } else if (collab.phase === 'failed') {
        emoji = '🔴';
        text = '🔴 ' + agent + ' 派单失败：' + (collab.error || '');
      } else if (collab.phase === 'stale') {
        emoji = '🟠';
        text = '🟠 ' + agent + ' 任务耗时较久，建议查看';
      } else {
        level = 'idle';
        emoji = '🟢';
        text = '🟢 主脑空闲 · 可随时提问';
      }
    }
    return {
      level: level,
      text: text,
      emoji: emoji,
      toolName: toolName,
      syncHot: syncHot,
      hint: hintFor(sid, now),
      tun: tun,
      mcp: mcp,
      st: st,
    };
  }

  function tunnelVisual(tun) {
    if (healthCache.down || (tun && tun.alive === false)) return { emoji: '🔴', label: '隧道', title: '断开', alert: true };
    if (tun && tun.reconnecting) return { emoji: '🟡', label: '隧道', title: '重连中', alert: false };
    if (tun && tun.alive === true) {
      var title = isNum(tun.rttMs) ? ('RTT ' + Math.round(tun.rttMs) + 'ms') : 'RTT —';
      return { emoji: '🟢', label: '隧道', title: title, alert: false };
    }
    return { emoji: '🟡', label: '隧道', title: '隧道状态未知', alert: false };
  }

  function streamVisual(st) {
    if (st === 'open') return { emoji: '🟢', label: '推流', title: 'WS Open', alert: false };
    if (st === 'connecting') return { emoji: '🟡', label: '推流', title: '连接中', alert: false };
    if (st === 'closed') return { emoji: '🔴', label: '推流', title: '断开', alert: true };
    return { emoji: '🟡', label: '推流', title: '推流状态未知', alert: false };
  }

  function mcpVisual(mcp) {
    if (mcp && mcp.tunnelAlive === false) {
      return { emoji: '🔴', label: 'MCP', title: 'takt-local-tools 掉线（本机 18765）', alert: true };
    }
    if (mcp && mcp.localHealthy === false) {
      return { emoji: '🔴', label: 'MCP', title: '本机 18765 MCP 服务无响应', alert: true };
    }
    if (mcp && mcp.remoteHealthy === false) {
      return { emoji: '🔴', label: 'MCP', title: 'VPS→本机 18765 探活失败（自动重连中）', alert: true };
    }
    if (mcp && mcp.tunnelAlive === true) {
      var title = isNum(mcp.lastProbeMs) ? ('本机 18765 正常 · RTT ' + Math.round(mcp.lastProbeMs) + 'ms') : '本机 18765 正常';
      return { emoji: '🟢', label: 'MCP', title: title, alert: false };
    }
    return { emoji: '🟡', label: 'MCP', title: 'MCP 状态未知', alert: false };
  }

  function paintDot(el, v) {
    if (!el || !v) return;
    el.textContent = v.emoji + ' ' + v.label;
    el.setAttribute('title', v.title);
    el.className = 'dot' + (v.alert ? ' alert' : '');
  }

  function detectDark() {
    var root = document.documentElement;
    if (root) {
      var cls = String(root.className || '');
      if (cls.indexOf('dark') >= 0) return true;
      if (root.getAttribute) {
        var theme = root.getAttribute('data-theme');
        if (theme === 'dark') return true;
        if (theme === 'light') return false;
      }
    }
    try {
      if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function renderBar(now) {
    if (!barHost || !elMain) return;
    var view = buildView(now);
    lastView = view;
    if (barHost.setAttribute) barHost.setAttribute('data-theme', detectDark() ? 'dark' : 'light');
    elMain.textContent = view.text;
    if (elHint) {
      elHint.textContent = view.hint || '';
      elHint.style.display = view.hint ? '' : 'none';
    }
    if (elCap) elCap.textContent = view.emoji;
    if (elBar) elBar.className = barCollapsed ? 'bar capmode' : 'bar';
    if (elSync) elSync.className = view.syncHot ? 'btn sync hot' : 'btn sync';
    if (elFold) elFold.textContent = barCollapsed ? '展开' : '—';
    lastDots.tunnel = tunnelVisual(view.tun);
    lastDots.stream = streamVisual(view.st);
    lastDots.mcp = mcpVisual(view.mcp);
    paintDot(elTunnel, lastDots.tunnel);
    paintDot(elStream, lastDots.stream);
    paintDot(elMcp, lastDots.mcp);
  }

  function idleConfirmed(now) {
    if (!runCache.known || runCache.running !== false) return false;
    if (hasStopButton()) return false;
    var q = wsQuietFor(now);
    return q != null && q >= BAR_QUIET_MS;
  }

  function markStaleRunning(now) {
    var pane = document.querySelector ? document.querySelector('.chat-messages-pane') : null;
    if (!pane) { staleCount = 0; return; }
    var badges = [];
    collectRunning(pane, badges);
    var idle = idleConfirmed(now);
    var root = listRoot(pane);
    var n = 0;
    for (var i = 0; i < badges.length; i += 1) {
      var el = badges[i];
      var block = blockOf(el, root);
      var later = block ? hasLaterBlock(block) : false;
      var stale = !!(later || idle);
      if (stale) {
        if (el.getAttribute('data-takt-stale-running') !== '1') el.setAttribute('data-takt-stale-running', '1');
        if (el.getAttribute('title') !== STALE_TITLE) el.setAttribute('title', STALE_TITLE);
        n += 1;
      } else if (el.getAttribute('data-takt-stale-running') === '1') {
        el.removeAttribute('data-takt-stale-running');
        if (el.getAttribute('title') === STALE_TITLE) el.removeAttribute('title');
      }
    }
    staleCount = n;
  }

  function placeBar() {
    if (!barHost) return;
    var sid = currentSessionId();
    var box = sid ? findComposer() : null;
    var rect = box ? composerRect(box) : null;
    if (!sid || !rect) {
      barVisible = false;
      barHost.style.display = 'none';
      return;
    }
    barVisible = true;
    barHost.style.display = 'block';
    barHost.style.position = 'fixed';
    barHost.style.zIndex = '2147483000';
    var bottomPx = (window.innerHeight || 0) - rect.top + 6;
    barHost.style.bottom = bottomPx + 'px';
    if (barCollapsed) {
      barHost.style.left = 'auto';
      barHost.style.width = 'auto';
      barHost.style.right = Math.max(0, (window.innerWidth || 0) - rect.right) + 'px';
    } else {
      barHost.style.right = 'auto';
      barHost.style.left = rect.left + 'px';
      barHost.style.width = rect.width + 'px';
    }
    lastAnchor = {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      width: rect.width,
      bottom: bottomPx,
    };
  }

  function flushPlace() {
    placeQueued = false;
    try { placeBar(); } catch (e) { /* ignore */ }
  }

  /** 聊天区流式刷新时 DOM 变更每秒可达上百次，合并到下一帧只量一次，避免反复强制重排。 */
  function queuePlace() {
    if (placeQueued) return;
    placeQueued = true;
    if (typeof window.requestAnimationFrame === 'function') window.requestAnimationFrame(flushPlace);
    else if (typeof setTimeout === 'function') setTimeout(flushPlace, 60);
    else flushPlace();
  }

  function publishBar() {
    var view = lastView || { text: '', level: 'idle', toolName: '', syncHot: false, hint: '', emoji: '🟢' };
    var b = state.bar;
    b.mounted = !!barHost;
    b.visible = barVisible;
    b.text = view.text || '';
    b.level = view.level || 'idle';
    b.toolName = view.toolName || '';
    b.collapsed = barCollapsed;
    b.hint = view.hint || '';
    b.syncHot = !!view.syncHot;
    b.tunnel = lastDots.tunnel;
    b.stream = lastDots.stream;
    b.mcp = lastDots.mcp;
    b.anchor = lastAnchor;
    b.staleRunning = staleCount;
    b.host = barHost;
    b.root = barRoot;
    b.tick = barTick;
    b.place = placeBar;
    b.queuePlace = queuePlace;
    b.toggle = toggleCollapsed;
    b.sync = onSync;
  }

  function onSync() {
    var draft = draftText();
    if (draft) {
      var ok = false;
      var msg = '输入框有未发送内容，确定刷新并同步最新进度？';
      try {
        if (typeof window.confirm === 'function') ok = !!window.confirm(msg);
      } catch (e) { ok = false; }
      if (!ok) return;
    }
    reconnectTrack.hint = '';
    reconnectTrack.at = 0;
    try { location.reload(); } catch (e2) { /* ignore */ }
  }

  function toggleCollapsed() {
    barCollapsed = !barCollapsed;
    writeCollapsed(barCollapsed);
    placeBar();
    renderBar(Date.now());
    publishBar();
  }

  function barTick() {
    if (!barHost) return;
    var now = Date.now();
    placeBar();
    schedulePolls(now);
    renderBar(now);
    markStaleRunning(now);
    publishBar();
  }

  function barTickSafe() {
    if (!barHost) return;
    try { barTick(); } catch (e) { /* ignore */ }
  }

  function ensurePageCss() {
    if (!document.getElementById || !document.createElement) return;
    if (document.getElementById('takt-live-status-css')) return;
    var style = document.createElement('style');
    style.setAttribute('id', 'takt-live-status-css');
    style.textContent = [
      '.chat-messages-pane{padding-bottom:44px !important;}',
      '[data-takt-stale-running="1"]{font-size:0 !important;line-height:0 !important;}',
      '[data-takt-stale-running="1"]::after{content:"状态已失步";font-size:11px !important;line-height:1.2;font-weight:600;color:#b45309;}',
      '[data-takt-stale-running=1]{font-size:0 !important;}',
    ].join('');
    var parentCss = document.head || document.documentElement;
    if (parentCss && parentCss.appendChild) parentCss.appendChild(style);
  }

  function shadowCss() {
    return [
      ':host{all:initial;}',
      '.bar{display:flex;align-items:center;gap:8px;height:30px;padding:0 8px;border-radius:9px;',
      'font:12px/30px "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;white-space:nowrap;',
      'box-sizing:border-box;pointer-events:auto;overflow:hidden;color:#1f2937;',
      'background:rgba(255,255,255,.94);border:1px solid rgba(15,23,42,.12);',
      'box-shadow:0 6px 18px rgba(15,23,42,.12);}',
      ':host([data-theme="dark"]) .bar{color:#f3f4f6;background:rgba(28,28,30,.94);border-color:rgba(255,255,255,.14);',
      'box-shadow:0 8px 20px rgba(0,0,0,.35);}',
      '.mid{flex:1;min-width:0;display:flex;align-items:center;gap:8px;overflow:hidden;}',
      '.main{overflow:hidden;text-overflow:ellipsis;}',
      '.hint{font-size:11px;color:#b45309;overflow:hidden;text-overflow:ellipsis;}',
      ':host([data-theme="dark"]) .hint{color:#fbbf24;}',
      '.dots{display:flex;align-items:center;gap:6px;flex:0 0 auto;}',
      '.dot{font-size:11px;}',
      '.dot.alert{font-weight:700;}',
      '.btn{appearance:none;border:1px solid rgba(15,23,42,.2);background:transparent;color:inherit;',
      'border-radius:7px;padding:0 8px;height:22px;font:12px/20px inherit;cursor:pointer;}',
      ':host([data-theme="dark"]) .btn{border-color:rgba(255,255,255,.2);}',
      '.btn.hot{border-color:#ef4444;background:rgba(239,68,68,.16);box-shadow:0 0 0 1px rgba(239,68,68,.45);}',
      '.cap{display:none;font-size:14px;}',
      '.capmode{width:auto;height:28px;padding:0 6px;border-radius:999px;}',
      '.capmode .mid,.capmode .dots,.capmode .sync{display:none !important;}',
      '.capmode .cap{display:inline;}',
    ].join('');
  }

  function bindBarEvents() {
    if (window.addEventListener) {
      window.addEventListener('takt:ws-state', function (ev) {
        if (ev && ev.detail && typeof ev.detail === 'object') window.__taktWsState = ev.detail;
        barTick();
      });
      window.addEventListener('resize', function () { queuePlace(); });
    }
    if (typeof MutationObserver === 'function' && document.body && document.body.nodeType !== 3) {
      try {
        var mo = new MutationObserver(function () { queuePlace(); });
        mo.observe(document.body, { childList: true, subtree: true });
      } catch (e) { /* ignore */ }
    }
  }

  function mountLiveBar() {
    var parent = document.documentElement;
    if (!parent || typeof parent.appendChild !== 'function') return;
    if (document.getElementById && document.getElementById('takt-live-status-host')) return;
    ensurePageCss();
    barHost = document.createElement('div');
    barHost.setAttribute('id', 'takt-live-status-host');
    barHost.setAttribute('data-takt', 'live-status');
    barHost.style.cssText = 'all:initial;position:fixed;z-index:2147483000;pointer-events:none;display:none;';
    if (typeof barHost.attachShadow !== 'function') { barHost = null; return; }
    parent.appendChild(barHost);
    barRoot = barHost.attachShadow({ mode: 'open' });
    var st = document.createElement('style');
    st.textContent = shadowCss();
    barRoot.appendChild(st);
    elBar = document.createElement('div');
    elBar.className = 'bar';
    elBar.setAttribute('role', 'status');
    var mid = document.createElement('div');
    mid.className = 'mid';
    elCap = document.createElement('span');
    elCap.className = 'cap';
    elCap.setAttribute('id', 'takt-live-cap');
    elMain = document.createElement('span');
    elMain.className = 'main';
    elMain.setAttribute('id', 'takt-live-main');
    elHint = document.createElement('span');
    elHint.className = 'hint';
    elHint.setAttribute('id', 'takt-live-hint');
    elHint.style.display = 'none';
    mid.appendChild(elMain);
    mid.appendChild(elHint);
    var dots = document.createElement('div');
    dots.className = 'dots';
    elTunnel = document.createElement('span');
    elTunnel.className = 'dot';
    elTunnel.setAttribute('id', 'takt-live-tunnel');
    elStream = document.createElement('span');
    elStream.className = 'dot';
    elStream.setAttribute('id', 'takt-live-stream');
    elMcp = document.createElement('span');
    elMcp.className = 'dot';
    elMcp.setAttribute('id', 'takt-live-mcp');
    dots.appendChild(elTunnel);
    dots.appendChild(elStream);
    dots.appendChild(elMcp);
    elSync = document.createElement('button');
    elSync.className = 'btn sync';
    elSync.setAttribute('type', 'button');
    elSync.setAttribute('id', 'takt-live-sync');
    elSync.setAttribute('title', '刷新页面对齐最新进度（输入框有草稿会先确认）');
    elSync.textContent = '同步';
    elSync.addEventListener('click', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      onSync();
    });
    elFold = document.createElement('button');
    elFold.className = 'btn';
    elFold.setAttribute('type', 'button');
    elFold.setAttribute('id', 'takt-live-fold');
    elFold.setAttribute('title', '折叠 / 展开状态条');
    elFold.textContent = '—';
    elFold.addEventListener('click', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      toggleCollapsed();
    });
    elBar.appendChild(elCap);
    elBar.appendChild(mid);
    elBar.appendChild(dots);
    elBar.appendChild(elSync);
    elBar.appendChild(elFold);
    barRoot.appendChild(elBar);
    barCollapsed = readCollapsed();
    bindBarEvents();
    barTick();
  }

  function start() {
    purgeStaleBundleOnce();
    setInterval(tick, 1000);
    mountLiveBar();
    setInterval(barTickSafe, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
