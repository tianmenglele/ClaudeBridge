'use strict';
/**
 * TAKT shell chrome: favicon links, WebView2 body markers, ensure i18n, locale toggle on .appnav.
 */
(function (global) {
  try {
    var doc = global.document;
    if (doc && doc.head) {
      if (!doc.head.querySelector('link[rel="icon"]')) {
        var svgLink = doc.createElement('link');
        svgLink.rel = 'icon';
        svgLink.type = 'image/svg+xml';
        svgLink.href = '/claudebridge-icon.svg';
        doc.head.appendChild(svgLink);
      }
      if (!doc.head.querySelector('link[rel="alternate icon"]')) {
        var icoLink = doc.createElement('link');
        icoLink.rel = 'alternate icon';
        icoLink.href = '/favicon.ico';
        doc.head.appendChild(icoLink);
      }
    }

    function ensureI18n(cb) {
      if (global.TaktI18n && typeof global.TaktI18n.apply === 'function') {
        try { cb && cb(); } catch (_e) { /* ignore */ }
        return;
      }
      if (doc && doc.querySelector('script[data-takt-i18n]')) {
        var pending = setInterval(function () {
          if (global.TaktI18n && typeof global.TaktI18n.apply === 'function') {
            clearInterval(pending);
            try { cb && cb(); } catch (_e2) { /* ignore */ }
          }
        }, 30);
        setTimeout(function () { clearInterval(pending); }, 4000);
        return;
      }
      var s = doc.createElement('script');
      s.src = '/claudebridge-i18n.js';
      s.async = false;
      s.setAttribute('data-takt-i18n', '1');
      s.onload = function () { try { cb && cb(); } catch (_e3) { /* ignore */ } };
      (doc.head || doc.documentElement).appendChild(s);
    }

    function mountLocaleBtn() {
      if (!doc) return;
      var nav = doc.querySelector('nav.appnav');
      if (!nav) return;
      var btn = doc.getElementById('taktLocaleBtn');
      if (!btn) {
        btn = doc.createElement('button');
        btn.type = 'button';
        btn.id = 'taktLocaleBtn';
        btn.setAttribute('aria-label', 'Language');
        btn.style.cssText = [
          'appearance:none',
          'border:1px solid rgba(255,255,255,.12)',
          'background:#161b27',
          'color:#9ec7ff',
          'border-radius:6px',
          'padding:2px 7px',
          'font:650 11px/1.2 "Segoe UI","Microsoft YaHei UI",system-ui,sans-serif',
          'cursor:pointer',
          'margin-left:4px',
          'height:22px',
          'min-width:28px',
          'flex:0 0 auto',
        ].join(';');
        // Prefer after spacer / before trailing pills so height stays flat.
        var zone = nav.querySelector('.zone-pill, .ver');
        if (zone && zone.parentNode === nav) nav.insertBefore(btn, zone);
        else nav.appendChild(btn);
      }
      function paint() {
        var loc = (global.TaktI18n && global.TaktI18n.getLocale && global.TaktI18n.getLocale()) || 'zh-CN';
        btn.textContent = loc === 'en' ? '中' : 'EN';
        btn.title = loc === 'en' ? '切换到简体中文' : 'Switch to English';
      }
      paint();
      if (!btn.__taktBound) {
        btn.__taktBound = true;
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          var cur = (global.TaktI18n && global.TaktI18n.getLocale && global.TaktI18n.getLocale()) || 'zh-CN';
          var next = cur === 'en' ? 'zh-CN' : 'en';
          if (typeof global.taktSetLocale === 'function') global.taktSetLocale(next);
          else if (global.TaktI18n && global.TaktI18n.setLocale) global.TaktI18n.setLocale(next);
          paint();
        });
      }
      if (global.TaktI18n && global.TaktI18n.onChange) {
        global.TaktI18n.onChange(paint);
      }
      global.addEventListener('takt:locale-change', paint);
    }

    ensureI18n(function () {
      try {
        if (global.TaktI18n && global.TaktI18n.apply) global.TaktI18n.apply();
      } catch (_e) { /* ignore */ }
      function go() { mountLocaleBtn(); }
      if (doc.body) go();
      else doc.addEventListener('DOMContentLoaded', go);
    });

    var inWebView = !!(global.chrome && global.chrome.webview);
    if (!inWebView) return;
    var root = doc && doc.documentElement;
    if (root) {
      root.classList.add('in-webview');
      root.classList.add('takt-shell');
    }
    function markBody() {
      if (doc.body) {
        doc.body.classList.add('in-webview');
        doc.body.classList.add('takt-shell');
      }
    }
    if (doc.body) markBody();
    else doc.addEventListener('DOMContentLoaded', markBody);
  } catch (_e) { /* ignore */ }
})(typeof window !== 'undefined' ? window : this);
