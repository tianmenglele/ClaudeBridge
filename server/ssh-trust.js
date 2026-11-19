'use strict';
/**
 * Central SSH host-key trust for TAKT (Windows/macOS/Linux).
 * - Never uses StrictHostKeyChecking=no or accept-new.
 * - Confirmed keys live in TAKT wizard known_hosts.
 * - System ~/.ssh/known_hosts is read for reuse; fingerprint change => block.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const cfg = require('../config');
const platform = require('./platform');

function systemKnownHostsPath() {
  return path.join(cfg.HOME, '.ssh', 'known_hosts');
}

function taktKnownHostsPath() {
  return cfg.WIZARD_KNOWN_HOSTS;
}

function ensureTrustFiles() {
  fs.mkdirSync(path.dirname(taktKnownHostsPath()), { recursive: true });
  if (!fs.existsSync(taktKnownHostsPath())) fs.writeFileSync(taktKnownHostsPath(), '', { encoding: 'utf8' });
}

function hostMatchToken(host, port) {
  const h = String(host || '').trim();
  const p = Number(port || 22);
  if (!h) return null;
  return p === 22 ? h : `[${h}]:${p}`;
}

function parseKnownHosts(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const out = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 3) continue;
    out.push({ raw: t, names: parts[0].split(','), type: parts[1], key: parts[2] });
  }
  return out;
}

function hostTokens(host, port) {
  const h = String(host || '').trim();
  const p = Number(port || 22);
  if (!h) return [];
  const tokens = [`[${h}]:${p}`];
  if (p === 22) tokens.push(h);
  return tokens;
}

/** OpenSSH hashed host pattern |1|<salt>|<hmac-sha1>. Read-only match; we never write hashed names. */
function hashedNameMatchesHost(name, host, port) {
  if (!String(name || '').startsWith('|1|')) return false;
  const parts = String(name).split('|');
  if (parts.length < 4) return false;
  try {
    const salt = Buffer.from(parts[2], 'base64');
    const expect = Buffer.from(parts[3], 'base64');
    for (const token of hostTokens(host, port)) {
      const got = crypto.createHmac('sha1', salt).update(token).digest();
      if (got.length === expect.length && crypto.timingSafeEqual(got, expect)) return true;
    }
  } catch { return false; }
  return false;
}

function namesMatchHost(names, host, port) {
  const tokens = new Set(hostTokens(host, port));
  for (const n of names || []) {
    if (tokens.has(n)) return true;
    if (hashedNameMatchesHost(n, host, port)) return true;
  }
  return false;
}

function keyTypeFromLine(line) {
  const parts = String(line || '').trim().split(/\s+/);
  if (parts.length >= 3) return parts[1];
  if (parts.length === 2 && /^(ssh-|ecdsa-|sk-)/.test(parts[0])) return parts[0];
  return null;
}

function parseKeyscanLines(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const typ = keyTypeFromLine(line);
    const fp = sha256FingerprintFromKeyLine(line);
    if (!typ || !fp) continue;
    out.push({ line, type: typ, sha256: fp });
  }
  // de-dupe type: first occurrence wins (keyscan should not emit two of same type)
  const seen = new Set();
  return out.filter((k) => (seen.has(k.type) ? false : (seen.add(k.type), true)));
}

function findEntriesForHost(host, port) {
  const token = hostMatchToken(host, port);
  if (!token) return [];
  const files = [taktKnownHostsPath(), systemKnownHostsPath()];
  const hits = [];
  for (const f of files) {
    for (const e of parseKnownHosts(f)) {
      if (namesMatchHost(e.names, host, port)) {
        hits.push({ ...e, file: f, source: f === taktKnownHostsPath() ? 'takt' : 'system' });
      }
    }
  }
  return hits;
}

function sha256FingerprintFromKeyLine(line) {
  const parts = String(line || '').trim().split(/\s+/);
  if (parts.length < 2) return null;
  const keyB64 = parts.length >= 3 ? parts[2] : parts[1];
  try {
    const raw = Buffer.from(keyB64, 'base64');
    const hash = crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/, '');
    return `SHA256:${hash}`;
  } catch {
    return null;
  }
}

function fingerprintOfEntry(entry) {
  return sha256FingerprintFromKeyLine(`${entry.names[0]} ${entry.type} ${entry.key}`);
}

function groupEntriesByType(entries) {
  const by = new Map();
  for (const e of entries || []) {
    const typ = e.type || 'unknown';
    const fp = fingerprintOfEntry(e);
    if (!by.has(typ)) by.set(typ, []);
    by.get(typ).push({ ...e, sha256: fp });
  }
  return by;
}

function sameTypeConflicts(entries) {
  const conflicts = [];
  for (const [typ, recs] of groupEntriesByType(entries)) {
    const fps = [...new Set(recs.map((r) => r.sha256).filter(Boolean))];
    if (fps.length > 1) conflicts.push({ type: typ, fingerprints: fps, entries: recs });
  }
  return conflicts;
}

function getTrustStatus(host, port = 22) {
  ensureTrustFiles();
  const entries = findEntriesForHost(host, port);
  if (!entries.length) {
    return { trusted: false, reason: 'unknown_host', message: '主机指纹尚未确认。请先打开 VPS 向导完成指纹核验。', entries: [] };
  }
  const conflicts = sameTypeConflicts(entries);
  if (conflicts.length) {
    const c = conflicts[0];
    return {
      trusted: false,
      reason: 'fingerprint_conflict',
      message: `检测到同一主机同一算法（${c.type}）存在不一致的指纹，已阻止连接。请在向导中重新核验，勿忽略冲突。`,
      conflicts,
      fingerprints: c.fingerprints,
      entries,
    };
  }
  const byType = {};
  for (const [typ, recs] of groupEntriesByType(entries)) byType[typ] = recs[0].sha256;
  return {
    trusted: true,
    reason: 'ok',
    fingerprint: Object.values(byType)[0],
    fingerprintsByType: byType,
    sources: [...new Set(entries.map((e) => e.source))],
    entries,
  };
}

function assertPresentedKeyTrusted(host, port, presentedFp, presentedType) {
  const st = getTrustStatus(host, port);
  if (!st.trusted) {
    const err = new Error(st.message || 'SSH host not trusted');
    err.code = st.reason || 'SSH_TRUST';
    err.trust = st;
    throw err;
  }
  if (!presentedFp) return st;
  const by = st.fingerprintsByType || {};
  if (presentedType && by[presentedType]) {
    if (by[presentedType] !== presentedFp) {
      const err = new Error(`指纹变更冲突：已存 ${presentedType} ${by[presentedType]}，本次连接给出 ${presentedType} ${presentedFp}。已阻止连接。`);
      err.code = 'fingerprint_conflict';
      throw err;
    }
    return st;
  }
  // typeless presentation: accept if fingerprint equals any already-confirmed type
  const matched = Object.entries(by).find(([, fp]) => fp === presentedFp);
  if (matched) return st;
  // Presented algorithm not yet in known_hosts: do not auto-accept, and do not
  // treat a different algorithm as a change of the stored one.
  if (presentedType && !by[presentedType]) {
    const err = new Error(`本次连接给出的主机密钥类型 ${presentedType} 尚未确认（已确认的是 ${Object.keys(by).join('、')}）。已阻止连接，不会自动接受新类型。`);
    err.code = 'unknown_host_key_type';
    throw err;
  }
  const err = new Error(`本次连接给出的主机指纹不在已确认的算法集合中（已确认：${Object.keys(by).join('、') || '无'}）。已阻止连接。`);
  err.code = 'fingerprint_conflict';
  throw err;
}

/**
 * Resolve OpenSSH Host alias → HostName for trust lookup.
 * Fingerprints are stored against the real address; workbench may pass takt-node-*.
 */
function resolveTrustTarget(host, port = 22) {
  const h = String(host || '').trim();
  const p = Number(port || 22);
  if (!h) return { host: h, port: p };
  try {
    const sshConfig = require('./ssh-config-parse');
    const list = sshConfig.listHosts();
    const hit = (list.hosts || []).find((x) => x && x.alias === h);
    if (hit && hit.hostName && hit.hostName !== h) {
      return { host: String(hit.hostName).trim(), port: Number(hit.port || p || 22) };
    }
  } catch {}
  return { host: h, port: p };
}

function assertHostTrusted(host, port = 22) {
  let st = getTrustStatus(host, port);
  if (st.trusted) return st;
  const resolved = resolveTrustTarget(host, port);
  if (resolved.host && resolved.host !== String(host || '').trim()) {
    st = getTrustStatus(resolved.host, resolved.port);
    if (st.trusted) return st;
  }
  const err = new Error(st.message || 'SSH host not trusted');
  err.code = st.reason || 'SSH_TRUST';
  err.trust = st;
  throw err;
}

function detectConflictWithScannedKey(host, port, scannedKeyLine) {
  return detectConflictsWithScannedKeys(host, port, [scannedKeyLine]);
}

function detectConflictsWithScannedKeys(host, port, scannedKeyLines) {
  const existing = findEntriesForHost(host, port);
  const scanned = parseKeyscanLines(Array.isArray(scannedKeyLines) ? scannedKeyLines.join('\n') : scannedKeyLines);
  if (!scanned.length && scannedKeyLines) {
    const one = Array.isArray(scannedKeyLines) ? scannedKeyLines[0] : scannedKeyLines;
    const fp = sha256FingerprintFromKeyLine(one);
    if (fp) scanned.push({ line: one, type: keyTypeFromLine(one) || 'unknown', sha256: fp });
  }
  const conflicts = [];
  for (const s of scanned) {
    const same = existing.filter((e) => e.type === s.type);
    for (const e of same) {
      const fp = fingerprintOfEntry(e);
      if (fp && s.sha256 && fp !== s.sha256) {
        conflicts.push({
          type: s.type,
          existing: fp,
          scanned: s.sha256,
          source: e.source,
        });
      }
    }
  }
  if (conflicts.length) {
    const c = conflicts[0];
    return {
      conflict: true,
      conflicts,
      message: `指纹变更冲突：已存 ${c.type} ${c.existing}，扫描到同一算法 ${c.type} ${c.scanned}。已阻止写入/连接。不会因为主机上还有其他算法的密钥而对上就忽略这次冲突。`,
      existing: c.existing,
      scanned: c.scanned,
      type: c.type,
    };
  }
  return {
    conflict: false,
    fingerprint: scanned[0] && scanned[0].sha256,
    scanned,
  };
}

function normalizeKnownHostsLine(host, port, keyLine) {
  const token = hostMatchToken(host, port);
  const typ = keyTypeFromLine(keyLine);
  const parts = String(keyLine || '').trim().split(/\s+/);
  const key = parts.length >= 3 ? parts[2] : parts[1];
  if (!token || !typ || !key) return null;
  return `${token} ${typ} ${key}`;
}

function recordConfirmedHost(host, port, keyLine) {
  return recordConfirmedHostKeys(host, port, [keyLine]);
}

function recordConfirmedHostKeys(host, port, keyLines) {
  ensureTrustFiles();
  const list = (Array.isArray(keyLines) ? keyLines : [keyLines]).filter(Boolean);
  const conflict = detectConflictsWithScannedKeys(host, port, list);
  if (conflict.conflict) {
    const err = new Error(conflict.message);
    err.code = 'fingerprint_conflict';
    throw err;
  }
  const token = hostMatchToken(host, port);
  const incomingTypes = new Set(list.map(keyTypeFromLine).filter(Boolean));
  let lines = [];
  try { lines = fs.readFileSync(taktKnownHostsPath(), 'utf8').split(/\r?\n/); } catch {}
  const filtered = lines.filter((l) => {
    const s = l.trim();
    if (!s) return false;
    const names = s.split(/\s+/)[0].split(',');
    const typ = keyTypeFromLine(s);
    if (!namesMatchHost(names, host, port)) return true;
    // Drop only the same algorithm for this host+port; keep other types.
    return !incomingTypes.has(typ);
  });
  const added = [];
  for (const kl of list) {
    const n = normalizeKnownHostsLine(host, port, kl);
    if (n) { filtered.push(n); added.push(n); }
  }
  fs.writeFileSync(taktKnownHostsPath(), filtered.filter(Boolean).join('\n') + '\n', 'utf8');
  return {
    ok: true,
    fingerprint: added[0] ? sha256FingerprintFromKeyLine(added[0]) : null,
    fingerprints: added.map((l) => ({ type: keyTypeFromLine(l), sha256: sha256FingerprintFromKeyLine(l) })),
    path: taktKnownHostsPath(),
  };
}

/**
 * Args injected before user ssh args. Does not write new keys.
 * Reads TAKT known_hosts + system known_hosts.
 */
function sshTrustArgs(opts = {}) {
  ensureTrustFiles();
  const sys = systemKnownHostsPath();
  const files = [taktKnownHostsPath()];
  if (fs.existsSync(sys)) files.push(sys);
  const args = [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${files.join(' ')}`,
    '-o', 'UpdateHostKeys=no',
  ];
  // BatchMode disables password / passphrase prompts. Must be off when the
  // session uses a password or encrypted key (askpass will supply it).
  if (opts.batchMode !== false) args.unshift('-o', 'BatchMode=yes');
  return args;
}

function redactSecrets(text) {
  return String(text || '')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer ***')
    .replace(/(token["']?\s*[:=]\s*["']?)[A-Za-z0-9._\-]{8,}/gi, '$1***')
    .replace(/(Authorization["']?\s*[:=]\s*["']?)[^"',\s]+/gi, '$1***')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]');
}

function validateSshTarget({ host, user, port, identityFile }) {
  const h = String(host || '').trim();
  const u = String(user || 'root').trim();
  const p = Number(port || 22);
  if (!h || !/^[A-Za-z0-9._:-]+$/.test(h)) {
    throw new Error('非法主机名（仅允许字母数字、点、冒号、下划线、连字符）');
  }
  if (!u || !/^[A-Za-z0-9._-]+$/.test(u)) {
    throw new Error('非法 SSH 用户名');
  }
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('非法 SSH 端口');
  if (identityFile) {
    const id = String(identityFile);
    if (id.includes('\0') || id.includes('|') || id.includes('&') || id.includes(';') || id.includes('`')) {
      throw new Error('identityFile 含非法字符');
    }
    if (!fs.existsSync(id)) throw new Error('identityFile 不存在');
  }
  return { host: h, user: u, port: p, identityFile: identityFile || undefined };
}

function keyscan(host, port = 22) {
  const bin = platform.findSshKeyscan();
  if (!bin) return { exitCode: 127, stdout: '', stderr: 'ssh-keyscan not found' };
  const r = spawnSync(bin, ['-p', String(port), '-T', '5', '-t', 'rsa,ecdsa,ed25519', host], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return { exitCode: r.status == null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

module.exports = {
  systemKnownHostsPath,
  taktKnownHostsPath,
  ensureTrustFiles,
  hostMatchToken,
  sha256FingerprintFromKeyLine,
  keyTypeFromLine,
  parseKeyscanLines,
  hostTokens,
  namesMatchHost,
  hashedNameMatchesHost,
  getTrustStatus,
  resolveTrustTarget,
  assertHostTrusted,
  assertPresentedKeyTrusted,
  detectConflictWithScannedKey,
  detectConflictsWithScannedKeys,
  recordConfirmedHost,
  recordConfirmedHostKeys,
  sshTrustArgs,
  redactSecrets,
  validateSshTarget,
  keyscan,
  findEntriesForHost,
};