'use strict';
/**
 * SSH secrets: always in process memory while the workbench runs.
 * Optional encrypted disk store when the user checks「记住密码（落盘）」.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const cfg = require('../config');

const TTL_MS = 2 * 60 * 60 * 1000;
const store = new Map(); // key -> record
const tickets = new Map(); // ticket -> { key, expires, used }
let askServer = null;
let askPort = 0;

const SECRETS_DIR = path.join(cfg.WIZARD_DIR || path.join(cfg.TAKT_HOME, 'wizard'));
const KEY_FILE = path.join(SECRETS_DIR, '.cred-key');
const DISK_FILE = path.join(SECRETS_DIR, 'ssh-secrets.enc');

function connKey({ host, user, port }) {
  return `${String(user || 'root')}@${String(host || '').trim()}:${Number(port || 22)}`;
}

function ensureKey() {
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  if (!fs.existsSync(KEY_FILE)) {
    fs.writeFileSync(KEY_FILE, crypto.randomBytes(32), { mode: 0o600 });
  }
  return fs.readFileSync(KEY_FILE);
}

function encryptJson(obj) {
  const key = ensureKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptJson(b64) {
  const key = ensureKey();
  const buf = Buffer.from(String(b64 || ''), 'base64');
  if (buf.length < 28) return null;
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function loadDiskMap() {
  try {
    if (!fs.existsSync(DISK_FILE)) return {};
    const raw = fs.readFileSync(DISK_FILE, 'utf8').trim();
    if (!raw) return {};
    const obj = decryptJson(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function writeDiskMap(map) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  const keys = Object.keys(map || {});
  if (!keys.length) {
    try { fs.unlinkSync(DISK_FILE); } catch {}
    return;
  }
  fs.writeFileSync(DISK_FILE, encryptJson(map), { mode: 0o600 });
}

function persistRecord(rec) {
  if (!rec || !rec.persistDisk) {
    removeDisk(rec && rec.key);
    return;
  }
  const map = loadDiskMap();
  map[rec.key] = {
    key: rec.key,
    host: rec.host,
    user: rec.user,
    port: rec.port,
    authMethod: rec.authMethod,
    identityFile: rec.identityFile || '',
    configAlias: rec.configAlias || '',
    password: rec.password || '',
    passphrase: rec.passphrase || '',
    persistDisk: true,
    storedAt: rec.storedAt,
  };
  writeDiskMap(map);
}

function removeDisk(key) {
  if (!key) return;
  const map = loadDiskMap();
  if (!map[key]) return;
  delete map[key];
  writeDiskMap(map);
}

function hydrateFromDisk() {
  const map = loadDiskMap();
  for (const rec of Object.values(map)) {
    if (!rec || !rec.key) continue;
    store.set(rec.key, {
      ...rec,
      persistDisk: true,
      expiresAt: Date.now() + TTL_MS * 24 * 30, // long-lived while on disk
      storedAt: rec.storedAt || Date.now(),
    });
  }
}

hydrateFromDisk();

function remember(conn, secrets = {}) {
  const key = connKey(conn);
  const prev = store.get(key) || {};
  const persistDisk = secrets.persistDisk !== undefined
    ? !!secrets.persistDisk
    : (conn.persistDisk !== undefined ? !!conn.persistDisk : !!prev.persistDisk);
  const rec = {
    key,
    host: String(conn.host || '').trim(),
    user: String(conn.user || 'root').trim(),
    port: Number(conn.port || 22),
    authMethod: String(conn.authMethod || prev.authMethod || 'password'),
    identityFile: conn.identityFile || prev.identityFile || '',
    configAlias: conn.configAlias || prev.configAlias || '',
    password: secrets.password !== undefined ? secrets.password : prev.password,
    passphrase: secrets.passphrase !== undefined ? secrets.passphrase : prev.passphrase,
    persistDisk,
    storedAt: Date.now(),
    expiresAt: persistDisk ? Date.now() + TTL_MS * 24 * 30 : Date.now() + TTL_MS,
  };
  store.set(key, rec);
  if (persistDisk) persistRecord(rec);
  else removeDisk(key);
  return publicRecord(rec);
}

function get(conn) {
  let rec = store.get(connKey(conn));
  if (!rec) {
    // lazy load one entry
    const map = loadDiskMap();
    const k = connKey(conn);
    if (map[k]) {
      rec = {
        ...map[k],
        persistDisk: true,
        expiresAt: Date.now() + TTL_MS * 24 * 30,
      };
      store.set(k, rec);
    }
  }
  if (!rec) return null;
  if (!rec.persistDisk && Date.now() > rec.expiresAt) {
    store.delete(rec.key);
    return null;
  }
  return rec;
}

function publicRecord(rec) {
  if (!rec) return null;
  return {
    host: rec.host,
    user: rec.user,
    port: rec.port,
    authMethod: rec.authMethod,
    hasPassword: Boolean(rec.password),
    hasPassphrase: Boolean(rec.passphrase),
    hasIdentityFile: Boolean(rec.identityFile),
    configAlias: rec.configAlias || undefined,
    persistDisk: !!rec.persistDisk,
    expiresAt: new Date(rec.expiresAt).toISOString(),
  };
}

function clear(conn) {
  if (!conn) return;
  const key = connKey(conn);
  store.delete(key);
  removeDisk(key);
}

/** Clear memory only; keep encrypted disk vault (used by soft wizard reset). */
function clearMemoryKeepingDisk() {
  const keep = loadDiskMap();
  store.clear();
  tickets.clear();
  for (const rec of Object.values(keep)) {
    if (!rec || !rec.key) continue;
    store.set(rec.key, {
      ...rec,
      persistDisk: true,
      expiresAt: Date.now() + TTL_MS * 24 * 30,
      storedAt: rec.storedAt || Date.now(),
    });
  }
}

function clearAll() {
  store.clear();
  tickets.clear();
}

function clearAllIncludingDisk() {
  clearAll();
  try { fs.unlinkSync(DISK_FILE); } catch {}
}

function needsInteractiveSecret(conn) {
  const rec = get(conn) || conn;
  const method = String((rec && rec.authMethod) || '');
  if (method === 'password') return true;
  if (method === 'identityFile' && rec && rec.passphrase) return true;
  return false;
}

function hasUsableSecret(conn) {
  const rec = get(conn);
  if (!rec) return false;
  if (rec.authMethod === 'password') return Boolean(rec.password);
  if (rec.authMethod === 'identityFile' && rec.passphrase) return Boolean(rec.passphrase);
  return true;
}

function ensureAskServer() {
  if (askServer) return Promise.resolve(askPort);
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (req.method !== 'GET' || u.pathname !== '/ask') {
          res.writeHead(404);
          res.end();
          return;
        }
        const id = u.searchParams.get('ticket') || '';
        const t = tickets.get(id);
        // Reuse until expiry: SSH may ask more than once (reconnect / ControlMaster / multiple prompts).
        if (!t || Date.now() > t.expires) {
          tickets.delete(id);
          res.writeHead(404);
          res.end();
          return;
        }
        t.used = true;
        t.useCount = (t.useCount || 0) + 1;
        const live = store.get(t.key);
        const secret = t.kind === 'passphrase' ? (live && live.passphrase) : (live && live.password);
        if (!secret) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(String(secret));
      } catch {
        res.writeHead(500);
        res.end();
      }
    });
    s.listen(0, '127.0.0.1', () => {
      askServer = s;
      askPort = s.address().port;
      resolve(askPort);
    });
    s.on('error', reject);
  });
}

async function issueTicket(conn, kind = 'password') {
  const rec = get(conn);
  if (!rec) throw new Error('本次会话没有可用的登录凭据，请在向导里重新输入。');
  await ensureAskServer();
  const id = crypto.randomBytes(24).toString('hex');
  // Long enough for a workbench tab + SSH drop/reconnect inside native-ssh-session.
  const ttlMs = Number(process.env.TAKT_ASKPASS_TTL_MS || 2 * 60 * 60 * 1000);
  tickets.set(id, { key: rec.key, kind, used: false, useCount: 0, expires: Date.now() + ttlMs });
  return {
    id,
    url: `http://127.0.0.1:${askPort}/ask`,
  };
}

function redact(text) {
  let s = String(text || '');
  for (const rec of store.values()) {
    for (const secret of [rec.password, rec.passphrase]) {
      if (secret && String(secret).length >= 3) {
        const re = new RegExp(String(secret).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g');
        s = s.replace(re, '***');
      }
    }
  }
  return s
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***')
    .replace(/(password|passwd|passphrase|remote[_-]?password)["']?\s*[:=]\s*["']?([^\s"']+)/gi, '$1=***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
}

function dumpPublic() {
  return [...store.values()].map(publicRecord);
}

process.on('exit', () => { try { if (askServer) askServer.close(); } catch {} });

module.exports = {
  TTL_MS,
  connKey,
  remember,
  get,
  publicRecord,
  clear,
  clearAll,
  clearMemoryKeepingDisk,
  clearAllIncludingDisk,
  needsInteractiveSecret,
  hasUsableSecret,
  issueTicket,
  redact,
  dumpPublic,
  ensureAskServer,
  hydrateFromDisk,
};
