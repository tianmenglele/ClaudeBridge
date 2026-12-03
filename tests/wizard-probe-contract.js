
'use strict';
/**
 * Contract tests for test-connection / lastProbe / classifyAuthFailure.
 * Isolated TAKT_HOME under TEMP. Does not contact a real VPS.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 280) : ''));
}

const tempRoot = fs.realpathSync(os.tmpdir());
const home = path.join(tempRoot, 'takt-iso-probe-' + crypto.randomBytes(4).toString('hex'));
if (!path.resolve(home).toLowerCase().startsWith(tempRoot.toLowerCase())) {
  throw new Error('refusing to use a test home outside TEMP');
}
fs.mkdirSync(path.join(home, 'wizard'), { recursive: true });
fs.mkdirSync(path.join(home, 'run'), { recursive: true });
fs.mkdirSync(path.join(home, 'logs'), { recursive: true });
process.env.CLAUDEBRIDGE_HOME = home;
process.env.TAKT_HOME = home;
process.env.TAKT_SSH_CONFIG = path.join(home, 'ssh_config');
delete process.env.TAKT_PORT;
delete process.env.TAKT_MCP_PORT;

const { classifyAuthFailure } = require('../server/ssh-exec');
const { describeProbeResult, probeHasEvidence, humanizeWizardError } = require('../server/public/wizard-cue');
const vpsWizard = require('../server/vps-wizard');
const { startLocalSsh } = require('./helpers/local-ssh-server');

function postJson(server, pathname, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({
      host: '127.0.0.1',
      port: addr.port,
      path: pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1' }
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(t); } catch { j = { raw: t }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body || {}));
  });
}
function getJson(server, pathname) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request({
      host: '127.0.0.1',
      port: addr.port,
      path: pathname,
      method: 'GET',
      headers: { Origin: 'http://127.0.0.1' }
    }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(t); } catch { j = { raw: t }; }
        resolve({ status: res.statusCode, body: j });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

(async function main() {
  let ssh;
  let httpServer;
  try {
    const unknown = classifyAuthFailure('totally-unrecognized-ssh-output-xyz', { authMethod: 'password' });
    rec('classifyAuthFailure never returns null on unknown text',
      !!unknown && typeof unknown === 'object' && typeof unknown.message === 'string' && unknown.message.length > 0,
      unknown && unknown.message);

    rec('TypeError humanize is Chinese and keeps tech aside',
      (() => {
        const h = humanizeWizardError(new Error("Cannot read properties of null (reading 'message')"));
        return /测试未完成/.test(h.message) && /Cannot read properties/.test(h.tech) && !/Cannot read properties/.test(h.message);
      })());

    ssh = await startLocalSsh({ dir: path.join(home, 'sshd-a') });
    const realScan = (host, port) => vpsWizard.defaultRunner().keyscan(host, port);

    // unknown text after trusted match: previously threw classified.message on null
    const first = await vpsWizard.testConnection({
      host: '127.0.0.1', port: ssh.port, user: ssh.user, authMethod: 'password', password: 'takt-iso-x'
    }, { keyscan: realScan, ssh: async () => { throw new Error('ssh should not run on unknown host'); } });
    rec('unknown host still pending without sending secret', first.probe.identity.status === 'pending' && first.probe.auth.status === 'skipped_pending_identity');
    await vpsWizard.confirmFingerprint(first.fingerprint.sha256);

    let threw = null;
    let out = null;
    try {
      out = await vpsWizard.testConnection({
        host: '127.0.0.1', port: ssh.port, user: ssh.user, authMethod: 'password', password: 'takt-iso-x'
      }, {
        keyscan: realScan,
        ssh: async () => ({ exitCode: 1, stdout: 'weird-unknown-ssh-output-no-classified-match', stderr: '' })
      });
    } catch (e) {
      threw = e;
    }
    const st = vpsWizard.publicState();
    rec('unknown ssh output does not throw TypeError and leaves structured auth failure',
      !threw && out && out.probe && out.probe.reachable.status === 'reachable' && out.probe.auth.status === 'failed' && !/Cannot read properties/.test(JSON.stringify(out.probe)),
      threw && (threw.message || threw));
    rec('persisted lastProbe after unknown ssh output has evidence and is not all-untested connected',
      probeHasEvidence(st.lastProbe) && st.lastProbe.auth.status === 'failed' && describeProbeResult(st.lastProbe, st).title.indexOf('已连上服务器') < 0);

    // keyscan throws a TypeError: must persist incomplete result, Chinese error
    let scanThrow = null;
    try {
      await vpsWizard.testConnection({
        host: '127.0.0.1', port: ssh.port, user: ssh.user, authMethod: 'password', password: 'takt-iso-x'
      }, {
        keyscan: async () => { throw new Error("Cannot read properties of null (reading 'message')"); },
        ssh: async () => { throw new Error('ssh should not run'); }
      });
    } catch (e) {
      scanThrow = e;
    }
    const st2 = vpsWizard.publicState();
    const view2 = describeProbeResult(st2.lastProbe, st2);
    rec('keyscan TypeError is Chinese, not raw exception, and lastProbe is not false-connected',
      scanThrow && /测试未完成|未获得|没有得到可用/.test(scanThrow.message)
      && !/Cannot read properties/.test(scanThrow.message)
      && !/已连上/.test(view2.title)
      && view2.kind !== 'ok',
      (scanThrow && scanThrow.message) + ' / ' + view2.title);

    // isolated HTTP endpoint contract
    httpServer = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'GET' && u.pathname === '/api/wizard/state') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, wizard: vpsWizard.publicState() }));
          return;
        }
        if (req.method === 'POST' && u.pathname === '/api/wizard/test-connection') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
          try {
            const out2 = await vpsWizard.testConnection(body, {
              keyscan: realScan,
              ssh: async () => ({ exitCode: 1, stdout: 'another-unclassified-blob', stderr: '' })
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, ...out2 }));
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e && e.message, code: e && e.code || null, next: e && e.next || null, probe: e && e.probe || vpsWizard.publicState().lastProbe }));
          }
          return;
        }
        res.writeHead(404); res.end('not found');
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e && e.message }));
      }
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const posted = await postJson(httpServer, '/api/wizard/test-connection', {
      host: '127.0.0.1', port: ssh.port, user: ssh.user, authMethod: 'password', password: 'takt-iso-x'
    });
    rec('isolated HTTP test-connection does not return TypeError message',
      !!(posted.body) && !/Cannot read properties/.test(JSON.stringify(posted.body))
      && (posted.status === 200 || posted.status === 500)
      && !/已连上服务器/.test(JSON.stringify(describeProbeResult((posted.body && (posted.body.probe || (posted.body.wizard && posted.body.wizard.lastProbe))) || vpsWizard.publicState().lastProbe, {}))),
      'status=' + posted.status + ' keys=' + Object.keys(posted.body || {}).join(','));
    const got = await getJson(httpServer, '/api/wizard/state');
    rec('isolated HTTP state lastProbe is structured and not a false connect',
      got.status === 200 && got.body && got.body.wizard
      && !/Cannot read properties/.test(JSON.stringify(got.body))
      && describeProbeResult(got.body.wizard.lastProbe, got.body.wizard).title.indexOf('已连上服务器') < 0);

  } catch (e) {
    rec('suite', false, e && (e.stack || e.message || e));
  } finally {
    try { if (httpServer) await new Promise((r) => httpServer.close(r)); } catch {}
    try { if (ssh && ssh.close) await ssh.close(); } catch {}
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\n--- summary ---');
  console.log('passed=' + (results.length - failed.length) + ' failed=' + failed.length + ' home=' + home + ' (left in place, not a real VPS)');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
