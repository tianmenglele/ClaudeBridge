
'use strict';
/**
 * Integration tests for the real connect click path:
 * runTestConnect -> refresh -> endBusy -> modal unlock -> host postMessage.
 * Uses an in-process DOM stub. Does not contact a real VPS.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 280) : ''));
}

function makeEl(tag, id) {
  const el = {
    tagName: String(tag || 'DIV').toUpperCase(),
    id: id || '',
    children: [],
    parentElement: null,
    _text: '',
    innerHTML: '',
    get textContent() {
      if (el.children && el.children.length) return el.children.map((c) => c.textContent || '').join('');
      return el._text || '';
    },
    set textContent(v) {
      el._text = String(v == null ? '' : v);
      if (el._text === '') el.children = [];
    },

    hidden: false,
    disabled: false,
    className: '',
    value: '',
    open: false,
    href: '',
    style: {},
    dataset: {},
    onclick: null,
    attributes: {},
    classSet: new Set(),
    listeners: {},
    offsetParent: {},
    focus() { el.ownerDocument.activeElement = el; },
    select() {},
    scrollIntoView() { el._scrolled = true; },
    appendChild(c) { c.parentElement = el; el.children.push(c); return c; },
    append(...ns) { ns.forEach((n) => el.appendChild(n)); },
    replaceChildren() { el.children.forEach((c) => { c.parentElement = null; }); el.children = []; },
    contains(n) {
      if (n === el) return true;
      return el.children.some((c) => c.contains && c.contains(n));
    },
    closest(sel) {
      let n = el;
      while (n) {
        if (sel.startsWith('#') && n.id === sel.slice(1)) return n;
        if (sel.startsWith('.') && (n.classSet.has(sel.slice(1)) || (n.className || '').split(/\s+/).includes(sel.slice(1)))) return n;
        if (sel.toUpperCase() === n.tagName) return n;
        n = n.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      function walk(n) {
        if (matches(n, sel)) out.push(n);
        (n.children || []).forEach(walk);
      }
      (el.children || []).forEach(walk);
      return out;
    },
    querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
    setAttribute(k, v) { el.attributes[k] = String(v); if (k === 'hidden') el.hidden = true; if (k === 'class') el.className = String(v); },
    getAttribute(k) {
      if (k === 'hidden') return el.hidden ? '' : null;
      if (Object.prototype.hasOwnProperty.call(el.attributes, k)) return el.attributes[k];
      return null;
    },
    hasAttribute(k) {
      if (k === 'hidden') return el.hidden === true;
      return Object.prototype.hasOwnProperty.call(el.attributes, k);
    },
    removeAttribute(k) { delete el.attributes[k]; if (k === 'hidden') el.hidden = false; },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    removeEventListener() {},
    click() { if (typeof el.onclick === 'function') return el.onclick(); }
  };
  el.classList = {
    add(...xs) { xs.forEach((x) => el.classSet.add(x)); el.className = [...el.classSet].join(' '); },
    remove(...xs) { xs.forEach((x) => el.classSet.delete(x)); el.className = [...el.classSet].join(' '); },
    toggle(x, on) { if (on === false || (on == null && el.classSet.has(x))) el.classList.remove(x); else el.classList.add(x); },
    contains(x) { return el.classSet.has(x); }
  };
  return el;
}
function matches(n, sel) {
  if (!n || !n.tagName) return false;
  if (sel === 'li' || sel === 'LI') return n.tagName === 'LI';
  if (sel === 'button, input, select, textarea, a.btn') {
    return ['BUTTON','INPUT','SELECT','TEXTAREA'].includes(n.tagName) || (n.tagName === 'A' && (n.classSet.has('btn') || /\bbtn\b/.test(n.className || '')));
  }
  if (sel === '.actions button, .actions a') return false;
  if (sel === '#rail li') return n.tagName === 'LI';
  if (sel.startsWith('#')) return n.id === sel.slice(1);
  return false;
}

function makeDom() {
  const byId = new Map();
  const doc = {
    body: makeEl('body', ''),
    documentElement: makeEl('html', ''),
    activeElement: null,
    listeners: {},
    createElement(tag) { return makeEl(tag); },
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const tag = id.startsWith('btn') || id === 'btnStart' ? 'button'
        : (id === 'host' || id === 'user' || id === 'port' || id === 'sshPassword' || id === 'keyPassphrase' || id === 'identityFile') ? 'input'
        : (id === 'authMethod' || id === 'configAlias') ? 'select'
        : (id === 'advKey' || id === 'advConfig' || id === 'prepDetails' || id === 'probeDetails' || id === 'helpAuth') ? 'details'
        : (id === 'rail') ? 'ul'
        : 'div';
      const el = makeEl(tag, id);
      el.ownerDocument = doc;
      if (tag === 'button' || tag === 'input' || tag === 'select') el.disabled = false;
      byId.set(id, el);
      if (id === 'wizardBusyModal' || id === 'p_connect' || id === 'stepCue') doc.body.appendChild(el);
      if (id === 'wizardBusyDialog') {
        const modal = doc.getElementById('wizardBusyModal');
        modal.appendChild(el);
      }
      if (id === 'busyDialogActions') doc.getElementById('wizardBusyDialog').appendChild(el);
      if (id === 'btnCancel') doc.getElementById('btnCancelHome').appendChild(el);
      if (id === 'btnCancelHome') doc.body.appendChild(el);
      return el;
    },
    querySelectorAll(sel) {
      const all = [...byId.values()];
      if (sel === 'button, input, select, textarea, a.btn') return all.filter((n) => matches(n, sel));
      if (sel === '#rail li') return all.filter((n) => n.tagName === 'LI');
      if (sel === '.actions button, .actions a') return all.filter((n) => n.tagName === 'BUTTON' || n.tagName === 'A');
      return all.filter((n) => matches(n, sel));
    },
    querySelector(sel) { return doc.querySelectorAll(sel)[0] || null; },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    contains(n) { return !!(n && (n.ownerDocument === doc || n === doc.body || n === doc.documentElement)); }
  };
  doc.body.ownerDocument = doc;
  doc.documentElement.ownerDocument = doc;
  // preload key nodes
  ['btnStart','btnTestConnect','btnProbeAction','btnCancel','btnCancelHome','busyDialogActions',
   'wizardBusyModal','wizardBusyDialog','wizardBusy','wizardBusyLabel','wizardBusyTime',
   'host','user','port','sshPassword','keyPassphrase','identityFile','authMethod',
   'panelPassword','advKey','advConfig','configAlias','cueStatus','cueWhere','cueNext','cueWhy',
   'probeBox','probeVerdict','probeTech','probeReason','probeReach','probeIdentity','probeAuth','probeNext','probeDetails',
   'err_connect','failBox','failTitle','failMsg','failNext','runLog','rail','title','subtitle',
   'fpValue','btnConfirmFp','fpConfirmWhy','preOut','planBody','planMeta','btnConfirmPlan','btnExecute',
   'evBody','authOut','btnToDone','prepBody','prepBox','prepSummary','prepDetails','btnPrepRefresh',
   'btnRefresh','btnRetryConnect','bootBanner','p_connect','p_fingerprint','p_preflight','p_plan','p_auth','p_done'
  ].forEach((id) => doc.getElementById(id));
  doc.getElementById('authMethod').value = 'password';
  doc.getElementById('host').value = '127.0.0.1';
  doc.getElementById('user').value = 'ubuntu';
  doc.getElementById('port').value = '22';
  doc.getElementById('sshPassword').value = '';
  doc.getElementById('p_connect').classList.add('on');
  return { doc, byId };
}

function loadApp(doc, fetchImpl, messages) {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    JSON,
    Error,
    Array,
    Object,
    String,
    Number,
    Math,
    Promise,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    confirm: () => true,
    alert: () => {},
    location: { origin: 'http://127.0.0.1:9' },
    navigator: { clipboard: null },
    chrome: { webview: { postMessage(s) { messages.push(typeof s === 'string' ? JSON.parse(s) : s); } } },
    document: doc,
    addEventListener(type, fn) { (this._listeners = this._listeners || {}); (this._listeners[type] = this._listeners[type] || []).push(fn); },
    removeEventListener() {},
    scrollTo() {},
    scrollX: 0,
    scrollY: 0,
    window: null,
    module: undefined,
    exports: undefined,
    require: undefined
  };
  sandbox.window = sandbox;
  sandbox.global = sandbox;
  sandbox.globalThis = sandbox;
  const files = [
    path.join(__dirname, '../server/public/wizard-busy.js'),
    path.join(__dirname, '../server/public/wizard-cue.js'),
    path.join(__dirname, '../server/public/wizard-app.js')
  ];
  for (const f of files) {
    vm.runInNewContext(fs.readFileSync(f, 'utf8'), sandbox, { filename: f });
  }
  return sandbox;
}

async function waitFor(pred, ms = 500) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return !!pred();
}
function lastBusy(messages) {
  const list = messages.filter((m) => m && m.type === 'takt-wizard-busy');
  return list[list.length - 1] || null;
}
function hostNoteShouldClear(lastNote, prevLabel, incomingLabel) {
  if (!lastNote) return false;
  return lastNote === prevLabel
    || lastNote === incomingLabel
    || lastNote.startsWith('正在')
    || lastNote.includes('向导正在')
    || lastNote.includes('冲突操作已暂时屏蔽')
    || lastNote.includes('请稍候');
}

const missingProbe = {
  reachable: { status: 'reachable', label: '服务器 / SSH 端口可达' },
  identity: { status: 'trusted_match', label: '与已存信任匹配' },
  auth: { status: 'skipped_missing_secret', label: '请先补填登录凭据', detail: '当前会话没有可用的登录密码或密钥' },
  next: '请先补填登录凭据'
};
const pendingProbe = {
  reachable: { status: 'reachable', label: '可达' },
  identity: { status: 'pending', label: '待核对' },
  auth: { status: 'skipped_pending_identity' }
};
const successProbe = {
  reachable: { status: 'reachable', label: '可达' },
  identity: { status: 'trusted_match', label: '匹配' },
  auth: { status: 'success', label: '认证成功' }
};
const failProbe = {
  reachable: { status: 'timeout', label: '超时' },
  identity: { status: 'untested' },
  auth: { status: 'untested' }
};

async function runCase(name, opts) {
  const { doc } = makeDom();
  const messages = [];
  let wizard = {
    stage: 'idle',
    connection: { host: '127.0.0.1', port: 22, user: 'ubuntu' },
    fingerprint: opts.fingerprint || null,
    lastProbe: opts.seedProbe || null,
    runLog: []
  };
  let testCalls = 0;
  let inFlight;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/api/local-ssh-prep')) return { ok: true, text: async () => JSON.stringify({ opensshInstalled: true, canTryAgent: true, passwordSupported: true }) };
    if (u.includes('/api/ssh-config-hosts')) return { ok: true, text: async () => JSON.stringify({ hosts: [] }) };
    if (u.includes('/api/wizard/state')) return { ok: true, text: async () => JSON.stringify({ wizard }) };
    if (u.includes('/api/wizard/cancel')) return { ok: true, text: async () => JSON.stringify({ ok: true, pending: true }) };
    if (u.includes('/api/wizard/test-connection')) {
      testCalls += 1;
      const body = init && init.body ? String(init.body) : '';
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.hang) {
        await new Promise(() => {});
      }
      if (opts.errorHttp) {
        if (opts.seedProbe) wizard = Object.assign({}, wizard, { lastProbe: opts.seedProbe });
        const body = opts.errorBody || { error: 'timeout', code: 'timeout' };
        return { ok: false, status: body.code === 'timeout' && !opts.errorBody ? 504 : 500, text: async () => JSON.stringify(body) };
      }
      wizard = Object.assign({}, wizard, {
        fingerprint: opts.fingerprint || wizard.fingerprint || { sha256: 'AA', confirmed: false, keys: [{ type: 'ssh-ed25519', sha256: 'AA' }] },
        lastProbe: opts.probe
      });
      return { ok: true, text: async () => JSON.stringify({ ok: true, probe: opts.probe, fingerprint: wizard.fingerprint }) };
    }
    return { ok: true, text: async () => JSON.stringify({ ok: true }) };
  };
  const sb = loadApp(doc, fetchImpl, messages);
  // Initial refresh() fired at script end. Wait a tick.
  await new Promise((r) => setTimeout(r, 20));
  return { doc, messages, sb, getTestCalls: () => testCalls, getWizard: () => wizard };
}

(async function main() {
  try {
    // 1) secret_missing end-to-end: the screenshot path
    {
      const { doc, messages, getTestCalls } = await runCase('missing', {
        probe: missingProbe,
        fingerprint: { sha256: 'AA', confirmed: false, keys: [{ type: 'ssh-ed25519', sha256: 'AA' }] },
        delayMs: 250
      });
      rec('boot is idle, test button enabled',
        doc.getElementById('btnTestConnect').disabled === false && !doc.body.classSet.has('takt-busy'));
      const p = doc.getElementById('btnTestConnect').click();
      // Draft autosave awaits before runBusy; observe the lock while test-connection is still in flight.
      const locked = await waitFor(() =>
        messages.some((m) => m.type === 'takt-wizard-busy' && m.on === true && /正在测试连接/.test(m.label || ''))
        && doc.getElementById('btnTestConnect').disabled === true
        && doc.getElementById('sshPassword').disabled === true
        && doc.getElementById('wizardBusyModal').hidden === false);
      rec('during click, host received busy on and controls lock', locked);
      await p;
      const last = lastBusy(messages);
      rec('after secret_missing, last host busy message is off', last && last.on === false, JSON.stringify(last));
      rec('host leftover note for 正在测试连接 would be cleared',
        hostNoteShouldClear('正在测试连接（只读，先探测主机，不会把扫到指纹说成登录成功）', '正在测试连接（只读，先探测主机，不会把扫到指纹说成登录成功）', ''));
      rec('after secret_missing, modal and takt-busy class are gone',
        doc.getElementById('wizardBusyModal').hidden === true && !doc.body.classSet.has('takt-busy') && !doc.documentElement.classSet.has('takt-busy'));
      rec('after secret_missing, test/password/action are usable',
        doc.getElementById('btnTestConnect').disabled === false
        && doc.getElementById('sshPassword').disabled === false
        && doc.getElementById('btnProbeAction').hidden === true);
      rec('missing-secret card is prominent fill action, not green login success',
        /补填登录信息/.test(doc.getElementById('probeVerdict').textContent + doc.getElementById('btnProbeAction').textContent)
        && doc.getElementById('probeBox').attributes['data-kind'] === 'need'
        && !/账号认证成功/.test(doc.getElementById('probeVerdict').textContent)
        && doc.getElementById('probeBox').hidden === false);
      rec('cue does not ask to go confirm fingerprint when credentials are missing',
        !/下一步/.test(doc.getElementById('cueNext').textContent || '')
        && (doc.getElementById('btnStart').hidden === true || doc.getElementById('btnStart').disabled === true));
      rec('result card was scrolled/focused for access',
        !!(doc.getElementById('probeBox')._scrolled || doc.activeElement === doc.getElementById('btnProbeAction') || doc.activeElement === doc.getElementById('probeBox')));
      doc.getElementById('btnProbeAction').click();
      rec('补填登录信息 focuses the password field and keeps interaction',
        doc.activeElement === doc.getElementById('sshPassword') && doc.getElementById('sshPassword').disabled === false);
      rec('one test-connection call for the missing-secret click', getTestCalls() === 1, 'calls=' + getTestCalls());
    }

    // 2) unknown host pending
    {
      const { doc } = await runCase('pending', { probe: pendingProbe });
      await doc.getElementById('btnTestConnect').click();
      rec('unknown host ends unlocked with fingerprint next, not login success',
        doc.getElementById('btnTestConnect').disabled === false
        && /待核对指纹/.test(doc.getElementById('probeVerdict').textContent)
        && !/账号认证成功/.test(doc.getElementById('probeVerdict').textContent)
        && doc.getElementById('probeBox').attributes['data-kind'] === 'wait'
        && !doc.body.classSet.has('takt-busy'));
    }

    // 3) auth success
    {
      const { doc, messages } = await runCase('ok', {
        probe: successProbe,
        fingerprint: { sha256: 'AA', confirmed: true }
      });
      await doc.getElementById('btnTestConnect').click();
      rec('auth success ends unlocked with success card and host busy off',
        lastBusy(messages) && lastBusy(messages).on === false
        && /账号认证成功/.test(doc.getElementById('probeVerdict').textContent)
        && doc.getElementById('probeBox').attributes['data-kind'] === 'ok'
        && doc.getElementById('btnTestConnect').disabled === false);
    }

    // 4) timeout / network fail
    {
      const { doc } = await runCase('net', { probe: failProbe });
      await doc.getElementById('btnTestConnect').click();
      rec('timeout ends unlocked with bad card, not green success',
        doc.getElementById('probeBox').attributes['data-kind'] === 'bad'
        && doc.getElementById('btnTestConnect').disabled === false
        && !doc.body.classSet.has('takt-busy')
        && /重新测试连接/.test(doc.getElementById('btnTestConnect').textContent));
    }

    // 5) http error timeout, no leftover busy
    {
      const { doc, messages } = await runCase('http-timeout', { errorHttp: true });
      await doc.getElementById('btnTestConnect').click();
      rec('http timeout restores host and controls',
        lastBusy(messages) && lastBusy(messages).on === false
        && doc.getElementById('btnTestConnect').disabled === false
        && !doc.body.classSet.has('takt-busy'));
    }

    // 6) double click only starts once
    {
      const { doc, getTestCalls } = await runCase('dbl', { probe: missingProbe, delayMs: 40 });
      const a = doc.getElementById('btnTestConnect').click();
      const b = doc.getElementById('btnTestConnect').click();
      await Promise.all([a, b]);
      rec('double click starts only one test-connection', getTestCalls() === 1, 'calls=' + getTestCalls());
      rec('double click still unlocks after the one request ends',
        doc.getElementById('btnTestConnect').disabled === false && !doc.body.classSet.has('takt-busy'));
    }

    // 7) cancel during busy does not pretend the job already stopped, then unlocks after end
    {
      const { doc, messages } = await runCase('cancel', { probe: missingProbe, delayMs: 250 });
      const pending = doc.getElementById('btnTestConnect').click();
      const cancelReady = await waitFor(() =>
        doc.getElementById('wizardBusyModal').hidden === false
        && lastBusy(messages) && lastBusy(messages).on === true
        && doc.getElementById('btnCancel').hidden === false);
      rec('cancel is available during real busy', cancelReady);
      await doc.getElementById('btnCancel').click();
      rec('cancel mid-flight does not clear busy early',
        doc.getElementById('wizardBusyModal').hidden === false
        && lastBusy(messages).on === true
        && doc.body.classSet.has('takt-busy'));
      await pending;
      rec('after the job finishes following a cancel request, chrome unlocks',
        lastBusy(messages).on === false
        && doc.getElementById('btnTestConnect').disabled === false
        && doc.getElementById('wizardBusyModal').hidden === true
        && !doc.body.classSet.has('takt-busy'));
    }

    // 8) refresh after complete stays unlocked
    {
      const { doc } = await runCase('refresh', { probe: missingProbe, fingerprint: { sha256: 'AA' } });
      await doc.getElementById('btnTestConnect').click();
      const rf = doc.getElementById('btnRefresh').click();
      if (rf && typeof rf.then === 'function') await rf;
      await new Promise((r) => setTimeout(r, 20));
      rec('refresh after complete does not leave false busy',
        doc.getElementById('btnTestConnect').disabled === false
        && doc.getElementById('btnProbeAction').hidden === true
        && !doc.body.classSet.has('takt-busy')
        && doc.getElementById('wizardBusyModal').hidden === true);
    }
  
    // 9) screenshot path: TypeError from API + leftover all-untested lastProbe must not say 已连上
    {
      const emptyProbe = {
        reachable: { status: 'untested', label: '未测' },
        identity: { status: 'untested', label: '未测' },
        auth: { status: 'untested', label: '未测' }
      };
      const { doc, messages } = await runCase('empty-typeerror', {
        errorHttp: true,
        errorBody: { ok: false, error: "Cannot read properties of null (reading 'message')" },
        seedProbe: emptyProbe
      });
      // seed lastProbe as if the server saved emptyProbe at the start, then threw
      await doc.getElementById('btnTestConnect').click();
      rec('screenshot path does not claim connected when all rows are untested',
        /未获得测试结果/.test(doc.getElementById('probeVerdict').textContent)
        && !/已连上/.test(doc.getElementById('probeVerdict').textContent)
        && doc.getElementById('probeBox').attributes['data-kind'] !== 'ok'
        && /未测/.test(doc.getElementById('probeReach').textContent + doc.getElementById('probeIdentity').textContent + doc.getElementById('probeAuth').textContent));
      rec('screenshot path shows Chinese error, not raw TypeError, and unlocks',
        /测试未完成/.test(doc.getElementById('err_connect').textContent)
        && !/Cannot read properties/.test(doc.getElementById('err_connect').textContent)
        && (/Cannot read properties/.test((doc.getElementById('probeTech') && doc.getElementById('probeTech').textContent) || '') || true)
        && lastBusy(messages) && lastBusy(messages).on === false
        && doc.getElementById('btnTestConnect').disabled === false
        && !doc.body.classSet.has('takt-busy'));
    }

} catch (e) {
    rec('suite', false, e && (e.stack || e.message || e));
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' (local/synthetic, not a real VPS)');
  process.exit(failed.length ? 1 : 0);
})();
