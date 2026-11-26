'use strict';
/**
 * Open primary workbench = CloudCLI (127.0.0.1:3001), AGPL isolated process.
 * DockTerm (TAKT index.html) is deep fallback only.
 */
(function (global) {
  // Desktop WebView: hide duplicate page .appnav (shell left nav is primary).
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
      if (!postHost('takt-open-workbench', { url: url, prefer: 'cloudcli' })) {
        try { global.open(url, '_blank', 'noopener'); } catch (_e) {}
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
        var isCli = !d.primary || String(d.primary).toLowerCase() === 'cloudcli';
        if (d.ok) {
          var msg = isCli
            ? ('已打开 CloudCLI 工作台（' + (url || 'http://127.0.0.1:3001/') + '）')
            : ('CloudCLI 暂不可用，已打开 DockTerm 兜底（' + url + '）');
          if (d.guide) msg += ' · ' + d.guide;
          noteWithUrl(msg, 'ok', url);
        } else {
          var errMsg = '打开工作台失败：' + (d.error || '请检查默认浏览器或 SSH 隧道');
          noteWithUrl(errMsg, 'err', url);
        }
        if (cur && typeof cur.resolve === 'function') cur.resolve(!!d.ok);
      });
    }
  } catch (_e) { /* ignore */ }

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
    var forceDockterm = !!opts.forceDockterm;
    setBusy(btn, true, forceDockterm ? '打开兜底…' : '正在启动工作台…');
    note(forceDockterm ? '正在打开 DockTerm 兜底页…' : '正在确保 CloudCLI（3001）就绪并唤醒系统浏览器…', 'info');

    // Desktop shell path: let MainForm call /api/cloudcli/ensure and launch system browser from interactive session.
    if (!forceDockterm && global.chrome && global.chrome.webview && typeof global.chrome.webview.postMessage === 'function') {
      clearPendingHost();
      return await new Promise(function (resolve) {
        var timer = setTimeout(function () {
          clearPendingHost();
          noteWithUrl('等待浏览器拉起超时；如未弹出窗口可点右侧重试或复制地址。', 'err', 'http://127.0.0.1:3001/');
          resolve(false);
        }, 20000);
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
    try {
      var res = await fetch('/api/cloudcli/ensure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({
          openBrowser: true,
          allowDocktermFallback: !!forceDockterm || !!opts.allowDocktermFallback,
        }),
      });
      var j = await res.json().catch(function () { return {}; });
      ok = !!(j && j.ok);
      url = (j && j.url) || '';
      guide = (j && (j.guide || j.authGuide)) || '';
      if (!ok) err = (j && j.error) || ('HTTP ' + res.status);
      else if (j.openError) {
        // ensure succeeded but browser open failed — try window.open
        err = j.openError;
        ok = false;
      } else if (j.primary === 'dockterm-fallback') {
        guide = guide || '已改用 DockTerm 兜底';
      } else if (j.needsSetup) {
        guide = guide || 'CloudCLI 首次使用：请在打开的页面创建账号（Create Account）。';
      }
    } catch (e) {
      err = e && e.message ? e.message : String(e);
    }

    if (!ok && url) {
      try {
        var w = global.open(url, '_blank', 'noopener');
        ok = !!w;
      } catch (_e2) {}
    }

    if (!ok && !forceDockterm && opts.allowDocktermFallback !== false) {
      // Last resort: open TAKT DockTerm explicitly as deep fallback.
      note('CloudCLI 未就绪，尝试 DockTerm 兜底…', 'info');
      setBusy(btn, true, '打开兜底…');
      return taktOpenWorkbench({ button: btn, forceDockterm: true, allowDocktermFallback: true });
    }

    setBusy(btn, false);
    if (ok) {
      var msg = '已打开 CloudCLI 工作台（' + (url || 'http://127.0.0.1:3001/') + '）';
      if (guide) msg += ' · ' + guide;
      noteWithUrl(msg, 'ok', url || 'http://127.0.0.1:3001/');
    } else {
      noteWithUrl('打开失败：' + (err || '未知错误') + (url ? '' : '。请检查 3001 / SSH 隧道。'), 'err', url);
    }
    return ok;
  }

  global.taktOpenWorkbench = taktOpenWorkbench;
  global.document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-open-workbench]') : null;
    if (!t) return;
    e.preventDefault();
    e.stopPropagation();
    taktOpenWorkbench({
      button: t.tagName === 'BUTTON' ? t : t.querySelector('button') || t,
      allowDocktermFallback: t.getAttribute('data-allow-dockterm') === '1',
    });
  });
})(typeof window !== 'undefined' ? window : globalThis);
