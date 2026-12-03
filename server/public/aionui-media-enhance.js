/**
 * ClaudeBridge AionUi media enhance — offline, zero CDN.
 * Injected into AionUi renderer. Config: window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__
 * Anchors: CLAUDEBRIDGE-AIONUI-MEDIA
 */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__CB_AIONUI_MEDIA_ENHANCE__) return;
  window.__CB_AIONUI_MEDIA_ENHANCE__ = true;

  var CFG = window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__ || {};
  var FEAT = (CFG && CFG.features && typeof CFG.features === 'object') ? CFG.features : {};
  function featOn(k) { return FEAT[k] !== false; }
  var mediaBase = String(CFG.mediaBase || 'http://127.0.0.1:3080').replace(/\/+$/, '');
  var mediaToken = String(CFG.mediaToken || '');

  var knownMetaPaths = new Map();
  function rememberMetaPath(rawPath) {
    var clean = normalizeWinDrivePath(rawPath);
    if (!clean) return;
    var base = clean.split(/[\\/]/).pop() || '';
    if (base) {
      knownMetaPaths.set(base, clean);
      if (knownMetaPaths.size > 400) {
        var firstKey = knownMetaPaths.keys().next().value;
        if (firstKey) knownMetaPaths.delete(firstKey);
      }
    }
  }

  function normalizeWinDrivePath(raw) {
    var s = String(raw == null ? '' : raw).trim();
    if (!s) return s;
    if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(s)) {
      s = s.slice(4);
    }
    if (/^file:\/\//i.test(s)) {
      s = s.replace(/^file:\/\//i, '');
    }
    if (/^\/+([A-Za-z]:[\\/])/.test(s)) {
      s = s.replace(/^\/+/, '');
    }
    return s;
  }

  function installImageFetchNormalizer() {
    if (!featOn('mediaInlinePlayer') && !featOn('pathCompat')) return;
    if (typeof window.fetch !== 'function' || window.__CB_FETCH_IMG_NORM__) return;
    window.__CB_FETCH_IMG_NORM__ = true;
    var origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      try {
        var urlStr = typeof input === 'string'
          ? input
          : (input && typeof input.url === 'string' ? input.url : '');
        if (/\/api\/fs\/metadata(?:[?#]|$)/i.test(urlStr) && init && typeof init.body === 'string') {
          var metaParsed = JSON.parse(init.body);
          if (metaParsed && typeof metaParsed.path === 'string') {
            rememberMetaPath(metaParsed.path);
          }
        }
        if (featOn('pathCompat') && /\/api\/fs\/image-base64(?:[?#]|$)/i.test(urlStr) && init && typeof init.body === 'string') {
          var parsed = JSON.parse(init.body);
          if (parsed && typeof parsed.path === 'string') {
            var fixed = normalizeWinDrivePath(parsed.path);
            if (fixed !== parsed.path) {
              var nextBodyObj = Object.assign({}, parsed, { path: fixed });
              init = Object.assign({}, init, { body: JSON.stringify(nextBodyObj) });
            }
          }
        }
      } catch (e) { /* keep original request */ }
      return origFetch(input, init);
    };
  }
  installImageFetchNormalizer();

  var NATIVE_IMG_EXTS = {
    '.jpg': 1, '.jpeg': 1, '.png': 1, '.gif': 1, '.bmp': 1, '.webp': 1, '.svg': 1,
  };
  var EXTRA_IMG_EXTS = {
    '.avif': 1, '.ico': 1, '.tif': 1, '.tiff': 1, '.jfif': 1,
  };
  var STREAM_EXTS = {
    '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.opus': 'audio', '.flac': 'audio',
    '.m4a': 'audio', '.aac': 'audio', '.wma': 'audio', '.amr': 'audio', '.aiff': 'audio', '.aif': 'audio', '.mid': 'audio',
    '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.mkv': 'video',
    '.avi': 'video', '.m4v': 'video', '.ogv': 'video', '.wmv': 'video', '.flv': 'video', '.3gp': 'video', '.ts': 'video',
  };
  var NATIVE_DOC_EXTS = {
    '.md': 1, '.markdown': 1, '.html': 1, '.htm': 1, '.pdf': 1,
    '.docx': 1, '.pptx': 1, '.xlsx': 1, '.csv': 1,
    '.js': 1, '.ts': 1, '.json': 1, '.txt': 1, '.py': 1, '.cs': 1, '.cpp': 1, '.c': 1, '.h': 1,
  };

  var STYLE_ID = 'cb-aionui-media-style';
  var TOP_STYLE_ID = 'cb-aionui-lightbox-style';
  // Shadow DOM 内部排版（不进顶层）
  var SHADOW_STYLE_TEXT = [
    '.markdown-shadow-body table[data-cb-media-table="1"]{width:100%;table-layout:fixed;border-collapse:collapse;margin:12px 0;border:1px solid rgba(127,127,127,.28);border-radius:10px;overflow:hidden}',
    '.markdown-shadow-body table[data-cb-media-table="1"] th{text-align:left;padding:8px 10px;min-width:0!important}',
    '.markdown-shadow-body table[data-cb-media-table="1"] td{min-width:0!important;text-align:center;vertical-align:top;padding:10px}',
    '.markdown-shadow-body table[data-cb-media-table="1"] td img{width:100%;max-width:100%;max-height:300px;height:auto;object-fit:contain;border-radius:8px;display:block;margin:0 auto;cursor:zoom-in}',
    '.markdown-shadow-body table[data-cb-media-table="1"] em,.markdown-shadow-body table[data-cb-media-table="1"] .caption{display:block;text-align:center;opacity:.75;font-size:.9em}',
    '.markdown-shadow-body img[data-cb-img-mode="wide"]{max-width:100%;max-height:460px;height:auto;border-radius:10px;cursor:zoom-in}',
    '.markdown-shadow-body img[data-cb-img-mode="tall"]{max-width:min(100%,420px);max-height:440px;height:auto;border-radius:10px;cursor:zoom-in}',
    '.markdown-shadow-body img[data-cb-img-mode="pixel"]{width:auto;height:auto;max-width:none;image-rendering:pixelated;border-radius:4px;cursor:zoom-in}',
    '.markdown-shadow-body p[data-cb-gallery]{display:grid;gap:10px;align-items:center}',
    '.markdown-shadow-body p[data-cb-gallery="2"]{grid-template-columns:repeat(2,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="3"]{grid-template-columns:repeat(3,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="4"]{grid-template-columns:repeat(2,minmax(0,1fr))}',
    '.markdown-shadow-body p[data-cb-gallery="many"]{grid-template-columns:repeat(auto-fit,minmax(140px,1fr))}',
    '@media (max-width:720px){.markdown-shadow-body p[data-cb-gallery]{grid-template-columns:repeat(2,minmax(0,1fr))!important}}',
    '.markdown-shadow-body [data-local-file-path]:has(img) .markdown-local-file-link,.markdown-shadow-body .markdown-local-file-link:has(img){background:transparent!important;border:none!important;padding:0!important;box-shadow:none!important}',
    '.markdown-shadow-body [data-local-file-path]:has(img) .markdown-local-file-copy,.markdown-shadow-body .markdown-local-file-link:has(img) button{display:none!important}',
    '.cb-inline-player{margin:10px 0;padding:10px;border:1px solid var(--color-border-2,var(--border-base,rgba(127,127,127,.3)));border-radius:10px;background:var(--color-bg-2,var(--bg-2,rgba(32,35,44,.88)));color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-inline-player video,.cb-inline-player audio{width:100%;max-width:720px;display:block;border-radius:8px;background:#000}',
    '.cb-inline-player .cb-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:center}',
    '.cb-inline-player button{border:1px solid var(--color-border-2,rgba(127,127,127,.35));background:var(--color-fill-2,rgba(127,127,127,.16));border-radius:6px;padding:3px 9px;cursor:pointer;color:var(--color-text-1,var(--text-primary,#e5e7eb));font-size:12px;line-height:1.4}',
    '.cb-inline-player button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-inline-player button.is-active{color:rgb(var(--primary-6,64,128,255));border-color:rgba(var(--primary-6,64,128,255),.55);background:rgba(var(--primary-6,64,128,255),.14);font-weight:600}',
    '.cb-speed-wrap{position:relative;display:inline-flex;align-items:center}',
    '.cb-speed-menu{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);min-width:68px;padding:4px;border-radius:8px;background:var(--color-bg-popup,var(--color-bg-3,#23262f));border:1px solid var(--color-border-2,rgba(127,127,127,.35));box-shadow:0 8px 24px rgba(0,0,0,.38);display:none;flex-direction:column;gap:2px;z-index:60}',
    '.cb-speed-menu::after{content:"";position:absolute;left:0;right:0;top:100%;height:8px}',
    '.cb-speed-wrap:hover .cb-speed-menu,.cb-speed-wrap.open .cb-speed-menu{display:flex}',
    '.cb-speed-opt{border:0!important;background:transparent!important;color:var(--color-text-1,var(--text-primary,#e5e7eb))!important;padding:4px 10px!important;border-radius:6px!important;font-size:12px!important;text-align:center;cursor:pointer;white-space:nowrap;width:100%}',
    '.cb-speed-opt:hover{background:var(--color-fill-2,rgba(127,127,127,.22))!important}',
    '.cb-speed-opt.is-active{color:rgb(var(--primary-6,64,128,255))!important;background:rgba(var(--primary-6,64,128,255),.16)!important;font-weight:600}',
  ].join('\n');
  // 顶层灯箱（必须注入 document.head，Shadow 隔离看不到）
  var TOP_STYLE_TEXT = [
    '#cb-lightbox-root{position:fixed;inset:0;z-index:2147483647;background:rgba(10,12,16,.86);backdrop-filter:blur(8px);display:none;align-items:center;justify-content:center}',
    '#cb-lightbox-root.open{display:flex}',
    '#cb-lightbox-root .cb-stage{position:fixed;inset:0;z-index:1;display:flex;align-items:center;justify-content:center;overflow:hidden;touch-action:none}',
    '#cb-lightbox-root img,#cb-lightbox-root video{max-width:90vw;max-height:82vh;border-radius:10px;box-shadow:0 18px 56px rgba(0,0,0,.55);transform-origin:center center;user-select:none;-webkit-user-drag:none}',
    '#cb-lightbox-root .cb-nav,#cb-lightbox-root .cb-top,#cb-lightbox-root .cb-zoombar,#cb-lightbox-root .cb-caption{z-index:2}',
    '#cb-lightbox-root .cb-nav{position:fixed;top:50%;transform:translateY(-50%);width:44px;height:44px;border-radius:50%;border:1px solid rgba(255,255,255,.14);background:rgba(18,20,26,.84);backdrop-filter:blur(12px);color:#fff;cursor:pointer;font-size:22px;box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-nav:hover{background:rgba(40,44,56,.92)}',
    '#cb-lightbox-root .cb-prev{left:16px}#cb-lightbox-root .cb-next{right:16px}',
    '#cb-lightbox-root .cb-top{position:fixed;top:14px;right:14px;display:flex;gap:8px;padding:6px;border-radius:14px;background:rgba(18,20,26,.84);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-top button{border:0;border-radius:10px;padding:7px 12px;background:transparent;color:#fff;cursor:pointer}',
    '#cb-lightbox-root .cb-top button:hover{background:rgba(255,255,255,.12)}',
    '#cb-lightbox-root .cb-zoombar{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);display:flex;gap:10px;align-items:center;padding:8px 14px;border-radius:999px;background:rgba(18,20,26,.84);backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,.14);color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.35)}',
    '#cb-lightbox-root .cb-zoombar button{border:0;background:transparent;color:#fff;cursor:pointer;font-size:14px;min-width:28px;padding:4px 6px;border-radius:8px}',
    '#cb-lightbox-root .cb-zoombar button:hover{background:rgba(255,255,255,.12)}',
    '#cb-lightbox-root .cb-caption{position:fixed;left:50%;bottom:68px;transform:translateX(-50%);max-width:min(80vw,720px);padding:6px 14px;border-radius:999px;background:rgba(18,20,26,.72);backdrop-filter:blur(10px);border:1px solid rgba(255,255,255,.1);color:rgba(255,255,255,.9);font-size:13px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}',
    '#cb-lightbox-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:8px;background:rgba(20,24,32,.9);color:#fff;font-size:13px;display:none}',
    '.cb-attach-media{margin-top:6px;border:1px solid var(--color-border-2,var(--border-base,rgba(127,127,127,.3)));border-radius:10px;background:var(--color-bg-2,var(--bg-2,rgba(32,35,44,.88)));color:var(--color-text-1,var(--text-primary,#e5e7eb));padding:8px;max-width:440px}',
    '.cb-attach-media.is-compact{margin-top:0;padding:4px;max-width:190px;border-radius:8px}',
    '.cb-attach-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;margin-bottom:6px;color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-attach-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:280px;font-weight:500;color:var(--color-text-1,var(--text-primary,#e5e7eb))}',
    '.cb-attach-size{color:var(--color-text-2,var(--text-secondary,#9ca3af));flex-shrink:0}',
    '.cb-attach-media video{width:100%;max-height:280px;border-radius:8px;display:block;background:#000}',
    '.cb-attach-media.is-compact video{width:176px;height:98px;max-height:98px;object-fit:cover;border-radius:6px}',
    '.cb-attach-media audio{width:100%;min-width:260px;height:36px;display:block}',
    '.cb-attach-media.is-compact audio{width:196px;min-width:160px;height:32px}',
    '.cb-attach-img{width:100%;max-width:280px;max-height:220px;object-fit:contain;border-radius:8px;display:block;cursor:zoom-in}',
    '.cb-attach-media.is-compact .cb-attach-img{width:60px;height:60px;object-fit:cover;border-radius:6px}',
    '.cb-attach-tools{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;align-items:center}',
    '.cb-attach-media.is-compact .cb-attach-tools{margin-top:4px;gap:4px}',
    '.cb-attach-tools button{border:1px solid var(--color-border-2,rgba(127,127,127,.32));background:var(--color-fill-2,rgba(127,127,127,.16));color:var(--color-text-1,var(--text-primary,#e5e7eb));border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer;line-height:1.4}',
    '.cb-attach-tools button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-attach-tools button.is-active{color:rgb(var(--primary-6,64,128,255));border-color:rgba(var(--primary-6,64,128,255),.55);background:rgba(var(--primary-6,64,128,255),.14);font-weight:600}',
    '.cb-speed-wrap{position:relative;display:inline-flex;align-items:center}',
    '.cb-speed-menu{position:absolute;left:50%;bottom:calc(100% + 6px);transform:translateX(-50%);min-width:68px;padding:4px;border-radius:8px;background:var(--color-bg-popup,var(--color-bg-3,#23262f));border:1px solid var(--color-border-2,rgba(127,127,127,.35));box-shadow:0 8px 24px rgba(0,0,0,.38);display:none;flex-direction:column;gap:2px;z-index:60}',
    '.cb-speed-menu::after{content:"";position:absolute;left:0;right:0;top:100%;height:8px}',
    '.cb-speed-wrap:hover .cb-speed-menu,.cb-speed-wrap.open .cb-speed-menu{display:flex}',
    '.cb-speed-opt{border:0!important;background:transparent!important;color:var(--color-text-1,var(--text-primary,#e5e7eb))!important;padding:4px 10px!important;border-radius:6px!important;font-size:12px!important;text-align:center;cursor:pointer;white-space:nowrap;width:100%}',
    '.cb-speed-opt:hover{background:var(--color-fill-2,rgba(127,127,127,.22))!important}',
    '.cb-speed-opt.is-active{color:rgb(var(--primary-6,64,128,255))!important;background:rgba(var(--primary-6,64,128,255),.16)!important;font-weight:600}',
    '.cb-attach-file-actions{display:flex;gap:6px;margin-top:4px}',
    '.cb-attach-file-actions button{border:1px solid var(--color-border-2,rgba(127,127,127,.32));background:var(--color-fill-2,rgba(127,127,127,.16));color:var(--color-text-1,var(--text-primary,#e5e7eb));border-radius:6px;padding:3px 9px;font-size:12px;cursor:pointer;line-height:1.4}',
    '.cb-attach-file-actions button:hover{background:var(--color-fill-3,rgba(127,127,127,.28))}',
    '.cb-attach-err{font-size:12px;color:var(--color-text-2,var(--text-secondary,#9ca3af));margin-top:4px}',
  ].join('\n');

  function extOf(p) {
    var s = String(p || '').split('?')[0].split('#')[0];
    var m = s.toLowerCase().match(/(\.[a-z0-9]+)$/);
    return m ? m[1] : '';
  }

  function isStreamPath(p) {
    return !!STREAM_EXTS[extOf(p)];
  }

  function isNativeDocPath(p) {
    return !!NATIVE_DOC_EXTS[extOf(p)];
  }

  function isDesktopElectron() {
    if (typeof window !== 'undefined' && window.electronAPI) return true;
    return typeof location !== 'undefined' && location && location.protocol === 'file:';
  }

  function getApiBase() {
    if (typeof window !== 'undefined' && window.__backendPort) {
      return 'http://127.0.0.1:' + window.__backendPort;
    }
    return '';
  }

  function fileUrlFromWinPath(localPath) {
    var clean = normalizeWinDrivePath(localPath).replace(/\\/g, '/');
    if (!/^[A-Za-z]:\//.test(clean)) return '';
    var parts = clean.split('/');
    var drive = parts[0];
    var rest = parts.slice(1).map(function (seg) { return encodeURIComponent(seg); }).join('/');
    return 'file:///' + drive + '/' + rest;
  }

  function rawMediaUrl(localPath) {
    return mediaBase + '/__takt_local_media__?mode=raw&path=' + encodeURIComponent(localPath) + '&tok=' + encodeURIComponent(mediaToken);
  }

  function mediaStreamSources(localPath) {
    var clean = normalizeWinDrivePath(localPath);
    if (!clean) return [];
    var sources = [];
    var desktop = isDesktopElectron();
    var isWinAbs = /^[A-Za-z]:[\\/]/.test(clean);
    var apiBase = getApiBase();

    if (desktop && isWinAbs) {
      var furl = fileUrlFromWinPath(clean);
      if (furl) sources.push(furl);
    }
    sources.push(apiBase + '/api/fs/stream?kind=local&path=' + encodeURIComponent(clean));
    if (!desktop || !isWinAbs) {
      sources.push(apiBase + '/api/fs/stream?kind=upload&path=' + encodeURIComponent(clean));
    }
    var isRemoteWeb = typeof location !== 'undefined' && location
      && (location.protocol === 'http:' || location.protocol === 'https:')
      && location.hostname !== '127.0.0.1' && location.hostname !== 'localhost'
      && !window.__backendPort;
    if (isRemoteWeb) {
      sources.push('/api/__cb/local-media?path=' + encodeURIComponent(clean));
    } else {
      sources.push(rawMediaUrl(clean));
    }
    return sources;
  }

  function attachMediaWithFallback(mediaEl, sources, onAllFailed) {
    var idx = 0;
    var tryNext = function () {
      if (idx >= sources.length) {
        if (typeof onAllFailed === 'function') onAllFailed();
        return;
      }
      mediaEl.src = sources[idx++];
    };
    mediaEl.addEventListener('error', function () {
      tryNext();
    });
    tryNext();
  }

  function openInSystem(localPath) {
    var clean = normalizeWinDrivePath(localPath);
    if (!clean || typeof window.fetch !== 'function') return;
    var headers = { 'Content-Type': 'application/json' };
    var csrf = readCsrfToken();
    if (csrf) headers['x-csrf-token'] = csrf;
    window.fetch(getApiBase() + '/api/fs/open-system', {
      method: 'POST',
      credentials: 'include',
      headers: headers,
      body: JSON.stringify({ path: clean }),
    }).then(function (r) {
      if (!r || !r.ok) toast('打开失败');
    }).catch(function () { toast('打开失败'); });
  }

  function ensureStyle(root) {
    try {
      if (!root || root.getElementById(STYLE_ID)) return;
      var st = document.createElement('style');
      st.id = STYLE_ID;
      st.textContent = SHADOW_STYLE_TEXT;
      root.appendChild(st);
    } catch (e) { /* */ }
  }

  function ensureTopStyle() {
    try {
      if (document.getElementById(TOP_STYLE_ID)) return;
      var st = document.createElement('style');
      st.id = TOP_STYLE_ID;
      st.textContent = TOP_STYLE_TEXT;
      (document.head || document.documentElement).appendChild(st);
    } catch (e) { /* */ }
  }

  function toast(msg) {
    ensureTopStyle();
    var el = document.getElementById('cb-lightbox-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cb-lightbox-toast';
      document.body.appendChild(el);
    }
    el.textContent = String(msg || '');
    el.style.display = 'block';
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { el.style.display = 'none'; }, 1400);
  }

  var lb = {
    open: false,
    items: [],
    index: 0,
    scale: 1,
    fit: true,
    tx: 0,
    ty: 0,
    drag: null,
    kind: 'image',
  };

  function activeMediaEl(root) {
    root = root || ensureLightbox();
    return lb.kind === 'video' ? root.querySelector('video') : root.querySelector('img');
  }

  function bindMediaDrag(el) {
    if (!el || el.__cbDragBound) return;
    el.__cbDragBound = true;
    el.draggable = false;
    el.addEventListener('dblclick', function (ev) {
      ev.preventDefault();
      toggleFitNative();
    });
    el.addEventListener('pointerdown', function (ev) {
      if (lb.scale <= 1.01 && lb.fit) return;
      if (ev.button != null && ev.button !== 0) return;
      lb.drag = { x: ev.clientX, y: ev.clientY, tx: lb.tx, ty: lb.ty };
      el.style.cursor = 'grabbing';
      try { el.setPointerCapture(ev.pointerId); } catch (e) { /* */ }
    });
    el.addEventListener('pointermove', function (ev) {
      if (!lb.drag) return;
      lb.tx = lb.drag.tx + (ev.clientX - lb.drag.x);
      lb.ty = lb.drag.ty + (ev.clientY - lb.drag.y);
      applyTransform();
    });
    el.addEventListener('pointerup', function () {
      lb.drag = null;
      applyTransform();
    });
    el.addEventListener('pointercancel', function () {
      lb.drag = null;
      applyTransform();
    });
  }

  function ensureLightbox() {
    ensureTopStyle();
    var root = document.getElementById('cb-lightbox-root');
    if (root) return root;
    root = document.createElement('div');
    root.id = 'cb-lightbox-root';
    root.innerHTML = ''
      + '<div class="cb-stage">'
      + '  <img alt="" hidden />'
      + '  <video controls playsinline hidden></video>'
      + '</div>'
      + '<button type="button" class="cb-nav cb-prev" aria-label="prev">‹</button>'
      + '<button type="button" class="cb-nav cb-next" aria-label="next">›</button>'
      + '<div class="cb-caption"></div>'
      + '<div class="cb-top">'
      + '  <button type="button" data-act="copy">复制</button>'
      + '  <button type="button" data-act="download">下载</button>'
      + '  <button type="button" data-act="close">×</button>'
      + '</div>'
      + '<div class="cb-zoombar">'
      + '  <button type="button" data-act="zoom-out" title="缩小" aria-label="缩小">−</button>'
      + '  <button type="button" data-act="zoom-pct" title="在适配与 1:1 间切换" aria-label="缩放比例">100%</button>'
      + '  <button type="button" data-act="zoom-in" title="放大" aria-label="放大">+</button>'
      + '</div>';
    document.body.appendChild(root);

    var stage = root.querySelector('.cb-stage');
    root.addEventListener('click', function (ev) {
      if (ev.target === root || ev.target === stage) closeLightbox();
    });
    root.querySelector('[data-act="close"]').addEventListener('click', closeLightbox);
    root.querySelector('.cb-prev').addEventListener('click', function () { showIndex(lb.index - 1); });
    root.querySelector('.cb-next').addEventListener('click', function () { showIndex(lb.index + 1); });
    root.querySelector('[data-act="zoom-in"]').addEventListener('click', function () { setScale(lb.scale * 1.2); });
    root.querySelector('[data-act="zoom-out"]').addEventListener('click', function () { setScale(lb.scale / 1.2); });
    root.querySelector('[data-act="zoom-pct"]').addEventListener('click', toggleFitNative);
    root.querySelector('[data-act="copy"]').addEventListener('click', copyCurrent);
    root.querySelector('[data-act="download"]').addEventListener('click', downloadCurrent);

    root.addEventListener('wheel', function (ev) {
      if (!lb.open) return;
      ev.preventDefault();
      setScale(lb.scale * (ev.deltaY < 0 ? 1.1 : 1 / 1.1));
    }, { passive: false });

    var img = root.querySelector('img');
    var video = root.querySelector('video');
    bindMediaDrag(img);
    bindMediaDrag(video);

    document.addEventListener('keydown', function (ev) {
      if (!lb.open) return;
      if (ev.key === 'Escape') closeLightbox();
      else if (ev.key === 'ArrowLeft') showIndex(lb.index - 1);
      else if (ev.key === 'ArrowRight') showIndex(lb.index + 1);
      else if (ev.key === '+' || ev.key === '=') setScale(lb.scale * 1.2);
      else if (ev.key === '-' || ev.key === '_') setScale(lb.scale / 1.2);
      else if (ev.key === '0') {
        lb.fit = true;
        lb.scale = 1;
        lb.tx = 0;
        lb.ty = 0;
        applyTransform();
      }
    });
    return root;
  }

  function applyTransform() {
    var root = ensureLightbox();
    var el = activeMediaEl(root);
    el.style.transform = 'translate(' + lb.tx + 'px,' + lb.ty + 'px) scale(' + lb.scale + ')';
    el.style.cursor = (lb.scale > 1.01) ? (lb.drag ? 'grabbing' : 'grab') : 'zoom-in';
    var pct = root.querySelector('[data-act="zoom-pct"]');
    // 适配态也显示 100%；滚轮/加减或 1:1 后同步实际比例
    pct.textContent = Math.round(lb.scale * 100) + '%';
    pct.title = lb.fit ? '当前：适配（点击切到 1:1）' : '当前：' + Math.round(lb.scale * 100) + '%（点击切回适配）';
    pct.setAttribute('aria-label', pct.title);
  }

  function setScale(s) {
    lb.scale = Math.max(0.25, Math.min(5, s));
    lb.fit = false;
    applyTransform();
  }

  function toggleFitNative() {
    var el = activeMediaEl();
    if (lb.fit) {
      var nw = el.naturalWidth || el.videoWidth || 0;
      var cw = el.clientWidth || 0;
      var realRatio = (nw && cw) ? (nw / Math.max(1, cw)) : 2;
      lb.fit = false;
      lb.scale = Math.max(1.5, Math.min(5, realRatio));
      lb.tx = 0;
      lb.ty = 0;
    } else {
      lb.fit = true;
      lb.scale = 1;
      lb.tx = 0;
      lb.ty = 0;
    }
    applyTransform();
  }

  function showIndex(i) {
    if (!lb.items.length) return;
    lb.index = (i + lb.items.length) % lb.items.length;
    var item = lb.items[lb.index];
    var root = ensureLightbox();
    var img = root.querySelector('img');
    var video = root.querySelector('video');
    var cap = root.querySelector('.cb-caption');
    lb.kind = item.kind || 'image';
    lb.scale = 1;
    lb.fit = true;
    lb.tx = 0;
    lb.ty = 0;
    if (lb.kind === 'video') {
      img.hidden = true;
      video.hidden = false;
      video.src = item.src;
      try { video.play(); } catch (e) { /* */ }
    } else {
      video.pause();
      video.removeAttribute('src');
      video.hidden = true;
      img.hidden = false;
      img.src = item.src;
      img.alt = item.alt || '';
    }
    cap.textContent = (lb.items.length > 1 ? (lb.index + 1) + '/' + lb.items.length + ' · ' : '') + (item.alt || '');
    root.querySelector('.cb-prev').style.display = lb.items.length > 1 ? '' : 'none';
    root.querySelector('.cb-next').style.display = lb.items.length > 1 ? '' : 'none';
    applyTransform();
  }

  function openLightbox(items, index) {
    lb.items = items || [];
    if (!lb.items.length) return;
    ensureLightbox().classList.add('open');
    lb.open = true;
    showIndex(index || 0);
  }

  function closeLightbox() {
    var root = document.getElementById('cb-lightbox-root');
    if (!root) return;
    root.classList.remove('open');
    lb.open = false;
    var video = root.querySelector('video');
    try { video.pause(); } catch (e) { /* */ }
  }

  function copyImageElement(img) {
    if (!img) { toast('复制失败'); return; }
    var writeBlob = function (blob) {
      if (!blob || !navigator.clipboard || !window.ClipboardItem) {
        toast('复制失败');
        return;
      }
      navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(function () {
        toast('已复制图片');
      }).catch(function () { toast('复制失败'); });
    };
    try {
      var w = img.naturalWidth || img.width || 0;
      var h = img.naturalHeight || img.height || 0;
      if (w > 0 && h > 0) {
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        c.getContext('2d').drawImage(img, 0, 0);
        c.toBlob(function (blob) {
          if (blob) {
            writeBlob(blob);
          } else if (typeof window.fetch === 'function' && (img.currentSrc || img.src)) {
            window.fetch(img.currentSrc || img.src).then(function (r) { return r.blob(); }).then(writeBlob).catch(function () { toast('复制失败'); });
          } else {
            toast('复制失败');
          }
        }, 'image/png');
        return;
      }
    } catch (e) { /* try fetch fallback below */ }
    var src = img.currentSrc || img.src || '';
    if (src && typeof window.fetch === 'function') {
      window.fetch(src).then(function (r) { return r.blob(); }).then(writeBlob).catch(function () { toast('复制失败'); });
    } else {
      toast('复制失败');
    }
  }

  function downloadMediaSrc(src, alt) {
    if (!src) return;
    var name = String(alt || 'media').replace(/[\\/:*?"<>|]+/g, '_');
    if (!/\.[a-z0-9]{1,8}$/i.test(name)) {
      var mimeExt = '';
      var m = String(src || '').match(/^data:image\/([a-z0-9+.-]+);/i);
      if (m) {
        var sub = String(m[1] || '').toLowerCase().split('+')[0];
        if (sub === 'jpeg') sub = 'jpg';
        if (sub) mimeExt = '.' + sub;
      }
      if (mimeExt) name += mimeExt;
    }
    var a = document.createElement('a');
    a.href = src;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function copyCurrent() {
    var item = lb.items[lb.index];
    if (!item || item.kind === 'video') { toast('当前媒体不支持复制'); return; }
    copyImageElement(ensureLightbox().querySelector('img'));
  }

  function downloadCurrent() {
    var item = lb.items[lb.index];
    if (!item) return;
    downloadMediaSrc(item.src, item.alt);
  }

  function collectGallery(img) {
    var body = img.closest && img.closest('.markdown-shadow-body');
    var list = [];
    if (body) {
      var imgs = body.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i += 1) {
        var el = imgs[i];
        list.push({
          src: el.currentSrc || el.src,
          alt: el.alt || '',
          kind: 'image',
          el: el,
        });
      }
    }
    if (!list.length) {
      list = [{ src: img.currentSrc || img.src, alt: img.alt || '', kind: 'image', el: img }];
    }
    var idx = 0;
    for (var j = 0; j < list.length; j += 1) {
      if (list[j].el === img) { idx = j; break; }
    }
    return { items: list, index: idx };
  }

  function tagImage(img) {
    if (!img || img.dataset.cbTagged === '1') return;
    var apply = function () {
      var w = img.naturalWidth || 0;
      var h = img.naturalHeight || 0;
      if (w > 0 && h > 0) {
        if (w <= 140 && h <= 140) img.setAttribute('data-cb-img-mode', 'pixel');
        else if (h > w * 1.15) img.setAttribute('data-cb-img-mode', 'tall');
        else img.setAttribute('data-cb-img-mode', 'wide');
      } else {
        img.setAttribute('data-cb-img-mode', 'wide');
      }
      img.dataset.cbTagged = '1';
    };
    if (img.complete) apply();
    else img.addEventListener('load', apply, { once: true });
  }

  function enhanceTables(root) {
    var tables = root.querySelectorAll('table');
    for (var i = 0; i < tables.length; i += 1) {
      var t = tables[i];
      if (t.querySelector('img')) t.setAttribute('data-cb-media-table', '1');
    }
  }

  function enhanceGalleries(root) {
    var ps = root.querySelectorAll('p');
    for (var i = 0; i < ps.length; i += 1) {
      var p = ps[i];
      if (p.closest('table')) continue;
      var imgs = p.querySelectorAll(':scope > img');
      if (imgs.length < 2) continue;
      var text = (p.textContent || '').replace(/\s+/g, '');
      // only images / whitespace
      var clone = p.cloneNode(true);
      var rm = clone.querySelectorAll('img');
      for (var r = 0; r < rm.length; r += 1) rm[r].remove();
      if ((clone.textContent || '').replace(/\s+/g, '').length > 0) continue;
      var n = imgs.length;
      p.setAttribute('data-cb-gallery', n === 2 ? '2' : n === 3 ? '3' : n === 4 ? '4' : 'many');
    }
  }

  function localPathFromAnchor(a) {
    if (!a) return '';
    var p = a.getAttribute('data-local-file-path') || '';
    if (p) return p;
    var href = a.getAttribute('href') || '';
    try { href = decodeURIComponent(href); } catch (e) { /* */ }
    href = href.replace(/^file:\/\//i, '');
    if (/^\/[A-Za-z]:/.test(href)) href = href.slice(1);
    if (/^[A-Za-z]:[\\/]/.test(href) || href.indexOf('/workspace/') === 0 || href.indexOf('/extra/') === 0) return href.replace(/\\/g, '/');
    return '';
  }

  var activeSpeedWrap = null;
  function closeActiveSpeedMenu(exceptWrap) {
    if (activeSpeedWrap && activeSpeedWrap !== exceptWrap) {
      activeSpeedWrap.classList.remove('open');
      activeSpeedWrap = null;
    }
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !window.__CB_SPEED_DOC_CLOSE__) {
    window.__CB_SPEED_DOC_CLOSE__ = true;
    document.addEventListener('click', function (ev) {
      if (activeSpeedWrap && (!ev || !ev.target || typeof activeSpeedWrap.contains !== 'function' || !activeSpeedWrap.contains(ev.target))) {
        closeActiveSpeedMenu(null);
      }
    });
  }

  function createSpeedControl(mediaEl) {
    var wrap = document.createElement('div');
    wrap.className = 'cb-speed-wrap';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cb-speed-btn';
    btn.textContent = '倍速';
    btn.title = '播放倍速';
    var menu = document.createElement('div');
    menu.className = 'cb-speed-menu';

    var speeds = [2, 1.5, 1.25, 1, 0.75, 0.5];
    var optButtons = [];
    var syncUi = function (rate) {
      var cur = Number(rate) || 1;
      btn.textContent = cur === 1 ? '倍速' : (cur.toFixed(2).replace(/\.?0+$/, '') + 'x');
      btn.classList.toggle('is-active', cur !== 1);
      for (var i = 0; i < optButtons.length; i += 1) {
        var ob = optButtons[i];
        ob.el.classList.toggle('is-active', Math.abs(ob.val - cur) < 0.01);
      }
    };

    speeds.forEach(function (sp) {
      var opt = document.createElement('button');
      opt.type = 'button';
      opt.className = 'cb-speed-opt';
      opt.textContent = (sp === 2 || sp === 1 ? sp.toFixed(1) : String(sp)) + 'x';
      opt.addEventListener('click', function (ev) {
        ev.stopPropagation();
        mediaEl.playbackRate = sp;
        syncUi(sp);
        wrap.classList.remove('open');
        if (activeSpeedWrap === wrap) activeSpeedWrap = null;
      });
      menu.appendChild(opt);
      optButtons.push({ val: sp, el: opt });
    });

    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var nextOpen = !wrap.classList.contains('open');
      closeActiveSpeedMenu(wrap);
      wrap.classList.toggle('open', nextOpen);
      activeSpeedWrap = nextOpen ? wrap : null;
    });

    wrap.appendChild(btn);
    wrap.appendChild(menu);
    syncUi(mediaEl.playbackRate || 1);
    return wrap;
  }

  function mountStreamPlayer(anchor, kind, localPath) {
    if (anchor.dataset.cbPlayer === '1') return;
    var cleanPath = normalizeWinDrivePath(localPath);
    var host = document.createElement('div');
    host.className = 'cb-inline-player';
    host.dataset.cbPlayer = '1';
    var media = document.createElement(kind);
    media.controls = true;
    media.preload = 'metadata';
    if (kind === 'video') media.playsInline = true;
    var failedShown = false;
    attachMediaWithFallback(media, mediaStreamSources(cleanPath), function () {
      if (failedShown) return;
      failedShown = true;
      var tip = document.createElement('div');
      tip.textContent = '当前编码可能不支持网页内播，可下载或使用系统播放器打开';
      tip.style.opacity = '0.75';
      tip.style.fontSize = '12px';
      tip.style.marginTop = '4px';
      host.appendChild(tip);
    });
    host.appendChild(media);
    var tools = document.createElement('div');
    tools.className = 'cb-tools';
    tools.appendChild(createSpeedControl(media));
    var loopBtn = document.createElement('button');
    loopBtn.type = 'button';
    loopBtn.textContent = '循环';
    loopBtn.addEventListener('click', function () {
      media.loop = !media.loop;
      loopBtn.classList.toggle('is-active', Boolean(media.loop));
    });
    tools.appendChild(loopBtn);
    if (kind === 'video') {
      var enlarge = document.createElement('button');
      enlarge.type = 'button';
      enlarge.textContent = '放大';
      enlarge.addEventListener('click', function () {
        openLightbox([{ src: media.currentSrc || media.src, alt: cleanPath.split(/[\\/]/).pop() || 'video', kind: 'video' }], 0);
      });
      tools.appendChild(enlarge);
    }
    var dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载';
    dlBtn.addEventListener('click', function () {
      downloadMediaSrc(media.currentSrc || media.src, cleanPath.split(/[\\/]/).pop() || kind);
    });
    tools.appendChild(dlBtn);
    if (isDesktopElectron()) {
      var sysBtn = document.createElement('button');
      sysBtn.type = 'button';
      sysBtn.textContent = '系统打开';
      sysBtn.addEventListener('click', function () { openInSystem(cleanPath); });
      tools.appendChild(sysBtn);
    }
    host.appendChild(tools);
    if (anchor.parentNode) anchor.parentNode.insertBefore(host, anchor.nextSibling);
    anchor.dataset.cbPlayer = '1';
  }

  function enhanceStreamLinks(root) {
    var nodes = root.querySelectorAll('[data-local-file-path], a');
    for (var i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      // 内层 <a> 由外层 [data-local-file-path] 统一处理，避免重复挂载
      if (el.tagName === 'A' && el.closest && el.closest('[data-local-file-path]')) continue;
      var lp = localPathFromAnchor(el);
      if (!lp) continue;
      if (isNativeDocPath(lp)) continue;
      var kind = STREAM_EXTS[extOf(lp)];
      if (!kind) continue;
      mountStreamPlayer(el, kind, lp);
    }
  }

  function onClickCapture(ev) {
    var t = ev.target;
    if (!t) return;
    var img = t.closest ? t.closest('img') : null;
    if (img && img.closest && img.closest('.markdown-shadow-body')) {
      // ignore if inside stream player
      if (img.closest('.cb-inline-player')) return;
      ev.preventDefault();
      ev.stopPropagation();
      var g = collectGallery(img);
      openLightbox(g.items, g.index);
      return;
    }
    var link = t.closest ? t.closest('[data-local-file-path], .markdown-local-file-link') : null;
    if (link && link.querySelector('img')) {
      var inner = link.querySelector('img');
      if (inner) {
        ev.preventDefault();
        ev.stopPropagation();
        var g2 = collectGallery(inner);
        openLightbox(g2.items, g2.index);
      }
    }
  }

  function readCsrfToken() {
    var tok = typeof window.__coreCsrfToken === 'string' ? window.__coreCsrfToken : '';
    if (!tok && typeof document.cookie === 'string') {
      var m = document.cookie.match(/(?:^|;\s*)aionui-csrf-token=([^;]+)/);
      if (m) {
        try { tok = decodeURIComponent(m[1]); } catch (e) { tok = m[1]; }
      }
    }
    return tok || '';
  }

  function repairBrokenWinPathImage(img) {
    if (!img || img.dataset.cbPathRepaired === '1') return;
    var raw = img.getAttribute('src') || '';
    if (!raw) return;
    var decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch (e) { /* */ }
    if (!/^\/+[A-Za-z]:[\\/]/.test(decoded) && !/^file:\/\//i.test(decoded)) return;
    var fixed = normalizeWinDrivePath(decoded);
    if (!fixed || fixed === decoded) return;
    img.dataset.cbPathRepaired = '1';

    var apiBase = window.__backendPort ? ('http://127.0.0.1:' + window.__backendPort) : '';
    var headers = { 'Content-Type': 'application/json' };
    var csrf = readCsrfToken();
    if (csrf) headers['x-csrf-token'] = csrf;

    window.fetch(apiBase + '/api/fs/image-base64', {
      method: 'POST',
      credentials: 'include',
      headers: headers,
      body: JSON.stringify({ path: fixed }),
    }).then(function (resp) {
      if (!resp || !resp.ok) return null;
      return resp.json();
    }).then(function (j) {
      var data = (j && typeof j === 'object' && 'data' in j) ? j.data : j;
      if (typeof data === 'string' && data.indexOf('data:') === 0) {
        img.src = data;
        delete img.dataset.cbTagged;
        tagImage(img);
      }
    }).catch(function () { /* ignore */ });
  }

  function enhanceRoot(shadowRoot) {
    if (!shadowRoot) return;
    var needShadowMedia = featOn('galleryLightbox') || featOn('mediaInlinePlayer') || featOn('pathCompat');
    if (!needShadowMedia) return;
    ensureStyle(shadowRoot);
    if (featOn('galleryLightbox')) enhanceTables(shadowRoot);
    if (featOn('galleryLightbox') || featOn('pathCompat')) {
      var imgs = shadowRoot.querySelectorAll('img');
      for (var i = 0; i < imgs.length; i += 1) {
        if (featOn('pathCompat')) repairBrokenWinPathImage(imgs[i]);
        if (featOn('galleryLightbox')) tagImage(imgs[i]);
      }
    }
    if (featOn('galleryLightbox')) enhanceGalleries(shadowRoot);
    if (featOn('mediaInlinePlayer')) enhanceStreamLinks(shadowRoot);
    if (featOn('galleryLightbox') && !shadowRoot.__cbClickBound) {
      shadowRoot.addEventListener('click', onClickCapture, true);
      shadowRoot.__cbClickBound = true;
    }
    // Shadow 内部异步换图 / 流式更新对外层 document MO 不可见，需每棵 shadowRoot 自绑
    if (!shadowRoot.__cbObserver) {
      var scheduled = false;
      shadowRoot.__cbObserver = new MutationObserver(function () {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(function () {
          scheduled = false;
          enhanceRoot(shadowRoot);
        });
      });
      try {
        shadowRoot.__cbObserver.observe(shadowRoot, { childList: true, subtree: true });
      } catch (e) { /* */ }
    }
  }

  function findArcoPreviewImg(toolbar) {
    var wrap = toolbar && toolbar.closest ? toolbar.closest('.arco-image-preview-wrapper, .arco-image-preview') : null;
    if (wrap) {
      var inner = wrap.querySelector('.arco-image-preview-img, img');
      if (inner) return inner;
    }
    return document.querySelector('.arco-image-preview-img');
  }

  function enhanceArcoImagePreviews() {
    var toolbars = document.querySelectorAll('.arco-image-preview-toolbar');
    for (var i = 0; i < toolbars.length; i += 1) {
      var tb = toolbars[i];
      if (!tb || tb.dataset.cbPreviewEnhanced === '1') continue;
      tb.dataset.cbPreviewEnhanced = '1';

      var makeBtn = function (label, cls, handler) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'arco-image-preview-toolbar-action ' + cls;
        btn.textContent = label;
        btn.title = label;
        btn.setAttribute('aria-label', label);
        btn.style.cssText = 'border:0;background:transparent;color:inherit;padding:0 8px;font-size:12px;cursor:pointer;user-select:none;white-space:nowrap;display:inline-flex;align-items:center;';
        btn.addEventListener('click', function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          handler();
        });
        return btn;
      };

      tb.appendChild(makeBtn('复制', 'cb-arco-copy-btn', function () {
        copyImageElement(findArcoPreviewImg(tb));
      }));
      tb.appendChild(makeBtn('下载', 'cb-arco-download-btn', function () {
        var img = findArcoPreviewImg(tb);
        if (img) downloadMediaSrc(img.currentSrc || img.src, img.alt || 'image');
      }));
    }
  }

  function findReactProps(el) {
    if (!el) return null;
    try {
      var keys = Object.keys(el);
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i].indexOf('__reactProps$') === 0) return el[keys[i]];
      }
    } catch (e) { /* */ }
    return null;
  }

  function findReactFiber(el) {
    if (!el) return null;
    try {
      var keys = Object.keys(el);
      for (var i = 0; i < keys.length; i += 1) {
        if (keys[i].indexOf('__reactFiber$') === 0) return el[keys[i]];
      }
    } catch (e) { /* */ }
    return null;
  }

  function isInsideModalDialog(el) {
    return Boolean(el && el.closest && el.closest('.arco-modal-wrapper, [role="dialog"]'));
  }

  function findDropTarget(startEl) {
    var seed = startEl && startEl.nodeType === 1 ? startEl : null;
    if (seed && isInsideModalDialog(seed)) return null;
    var candidates = [];
    if (seed) candidates.push(seed);
    if (document.activeElement && document.activeElement !== seed && !isInsideModalDialog(document.activeElement)) {
      candidates.push(document.activeElement);
    }
    var tas = document.querySelectorAll('textarea');
    for (var t = tas.length - 1; t >= 0; t -= 1) {
      if (!isInsideModalDialog(tas[t])) candidates.push(tas[t]);
    }
    for (var c = 0; c < candidates.length; c += 1) {
      var cur = candidates[c];
      for (var depth = 0; cur && depth < 16; depth += 1) {
        var props = findReactProps(cur);
        if (props && typeof props.onDrop === 'function') {
          return { el: cur, props: props };
        }
        cur = cur.parentElement;
      }
    }
    return null;
  }

  function findOnFilesAdded(el) {
    var f = findReactFiber(el);
    for (var d = 0; f && d < 24; d += 1) {
      if (f.memoizedProps && typeof f.memoizedProps.onFilesAdded === 'function') {
        return f.memoizedProps.onFilesAdded;
      }
      f = f.return;
    }
    return null;
  }

  function dispatchFilesToSendBox(targetInfo, files) {
    if (!targetInfo || !files || !files.length) return false;
    try {
      if (typeof DataTransfer === 'function') {
        var dt = new DataTransfer();
        for (var i = 0; i < files.length; i += 1) dt.items.add(files[i]);
        if (targetInfo.props && typeof targetInfo.props.onDrop === 'function') {
          var syn = {
            preventDefault: function () {},
            stopPropagation: function () {},
            target: targetInfo.el,
            currentTarget: targetInfo.el,
            nativeEvent: { dataTransfer: dt },
            dataTransfer: dt,
          };
          targetInfo.props.onDrop(syn);
          return true;
        }
        if (typeof DragEvent === 'function' && targetInfo.el && typeof targetInfo.el.dispatchEvent === 'function') {
          targetInfo.el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  function addLocalPathsDirectly(targetInfo, entries) {
    if (!targetInfo || !entries || !entries.length) return false;
    var fn = findOnFilesAdded(targetInfo.el);
    if (typeof fn !== 'function') return false;
    var items = entries.map(function (it) {
      return {
        name: it.name,
        path: it.path,
        size: it.size || 0,
        type: it.mime || 'application/octet-stream',
        lastModified: Date.now(),
      };
    });
    fn(items);
    return true;
  }

  var MAX_CLIP_UPLOAD_BYTES = 80 * 1024 * 1024;
  function pasteNativeClipboardFiles(startEl) {
    if (typeof window === 'undefined' || !window.__cbClipboard || typeof window.__cbClipboard.readFiles !== 'function') {
      return Promise.resolve(false);
    }
    var targetInfo = findDropTarget(startEl);
    if (!targetInfo) return Promise.resolve(false);
    return window.__cbClipboard.readFiles().then(function (list) {
      if (!Array.isArray(list) || !list.length) return false;
      var uploadQueue = [];
      var directQueue = [];
      var jobs = list.map(function (entry) {
        if (!entry || !entry.id) return Promise.resolve();
        if (entry.size > MAX_CLIP_UPLOAD_BYTES || typeof window.__cbClipboard.readFileBytes !== 'function') {
          directQueue.push(entry);
          return Promise.resolve();
        }
        return window.__cbClipboard.readFileBytes(entry.id).then(function (res) {
          if (res && res.ok && res.bytes && typeof File === 'function') {
            var u8 = res.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res.bytes);
            uploadQueue.push(new File([u8], res.name || entry.name, { type: res.mime || entry.mime || 'application/octet-stream' }));
          } else {
            directQueue.push(entry);
          }
        }).catch(function () {
          directQueue.push(entry);
        });
      });
      return Promise.all(jobs).then(function () {
        var added = 0;
        if (uploadQueue.length) {
          if (dispatchFilesToSendBox(targetInfo, uploadQueue)) added += uploadQueue.length;
        }
        if (directQueue.length) {
          if (addLocalPathsDirectly(targetInfo, directQueue)) added += directQueue.length;
        }
        if (added > 0) toast('已粘贴 ' + added + ' 个文件');
        return added > 0;
      });
    }).catch(function () { return false; });
  }

  function isNativePasteImageFile(file) {
    if (!file) return false;
    var ext = extOf(file.name);
    if (ext) return !!NATIVE_IMG_EXTS[ext];
    var tp = String(file.type || '').toLowerCase();
    return tp === 'image/png' || tp === 'image/jpeg' || tp === 'image/jpg'
      || tp === 'image/gif' || tp === 'image/bmp' || tp === 'image/webp' || tp === 'image/svg+xml';
  }

  function installUniversalFilePaste() {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    if (window.__CB_UNIVERSAL_PASTE__) return;
    window.__CB_UNIVERSAL_PASTE__ = true;

    document.addEventListener('paste', function (ev) {
      try {
        var target = ev.target && ev.target.nodeType === 1 ? ev.target : document.activeElement;
        if (isInsideModalDialog(target)) return;
        var dropInfo = findDropTarget(target);
        if (!dropInfo) return;

        var cd = ev.clipboardData;
        var files = cd && cd.files ? Array.prototype.slice.call(cd.files) : [];
        if (files.length > 0) {
          var allNativeImgs = files.every(isNativePasteImageFile);
          if (allNativeImgs) return;
          ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          ev.stopPropagation();
          if (dispatchFilesToSendBox(dropInfo, files)) {
            toast('正在添加 ' + files.length + ' 个文件');
          }
          return;
        }

        var text = cd && typeof cd.getData === 'function' ? cd.getData('text/plain') : '';
        if (text && text.length > 0) return;

        if (window.__cbClipboard && typeof window.__cbClipboard.readFiles === 'function') {
          pasteNativeClipboardFiles(target);
        }
      } catch (e) { /* keep native paste on unexpected errors */ }
    }, true);

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('cb-paste-clipboard-files', function () {
        pasteNativeClipboardFiles(document.activeElement);
      });
    }
  }
  if (featOn('universalPaste')) installUniversalFilePaste();

  function readCardMetaFromFiber(cardEl) {
    var f = findReactFiber(cardEl);
    for (var d = 0; f && d < 12; d += 1) {
      var p = f.memoizedProps;
      if (p && typeof p.path === 'string' && p.path) {
        return { path: p.path, readonly: Boolean(p.readonly) };
      }
      f = f.return;
    }
    return null;
  }

  function buildAttachTools(cleanPath, mediaEl, kind, compact) {
    var tools = document.createElement('div');
    tools.className = 'cb-attach-tools';
    if (!compact && (kind === 'video' || kind === 'audio') && mediaEl) {
      tools.appendChild(createSpeedControl(mediaEl));
      var loopBtn = document.createElement('button');
      loopBtn.type = 'button';
      loopBtn.textContent = '循环';
      loopBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        mediaEl.loop = !mediaEl.loop;
        loopBtn.classList.toggle('is-active', Boolean(mediaEl.loop));
      });
      tools.appendChild(loopBtn);
    }
    if (kind === 'video' && mediaEl) {
      var zoomBtn = document.createElement('button');
      zoomBtn.type = 'button';
      zoomBtn.textContent = '放大';
      zoomBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openLightbox([{ src: mediaEl.currentSrc || mediaEl.src, alt: cleanPath.split(/[\\/]/).pop() || 'video', kind: 'video' }], 0);
      });
      tools.appendChild(zoomBtn);
    }
    var dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.textContent = '下载';
    dlBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var src = (mediaEl && (mediaEl.currentSrc || mediaEl.src)) || (mediaStreamSources(cleanPath)[0] || '');
      downloadMediaSrc(src, cleanPath.split(/[\\/]/).pop() || 'file');
    });
    tools.appendChild(dlBtn);
    if (isDesktopElectron()) {
      var openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = '打开';
      openBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openInSystem(cleanPath);
      });
      tools.appendChild(openBtn);
    }
    return tools;
  }

  function mountAttachEnhancement(outer, box, rawPath, meta) {
    outer.dataset.cbAttachEnhanced = '1';
    var cleanPath = normalizeWinDrivePath(rawPath);
    var fileName = cleanPath.split(/[\\/]/).pop() || 'file';
    var ext = extOf(cleanPath);
    var streamKind = STREAM_EXTS[ext] || '';
    var isExtraImg = !!EXTRA_IMG_EXTS[ext];
    var isReadonly = meta ? meta.readonly : !outer.querySelector('.rd-50\\%');
    var compact = !isReadonly;

    if (!streamKind && !isExtraImg) {
      // 任意普通附件：保留原生卡片，在下方补一行下载 / 桌面打开动作
      var actRow = document.createElement('div');
      actRow.className = 'cb-attach-file-actions';
      var dBtn = document.createElement('button');
      dBtn.type = 'button';
      dBtn.textContent = '下载';
      dBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        downloadMediaSrc(mediaStreamSources(cleanPath)[0] || '', fileName);
      });
      actRow.appendChild(dBtn);
      if (isDesktopElectron()) {
        var oBtn = document.createElement('button');
        oBtn.type = 'button';
        oBtn.textContent = '打开';
        oBtn.addEventListener('click', function (ev) {
          ev.stopPropagation();
          openInSystem(cleanPath);
        });
        actRow.appendChild(oBtn);
      }
      outer.appendChild(actRow);
      return;
    }

    // 媒体文件：保留 React 管理的原生子节点只做视觉隐藏，避免切会话或移除时 removeChild 冲突
    box.style.display = 'none';
    var wrap = document.createElement('div');
    wrap.className = 'cb-attach-media' + (compact ? ' is-compact' : '');
    if (!compact) {
      var head = document.createElement('div');
      head.className = 'cb-attach-head';
      var nm = document.createElement('span');
      nm.className = 'cb-attach-name';
      nm.title = cleanPath;
      nm.textContent = fileName;
      head.appendChild(nm);
      var metaSpans = box.querySelectorAll('span');
      var sizeText = metaSpans.length >= 2 ? String(metaSpans[1].textContent || '').trim() : '';
      if (sizeText && sizeText.indexOf('...') < 0) {
        var sz = document.createElement('span');
        sz.className = 'cb-attach-size';
        sz.textContent = sizeText;
        head.appendChild(sz);
      }
      wrap.appendChild(head);
    }

    var sources = mediaStreamSources(cleanPath);
    if (isExtraImg) {
      var imgEl = document.createElement('img');
      imgEl.className = 'cb-attach-img';
      imgEl.alt = fileName;
      attachMediaWithFallback(imgEl, sources);
      imgEl.addEventListener('click', function (ev) {
        ev.stopPropagation();
        openLightbox([{ src: imgEl.currentSrc || imgEl.src, alt: fileName, kind: 'image' }], 0);
      });
      wrap.appendChild(imgEl);
      wrap.appendChild(buildAttachTools(cleanPath, imgEl, 'image', compact));
    } else {
      var mediaEl = document.createElement(streamKind);
      mediaEl.controls = true;
      mediaEl.preload = 'metadata';
      if (streamKind === 'video') mediaEl.playsInline = true;
      var errShown = false;
      attachMediaWithFallback(mediaEl, sources, function () {
        if (errShown) return;
        errShown = true;
        var errTip = document.createElement('div');
        errTip.className = 'cb-attach-err';
        errTip.textContent = '浏览器暂不支持直接解码该封装格式，请下载或用系统播放器打开';
        wrap.appendChild(errTip);
      });
      wrap.appendChild(mediaEl);
      wrap.appendChild(buildAttachTools(cleanPath, mediaEl, streamKind, compact));
    }
    outer.appendChild(wrap);
  }

  function enhanceFilePreviewCards() {
    if (typeof document === 'undefined') return;
    var icons = document.querySelectorAll('img[alt="File Icon"]');
    for (var i = 0; i < icons.length; i += 1) {
      var icon = icons[i];
      var outer = icon && icon.closest ? icon.closest('div.relative') : null;
      if (!outer || outer.dataset.cbAttachEnhanced === '1') continue;
      var box = outer.querySelector('.h-60px');
      if (!box) continue;

      var meta = readCardMetaFromFiber(outer);
      var rawPath = meta && meta.path ? meta.path : '';
      if (!rawPath) {
        var nameSpan = box.querySelector('span.truncate');
        var baseName = nameSpan ? String(nameSpan.textContent || '').trim() : '';
        if (baseName && knownMetaPaths.has(baseName)) {
          rawPath = knownMetaPaths.get(baseName);
        }
      }
      if (!rawPath) continue;
      mountAttachEnhancement(outer, box, rawPath, meta);
    }
  }

  function scan() {
    if (featOn('galleryLightbox') || featOn('mediaInlinePlayer') || featOn('pathCompat')) {
      var hosts = document.querySelectorAll('.markdown-shadow');
      for (var i = 0; i < hosts.length; i += 1) {
        var h = hosts[i];
        if (h.shadowRoot) enhanceRoot(h.shadowRoot);
      }
    }
    if (featOn('imageCopyDownload')) enhanceArcoImagePreviews();
    if (featOn('mediaInlinePlayer')) enhanceFilePreviewCards();
  }

  ensureTopStyle();

  var mo = new MutationObserver(function () {
    scan();
  });
  try {
    mo.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) { /* */ }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      ensureTopStyle();
      scan();
    });
  } else {
    scan();
  }
  setInterval(scan, 1500);
})();
