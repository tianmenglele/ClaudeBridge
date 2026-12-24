'use strict';
// CloudCLI 运行期守护脚本（server/public/claudebridge-cloudcli-live.js）：诊断面板时机/内容/选择器。
// 无 jsdom 依赖：最小假 DOM + 简单后代/多类名选择器匹配，类名取自真实 CloudCLI 1.37.x 转圈结构。
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// TAKT_GUARD_FILE 仅用于反向验证（拿旧版守护脚本跑，确认本测试能抓到旧缺陷）
const GUARD = fs.readFileSync(process.env.TAKT_GUARD_FILE || path.join(__dirname, '..', 'server', 'public', 'claudebridge-cloudcli-live.js'), 'utf8');

// 真实 1.37.x 转圈 JSX（与线上 bundle 一致；若本地有 bundle 副本则以副本为准逐字核对）
let PANE_CLASS = 'chat-messages-pane relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden pt-3 sm:pt-4 pb-3 sm:pb-4';
let BOX_CLASS = 'mt-8 text-center text-gray-500 dark:text-gray-400';
let ROW_CLASS = 'flex items-center justify-center space-x-2';
let SPIN_CLASS = 'h-4 w-4 animate-spin rounded-full border-b-2 border-gray-400';
{
  const liveDir = path.join(__dirname, '..', 'work', 'cloudcli-live');
  const f = fs.existsSync(liveDir) && fs.readdirSync(liveDir).find((x) => /^index-[A-Za-z0-9_-]+\.js$/.test(x));
  if (f) {
    const src = fs.readFileSync(path.join(liveDir, f), 'utf8');
    const needle = `(r||a)&&i.length===0?s.jsx("div",{className:"${BOX_CLASS}",children:s.jsxs("div",{className:"${ROW_CLASS}",children:[s.jsx("div",{className:"${SPIN_CLASS}"}),s.jsx("p",{children:Q("session.loading.sessionMessages")})]})})`;
    assert.ok(src.includes(needle), '真实 bundle 的转圈结构与测试假定一致');
    assert.ok(src.includes('className:`chat-messages-pane relative'), '真实 bundle 有 chat-messages-pane');
    console.log('cloudcli-live-guard: spinner markup verified against', f);
  }
}

class El {
  constructor(tag, cls) {
    this.tagName = String(tag).toUpperCase();
    this.className = cls || '';
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.style = {};
    this.textContent = '';
    this.value = '';
    this.listeners = {};
    this.offsetParent = {};
    this.id = '';
    this.shadowRoot = null;
    this.nodeType = 1;
  }
  get firstChild() { return this.children[0] || null; }
  get childNodes() { return this.children; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
  removeAttribute(k) { delete this.attrs[k]; if (k === 'id') this.id = ''; }
  attachShadow() { const sr = new El('shadow'); this.shadowRoot = sr; return sr; }
  getBoundingClientRect() { return this.rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  addEventListener(t, f) { (this.listeners[t] = this.listeners[t] || []).push(f); }
  click() { (this.listeners.click || []).forEach((f) => f({})); }
  get innerText() { return [this.textContent, ...this.children.map((c) => c.innerText)].filter(Boolean).join('\n'); }
  matchesCompound(comp) {
    const m = /^([a-z]*)((?:\.[\w:-]+)*)$/i.exec(comp);
    if (!m) throw new Error('unsupported selector ' + comp);
    if (m[1] && m[1].toUpperCase() !== this.tagName) return false;
    const want = m[2].split('.').filter(Boolean);
    const have = this.className.split(/\s+/);
    return want.every((c) => have.includes(c));
  }
  matches(sel) {
    const raw = String(sel || '').trim();
    if (raw.charAt(0) === '#' && raw.indexOf(' ') < 0 && raw.indexOf('.') < 0) return this.id === raw.slice(1);
    const parts = raw.split(/\s+/);
    if (!this.matchesCompound(parts[parts.length - 1])) return false;
    let node = this.parentNode;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (node && !(node.matchesCompound && node.matchesCompound(parts[i]))) node = node.parentNode;
      if (!node) return false;
      node = node.parentNode;
    }
    return true;
  }
  *walk() { for (const c of this.children) { yield c; yield* c.walk(); } }
  querySelector(sel) { for (const n of this.walk()) if (n.matches(sel)) return n; return null; }
  querySelectorAll(sel) { return [...this.walk()].filter((n) => n.matches(sel)); }
  closest(sel) { let n = this; while (n) { if (n.matches && n.matches(sel)) return n; n = n.parentNode; } return null; }
}

function setup(opts = {}) {
  const clock = { now: 1_000_000 };
  const body = new El('body');
  const pane = body.appendChild(new El('div', PANE_CLASS));
  const wrap = pane.appendChild(new El('div', 'mx-auto w-full max-w-chat-content-width space-y-3 px-2 sm:space-y-4 sm:px-4'));
  let box = null;
  let row = null;
  if (!opts.noSpinner) {
    box = wrap.appendChild(new El('div', BOX_CLASS));
    row = box.appendChild(new El('div', ROW_CLASS));
    row.appendChild(new El('div', SPIN_CLASS));
    const p = row.appendChild(new El('p'));
    p.textContent = '正在加载会话消息...';
  }
  const fetches = [];
  const reloads = [];
  const confirms = [];
  const store = {};
  const mem = { 'auth-token': 'tok-1' };
  if (opts.collapsed) mem['takt.live.bar.collapsed'] = '1';
  let ticker = null;
  const listeners = {};
  const html = opts.fullDom ? new El('html') : null;
  const head = opts.fullDom ? new El('head') : null;
  let form = null;
  let textarea = null;
  if (html && head) {
    html.appendChild(head);
    html.appendChild(body);
  }
  if (opts.fullDom) {
    if (opts.sideComposer) {
      // 侧栏搜索框：DOM 顺序在聊天输入框之前，用于验证锚点不会被它抢走
      const side = body.appendChild(new El('div', 'sidebar'));
      side.rect = { left: 0, top: 120, right: 240, bottom: 160, width: 240, height: 40 };
      side.appendChild(new El('textarea'));
    }
    form = body.appendChild(new El('form'));
    form.rect = { left: 80, top: 640, right: 880, bottom: 760, width: 800, height: 120 };
    textarea = form.appendChild(new El('textarea'));
  }
  const win = {
    __TAKT_LIVE_EXPECT__: 'live-2',
    __TAKT_LIVE_PATCH__: opts.patch === undefined ? 'live-2' : opts.patch,
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (t, fn) => { (listeners[t] = listeners[t] || []).push(fn); },
    dispatchEvent: (ev) => { (listeners[ev.type] || []).forEach((fn) => fn(ev)); },
    confirm: (msg) => { confirms.push(String(msg)); return opts.confirmYes === true; },
  };
  const rafs = [];
  if (opts.raf) win.requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
  if (opts.firstLoad) win.__TAKT_LIVE_FIRSTLOAD__ = opts.firstLoad;
  const document = {
    readyState: 'complete',
    hidden: false,
    visibilityState: 'visible',
    documentElement: html,
    head,
    body,
    addEventListener() {},
    querySelector: (s) => body.querySelector(s),
    querySelectorAll: (s) => body.querySelectorAll(s),
    getElementById: (id) => {
      const root = html || body;
      if (root.id === id) return root;
      for (const n of root.walk()) if (n.id === id) return n;
      return null;
    },
    createElement: (t) => new El(t),
  };
  const location = { pathname: '/session/' + (opts.sid || 'app-sess-1'), reload: () => reloads.push(clock.now) };
  const ctx = {
    window: win,
    document,
    location,
    sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
    localStorage: opts.fullDom
      ? {
        getItem: (k) => (Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null),
        setItem: (k, v) => { mem[k] = String(v); },
        removeItem: (k) => { delete mem[k]; },
      }
      : { getItem: () => 'tok-1' },
    fetch: (url, init) => { fetches.push({ url, init }); return opts.fetch ? opts.fetch(url, init) : new Promise(() => {}); },
    setInterval: (fn) => { ticker = fn; return 0; },
    setTimeout: () => 0,
    clearTimeout: () => {},
    AbortController,
    isFinite,
    Date: { now: () => clock.now, parse: Date.parse },
    JSON, Math, Promise, String, Number, Array, Object, encodeURIComponent, decodeURIComponent,
  };
  win.window = win;
  vm.runInNewContext(GUARD, ctx);
  return {
    win, state: win.__taktLive, tick: () => (win.__taktLive.tick || ticker)(), clock, box, row, wrap, pane, fetches, reloads, confirms,
    banner: () => document.getElementById('takt-live-banner'),
    document, location, mem, form, textarea, html,
    bar: () => win.__taktLive && win.__taktLive.bar,
  };
}
const flush = () => new Promise((r) => setImmediate(r));
const ok = (status, obj) => Promise.resolve({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve(JSON.stringify(obj)) });

(async () => {
  // 1) 选择器命中真实结构；未到阈值不出面板；到阈值立即出面板，哪怕探测请求一直挂起
  {
    const t = setup();
    t.tick();
    assert.equal(t.banner(), null);
    t.clock.now += 7000; t.tick();
    assert.equal(t.banner(), null, '7s 内不打扰');
    t.clock.now += 1000; t.tick();
    const b = t.banner();
    assert.ok(b, '8s 立即出面板（不等探测）');
    assert.equal(b.parentNode, t.box, '面板挂在转圈容器内（转圈消失时随之移除）');
    assert.match(b.innerText, /已等待 8 秒，仍在加载会话消息/);
    assert.match(b.innerText, /正在直连探测消息接口/);
    assert.match(b.innerText, /重试加载/);
    assert.equal(t.fetches.length, 2, '后台探测 /messages + /running');
    assert.ok(t.fetches[0].url.startsWith('/api/providers/sessions/app-sess-1/messages?limit=1'));
    assert.equal(t.fetches[0].init.headers.Authorization, 'Bearer tok-1');
    // 探测仍挂着：每秒更新等待时长，按钮不重建（点击不丢）
    const btn = b.children[1];
    t.clock.now += 3000; t.tick();
    assert.match(t.banner().innerText, /已等待 11 秒/);
    assert.equal(t.banner().children[1], btn);
    assert.equal(t.fetches.length, 2, '探测进行中不重复发');
    btn.click();
    assert.equal(t.reloads.length, 1, '重试加载 = 刷新页面');
  }

  // 2) 首屏请求进度（补丁 P5 记录）+ 探测结果 HTTP 500
  {
    const t = setup({ fetch: (url) => (url.includes('/messages') ? ok(500, { error: '模拟：会话文件读取失败' }) : ok(200, { data: { sessions: [{ sessionId: 'app-sess-1', startedAt: 1_000_000 - 95000 }] } })) });
    t.win.__taktLiveNet = { log: [
      { sid: 'other', page: true, start: 0, end: 1, status: 200, error: '', timeoutMs: 5000 },
      { sid: 'app-sess-1', page: true, start: 1_000_000, end: 1_005_000, status: 0, error: 'timeout', timeoutMs: 5000 },
      { sid: 'app-sess-1', page: false, start: 1_000_000, end: 1_000_100, status: 200, error: '', timeoutMs: 30000 },
      { sid: 'app-sess-1', page: true, start: 1_005_300, end: 0, status: 0, error: '', timeoutMs: 5000 },
    ] };
    t.tick();
    t.clock.now += 8000; t.tick();
    assert.match(t.banner().innerText, /首屏请求第 2 次，此前 1 次超时，本次已等 3 秒（5 秒超时后自动重试）/);
    await flush(); await flush(); await flush();
    const txt = t.banner().innerText;
    assert.match(txt, /会话消息加载失败 —— HTTP 500：模拟：会话文件读取失败/);
    assert.match(txt, /主脑正在 Claude CLI 中运行（已运行 1 分 43 秒），载入后每 3 秒自动重拉/);
    assert.match(txt, /重试加载/);
    // 转圈消失 → 面板移除，状态复位
    t.wrap.removeChild(t.box);
    t.tick();
    assert.equal(t.banner(), null);
    assert.equal(t.state.spinSince, 0);
  }

  // 3) 有补丁辅助但本会话还没发过请求 → 明确指出卡在会话解析
  {
    const t = setup();
    t.win.__taktLiveNet = { log: [] };
    t.tick(); t.clock.now += 8000; t.tick();
    assert.match(t.banner().innerText, /页面还没发出会话消息请求/);
  }

  // 4) 探测超时文案
  {
    const t = setup({ fetch: (url) => (url.includes('/messages') ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) : ok(200, { data: { sessions: [] } })) });
    t.tick(); t.clock.now += 8000; t.tick();
    await flush(); await flush(); await flush();
    assert.match(t.banner().innerText, /请求超时（8 秒无响应，CloudCLI 或隧道暂时无响应）/);
    assert.match(t.banner().innerText, /会话当前未在运行/);
  }

  // 5) 自动刷新兜底：仅在 P6 未生效、探测正常有消息、转圈 ≥30s 时，每标签页每会话一次
  {
    const fetchOk = (url) => (url.includes('/messages') ? ok(200, { data: { total: 3, messages: [] } }) : ok(200, { data: { sessions: [] } }));
    const t = setup({ fetch: fetchOk });
    t.tick(); t.clock.now += 8000; t.tick();
    await flush(); await flush(); await flush();
    assert.match(t.banner().innerText, /直连探测正常（共 3 条/);
    t.clock.now += 21000; t.tick();
    assert.equal(t.reloads.length, 0, '<30s 不刷新');
    t.clock.now += 1000; t.tick();
    assert.equal(t.reloads.length, 1, '≥30s 自动刷新一次');
    t.clock.now += 5000; t.tick();
    assert.equal(t.reloads.length, 1, '同一会话不再自动刷新');

    const t2 = setup({ fetch: fetchOk, firstLoad: { p5: true, p6: true } });
    t2.tick(); t2.clock.now += 8000; t2.tick();
    await flush(); await flush(); await flush();
    t2.clock.now += 40000; t2.tick();
    assert.equal(t2.reloads.length, 0, 'P6 已生效时交给页面自动重试，不刷新');
  }

  // 6) 不在会话页 / 没有转圈：什么都不做
  {
    const t = setup();
    t.row.removeChild(t.row.firstChild);
    t.tick(); t.clock.now += 20000; t.tick();
    assert.equal(t.banner(), null);
    assert.equal(t.fetches.length, 0);
  }

  function routeOf(world) {
    return (url) => {
      const u = String(url);
      if (u.includes('/__takt/bridge-health')) return ok(world.health, world.healthBody || {});
      if (u.includes('/__takt/collab-status')) return ok(200, { sessions: world.collab });
      if (u.includes('/running')) return ok(200, { data: { sessions: world.sessions } });
      return ok(404, {});
    };
  }
  function healthy(extra) {
    return Object.assign({
      tunnel: { alive: true, rttMs: 18 },
      ws: { state: 'open' },
      mcp: { tunnelAlive: true },
      openCount: 1,
      closeCount: 0,
    }, extra || {});
  }

  // 7) 常驻状态条锚定、样式，且不改输入区/消息区子节点
  {
    const world = { sessions: [], collab: {}, health: 404 };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    const bar = t.bar();
    const paneKids = t.pane.children.length;
    const formKids = t.form.children.length;
    assert.equal(bar.mounted, true);
    assert.equal(bar.host.id, 'takt-live-status-host');
    assert.equal(bar.host.parentNode, t.html, '状态条挂在 documentElement');
    assert.ok(bar.host.shadowRoot);
    assert.equal(bar.host.style.left, '80px');
    assert.equal(bar.host.style.width, '800px');
    assert.equal(bar.host.style.bottom, '166px');
    assert.equal(String(bar.host.style.zIndex), '2147483000');
    assert.equal(bar.host.style.display, 'block');
    const css = t.document.getElementById('takt-live-status-css');
    assert.match(css.textContent, /\.chat-messages-pane\{padding-bottom:44px/);
    assert.match(css.textContent, /\[data-takt-stale-running=1\]/);
    assert.match(css.textContent, /font-size:0 !important/);
    assert.match(css.textContent, /content:"状态已失步"/);
    assert.match(css.textContent, /font-size:11px/);
    bar.tick();
    assert.equal(t.pane.children.length, paneKids);
    assert.equal(t.form.children.length, formKids);
    assert.equal(t.pane.childNodes.length, paneKids);
    assert.equal(t.form.childNodes.length, formKids);
    t.location.pathname = '/projects';
    bar.tick();
    assert.equal(bar.host.style.display, 'none');
    t.location.pathname = '/session/app-sess-1';
    const fetchesBeforeHide = t.fetches.length;
    t.document.hidden = true;
    t.clock.now += 30000;
    bar.tick();
    assert.equal(t.fetches.length, fetchesBeforeHide, '页面隐藏时暂停轮询');
    t.form.rect = { left: 80, top: 900, right: 880, bottom: 980, width: 800, height: 80 };
    t.document.hidden = false;
    t.location.pathname = '/session/app-sess-1';
    bar.place();
    assert.equal(bar.host.style.display, 'none', '输入框不可见时隐藏');
  }

  // 8) 优先级：断连、重连、工具、推流关闭 5 秒、停止按钮、MCP
  {
    const world = { sessions: [], collab: {}, health: 404 };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    const bar = t.bar();
    const main = () => bar.root.querySelector('#takt-live-main').textContent;
    const dot = (id) => bar.root.querySelector(id);
    t.win.__taktWsState = healthy({ tunnel: { alive: false, rttMs: 40 } });
    bar.tick();
    assert.match(main(), /🔴 连接已断开（网页隧道或推流断连）/);
    assert.equal(bar.level, 'disconnect');
    assert.match(bar.root.querySelector('#takt-live-sync').className, /hot/);
    assert.equal(dot('#takt-live-tunnel').getAttribute('title'), '断开');

    t.win.__taktWsState = healthy({ tunnel: { alive: true, reconnecting: true, rttMs: 12 }, ws: { state: 'connecting' } });
    bar.tick();
    assert.match(main(), /🟡 隧道\/推流重连中…/);
    assert.equal(dot('#takt-live-stream').getAttribute('title'), '连接中');
    assert.equal(dot('#takt-live-tunnel').getAttribute('title'), '重连中');

    t.win.__taktWsState = healthy({
      sessionActivity: { kind: 'tool', toolName: 'local_read_file', since: t.clock.now - 50000 },
    });
    bar.tick();
    assert.match(main(), /🟠 正在执行工具：local_read_file · 已 50s · 耗时较长/);
    assert.equal(bar.toolName, 'local_read_file');
    assert.equal(dot('#takt-live-tunnel').getAttribute('title'), 'RTT 18ms');
    assert.equal(dot('#takt-live-stream').getAttribute('title'), 'WS Open');
    t.clock.now += 1000;
    bar.tick();
    assert.match(main(), /已 51s/);

    t.win.__taktWsState = healthy({ ws: { state: 'closed' }, closeCount: 1 });
    bar.tick();
    assert.equal(bar.level === 'disconnect', false);
    t.clock.now += 5000;
    bar.tick();
    assert.match(main(), /🔴 连接已断开（网页隧道或推流断连）/);
    assert.equal(dot('#takt-live-stream').getAttribute('title'), '断开');

    t.win.__taktWsState = healthy({ mcp: { tunnelAlive: false } });
    const stop = t.form.appendChild(new El('button'));
    stop.textContent = '停止';
    bar.tick();
    assert.match(main(), /🔵 主脑正在工作 · 已 \d+s/);
    assert.match(dot('#takt-live-mcp').textContent, /🔴 MCP/);
    assert.match(dot('#takt-live-mcp').getAttribute('title'), /takt-local-tools 掉线（本机 18765）/);
    assert.equal(bar.mcp.alert, true);
    assert.equal(t.pane.children.length, 1);
    assert.equal(t.form.children.length, 2);
  }

  // 9) CLI 运行时间与协同子 AI 四态、空闲
  {
    const world = {
      sessions: [{ sessionId: 'app-sess-1', startedAt: 1_000_000 - 65000 }],
      collab: {},
      health: 404,
    };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    t.win.__taktWsState = healthy();
    await flush(); await flush(); await flush();
    assert.match(t.bar().text, /🔵 主脑在 Claude CLI 运行中 · 已 1分5秒/);

    const world2 = {
      sessions: [],
      collab: { 'app-sess-1': { phase: 'working', agent: 'Cursor', task: '改状态条', since: 1_000_000 - 125000 } },
      health: 404,
    };
    const c = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world2) });
    c.win.__taktWsState = healthy({ at: 1_000_000 });
    await flush(); await flush(); await flush();
    assert.match(c.bar().text, /🟣 已派 Cursor 干活，等待回执 · 改状态条 · 已 2分5秒/);
    world2.collab = { 'app-sess-1': { phase: 'delivered', agent: 'Cursor', since: 1_000_000 } };
    c.clock.now += 4000;
    c.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(c.bar().text, /🟢 Cursor 回执已送达，待主脑验收/);
    world2.collab = { 'app-sess-1': { phase: 'failed', agent: 'Cursor', error: '超时', since: c.clock.now } };
    c.clock.now += 4000;
    c.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(c.bar().text, /🔴 Cursor 派单失败：超时/);
    world2.collab = { 'app-sess-1': { phase: 'stale', agent: 'Cursor', since: c.clock.now } };
    c.clock.now += 4000;
    c.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(c.bar().text, /🟠 Cursor 任务耗时较久，建议查看/);
    world2.collab = {};
    c.clock.now += 4000;
    c.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(c.bar().text, /🟢 主脑空闲 · 可随时提问/);
    assert.match(c.bar().root.querySelector('#takt-live-mcp').getAttribute('title'), /本机 18765 正常/);
  }

  // 10) 假 Running：后续消息或确认空闲才打标，且不改 textContent / 子节点
  {
    const world = { sessions: [], collab: {}, health: 404 };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    t.win.__taktWsState = healthy({ at: t.clock.now });
    const block = t.wrap.appendChild(new El('div', 'tool'));
    block.setAttribute('data-tool-name', 'Bash');
    const liveBadge = block.appendChild(new El('span'));
    liveBadge.textContent = 'Running';
    t.bar().tick();
    assert.match(t.bar().text, /🟠 正在执行工具：Bash/);
    assert.equal(liveBadge.getAttribute('data-takt-stale-running'), null);
    assert.equal(liveBadge.textContent, 'Running');
    const later = t.wrap.appendChild(new El('div', 'msg'));
    later.appendChild(new El('p')).textContent = '后续回复';
    t.bar().tick();
    assert.equal(liveBadge.getAttribute('data-takt-stale-running'), '1');
    assert.match(liveBadge.getAttribute('title'), /同步/);
    assert.equal(liveBadge.textContent, 'Running');
    assert.equal(liveBadge.children.length, 0);
    assert.equal(t.pane.children.length, 1);
    assert.equal(t.form.children.length, 1);

    const idle = setup({ fullDom: true, noSpinner: true, fetch: routeOf({ sessions: [], collab: {}, health: 404 }) });
    idle.win.__taktWsState = healthy({ at: idle.clock.now - 11000 });
    const only = idle.wrap.appendChild(new El('div', 'msg'));
    const badge = only.appendChild(new El('span'));
    badge.textContent = 'Running';
    await flush(); await flush(); await flush();
    assert.equal(badge.getAttribute('data-takt-stale-running'), '1');
    assert.equal(badge.textContent, 'Running');
    idle.win.__taktWsState = healthy({ sessionActivity: { kind: 'working', since: idle.clock.now } });
    idle.bar().tick();
    assert.equal(badge.getAttribute('data-takt-stale-running'), null);
    assert.equal(badge.textContent, 'Running');
  }

  // 11) 重连只提示；折叠；有草稿不刷新
  {
    const world = { sessions: [], collab: {}, health: 404 };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    const bar = t.bar();
    t.win.__taktWsState = healthy({ openCount: 1, closeCount: 0 });
    bar.tick();
    assert.equal(bar.hint, '');
    t.win.dispatchEvent({
      type: 'takt:ws-state',
      detail: healthy({ openCount: 2, closeCount: 1 }),
    });
    assert.match(bar.hint, /刚恢复连接，可点「同步」对齐最新进度/);
    assert.equal(t.reloads.length, 0);

    const fold = bar.root.querySelector('#takt-live-fold');
    assert.equal(fold.textContent, '—');
    fold.click();
    assert.equal(t.mem['takt.live.bar.collapsed'], '1');
    assert.equal(bar.collapsed, true);
    assert.equal(fold.textContent, '展开');
    assert.equal(bar.host.style.left, 'auto');
    assert.equal(bar.host.style.right, '400px');
    fold.click();
    assert.equal(t.mem['takt.live.bar.collapsed'], '0');
    assert.equal(bar.host.style.left, '80px');
    assert.equal(bar.host.style.width, '800px');

    t.textarea.value = '未发送草稿';
    bar.sync();
    assert.equal(t.confirms.length, 1);
    assert.match(t.confirms[0], /未发送/);
    assert.equal(t.reloads.length, 0);
    assert.equal(t.textarea.value, '未发送草稿');
    t.textarea.value = '';
    bar.sync();
    assert.equal(t.reloads.length, 1);
    assert.equal(t.confirms.length, 1, '空输入不再弹窗');
  }

  // 12) 健康探测超时算断连；404 不误报
  {
    const down = setup({
      fullDom: true,
      noSpinner: true,
      fetch: (url) => (String(url).includes('bridge-health')
        ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        : ok(200, { sessions: {}, data: { sessions: [] } })),
    });
    down.win.__taktWsState = healthy();
    down.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(down.bar().text, /🔴 连接已断开（网页隧道或推流断连）/);

    const missing = setup({
      fullDom: true,
      noSpinner: true,
      fetch: () => ok(404, {}),
    });
    missing.win.__taktWsState = healthy();
    missing.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(missing.bar().text, /🟢 主脑空闲 · 可随时提问/);
  }

  // 13) 跨包契约：包 A 的 WS 钩子状态（顶层 state + sessionActivity 会话字典）与 /__takt/bridge-health 真实响应
  const BRIDGE_HEALTH = {
    ok: true,
    mode: 'vps-tunnel',
    tunnel: { alive: true, reconnecting: false, lastProbeMs: 420 },
    mcp: { tunnelAlive: true },
  };
  // 与 integrations/cloudcli/cloudcli-quota-proxy.js 的 buildWsHookTag 写入 window.__taktWsState 的字段逐字对齐
  function wsHookState(sessionActivity, extra) {
    return Object.assign({
      state: 'open',
      openCount: 1,
      closeCount: 0,
      lastMessageAt: 1_000_000,
      sessionActivity,
    }, extra || {});
  }
  {
    const world = { sessions: [], collab: {}, health: 200, healthBody: BRIDGE_HEALTH };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    const bar = t.bar();
    const dot = (id) => bar.root.querySelector(id);
    const base = t.clock.now;
    t.win.__taktWsState = wsHookState({
      'app-sess-1': { status: 'tool', toolName: 'local_view_image', startedAt: base - 7000, updatedAt: base - 1000 },
    });
    bar.tick();
    await flush(); await flush(); await flush();
    assert.equal(dot('#takt-live-stream').textContent, '🟢 推流', '顶层 state:"open" 认得出推流已连接');
    assert.equal(dot('#takt-live-stream').getAttribute('title'), 'WS Open');
    assert.equal(dot('#takt-live-tunnel').textContent, '🟢 隧道');
    assert.equal(dot('#takt-live-tunnel').getAttribute('title'), 'RTT 420ms', 'bridge-health 的 lastProbeMs 当 RTT');
    assert.match(bar.text, /🟠 正在执行工具：local_view_image · 已 7s/);
    assert.equal(bar.toolName, 'local_view_image');
    assert.match(dot('#takt-live-mcp').getAttribute('title'), /本机 18765 正常/);

    // status:'working'（包 A 在 tool_result 后会保留 toolName，不应再报「正在执行工具」）
    t.win.__taktWsState = wsHookState({
      'app-sess-1': { status: 'working', toolName: 'local_view_image', startedAt: base - 3000, updatedAt: base },
    });
    t.clock.now = base + 1000;
    bar.tick();
    assert.match(bar.text, /🔵 主脑正在工作 · 已 4s/);
    assert.equal(bar.level, 'working');

    // status:'idle' / 'error' 不得误判为工作
    t.win.__taktWsState = wsHookState({
      'app-sess-1': { status: 'idle', toolName: '', startedAt: base - 3000, updatedAt: t.clock.now },
    });
    bar.tick();
    assert.match(bar.text, /🟢 主脑空闲 · 可随时提问/);
    assert.equal(bar.level, 'idle');
    t.win.__taktWsState = wsHookState({
      'app-sess-1': { status: 'error', toolName: '', startedAt: base - 3000, updatedAt: t.clock.now },
    });
    bar.tick();
    assert.equal(bar.level, 'idle');

    // 事件里没有会话 ID 时，包 A 落在 _active 键上
    t.win.__taktWsState = wsHookState({
      _active: { status: 'tool', toolName: 'local_run_powershell', startedAt: t.clock.now - 2000, updatedAt: t.clock.now },
    });
    bar.tick();
    assert.match(bar.text, /🟠 正在执行工具：local_run_powershell · 已 2s/);
  }

  // 14) 3 层嵌套包装下的假 Running 识别：.chat-messages-pane > div > div > [toolBlock, laterMsg]
  {
    const world = { sessions: [], collab: {}, health: 200, healthBody: BRIDGE_HEALTH };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    t.win.__taktWsState = wsHookState({
      'app-sess-1': { status: 'tool', toolName: 'local_view_image', startedAt: t.clock.now, updatedAt: t.clock.now },
    });
    const inner = t.wrap.appendChild(new El('div', 'flex flex-col gap-3'));
    const toolBlock = inner.appendChild(new El('div', 'tool'));
    toolBlock.setAttribute('data-tool-name', 'local_view_image');
    const badge = toolBlock.appendChild(new El('span'));
    badge.textContent = 'Running';
    t.bar().tick();
    await flush(); await flush(); await flush();
    assert.match(t.bar().text, /🟠 正在执行工具：local_view_image/);
    assert.equal(badge.getAttribute('data-takt-stale-running'), null, '工具真在跑时不打标');

    const laterMsg = inner.appendChild(new El('div', 'msg'));
    laterMsg.appendChild(new El('p')).textContent = '后续回复';
    t.bar().tick();
    assert.equal(badge.getAttribute('data-takt-stale-running'), '1', '穿透 3 层包装后认出后续消息');
    assert.match(badge.getAttribute('title'), /同步/);
    assert.equal(badge.textContent, 'Running', '不改原生 textContent');
    assert.equal(badge.children.length, 0);
    assert.equal(t.pane.children.length, 1);
    assert.equal(t.form.children.length, 1);
  }

  // 15) MCP 红绿灯跟随真实 localHealthy / remoteHealthy，同时兼容旧字段 tunnelAlive-only
  {
    const world = { sessions: [], collab: {}, health: 200, healthBody: { ...BRIDGE_HEALTH, mcp: { tunnelAlive: true } } };
    const t = setup({ fullDom: true, noSpinner: true, fetch: routeOf(world) });
    t.bar().tick();
    await flush(); await flush(); await flush();
    const dotLegacy = t.bar().mcp;
    assert.equal(dotLegacy.emoji, '🟢');
    assert.equal(dotLegacy.alert, false);

    world.healthBody = {
      ...BRIDGE_HEALTH,
      mcp: { tunnelAlive: true, localHealthy: true, remoteHealthy: false, lastProbeMs: 320 },
    };
    t.clock.now += 4500;
    t.bar().tick();
    await flush(); await flush(); await flush();
    const dotRemoteDown = t.bar().mcp;
    assert.equal(dotRemoteDown.emoji, '🔴');
    assert.equal(dotRemoteDown.alert, true);
    assert.match(dotRemoteDown.title, /探活失败/);

    world.healthBody = {
      ...BRIDGE_HEALTH,
      mcp: { tunnelAlive: true, localHealthy: false, remoteHealthy: true },
    };
    t.clock.now += 4500;
    t.bar().tick();
    await flush(); await flush(); await flush();
    const dotLocalDown = t.bar().mcp;
    assert.equal(dotLocalDown.emoji, '🔴');
    assert.equal(dotLocalDown.alert, true);
    assert.match(dotLocalDown.title, /无响应/);
  }

  console.log('cloudcli-live-guard: OK');
})().catch((e) => { console.error(e); process.exit(1); });
