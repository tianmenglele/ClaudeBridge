'use strict';
/**
 * Integration: collectEvidence (the /api/wizard/verify entry), HTTP verify/state
 * contract, frontend completion gate. Isolated TAKT_HOME under TEMP.
 * Synthetic runners only — no real VPS, SSH, or Claude login.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const tempRoot = fs.realpathSync(os.tmpdir());
const home = path.join(tempRoot, 'takt-iso-authgate-' + crypto.randomBytes(4).toString('hex'));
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

require('../server/public/wizard-auth-status');
const vpsWizard = require('../server/vps-wizard');
const { evidenceReady, describeWizardStep, canEnterDone } = require('../server/public/wizard-cue');
const { AUTH_NEXT } = require('../server/public/wizard-auth-status');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 280) : ''));
}

const SHOT = JSON.stringify({
  loggedIn: false,
  authMethod: 'none',
  apiProvider: 'firstParty',
  analyticsDisabled: false,
  projectsDirectory: '/home/ubuntu/.claude/projects',
  configDirectory: '/home/ubuntu/.claude',
  loginExpiresAt: null
});

function seedReadyState(overrides) {
  const state = vpsWizard.loadState();
  state.stage = 'verify';
  state.connection = { host: '127.0.0.1', port: 22, user: 'ubuntu', authMethod: 'agent' };
  state.fingerprint = { sha256: 'TESTFINGERPRINT', confirmed: true, keys: [] };
  state.execLocation = { model: 'vps', projectSource: 'windows', engines: 'windows' };
  Object.assign(state, overrides || {});
  return vpsWizard.saveState(state);
}

function makeRunner({ authStdout, authExit = 0, cliOk = true, tmuxOk = true, tunnel = 'MCP_TUNNEL_DOWN' }) {
  return {
    async ssh(_conn, cmd) {
      const c = String(cmd);
      if (c.includes('claude auth status')) {
        return { exitCode: authExit, stdout: authStdout || '', stderr: '' };
      }
      if (c.includes('claude --version') || (c.includes('command -v claude') && !c.includes('auth status'))) {
        if (!cliOk) return { exitCode: 0, stdout: 'CLI_MISSING\n', stderr: '' };
        return { exitCode: 0, stdout: '2.1.318 (Claude Code)\n', stderr: '' };
      }
      if (c.includes('tmux')) {
        return { exitCode: tmuxOk ? 0 : 1, stdout: tmuxOk ? 'tmux 3.4\nTMUX_OK\n' : 'no tmux\n', stderr: '' };
      }
      if (c.includes('MCP_TUNNEL') || c.includes('/health')) {
        return { exitCode: 0, stdout: String(tunnel) + '\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    }
  };
}

function sendJson(res, status, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': b.length });
  res.end(b);
}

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

async function main() {
  let runner = makeRunner({ authStdout: SHOT, authExit: 0 });
  // HTTP uses the same collectEvidence + publicState entry as /api/wizard/verify and /api/wizard/state
  const httpServer = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'POST' && u.pathname === '/api/wizard/verify') {
        const out = await vpsWizard.collectEvidence(runner);
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (req.method === 'GET' && u.pathname === '/api/wizard/state') {
        sendJson(res, 200, { ok: true, wizard: vpsWizard.publicState() });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err && err.message });
    }
  });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));

  try {
    seedReadyState();
    const posted = await postJson(httpServer, '/api/wizard/verify', {});
    const ev = posted.body && posted.body.evidence;
    const st = posted.body && posted.body.state;
    rec('HTTP verify accepts screenshot JSON without throwing', posted.status === 200 && posted.body && posted.body.ok === true);
    rec('HTTP verify does not mark auth ok for screenshot JSON', ev && ev.checks.authStatus.ok === false);
    rec('HTTP verify does not set stage done for screenshot JSON', st && st.stage !== 'done');
    rec('HTTP verify stores raw JSON in detail', ev && String(ev.checks.authStatus.detail).includes('loggedIn'));
    rec('HTTP verify exec location is human text', ev && String(ev.checks.executionLocation.detail).indexOf('[object Object]') < 0 && /VPS/.test(String(ev.checks.executionLocation.detail)));
    rec('HTTP verify readonly tool stays unverified', ev && ev.checks.localReadonlyTool.ok === false && ev.checks.localReadonlyTool.unverified === true);
    rec('HTTP verify tunnel down stays failed', ev && ev.checks.reverseLoopbackViaVps.ok === false && /MCP_TUNNEL_DOWN/.test(String(ev.checks.reverseLoopbackViaVps.detail)));
    rec('frontend evidenceReady false for screenshot HTTP result', evidenceReady(ev).ok === false);
    rec('frontend canEnterDone false for screenshot HTTP result', canEnterDone(st) === false);
    const cueBad = describeWizardStep('auth', st, { on: false });
    rec('frontend cue is 授权未完成 not 验证已通过', cueBad.status === '授权未完成' && cueBad.mainId !== 'btnToDone' && !/验证已通过/.test(JSON.stringify(cueBad)));
    rec('frontend next step is official ubuntu auth', cueBad.next === AUTH_NEXT);

    const stateGet = await getJson(httpServer, '/api/wizard/state');
    rec('GET state stage is not done after failed auth', stateGet.body.wizard && stateGet.body.wizard.stage !== 'done');
    rec('GET state auth ok is false', stateGet.body.wizard && stateGet.body.wizard.evidence.checks.authStatus.ok === false);

    // stale disk: ok:true + loggedIn false + stage done must be corrected
    seedReadyState({
      stage: 'done',
      evidence: {
        at: new Date().toISOString(),
        checks: {
          cliRunnable: { ok: true, detail: '2.1.318' },
          tmuxAttachable: { ok: true, detail: 'tmux 3.4' },
          authStatus: { ok: true, detail: SHOT, exitCode: 0 },
          localReadonlyTool: { ok: false, detail: '本步记录占位，由集成测试补齐' },
          executionLocation: { ok: true, detail: { model: 'vps', projectSource: 'windows', engines: 'windows' } }
        }
      }
    });
    const stale = await getJson(httpServer, '/api/wizard/state');
    const sw = stale.body.wizard;
    rec('stale done + loggedIn false is not returned as done', sw && sw.stage !== 'done');
    rec('stale auth ok rewritten false', sw && sw.evidence.checks.authStatus.ok === false);
    rec('stale canEnterDone remains false', canEnterDone(sw) === false);
    rec('stale exec location humanized', sw && String(sw.evidence.checks.executionLocation.detail).indexOf('[object Object]') < 0);
    rec('stale placeholder tool not ok', sw && sw.evidence.checks.localReadonlyTool.ok === false);

    // missing / invalid / empty / non-zero / expired / null via collectEvidence
    const cases = [
      { name: 'loggedIn true', authStdout: JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: null }), authExit: 0, expectOk: true, expectDone: true },
      { name: 'loggedIn false', authStdout: JSON.stringify({ loggedIn: false, authMethod: 'claudeai' }), authExit: 0, expectOk: false, expectDone: false },
      { name: 'loggedIn null', authStdout: JSON.stringify({ loggedIn: null }), authExit: 0, expectOk: false, expectDone: false },
      { name: 'missing loggedIn', authStdout: JSON.stringify({ authMethod: 'claudeai' }), authExit: 0, expectOk: false, expectDone: false },
      { name: 'invalid JSON', authStdout: '{not json', authExit: 0, expectOk: false, expectDone: false },
      { name: 'empty output', authStdout: '', authExit: 0, expectOk: false, expectDone: false },
      { name: 'non-zero exit', authStdout: JSON.stringify({ loggedIn: true, authMethod: 'claudeai' }), authExit: 3, expectOk: false, expectDone: false },
      { name: 'expired', authStdout: JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: '2020-01-01T00:00:00Z' }), authExit: 0, expectOk: false, expectDone: false }
    ];
    for (const c of cases) {
      seedReadyState({ stage: 'verify', evidence: null });
      runner = makeRunner({ authStdout: c.authStdout, authExit: c.authExit });
      const out = await vpsWizard.collectEvidence(runner);
      const ok = !!(out.evidence && out.evidence.checks.authStatus.ok);
      const done = out.state && out.state.stage === 'done';
      const enter = canEnterDone(out.state);
      rec('collectEvidence ' + c.name + ' auth.ok=' + c.expectOk, ok === c.expectOk, 'got ok=' + ok + ' stage=' + (out.state && out.state.stage));
      rec('backend cannot bypass done for ' + c.name, done === c.expectDone && enter === c.expectDone);
    }

    // CLI + tmux ok is not enough without auth
    seedReadyState({ stage: 'verify', evidence: null });
    runner = makeRunner({ authStdout: SHOT, authExit: 0, cliOk: true, tmuxOk: true });
    const onlyBase = await vpsWizard.collectEvidence(runner);
    rec('cli+tmux alone cannot set done', onlyBase.state.stage !== 'done' && onlyBase.evidence.checks.cliRunnable.ok === true && onlyBase.evidence.checks.tmuxAttachable.ok === true && onlyBase.evidence.checks.authStatus.ok === false);
  } finally {
    await new Promise((r) => httpServer.close(r));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({
    ok: failed.length === 0,
    passed: results.filter((r) => r.ok).length,
    failed: failed.length,
    home,
    realVpsAcceptance: false
  }, null, 2));
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
