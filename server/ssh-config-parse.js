'use strict';
/**
 * Read-only OpenSSH config parser for non-secret metadata.
 * Never executes ProxyCommand / Match exec. Unsupported directives make an
 * alias unusable for auto-connect; the UI must show why.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const UNSUPPORTED = [
  'proxycommand', 'proxyjump', 'match', 'canonicalizehostname',
  'remotecommand', 'localcommand', 'localforward', 'remoteforward',
  'dynamicforward', 'pkcs11provider', 'securitykeyprovider',
  'certificatefile', 'gwsmultiplex', 'knownhostscommand',
];

function configPath() {
  return process.env.CLAUDEBRIDGE_SSH_CONFIG || process.env.TAKT_SSH_CONFIG || path.join(os.homedir(), '.ssh', 'config');
}

function parseConfigText(text) {
  const blocks = [];
  let cur = null;
  const flush = () => { if (cur) blocks.push(cur); cur = null; };
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const mHost = line.match(/^Host\s+(.+)$/i);
    if (mHost) {
      flush();
      cur = { aliases: mHost[1].trim().split(/\s+/), fields: {}, unsupported: [] };
      continue;
    }
    if (!cur) continue;
    const m = line.match(/^([A-Za-z][A-Za-z0-9]+)\s+(.+)$/);
    if (!m) continue;
    const key = m[1];
    const val = m[2].trim();
    const lk = key.toLowerCase();
    if (UNSUPPORTED.includes(lk)) cur.unsupported.push(key);
    else cur.fields[lk] = val;
  }
  flush();
  return blocks;
}

function listHosts() {
  const file = configPath();
  let text = '';
  try {
    if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { ok: false, path: file, error: '无法读取 SSH config（已中止，不会修改该文件）: ' + (e.message || e), hosts: [] };
  }
  const hosts = [];
  for (const b of parseConfigText(text)) {
    for (const alias of b.aliases) {
      if (!alias || alias.includes('*') || alias.includes('?')) continue;
      const unsupported = [...new Set(b.unsupported)];
      const identityFile = b.fields.identityfile || '';
      hosts.push({
        alias,
        hostName: b.fields.hostname || alias,
        user: b.fields.user || '',
        port: b.fields.port ? Number(b.fields.port) : 22,
        identityFile: identityFile || undefined,
        identitiesOnly: /yes/i.test(b.fields.identitiesonly || ''),
        unsupported,
        usable: unsupported.length === 0,
        reason: unsupported.length
          ? `未支持的配置项：${unsupported.join(', ')}。本工具不会执行 ProxyCommand/跳板/端口转发等，请改用地址+用户直接填写，或先在本机自己完成跳板后再用已解析出的最终主机。`
          : undefined,
      });
    }
  }
  return { ok: true, path: file, hosts };
}

function resolveAlias(alias) {
  const list = listHosts();
  const hit = (list.hosts || []).find((h) => h.alias === String(alias || '').trim());
  if (!hit) {
    const err = new Error('SSH config 中没有这个主机别名（仅只读扫描，未改你的配置文件）。');
    err.code = 'config_alias_missing';
    throw err;
  }
  if (!hit.usable) {
    const err = new Error(hit.reason || '该别名含未支持的 SSH 配置，已拒绝自动连接。');
    err.code = 'config_alias_unsupported';
    err.unsupported = hit.unsupported;
    throw err;
  }
  return hit;
}

/**
 * Upsert a TAKT-managed Host block so non-22 ports work with plain `ssh <alias>`.
 * Only rewrites blocks marked BEGIN/END TAKT-MANAGED for this alias; leaves the rest alone.
 */
function ensureManagedHost({ alias, hostName, user, port, identityFile }) {
  const a = String(alias || '').trim();
  const hn = String(hostName || '').trim();
  const u = String(user || 'root').trim() || 'root';
  const p = Number(port || 22);
  if (!a || !hn) {
    const err = new Error('写入 SSH 别名需要 alias 与 HostName');
    err.code = 'config_alias_incomplete';
    throw err;
  }
  if (/[\s*]/.test(a) || a.includes('?')) {
    const err = new Error('SSH 别名不合法');
    err.code = 'config_alias_invalid';
    throw err;
  }
  const file = configPath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  let text = '';
  try {
    if (fs.existsSync(file)) text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const err = new Error('无法读取 SSH config：' + (e.message || e));
    err.code = 'config_read_failed';
    throw err;
  }
  const begin = `# BEGIN TAKT-MANAGED ${a}`;
  const end = `# END TAKT-MANAGED ${a}`;
  const lines = [
    begin,
    `Host ${a}`,
    `  HostName ${hn}`,
    `  User ${u}`,
    `  Port ${p}`,
  ];
  if (identityFile) {
    lines.push(`  IdentityFile ${identityFile}`);
    lines.push('  IdentitiesOnly yes');
  }
  lines.push(end, '');
  const block = lines.join('\n');
  const re = new RegExp(
    `# BEGIN TAKT-MANAGED ${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?# END TAKT-MANAGED ${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`,
    'm'
  );
  let next;
  if (re.test(text)) next = text.replace(re, block);
  else next = (text.replace(/\s*$/, '') + (text.trim() ? '\n\n' : '') + block);
  fs.writeFileSync(file, next, { encoding: 'utf8', mode: 0o600 });
  return { path: file, alias: a, hostName: hn, user: u, port: p };
}

module.exports = { configPath, parseConfigText, listHosts, resolveAlias, ensureManagedHost, UNSUPPORTED };