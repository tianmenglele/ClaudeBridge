'use strict';
/**
 * Unified SSH execution for wizard / runCmd / terminal.
 * Password and key passphrases stay in ssh-credentials memory and are fed to
 * OpenSSH only via a one-time ASKPASS ticket, or to ssh2 in-process.
 * Always StrictHostKeyChecking=yes equivalent. Never StrictHostKeyChecking=no.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Client } = require('ssh2');
const cfg = require('../config');
const platform = require('./platform');
const trust = require('./ssh-trust');
const creds = require('./ssh-credentials');

function askpassLauncherPath() {
  const dir = cfg.RUN_DIR;
  fs.mkdirSync(dir, { recursive: true });
  const cmdPath = path.join(dir, 'claudebridge-askpass.cmd');
  const script = path.join(__dirname, 'claudebridge-askpass.js');
  const node = process.execPath;
  const body = `@echo off\r\n"${node}" "${script}"\r\n`;
  fs.writeFileSync(cmdPath, body, { encoding: 'utf8' });
  return cmdPath;
}

function fingerprintFromBuffer(buf) {
  const crypto = require('node:crypto');
  const hash = crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '');
  return `SHA256:${hash}`;
}

function keyTypeFromPubKeyBlob(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return null;
  const len = buf.readUInt32BE(0);
  if (len <= 0 || len > 64 || buf.length < 4 + len) return null;
  return buf.slice(4, 4 + len).toString('ascii');
}

function assertTrustedOrThrow(host, port, presentedFp, presentedType) {
  return trust.assertPresentedKeyTrusted(host, port, presentedFp, presentedType);
}

function classifyAuthFailure(text, rec) {
  const blob = String(text || '').toLowerCase();
  const authHit = /permission denied|authentication failed|all configured authentication methods failed|authentication methods failed|auth fail|no matching .*key|too many authentication/i.test(blob);
  if (authHit) {
    if (rec && rec.authMethod === 'password') {
      return {
        code: 'auth_failed',
        message: '无法判断是 SSH 登录密码不正确，还是这台服务器不允许密码登录。这次输入不会被保存。',
        next: '请返回第 1 步核对用户名后重新输入 SSH 登录密码（不是云厂商网站密码）。若反复失败，请到服务商网页/VNC/串口控制台查看是否开启了密码登录。连续多次尝试可能造成账号被锁定。不要把密码发到聊天里。本机已填的地址、用户名和端口会保留。'
      };
    }
    if (rec && rec.authMethod === 'identityFile') {
      return { code: 'auth_failed', message: '私钥无法登录（路径不对、口令不对，或服务器不接受该密钥）。', next: '请核对私钥路径和口令后重试。不要把私钥或口令发到聊天里。' };
    }
    if (rec && rec.authMethod === 'agent') {
      return { code: 'auth_failed', message: '本机 SSH 代理未能登录（代理未开、没有密钥，或服务器不接受这些密钥）。', next: '请在本机确认代理已启动并已加载密钥，或改用私钥/密码方式。' };
    }
    return { code: 'auth_failed', message: 'SSH 认证失败。', next: '请返回第 1 步核对登录方式后重试。' };
  }
  if (/could not resolve|name or service not known|getaddrinfo/i.test(blob)) {
    return { code: 'resolve', message: '无法解析该地址。', next: '请核对服务器地址后重试。' };
  }
  if (/connection refused|actively refused/i.test(blob)) {
    return { code: 'refused', message: '连接被拒绝：该地址端口没有接受 SSH。', next: '请到服务商后台确认实例已开机、安全组放行了 SSH 端口。' };
  }
  if (/timed out|timeout/i.test(blob)) {
    return { code: 'timeout', message: 'SSH 连接超时。', next: '请检查网络和安全组后重试。' };
  }
  if (/host key verification failed|host key/i.test(blob)) {
    return { code: 'fingerprint_conflict', message: '主机指纹校验失败，已阻止连接（不会自动接受新指纹）。', next: '请回到指纹核对步骤，按算法对照后再决定是否确认。' };
  }
  return {
    code: 'auth_failed',
    message: '无法判断这次 SSH 账号认证结果。不会改服务器。',
    next: '请检查用户名和登录方式后重试。不要把密码或私钥发到聊天里。'
  };

}

function mergeConn(input) {
  const host = input.sshHost || input.host;
  const user = input.sshUser || input.user || 'root';
  const port = Number(input.sshPort || input.port || 22);
  const rec = creds.get({ host, user, port }) || {};
  return {
    host,
    user,
    port,
    authMethod: input.authMethod || rec.authMethod || 'agent',
    identityFile: input.identityFile || rec.identityFile || '',
    password: rec.password,
    passphrase: rec.passphrase,
    configAlias: input.configAlias || rec.configAlias || '',
  };
}

function buildSsh2ConnectConfig(conn, timeoutMs, onAbort) {
  const cfgObj = {
    host: conn.host,
    port: conn.port,
    username: conn.user,
    readyTimeout: Math.min(timeoutMs, 20000),
    // claude-exec 长轮（最长 30 分钟）期间 stdout 可能长时间无输出，保活防 NAT/防火墙掐断空闲连接。
    keepaliveInterval: 15000,
    keepaliveCountMax: 4,
    tryKeyboard: true,
    hostVerifier: (key) => {
      try {
        const buf = Buffer.isBuffer(key) ? key : null;
        const fp = buf ? fingerprintFromBuffer(buf) : `SHA256:${key}`;
        const typ = buf ? keyTypeFromPubKeyBlob(buf) : null;
        assertTrustedOrThrow(conn.host, conn.port, fp, typ);
        return true;
      } catch (e) {
        onAbort({ exitCode: 255, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: e.message, code: e.code });
        return false;
      }
    },
  };
  if (conn.authMethod === 'password') {
    if (!conn.password) {
      onAbort({
        exitCode: 2,
        stdout: '',
        stdoutBuffer: Buffer.alloc(0),
        stderr: '此连接需要 SSH 登录密码，但本次会话还没有密码（只保存在内存，默认不写磁盘）。请回到向导重新输入。注意：这是系统 SSH 密码，不是云厂商网站账号密码。',
        code: 'secret_missing',
        next: '请返回第 1 步重新输入 SSH 登录密码后再继续。本机连接信息和已确认的主机指纹会保留。',
      });
      return null;
    }
    cfgObj.password = conn.password;
    cfgObj.tryKeyboard = true;
    cfgObj.authHandler = ['keyboard-interactive', 'password'];
  } else if (conn.authMethod === 'identityFile') {
    if (!conn.identityFile || !fs.existsSync(conn.identityFile)) {
      onAbort({ exitCode: 2, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: '私钥文件不存在。' });
      return null;
    }
    try { cfgObj.privateKey = fs.readFileSync(conn.identityFile); }
    catch (_e) {
      onAbort({ exitCode: 2, stdout: '', stdoutBuffer: Buffer.alloc(0), stderr: '无法读取私钥文件（未把内容写入日志）。' });
      return null;
    }
    if (conn.passphrase) cfgObj.passphrase = conn.passphrase;
  } else if (conn.authMethod === 'agent' || conn.authMethod === 'sshConfig') {
    if (conn.identityFile && fs.existsSync(conn.identityFile)) {
      try { cfgObj.privateKey = fs.readFileSync(conn.identityFile); } catch {}
      if (conn.passphrase) cfgObj.passphrase = conn.passphrase;
    }
    cfgObj.agent = process.platform === 'win32'
      ? '\\\\.\\pipe\\openssh-ssh-agent'
      : (process.env.SSH_AUTH_SOCK || undefined);
  }
  return cfgObj;
}

async function execSsh2(conn, remoteCmd, opts = {}) {
  const timeoutMs = opts.timeoutMs || 25000;
  return new Promise((resolve) => {
    let settled = false;
    const client = new Client();
    const timer = setTimeout(() => done({ exitCode: 124, stdout: '', stderr: 'SSH 超时（已取消等待，不会保存密码）。' }), timeoutMs);
    function done(r) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { client.end(); } catch {}
        resolve(r);
      }
    }
    const cfgObj = buildSsh2ConnectConfig(conn, timeoutMs, done);
    if (!cfgObj) return;

    client.on('keyboard-interactive', (_name, _inst, _lang, prompts, finish) => {
      if (conn.password) finish(prompts.map(() => conn.password));
      else finish(prompts.map(() => ''));
    });
    client.on('ready', () => {
      client.exec(String(remoteCmd || 'true'), (err, stream) => {
        if (err) return done({ exitCode: 1, stdout: '', stderr: creds.redact(err.message) });
        let stdout = '';
        let stderr = '';
        stream.on('data', (d) => { stdout += d.toString(); });
        stream.stderr.on('data', (d) => { stderr += d.toString(); });
        stream.on('close', (code) => {
          done({ exitCode: code == null ? 0 : code, stdout: creds.redact(stdout), stderr: creds.redact(stderr) });
        });
      });
    });
    client.on('error', (err) => {
      const classified = classifyAuthFailure(err && err.message, conn);
      done({
        exitCode: 255,
        stdout: '',
        stderr: creds.redact((classified && classified.message) || (err && err.message) || 'SSH 错误'),
        code: classified && classified.code,
        next: classified && classified.next,
      });
    });
    try { client.connect(cfgObj); }
    catch (e) { done({ exitCode: 255, stdout: '', stderr: creds.redact(e.message) }); }
  });
}

/** Execute a remote command via ssh2 preserving raw binary stdin/stdout streams (UTF-8 / gzip safe). */
async function execSsh2Binary(inputConn, remoteCmd, { stdinBuffer = null, timeoutMs = 120000 } = {}) {
  const conn = mergeConn(inputConn || {});
  if (!conn.host) {
    return { exitCode: 2, stdoutBuffer: Buffer.alloc(0), stderr: '缺少 SSH 主机。' };
  }
  try { trust.assertHostTrusted(conn.host, conn.port); }
  catch (e) { return { exitCode: 255, stdoutBuffer: Buffer.alloc(0), stderr: e.message, code: e.code }; }

  return new Promise((resolve) => {
    let settled = false;
    const client = new Client();
    const timer = setTimeout(() => {
      done({ exitCode: 124, stdoutBuffer: Buffer.alloc(0), stderr: 'SSH 二进制传输超时（已取消等待）。' });
    }, timeoutMs);
    function done(r) {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        try { client.end(); } catch {}
        resolve(r);
      }
    }
    const cfgObj = buildSsh2ConnectConfig(conn, timeoutMs, done);
    if (!cfgObj) return;

    client.on('keyboard-interactive', (_name, _inst, _lang, prompts, finish) => {
      if (conn.password) finish(prompts.map(() => conn.password));
      else finish(prompts.map(() => ''));
    });
    client.on('ready', () => {
      client.exec(String(remoteCmd || 'true'), (err, stream) => {
        if (err) {
          return done({ exitCode: 1, stdoutBuffer: Buffer.alloc(0), stderr: creds.redact(err.message) });
        }
        const stdoutChunks = [];
        let stderr = '';
        stream.on('data', (d) => {
          stdoutChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d));
        });
        stream.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
        stream.on('close', (code) => {
          done({
            exitCode: code == null ? 0 : code,
            stdoutBuffer: Buffer.concat(stdoutChunks),
            stderr: creds.redact(stderr),
          });
        });
        if (Buffer.isBuffer(stdinBuffer) && stdinBuffer.length > 0) {
          stream.end(stdinBuffer);
        } else {
          stream.end();
        }
      });
    });
    client.on('error', (err) => {
      const classified = classifyAuthFailure(err && err.message, conn);
      done({
        exitCode: 255,
        stdoutBuffer: Buffer.alloc(0),
        stderr: creds.redact((classified && classified.message) || (err && err.message) || 'SSH 错误'),
        code: classified && classified.code,
        next: classified && classified.next,
      });
    });
    try { client.connect(cfgObj); }
    catch (e) { done({ exitCode: 255, stdoutBuffer: Buffer.alloc(0), stderr: creds.redact(e.message) }); }
  });
}

async function nativeEnv(conn) {
  const env = { ...process.env };
  if (creds.needsInteractiveSecret(conn)) {
    if (!creds.hasUsableSecret(conn)) {
      const err = new Error('此连接需要 SSH 密码或私钥口令，但本次会话还没有（只保存在内存）。请在向导重新输入。');
      err.code = 'secret_missing';
      throw err;
    }
    const ticket = await creds.issueTicket(conn, conn.authMethod === 'identityFile' ? 'passphrase' : 'password');
    env.SSH_ASKPASS = askpassLauncherPath();
    env.SSH_ASKPASS_REQUIRE = 'force';
    if (!env.DISPLAY) env.DISPLAY = 'takt';
    env.TAKT_ASKPASS_URL = ticket.url;
    env.TAKT_ASKPASS_TICKET = ticket.id;
  }
  return env;
}

function nativeArgs(conn, { remoteCmd, extraArgs = [], tty = false } = {}) {
  const args = [
    ...trust.sshTrustArgs({ batchMode: !creds.needsInteractiveSecret(conn) }),
    '-o', 'ConnectTimeout=8',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-o', 'NumberOfPasswordPrompts=1',
    '-o', 'PreferredAuthentications=' + (
      conn.authMethod === 'password' ? 'password,keyboard-interactive' :
      conn.authMethod === 'agent' ? 'publickey,keyboard-interactive' :
      'publickey,password,keyboard-interactive'
    ),
    '-p', String(conn.port || 22),
    ...extraArgs,
  ];
  if (conn.identityFile) args.push('-i', conn.identityFile, '-o', 'IdentitiesOnly=yes');
  if (tty) args.push('-tt');
  args.push('-l', conn.user || 'root', conn.host);
  if (remoteCmd) args.push(remoteCmd);
  return args;
}

async function execNative(conn, remoteCmd, opts = {}) {
  const ssh = platform.findSsh();
  if (!ssh) return { exitCode: 127, stdout: '', stderr: 'ssh not found' };
  trust.assertHostTrusted(conn.host, conn.port || 22);
  const args = nativeArgs(conn, { remoteCmd, extraArgs: opts.extraArgs || [] });
  const env = await nativeEnv(conn);
  const timeoutMs = opts.timeoutMs || 25000;
  return new Promise((resolve) => {
    const child = spawn(ssh, args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: creds.redact(String(err.message || err)) });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      const classified = classifyAuthFailure(stderr + stdout, conn);
      resolve({
        exitCode: code == null ? 1 : code,
        stdout: creds.redact(stdout),
        stderr: creds.redact((classified && code !== 0 && classified.message) || stderr),
        code: classified && classified.code,
        next: classified && classified.next,
      });
    });
  });
}

/**
 * Preferred exec path: ssh2 in-process for password / passphrase so Windows
 * OpenSSH ASKPASS is not the only option. Native ssh used for agent / key
 * without passphrase, and always available as fallback.
 */
async function execCommand(input, remoteCmd, opts = {}) {
  const conn = mergeConn(input);
  if (!conn.host) return { exitCode: 2, stdout: '', stderr: '缺少 SSH 主机。' };
  try { trust.assertHostTrusted(conn.host, conn.port); }
  catch (e) { return { exitCode: 255, stdout: '', stderr: e.message, code: e.code }; }
  const preferSsh2 = conn.authMethod === 'password' || (conn.authMethod === 'identityFile' && conn.passphrase) || opts.forceSsh2;
  if (preferSsh2) return execSsh2(conn, remoteCmd, opts);
  return execNative(conn, remoteCmd, opts);
}

function parseSshArgv(args) {
  const a = Array.isArray(args) ? args.slice() : [];
  let user = '';
  let port = 22;
  let identityFile = '';
  const passthrough = [];
  let dest = '';
  let remoteCmd = '';
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === '-p' || x === '-P') { port = Number(a[++i] || 22); continue; }
    if (x === '-l') { user = a[++i] || ''; continue; }
    if (x === '-i') { identityFile = a[++i] || ''; continue; }
    if (x === '-o' || x === '-L' || x === '-R' || x === '-D' || x === '-S' || x === '-E' || x === '-F' || x === '-c' || x === '-i') {
      passthrough.push(x, a[++i]);
      continue;
    }
    if (String(x).startsWith('-')) { passthrough.push(x); continue; }
    dest = String(x);
    remoteCmd = a.slice(i + 1).join(' ');
    break;
  }
  let host = dest;
  if (dest && dest.includes('@')) {
    const idx = dest.lastIndexOf('@');
    user = user || dest.slice(0, idx);
    host = dest.slice(idx + 1);
  }
  return { host, user: user || 'root', port, identityFile, remoteCmd, extraArgs: passthrough, dest };
}

async function maybeExecFromArgv(sshArgs, timeoutMs) {
  const parsed = parseSshArgv(sshArgs);
  if (!parsed.host) return null;
  // Fill User/Port/HostName from OpenSSH config when argv only has Host alias.
  try {
    const sshConfig = require('./ssh-config-parse');
    const hit = sshConfig.resolveAlias(parsed.host);
    if (hit) {
      if ((!parsed.user || parsed.user === 'root') && hit.user) parsed.user = hit.user;
      if ((!parsed.port || parsed.port === 22) && hit.port) parsed.port = Number(hit.port);
      if (hit.hostName) parsed.hostName = hit.hostName;
    }
  } catch {}
  const tryHosts = [parsed.host, parsed.hostName].filter(Boolean);
  const tryUsers = [...new Set([parsed.user, 'root'].filter(Boolean))];
  let rec = null;
  let host = parsed.host;
  let user = parsed.user || 'root';
  let port = Number(parsed.port || 22);
  for (const h of tryHosts) {
    for (const u of tryUsers) {
      const cand = creds.get({ host: h, user: u, port });
      if (cand && (cand.password || cand.passphrase || cand.authMethod === 'agent' || cand.identityFile)) {
        rec = cand;
        host = h;
        user = u;
        port = Number(cand.port || port);
        break;
      }
    }
    if (rec) break;
  }
  // Prefer real HostName for ssh2 when we resolved an alias.
  if (rec && parsed.hostName && host === parsed.host) host = parsed.hostName;
  if (rec && (rec.authMethod === 'password' || rec.passphrase || rec.password || rec.identityFile || rec.authMethod === 'agent')) {
    return execCommand({
      host,
      user,
      port,
      authMethod: rec.authMethod,
      identityFile: parsed.identityFile || rec.identityFile,
      password: rec.password,
      passphrase: rec.passphrase,
      configAlias: parsed.host,
    }, parsed.remoteCmd || 'true', { timeoutMs });
  }
  return null;
}

module.exports = {
  execCommand,
  execSsh2,
  execSsh2Binary,
  execNative,
  nativeArgs,
  nativeEnv,
  mergeConn,
  buildSsh2ConnectConfig,
  parseSshArgv,
  maybeExecFromArgv,
  askpassLauncherPath,
  fingerprintFromBuffer,
  classifyAuthFailure,
};