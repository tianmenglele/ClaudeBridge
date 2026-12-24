#!/usr/bin/env node
'use strict';
/**
 * Isolated Friday bridge tests. Never touches the real ~/.friday or Friday.exe.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-friday-'));
const userDir = path.join(tmp, 'user');
const localApp = path.join(tmp, 'local');
const roaming = path.join(tmp, 'roaming');
process.env.CLAUDEBRIDGE_HOME = path.join(tmp, 'cbhome');
process.env.TAKT_HOME = process.env.CLAUDEBRIDGE_HOME;
process.env.LOCALAPPDATA = localApp;
process.env.APPDATA = roaming;
delete process.env.CLAUDEBRIDGE_FRIDAY_EXE;
fs.mkdirSync(process.env.CLAUDEBRIDGE_HOME, { recursive: true });
fs.mkdirSync(userDir, { recursive: true });
fs.mkdirSync(localApp, { recursive: true });
fs.mkdirSync(roaming, { recursive: true });

const friday = require('../integrations/friday/friday-bridge');
const uiPrefs = require('../server/ui-prefs');

const SECRET = 'fk_TEST_KEY_9f3a2c7ePAIR';
let legacyMode = 'missing';
let psTaskState = '';
let lastChild = null;
let lastSpawnArgs = null;
let lastSpawnEnv = null;
const testSshExec = {
  async execCommand(_conn, cmd) {
    assert.ok(!String(cmd).includes(SECRET));
    return { exitCode: 0, stdout: 'INACTIVE\n', stderr: '' };
  },
};

function mockExecFile(file, args, options, cb) {
  assert.strictEqual(Boolean(options && options.windowsHide), true);
  const base = path.basename(String(file)).toLowerCase();
  const joined = Array.isArray(args) ? args.join(' ') : '';
  if (base === 'powershell' || base === 'powershell.exe') {
    if (joined.includes('Get-ScheduledTask')) {
      if (!psTaskState) {
        const err = new Error('powershell unavailable');
        err.code = 1;
        cb(err, '', 'powershell unavailable');
        return;
      }
      cb(null, `${psTaskState}\r\n`, '');
      return;
    }
    cb(null, '', '');
    return;
  }
  if (base === 'schtasks' || base === 'schtasks.exe') {
    if (/\b\/DISABLE\b/i.test(joined)) {
      legacyMode = 'missing';
      cb(null, 'SUCCESS: The parameters of scheduled task have been changed.\n', '');
      return;
    }
    if (legacyMode === 'running') {
      cb(null, 'TaskName: \\FridayVpsTunnel\nStatus: Running\n', '');
      return;
    }
    const err = new Error('ERROR: The system cannot find the file specified.');
    err.code = 1;
    cb(err, '', 'ERROR: The system cannot find the file specified.\n');
    return;
  }
  cb(null, '', '');
}

function mockSpawn(cmd, args, options) {
  assert.strictEqual(Boolean(options && options.windowsHide), true, `spawn ${cmd}`);
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    child.killed = true;
    child.exitCode = null;
    child.emit('exit', null, 'SIGTERM');
    return true;
  };
  child.unref = () => {};
  if (options && Array.isArray(options.stdio) && options.stdio[2] === 'pipe') child.stderr = new PassThrough();
  lastChild = child;
  lastSpawnArgs = args;
  lastSpawnEnv = options && options.env;
  return child;
}

friday._testSetDeps({
  homedir: () => userDir,
  pollMs: 20,
  pollMaxMs: 300,
  localReadyMs: 200,
  execFile: mockExecFile,
  spawn: mockSpawn,
  sshExec: testSshExec,
  httpRequest: async (spec) => {
    if (spec && spec.key) assert.strictEqual(spec.key, SECRET);
    return { statusCode: 200, json: { here: 'local', computers: [] } };
  },
});

function fixtureSource() {
  const anchors = friday.captainPatchAnchors();
  return [
    "'use strict';",
    anchors.block1,
    'function managerRun() {',
    '  return {',
    anchors.block2,
    '  };',
    '}',
    'async function runnerBranch(req, res, method, params, useLink, ok2) {',
    anchors.block3,
    '}',
    'async function startTeammate(t, params, owner, at3) {',
    anchors.block4,
    '      return started;',
    '    } catch (err) {',
    '      return err;',
    '    }',
    '}',
    '',
  ].join('\n');
}

function writeApp(dir, source, version = '9.9.9') {
  const app = path.join(dir, 'resources', 'app');
  fs.mkdirSync(path.join(app, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ version }));
  const main = path.join(app, 'dist', 'main.mjs');
  fs.writeFileSync(main, source);
  return main;
}

function listFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) listFiles(full, out);
    else out.push(full);
  }
  return out;
}

function request(port, { method, reqPath, origin, host, body }) {
  return new Promise((resolve, reject) => {
    const headers = {};
    if (host) headers.Host = host;
    if (origin) headers.Origin = origin;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

function assertNoSecret(text, where) {
  assert.ok(!String(text).includes(SECRET), `local-key leaked in ${where}`);
}

async function main() {
  const defaults = uiPrefs.defaults();
  assert.strictEqual(defaults.workbenchMode, 'cloudcli');
  assert.strictEqual(defaults.fridayAutoStartTunnel, false);
  assert.strictEqual(defaults.fridayOpenMode, 'desktop');
  assert.strictEqual(defaults.fridayExePath, '');
  fs.writeFileSync(uiPrefs.PREFS_FILE, '{ "workDir": "D:\\\\work\\\\demo" }\n');
  const legacyPrefs = uiPrefs.load();
  assert.strictEqual(legacyPrefs.workbenchMode, 'cloudcli');
  assert.strictEqual(legacyPrefs.fridayAutoStartTunnel, false);
  assert.strictEqual(legacyPrefs.fridayOpenMode, 'desktop');
  const saved = uiPrefs.save({
    workbenchMode: 'friday',
    fridayAutoStartTunnel: true,
    fridayOpenMode: 'browser',
    fridayExePath: 'D:\\FridayTest\\Friday.exe',
  });
  assert.strictEqual(saved.workbenchMode, 'friday');
  assert.strictEqual(saved.fridayAutoStartTunnel, true);
  assert.strictEqual(saved.fridayOpenMode, 'browser');
  assert.strictEqual(saved.fridayExePath, 'D:\\FridayTest\\Friday.exe');
  uiPrefs.save({ locale: 'zh-CN' });
  const again = uiPrefs.load();
  assert.strictEqual(again.workbenchMode, 'friday');
  assert.strictEqual(again.fridayAutoStartTunnel, true);
  assert.strictEqual(uiPrefs.normalizeFridayExePath('relative\\Friday.exe'), '');

  const link = 'friday://computer?h=10.1.2.3&p=4395&c=PAIRCODE_zz&s=https&n=work&f=1';
  const rewritten = friday.rewritePairingLinkForTunnel(link);
  assert.strictEqual(rewritten.ok, true);
  assert.strictEqual(rewritten.port, 4395);
  assert.strictEqual(rewritten.link, 'friday://computer?h=127.0.0.1&p=4395&c=PAIRCODE_zz&s=https&n=work&f=1');
  assert.strictEqual(friday.rewritePairingLinkForTunnel('friday://computer?h=10.0.0.1&c=only').ok, false);
  const provision = friday.buildProvisionCommand(rewritten.link);
  assert.match(provision, /printf '%s' '[A-Za-z0-9+/=]+' \| base64 -d \| bash/);
  assert.ok(!provision.includes('PAIRCODE_zz'));
  assert.ok(!provision.includes('\n'));
  const tunnelArgs = friday.buildTunnelArgs({ host: '203.0.113.10', user: 'dev', port: 22 }, 4395);
  const tunnelJoined = tunnelArgs.join(' ');
  assert.match(tunnelJoined, /StrictHostKeyChecking=yes/);
  assert.match(tunnelJoined, /UserKnownHostsFile=/);
  assert.match(tunnelJoined, /UpdateHostKeys=no/);
  assert.match(tunnelJoined, /BatchMode=yes/);
  assert.match(tunnelJoined, /TCPKeepAlive=yes/);
  assert.match(tunnelJoined, /ServerAliveInterval=15/);
  assert.match(tunnelJoined, /ServerAliveCountMax=4/);
  assert.ok(tunnelArgs.includes('ConnectTimeout=8'));
  assert.ok(tunnelArgs.includes('NumberOfPasswordPrompts=1'));
  assert.match(tunnelJoined, /-R 127\.0\.0\.1:4395:127\.0\.0\.1:4395/);
  const passwordArgs = friday.buildTunnelArgs({ host: '203.0.113.10', user: 'dev', port: 22, authMethod: 'password' }, 4395);
  assert.ok(!passwordArgs.join(' ').includes('BatchMode=yes'));
  assert.ok(passwordArgs.includes('TCPKeepAlive=yes'));
  assert.ok(passwordArgs.includes('StrictHostKeyChecking=yes'));
  assert.ok(passwordArgs.includes('ConnectTimeout=8'));
  assert.ok(passwordArgs.includes('NumberOfPasswordPrompts=1'));
  const keyArgs = friday.buildTunnelArgs({
    host: '203.0.113.10',
    user: 'dev',
    port: 22,
    authMethod: 'key',
    identityFile: 'C:\\keys\\id_ed25519',
  }, 4395);
  assert.ok(keyArgs.includes('BatchMode=yes'));
  assert.ok(keyArgs.includes('TCPKeepAlive=yes'));
  assert.ok(keyArgs.includes('C:\\keys\\id_ed25519'));
  assert.ok(keyArgs.includes('IdentitiesOnly=yes'));

  psTaskState = 'Running';
  const runningTask = await friday.detectLegacyTask();
  assert.strictEqual(runningTask.detected, true);
  assert.strictEqual(runningTask.running, true);
  psTaskState = 'Disabled';
  const disabledTask = await friday.detectLegacyTask();
  assert.strictEqual(disabledTask.detected, true);
  assert.strictEqual(disabledTask.running, false);
  psTaskState = 'Ready';
  const readyTask = await friday.detectLegacyTask();
  assert.strictEqual(readyTask.detected, true);
  assert.strictEqual(readyTask.running, false);
  psTaskState = '';

  const started = await friday.startTunnel({
    conn: { host: '203.0.113.10', user: 'dev', port: 22, authMethod: 'key' },
    port: 4395,
  });
  assert.strictEqual(started.ok, true);
  const secretPass = 's3cret-pass';
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAA\n-----END OPENSSH PRIVATE KEY-----';
  lastChild.stderr.write(`Error: remote port forwarding failed for listen port 4395\npassword=${secretPass}\n${pem}\n`);
  lastChild.emit('exit', 255, null);
  const failedTunnel = await friday.status({
    ctx: {
      loadPrefs: () => ({
        workbenchMode: 'cloudcli',
        fridayAutoStartTunnel: false,
        fridayOpenMode: 'desktop',
        fridayExePath: '',
      }),
      resolveConn: () => null,
    },
  });
  assert.match(failedTunnel.tunnel.error, /remote port forwarding failed for listen port 4395/);
  assert.ok(!failedTunnel.tunnel.error.includes(secretPass));
  assert.ok(!failedTunnel.tunnel.error.includes('OPENSSH PRIVATE KEY'));
  friday.stopTunnel();

  assert.strictEqual(friday.commandMatchesTunnelForward('"C:\\Program Files\\OpenSSH\\ssh.exe" -N -R 127.0.0.1:4390:127.0.0.1:4390', 4390), true);
  assert.strictEqual(friday.commandMatchesTunnelForward('ssh.exe -r "127.0.0.1:4390:127.0.0.1:4390"', 4390), true);
  assert.strictEqual(friday.commandMatchesTunnelForward('ssh.exe -R 127.0.0.1:18770:127.0.0.1:18770', 4390), false);

  const tunnelPassword = 'pw-should-not-leak';
  let nativeEnvCalls = 0;
  friday._testSetDeps({ sshExec: null });
  try {
    const ask = await friday.startTunnel({
      conn: { host: '203.0.113.10', user: 'dev', port: 22, authMethod: 'password' },
      port: 4396,
      ctx: {
        sshExec: {
          mergeConn(input) {
            return {
              host: input.host,
              user: input.user,
              port: input.port,
              authMethod: 'password',
              identityFile: '',
              password: tunnelPassword,
            };
          },
          async nativeEnv(merged) {
            nativeEnvCalls += 1;
            assert.strictEqual(merged.authMethod, 'password');
            assert.strictEqual(merged.password, tunnelPassword);
            return {
              SSH_ASKPASS: 'C:\\takt\\askpass.cmd',
              SSH_ASKPASS_REQUIRE: 'force',
              DISPLAY: 'takt',
              TAKT_ASKPASS_URL: 'http://127.0.0.1:9/ask',
              TAKT_ASKPASS_TICKET: 'ticket-fixture',
            };
          },
        },
      },
    });
    assert.strictEqual(ask.ok, true);
    assert.strictEqual(nativeEnvCalls, 1);
    assert.strictEqual(lastSpawnEnv.SSH_ASKPASS, 'C:\\takt\\askpass.cmd');
    assert.strictEqual(lastSpawnEnv.SSH_ASKPASS_REQUIRE, 'force');
    assert.ok(lastSpawnArgs.includes('ConnectTimeout=8'));
    assert.ok(lastSpawnArgs.includes('NumberOfPasswordPrompts=1'));
    assert.ok(!lastSpawnArgs.join(' ').includes('BatchMode=yes'));
    assert.ok(!JSON.stringify(lastSpawnEnv).includes(tunnelPassword));
    assert.ok(!lastSpawnArgs.join('\n').includes(tunnelPassword));
  } finally {
    friday.stopTunnel();
    friday._testSetDeps({ sshExec: testSshExec });
  }

  const original = Buffer.from(fixtureSource());
  const main = writeApp(path.join(tmp, 'patch-app'), original);
  const first = friday.applyCaptainPatch(main);
  assert.strictEqual(first.status, 'applied', first.error || first.status);
  const patched = fs.readFileSync(main);
  const patchedText = patched.toString('utf8');
  assert.ok(patchedText.includes(friday.PATCH_MARKER));
  assert.ok(patchedText.includes(friday.PATCH_MARKER_V2));
  assert.ok(patchedText.includes('remote.remoteWorkDir'));
  assert.ok(patchedText.includes('else delete rp.dirs'));
  assert.ok(patchedText.includes('x.tool === lt.tool && x.path && x.loggedIn !== false'));
  assert.ok(patchedText.includes('const hasRemoteTool'));
  assert.ok(patchedText.includes('const remote3 = params.tool ? await pickRemoteForTool(params.tool, owner) : null'));
  assert.strictEqual(patchedText.split(friday.PATCH_MARKER).length, 2);
  assert.strictEqual(patchedText.split(friday.PATCH_MARKER_V2).length, 2);
  const backup = path.join(userDir, '.claudebridge', 'friday-backups', 'main.mjs.9.9.9.orig');
  assert.ok(original.equals(fs.readFileSync(backup)));
  const second = friday.applyCaptainPatch(main);
  assert.strictEqual(second.status, 'skipped');
  assert.ok(patched.equals(fs.readFileSync(main)));
  fs.writeFileSync(backup, Buffer.from('STAMP'));
  assert.strictEqual(friday.applyCaptainPatch(main).status, 'skipped');
  assert.strictEqual(fs.readFileSync(backup, 'utf8'), 'STAMP');
  fs.writeFileSync(backup, original);

  const v1Main = writeApp(path.join(tmp, 'v1-app'), original, '9.9.8');
  const v1Backup = path.join(userDir, '.claudebridge', 'friday-backups', 'main.mjs.9.9.8.orig');
  fs.mkdirSync(path.dirname(v1Backup), { recursive: true });
  fs.writeFileSync(v1Backup, original);
  fs.writeFileSync(v1Main, '/* VPS-CAPTAIN-PATCH-START */\nfunction oldCaptain(){ return 1; }\n');
  const v1Exe = path.join(tmp, 'v1-app', 'Friday.exe');
  fs.writeFileSync(v1Exe, '');
  const looked = friday.inspectPatch({ exePath: v1Exe, installed: true });
  assert.strictEqual(looked.status, 'not_applied');
  assert.strictEqual(looked.needsUpgrade, true);
  const upgraded = friday.applyCaptainPatch(v1Main);
  assert.strictEqual(upgraded.status, 'applied', upgraded.error || upgraded.status);
  assert.ok(fs.readFileSync(v1Main, 'utf8').includes(friday.PATCH_MARKER_V2));
  assert.ok(original.equals(fs.readFileSync(v1Backup)));
  const restoredV1 = friday.restoreCaptainPatch(v1Main);
  assert.strictEqual(restoredV1.status, 'restored', restoredV1.error || restoredV1.status);
  assert.ok(original.equals(fs.readFileSync(v1Main)));

  const alien = writeApp(path.join(tmp, 'alien-app'), 'function nope(){ return 1; }\n');
  const alienBefore = fs.readFileSync(alien);
  const incompatible = friday.applyCaptainPatch(alien);
  assert.strictEqual(incompatible.status, 'incompatible');
  assert.ok(alienBefore.equals(fs.readFileSync(alien)));

  const syntaxMain = writeApp(path.join(tmp, 'syntax-app'), original);
  const syntaxBefore = fs.readFileSync(syntaxMain);
  friday._testSetDeps({
    beforeSyntaxCheck(file) { fs.appendFileSync(file, '\nfunction (\n'); },
  });
  try {
    const failed = friday.applyCaptainPatch(syntaxMain);
    assert.strictEqual(failed.status, 'syntax_error');
  } finally {
    friday._testSetDeps({ beforeSyntaxCheck: null });
  }
  assert.ok(syntaxBefore.equals(fs.readFileSync(syntaxMain)));
  const leftovers = listFiles(path.join(tmp, 'syntax-app')).filter((file) => file.includes('friday-syntax') || file.includes('friday-swap'));
  assert.deepEqual(leftovers, []);

  const restored = friday.restoreCaptainPatch(main);
  assert.strictEqual(restored.status, 'restored', restored.error || restored.status);
  assert.ok(original.equals(fs.readFileSync(main)));

  const server = http.createServer((req, res) => {
    friday.handleHttp(req, res, {
      port: server.address().port,
      loadPrefs: () => ({
        workbenchMode: 'cloudcli',
        fridayAutoStartTunnel: false,
        fridayOpenMode: 'desktop',
        fridayExePath: '',
      }),
      resolveConn: () => null,
    }).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const missing = await request(port, { method: 'GET', reqPath: '/api/friday/status' });
    assert.strictEqual(missing.status, 200);
    const missingBody = JSON.parse(missing.body);
    assert.strictEqual(missingBody.ok, true);
    assert.strictEqual(missingBody.local.installed, false);
    assert.strictEqual(typeof missingBody.local.apiReachable, 'boolean');
    assert.strictEqual(typeof missingBody.remote.paired, 'boolean');
    const bothPrefs = await request(port, { method: 'POST', reqPath: '/api/friday/prefs', body: { workbenchMode: 'both' } });
    assert.strictEqual(bothPrefs.status, 200);
    const bothBody = JSON.parse(bothPrefs.body);
    assert.strictEqual(bothBody.prefs.workbenchMode, 'both');
    assert.strictEqual(bothBody.prefs.fridayAutoStartTunnel, true);
    assert.strictEqual(missingBody.patch.status, 'not_installed');
    assert.strictEqual(missingBody.patch.zhPatchDetected, false);
    assert.ok(String(missingBody.local.dataDir).startsWith(userDir));
    assert.ok(!fs.existsSync(path.join(userDir, '.friday')));

    const exe = path.join(localApp, 'Programs', 'friday-work', 'Friday.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    legacyMode = 'running';
    const conflict = await request(port, { method: 'GET', reqPath: '/api/friday/status?deep=1' });
    assert.strictEqual(conflict.status, 200);
    const conflictBody = JSON.parse(conflict.body);
    assert.strictEqual(conflictBody.tunnel.legacyTaskDetected, true);
    assert.strictEqual(conflictBody.summary, 'legacy_conflict');
    legacyMode = 'missing';
    fs.unlinkSync(exe);

    const dataDir = path.join(userDir, '.friday');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'local-key'), `${SECRET}\n`);
    fs.writeFileSync(path.join(dataDir, 'running.json'), JSON.stringify({ httpPort: 43991 }));
    fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify({ 'friday:phone:port': 4395 }));
    const leaked = await request(port, { method: 'GET', reqPath: '/api/friday/status?deep=1' });
    assert.strictEqual(leaked.status, 200);
    assertNoSecret(leaked.body, 'status');
    const stopped = await request(port, { method: 'POST', reqPath: '/api/friday/tunnel/stop', body: {} });
    assert.strictEqual(stopped.status, 200);
    assertNoSecret(stopped.body, 'stop');
    const evilGet = await request(port, {
      method: 'GET',
      reqPath: '/api/friday/status',
      origin: 'http://evil.example',
    });
    assert.strictEqual(evilGet.status, 403);
    assertNoSecret(evilGet.body, 'evil-get');
    const evilPost = await request(port, {
      method: 'POST',
      reqPath: '/api/friday/tunnel/start',
      origin: 'http://evil.example',
      body: {},
    });
    assert.strictEqual(evilPost.status, 403);
    assertNoSecret(evilPost.body, 'evil-post');
    const evilHost = await request(port, {
      method: 'GET',
      reqPath: '/api/friday/status',
      host: 'evil.example',
    });
    assert.strictEqual(evilHost.status, 403);
    assertNoSecret(evilHost.body, 'evil-host');
    for (const file of listFiles(tmp)) {
      if (path.basename(file) === 'local-key') continue;
      assertNoSecret(fs.readFileSync(file), file);
    }
  } finally {
    friday.stopTunnel();
    await new Promise((resolve) => server.close(resolve));
  }

  const bridgeSrc = fs.readFileSync(path.join(root, 'integrations', 'friday', 'friday-bridge.js'), 'utf8');
  assert.ok(!bridgeSrc.includes(['C:', 'Users', 'Admin' + 'istrator'].join('\\')));
  assert.ok(!bridgeSrc.includes('F:\\AIChat'));
  const hide = spawnSync(process.execPath, [path.join(root, 'tests', 'windows-hide-spawn.js')], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.strictEqual(hide.status, 0, hide.stderr || hide.stdout);

  console.log(JSON.stringify({ ok: true, scenarios: 5, tmp }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
