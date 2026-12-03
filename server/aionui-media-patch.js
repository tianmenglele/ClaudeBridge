'use strict';
/**
 * Append-only Electron ASAR patcher for AionUi renderer media enhance.
 * Zero third-party deps. Supports full path injection for tmpdir isolation tests.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawnSync } = require('node:child_process');

const ANCHOR_START = '<!-- CLAUDEBRIDGE-AIONUI-MEDIA:START -->';
const ANCHOR_END = '<!-- CLAUDEBRIDGE-AIONUI-MEDIA:END -->';
const SCRIPT_NAME = 'claudebridge-aionui-media.js';
const STATIC_PROXY_START = '/* CLAUDEBRIDGE-AIONUI-QUOTA-PROXY:START */';
const STATIC_PROXY_END = '/* CLAUDEBRIDGE-AIONUI-QUOTA-PROXY:END */';
const STATIC_PROXY_ANCHOR = 'if (req.url.startsWith("/api/") || req.url.startsWith("/api?") || req.url === "/login" || req.url === "/logout") {';
const MAIN_CTX_MENU_START = '/* CLAUDEBRIDGE-AIONUI-CONTEXT-MENU:START */';
const MAIN_CTX_MENU_END = '/* CLAUDEBRIDGE-AIONUI-CONTEXT-MENU:END */';
const PRELOAD_CLIP_START = '/* CLAUDEBRIDGE-AIONUI-PRELOAD-CLIP:START */';
const PRELOAD_CLIP_END = '/* CLAUDEBRIDGE-AIONUI-PRELOAD-CLIP:END */';
const CHUNK = 4 * 1024 * 1024;
const DEFAULT_LOGON_GUARD_TASK = 'AionUi-Patch-Guard';

const PATCH_FEATURE_CATALOG = [
  {
    id: 'mediaInlinePlayer',
    labelZh: '视频/音频/附件内联播放',
    descZh: '对话与输入框内直接播放音视频（含 B 站式倍速菜单、暗黑适配与手机流式代理）',
    defaultEnabled: true,
  },
  {
    id: 'galleryLightbox',
    labelZh: '图片画廊、对比表与灯箱放大',
    descZh: '多图自动网格排版、对比表适配及点击灯箱缩放拖拽查看',
    defaultEnabled: true,
  },
  {
    id: 'imageCopyDownload',
    labelZh: '图片预览「复制 / 下载」按钮',
    descZh: '为 AionUi 原生大图预览工具栏补充一键复制图片和下载按钮',
    defaultEnabled: true,
  },
  {
    id: 'universalPaste',
    labelZh: '对话框粘贴任意格式文件',
    descZh: '支持 Ctrl+V 与右键粘贴视频/音频/压缩包/多文件及超大文件直挂',
    defaultEnabled: true,
  },
  {
    id: 'contextMenu',
    labelZh: '原生中文右键菜单',
    descZh: '为输入框与正文补齐撤销/重做/剪切/复制/粘贴/全选中文右键菜单',
    defaultEnabled: true,
  },
  {
    id: 'quotaWidget',
    labelZh: 'AI 额度状态挂件',
    descZh: '在界面内展示 Claude / Cursor / Codex 等实时额度用量条',
    defaultEnabled: true,
  },
  {
    id: 'pathCompat',
    labelZh: 'Windows 路径兼容修复',
    descZh: '自动修正 /c:/ 与 \\\\?\\ 前缀导致的本机图片裂图问题',
    defaultEnabled: true,
  },
];

function normalizePatchFeatures(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const item of PATCH_FEATURE_CATALOG) {
    out[item.id] = typeof src[item.id] === 'boolean' ? src[item.id] : item.defaultEnabled;
  }
  return out;
}

function resolveFeatures(opts = {}) {
  if (opts && opts.features && typeof opts.features === 'object') {
    return normalizePatchFeatures(opts.features);
  }
  // 自定义临时 asarPath 隔离测试未传 features 时默认全开，避免读取宿主 $TAKT_HOME/ui-prefs.json
  if (opts && opts.asarPath) {
    try {
      if (path.resolve(opts.asarPath).toLowerCase() !== path.resolve(defaultAionUiAsarPath()).toLowerCase()) {
        return normalizePatchFeatures({});
      }
    } catch {
      return normalizePatchFeatures({});
    }
  }
  try {
    const prefs = require('./ui-prefs').load();
    if (prefs && prefs.aionuiPatchFeatures && typeof prefs.aionuiPatchFeatures === 'object') {
      return normalizePatchFeatures(prefs.aionuiPatchFeatures);
    }
  } catch { /* ignore */ }
  return normalizePatchFeatures({});
}

function defaultAionUiAsarPath() {
  const local = process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local');
  return path.join(local, 'Programs', 'AionUi', 'resources', 'app.asar');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function integrityOf(buf) {
  const blockSize = CHUNK;
  const blocks = [];
  for (let off = 0; off < buf.length; off += blockSize) {
    blocks.push(sha256(buf.subarray(off, Math.min(buf.length, off + blockSize))));
  }
  return {
    algorithm: 'SHA256',
    hash: sha256(buf),
    blockSize,
    blocks,
  };
}

function readUInt32LE(buf, off) {
  return buf.readUInt32LE(off);
}

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Electron ASAR 标准 16 字节双 Pickle 头：
 *   u32[0]=4
 *   u32[1]=headerPickleTotal (= 4 + headerPicklePayload = 8 + alignedJsonLen)
 *   u32[2]=headerPicklePayload (= 4 + alignedJsonLen)
 *   u32[3]=jsonByteLen
 *   @16: jsonBytes + 0x00 对齐 4
 *   dataOffset = 8 + u32[1] === 16 + alignedJsonLen
 */
function parseAsarHeader(fdOrBuf) {
  const read = (off, len) => {
    if (Buffer.isBuffer(fdOrBuf)) return fdOrBuf.subarray(off, off + len);
    const out = Buffer.alloc(len);
    fs.readSync(fdOrBuf, out, 0, len, off);
    return out;
  };
  const head = read(0, 16);
  const sizePicklePayload = readUInt32LE(head, 0);
  const headerPickleTotal = readUInt32LE(head, 4);
  const headerPicklePayload = readUInt32LE(head, 8);
  const jsonSize = readUInt32LE(head, 12);
  if (sizePicklePayload !== 4) {
    throw new Error('invalid asar size-pickle payload: ' + sizePicklePayload);
  }
  if (!Number.isFinite(headerPickleTotal) || headerPickleTotal < 8 || headerPickleTotal > 64 * 1024 * 1024) {
    throw new Error('invalid asar headerPickleTotal: ' + headerPickleTotal);
  }
  if (headerPicklePayload !== headerPickleTotal - 4) {
    throw new Error('invalid asar headerPicklePayload: ' + headerPicklePayload);
  }
  if (!Number.isFinite(jsonSize) || jsonSize <= 0 || jsonSize > headerPicklePayload - 4) {
    throw new Error('invalid asar json size: ' + jsonSize);
  }
  const alignedJsonLen = align4(jsonSize);
  if (headerPicklePayload !== 4 + alignedJsonLen) {
    throw new Error('invalid asar aligned json payload: ' + headerPicklePayload);
  }
  const jsonBytes = read(16, jsonSize);
  const headerJson = jsonBytes.toString('utf8');
  const headerObj = JSON.parse(headerJson);
  const dataOffset = 8 + headerPickleTotal;
  if (dataOffset !== 16 + alignedJsonLen) {
    throw new Error('invalid asar dataOffset: ' + dataOffset);
  }
  return {
    headerPickleTotal,
    headerPicklePayload,
    headerPickleSize: headerPickleTotal,
    jsonSize,
    alignedJsonLen,
    headerJson,
    headerObj,
    dataOffset,
  };
}

function walkFiles(node, prefix, out) {
  if (!node || typeof node !== 'object') return;
  const files = node.files;
  if (!files || typeof files !== 'object') return;
  for (const name of Object.keys(files)) {
    const child = files[name];
    const p = prefix ? `${prefix}/${name}` : name;
    if (child && child.files) walkFiles(child, p, out);
    else out.push({ path: p, node: child });
  }
}

function getNodeByPath(root, relPath) {
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (!cur || !cur.files || !cur.files[part]) return null;
    cur = cur.files[part];
  }
  return cur;
}

function ensureDirNode(root, relDir) {
  const parts = String(relDir).replace(/\\/g, '/').split('/').filter(Boolean);
  let cur = root;
  for (const part of parts) {
    if (!cur.files) cur.files = {};
    if (!cur.files[part]) cur.files[part] = { files: {} };
    if (!cur.files[part].files) cur.files[part].files = {};
    cur = cur.files[part];
  }
  return cur;
}

function buildHeaderBuffer(headerObj) {
  const json = Buffer.from(JSON.stringify(headerObj), 'utf8');
  const jsonByteLen = json.length;
  const alignedJsonLen = align4(jsonByteLen);
  const headerPicklePayload = 4 + alignedJsonLen;
  const headerPickleTotal = 4 + headerPicklePayload; // === 8 + alignedJsonLen
  const out = Buffer.alloc(16 + alignedJsonLen); // 末尾对齐区已清零
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleTotal, 4);
  out.writeUInt32LE(headerPicklePayload, 8);
  out.writeUInt32LE(jsonByteLen, 12);
  json.copy(out, 16);
  return out;
}

function softCloseAionUi() {
  if (process.platform !== 'win32') return false;
  try {
    spawnSync('taskkill', ['/IM', 'AionUi.exe'], {
      windowsHide: true,
      timeout: 8000,
      stdio: 'ignore',
    });
  } catch { /* */ }
  const start = Date.now();
  while (Date.now() - start < 6000) {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq AionUi.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const out = String((r && r.stdout) || '');
    if (!/AionUi\.exe/i.test(out)) return true;
    const waitUntil = Date.now() + 250;
    while (Date.now() < waitUntil) { /* spin */ }
  }
  try {
    spawnSync('taskkill', ['/F', '/IM', 'AionUi.exe'], {
      windowsHide: true,
      timeout: 8000,
      stdio: 'ignore',
    });
  } catch { /* */ }
  return true;
}

function loadEnhanceTemplate() {
  return fs.readFileSync(path.join(__dirname, 'public', 'aionui-media-enhance.js'), 'utf8');
}

function loadQuotaTemplate() {
  const p = path.join(__dirname, 'public', 'aionui-quota-widget.js');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

function buildInjectedScript({ mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const cfg = {
    mediaBase: mediaBaseUrl || 'http://127.0.0.1:3080',
    mediaToken: mediaToken || '',
    features: f,
  };
  const needEnhance = f.mediaInlinePlayer || f.galleryLightbox || f.imageCopyDownload || f.universalPaste || f.pathCompat;
  const enhance = needEnhance ? loadEnhanceTemplate() : '';
  const quota = f.quotaWidget ? loadQuotaTemplate() : '';
  return `window.__CLAUDEBRIDGE_AIONUI_MEDIA_CFG__=${JSON.stringify(cfg)};\n${enhance}\n${quota}\n`;
}

function findStaticServerRel(headerObj) {
  const chunks = getNodeByPath(headerObj, 'out/main/chunks');
  if (!chunks || !chunks.files || typeof chunks.files !== 'object') return null;
  for (const name of Object.keys(chunks.files)) {
    if (/^static-server-.*\.js$/i.test(name) && chunks.files[name] && chunks.files[name].offset != null) {
      return `out/main/chunks/${name}`;
    }
  }
  return null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildStaticProxySnippet({ mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const wantQuota = f.quotaWidget === true;
  const wantMedia = f.mediaInlinePlayer === true;
  if (!wantQuota && !wantMedia) return '';
  let targetHost = '127.0.0.1';
  let targetPort = 3080;
  try {
    const u = new URL(mediaBaseUrl || 'http://127.0.0.1:3080');
    if (u.hostname) targetHost = u.hostname;
    if (u.port) targetPort = Number(u.port) || 3080;
  } catch { /* default */ }
  const tokLit = JSON.stringify(String(mediaToken || ''));
  const hostLit = JSON.stringify(targetHost);
  const lines = [STATIC_PROXY_START];
  if (wantQuota) {
    lines.push(
      '      if (req.method === "GET" && (req.url === "/api/__cb/ai-limits" || req.url.startsWith("/api/__cb/ai-limits?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const sp = new URLSearchParams(qIdx >= 0 ? req.url.slice(qIdx + 1) : "");',
      '        const forceFlag = (sp.get("force") === "1" || sp.get("refresh") === "1") ? "&force=1" : "";',
      `        const targetPath = "/__takt/ai-limits?tok=" + encodeURIComponent(${tokLit}) + forceFlag;`,
      '        await new Promise((resolveProxy) => {',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: "GET",',
      '            timeout: 12000,',
      '          }, (pRes) => {',
      '            const chunks = [];',
      '            pRes.on("data", (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));',
      '            pRes.on("end", () => {',
      '              const body = Buffer.concat(chunks);',
      '              if (!res.headersSent) {',
      '                res.writeHead(pRes.statusCode || 200, {',
      '                  "content-type": "application/json; charset=utf-8",',
      '                  "cache-control": "no-store",',
      '                });',
      '              }',
      '              res.end(body);',
      '              resolveProxy();',
      '            });',
      '          });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE", tools: [] });',
      '            }',
      '            resolveProxy();',
      '          });',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  if (wantMedia) {
    lines.push(
      '      if ((req.method === "GET" || req.method === "HEAD") && (req.url === "/api/__cb/local-media" || req.url.startsWith("/api/__cb/local-media?"))) {',
      '        if (!isDesktopPairingAuth(opts.auth)) {',
      '          const rip = getRemoteIp(req) || "";',
      '          const isLocal = rip === "127.0.0.1" || rip === "::1" || rip === "";',
      '          const authed = isLocal || Boolean(await probeCoreUser(opts.backendPort, req.headers.cookie));',
      '          if (!authed) {',
      '            respondJson(res, 401, { ok: false, error: "UNAUTHORIZED" });',
      '            return;',
      '          }',
      '        }',
      '        const qIdx = req.url.indexOf("?");',
      '        const sp = new URLSearchParams(qIdx >= 0 ? req.url.slice(qIdx + 1) : "");',
      '        const rawMediaPath = sp.get("path") || "";',
      '        if (!rawMediaPath) {',
      '          respondJson(res, 400, { ok: false, error: "MISSING_PATH" });',
      '          return;',
      '        }',
      `        const targetPath = "/__takt_local_media__?mode=raw&path=" + encodeURIComponent(rawMediaPath) + "&tok=" + encodeURIComponent(${tokLit});`,
      '        const fwdHeaders = {};',
      '        if (typeof req.headers.range === "string" && req.headers.range) fwdHeaders.range = req.headers.range;',
      '        await new Promise((resolveProxy) => {',
      '          const pReq = http.request({',
      `            hostname: ${hostLit},`,
      `            port: ${targetPort},`,
      '            path: targetPath,',
      '            method: req.method === "HEAD" ? "HEAD" : "GET",',
      '            headers: fwdHeaders,',
      '            timeout: 30000,',
      '          }, (pRes) => {',
      '            const outHeaders = {};',
      '            for (const hk of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control", "x-content-type-options"]) {',
      '              if (pRes.headers && pRes.headers[hk] != null) outHeaders[hk] = pRes.headers[hk];',
      '            }',
      '            if (!res.headersSent) res.writeHead(pRes.statusCode || 200, outHeaders);',
      '            pRes.on("end", () => resolveProxy());',
      '            pRes.on("error", () => { try { res.destroy(); } catch {} resolveProxy(); });',
      '            pRes.pipe(res);',
      '          });',
      '          res.on("close", () => { try { pReq.destroy(); } catch {} resolveProxy(); });',
      '          pReq.on("timeout", () => { try { pReq.destroy(new Error("timeout")); } catch {} });',
      '          pReq.on("error", () => {',
      '            if (!res.headersSent) {',
      '              respondJson(res, 502, { ok: false, error: "CLAUDEBRIDGE_UNREACHABLE" });',
      '            } else {',
      '              try { res.destroy(); } catch {}',
      '            }',
      '            resolveProxy();',
      '          });',
      '          pReq.end();',
      '        });',
      '        return;',
      '      }',
    );
  }
  lines.push(STATIC_PROXY_END);
  return lines.join('\n');
}

function injectStaticServer(jsText, opts = {}) {
  const src = String(jsText || '');
  const block = buildStaticProxySnippet(opts);
  if (!block) return null;
  let next = null;
  if (src.includes(STATIC_PROXY_START) && src.includes(STATIC_PROXY_END)) {
    next = src.replace(
      new RegExp(`${escapeRegExp(STATIC_PROXY_START)}[\\s\\S]*?${escapeRegExp(STATIC_PROXY_END)}`),
      block,
    );
  } else if (src.includes(STATIC_PROXY_ANCHOR)) {
    next = src.replace(STATIC_PROXY_ANCHOR, `${block}\n      ${STATIC_PROXY_ANCHOR}`);
  } else {
    return null;
  }
  // Syntax check before writing into ASAR; degrade cleanly if upstream changed module syntax
  try {
    new vm.Script(next, { filename: 'static-server.js' });
    return next;
  } catch {
    return null;
  }
}

function buildContextMenuAttachBody({ electronExpr, fsExpr, pathExpr, cryptoExpr, prefix, enableCtx = true, enableClip = true }) {
  if (!enableCtx && !enableClip) return '';
  const lines = [
    '  try {',
    `    const _e = ${electronExpr};`,
    `    const _fs = ${fsExpr};`,
    `    const _path = ${pathExpr};`,
    `    const _crypto = ${cryptoExpr};`,
    enableCtx ? '    if (!_e || !_e.app || !_e.Menu) return;' : '    if (!_e || !_e.app) return;',
  ];
  if (enableClip) {
    lines.push(
      '    const CLIP_EXT_MIME = {',
      '      ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".mkv": "video/x-matroska",',
      '      ".avi": "video/x-msvideo", ".m4v": "video/x-m4v", ".ogv": "video/ogg", ".wmv": "video/x-ms-wmv",',
      '      ".flv": "video/x-flv", ".3gp": "video/3gpp", ".ts": "video/mp2t",',
      '      ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".opus": "audio/ogg",',
      '      ".flac": "audio/flac", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wma": "audio/x-ms-wma",',
      '      ".amr": "audio/amr", ".aiff": "audio/aiff", ".aif": "audio/aiff",',
      '      ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg",',
      '      ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp", ".svg": "image/svg+xml",',
      '      ".avif": "image/avif", ".ico": "image/x-icon", ".tif": "image/tiff", ".tiff": "image/tiff",',
      '      ".pdf": "application/pdf", ".zip": "application/zip", ".7z": "application/x-7z-compressed",',
      '      ".rar": "application/vnd.rar", ".tar": "application/x-tar", ".gz": "application/gzip",',
      '      ".glb": "model/gltf-binary", ".gltf": "model/gltf+json", ".json": "application/json",',
      '      ".md": "text/markdown", ".txt": "text/plain", ".csv": "text/csv"',
      '    };',
      '    const mimeOf = (fp) => CLIP_EXT_MIME[String(_path.extname(fp || "")).toLowerCase()] || "application/octet-stream";',
      '    const stripWinLongPrefix = (fp) => String(fp || "").replace(/^\\\\\\\\\\?\\\\/, "");',
      '    const parseFileUri = (u) => {',
      '      try {',
      '        let s = String(u || "").trim();',
      '        if (!/^file:\\/\\//i.test(s)) return "";',
      '        s = decodeURIComponent(s.replace(/^file:\\/\\//i, ""));',
      '        if (/^\\/[A-Za-z]:/.test(s)) s = s.slice(1);',
      '        return process.platform === "win32" ? s.replace(/\\//g, "\\\\") : s;',
      '      } catch { return ""; }',
      '    };',
      '    const readClipboardFilePaths = () => {',
      '      const rawList = [];',
      '      try {',
      '        if (process.platform === "win32" && typeof _e.clipboard?.readBuffer === "function") {',
      '          const drop = _e.clipboard.readBuffer("CF_HDROP");',
      '          if (drop && drop.length >= 20) {',
      '            const pFiles = drop.readUInt32LE(0);',
      '            const fWide = drop.readUInt32LE(16);',
      '            if (pFiles >= 20 && pFiles < drop.length) {',
      '              const text = fWide ? drop.subarray(pFiles).toString("utf16le") : drop.subarray(pFiles).toString("latin1");',
      '              const term = text.indexOf("\\0\\0");',
      '              const body = term >= 0 ? text.slice(0, term) : text;',
      '              for (const seg of body.split("\\0")) {',
      '                if (seg && seg.trim()) rawList.push(seg.trim());',
      '              }',
      '            }',
      '          }',
      '          if (rawList.length === 0) {',
      '            const fw = _e.clipboard.readBuffer("FileNameW");',
      '            if (fw && fw.length >= 2) {',
      '              const s = fw.toString("utf16le").replace(/\\0+$/g, "").trim();',
      '              if (s) rawList.push(s);',
      '            }',
      '          }',
      '        }',
      '      } catch { /* ignore native clipboard buffer error */ }',
      '      if (rawList.length === 0 && typeof _e.clipboard?.read === "function") {',
      '        try {',
      '          const uriList = _e.clipboard.read("text/uri-list") || "";',
      '          for (const line of String(uriList).split(/\\r?\\n/)) {',
      '            const t = line.trim();',
      '            if (!t || t.startsWith("#")) continue;',
      '            const p = parseFileUri(t);',
      '            if (p) rawList.push(p);',
      '          }',
      '        } catch { /* */ }',
      '      }',
      '      const seen = new Set();',
      '      const out = [];',
      '      for (const item of rawList) {',
      '        const clean = stripWinLongPrefix(item);',
      '        if (!clean || seen.has(clean)) continue;',
      '        seen.add(clean);',
      '        try {',
      '          const st = _fs.statSync(clean);',
      '          if (st && st.isFile()) out.push({ path: clean, name: _path.basename(clean), size: Number(st.size) || 0, mime: mimeOf(clean) });',
      '        } catch { /* skip non-file or inaccessible */ }',
      '        if (out.length >= 20) break;',
      '      }',
      '      return out;',
      '    };',
      '    const clipGrants = new Map();',
      '    const CLIP_GRANT_TTL_MS = 120 * 1000;',
      '    const MAX_CLIP_READ_BYTES = 128 * 1024 * 1024;',
      '    const pruneClipGrants = () => {',
      '      const now = Date.now();',
      '      for (const [k, v] of clipGrants) {',
      '        if (!v || v.expiresAt <= now) clipGrants.delete(k);',
      '      }',
      '    };',
      '    if (!globalThis.__CB_CLIP_IPC_BOUND__ && _e.ipcMain && typeof _e.ipcMain.handle === "function") {',
      '      globalThis.__CB_CLIP_IPC_BOUND__ = true;',
      '      _e.ipcMain.handle("cb:read-clipboard-files", (ev) => {',
      '        pruneClipGrants();',
      '        const sid = ev && ev.sender ? ev.sender.id : 0;',
      '        const files = readClipboardFilePaths();',
      '        const now = Date.now();',
      '        return files.map((f) => {',
      '          const id = _crypto.randomBytes(12).toString("hex");',
      '          clipGrants.set(id, { ...f, senderId: sid, expiresAt: now + CLIP_GRANT_TTL_MS });',
      '          return { id, path: f.path, name: f.name, size: f.size, mime: f.mime };',
      '        });',
      '      });',
      '      _e.ipcMain.handle("cb:read-clipboard-file-bytes", async (ev, payload) => {',
      '        pruneClipGrants();',
      '        const id = payload && typeof payload.id === "string" ? payload.id : "";',
      '        const rec = clipGrants.get(id);',
      '        const sid = ev && ev.sender ? ev.sender.id : 0;',
      '        if (!rec || rec.senderId !== sid || rec.expiresAt <= Date.now()) {',
      '          return { ok: false, error: "CLIP_GRANT_EXPIRED" };',
      '        }',
      '        if (rec.size > MAX_CLIP_READ_BYTES) {',
      '          return { ok: false, error: "FILE_TOO_LARGE", path: rec.path, name: rec.name, size: rec.size, mime: rec.mime };',
      '        }',
      '        try {',
      '          const buf = await _fs.promises.readFile(rec.path);',
      '          return { ok: true, name: rec.name, path: rec.path, size: buf.length, mime: rec.mime, bytes: new Uint8Array(buf) };',
      '        } catch (err) {',
      '          return { ok: false, error: err && err.message ? String(err.message) : "READ_FAILED", path: rec.path, name: rec.name, size: rec.size, mime: rec.mime };',
      '        }',
      '      });',
      '    }',
      '    const triggerClipFilePaste = (wc) => {',
      '      try { wc.executeJavaScript("window.dispatchEvent(new CustomEvent(\\"cb-paste-clipboard-files\\"))").catch(() => {}); } catch {}',
      '    };',
    );
  }
  if (enableCtx) {
    lines.push(
      '    const attach = (wc) => {',
      '      if (!wc || wc.__cbCtxMenuAttached) return;',
      '      wc.__cbCtxMenuAttached = true;',
      '      wc.on("context-menu", (_ev, params) => {',
      '        try {',
      '          const p = params || {};',
      '          const ef = p.editFlags || {};',
      '          const hasSel = Boolean(p.selectionText && String(p.selectionText).trim().length > 0);',
      enableClip ? '          const hasClipFiles = readClipboardFilePaths().length > 0;' : '          const hasClipFiles = false;',
      '          const items = [];',
      '          if (p.mediaType === "image") {',
      '            items.push({ label: "复制图片", click: () => { try { wc.copyImageAt(p.x, p.y); } catch {} } });',
      '            if (p.srcURL && /^https?:\\/\\//i.test(p.srcURL)) {',
      '              items.push({ label: "复制图片链接", click: () => { try { _e.clipboard.writeText(p.srcURL); } catch {} } });',
      '            }',
      '          }',
      '          if (p.isEditable) {',
      '            if (items.length) items.push({ type: "separator" });',
      '            items.push(',
      '              { label: "撤销", role: "undo", enabled: ef.canUndo !== false },',
      '              { label: "重做", role: "redo", enabled: ef.canRedo !== false },',
      '              { type: "separator" },',
      '              { label: "剪切", role: "cut", enabled: Boolean(ef.canCut || hasSel) },',
      '              { label: "复制", role: "copy", enabled: Boolean(ef.canCopy || hasSel) },',
      enableClip
        ? '              { label: "粘贴", enabled: Boolean(ef.canPaste !== false || hasClipFiles), click: () => { if (hasClipFiles) { triggerClipFilePaste(wc); } else { try { wc.paste(); } catch {} } } },'
        : '              { label: "粘贴", role: "paste", enabled: ef.canPaste !== false },',
      '              { label: "粘贴为纯文本", role: "pasteAndMatchStyle", enabled: ef.canPaste !== false },',
      '              { type: "separator" },',
      '              { label: "全选", role: "selectAll", enabled: ef.canSelectAll !== false }',
      '            );',
      '          } else {',
      '            if (hasSel) {',
      '              if (items.length) items.push({ type: "separator" });',
      '              items.push(',
      '                { label: "复制", role: "copy", enabled: true },',
      '                { label: "全选", role: "selectAll", enabled: ef.canSelectAll !== false }',
      '              );',
      '            }',
      ...(enableClip
        ? [
          '            if (hasClipFiles) {',
          '              if (items.length) items.push({ type: "separator" });',
          '              items.push({ label: "粘贴文件到输入框", click: () => triggerClipFilePaste(wc) });',
          '            }',
        ]
        : []),
      '          }',
      '          if (items.length > 0) {',
      '            const win = (_e.BrowserWindow && typeof _e.BrowserWindow.fromWebContents === "function")',
      '              ? (_e.BrowserWindow.fromWebContents(wc) || undefined)',
      '              : undefined;',
      '            _e.Menu.buildFromTemplate(items).popup({ window: win });',
      '          }',
      '        } catch { /* ignore */ }',
      '      });',
      '    };',
      '    _e.app.on("web-contents-created", (_ev, wc) => attach(wc));',
      '    if (typeof _e.webContents?.getAllWebContents === "function") {',
      '      for (const wc of _e.webContents.getAllWebContents()) attach(wc);',
      '    }',
    );
  }
  lines.push('  } catch { /* ignore */ }');
  return lines.map((line) => `${prefix}${line}`).join('\n');
}

function buildMainContextMenuSnippet(features) {
  const f = normalizePatchFeatures(features);
  const enableCtx = f.contextMenu === true;
  const enableClip = f.universalPaste === true;
  if (!enableCtx && !enableClip) return '';
  return [
    MAIN_CTX_MENU_START,
    '(function () {',
    '  if (global.__CB_AIONUI_CTX_MENU__) return;',
    '  global.__CB_AIONUI_CTX_MENU__ = true;',
    buildContextMenuAttachBody({
      electronExpr: 'require("electron")',
      fsExpr: 'require("node:fs")',
      pathExpr: 'require("node:path")',
      cryptoExpr: 'require("node:crypto")',
      prefix: '',
      enableCtx,
      enableClip,
    }),
    '})();',
    MAIN_CTX_MENU_END,
  ].join('\n');
}

/** ESM 兼容版本：当未来 AionUi 主进程迁移到 ES Module 时通过动态 import 挂载。 */
function buildMainContextMenuEsmSnippet(features) {
  const f = normalizePatchFeatures(features);
  const enableCtx = f.contextMenu === true;
  const enableClip = f.universalPaste === true;
  if (!enableCtx && !enableClip) return '';
  return [
    MAIN_CTX_MENU_START,
    '(function () {',
    '  if (globalThis.__CB_AIONUI_CTX_MENU__) return;',
    '  globalThis.__CB_AIONUI_CTX_MENU__ = true;',
    '  Promise.all([import("electron"), import("node:fs"), import("node:path"), import("node:crypto")]).then(([_m, _fm, _pm, _cm]) => {',
    buildContextMenuAttachBody({
      electronExpr: '(_m && _m.default) ? _m.default : _m',
      fsExpr: '(_fm && _fm.default) ? _fm.default : _fm',
      pathExpr: '(_pm && _pm.default) ? _pm.default : _pm',
      cryptoExpr: '(_cm && _cm.default) ? _cm.default : _cm',
      prefix: '  ',
      enableCtx,
      enableClip,
    }),
    '  }).catch(() => {});',
    '})();',
    MAIN_CTX_MENU_END,
  ].join('\n');
}

function applyMarkedBlock(src, startTag, endTag, block) {
  if (src.includes(startTag) && src.includes(endTag)) {
    return src.replace(
      new RegExp(`${escapeRegExp(startTag)}[\\s\\S]*?${escapeRegExp(endTag)}`),
      block,
    );
  }
  return `${src.replace(/\s*$/, '')}\n${block}\n`;
}

function isJsSourceCommonJs(src) {
  try {
    new vm.Script(src, { filename: 'probe-cjs.js' });
    return true;
  } catch {
    return false;
  }
}

function injectMainContextMenu(jsText, features) {
  const f = normalizePatchFeatures(features);
  if (!f.contextMenu && !f.universalPaste) return null;
  const src = String(jsText || '');
  if (isJsSourceCommonJs(src)) {
    const block = buildMainContextMenuSnippet(f);
    if (!block) return null;
    const next = applyMarkedBlock(src, MAIN_CTX_MENU_START, MAIN_CTX_MENU_END, block);
    try {
      new vm.Script(next, { filename: 'main-index.js' });
      return next;
    } catch {
      return null;
    }
  }
  if (/\b(?:import|export)\b/.test(src)) {
    const block = buildMainContextMenuEsmSnippet(f);
    if (!block) return null;
    try {
      new vm.Script(block, { filename: 'main-context-menu-esm.js' });
    } catch {
      return null;
    }
    return applyMarkedBlock(src, MAIN_CTX_MENU_START, MAIN_CTX_MENU_END, block);
  }
  return null;
}

function buildPreloadClipboardSnippet() {
  return [
    PRELOAD_CLIP_START,
    '(function () {',
    '  if (globalThis.__CB_PRELOAD_CLIP__) return;',
    '  globalThis.__CB_PRELOAD_CLIP__ = true;',
    '  try {',
    '    const _e = require("electron");',
    '    if (_e && _e.contextBridge && _e.ipcRenderer) {',
    '      _e.contextBridge.exposeInMainWorld("__cbClipboard", {',
    '        readFiles: () => _e.ipcRenderer.invoke("cb:read-clipboard-files"),',
    '        readFileBytes: (id) => _e.ipcRenderer.invoke("cb:read-clipboard-file-bytes", { id }),',
    '      });',
    '    }',
    '  } catch { /* ignore */ }',
    '})();',
    PRELOAD_CLIP_END,
  ].join('\n');
}

function buildPreloadClipboardEsmSnippet() {
  return [
    PRELOAD_CLIP_START,
    '(function () {',
    '  if (globalThis.__CB_PRELOAD_CLIP__) return;',
    '  globalThis.__CB_PRELOAD_CLIP__ = true;',
    '  import("electron").then((_m) => {',
    '    const _e = (_m && _m.default) ? _m.default : _m;',
    '    if (_e && _e.contextBridge && _e.ipcRenderer) {',
    '      _e.contextBridge.exposeInMainWorld("__cbClipboard", {',
    '        readFiles: () => _e.ipcRenderer.invoke("cb:read-clipboard-files"),',
    '        readFileBytes: (id) => _e.ipcRenderer.invoke("cb:read-clipboard-file-bytes", { id }),',
    '      });',
    '    }',
    '  }).catch(() => {});',
    '})();',
    PRELOAD_CLIP_END,
  ].join('\n');
}

function injectPreloadClipboard(jsText) {
  const src = String(jsText || '');
  if (!src) return null;
  if (isJsSourceCommonJs(src)) {
    const block = buildPreloadClipboardSnippet();
    const next = applyMarkedBlock(src, PRELOAD_CLIP_START, PRELOAD_CLIP_END, block);
    try {
      new vm.Script(next, { filename: 'preload-index.js' });
      return next;
    } catch {
      return null;
    }
  }
  if (/\b(?:import|export)\b/.test(src)) {
    const block = buildPreloadClipboardEsmSnippet();
    try {
      new vm.Script(block, { filename: 'preload-clip-esm.js' });
    } catch {
      return null;
    }
    return applyMarkedBlock(src, PRELOAD_CLIP_START, PRELOAD_CLIP_END, block);
  }
  return null;
}

function injectHtml(html) {
  const marker = `${ANCHOR_START}<script src="./${SCRIPT_NAME}" defer></script>${ANCHOR_END}`;
  if (html.includes(ANCHOR_START) && html.includes(ANCHOR_END)) {
    return html.replace(
      new RegExp(`${ANCHOR_START}[\\s\\S]*?${ANCHOR_END}`),
      marker,
    );
  }
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${marker}\n</body>`);
  }
  return `${html}\n${marker}\n`;
}

function asarContainsAnchor(asarPath) {
  try {
    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = parseAsarHeader(fd);
      const indexNode = getNodeByPath(parsed.headerObj, 'out/renderer/index.html');
      if (!indexNode || indexNode.offset == null) return false;
      const size = Number(indexNode.size);
      const offset = parsed.dataOffset + Number(indexNode.offset);
      const buf = Buffer.alloc(size);
      fs.readSync(fd, buf, 0, size, offset);
      return buf.toString('utf8').includes(ANCHOR_START);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function copyFileChunked(src, dest) {
  await fsp.copyFile(src, dest);
}

function isLockedError(err) {
  const msg = String(err && err.message ? err.message : err);
  return /EPERM|EBUSY|EACCES|locked|busy/i.test(msg);
}

/** 检测本机 AionUi.exe 进程是否正在运行（Windows）。 */
function isAionUiProcessRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq AionUi.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
    });
    return /AionUi\.exe/i.test(String((r && r.stdout) || ''));
  } catch {
    return false;
  }
}

/**
 * 检测 app.asar 是否正在被占用：先做零写入 r+ 探测；若为本机默认 AionUi app.asar
 * 且 r+ 未报错（Chromium 共享只读句柄仍会阻断重命名），再结合 AionUi.exe 进程状态判定。
 */
function isAsarLocked(asarPath) {
  try {
    if (!asarPath || !fs.existsSync(asarPath)) return false;
    const fd = fs.openSync(asarPath, 'r+');
    fs.closeSync(fd);
    if (process.platform === 'win32') {
      try {
        if (path.resolve(asarPath).toLowerCase() === path.resolve(defaultAionUiAsarPath()).toLowerCase()) {
          return isAionUiProcessRunning();
        }
      } catch { /* ignore path resolve issues */ }
    }
    return false;
  } catch (err) {
    return isLockedError(err);
  }
}

/** 清理同名历史失败残留的 app.asar.<pid>.tmp 临时文件。 */
function cleanupStaleAsarTmps(asarPath, maxAgeMs = 10 * 60 * 1000) {
  let removed = 0;
  try {
    if (!asarPath) return 0;
    const dir = path.dirname(asarPath);
    const base = path.basename(asarPath);
    if (!dir || !base || !fs.existsSync(dir)) return 0;
    const pat = new RegExp(`^${escapeRegExp(base)}\\.\\d+\\.tmp$`, 'i');
    const now = Date.now();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !pat.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        if (maxAgeMs <= 0 || (now - st.mtimeMs) >= maxAgeMs) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch { /* ignore busy/missing tmp */ }
    }
  } catch { /* ignore */ }
  return removed;
}

function resolvePaths(opts = {}) {
  const asarPath = opts.asarPath || defaultAionUiAsarPath();
  const backupPath = opts.backupPath || `${asarPath}.claudebridge.orig`;
  const mediaBaseUrl = opts.mediaBaseUrl || process.env.CLAUDEBRIDGE_MEDIA_BASE_URL || 'http://127.0.0.1:3080';
  let mediaToken = opts.mediaToken;
  if (mediaToken == null) {
    try {
      mediaToken = require('./media-auth').getAionUiMediaToken();
    } catch {
      mediaToken = '';
    }
  }
  const features = resolveFeatures(opts);
  return {
    asarPath,
    backupPath,
    mediaBaseUrl,
    mediaToken,
    features,
    ...(typeof opts.isLocked === 'function' ? { isLocked: opts.isLocked } : {}),
  };
}

function readEntryUtf8(fd, parsed, relPath) {
  const node = getNodeByPath(parsed.headerObj, relPath);
  if (!node || node.offset == null) return null;
  const size = Number(node.size);
  if (!Number.isFinite(size) || size < 0) return null;
  const buf = Buffer.alloc(size);
  fs.readSync(fd, buf, 0, size, parsed.dataOffset + Number(node.offset));
  return buf.toString('utf8');
}

/**
 * 单次只读扫描 app.asar 内部各增强项是否已存在且与当前代码指纹一致。
 */
function inspectAsarPatchState(asarPath, opts = {}) {
  const features = resolveFeatures(opts);
  const anyEnabled = Object.values(features).some(Boolean);
  const wantStatic = features.quotaWidget === true || features.mediaInlinePlayer === true;
  const wantMain = features.contextMenu === true || features.universalPaste === true;
  const wantPreload = features.universalPaste === true;

  const expectedScript = anyEnabled ? buildInjectedScript({ ...opts, features }) : '';
  const expectedScriptSha = anyEnabled ? sha256(Buffer.from(expectedScript, 'utf8')) : '';
  const expectedProxyBlock = wantStatic ? buildStaticProxySnippet({ ...opts, features }) : '';
  const expectedCtxCjs = wantMain ? buildMainContextMenuSnippet(features) : '';
  const expectedCtxEsm = wantMain ? buildMainContextMenuEsmSnippet(features) : '';
  const expectedPreloadCjs = wantPreload ? buildPreloadClipboardSnippet() : '';
  const expectedPreloadEsm = wantPreload ? buildPreloadClipboardEsmSnippet() : '';
  const details = {
    indexAnchored: false,
    scriptExists: false,
    scriptUpToDate: false,
    staticProxyApplicable: false,
    staticProxyAnchored: false,
    staticProxyUpToDate: false,
    mainCtxApplicable: false,
    mainCtxAnchored: false,
    mainCtxUpToDate: false,
    preloadClipApplicable: false,
    preloadClipAnchored: false,
    preloadClipUpToDate: false,
  };
  try {
    const fd = fs.openSync(asarPath, 'r');
    try {
      const parsed = parseAsarHeader(fd);
      const htmlText = readEntryUtf8(fd, parsed, 'out/renderer/index.html');
      if (typeof htmlText === 'string') {
        details.indexAnchored = htmlText.includes(ANCHOR_START) && htmlText.includes(ANCHOR_END);
      }

      const scriptText = readEntryUtf8(fd, parsed, `out/renderer/${SCRIPT_NAME}`);
      if (typeof scriptText === 'string') {
        details.scriptExists = true;
        details.scriptUpToDate = anyEnabled && sha256(Buffer.from(scriptText, 'utf8')) === expectedScriptSha;
      }

      const staticRel = findStaticServerRel(parsed.headerObj);
      if (staticRel) {
        const staticText = readEntryUtf8(fd, parsed, staticRel);
        if (typeof staticText === 'string') {
          details.staticProxyAnchored = staticText.includes(STATIC_PROXY_START) && staticText.includes(STATIC_PROXY_END);
          details.staticProxyApplicable = wantStatic && injectStaticServer(staticText, { ...opts, features }) !== null;
          details.staticProxyUpToDate = wantStatic && expectedProxyBlock ? staticText.includes(expectedProxyBlock) : false;
        }
      }

      const mainText = readEntryUtf8(fd, parsed, 'out/main/index.js');
      if (typeof mainText === 'string') {
        details.mainCtxAnchored = mainText.includes(MAIN_CTX_MENU_START) && mainText.includes(MAIN_CTX_MENU_END);
        details.mainCtxApplicable = wantMain && injectMainContextMenu(mainText, features) !== null;
        details.mainCtxUpToDate = wantMain && ((expectedCtxCjs && mainText.includes(expectedCtxCjs)) || (expectedCtxEsm && mainText.includes(expectedCtxEsm)));
      }

      const preloadText = readEntryUtf8(fd, parsed, 'out/preload/index.js');
      if (typeof preloadText === 'string') {
        details.preloadClipAnchored = preloadText.includes(PRELOAD_CLIP_START) && preloadText.includes(PRELOAD_CLIP_END);
        details.preloadClipApplicable = wantPreload && injectPreloadClipboard(preloadText) !== null;
        details.preloadClipUpToDate = wantPreload && (preloadText.includes(expectedPreloadCjs) || preloadText.includes(expectedPreloadEsm));
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {
      patched: false,
      upToDate: false,
      features,
      details,
    };
  }

  let upToDate = false;
  if (!anyEnabled) {
    upToDate = Boolean(
      !details.indexAnchored
      && !details.staticProxyAnchored
      && !details.mainCtxAnchored
      && !details.preloadClipAnchored
    );
  } else {
    const staticOk = wantStatic
      ? (!details.staticProxyApplicable || details.staticProxyUpToDate)
      : !details.staticProxyAnchored;
    const mainOk = wantMain
      ? (!details.mainCtxApplicable || details.mainCtxUpToDate)
      : !details.mainCtxAnchored;
    const preloadOk = wantPreload
      ? (!details.preloadClipApplicable || details.preloadClipUpToDate)
      : !details.preloadClipAnchored;
    upToDate = Boolean(
      details.indexAnchored
      && details.scriptExists
      && details.scriptUpToDate
      && staticOk
      && mainOk
      && preloadOk
    );
  }
  return {
    patched: details.indexAnchored,
    upToDate,
    features,
    details,
  };
}

function getPatchStatus(opts = {}) {
  const resolved = resolvePaths(opts);
  const { asarPath, backupPath, features } = resolved;
  const exists = fs.existsSync(asarPath);
  const backupExists = fs.existsSync(backupPath);
  const lockCheck = typeof opts.isLocked === 'function' ? opts.isLocked : isAsarLocked;
  const locked = exists ? Boolean(lockCheck(asarPath)) : false;
  const inspection = exists
    ? inspectAsarPatchState(asarPath, resolved)
    : {
      patched: false,
      upToDate: false,
      features,
      details: {
        indexAnchored: false,
        scriptExists: false,
        scriptUpToDate: false,
        staticProxyApplicable: false,
        staticProxyAnchored: false,
        staticProxyUpToDate: false,
        mainCtxApplicable: false,
        mainCtxAnchored: false,
        mainCtxUpToDate: false,
        preloadClipApplicable: false,
        preloadClipAnchored: false,
        preloadClipUpToDate: false,
      },
    };
  const patched = inspection.patched;
  const upToDate = exists && inspection.upToDate;
  const needsRepatch = exists && !upToDate;
  const aionUiUpdated = exists && !inspection.details.indexAnchored && backupExists;
  return {
    ok: true,
    asarPath,
    backupPath,
    exists,
    backupExists,
    patched,
    upToDate,
    needsRepatch,
    aionUiUpdated,
    locked,
    features: inspection.features,
    featureCatalog: PATCH_FEATURE_CATALOG,
    details: inspection.details,
  };
}

async function rebuildPatchedAsar({ sourceAsar, destAsar, mediaBaseUrl, mediaToken, features }) {
  const f = normalizePatchFeatures(features);
  const wantStatic = f.quotaWidget === true || f.mediaInlinePlayer === true;
  const wantMain = f.contextMenu === true || f.universalPaste === true;
  const wantPreload = f.universalPaste === true;
  const fd = fs.openSync(sourceAsar, 'r');
  let parsed;
  try {
    parsed = parseAsarHeader(fd);
  } finally {
    fs.closeSync(fd);
  }

  const headerObj = JSON.parse(JSON.stringify(parsed.headerObj));
  const indexRel = 'out/renderer/index.html';
  const scriptRel = `out/renderer/${SCRIPT_NAME}`;
  const indexNode = getNodeByPath(headerObj, indexRel);
  if (!indexNode || indexNode.offset == null) {
    throw new Error('ASAR missing out/renderer/index.html');
  }

  const warnings = [];

  // Read original index.html
  const srcFd = fs.openSync(sourceAsar, 'r');
  let indexBuf;
  try {
    const size = Number(indexNode.size);
    const offset = parsed.dataOffset + Number(indexNode.offset);
    indexBuf = Buffer.alloc(size);
    fs.readSync(srcFd, indexBuf, 0, size, offset);
  } finally {
    fs.closeSync(srcFd);
  }

  const newHtml = Buffer.from(injectHtml(indexBuf.toString('utf8')), 'utf8');
  const newScript = Buffer.from(buildInjectedScript({ mediaBaseUrl, mediaToken, features: f }), 'utf8');

  const staticRel = wantStatic ? findStaticServerRel(headerObj) : null;
  let staticNode = null;
  let newStaticBuf = null;
  if (staticRel) {
    staticNode = getNodeByPath(headerObj, staticRel);
    const sFd = fs.openSync(sourceAsar, 'r');
    let staticOrigBuf;
    try {
      const sSize = Number(staticNode.size);
      const sOff = parsed.dataOffset + Number(staticNode.offset);
      staticOrigBuf = Buffer.alloc(sSize);
      fs.readSync(sFd, staticOrigBuf, 0, sSize, sOff);
    } finally {
      fs.closeSync(sFd);
    }
    const patchedStatic = injectStaticServer(staticOrigBuf.toString('utf8'), { mediaBaseUrl, mediaToken, features: f });
    if (patchedStatic != null) {
      newStaticBuf = Buffer.from(patchedStatic, 'utf8');
    } else {
      warnings.push('static-proxy-skipped');
    }
  }

  const mainRel = 'out/main/index.js';
  const mainNode = wantMain ? getNodeByPath(headerObj, mainRel) : null;
  let newMainBuf = null;
  if (mainNode && mainNode.offset != null) {
    const mFd = fs.openSync(sourceAsar, 'r');
    let mainOrigBuf;
    try {
      const mSize = Number(mainNode.size);
      const mOff = parsed.dataOffset + Number(mainNode.offset);
      mainOrigBuf = Buffer.alloc(mSize);
      fs.readSync(mFd, mainOrigBuf, 0, mSize, mOff);
    } finally {
      fs.closeSync(mFd);
    }
    const patchedMain = injectMainContextMenu(mainOrigBuf.toString('utf8'), f);
    if (patchedMain != null) {
      newMainBuf = Buffer.from(patchedMain, 'utf8');
    } else {
      warnings.push('main-context-menu-skipped');
    }
  }

  const preloadRel = 'out/preload/index.js';
  const preloadNode = wantPreload ? getNodeByPath(headerObj, preloadRel) : null;
  let newPreloadBuf = null;
  if (preloadNode && preloadNode.offset != null) {
    const pFd = fs.openSync(sourceAsar, 'r');
    let preloadOrigBuf;
    try {
      const pSize = Number(preloadNode.size);
      const pOff = parsed.dataOffset + Number(preloadNode.offset);
      preloadOrigBuf = Buffer.alloc(pSize);
      fs.readSync(pFd, preloadOrigBuf, 0, pSize, pOff);
    } finally {
      fs.closeSync(pFd);
    }
    const patchedPreload = injectPreloadClipboard(preloadOrigBuf.toString('utf8'));
    if (patchedPreload != null) {
      newPreloadBuf = Buffer.from(patchedPreload, 'utf8');
    } else {
      warnings.push('preload-clipboard-skipped');
    }
  }

  // Compute max end offset of existing file payloads (skip unpacked)
  const all = [];
  walkFiles(headerObj, '', all);
  let computedMaxEnd = 0;
  for (const ent of all) {
    const n = ent.node;
    if (!n || n.unpacked || n.offset == null) continue;
    const end = Number(n.offset) + Number(n.size || 0);
    if (end > computedMaxEnd) computedMaxEnd = end;
  }
  // 保底：旧数据区一字节不漏（含填充）
  const sourceBodyLen = Math.max(0, fs.statSync(sourceAsar).size - parsed.dataOffset);
  const maxEnd = Math.max(computedMaxEnd, sourceBodyLen);

  // Spec: append only modified/new files at end, update size/offset/integrity
  // Electron C++ Archive: size=Number(整数), offset=十进制 String
  const newIndexOffset = maxEnd;
  const newScriptOffset = newIndexOffset + newHtml.length;
  const newStaticOffset = newScriptOffset + newScript.length;
  const newMainOffset = newStaticOffset + (newStaticBuf ? newStaticBuf.length : 0);
  const newPreloadOffset = newMainOffset + (newMainBuf ? newMainBuf.length : 0);

  indexNode.size = newHtml.length;
  indexNode.offset = String(newIndexOffset);
  indexNode.integrity = integrityOf(newHtml);

  ensureDirNode(headerObj, 'out/renderer');
  const renderer = getNodeByPath(headerObj, 'out/renderer');
  renderer.files[SCRIPT_NAME] = {
    size: newScript.length,
    offset: String(newScriptOffset),
    integrity: integrityOf(newScript),
  };

  if (staticNode && newStaticBuf) {
    staticNode.size = newStaticBuf.length;
    staticNode.offset = String(newStaticOffset);
    staticNode.integrity = integrityOf(newStaticBuf);
  }
  if (mainNode && newMainBuf) {
    mainNode.size = newMainBuf.length;
    mainNode.offset = String(newMainOffset);
    mainNode.integrity = integrityOf(newMainBuf);
  }
  if (preloadNode && newPreloadBuf) {
    preloadNode.size = newPreloadBuf.length;
    preloadNode.offset = String(newPreloadOffset);
    preloadNode.integrity = integrityOf(newPreloadBuf);
  }

  const headerBuf = buildHeaderBuffer(headerObj);
  const tmp = `${destAsar}.${process.pid}.tmp`;
  try {
    const outFd = fs.openSync(tmp, 'w');
    try {
      let writePos = 0;
      const writeAt = (buf) => {
        fs.writeSync(outFd, buf, 0, buf.length, writePos);
        writePos += buf.length;
      };
      writeAt(headerBuf);
      // Copy old data body (payload offsets are relative to data start)
      const inFd = fs.openSync(sourceAsar, 'r');
      try {
        let remaining = maxEnd;
        let readPos = parsed.dataOffset;
        const chunk = Buffer.alloc(CHUNK);
        while (remaining > 0) {
          const n = Math.min(CHUNK, remaining);
          const got = fs.readSync(inFd, chunk, 0, n, readPos);
          if (got <= 0) break;
          fs.writeSync(outFd, chunk, 0, got, writePos);
          writePos += got;
          readPos += got;
          remaining -= got;
        }
      } finally {
        fs.closeSync(inFd);
      }
      // Append new files
      writeAt(newHtml);
      writeAt(newScript);
      if (newStaticBuf) writeAt(newStaticBuf);
      if (newMainBuf) writeAt(newMainBuf);
      if (newPreloadBuf) writeAt(newPreloadBuf);
    } finally {
      fs.closeSync(outFd);
    }

    // Verify tmp
    const verifyFd = fs.openSync(tmp, 'r');
    try {
      const v = parseAsarHeader(verifyFd);
      const vIndex = getNodeByPath(v.headerObj, indexRel);
      const vScript = getNodeByPath(v.headerObj, scriptRel);
      if (!vIndex || !vScript) throw new Error('verify missing entries');
      if (typeof vIndex.size !== 'number' || typeof vIndex.offset !== 'string') {
        throw new Error('verify index size/offset types invalid');
      }
      if (typeof vScript.size !== 'number' || typeof vScript.offset !== 'string') {
        throw new Error('verify script size/offset types invalid');
      }
      const ib = Buffer.alloc(Number(vIndex.size));
      fs.readSync(verifyFd, ib, 0, ib.length, v.dataOffset + Number(vIndex.offset));
      const sb = Buffer.alloc(Number(vScript.size));
      fs.readSync(verifyFd, sb, 0, sb.length, v.dataOffset + Number(vScript.offset));
      if (sha256(ib) !== sha256(newHtml)) throw new Error('index hash mismatch');
      if (sha256(sb) !== sha256(newScript)) throw new Error('script hash mismatch');
      if (!ib.toString('utf8').includes(ANCHOR_START)) throw new Error('anchor missing after patch');
      if (staticRel && newStaticBuf) {
        const vStatic = getNodeByPath(v.headerObj, staticRel);
        if (!vStatic || typeof vStatic.size !== 'number' || typeof vStatic.offset !== 'string') {
          throw new Error('verify static-server size/offset invalid');
        }
        const stb = Buffer.alloc(Number(vStatic.size));
        fs.readSync(verifyFd, stb, 0, stb.length, v.dataOffset + Number(vStatic.offset));
        if (sha256(stb) !== sha256(newStaticBuf)) throw new Error('static-server hash mismatch');
        if (!stb.toString('utf8').includes(STATIC_PROXY_START)) throw new Error('static-server proxy anchor missing');
      }
      if (mainNode && newMainBuf) {
        const vMain = getNodeByPath(v.headerObj, mainRel);
        if (!vMain || typeof vMain.size !== 'number' || typeof vMain.offset !== 'string') {
          throw new Error('verify main/index.js size/offset invalid');
        }
        const mtb = Buffer.alloc(Number(vMain.size));
        fs.readSync(verifyFd, mtb, 0, mtb.length, v.dataOffset + Number(vMain.offset));
        if (sha256(mtb) !== sha256(newMainBuf)) throw new Error('main/index.js hash mismatch');
        if (!mtb.toString('utf8').includes(MAIN_CTX_MENU_START)) throw new Error('main context-menu anchor missing');
      }
      if (preloadNode && newPreloadBuf) {
        const vPreload = getNodeByPath(v.headerObj, preloadRel);
        if (!vPreload || typeof vPreload.size !== 'number' || typeof vPreload.offset !== 'string') {
          throw new Error('verify preload/index.js size/offset invalid');
        }
        const ptb = Buffer.alloc(Number(vPreload.size));
        fs.readSync(verifyFd, ptb, 0, ptb.length, v.dataOffset + Number(vPreload.offset));
        if (sha256(ptb) !== sha256(newPreloadBuf)) throw new Error('preload/index.js hash mismatch');
        if (!ptb.toString('utf8').includes(PRELOAD_CLIP_START)) throw new Error('preload clipboard anchor missing');
      }
      const pkg = getNodeByPath(v.headerObj, 'package.json');
      if (pkg && pkg.offset != null) {
        const pb = Buffer.alloc(Number(pkg.size));
        fs.readSync(verifyFd, pb, 0, pb.length, v.dataOffset + Number(pkg.offset));
        JSON.parse(pb.toString('utf8'));
      }
    } finally {
      fs.closeSync(verifyFd);
    }

    await fsp.rename(tmp, destAsar);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }

  return {
    ok: true,
    applied: {
      html: true,
      script: true,
      staticProxy: Boolean(newStaticBuf),
      mainContextMenu: Boolean(newMainBuf),
      preloadClipboard: Boolean(newPreloadBuf),
    },
    warnings,
  };
}

async function installPatch(opts = {}) {
  const { asarPath, backupPath, mediaBaseUrl, mediaToken, features } = resolvePaths(opts);
  const allowRestart = opts.allowRestart === true;
  if (!fs.existsSync(asarPath)) {
    return { ok: false, error: '未找到 AionUi app.asar', asarPath };
  }

  if (!Object.values(features).some(Boolean)) {
    const unres = await uninstallPatch(opts);
    return {
      ...unres,
      patched: false,
      uninstalledAll: true,
      features,
    };
  }

  // Fail-fast before copying 300MB backup or building a large tmp when AionUi locks app.asar
  const lockCheck = typeof opts.isLocked === 'function' ? opts.isLocked : isAsarLocked;
  if (!allowRestart && Boolean(lockCheck(asarPath))) {
    return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试', asarPath };
  }

  try {
    if (!fs.existsSync(backupPath)) {
      await copyFileChunked(asarPath, backupPath);
    } else if (!asarContainsAnchor(asarPath)) {
      // AionUi updated / fresh asar without our anchor → refresh .orig from current
      await copyFileChunked(asarPath, backupPath);
    }

    const source = asarContainsAnchor(asarPath) && fs.existsSync(backupPath)
      ? backupPath
      : (fs.existsSync(backupPath) ? backupPath : asarPath);

    // Always build from .orig when available
    const buildFrom = fs.existsSync(backupPath) ? backupPath : asarPath;
    const built = await rebuildPatchedAsar({
      sourceAsar: buildFrom,
      destAsar: asarPath,
      mediaBaseUrl,
      mediaToken,
      features,
    });
    const cleanedTmps = cleanupStaleAsarTmps(asarPath, 60 * 1000);

    return {
      ok: true,
      asarPath,
      backupPath,
      patched: true,
      source: buildFrom === backupPath ? 'orig' : 'asar',
      unusedSource: source,
      features,
      applied: built.applied,
      warnings: built.warnings,
      cleanedTmps,
    };
  } catch (err) {
    if (isLockedError(err)) {
      if (!allowRestart) {
        return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试', asarPath };
      }
      softCloseAionUi();
      try {
        if (!fs.existsSync(backupPath) || !asarContainsAnchor(asarPath)) {
          await copyFileChunked(asarPath, backupPath);
        }
        const buildFrom = fs.existsSync(backupPath) ? backupPath : asarPath;
        const built = await rebuildPatchedAsar({
          sourceAsar: buildFrom,
          destAsar: asarPath,
          mediaBaseUrl,
          mediaToken,
          features,
        });
        cleanupStaleAsarTmps(asarPath, 60 * 1000);
        try {
          const acpBridge = require('./acp-bridge');
          if (typeof acpBridge.openAionUi === 'function') acpBridge.openAionUi();
        } catch { /* */ }
        return {
          ok: true,
          asarPath,
          backupPath,
          patched: true,
          restarted: true,
          features,
          applied: built.applied,
          warnings: built.warnings,
        };
      } catch (err2) {
        return {
          ok: false,
          needsRestart: true,
          error: err2 && err2.message ? String(err2.message) : String(err2),
          asarPath,
        };
      }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err), asarPath };
  }
}

async function uninstallPatch(opts = {}) {
  const { asarPath, backupPath } = resolvePaths(opts);
  const allowRestart = opts.allowRestart === true;
  if (!fs.existsSync(backupPath)) {
    return { ok: false, error: '未找到备份 app.asar.claudebridge.orig', backupPath };
  }
  try {
    await copyFileChunked(backupPath, asarPath);
    return { ok: true, asarPath, restored: true };
  } catch (err) {
    if (isLockedError(err)) {
      if (!allowRestart) {
        return { ok: false, needsRestart: true, error: 'AionUi 文件被占用，请关闭后重试' };
      }
      softCloseAionUi();
      try {
        await copyFileChunked(backupPath, asarPath);
        try {
          const acpBridge = require('./acp-bridge');
          if (typeof acpBridge.openAionUi === 'function') acpBridge.openAionUi();
        } catch { /* */ }
        return { ok: true, asarPath, restored: true, restarted: true };
      } catch (err2) {
        return { ok: false, needsRestart: true, error: err2 && err2.message ? String(err2.message) : String(err2) };
      }
    }
    return { ok: false, error: err && err.message ? String(err.message) : String(err) };
  }
}

/**
 * 创建 AionUi 补丁后台守护器：监听/轮询 app.asar 变化；若更新后未锁定则立即静默重打，
 * 若正在运行被占用则只标记待补丁并在关闭解锁瞬间补回，绝不强杀正在聊天的 AionUi。
 */
function createPatchGuardian(opts = {}) {
  const pollIntervalMs = Number(opts.pollIntervalMs) > 0 ? Number(opts.pollIntervalMs) : 5 * 60 * 1000;
  const unlockPollMs = Number(opts.unlockPollMs) > 0 ? Number(opts.unlockPollMs) : 10 * 1000;
  const watchDebounceMs = Number(opts.watchDebounceMs) > 0 ? Number(opts.watchDebounceMs) : 2500;
  const enableWatch = opts.enableWatch !== false;
  const logFn = typeof opts.log === 'function' ? opts.log : () => {};

  const state = {
    running: false,
    state: 'idle',
    pendingRepatch: false,
    lastCheckAt: null,
    lastReason: null,
    lastPatchedAt: null,
    lastError: null,
    repatchCount: 0,
    lastWarnings: [],
  };

  let _busy = null;
  let _pollTimer = null;
  let _unlockTimer = null;
  let _watchTimer = null;
  let _watcher = null;

  function clearUnlockTimer() {
    if (_unlockTimer) {
      clearInterval(_unlockTimer);
      _unlockTimer = null;
    }
  }

  function ensureUnlockTimer() {
    if (_unlockTimer || !state.running) return;
    _unlockTimer = setInterval(() => {
      checkNow('unlock_poll').catch(() => {});
    }, unlockPollMs);
    if (_unlockTimer && typeof _unlockTimer.unref === 'function') _unlockTimer.unref();
  }

  function checkNow(reason = 'manual') {
    if (_busy) return _busy;
    const job = (async () => {
      await Promise.resolve();
      const resolved = resolvePaths(opts);
      state.lastCheckAt = new Date().toISOString();
      state.lastReason = String(reason || 'manual');
      try {
        cleanupStaleAsarTmps(resolved.asarPath);
        const st = getPatchStatus(resolved);
        if (!st.exists) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'missing';
          state.lastError = null;
          return { ...st, action: 'missing', guard: getState() };
        }
        if (st.upToDate) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'up_to_date';
          state.lastError = null;
          return { ...st, action: 'none', guard: getState() };
        }
        if (st.locked) {
          const firstEnter = !state.pendingRepatch;
          state.pendingRepatch = true;
          state.state = 'pending_unlock';
          state.lastError = null;
          ensureUnlockTimer();
          if (firstEnter) {
            logFn(`[aionui-patch-guard] detected unpatched/outdated app.asar while AionUi is running (reason=${state.lastReason}); waiting for exit`);
          }
          return { ...st, action: 'deferred_locked', guard: getState() };
        }

        const res = await installPatch({ ...resolved, allowRestart: false });
        if (res && res.ok) {
          clearUnlockTimer();
          state.pendingRepatch = false;
          state.state = 'repatched';
          state.lastPatchedAt = new Date().toISOString();
          state.lastError = null;
          state.repatchCount += 1;
          state.lastWarnings = Array.isArray(res.warnings) ? [...res.warnings] : [];
          logFn(`[aionui-patch-guard] auto-repatched app.asar cleanly (reason=${state.lastReason}, count=${state.repatchCount})`);
          const after = getPatchStatus(resolved);
          return { ...after, action: 'repatched', install: res, guard: getState() };
        }
        if (res && res.needsRestart) {
          const firstEnter = !state.pendingRepatch;
          state.pendingRepatch = true;
          state.state = 'pending_unlock';
          state.lastError = null;
          ensureUnlockTimer();
          if (firstEnter) {
            logFn(`[aionui-patch-guard] repatch deferred because app.asar became locked (reason=${state.lastReason})`);
          }
          return { ...st, action: 'deferred_locked', install: res, guard: getState() };
        }
        state.state = 'error';
        state.lastError = (res && res.error) ? String(res.error) : 'patch failed';
        logFn(`[aionui-patch-guard] auto-repatch error: ${state.lastError}`);
        return { ...st, action: 'error', install: res, guard: getState() };
      } catch (err) {
        state.state = 'error';
        state.lastError = err && err.message ? String(err.message) : String(err);
        logFn(`[aionui-patch-guard] check exception: ${state.lastError}`);
        return { ok: false, error: state.lastError, action: 'error', guard: getState() };
      } finally {
        _busy = null;
      }
    })();
    _busy = job;
    return job;
  }

  function start() {
    if (state.running) return getState();
    state.running = true;
    const resolved = resolvePaths(opts);
    const dir = path.dirname(resolved.asarPath);
    const targetBase = path.basename(resolved.asarPath).toLowerCase();

    if (enableWatch && dir && fs.existsSync(dir)) {
      try {
        _watcher = fs.watch(dir, { persistent: false }, (_ev, filename) => {
          if (filename && String(filename).toLowerCase() !== targetBase) return;
          if (_watchTimer) clearTimeout(_watchTimer);
          _watchTimer = setTimeout(() => {
            _watchTimer = null;
            checkNow('fs_watch').catch(() => {});
          }, watchDebounceMs);
          if (_watchTimer && typeof _watchTimer.unref === 'function') _watchTimer.unref();
        });
        _watcher.on('error', () => { /* ignore watcher teardown/perm errors */ });
      } catch { /* ignore watch unavailable */ }
    }

    _pollTimer = setInterval(() => {
      checkNow('poll').catch(() => {});
    }, pollIntervalMs);
    if (_pollTimer && typeof _pollTimer.unref === 'function') _pollTimer.unref();

    checkNow('start').catch(() => {});
    return getState();
  }

  function stop() {
    state.running = false;
    clearUnlockTimer();
    if (_pollTimer) {
      clearInterval(_pollTimer);
      _pollTimer = null;
    }
    if (_watchTimer) {
      clearTimeout(_watchTimer);
      _watchTimer = null;
    }
    if (_watcher) {
      try { _watcher.close(); } catch { /* */ }
      _watcher = null;
    }
    return getState();
  }

  function getState() {
    return { ...state, lastWarnings: [...state.lastWarnings] };
  }

  return { start, stop, checkNow, getState };
}

let _defaultGuardian = null;
let _logonTaskCache = { at: 0, key: '', value: null };

function defaultEnsureScriptPath() {
  return path.resolve(__dirname, '..', 'scripts', 'ensure-aionui-patch.ps1');
}

/** 查询 Windows 开机自愈计划任务状态（15 秒缓存，避免高频轮询反复拉起 schtasks）。 */
function getLogonGuardTaskStatus({ taskName = DEFAULT_LOGON_GUARD_TASK, forceRefresh = false } = {}) {
  const tn = String(taskName || DEFAULT_LOGON_GUARD_TASK).trim() || DEFAULT_LOGON_GUARD_TASK;
  const scriptPath = defaultEnsureScriptPath();
  if (process.platform !== 'win32') {
    return { supported: false, exists: false, state: 'unsupported', taskName: tn, scriptPath };
  }
  const now = Date.now();
  if (!forceRefresh && _logonTaskCache.value && _logonTaskCache.key === tn && (now - _logonTaskCache.at) < 15000) {
    return _logonTaskCache.value;
  }
  let exists = false;
  let state = 'missing';
  try {
    const safeTn = tn.replace(/'/g, "''");
    const cmd = `$t = Get-ScheduledTask -TaskName '${safeTn}' -ErrorAction SilentlyContinue; if ($t) { Write-Output ('STATE=' + $t.State) } else { Write-Output 'STATE=MISSING' }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
    });
    const out = String((r && r.stdout) || '');
    const m = out.match(/STATE=([A-Za-z]+)/);
    const rawState = m ? m[1].trim().toLowerCase() : 'missing';
    if (r && r.status === 0 && rawState !== 'missing') {
      exists = true;
      state = rawState;
    }
  } catch {
    exists = false;
    state = 'error';
  }
  const res = { supported: true, exists, state, taskName: tn, scriptPath };
  _logonTaskCache = { at: now, key: tn, value: res };
  return res;
}

/** 注册或更新 Windows 登录自动自愈计划任务（指向当前目录可移植 ensure-aionui-patch.ps1）。 */
function registerLogonGuardTask({ taskName = DEFAULT_LOGON_GUARD_TASK, scriptPath } = {}) {
  const tn = String(taskName || DEFAULT_LOGON_GUARD_TASK).trim() || DEFAULT_LOGON_GUARD_TASK;
  const script = scriptPath ? path.resolve(String(scriptPath)) : defaultEnsureScriptPath();
  if (process.platform !== 'win32') {
    return { ok: false, supported: false, error: '仅 Windows 支持注册开机计划任务', taskName: tn, scriptPath: script };
  }
  if (!fs.existsSync(script)) {
    return { ok: false, supported: true, error: `找不到守护脚本：${script}`, taskName: tn, scriptPath: script };
  }
  // 任务名仅允许安全字符，防止拼接 PowerShell 命令注入
  if (!/^[A-Za-z0-9._-]+$/.test(tn)) {
    return { ok: false, supported: true, error: '非法计划任务名称', taskName: tn, scriptPath: script };
  }
  const psScript = [
    '$ErrorActionPreference = "Stop"',
    `$tn = '${tn}'`,
    `$sp = '${script.replace(/'/g, "''")}'`,
    '$arg = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$sp`""',
    '$act = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg',
    '$trg = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME',
    '$set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)',
    'Register-ScheduledTask -TaskName $tn -Action $act -Trigger $trg -Settings $set -Force | Out-Null',
    'Write-Output "REGISTERED"',
  ].join('\n');
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  _logonTaskCache = { at: 0, key: '', value: null };
  if (r.status !== 0 || !/REGISTERED/.test(String(r.stdout || ''))) {
    const err = String(r.stderr || r.stdout || r.error?.message || '注册失败').trim().slice(0, 300);
    return { ok: false, supported: true, error: err, taskName: tn, scriptPath: script };
  }
  return {
    ok: true,
    supported: true,
    taskName: tn,
    scriptPath: script,
    status: getLogonGuardTaskStatus({ taskName: tn, forceRefresh: true }),
  };
}

function startAionUiPatchGuard(opts = {}) {
  if (!_defaultGuardian) {
    _defaultGuardian = createPatchGuardian(opts);
  }
  _defaultGuardian.start();
  return _defaultGuardian;
}

function stopAionUiPatchGuard() {
  if (_defaultGuardian) {
    _defaultGuardian.stop();
  }
  return getPatchGuardState();
}

function getPatchGuardState() {
  return _defaultGuardian
    ? _defaultGuardian.getState()
    : {
      running: false,
      state: 'stopped',
      pendingRepatch: false,
      lastCheckAt: null,
      lastReason: null,
      lastPatchedAt: null,
      lastError: null,
      repatchCount: 0,
      lastWarnings: [],
    };
}

module.exports = {
  ANCHOR_START,
  ANCHOR_END,
  SCRIPT_NAME,
  STATIC_PROXY_START,
  STATIC_PROXY_END,
  MAIN_CTX_MENU_START,
  MAIN_CTX_MENU_END,
  PRELOAD_CLIP_START,
  PRELOAD_CLIP_END,
  DEFAULT_LOGON_GUARD_TASK,
  PATCH_FEATURE_CATALOG,
  normalizePatchFeatures,
  getPatchStatus,
  inspectAsarPatchState,
  installPatch,
  uninstallPatch,
  parseAsarHeader,
  buildHeaderBuffer,
  injectHtml,
  buildInjectedScript,
  findStaticServerRel,
  injectStaticServer,
  buildMainContextMenuSnippet,
  buildMainContextMenuEsmSnippet,
  injectMainContextMenu,
  buildPreloadClipboardSnippet,
  injectPreloadClipboard,
  integrityOf,
  defaultAionUiAsarPath,
  asarContainsAnchor,
  isAionUiProcessRunning,
  isAsarLocked,
  cleanupStaleAsarTmps,
  createPatchGuardian,
  startAionUiPatchGuard,
  stopAionUiPatchGuard,
  getPatchGuardState,
  getLogonGuardTaskStatus,
  registerLogonGuardTask,
};
