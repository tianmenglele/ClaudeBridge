/* TAKT CloudCLI local media — minimal inline preview, 100% loopback. */
(function () {
  'use strict';
  if (window.__TAKT_LOCAL_MEDIA_MOUNTED__) return;
  window.__TAKT_LOCAL_MEDIA_MOUNTED__ = true;

  var API = '/__takt_local_media__';
  var LOCALE_KEY = 'claudebridge.widget.locale';
  var ALT_LOCALE_KEY = 'claudebridge.locale';
  var EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|wav|ogg|flac|m4a|aac|mp4|webm|mov|mkv|html?|md|pdf)\b/i;
  var PATH_RE = /(?:^|[\s`"'([])(\/(?:workspace|extra\/[^/\s`"'\]\)]+|chats)\/[^\s`"'<>\]\)]+|\/workspace[^\s`"'<>\]\)]*|(?:[A-Za-z]:)?(?:\/|\\)?(?:[\w.\-]+[\\/])+[\w.\-]+\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|wav|ogg|flac|m4a|aac|mp4|webm|mov|mkv|html?|md|pdf))/gi;
  var metaCache = Object.create(null);
  var scannedText = new WeakMap();
  var SCAN_SELECTOR = 'code, pre, p, li, td, th, blockquote, h1, h2, h3, h4';
  var debounceTimer = null;

  /** Inline media size bounds — always keep aspect ratio (never stretch). */
  var MEDIA_LIMITS = {
    image: { maxW: 480, maxH: 320, minLongSide: 140, maxUpscale: 4 },
    video: { maxW: 520, maxH: 320, minW: 240, minH: 150 },
    audio: { width: 340, minW: 240, height: 38 },
    html: { maxW: 640, minW: 280, height: 340 },
    pdf: { maxW: 640, minW: 280, height: 380 },
    md: { maxW: 640, minW: 260, minH: 72, maxH: 340 },
  };

  function normalizeLocale(raw) {
    var x = String(raw == null ? '' : raw).trim();
    if (x === 'en' || /^en([-_]|$)/i.test(x)) return 'en';
    return 'zh-CN';
  }
  function readLocale() {
    try {
      var a = localStorage.getItem(LOCALE_KEY) || localStorage.getItem(ALT_LOCALE_KEY);
      if (a) return normalizeLocale(a);
    } catch (e) { /* ignore */ }
    return 'zh-CN';
  }
  function tt(zh, en) { return readLocale() === 'en' ? en : zh; }

  function ensureStyles() {
    if (document.getElementById('takt-local-media-css')) return;
    var css = document.createElement('style');
    css.id = 'takt-local-media-css';
    css.textContent = [
      '.takt-media-strip{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px;margin-top:8px;padding:0;border:none;background:transparent;max-width:100%}',
      '.takt-media-card{display:flex;flex-direction:column;align-items:flex-start;margin:0;padding:0;border:none;background:transparent;font:12.5px/1.45 ui-sans-serif,system-ui,sans-serif;color:inherit;max-width:100%}',
      '.takt-media-card[data-kind="image"]{flex:0 0 auto;width:auto}',
      '.takt-media-card:not([data-kind="image"]){flex:1 1 100%;width:100%}',
      '.takt-media-card img.takt-img{display:block;width:auto;height:auto;max-width:100%;max-height:' + MEDIA_LIMITS.image.maxH + 'px;border-radius:10px;cursor:zoom-in;object-fit:contain;background:transparent}',
      '.takt-media-card img.takt-img.takt-pixel{image-rendering:pixelated;image-rendering:crisp-edges}',
      '.takt-media-card video.takt-vid{display:block;max-width:min(100%,520px);max-height:320px;min-width:240px;width:auto;height:auto;border-radius:10px;background:#000}',
      '.takt-media-card audio.takt-aud{display:block;min-width:240px;width:340px;max-width:100%;height:38px}',
      '.takt-media-wrap{position:relative;display:block;width:min(100%,640px);min-width:280px;max-width:100%;box-sizing:border-box}',
      '.takt-media-wrap iframe.takt-frame{display:block;width:100%;border:none;border-radius:10px}',
      '.takt-media-wrap iframe.takt-html{height:340px;background:#fff}',
      '.takt-media-wrap iframe.takt-pdf{height:380px;background:#111}',
      '.takt-md-wrap{position:relative;display:block;width:min(100%,640px);min-width:260px;max-width:100%;box-sizing:border-box}',
      '.takt-media-card .takt-md{padding:12px 14px;border-radius:10px;background:rgba(255,255,255,.03);min-height:72px;max-height:340px;overflow:auto;color:inherit;box-sizing:border-box}',
      '.takt-media-card .takt-md h1,.takt-media-card .takt-md h2,.takt-media-card .takt-md h3{margin:8px 0 4px;font-size:14px;color:inherit}',
      '.takt-media-card .takt-md p{margin:4px 0}',
      '.takt-media-card .takt-md ul,.takt-media-card .takt-md ol{margin:4px 0;padding-left:20px}',
      '.takt-media-card .takt-md pre{background:rgba(127,127,127,.14);padding:8px;border-radius:6px;overflow:auto}',
      '.takt-media-card .takt-md code{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}',
      '.takt-media-card .takt-md table{border-collapse:collapse;width:100%}',
      '.takt-media-card .takt-md th,.takt-media-card .takt-md td{border:1px solid rgba(127,127,127,.25);padding:4px 6px}',
      '.takt-hover-btn{position:absolute;top:8px;right:8px;z-index:2;width:28px;height:28px;border:none;border-radius:8px;padding:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.45);color:#fff;opacity:0;pointer-events:none;cursor:pointer;transition:opacity .15s ease;backdrop-filter:blur(6px)}',
      '.takt-media-wrap:hover > .takt-hover-btn,.takt-md-wrap:hover > .takt-hover-btn{opacity:1;pointer-events:auto}',
      '.takt-hover-btn:hover{background:rgba(0,0,0,.65)}',
      '.takt-hover-btn svg{width:14px;height:14px;display:block}',
      '.takt-media-lightbox{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.88);display:flex;overflow:auto;box-sizing:border-box;padding:16px;cursor:zoom-out}',
      '.takt-media-lightbox img{margin:auto;display:block;max-width:min(96vw,1400px);max-height:92vh;border-radius:8px;cursor:zoom-in;object-fit:contain}',
      '.takt-media-lightbox img.takt-lb-native{max-width:none;max-height:none;cursor:zoom-out}',
      '.takt-media-lightbox .takt-lb-md{margin:auto;max-width:min(860px,94vw);max-height:90vh;overflow:auto;padding:20px 24px;border-radius:12px;background:#12151c;color:#d7deea;cursor:default;font:14px/1.55 ui-sans-serif,system-ui,sans-serif}',
      '.takt-media-lightbox .takt-lb-md h1,.takt-media-lightbox .takt-lb-md h2,.takt-media-lightbox .takt-lb-md h3{margin:12px 0 6px;color:#e8eef8}',
      '.takt-media-lightbox .takt-lb-md pre{background:#0a0c12;padding:10px;border-radius:6px;overflow:auto}',
      '.takt-media-lightbox .takt-lb-md code{font-family:ui-monospace,Consolas,monospace}',
      '.takt-media-lightbox .takt-lb-md table{border-collapse:collapse;width:100%}',
      '.takt-media-lightbox .takt-lb-md th,.takt-media-lightbox .takt-lb-md td{border:1px solid rgba(255,255,255,.12);padding:4px 6px}',
      '.takt-lb-close{position:fixed;top:calc(10px + env(safe-area-inset-top,0px));right:calc(10px + env(safe-area-inset-right,0px));z-index:2147483647;width:44px;height:44px;border:none;border-radius:22px;padding:0;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.55);color:#fff;font:400 28px/1 ui-sans-serif,system-ui,sans-serif;cursor:pointer;-webkit-tap-highlight-color:transparent;touch-action:manipulation;backdrop-filter:blur(6px)}',
      '.takt-lb-close:hover,.takt-lb-close:focus-visible{background:rgba(0,0,0,.8)}',
      // Touch / narrow screens: no hover, so corner buttons stay faintly visible and tappable; never overflow the viewport.
      '@media (hover: none), (max-width: 640px){' +
        '.takt-hover-btn{opacity:.55;pointer-events:auto;width:34px;height:34px}' +
        '.takt-media-strip,.takt-media-card{max-width:100%!important;min-width:0!important}' +
        '.takt-media-card img.takt-img,.takt-media-card video.takt-vid,.takt-media-card audio.takt-aud,.takt-media-wrap,.takt-md-wrap{max-width:100%!important;min-width:0!important}' +
        '.takt-media-card audio.takt-aud{width:100%!important}' +
        '.takt-media-wrap,.takt-md-wrap{width:100%!important}' +
        '.takt-media-wrap iframe.takt-html,.takt-media-wrap iframe.takt-pdf{height:min(60vh,380px)}' +
        '.takt-media-lightbox{padding:8px}' +
        '.takt-media-lightbox img{max-width:100%;max-height:calc(100vh - 16px)}' +
        '.takt-media-lightbox .takt-lb-md{max-width:100%;max-height:calc(100vh - 72px);padding:16px;margin-top:56px}' +
      '}',
    ].join('');
    document.documentElement.appendChild(css);
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderMarkdownSafe(md) {
    var text = String(md || '').replace(/\r\n/g, '\n');
    var lines = text.split('\n');
    var html = [];
    var inCode = false;
    var inUl = false;
    var inOl = false;
    var inTable = false;
    function closeLists() {
      if (inUl) { html.push('</ul>'); inUl = false; }
      if (inOl) { html.push('</ol>'); inOl = false; }
    }
    function closeTable() {
      if (inTable) { html.push('</tbody></table>'); inTable = false; }
    }
    function inlineFmt(s) {
      var t = escapeHtml(s);
      t = t.replace(/`([^`]+)`/g, '<code>$1</code>');
      t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      t = t.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      return t;
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (/^```/.test(line)) {
        closeLists(); closeTable();
        if (inCode) { html.push('</code></pre>'); inCode = false; }
        else { html.push('<pre><code>'); inCode = true; }
        continue;
      }
      if (inCode) { html.push(escapeHtml(line) + '\n'); continue; }
      if (/^\s*\|/.test(line) && line.indexOf('|') !== line.lastIndexOf('|')) {
        closeLists();
        var cells = line.split('|').slice(1, -1);
        if (/^\s*\|?\s*:?-{3,}/.test(line)) continue;
        if (!inTable) { html.push('<table><tbody>'); inTable = true; }
        html.push('<tr>' + cells.map(function (c) { return '<td>' + inlineFmt(c.trim()) + '</td>'; }).join('') + '</tr>');
        continue;
      }
      closeTable();
      var hm = /^(#{1,3})\s+(.+)$/.exec(line);
      if (hm) {
        closeLists();
        html.push('<h' + hm[1].length + '>' + inlineFmt(hm[2]) + '</h' + hm[1].length + '>');
        continue;
      }
      var ul = /^\s*[-*]\s+(.+)$/.exec(line);
      if (ul) {
        closeTable();
        if (inOl) { html.push('</ol>'); inOl = false; }
        if (!inUl) { html.push('<ul>'); inUl = true; }
        html.push('<li>' + inlineFmt(ul[1]) + '</li>');
        continue;
      }
      var ol = /^\s*\d+\.\s+(.+)$/.exec(line);
      if (ol) {
        closeTable();
        if (inUl) { html.push('</ul>'); inUl = false; }
        if (!inOl) { html.push('<ol>'); inOl = true; }
        html.push('<li>' + inlineFmt(ol[1]) + '</li>');
        continue;
      }
      closeLists();
      if (!line.trim()) continue;
      html.push('<p>' + inlineFmt(line) + '</p>');
    }
    closeLists(); closeTable();
    if (inCode) html.push('</code></pre>');
    return html.join('');
  }

  function normalizePathCandidate(raw) {
    var s = String(raw || '').trim().replace(/^[`"'(\[]+|[`"')\]]+$/g, '');
    s = s.replace(/[.,;:!?)]+$/g, '');
    if (!EXT_RE.test(s)) return '';
    if (s.indexOf('..') >= 0 || /\.ssh(\/|\\|$)/i.test(s)) return '';
    return s;
  }

  function collectPathsFromText(text) {
    var out = [];
    var seen = Object.create(null);
    var t = String(text || '');
    PATH_RE.lastIndex = 0;
    var m;
    while ((m = PATH_RE.exec(t))) {
      var p = normalizePathCandidate(m[1] || m[0]);
      if (!p || seen[p]) continue;
      seen[p] = 1;
      out.push(p);
    }
    var tick = /`([^`\n]{3,220})`/g;
    while ((m = tick.exec(t))) {
      var p2 = normalizePathCandidate(m[1]);
      if (!p2 || seen[p2] || !EXT_RE.test(p2)) continue;
      seen[p2] = 1;
      out.push(p2);
    }
    return out;
  }

  function mediaUrl(p, mode) {
    return API + '?mode=' + encodeURIComponent(mode || 'meta') + '&path=' + encodeURIComponent(p);
  }

  function delay(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  /**
   * 401/403 mean media cookie not ready yet (login in flight / JWT cache).
   * Never treat them as "file missing" for the 15s negative cache — retry once after ~500ms.
   */
  function fetchMeta(p) {
    if (metaCache[p]) return metaCache[p];
    function once(attempt) {
      return fetch(mediaUrl(p, 'meta'), { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) {
          if (r.status === 401 || r.status === 403) {
            if (attempt < 1) {
              return delay(500).then(function () { return once(attempt + 1); });
            }
            return { exists: false, authDenied: true };
          }
          return r.json().catch(function () { return { exists: false }; });
        })
        .then(function (j) { return j && typeof j === 'object' ? j : { exists: false }; })
        .catch(function () { return { exists: false }; });
    }
    metaCache[p] = once(0).then(function (j) {
      if (j && j.authDenied) {
        // Leave slot empty so a later auth success can refetch immediately.
        delete metaCache[p];
        return j;
      }
      if (!j.exists) setTimeout(function () { delete metaCache[p]; }, 15000);
      return j;
    });
    return metaCache[p];
  }

  function hookAuthRescan() {
    if (window.__TAKT_MEDIA_AUTH_HOOK__) return;
    window.__TAKT_MEDIA_AUTH_HOOK__ = true;
    var orig = window.fetch;
    if (typeof orig !== 'function') return;
    window.fetch = function () {
      var args = arguments;
      return orig.apply(this, args).then(function (r) {
        try {
          var u = '';
          if (typeof args[0] === 'string') u = args[0];
          else if (args[0] && args[0].url) u = String(args[0].url);
          if (r && r.ok && /\/api\/(?:user|projects|auth\/status)(?:\?|$)/i.test(u)) {
            setTimeout(function () { scheduleScan(); }, 250);
          }
        } catch (e) { /* ignore */ }
        return r;
      });
    };
  }

  function openIconSvg() {
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3h7v7"/><path d="M10 14L21 3"/><path d="M21 14v7H3V3h7"/></svg>';
  }

  function makeHoverOpen(href, title) {
    var btn = document.createElement('a');
    btn.className = 'takt-hover-btn';
    btn.href = href;
    btn.target = '_blank';
    btn.rel = 'noopener noreferrer';
    btn.title = title || tt('新标签打开', 'Open in tab');
    btn.setAttribute('aria-label', btn.title);
    btn.innerHTML = openIconSvg();
    btn.addEventListener('click', function (ev) { ev.stopPropagation(); });
    return btn;
  }

  /** Touch-friendly × for lightboxes (phones have no Esc key). */
  function makeLightboxClose(close) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'takt-lb-close';
    btn.title = tt('关闭', 'Close');
    btn.setAttribute('aria-label', btn.title);
    btn.textContent = '\u00d7';
    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      close();
    });
    return btn;
  }

  function openImageLightbox(src, name) {
    ensureStyles();
    var box = document.createElement('div');
    box.className = 'takt-media-lightbox';
    var img = document.createElement('img');
    img.src = src;
    img.alt = name || 'preview';
    img.title = name || '';
    var native = false;
    function close() {
      try { document.removeEventListener('keydown', onKey); } catch (e) { /* */ }
      if (box.parentNode) box.parentNode.removeChild(box);
    }
    function onKey(ev) { if (ev.key === 'Escape') close(); }
    img.addEventListener('click', function (ev) {
      ev.stopPropagation();
      native = !native;
      if (native) img.classList.add('takt-lb-native');
      else img.classList.remove('takt-lb-native');
    });
    box.addEventListener('click', function (ev) {
      if (ev.target === box) close();
    });
    document.addEventListener('keydown', onKey);
    box.appendChild(img);
    box.appendChild(makeLightboxClose(close));
    document.body.appendChild(box);
  }

  function openMarkdownLightbox(html) {
    ensureStyles();
    var box = document.createElement('div');
    box.className = 'takt-media-lightbox';
    var panel = document.createElement('div');
    panel.className = 'takt-lb-md';
    panel.innerHTML = html;
    function close() {
      try { document.removeEventListener('keydown', onKey); } catch (e) { /* */ }
      if (box.parentNode) box.parentNode.removeChild(box);
    }
    function onKey(ev) { if (ev.key === 'Escape') close(); }
    panel.addEventListener('click', function (ev) { ev.stopPropagation(); });
    box.addEventListener('click', function (ev) {
      if (ev.target === box) close();
    });
    document.addEventListener('keydown', onKey);
    box.appendChild(panel);
    box.appendChild(makeLightboxClose(close));
    document.body.appendChild(box);
  }

  function fitImageEl(img) {
    var lim = MEDIA_LIMITS.image;
    var nw = img.naturalWidth || 0;
    var nh = img.naturalHeight || 0;
    if (!nw || !nh) return;
    var scale = 1;
    if (nw > lim.maxW || nh > lim.maxH) {
      scale = Math.min(lim.maxW / nw, lim.maxH / nh);
    } else if (Math.max(nw, nh) < lim.minLongSide) {
      scale = Math.min(
        lim.minLongSide / Math.max(nw, nh),
        lim.maxUpscale,
        lim.maxW / nw,
        lim.maxH / nh
      );
    }
    img.style.width = Math.round(nw * scale) + 'px';
    img.style.height = 'auto';
    img.style.maxWidth = '100%';
    if (Math.max(nw, nh) <= 96 && scale >= 2) img.classList.add('takt-pixel');
    else img.classList.remove('takt-pixel');
  }

  function fitVideoEl(video) {
    var lim = MEDIA_LIMITS.video;
    var vw = video.videoWidth || 0;
    var vh = video.videoHeight || 0;
    if (!vw || !vh) return;
    var scale = 1;
    if (vw > lim.maxW || vh > lim.maxH) {
      scale = Math.min(lim.maxW / vw, lim.maxH / vh);
    } else if (vw < lim.minW || vh < lim.minH) {
      scale = Math.max(lim.minW / vw, lim.minH / vh);
      scale = Math.min(scale, lim.maxW / vw, lim.maxH / vh);
    }
    var w = Math.round(vw * scale);
    video.style.width = w + 'px';
    video.style.height = 'auto';
    video.style.maxWidth = '100%';
    video.style.minWidth = Math.min(lim.minW, w) + 'px';
  }

  function findMessageScope(node) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    var start = el;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.classList && el.classList.contains('takt-media-strip')) {
        el = el.parentElement;
        continue;
      }
      var cls = typeof el.className === 'string' ? el.className : '';
      if (/message|bubble|prose|markdown|assistant|user-content/i.test(cls) ||
          (el.getAttribute && /message/i.test(el.getAttribute('data-testid') || ''))) {
        return el;
      }
      el = el.parentElement;
    }
    var block = start && start.closest ? start.closest('article, section, main, div') : null;
    return block && block !== document.documentElement ? block : (start && start.parentElement) || null;
  }

  /** Resolve where to mount preview for a path hit — never mutate React text/code nodes. */
  function resolveInsertPlan(pathEl, scope) {
    if (!pathEl || !pathEl.closest) return null;
    // Never insert inside <pre>; park strip right after the code block.
    var pre = pathEl.closest('pre');
    if (pre) return { type: 'after', anchor: pre };

    var item = pathEl.closest('li, td, th');
    if (item) return { type: 'append', anchor: item };

    var block = pathEl.closest('p, blockquote, h1, h2, h3, h4');
    if (block) return { type: 'after', anchor: block };

    var tag = String(pathEl.tagName || '').toUpperCase();
    if (tag === 'LI' || tag === 'TD' || tag === 'TH') return { type: 'append', anchor: pathEl };
    if (tag === 'P' || tag === 'BLOCKQUOTE' || /^H[1-4]$/.test(tag)) return { type: 'after', anchor: pathEl };

    // Inline <code> / text leaf: insert after nearest safe parent block, else after the node itself.
    var parentBlock = pathEl.parentElement && pathEl.parentElement.closest
      ? pathEl.parentElement.closest('p, blockquote, div, li, td, th')
      : null;
    if (parentBlock && scope && (parentBlock === scope || parentBlock.contains(scope))) {
      var child = pathEl;
      while (child.parentElement && child.parentElement !== scope) child = child.parentElement;
      return { type: 'after', anchor: child.parentElement === scope ? child : pathEl };
    }
    if (parentBlock) {
      var pTag = String(parentBlock.tagName || '').toUpperCase();
      if (pTag === 'LI' || pTag === 'TD' || pTag === 'TH') return { type: 'append', anchor: parentBlock };
      return { type: 'after', anchor: parentBlock };
    }
    return { type: 'after', anchor: pathEl };
  }

  function getOrCreateStrip(plan) {
    if (!plan || !plan.anchor) return null;
    if (plan.type === 'after' && !plan.anchor.parentNode) return null;
    if (plan.type === 'append') {
      var kids = plan.anchor.children;
      for (var i = 0; i < kids.length; i++) {
        if (kids[i].classList && kids[i].classList.contains('takt-media-strip')) return kids[i];
      }
      var stripIn = document.createElement('div');
      stripIn.className = 'takt-media-strip';
      stripIn.setAttribute('data-takt-media-host', '1');
      plan.anchor.appendChild(stripIn);
      return stripIn;
    }
    var next = plan.anchor.nextElementSibling;
    if (next && next.classList && next.classList.contains('takt-media-strip')) return next;
    var stripAfter = document.createElement('div');
    stripAfter.className = 'takt-media-strip';
    stripAfter.setAttribute('data-takt-media-host', '1');
    plan.anchor.insertAdjacentElement('afterend', stripAfter);
    return stripAfter;
  }

  function messageHasCard(scope, dedupeKey) {
    if (!scope || !scope.querySelectorAll) return false;
    var cards = scope.querySelectorAll('.takt-media-card');
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-takt-media-path') === dedupeKey) return true;
    }
    return false;
  }

  function buildCard(pathStr, meta) {
    var dedupeKey = meta.virtualPath || pathStr;
    var card = document.createElement('div');
    card.className = 'takt-media-card';
    card.setAttribute('data-takt-media-path', dedupeKey);

    var raw = mediaUrl(pathStr, 'raw');
    var fileName = meta.name || pathStr.split(/[/\\]/).pop() || pathStr;
    var kind = meta.kind;
    card.setAttribute('data-kind', kind);

    if (kind === 'image') {
      var img = document.createElement('img');
      img.className = 'takt-img';
      img.loading = 'lazy';
      img.src = raw;
      img.alt = fileName;
      img.title = fileName;
      function onImgReady() { fitImageEl(img); }
      img.addEventListener('load', onImgReady);
      if (img.complete && img.naturalWidth) onImgReady();
      img.addEventListener('click', function () { openImageLightbox(raw, fileName); });
      card.appendChild(img);
    } else if (kind === 'audio') {
      var audio = document.createElement('audio');
      audio.className = 'takt-aud';
      audio.controls = true;
      audio.setAttribute('preload', 'metadata');
      audio.title = fileName;
      audio.style.minWidth = MEDIA_LIMITS.audio.minW + 'px';
      audio.style.width = MEDIA_LIMITS.audio.width + 'px';
      audio.style.maxWidth = '100%';
      audio.style.height = MEDIA_LIMITS.audio.height + 'px';
      audio.src = raw;
      card.appendChild(audio);
    } else if (kind === 'video') {
      var video = document.createElement('video');
      video.className = 'takt-vid';
      video.controls = true;
      // Inline playback on iOS / Android instead of forcing fullscreen.
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.setAttribute('preload', 'metadata');
      video.title = fileName;
      video.addEventListener('loadedmetadata', function () { fitVideoEl(video); });
      if (video.readyState >= 1 && video.videoWidth) fitVideoEl(video);
      video.src = raw;
      card.appendChild(video);
    } else if (kind === 'html') {
      var wrapH = document.createElement('div');
      wrapH.className = 'takt-media-wrap';
      wrapH.style.width = 'min(100%, ' + MEDIA_LIMITS.html.maxW + 'px)';
      wrapH.style.minWidth = MEDIA_LIMITS.html.minW + 'px';
      var iframe = document.createElement('iframe');
      iframe.className = 'takt-frame takt-html';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.title = fileName;
      iframe.style.height = MEDIA_LIMITS.html.height + 'px';
      iframe.src = raw;
      wrapH.appendChild(iframe);
      wrapH.appendChild(makeHoverOpen(raw, tt('新标签打开', 'Open in tab')));
      card.appendChild(wrapH);
    } else if (kind === 'markdown') {
      var wrapMd = document.createElement('div');
      wrapMd.className = 'takt-md-wrap';
      wrapMd.style.width = 'min(100%, ' + MEDIA_LIMITS.md.maxW + 'px)';
      wrapMd.style.minWidth = MEDIA_LIMITS.md.minW + 'px';
      var mdBox = document.createElement('div');
      mdBox.className = 'takt-md';
      mdBox.title = fileName;
      mdBox.style.minHeight = MEDIA_LIMITS.md.minH + 'px';
      mdBox.style.maxHeight = MEDIA_LIMITS.md.maxH + 'px';
      mdBox.style.overflow = 'auto';
      mdBox.textContent = tt('加载中…', 'Loading…');
      wrapMd.appendChild(mdBox);
      var hoverMd = document.createElement('button');
      hoverMd.type = 'button';
      hoverMd.className = 'takt-hover-btn';
      hoverMd.title = tt('全屏阅读', 'Read fullscreen');
      hoverMd.setAttribute('aria-label', hoverMd.title);
      hoverMd.innerHTML = openIconSvg();
      wrapMd.appendChild(hoverMd);
      card.appendChild(wrapMd);
      fetch(raw, { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (txt) {
          var rendered = renderMarkdownSafe(txt);
          mdBox.innerHTML = rendered;
          function openMd() { openMarkdownLightbox(rendered); }
          mdBox.addEventListener('dblclick', openMd);
          hoverMd.addEventListener('click', function (ev) {
            ev.stopPropagation();
            openMd();
          });
        })
        .catch(function () {
          mdBox.textContent = tt('无法加载 Markdown', 'Failed to load Markdown');
        });
    } else if (kind === 'pdf') {
      var wrapP = document.createElement('div');
      wrapP.className = 'takt-media-wrap';
      wrapP.style.width = 'min(100%, ' + MEDIA_LIMITS.pdf.maxW + 'px)';
      wrapP.style.minWidth = MEDIA_LIMITS.pdf.minW + 'px';
      var iframePdf = document.createElement('iframe');
      iframePdf.className = 'takt-frame takt-pdf';
      iframePdf.title = fileName;
      iframePdf.style.height = MEDIA_LIMITS.pdf.height + 'px';
      iframePdf.src = raw;
      wrapP.appendChild(iframePdf);
      wrapP.appendChild(makeHoverOpen(raw, tt('新标签打开', 'Open in tab')));
      card.appendChild(wrapP);
    } else {
      return null;
    }
    return card;
  }

  function attachCardAt(pathEl, pathStr, meta, messageScope) {
    ensureStyles();
    var dedupeKey = meta.virtualPath || pathStr;
    var scope = messageScope || findMessageScope(pathEl) || document.body;
    if (messageHasCard(scope, dedupeKey)) return;

    var plan = resolveInsertPlan(pathEl, scope);
    if (!plan || !plan.anchor) return;
    // Anchor may have been detached by React; bail idempotently.
    if (!plan.anchor.isConnected) return;

    var strip = getOrCreateStrip(plan);
    if (!strip) return;
    if (messageHasCard(scope, dedupeKey)) return;

    var card = buildCard(pathStr, meta);
    if (!card) return;
    strip.appendChild(card);
  }

  /** Text of el excluding our own preview hosts (markdown previews must not be rescanned as paths). */
  function ownText(el) {
    if (!el.querySelector || !el.querySelector('[data-takt-media-host]')) return el.textContent || '';
    var out = '';
    var walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentElement;
        return p && p.closest('[data-takt-media-host]') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) out += walker.currentNode.nodeValue;
    return out;
  }

  function processRoot(root) {
    if (!root || !root.querySelectorAll) return;
    var texts = [];
    var codes = root.querySelectorAll(SCAN_SELECTOR);
    for (var i = 0; i < codes.length; i++) {
      var el = codes[i];
      if (el.closest && el.closest('[data-takt-media-host], .takt-media-card, textarea, input, [contenteditable=""], [contenteditable="true"]')) continue;
      var txt = ownText(el);
      if (scannedText.get(el) === txt) continue;
      scannedText.set(el, txt);
      if (!EXT_RE.test(txt)) continue;
      var paths = collectPathsFromText(txt);
      if (!paths.length) continue;
      texts.push({ el: el, paths: paths });
    }

    // querySelectorAll is document order (ancestors before descendants): the first hit per path
    // wins, but a later descendant of that hit refines it to the smallest containing block.
    var byScope = new Map();
    texts.forEach(function (item) {
      var scope = findMessageScope(item.el);
      if (!scope) return;
      var entry = byScope.get(scope);
      if (!entry) {
        entry = { order: [], hit: Object.create(null) };
        byScope.set(scope, entry);
      }
      item.paths.forEach(function (p) {
        var prev = entry.hit[p];
        if (!prev) {
          entry.hit[p] = item.el;
          entry.order.push(p);
        } else if (prev !== item.el && prev.contains(item.el)) {
          entry.hit[p] = item.el;
        }
      });
    });

    // Attach in document order once all metas resolve, so virtualPath dedupe keeps the first occurrence.
    byScope.forEach(function (entry, scope) {
      Promise.all(entry.order.map(function (p) { return fetchMeta(p); })).then(function (metas) {
        metas.forEach(function (meta, idx) {
          var p = entry.order[idx];
          var el = entry.hit[p];
          if (!meta || !meta.exists || !el.isConnected) return;
          var liveScope = findMessageScope(el) || scope;
          if (messageHasCard(liveScope, meta.virtualPath || p)) return;
          attachCardAt(el, p, meta, liveScope);
        });
      });
    });
  }

  function scheduleScan() {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      debounceTimer = null;
      processRoot(document.body);
    }, 180);
  }

  function boot() {
    ensureStyles();
    hookAuthRescan();
    scheduleScan();
    try {
      var mo = new MutationObserver(function () { scheduleScan(); });
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
