/* TAKT CloudCLI local media preview — 100% loopback, zero VPS upload. */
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
      '.takt-media-card{margin:8px 0 10px;padding:8px 10px;border-radius:10px;background:#12151c;border:1px solid rgba(255,255,255,.08);color:#d7deea;font:12.5px/1.45 ui-sans-serif,system-ui,sans-serif;max-width:min(560px,100%)}',
      '.takt-media-card .takt-media-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;color:#9eb0c8;font-size:11px}',
      '.takt-media-card .takt-media-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;color:#c9d6ea}',
      '.takt-media-card img.takt-thumb{display:block;max-width:100%;max-height:220px;border-radius:8px;cursor:zoom-in;background:#0a0c12}',
      '.takt-media-card audio,.takt-media-card video{width:100%;max-width:100%;border-radius:8px;background:#0a0c12}',
      '.takt-media-card iframe.takt-html{width:100%;height:220px;border:0;border-radius:8px;background:#0a0c12}',
      '.takt-media-card .takt-md{max-height:260px;overflow:auto;padding:6px 2px;color:#d7deea}',
      '.takt-media-card .takt-md h1,.takt-media-card .takt-md h2,.takt-media-card .takt-md h3{margin:8px 0 4px;font-size:14px;color:#e8eef8}',
      '.takt-media-card .takt-md p{margin:4px 0}.takt-media-card .takt-md ul,.takt-media-card .takt-md ol{margin:4px 0;padding-left:20px}',
      '.takt-media-card .takt-md pre{background:#0a0c12;padding:8px;border-radius:6px;overflow:auto}',
      '.takt-media-card .takt-md code{font-family:ui-monospace,Consolas,monospace;font-size:11.5px}',
      '.takt-media-card .takt-md table{border-collapse:collapse;width:100%}',
      '.takt-media-card .takt-md th,.takt-media-card .takt-md td{border:1px solid rgba(255,255,255,.12);padding:4px 6px}',
      '.takt-media-card button,.takt-media-card a.takt-btn{appearance:none;border:1px solid rgba(255,255,255,.14);background:#1a2030;color:#d7deea;border-radius:7px;padding:4px 8px;font-size:11px;cursor:pointer;text-decoration:none}',
      '.takt-media-card button:hover,.takt-media-card a.takt-btn:hover{border-color:#6ea8ff;color:#fff}',
      '.takt-media-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}',
      '.takt-media-lightbox{position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.82);display:flex;align-items:center;justify-content:center;padding:16px}',
      '.takt-media-lightbox img{max-width:min(96vw,1400px);max-height:92vh;border-radius:8px;box-shadow:0 12px 40px rgba(0,0,0,.45)}',
      '.takt-media-lightbox .takt-lb-close{position:absolute;top:14px;right:16px}',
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
    // backtick-only short relative paths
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

  function fetchMeta(p) {
    if (metaCache[p]) return metaCache[p];
    metaCache[p] = fetch(mediaUrl(p, 'meta'), { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.json().catch(function () { return { exists: false }; }); })
      .then(function (j) { return j && typeof j === 'object' ? j : { exists: false }; })
      .catch(function () { return { exists: false }; })
      .then(function (j) {
        // Negative results expire so files written after the first mention still get a card.
        if (!j.exists) setTimeout(function () { delete metaCache[p]; }, 15000);
        return j;
      });
    return metaCache[p];
  }

  function openLightbox(src) {
    ensureStyles();
    var box = document.createElement('div');
    box.className = 'takt-media-lightbox';
    box.innerHTML = '<button type="button" class="takt-btn takt-lb-close">' + escapeHtml(tt('关闭', 'Close')) + '</button>';
    var img = document.createElement('img');
    img.src = src;
    img.alt = 'preview';
    box.appendChild(img);
    function close() {
      try { document.removeEventListener('keydown', onKey); } catch (e) { /* */ }
      if (box.parentNode) box.parentNode.removeChild(box);
    }
    function onKey(ev) { if (ev.key === 'Escape') close(); }
    box.addEventListener('click', function (ev) {
      if (ev.target === box || (ev.target && ev.target.classList && ev.target.classList.contains('takt-lb-close'))) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(box);
  }

  function attachCard(host, pathStr, meta) {
    ensureStyles();
    // Absolute and relative spellings of one file resolve to the same virtualPath: one card per message.
    var dedupeKey = meta.virtualPath || pathStr;
    var key = 'takt-media:' + dedupeKey;
    var existing = host.querySelectorAll('.takt-media-card');
    for (var ci = 0; ci < existing.length; ci++) {
      if (existing[ci].getAttribute('data-takt-media-path') === dedupeKey) return;
    }

    var card = document.createElement('div');
    card.className = 'takt-media-card';
    card.setAttribute('data-takt-media-path', dedupeKey);
    card.setAttribute('data-takt-media-key', key);

    var raw = mediaUrl(pathStr, 'raw');
    var title = meta.virtualPath || meta.name || pathStr;
    var hd = document.createElement('div');
    hd.className = 'takt-media-hd';
    hd.innerHTML = '<span class="takt-media-name" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</span>' +
      '<span>' + escapeHtml(String(meta.kind || '')) + '</span>';
    card.appendChild(hd);

    var kind = meta.kind;
    if (kind === 'image') {
      var img = document.createElement('img');
      img.className = 'takt-thumb';
      img.loading = 'lazy';
      img.src = raw;
      img.alt = meta.name || 'image';
      img.addEventListener('click', function () { openLightbox(raw); });
      card.appendChild(img);
      var acts = document.createElement('div');
      acts.className = 'takt-media-actions';
      var a = document.createElement('a');
      a.className = 'takt-btn';
      a.href = raw;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = tt('打开原图', 'Open original');
      acts.appendChild(a);
      card.appendChild(acts);
    } else if (kind === 'audio') {
      var audio = document.createElement('audio');
      audio.controls = true;
      audio.setAttribute('preload', 'metadata');
      audio.src = raw;
      card.appendChild(audio);
    } else if (kind === 'video') {
      var video = document.createElement('video');
      video.controls = true;
      video.setAttribute('preload', 'metadata');
      video.src = raw;
      card.appendChild(video);
    } else if (kind === 'html') {
      var details = document.createElement('details');
      var sum = document.createElement('summary');
      sum.textContent = tt('展开 HTML 沙箱预览', 'Expand HTML sandbox');
      details.appendChild(sum);
      var iframe = document.createElement('iframe');
      iframe.className = 'takt-html';
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      iframe.src = raw;
      details.appendChild(iframe);
      card.appendChild(details);
      var acts2 = document.createElement('div');
      acts2.className = 'takt-media-actions';
      var a2 = document.createElement('a');
      a2.className = 'takt-btn';
      a2.href = raw;
      a2.target = '_blank';
      a2.rel = 'noopener';
      a2.textContent = tt('新标签打开', 'Open in tab');
      acts2.appendChild(a2);
      card.appendChild(acts2);
    } else if (kind === 'markdown') {
      var detailsMd = document.createElement('details');
      detailsMd.open = true;
      var sumMd = document.createElement('summary');
      sumMd.textContent = tt('Markdown 预览', 'Markdown preview');
      detailsMd.appendChild(sumMd);
      var box = document.createElement('div');
      box.className = 'takt-md';
      box.textContent = tt('加载中…', 'Loading…');
      detailsMd.appendChild(box);
      card.appendChild(detailsMd);
      fetch(raw, { credentials: 'same-origin', cache: 'no-store' })
        .then(function (r) { return r.text(); })
        .then(function (txt) { box.innerHTML = renderMarkdownSafe(txt); })
        .catch(function () { box.textContent = tt('无法加载 Markdown', 'Failed to load Markdown'); });
    } else if (kind === 'pdf') {
      var detailsPdf = document.createElement('details');
      var sumPdf = document.createElement('summary');
      sumPdf.textContent = tt('展开 PDF 预览', 'Expand PDF preview');
      detailsPdf.appendChild(sumPdf);
      var iframePdf = document.createElement('iframe');
      iframePdf.className = 'takt-html';
      iframePdf.style.height = '320px';
      iframePdf.src = raw;
      detailsPdf.appendChild(iframePdf);
      card.appendChild(detailsPdf);
      var acts3 = document.createElement('div');
      acts3.className = 'takt-media-actions';
      var a3 = document.createElement('a');
      a3.className = 'takt-btn';
      a3.href = raw;
      a3.target = '_blank';
      a3.rel = 'noopener';
      a3.textContent = tt('新标签打开', 'Open in tab');
      acts3.appendChild(a3);
      card.appendChild(acts3);
    } else {
      return;
    }

    host.appendChild(card);
  }

  function findMessageHost(node) {
    var el = node && node.nodeType === 3 ? node.parentElement : node;
    var start = el;
    while (el && el !== document.body && el !== document.documentElement) {
      if (el.getAttribute && el.getAttribute('data-takt-media-host') === '1') return el;
      var cls = typeof el.className === 'string' ? el.className : '';
      if (/message|bubble|prose|markdown|assistant|user-content/i.test(cls) || (el.getAttribute && /message/i.test(el.getAttribute('data-testid') || ''))) {
        return el;
      }
      el = el.parentElement;
    }
    // No message wrapper found: attach to the nearest block container, never to <body>.
    var block = start && start.closest ? start.closest('pre, p, li, blockquote, td, div') : null;
    return block && block.parentElement && block.parentElement !== document.documentElement ? block.parentElement : null;
  }

  function processRoot(root) {
    if (!root || !root.querySelectorAll) return;
    var texts = [];
    var codes = root.querySelectorAll(SCAN_SELECTOR);
    for (var i = 0; i < codes.length; i++) {
      var el = codes[i];
      if (el.closest && el.closest('.takt-media-card, textarea, input, [contenteditable=""], [contenteditable="true"]')) continue;
      var txt = el.textContent || '';
      if (scannedText.get(el) === txt) continue;
      scannedText.set(el, txt);
      if (!EXT_RE.test(txt)) continue;
      var paths = collectPathsFromText(txt);
      if (!paths.length) continue;
      texts.push({ el: el, paths: paths });
    }
    texts.forEach(function (item) {
      var host = findMessageHost(item.el);
      if (!host || !host.setAttribute) return;
      host.setAttribute('data-takt-media-host', '1');
      item.paths.forEach(function (p) {
        fetchMeta(p).then(function (meta) {
          if (!meta || !meta.exists) return;
          attachCard(host, p, meta);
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
    scheduleScan();
    try {
      var mo = new MutationObserver(function () { scheduleScan(); });
      mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (e) { /* ignore */ }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
