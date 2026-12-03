'use strict';
/**
 * Open primary workbench = CloudCLI (127.0.0.1:3001), AGPL isolated process.
 * No DockTerm fallback — failures show structured Chinese diagnostics only.
 */
(function (global) {
  try {
    if (global.chrome && global.chrome.webview) {
      var root = global.document.documentElement;
      if (root) {
        root.classList.add('in-webview');
        root.classList.add('takt-shell');
      }
      function markBody() {
        if (global.document.body) {
          global.document.body.classList.add('in-webview');
          global.document.body.classList.add('takt-shell');
        }
      }
      if (global.document.body) markBody();
      else global.document.addEventListener('DOMContentLoaded', markBody);
    }
  } catch (_e) { /* ignore */ }

  function setBusy(el, on, text) {
    if (!el) return;
    if (on) {
      el.dataset._prevText = el.textContent || '';
      el.disabled = true;
      if (text) el.textContent = text;
    } else {
      el.disabled = false;
      if (el.dataset._prevText) el.textContent = el.dataset._prevText;
    }
  }

  function note(msg, kind) {
    var el = global.document.getElementById('launchNote');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    el.className = 'hint' + (kind ? (' ' + kind) : '');
    el.style.color = kind === 'err' ? '#ff8e8e' : kind === 'ok' ? '#8fd99f' : '#9ec7ff';
  }

  var pendingHostLaunch = null;

  function clearPendingHost() {
    if (!pendingHostLaunch) return;
    if (pendingHostLaunch.timer) clearTimeout(pendingHostLaunch.timer);
    if (pendingHostLaunch.btn) setBusy(pendingHostLaunch.btn, false);
    pendingHostLaunch = null;
  }

  function renderLaunchActions(el, url) {
    if (!el || !url) return;
    var reopenBtn = global.document.createElement('button');
    reopenBtn.type = 'button';
    reopenBtn.className = 'subtle';
    reopenBtn.style.cssText = 'margin-left:8px;padding:2px 8px;font-size:11px';
    reopenBtn.textContent = '重新唤起';
    reopenBtn.onclick = function () {
      var safe = isExternalCloudCliUrl(url) ? url : 'http://127.0.0.1:3001/';
      if (!postHost('takt-open-workbench', { url: safe, prefer: 'cloudcli' })) {
        try { global.open(safe, '_blank', 'noopener'); } catch (_e) {}
      }
    };

    var copyBtn = global.document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'subtle';
    copyBtn.style.cssText = 'margin-left:5px;padding:2px 8px;font-size:11px';
    copyBtn.textContent = '复制地址';
    copyBtn.onclick = async function () {
      try {
        if (global.navigator && global.navigator.clipboard && global.navigator.clipboard.writeText) {
          await global.navigator.clipboard.writeText(url);
          copyBtn.textContent = '已复制';
          setTimeout(function () { copyBtn.textContent = '复制地址'; }, 1400);
          return;
        }
      } catch (_e) {}
      copyBtn.textContent = url;
    };

    el.appendChild(reopenBtn);
    el.appendChild(copyBtn);
  }

  function noteWithUrl(msg, kind, url) {
    var el = global.document.getElementById('launchNote');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    el.className = 'hint' + (kind ? (' ' + kind) : '');
    el.style.color = kind === 'err' ? '#ff8e8e' : kind === 'ok' ? '#8fd99f' : '#9ec7ff';
    if (url && msg) renderLaunchActions(el, url);
  }

  try {
    if (global.chrome && global.chrome.webview && typeof global.chrome.webview.addEventListener === 'function') {
      global.chrome.webview.addEventListener('message', function (ev) {
        var d = ev && ev.data;
        if (typeof d === 'string') {
          try { d = JSON.parse(d); } catch (_e) { return; }
        }
        if (!d || d.type !== 'takt-open-workbench-result') return;
        var cur = pendingHostLaunch;
        clearPendingHost();
        var url = d.url || '';
        if (d.ok) {
          var msg = '已打开 CloudCLI 工作台（' + (url || 'http://127.0.0.1:3001/') + '）';
          if (d.guide) msg += ' · ' + d.guide;
          noteWithUrl(msg, 'ok', url);
        } else {
          var errMsg = '打开工作台失败：' + (d.error || d.reason || '请检查 SSH 隧道与 CloudCLI');
          if (d.errorCode) errMsg = '[' + d.errorCode + '] ' + errMsg;
          noteWithUrl(errMsg, 'err', url || '');
        }
        if (cur && typeof cur.resolve === 'function') cur.resolve(!!d.ok);
      });
    }
  } catch (_e) { /* ignore */ }

  var WORKBENCH_URL = 'http://127.0.0.1:3001/';

  function isExternalCloudCliUrl(url) {
    try {
      var u = new URL(String(url || ''), WORKBENCH_URL);
      var host = String(u.hostname || '').toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost') return false;
      var port = u.port || (u.protocol === 'https:' ? '443' : '80');
      return port === '3001';
    } catch (_e) {
      return false;
    }
  }

  function postHost(type, payload) {
    try {
      if (global.chrome && global.chrome.webview && typeof global.chrome.webview.postMessage === 'function') {
        global.chrome.webview.postMessage(JSON.stringify(Object.assign({ type: type, source: 'takt-open-workbench' }, payload || {})));
        return true;
      }
    } catch (_e) {}
    return false;
  }

  async function taktOpenWorkbench(opts) {
    opts = opts || {};
    var origin = String(global.location && global.location.origin ? global.location.origin : 'http://127.0.0.1:3080').replace(/\/$/, '');
    var btn = opts.button || null;
    setBusy(btn, true, '正在启动工作台…');
    note('正在确保 CloudCLI（3001）就绪…', 'info');

    if (global.chrome && global.chrome.webview && typeof global.chrome.webview.postMessage === 'function') {
      clearPendingHost();
      return await new Promise(function (resolve) {
        var timer = setTimeout(function () {
          clearPendingHost();
          note('等待桌面壳拉起超时；请在云桥台窗口查看报错并重试。', 'err');
          resolve(false);
        }, 65000);
        pendingHostLaunch = { btn: btn, timer: timer, resolve: resolve };
        if (!postHost('takt-open-workbench', { prefer: 'cloudcli' })) {
          clearTimeout(timer);
          pendingHostLaunch = null;
          setBusy(btn, false);
          resolve(false);
        }
      });
    }

    var ok = false;
    var err = '';
    var url = '';
    var guide = '';
    var errorCode = '';
    try {
      var res = await fetch('/api/cloudcli/ensure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ openBrowser: true }),
      });
      var j = await res.json().catch(function () { return {}; });
      ok = !!(j && j.ok);
      url = (j && j.url) || '';
      guide = (j && (j.guide || j.authGuide)) || '';
      errorCode = (j && j.errorCode) || '';
      if (!ok) {
        err = (j && (j.reason || j.error)) || ('HTTP ' + res.status);
        if (Array.isArray(j.fixSteps) && j.fixSteps.length) {
          err += ' · ' + j.fixSteps.slice(0, 2).join('；');
        }
      } else if (j.openError) {
        err = j.openError;
        ok = false;
      } else if (j.needsSetup) {
        guide = guide || 'CloudCLI 首次使用：请在打开的页面创建账号（Create Account）。';
      }
    } catch (e) {
      err = e && e.message ? e.message : String(e);
    }

    if (url && !isExternalCloudCliUrl(url)) {
      ok = false;
      err = '已拒绝打开非工作台地址。请使用系统外置浏览器访问 http://127.0.0.1:3001/ ，不要打开 :3080。';
      url = '';
    } else if (!ok && url && isExternalCloudCliUrl(url)) {
      try {
        var w = global.open(url, '_blank', 'noopener');
        ok = !!w;
      } catch (_e2) {}
    }

    setBusy(btn, false);
    if (ok) {
      var msg = '已打开 CloudCLI 工作台（' + (url || 'http://127.0.0.1:3001/') + '）';
      if (guide) msg += ' · ' + guide;
      noteWithUrl(msg, 'ok', url || 'http://127.0.0.1:3001/');
    } else {
      noteWithUrl((errorCode ? '[' + errorCode + '] ' : '') + '打开失败：' + (err || '未知错误'), 'err', '');
    }
    return ok;
  }

  function tr(zh, en) {
    try {
      if (global.TaktI18n && typeof global.TaktI18n.t === 'function') return global.TaktI18n.t(zh, en);
    } catch (_e) {}
    return zh;
  }

  function fridayNote(msg, kind, key, detail) {
    var el = null;
    try { el = global.document.getElementById('fridayActionNote'); } catch (_e0) { el = null; }
    if (!el) {
      try { el = global.document.getElementById('launchNote'); } catch (_e1) { el = null; }
    }
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
    if (el.id === 'fridayActionNote') el.className = 'hint wb-note ' + (kind || 'info');
    else el.className = 'hint' + (kind ? (' ' + kind) : '');
    el.style.color = kind === 'err' ? '#ff8e8e' : kind === 'ok' ? '#8fd99f' : '#9ec7ff';
    try {
      if (el.id === 'fridayActionNote') {
        el.dataset.fridayNoteKey = key || '';
        el.dataset.fridayNoteDetail = detail || '';
      }
    } catch (_e2) {}
  }

  function fridayNotInstalled(j) {
    if (!j || typeof j !== 'object') return false;
    if (j.installed === false) return true;
    if (j.local && j.local.installed === false) return true;
    if (j.status && j.status.local && j.status.local.installed === false) return true;
    var err = String(j.error || j.reason || j.message || '');
    return /未安装|未找到|not installed|ENOENT/i.test(err);
  }

  async function taktOpenFriday(opts) {
    opts = opts || {};
    var origin = String(global.location && global.location.origin ? global.location.origin : 'http://127.0.0.1:3080').replace(/\/$/, '');
    var btn = opts.button || null;
    var mode = opts.mode || (btn && btn.getAttribute && btn.getAttribute('data-friday-open-mode')) || '';
    if (mode !== 'desktop' && mode !== 'browser') mode = '';
    if (!opts.quiet) setBusy(btn, true, tr('正在打开 Friday…', 'Opening Friday…'));
    var ok = false;
    var missing = false;
    var notInstalled = false;
    var err = '';
    try {
      var res = await fetch('/api/friday/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify(mode ? { mode: mode } : {}),
      });
      var j = await res.json().catch(function () { return {}; });
      if (res.status === 404) {
        missing = true;
        err = 'HTTP 404';
      } else if (fridayNotInstalled(j)) {
        notInstalled = true;
      } else if (!res.ok || (j && j.ok === false)) {
        err = (j && (j.error || j.reason || j.message)) || ('HTTP ' + res.status);
      } else {
        ok = true;
      }
    } catch (e) {
      err = e && e.message ? e.message : String(e);
      missing = true;
    }
    if (!opts.quiet) setBusy(btn, false);
    if (ok) {
      fridayNote(tr('已请求打开 Friday。', 'Asked to open Friday.'), 'ok', 'friday.note.opened', '');
    } else if (notInstalled) {
      fridayNote(
        tr('未检测到本机 Friday 桌面端，无法打开。', 'Local Friday desktop app was not found, so it cannot be opened.'),
        'err',
        'friday.note.notInstalled',
        ''
      );
    } else if (missing) {
      fridayNote(
        tr('Friday 接口暂不可用，CloudCLI 不受影响。', 'Friday API is unavailable. CloudCLI is unaffected.'),
        'info',
        'friday.err.unavailable',
        ''
      );
    } else {
      fridayNote(
        tr('操作失败：', 'Action failed: ') + (err || ''),
        'err',
        'friday.err.action',
        err || ''
      );
    }
    return ok;
  }

  global.taktOpenWorkbench = taktOpenWorkbench;
  global.isExternalCloudCliUrl = isExternalCloudCliUrl;
  global.taktOpenFriday = taktOpenFriday;

  // home.html #btnLaunchWorkbench[data-open-workbench] and other launch buttons
  try {
    if (global.document && typeof global.document.addEventListener === 'function') {
      global.document.addEventListener('click', function (ev) {
        var t = ev && ev.target;
        if (!t || !t.closest) return;
        var btn = t.closest('[data-open-workbench]');
        if (!btn) return;
        ev.preventDefault();
        taktOpenWorkbench({ button: btn });
      }, true);
    }
  } catch (_e) { /* ignore */ }

  try {
    if (global.document && typeof global.document.addEventListener === 'function') {
      global.document.addEventListener('click', function (ev) {
        var t = ev && ev.target;
        if (!t || !t.closest) return;
        var btn = t.closest('[data-open-friday]');
        if (!btn) return;
        ev.preventDefault();
        var mode = btn.getAttribute('data-friday-open-mode') || '';
        taktOpenFriday({ button: btn, mode: mode });
      }, true);
    }
  } catch (_e2) { /* ignore */ }
})(typeof window !== 'undefined' ? window : globalThis);
