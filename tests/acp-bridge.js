#!/usr/bin/env node
'use strict';
/**
 * Isolated ACP bridge tests.
 * Never touches real ~/.config/cc-remote or real aionui-backend.db.
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-acp-'));
const home = path.join(tmpRoot, 'home');
const localApp = path.join(tmpRoot, 'local');
const roaming = path.join(tmpRoot, 'roaming');
const safeExtra = path.join(tmpRoot, 'projects', 'SafeRepo');
const safeWork = path.join(tmpRoot, 'projects', 'WorkMain');
const cnRoot = path.join(tmpRoot, 'projects', '共享资源');
const cnModels = path.join(cnRoot, '模型');
const cnDupModels = path.join(tmpRoot, 'projects', 'other', '模型');

fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(localApp, { recursive: true });
fs.mkdirSync(roaming, { recursive: true });
fs.mkdirSync(safeExtra, { recursive: true });
fs.mkdirSync(safeWork, { recursive: true });
fs.mkdirSync(cnModels, { recursive: true });
fs.mkdirSync(cnDupModels, { recursive: true });
fs.mkdirSync(path.join(home, '.bun', 'bin'), { recursive: true });
fs.writeFileSync(path.join(home, '.bun', 'bin', 'cc-remote.exe'), '');

const acp = require('../server/acp-bridge');

function findPython() {
  const candidates = process.platform === 'win32'
    ? ['py', 'python', 'python3']
    : ['python3', 'python'];
  for (const bin of candidates) {
    try {
      const args = bin === 'py' ? ['-3', '-c', 'import sqlite3; print("ok")'] : ['-c', 'import sqlite3; print("ok")'];
      const r = spawnSync(bin, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      if (r.status === 0 && String(r.stdout || '').includes('ok')) return bin;
    } catch { /* next */ }
  }
  return '';
}

const pyBin = findPython();

acp._testSetDeps({
  homedir: () => home,
  localAppData: () => localApp,
  appData: () => roaming,
  whichCcRemote: () => '',
  findPython: () => pyBin,
  now: () => 1700000000123,
});

function cleanup() {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch { /* ignore */ }
}

function assertNoSecret(text, label) {
  const s = String(text || '');
  assert.ok(!/mcp-token|access_token|refresh_token|BEGIN [A-Z ]*PRIVATE KEY|password\s*[=:]/i.test(s), `secret leaked in ${label}`);
}

function assertCanonicalMount(m, label) {
  assert.ok(m && typeof m === 'object', `${label}: object`);
  assert.strictEqual(typeof m.virtual, 'string', `${label}: virtual string`);
  assert.strictEqual(typeof m.host, 'string', `${label}: host string`);
  assert.strictEqual(typeof m.writable, 'boolean', `${label}: writable bool`);
  assert.ok(m.virtual.length > 0, `${label}: virtual non-empty`);
  assert.ok(m.host.length > 0, `${label}: host non-empty`);
  assert.ok(m.virtual.startsWith('/extra/'), `${label}: virtual /extra/`);
  assert.ok(!Object.prototype.hasOwnProperty.call(m, 'path') || m.path === undefined, `${label}: no legacy path`);
  assert.ok(!Object.prototype.hasOwnProperty.call(m, 'mount') || m.mount === undefined, `${label}: no legacy mount`);
}

function testDetectEnvironment() {
  const aionExe = path.join(localApp, 'Programs', 'AionUi', 'AionUi.exe');
  const aionDb = path.join(roaming, 'AionUi', 'aionui', 'aionui-backend.db');
  fs.mkdirSync(path.dirname(aionExe), { recursive: true });
  fs.mkdirSync(path.dirname(aionDb), { recursive: true });
  fs.writeFileSync(aionExe, '');
  fs.writeFileSync(aionDb, '');

  const env = acp.detectEnvironment();
  assert.strictEqual(env.ok, true);
  assert.strictEqual(env.ccRemote.found, true);
  assert.ok(String(env.ccRemote.path).includes(path.join('.bun', 'bin', 'cc-remote.exe')));
  assert.strictEqual(env.aionUi.found, true);
  assert.strictEqual(env.aionUi.dbExists, true);
  assert.ok(env.sandbox.configDir.startsWith(home));
  assert.strictEqual(env.sandbox.configured, false);
  assertNoSecret(JSON.stringify(env), 'detectEnvironment');
  console.log('detectEnvironment: ok');
}

function testAliasFromPathChinese() {
  assert.strictEqual(acp.aliasFromPath('E:\\SharedAssets'), 'SharedAssets');
  assert.strictEqual(acp.aliasFromPath('E:\\SharedAssets\\Models'), 'Models');
  assert.strictEqual(acp.aliasFromPath(cnRoot), '共享资源');
  assert.strictEqual(acp.aliasFromPath(cnModels), 'models');
  assert.strictEqual(acp.aliasFromPath('C:\\foo\\SafeRepo'), 'SafeRepo');
  assert.strictEqual(acp.aliasFromPath('C:\\foo\\weird name!!!'), 'weird_name');
  // Control / separator stripped → still readable
  assert.ok(acp.aliasFromPath('C:\\x\\模型备份') !== 'dir');
  console.log('aliasFromPath chinese: ok');
}

function testBuildMountsSensitive() {
  const sshDir = path.join(home, '.ssh');
  const gemini = path.join(tmpRoot, 'proj', '.gemini', 'cache');
  const claude = path.join(tmpRoot, 'proj', '.claude', 'settings');
  const appDataPath = path.join(home, 'AppData', 'Roaming', 'leak');
  fs.mkdirSync(sshDir, { recursive: true });
  fs.mkdirSync(gemini, { recursive: true });
  fs.mkdirSync(claude, { recursive: true });
  fs.mkdirSync(appDataPath, { recursive: true });

  const built = acp.buildMountsFromPrefs({
    workDir: home, // user root — blocked
    extraDirs: [
      safeExtra,
      { path: safeWork, writable: true, alias: 'work_main' },
      sshDir,
      gemini,
      claude,
      appDataPath,
      localApp,
      'C:\\Windows\\System32',
      'C:\\Program Files\\Git',
      'C:\\Program Files (x86)\\Common Files',
      'C:\\ProgramData\\Microsoft',
      path.join(home, '.ssh', 'id_rsa.pub'),
    ],
  });

  assert.ok(built.mounts.some((m) => m.host === path.resolve(safeExtra)));
  const workMount = built.mounts.find((m) => m.virtual === '/extra/work_main');
  assert.ok(workMount);
  assert.strictEqual(workMount.writable, true);
  assert.strictEqual(workMount.host, path.resolve(safeWork));

  const reasons = built.skipped.map((s) => s.reason);
  assert.ok(reasons.includes('user_home'), 'home blocked');
  assert.ok(reasons.includes('.ssh'), '.ssh blocked');
  assert.ok(reasons.includes('.gemini'), '.gemini blocked');
  assert.ok(reasons.includes('.claude'), '.claude blocked');
  assert.ok(reasons.includes('AppData'), 'AppData blocked');
  assert.ok(reasons.includes('Windows'), 'Windows blocked');
  assert.ok(reasons.includes('Program Files'), 'Program Files blocked');
  assert.ok(reasons.includes('Program Files (x86)'), 'Program Files (x86) blocked');
  assert.ok(reasons.includes('ProgramData'), 'ProgramData blocked');

  for (const m of built.mounts) {
    assertCanonicalMount(m, 'buildMounts');
  }
  console.log('buildMountsFromPrefs sensitive filter: ok');
}

function testBuildMountsChineseAlias() {
  const built = acp.buildMountsFromPrefs({
    extraDirs: [cnRoot, cnModels, cnDupModels],
  });
  const byHost = Object.fromEntries(built.mounts.map((m) => [m.host, m]));
  assert.ok(byHost[path.resolve(cnRoot)]);
  assert.strictEqual(byHost[path.resolve(cnRoot)].virtual, '/extra/共享资源');
  assert.strictEqual(byHost[path.resolve(cnModels)].virtual, '/extra/models');
  // second 模型 → models_2
  assert.strictEqual(byHost[path.resolve(cnDupModels)].virtual, '/extra/models_2');
  for (const m of built.mounts) assertCanonicalMount(m, 'cn alias');
  console.log('buildMountsFromPrefs chinese alias: ok');
}

function testSyncSandboxConfig() {
  const res = acp.syncSandboxConfig({
    sshHost: 'vps-claude-node',
    prefs: {
      workDir: safeWork,
      extraDirs: [
        safeExtra,
        cnRoot,
        cnModels,
        path.join(home, '.ssh'),
        'C:\\Windows',
      ],
    },
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.sshHost, 'vps-claude-node');
  assert.ok(res.mountCount >= 1);
  assert.ok(res.skipped.length >= 2);
  assert.ok(fs.existsSync(res.hostPath));
  assert.ok(fs.existsSync(res.mountsPath));
  assert.ok(String(res.hostPath).startsWith(home));
  assert.ok(String(res.mountsPath).startsWith(home));

  const host = fs.readFileSync(res.hostPath, 'utf8').trim();
  assert.strictEqual(host, 'vps-claude-node');
  const mounts = JSON.parse(fs.readFileSync(res.mountsPath, 'utf8'));
  assert.ok(Array.isArray(mounts));
  assert.ok(mounts.every((m) => m.virtual && m.virtual.startsWith('/extra/') && m.host && typeof m.writable === 'boolean'));
  assert.ok(mounts.every((m) => m.path === undefined && m.mount === undefined));
  assert.ok(!JSON.stringify(mounts).includes('.ssh'));
  assert.ok(!JSON.stringify(mounts).toLowerCase().includes('windows'));
  assert.ok(mounts.some((m) => m.virtual === '/extra/共享资源'));
  assert.ok(mounts.some((m) => m.virtual === '/extra/models'));

  const env = acp.detectEnvironment();
  assert.strictEqual(env.sandbox.host, 'vps-claude-node');
  assert.strictEqual(env.sandbox.configured, true);
  for (const m of env.sandbox.mounts) assertCanonicalMount(m, 'detect after sync');
  assertNoSecret(JSON.stringify(res), 'syncSandboxConfig');
  console.log('syncSandboxConfig: ok');
}

function testDetectLegacyMountCompat() {
  const mountsPath = acp.mountsFilePath();
  fs.mkdirSync(path.dirname(mountsPath), { recursive: true });
  // Mix of new + legacy + invalid empties
  const mixed = [
    { virtual: '/extra/models', host: path.resolve(cnModels), writable: false },
    { mount: '/extra/legacy_safe', path: path.resolve(safeExtra), writable: true },
    { virtual: '', host: path.resolve(safeWork) },
    { mount: '/extra/bad', path: '' },
    null,
    { foo: 1 },
  ];
  fs.writeFileSync(mountsPath, `${JSON.stringify(mixed, null, 2)}\n`, 'utf8');
  fs.writeFileSync(acp.hostFilePath(), 'legacy-host\n', 'utf8');

  const env = acp.detectEnvironment();
  assert.strictEqual(env.sandbox.host, 'legacy-host');
  assert.strictEqual(env.sandbox.mounts.length, 2);
  const byVirt = Object.fromEntries(env.sandbox.mounts.map((m) => [m.virtual, m]));
  assert.ok(byVirt['/extra/models']);
  assert.strictEqual(byVirt['/extra/models'].host, path.resolve(cnModels));
  assert.strictEqual(byVirt['/extra/models'].writable, false);
  assert.ok(byVirt['/extra/legacy_safe']);
  assert.strictEqual(byVirt['/extra/legacy_safe'].host, path.resolve(safeExtra));
  assert.strictEqual(byVirt['/extra/legacy_safe'].writable, true);
  for (const m of env.sandbox.mounts) {
    assertCanonicalMount(m, 'legacy compat');
    assert.ok(m.virtual !== '');
    assert.ok(m.host !== '');
  }
  console.log('detectEnvironment legacy mount compat: ok');
}

function testExportClientConfig() {
  const ccRemote = path.join(home, '.bun', 'bin', 'cc-remote.exe');
  const aion = acp.exportClientConfig('aionui', {
    sshHost: 'vps-claude-node',
    ccRemotePath: ccRemote,
  });
  assert.strictEqual(aion.client, 'aionui');
  assert.strictEqual(aion.proxied, true);
  assert.ok(String(aion.command).toLowerCase().includes('node'));
  assert.ok(aion.args[0].endsWith('acp-stdio-proxy.js'));
  assert.deepStrictEqual(aion.args.slice(1), ['--cc-remote', ccRemote, '--host', 'vps-claude-node']);
  assert.strictEqual(aion.json.agent_type, 'acp');
  assert.ok(aion.notesZh && aion.notesEn);

  const direct = acp.exportClientConfig('aionui', {
    sshHost: 'vps-claude-node',
    ccRemotePath: ccRemote,
    useProxy: false,
  });
  assert.strictEqual(direct.proxied, false);
  assert.strictEqual(direct.command, ccRemote);
  assert.deepStrictEqual(direct.args, ['--host', 'vps-claude-node']);

  const zed = acp.exportClientConfig('zed', { sshHost: 'vps-claude-node', ccRemotePath: ccRemote });
  assert.strictEqual(zed.client, 'zed');
  assert.ok(zed.json.context_servers['vps-claude']);
  assert.strictEqual(zed.proxied, true);

  const generic = acp.exportClientConfig('generic', { sshHost: 'vps-claude-node', ccRemotePath: ccRemote });
  assert.strictEqual(generic.client, 'generic');
  assert.strictEqual(generic.json.type, 'acp');

  for (const pack of [aion, direct, zed, generic]) {
    assertNoSecret(JSON.stringify(pack), pack.client);
  }

  const spec = acp.buildAcpLaunchSpec({
    sshHost: 'vps-claude-node',
    ccRemotePath: ccRemote,
  });
  assert.strictEqual(spec.proxied, true);
  assert.ok(spec.args.includes('--cc-remote'));
  console.log('exportClientConfig: ok');
}

function initTempAionDb(dbPath) {
  assert.ok(pyBin, 'python with sqlite3 required for syncToAionUi test');
  const initPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute('''CREATE TABLE agent_metadata (
  agent_id TEXT PRIMARY KEY,
  name TEXT,
  backend TEXT,
  agent_type TEXT,
  agent_source TEXT,
  command TEXT,
  args TEXT,
  icon TEXT,
  yolo_id TEXT,
  behavior_policy TEXT
)''')
con.execute('''CREATE TABLE assistant_definitions (
  id TEXT PRIMARY KEY,
  avatar_type TEXT,
  name TEXT
)''')
con.execute('''CREATE TABLE assistant_definition_overlays (
  id TEXT PRIMARY KEY,
  definition_id TEXT
)''')
con.execute("INSERT INTO agent_metadata(agent_id, name, behavior_policy) VALUES('a0dfb1ec','Cursor','{}')")
con.execute("INSERT INTO assistant_definitions(id, avatar_type, name) VALUES('asstdef_generated_vps_claude_cc_remote','builtin_asset','dirty')")
con.execute("INSERT INTO assistant_definitions(id, avatar_type, name) VALUES('asstdef_generated_a0dfb1ec','builtin_asset','dirty-cursor')")
con.execute("INSERT INTO assistant_definitions(id, avatar_type, name) VALUES('asstdef_generated_8e1acf31','builtin_asset','dirty-other')")
con.execute("INSERT INTO assistant_definitions(id, avatar_type, name) VALUES('keep_me','custom','ok')")
con.execute("INSERT INTO assistant_definition_overlays(id, definition_id) VALUES('ov1','asstdef_generated_vps_claude_cc_remote')")
con.commit(); con.close()
print('db-ok')
`;
  const args = pyBin === 'py' ? ['-3', '-c', initPy] : ['-c', initPy];
  const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(r.status, 0, `init db failed: ${r.stderr || r.stdout}`);
}

function queryDb(dbPath, sql) {
  const py = `
import sqlite3, json
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.row_factory = sqlite3.Row
rows = [dict(r) for r in con.execute('''${sql.replace(/'/g, "\\'")}''').fetchall()]
print(json.dumps(rows, ensure_ascii=True))
con.close()
`;
  const args = pyBin === 'py' ? ['-3', '-c', py] : ['-c', py];
  const r = spawnSync(pyBin, args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(String(r.stdout || '').trim());
}

function testSyncToAionUi() {
  const dbPath = path.join(roaming, 'AionUi', 'aionui', 'aionui-backend.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  initTempAionDb(dbPath);

  const script = acp.buildAionUiSyncScript();
  assert.ok(script.includes('agent_metadata'));
  assert.ok(script.includes('assistant_definitions'));
  assert.ok(script.includes('builtin_asset'));
  assert.ok(script.includes('DELETE FROM assistant_definitions'));
  assert.ok(script.includes('stdin.buffer.read'));
  assert.ok(script.includes('reconfigure'));

  const savedUtf8 = process.env.PYTHONUTF8;
  const savedIo = process.env.PYTHONIOENCODING;
  delete process.env.PYTHONUTF8;
  delete process.env.PYTHONIOENCODING;
  let res;
  try {
    res = acp.syncToAionUi({
      sshHost: 'vps-claude-node',
      prefs: { extraDirs: [safeExtra] },
      dbPath,
      allowRestart: false,
      ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
    });
  } finally {
    if (savedUtf8 === undefined) delete process.env.PYTHONUTF8;
    else process.env.PYTHONUTF8 = savedUtf8;
    if (savedIo === undefined) delete process.env.PYTHONIOENCODING;
    else process.env.PYTHONIOENCODING = savedIo;
  }
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.ok(res.backupPath && res.backupPath.includes('.bak-claudebridge-'));
  assert.ok(fs.existsSync(res.backupPath), 'backup missing');
  for (const m of res.sandbox.mounts) assertCanonicalMount(m, 'syncToAionUi mounts');

  const agents = queryDb(dbPath, 'SELECT * FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'');
  assert.strictEqual(agents.length, 1);
  // UTF-8 must survive Windows Python stdin even without ambient PYTHONUTF8/PYTHONIOENCODING
  assert.strictEqual(agents[0].name, 'VPS Claude');
  assert.ok(!/涓昏剳|ä¸»è|\\u/.test(String(agents[0].name)), 'name must not be mojibake');
  assert.strictEqual(agents[0].backend, 'custom');
  assert.strictEqual(agents[0].agent_type, 'acp');
  assert.strictEqual(agents[0].agent_source, 'custom');
  assert.strictEqual(agents[0].yolo_id, 'bypassPermissions');
  assert.ok(String(agents[0].command).toLowerCase().includes('node'), 'proxied command should be node');
  const args = JSON.parse(agents[0].args);
  assert.ok(Array.isArray(args) && args.length >= 4);
  assert.ok(String(args[0]).endsWith('acp-stdio-proxy.js'));
  assert.deepStrictEqual(args.slice(1), [
    '--cc-remote',
    path.join(home, '.bun', 'bin', 'cc-remote.exe'),
    '--host',
    'vps-claude-node',
  ]);
  assert.ok(res.launch && res.launch.proxied === true);

  // Direct fallback must still work
  const direct = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
    useProxy: false,
  });
  assert.strictEqual(direct.ok, true, JSON.stringify(direct));
  assert.strictEqual(direct.launch.proxied, false);
  const agentsDirect = queryDb(dbPath, 'SELECT command, args FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'');
  assert.ok(String(agentsDirect[0].command).includes('cc-remote'));
  assert.deepStrictEqual(JSON.parse(agentsDirect[0].args), ['--host', 'vps-claude-node']);

  const policy = JSON.parse(agents[0].behavior_policy);
  assert.strictEqual(policy.supports_team, true);
  assert.strictEqual(policy.team_capable_override, true);
  assert.strictEqual(policy.supports_side_question, true);
  assert.strictEqual(policy.self_identity_sticky, true);
  assert.strictEqual(policy.session_load_via_meta_field, true);

  const cursor = queryDb(dbPath, 'SELECT behavior_policy FROM agent_metadata WHERE agent_id=\'a0dfb1ec\'');
  assert.strictEqual(cursor.length, 1);
  const cp = JSON.parse(cursor[0].behavior_policy);
  assert.strictEqual(cp.supports_team, true);
  assert.strictEqual(cp.team_capable_override, true);

  const defs = queryDb(dbPath, 'SELECT id, avatar_type FROM assistant_definitions');
  assert.ok(!defs.some((d) => d.id === 'asstdef_generated_vps_claude_cc_remote'));
  assert.ok(!defs.some((d) => d.id === 'asstdef_generated_a0dfb1ec'));
  assert.ok(!defs.some((d) => d.id === 'asstdef_generated_8e1acf31'));
  assert.ok(defs.some((d) => d.id === 'keep_me'));
  assert.ok(!defs.some((d) => d.avatar_type === 'builtin_asset'));

  const overlays = queryDb(dbPath, 'SELECT * FROM assistant_definition_overlays');
  assert.strictEqual(overlays.length, 0);

  // Ensure we never insert builtin_asset rows
  const dirtyCheck = queryDb(dbPath, 'SELECT COUNT(*) AS c FROM assistant_definitions WHERE avatar_type=\'builtin_asset\'');
  assert.strictEqual(Number(dirtyCheck[0].c), 0);

  assertNoSecret(JSON.stringify(res), 'syncToAionUi');
  assert.strictEqual(Number(res.repairedMessages) || 0, 0);
  console.log('syncToAionUi: ok');
}

function testRepairHistoryImages() {
  assert.ok(pyBin, 'python with sqlite3 required for history repair test');
  const projectRoot = path.join(tmpRoot, 'projects', 'Godot', 'XX');
  const workImg = path.join(projectRoot, 'work', 'a.png');
  fs.mkdirSync(path.dirname(workImg), { recursive: true });
  fs.writeFileSync(workImg, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const dbPath = path.join(roaming, 'AionUi', 'aionui', 'aionui-history-repair.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try { fs.unlinkSync(dbPath); } catch { /* */ }

  const textBody = [
    '看图 ![墙](/workspace/XX/work/a.png)',
    '```',
    '![块内](/workspace/XX/work/a.png)',
    '```',
  ].join('\n');
  const msgContent = JSON.stringify({ content: textBody });
  const toolContent = JSON.stringify({ content: 'tool /workspace/XX/work/a.png' });
  const extra = JSON.stringify({
    agent_id: 'vps_claude_cc_remote',
    workspace: projectRoot.replace(/\\/g, '/'),
  });
  const seedPath = path.join(tmpRoot, 'history-seed.json');
  fs.writeFileSync(seedPath, JSON.stringify({
    dbPath,
    extra,
    msgContent,
    toolContent,
  }), 'utf8');

  const initPy = `
import sqlite3, json, sys
seed = json.load(open(sys.argv[1], encoding='utf-8'))
db = seed['dbPath']
con = sqlite3.connect(db)
con.execute('''CREATE TABLE agent_metadata (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  agent_source TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  backend TEXT, command TEXT, args TEXT, icon TEXT, yolo_id TEXT, behavior_policy TEXT
)''')
con.execute('''CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  type TEXT,
  extra TEXT
)''')
con.execute('''CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL,
  type TEXT NOT NULL,
  content TEXT
)''')
con.execute("INSERT INTO conversations(id, type, extra) VALUES('conv1', 'acp', ?)", (seed['extra'],))
con.execute("INSERT INTO messages(id, conversation_id, type, content) VALUES('msg-text', 'conv1', 'text', ?)", (seed['msgContent'],))
con.execute("INSERT INTO messages(id, conversation_id, type, content) VALUES('msg-tool', 'conv1', 'acp_tool_call', ?)", (seed['toolContent'],))
con.commit(); con.close()
print('db-ok')
`;
  const args = pyBin === 'py' ? ['-3', '-c', initPy, seedPath] : ['-c', initPy, seedPath];
  const initR = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(initR.status, 0, `init history db failed: ${initR.stderr || initR.stdout}`);
  // Ensure mounts exist for resolver auth roots (syncSandbox will rewrite mounts.json)
  const res = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { workDir: projectRoot, extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.repairedMessages, 1, JSON.stringify(res));

  const textRows = queryDb(dbPath, 'SELECT content FROM messages WHERE id=\'msg-text\'');
  assert.strictEqual(textRows.length, 1);
  const parsed = JSON.parse(textRows[0].content);
  assert.ok(typeof parsed.content === 'string');
  assert.ok(!parsed.content.includes('/workspace/XX/work/a.png') || parsed.content.includes('```\n![块内](/workspace/XX/work/a.png)'), parsed.content);
  assert.match(parsed.content, /!\[墙\]\([A-Za-z]:\//);
  assert.ok(!/!\[墙\]\(\//.test(parsed.content), 'image path must have no leading slash');
  assert.ok(parsed.content.includes('![块内](/workspace/XX/work/a.png)'), 'fenced code must stay virtual');

  const toolRows = queryDb(dbPath, 'SELECT type, content FROM messages WHERE id=\'msg-tool\'');
  assert.strictEqual(toolRows[0].type, 'acp_tool_call');
  assert.strictEqual(toolRows[0].content, toolContent);

  const again = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { workDir: projectRoot, extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(again.ok, true, JSON.stringify(again));
  assert.strictEqual(again.repairedMessages, 0, 'repair must be idempotent');
  console.log('repairHistoryImages: ok');
}

function testOpenAionUiMissing() {
  // Remove exe if present from detect test — recreate missing case under injected localApp
  const exe = path.join(localApp, 'Programs', 'AionUi', 'AionUi.exe');
  try { fs.unlinkSync(exe); } catch { /* */ }
  const res = acp.openAionUi();
  assert.strictEqual(res.ok, false);
  assert.ok(/未找到/.test(res.error));
  console.log('openAionUi missing: ok');
}

function testOpenAionUiMockSpawn() {
  const exe = path.join(localApp, 'Programs', 'AionUi', 'AionUi.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  const calls = [];
  let unrefCalled = false;
  acp._testSetDeps({
    spawn: (cmd, args, options) => {
      calls.push({ cmd, args, options });
      return {
        pid: 4242,
        unref: () => { unrefCalled = true; },
      };
    },
  });
  try {
    const res = acp.openAionUi();
    assert.strictEqual(res.ok, true, JSON.stringify(res));
    assert.strictEqual(res.exePath, exe);
    assert.strictEqual(res.pid, 4242);
    assert.strictEqual(unrefCalled, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].cmd, exe);
    assert.deepStrictEqual(calls[0].args, []);
    assert.strictEqual(calls[0].options.detached, true);
    assert.strictEqual(calls[0].options.stdio, 'ignore');
    assert.strictEqual(calls[0].options.windowsHide, true);
  } finally {
    acp._testSetDeps({ spawn: null });
    try { fs.unlinkSync(exe); } catch { /* */ }
  }
  console.log('openAionUi mock spawn: ok');
}

function initRealAionDb(dbPath) {
  assert.ok(pyBin, 'python with sqlite3 required for real schema test');
  const initPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute('''CREATE TABLE agent_metadata (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  agent_source TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  user_id TEXT,
  description TEXT,
  agent_capabilities TEXT,
  config_options TEXT,
  backend TEXT,
  command TEXT,
  args TEXT,
  icon TEXT,
  yolo_id TEXT,
  behavior_policy TEXT
)''')
con.commit(); con.close()
print('db-ok')
`;
  const args = pyBin === 'py' ? ['-3', '-c', initPy] : ['-c', initPy];
  const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(r.status, 0, `init real db failed: ${r.stderr || r.stdout}`);
}

function testRealAionUiSchemaUpsert() {
  const dbPath = path.join(roaming, 'AionUi', 'aionui', 'aionui-real-schema.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try { fs.unlinkSync(dbPath); } catch { /* */ }
  initRealAionDb(dbPath);

  const first = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(first.ok, true, `first insert failed: ${JSON.stringify(first)}`);
  const rows1 = queryDb(dbPath, 'SELECT * FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'');
  assert.strictEqual(rows1.length, 1);
  assert.strictEqual(rows1[0].id, 'vps_claude_cc_remote');
  assert.ok(Number(rows1[0].created_at) > 0);
  assert.ok(Number(rows1[0].updated_at) > 0);
  assert.strictEqual(Number(rows1[0].enabled), 1);
  const createdAt = rows1[0].created_at;
  const origId = rows1[0].id;

  // Seed runtime-only columns that UPDATE must preserve
  {
    const seedPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute("UPDATE agent_metadata SET user_id=?, agent_capabilities=?, config_options=?, description=? WHERE agent_id=?",
  ('user-keep', '{"caps":1}', '{"opt":true}', 'desc-keep', 'vps_claude_cc_remote'))
con.commit(); con.close()
`;
    const args = pyBin === 'py' ? ['-3', '-c', seedPy] : ['-c', seedPy];
    const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  }

  const second = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
    useProxy: false,
  });
  assert.strictEqual(second.ok, true, `second update failed: ${JSON.stringify(second)}`);
  const rows2 = queryDb(dbPath, 'SELECT * FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'');
  assert.strictEqual(rows2.length, 1);
  assert.strictEqual(rows2[0].id, origId);
  assert.strictEqual(rows2[0].created_at, createdAt);
  assert.strictEqual(rows2[0].user_id, 'user-keep');
  assert.strictEqual(rows2[0].agent_capabilities, '{"caps":1}');
  assert.strictEqual(rows2[0].config_options, '{"opt":true}');
  assert.strictEqual(rows2[0].description, 'desc-keep');
  assert.ok(String(rows2[0].command).includes('cc-remote'));
  assert.deepStrictEqual(JSON.parse(rows2[0].args), ['--host', 'vps-claude-node']);

  // 用户自定义名称必须保留，不再被每次同步覆写；若仍是历史硬编码名则自动迁移为中性名
  {
    const namePy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute("UPDATE agent_metadata SET name=? WHERE agent_id=?", ('Claude 专家', 'vps_claude_cc_remote'))
con.commit(); con.close()
`;
    const args = pyBin === 'py' ? ['-3', '-c', namePy] : ['-c', namePy];
    const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  }
  const keepCustom = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(keepCustom.ok, true);
  assert.strictEqual(queryDb(dbPath, 'SELECT name FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'')[0].name, 'Claude 专家');

  {
    const legacyPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute("UPDATE agent_metadata SET name=? WHERE agent_id=?", ('VPS Claude (主脑)', 'vps_claude_cc_remote'))
con.commit(); con.close()
`;
    const args = pyBin === 'py' ? ['-3', '-c', legacyPy] : ['-c', legacyPy];
    const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.strictEqual(r.status, 0, r.stderr || r.stdout);
  }
  const migrateLegacy = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(migrateLegacy.ok, true);
  assert.strictEqual(queryDb(dbPath, 'SELECT name FROM agent_metadata WHERE agent_id=\'vps_claude_cc_remote\'')[0].name, 'VPS Claude');
  console.log('real AionUi schema upsert: ok');
}

function testResolvePreferredSshHost() {
  const sshDir = path.join(home, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true });
  const cfg = path.join(sshDir, 'config');
  fs.writeFileSync(cfg, [
    'Host takt-node-1',
    '  HostName 203.0.113.10',
    '  Port 22',
    '  User root',
    '',
    'Host claude-vps',
    '  HostName 203.0.113.10',
    '  Port 22',
    '  User root',
    '  IdentityFile ~/.ssh/id_ed25519',
    '',
    'Host other-key',
    '  HostName 203.0.113.10',
    '  Port 22',
    '  User root',
    '  IdentityFile ~/.ssh/other',
    '',
    'Host *',
    '  ServerAliveInterval 60',
    '',
  ].join('\n'), 'utf8');

  // Clear existing host file so preference falls to claude-* alias
  const hostFile = acp.hostFilePath();
  try { fs.unlinkSync(hostFile); } catch { /* */ }

  assert.strictEqual(
    acp.resolvePreferredSshHost('takt-node-1', { configPath: cfg }),
    'claude-vps',
  );
  assert.strictEqual(
    acp.resolvePreferredSshHost('claude-vps', { configPath: cfg }),
    'claude-vps',
  );

  // existingHost preference when already recorded
  fs.mkdirSync(path.dirname(hostFile), { recursive: true });
  fs.writeFileSync(hostFile, 'other-key\n', 'utf8');
  assert.strictEqual(
    acp.resolvePreferredSshHost('takt-node-1', { configPath: cfg }),
    'other-key',
  );

  // syncSandboxConfig should persist preferred host
  try { fs.unlinkSync(hostFile); } catch { /* */ }
  const synced = acp.syncSandboxConfig({
    sshHost: 'takt-node-1',
    prefs: { extraDirs: [safeExtra] },
  });
  // Without configPath override, syncSandboxConfig reads ~/.ssh/config under injected homedir
  assert.strictEqual(synced.ok, true, JSON.stringify(synced));
  assert.strictEqual(synced.sshHost, 'claude-vps');
  assert.strictEqual(String(fs.readFileSync(hostFile, 'utf8')).trim(), 'claude-vps');
  console.log('resolvePreferredSshHost: ok');
}


function testMediaCssConstantAndHistoryQuery() {
  const css = acp.CLAUDEBRIDGE_MEDIA_CSS;
  assert.ok(css.includes('/* CLAUDEBRIDGE-MEDIA-CSS:START */'));
  assert.ok(css.includes('/* CLAUDEBRIDGE-MEDIA-CSS:END */'));
  assert.ok(css.includes('.markdown-shadow-body img'));
  assert.ok(css.includes('max-height: 460px'));
  assert.ok(css.includes('object-fit: contain'));
  assert.ok(css.includes('cursor: zoom-in'));
  assert.ok(css.includes('table img'));
  assert.ok(!css.includes('max-width: min(100%, 340px)'));
  assert.ok(!css.includes('.markdown-local-file-link:has(img)'));
  const script = acp.buildAionUiSyncScript();
  assert.ok(script.includes('upsert_thumbnail_css_theme'));
  assert.ok(script.includes('thumbnailCssApplied'));
  assert.ok(script.includes('claudebridge_media_light'));
  assert.ok(script.includes('云桥台 · 媒体排版增强 (浅色)'));
  const hist = acp.buildAionUiHistoryReadScript();
  assert.ok(hist.includes('%![%'));
  assert.ok(hist.includes('%[![%'));
  assert.ok(hist.includes('%.mp4%'));
  assert.ok(hist.includes('%.webm%'));
  assert.ok(hist.includes('%.html%'));
  assert.ok(hist.includes('%.pdf%'));
  assert.ok(hist.includes('%/workspace/%'));
  console.log('media css constant + history query: ok');
}

function testThumbnailCssThemeUpsert() {
  assert.ok(pyBin, 'python with sqlite3 required for thumbnail css test');
  const dbPath = path.join(roaming, 'AionUi', 'aionui', 'aionui-theme-css.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try { fs.unlinkSync(dbPath); } catch { /* */ }

  const initPy = `
import sqlite3
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
con.execute('''CREATE TABLE agent_metadata (
  agent_id TEXT PRIMARY KEY,
  name TEXT, backend TEXT, agent_type TEXT, agent_source TEXT,
  command TEXT, args TEXT, icon TEXT, yolo_id TEXT, behavior_policy TEXT
)''')
con.execute('''CREATE TABLE client_preferences (
  user_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, key)
)''')
con.execute('''CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT
)''')
con.execute("INSERT INTO users(id, name) VALUES('user-1','Alice')")
con.execute("INSERT INTO client_preferences(user_id, key, value, updated_at) VALUES('user-1','theme.activeId',?,1700000000000)",
            ('"light"',))
con.execute("INSERT INTO client_preferences(user_id, key, value, updated_at) VALUES('user-1','theme.userThemes','[]',1700000000000)")
con.commit(); con.close()
print('db-ok')
`;
  const args = pyBin === 'py' ? ['-3', '-c', initPy] : ['-c', initPy];
  const r = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(r.status, 0, `init theme db failed: ${r.stderr || r.stdout}`);

  const first = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(first.ok, true, JSON.stringify(first));
  assert.strictEqual(first.thumbnailCssApplied, true, JSON.stringify(first));

  const active1 = queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.activeId'");
  assert.strictEqual(JSON.parse(active1[0].value), 'claudebridge_media_light');
  const themes1 = queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.userThemes'");
  const list1 = JSON.parse(themes1[0].value);
  const light = list1.find((t) => t.id === 'claudebridge_media_light');
  assert.ok(light, 'light theme missing: ' + themes1[0].value);
  assert.strictEqual(light.name, '云桥台 · 媒体排版增强 (浅色)');
  assert.ok(light.css.includes('/* CLAUDEBRIDGE-MEDIA-CSS:START */'));
  assert.ok(light.css.includes('max-height: 460px'));
  const cssOnce = light.css;

  const second = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(second.ok, true, JSON.stringify(second));
  assert.strictEqual(second.thumbnailCssApplied, true);
  const themes2 = queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.userThemes'");
  const list2 = JSON.parse(themes2[0].value);
  const light2 = list2.find((t) => t.id === 'claudebridge_media_light');
  assert.strictEqual(light2.css, cssOnce, 'css upsert must be idempotent');
  const startCount = (light2.css.split('CLAUDEBRIDGE-MEDIA-CSS:START') || []).length - 1;
  assert.strictEqual(startCount, 1, 'must not duplicate css anchor');

  // Custom theme: keep user CSS and patch anchor only
  const customCss = 'body{color:red} /* user */';
  const seedCustom = `
import sqlite3, json
con = sqlite3.connect(r'''${dbPath.replace(/\\/g, '/')}''')
themes = [{"id":"my-custom","name":"我的主题","appearance":"dark","css": ${JSON.stringify(customCss)}}]
con.execute("UPDATE client_preferences SET value=?, updated_at=? WHERE user_id=? AND key=?",
            (json.dumps("my-custom", ensure_ascii=False), 1700000000001, "user-1", "theme.activeId"))
con.execute("UPDATE client_preferences SET value=?, updated_at=? WHERE user_id=? AND key=?",
            (json.dumps(themes, ensure_ascii=False), 1700000000001, "user-1", "theme.userThemes"))
con.commit(); con.close()
print('seeded')
`;
  const seedArgs = pyBin === 'py' ? ['-3', '-c', seedCustom] : ['-c', seedCustom];
  const seedR = spawnSync(pyBin, seedArgs, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(seedR.status, 0, seedR.stderr || seedR.stdout);

  const customRes = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(customRes.ok, true, JSON.stringify(customRes));
  assert.strictEqual(customRes.thumbnailCssApplied, true);
  const activeC = queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.activeId'");
  assert.strictEqual(JSON.parse(activeC[0].value), 'my-custom');
  const themesC = JSON.parse(queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.userThemes'")[0].value);
  const mine = themesC.find((t) => t.id === 'my-custom');
  assert.ok(mine.css.includes('body{color:red}'));
  assert.ok(mine.css.includes('/* CLAUDEBRIDGE-MEDIA-CSS:START */'));
  const againCustom = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(againCustom.thumbnailCssApplied, true);
  const themesC2 = JSON.parse(queryDb(dbPath, "SELECT value FROM client_preferences WHERE key='theme.userThemes'")[0].value);
  assert.strictEqual(themesC2.find((t) => t.id === 'my-custom').css, mine.css);

  const skipped = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
    installThumbnailCss: false,
  });
  assert.strictEqual(skipped.ok, true, JSON.stringify(skipped));
  assert.strictEqual(skipped.thumbnailCssApplied, false);
  console.log('thumbnail css upsert: ok');
}

function testHistoryMediaUpgrade() {
  assert.ok(pyBin, 'python with sqlite3 required for history media test');
  const projectRoot = path.join(tmpRoot, 'projects', 'Godot', 'MediaHist');
  const workDir = path.join(projectRoot, 'work');
  const img = path.join(workDir, 'old.png');
  const html = path.join(workDir, '看图_P11四问.html');
  const video = path.join(workDir, 'clip.mp4');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(img, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(html, '<html></html>');
  fs.writeFileSync(video, Buffer.from('mp4'));

  const dbPath = path.join(roaming, 'AionUi', 'aionui', 'aionui-history-media.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  try { fs.unlinkSync(dbPath); } catch { /* */ }

  const textBody = [
    '[![旧图](/workspace/work/old.png)](/workspace/work/old.png)',
    '`work/看图_P11四问.html`',
    '![片](/workspace/work/clip.mp4)',
  ].join('\n');
  const msgContent = JSON.stringify({ content: textBody });
  const extra = JSON.stringify({
    agent_id: 'vps_claude_cc_remote',
    workspace: projectRoot.replace(/\\/g, '/'),
  });
  const seedPath = path.join(tmpRoot, 'history-media-seed.json');
  fs.writeFileSync(seedPath, JSON.stringify({ dbPath, extra, msgContent }), 'utf8');
  const initPy = `
import sqlite3, json, sys
seed = json.load(open(sys.argv[1], encoding='utf-8'))
con = sqlite3.connect(seed['dbPath'])
con.execute('''CREATE TABLE agent_metadata (
  id TEXT PRIMARY KEY NOT NULL, agent_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, agent_type TEXT NOT NULL, agent_source TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  backend TEXT, command TEXT, args TEXT, icon TEXT, yolo_id TEXT, behavior_policy TEXT
)''')
con.execute('''CREATE TABLE conversations (id TEXT PRIMARY KEY NOT NULL, type TEXT, extra TEXT)''')
con.execute('''CREATE TABLE messages (id TEXT PRIMARY KEY NOT NULL, conversation_id TEXT NOT NULL, type TEXT NOT NULL, content TEXT)''')
con.execute("INSERT INTO conversations(id, type, extra) VALUES('conv-media', 'acp', ?)", (seed['extra'],))
con.execute("INSERT INTO messages(id, conversation_id, type, content) VALUES('msg-media', 'conv-media', 'text', ?)", (seed['msgContent'],))
con.commit(); con.close()
print('db-ok')
`;
  const args = pyBin === 'py' ? ['-3', '-c', initPy, seedPath] : ['-c', initPy, seedPath];
  const initR = spawnSync(pyBin, args, { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  assert.strictEqual(initR.status, 0, `init media history db failed: ${initR.stderr || initR.stdout}`);

  const res = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { workDir: projectRoot, extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.strictEqual(res.repairedMessages, 1, JSON.stringify(res));
  const parsed = JSON.parse(queryDb(dbPath, "SELECT content FROM messages WHERE id='msg-media'")[0].content);
  assert.match(parsed.content, /!\[旧图\]\([A-Za-z]:\//, parsed.content);
  assert.ok(!parsed.content.includes('[![旧图]'), 'must unwrap nested thumbnail wrap');
  assert.ok(parsed.content.includes('[work/看图_P11四问.html]('), parsed.content);
  assert.match(parsed.content, /\[片\]\([A-Za-z]:\/.+\.mp4\)/, parsed.content);
  assert.ok(!parsed.content.includes('/workspace/work/clip.mp4'), parsed.content);
  assert.ok(!parsed.content.includes('/media-player?path='), parsed.content);

  const again = acp.syncToAionUi({
    sshHost: 'vps-claude-node',
    prefs: { workDir: projectRoot, extraDirs: [safeExtra] },
    dbPath,
    allowRestart: false,
    ccRemotePath: path.join(home, '.bun', 'bin', 'cc-remote.exe'),
  });
  assert.strictEqual(again.ok, true, JSON.stringify(again));
  assert.strictEqual(again.repairedMessages, 0, 'media history repair must be idempotent');
  console.log('history media upgrade: ok');
}

function testDiscoverAionUiWorkspacesAndMultiProjMounts() {
  const { DatabaseSync } = require('node:sqlite');
  const synthDb = path.join(tmpRoot, 'synth-aionui.db');
  const wsProjA = path.join(tmpRoot, 'ProjectRoot', 'SubGame');
  const wsTeamB = path.join(tmpRoot, 'TeamSpace');
  const wsTemp = path.join(tmpRoot, 'conversations', 'users', 'u1', 'custom-temp-999');
  const wsSsh = path.join(home, '.ssh');
  fs.mkdirSync(wsProjA, { recursive: true });
  fs.mkdirSync(wsTeamB, { recursive: true });
  fs.mkdirSync(wsTemp, { recursive: true });
  fs.mkdirSync(wsSsh, { recursive: true });

  const db = new DatabaseSync(synthDb);
  db.exec(`
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT, extra TEXT, updated_at INTEGER);
  `);
  db.prepare('INSERT INTO teams VALUES (?, ?, ?)').run('t1', 'DemoTeam', wsTeamB);
  db.prepare('INSERT INTO teams VALUES (?, ?, ?)').run('t2', 'BadSsh', wsSsh);
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run('c1', 'temp chat', JSON.stringify({ workspace: wsTemp }), 200);
  db.prepare('INSERT INTO conversations VALUES (?, ?, ?, ?)').run('c2', 'proj chat', JSON.stringify({ workspace: wsProjA }), 100);
  db.close();

  const found = acp.discoverAionUiWorkspaces({ dbPath: synthDb, force: true });
  const paths = found.map((x) => path.resolve(x.path));
  assert.ok(paths.includes(path.resolve(wsTeamB)), 'team workspace discovered');
  assert.ok(paths.includes(path.resolve(wsProjA)), 'conv project workspace discovered');
  assert.ok(!paths.some((p) => p.includes('custom-temp-999')), 'temp workspace excluded');
  assert.ok(!paths.some((p) => p.includes('.ssh')), 'sensitive .ssh excluded');

  // buildMountsFromPrefs with multi-project + projectRoots + includeAionUiWorkspaces
  const parentRoot = path.join(tmpRoot, 'ProjectRoot');
  const brandNewSub = path.join(parentRoot, 'BrandNewApp');
  const sensitiveParent = path.join(home, '.ssh');
  fs.mkdirSync(brandNewSub, { recursive: true });
  const built = acp.buildMountsFromPrefs({
    workDir: safeWork,
    projects: [
      { id: 'p1', name: 'Main', mainDir: safeWork, subDirs: [] },
    ],
    projectRoots: [
      parentRoot,
      'C:\\',
      '/',
      sensitiveParent,
    ],
  }, { includeAionUiWorkspaces: true, aionuiDbPath: synthDb, force: true });
  const mountHosts = built.mounts.map((m) => path.resolve(m.host));
  assert.ok(mountHosts.includes(path.resolve(wsTeamB)), 'team workspace merged into mounts');
  assert.ok(mountHosts.includes(path.resolve(parentRoot)), 'projectRoots parent mounted');
  assert.ok(!mountHosts.includes(path.resolve(wsProjA)), 'child workspace already under mounted projectRoot must not duplicate');
  assert.ok(!mountHosts.includes(path.resolve('C:\\')), 'bare drive root must be rejected');
  assert.ok(built.skipped.some((s) => s.reason === 'drive_root'), 'bare drive root logged in skipped');
  assert.ok(!mountHosts.includes(path.resolve(sensitiveParent)), 'sensitive parent must be rejected');

  // Isolated MCP tool probe: normalizeProjectRoots + local_workspace_info live child discovery + shared Chinese resource + secret shield
  const isoHome = path.join(tmpRoot, 'iso-takt-home');
  const isoRoot = path.join(tmpRoot, 'IsoParent');
  const isoChild = path.join(isoRoot, 'FreshGame');
  const isoAionRemote = path.join(isoRoot, 'Tool', 'work', 'aion-remote');
  const isoSharedRes = path.join(tmpRoot, '资源总库');
  const isoProjB = path.join(tmpRoot, 'IsoProjB');
  fs.mkdirSync(isoChild, { recursive: true });
  fs.mkdirSync(isoAionRemote, { recursive: true });
  fs.mkdirSync(isoSharedRes, { recursive: true });
  fs.mkdirSync(isoProjB, { recursive: true });
  fs.writeFileSync(path.join(isoChild, 'project.godot'), '; godot\n');
  fs.writeFileSync(path.join(isoAionRemote, 'client.p12'), 'secret');
  fs.writeFileSync(path.join(isoSharedRes, 'asset.txt'), 'shared-ok');
  const prefsPayload = {
    workDir: safeWork,
    activeProjectId: 'p1',
    projects: [
      { id: 'p1', name: 'Main', mainDir: safeWork, subDirs: [isoSharedRes] },
      { id: 'p2', name: 'Second', mainDir: isoProjB, subDirs: [] },
    ],
    projectRoots: [isoRoot],
  };
  fs.mkdirSync(isoHome, { recursive: true });
  fs.writeFileSync(path.join(isoHome, 'ui-prefs.json'), JSON.stringify(prefsPayload, null, 2));

  const mcpProbeScript = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const uiPrefs = require('./server/ui-prefs');
    const privacy = require('./mcp-server/privacy-shield');
    const mcp = require('./mcp-server/server');
    async function run() {
      assert.deepEqual(
        uiPrefs.normalizeProjectRoots([process.env.ISO_ROOT, 'C:\\\\', '/', process.env.ISO_ROOT]),
        [path.resolve(process.env.ISO_ROOT)]
      );
      // Cross-project link sync shares p1's mounted resource dir with p2
      const loadedPrefs = uiPrefs.load();
      uiPrefs.syncAllProjectsLinks(loadedPrefs, loadedPrefs.workDir);
      const p2ClaudeCfg = path.join(process.env.ISO_PROJ_B, '.claude', 'settings.local.json');
      assert.ok(fs.existsSync(p2ClaudeCfg), 'p2 settings.local.json must exist');
      assert.ok(fs.readFileSync(p2ClaudeCfg, 'utf8').includes('资源总库'), 'p2 must inherit p1 shared resource dir');

      const info1 = JSON.parse(await mcp.executeTool('local_workspace_info', {}));
      assert.ok(info1.discoveredProjects.some((p) => p.name === 'FreshGame' && p.kind === 'godot' && p.path === '/extra/IsoParent/FreshGame'));
      assert.ok(Array.isArray(info1.sharedResources) && info1.sharedResources.some((s) => s.path === '/extra/资源总库' && s.scope === 'all-projects' && s.shared === true));
      // Shared Chinese-named resource dir readable via BOTH Unicode alias and ASCII alias (incl. URL-encoded)
      const uniRead = await mcp.executeTool('local_read_file', { path: '/extra/资源总库/asset.txt' });
      assert.ok(String(uniRead).includes('shared-ok'));
      const encodedRead = await mcp.executeTool('local_read_file', { path: '/extra/' + encodeURIComponent('资源总库') + '/asset.txt' });
      assert.ok(String(encodedRead).includes('shared-ok'));
      const asciiRead = await mcp.executeTool('local_read_file', { path: '/extra/dir/asset.txt' });
      assert.ok(String(asciiRead).includes('shared-ok'));
      // describeProjectRoots exposes metadata + child detection while skipping hidden/_backup/secret
      fs.mkdirSync(path.join(process.env.ISO_ROOT, '_backup_old'), { recursive: true });
      const describedRoots = uiPrefs.describeProjectRoots([process.env.ISO_ROOT]);
      assert.equal(describedRoots.length, 1);
      assert.equal(describedRoots[0].exists, true);
      assert.equal(describedRoots[0].virtualPath, '/extra/IsoParent');
      assert.ok(describedRoots[0].children.some((c) => c.name === 'FreshGame' && c.kind === 'godot'));
      assert.ok(!describedRoots[0].children.some((c) => c.name === '_backup_old'));
      // Create another brand-new project on disk without restart & verify hot discovery
      const secondSub = path.join(process.env.ISO_ROOT, 'InstantNode');
      fs.mkdirSync(secondSub, { recursive: true });
      fs.writeFileSync(path.join(secondSub, 'package.json'), '{}');
      privacy.invalidateRootsCache();
      const info2 = JSON.parse(await mcp.executeTool('local_workspace_info', {}));
      assert.ok(info2.discoveredProjects.some((p) => p.name === 'InstantNode' && p.kind === 'node' && p.path === '/extra/IsoParent/InstantNode'));
      // Secret dir & cert inside projectRoot must remain strictly blocked (and mention .ssh)
      await assert.rejects(
        () => mcp.executeTool('local_read_file', { path: '/extra/IsoParent/Tool/work/aion-remote/client.p12' }),
        /拒绝访问.*\.ssh/
      );
      await assert.rejects(
        () => mcp.executeTool('local_list_dir', { path: '/extra/IsoParent/Tool/work/aion-remote' }),
        /拒绝访问.*\.ssh/
      );
      console.log('PROBE_OK');
    }
    run().catch((e) => { console.error(e); process.exit(1); });
  `;
  const probeRes = spawnSync(process.execPath, ['-e', mcpProbeScript], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      TAKT_HOME: isoHome,
      CLAUDEBRIDGE_SKIP_AIONUI_DISCOVERY: '1',
      ISO_ROOT: isoRoot,
      ISO_PROJ_B: isoProjB,
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  assert.strictEqual(probeRes.status, 0, `mcp probe failed: ${probeRes.stderr || probeRes.stdout}`);
  assert.ok((probeRes.stdout || '').includes('PROBE_OK'));
  console.log('discoverAionUiWorkspaces + multi-project mounts: ok');
}

function main() {
  try {
    testDetectEnvironment();
    testAliasFromPathChinese();
    testBuildMountsSensitive();
    testBuildMountsChineseAlias();
    testSyncSandboxConfig();
    testDetectLegacyMountCompat();
    testExportClientConfig();
    testSyncToAionUi();
    testRepairHistoryImages();
    testRealAionUiSchemaUpsert();
    testResolvePreferredSshHost();
    testOpenAionUiMissing();
    testOpenAionUiMockSpawn();
    testMediaCssConstantAndHistoryQuery();
    testThumbnailCssThemeUpsert();
    testHistoryMediaUpgrade();
    testDiscoverAionUiWorkspacesAndMultiProjMounts();
    console.log(JSON.stringify({ ok: true, tmp: tmpRoot, scenarios: 17 }));
  } finally {
    cleanup();
  }
}

main();
