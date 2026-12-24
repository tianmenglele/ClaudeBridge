'use strict';
/**
 * Offline unit tests for server/module-registry.js — no network / no real prefs IO.
 */
const assert = require('node:assert/strict');
const {
  MODULE_CATALOG,
  normalizeModules,
  deriveLegacyWorkbenchMode,
  buildRemoteCloudcliInspectAndDedupeScript,
  parseRemoteCloudcliScriptOutput,
  createRegistry,
  MARKER,
} = require('../server/module-registry');

const EXPECTED_ORDER = [
  'acp-bridge',
  'cloudcli',
  'friday',
  'terminal',
  'local-tools-mcp',
  'remote-access',
  'safe-browser',
];

function testCatalog() {
  assert.equal(MODULE_CATALOG.length, 7);
  assert.deepEqual(MODULE_CATALOG.map((m) => m.id), EXPECTED_ORDER);

  const byId = Object.fromEntries(MODULE_CATALOG.map((m) => [m.id, m]));
  assert.equal(byId['acp-bridge'].category, 'client');
  assert.equal(byId['acp-bridge'].defaultEnabled, true);
  assert.equal(byId['acp-bridge'].configHref, '/modules#acp-bridge');
  assert.equal(byId.cloudcli.defaultEnabled, true);
  assert.equal(byId.cloudcli.configHref, '/home');
  assert.equal(byId.friday.defaultEnabled, false);
  assert.equal(byId.friday.configHref, '/updates#friday');
  assert.equal(byId.terminal.defaultEnabled, true);
  assert.equal(byId.terminal.configHref, '/index.html');
  assert.equal(byId['local-tools-mcp'].category, 'capability');
  assert.equal(byId['local-tools-mcp'].defaultEnabled, true);
  assert.equal(byId['local-tools-mcp'].configHref, '/bridge');
  assert.equal(byId['remote-access'].defaultEnabled, false);
  assert.equal(byId['remote-access'].configHref, '/settings');
  assert.equal(byId['safe-browser'].defaultEnabled, true);
  assert.equal(byId['safe-browser'].configHref, '/home');

  for (const m of MODULE_CATALOG) {
    assert.ok(m.nameZh && String(m.nameZh).trim(), m.id + ' nameZh');
    assert.ok(m.nameEn && String(m.nameEn).trim(), m.id + ' nameEn');
    assert.ok(m.descZh && String(m.descZh).trim(), m.id + ' descZh');
    assert.ok(m.descEn && String(m.descEn).trim(), m.id + ' descEn');
    assert.ok(m.configHref && m.configHref.startsWith('/'), m.id + ' configHref');
    assert.ok(m.category === 'client' || m.category === 'capability', m.id + ' category');
  }
}

function testNormalizeMigration() {
  // No modules → migrate from workbenchMode cloudcli
  let m = normalizeModules(null, { workbenchMode: 'cloudcli' });
  assert.equal(m.cloudcli.enabled, true);
  assert.equal(m.friday.enabled, false);
  assert.equal(m['acp-bridge'].enabled, true);
  assert.equal(m['remote-access'].enabled, false);
  assert.equal(m.terminal.enabled, true);
  assert.equal(m['safe-browser'].enabled, true);

  m = normalizeModules(undefined, { workbenchMode: 'friday' });
  assert.equal(m.cloudcli.enabled, false);
  assert.equal(m.friday.enabled, true);

  m = normalizeModules({}, { workbenchMode: 'both' });
  assert.equal(m.cloudcli.enabled, true);
  assert.equal(m.friday.enabled, true);

  m = normalizeModules(null, {
    workbenchMode: 'cloudcli',
    cloudcliRemoteAccess: { enabled: true, acked: true },
  });
  assert.equal(m['remote-access'].enabled, true);

  // Explicit modules win; do not re-migrate from legacy
  m = normalizeModules(
    { cloudcli: { enabled: false }, friday: { enabled: false }, 'remote-access': { enabled: true } },
    { workbenchMode: 'both', cloudcliRemoteAccess: { enabled: false } },
  );
  assert.equal(m.cloudcli.enabled, false);
  assert.equal(m.friday.enabled, false);
  assert.equal(m['remote-access'].enabled, true);
  assert.equal(m['acp-bridge'].enabled, true, 'missing keys keep defaultEnabled');
}

function testDeriveLegacy() {
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: true },
    friday: { enabled: true },
  }), 'both');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: false },
    friday: { enabled: true },
  }), 'friday');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: true },
    friday: { enabled: false },
  }), 'cloudcli');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: false },
    friday: { enabled: false },
  }), 'cloudcli');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: false },
    friday: { enabled: false },
  }, 'friday'), 'friday');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: false },
    friday: { enabled: false },
  }, 'both'), 'both');
  assert.equal(deriveLegacyWorkbenchMode({
    cloudcli: { enabled: false },
    friday: { enabled: false },
  }, 'nope'), 'cloudcli');
}

async function testListIsolation() {
  const reg = createRegistry({
    getPrefs: () => ({ workbenchMode: 'cloudcli', modules: null }),
    getCloudcliStatus: async () => ({ running: true }),
    getAcpStatus: async () => { throw new Error('acp boom'); },
    getFridayStatus: async () => ({ running: false }),
    getMcpStatus: async () => ({ ok: true }),
    getRemoteAccessStatus: async () => ({ enabled: false }),
    getSafeBrowserStatus: async () => ({ ok: true }),
  });
  const list = await reg.listWithStatus();
  assert.equal(list.ok, true);
  assert.equal(list.modules.some((m) => m.id === 'friday'), false, 'friday must be hidden when shielded by default');
  const fullList = await reg.listWithStatus({ includeHidden: true });
  assert.equal(fullList.modules.length, 7, 'includeHidden must still expose full catalog');
  assert.equal(list.modules.length, 6, 'shielded default list must contain 6 visible modules');
  const acp = list.modules.find((x) => x.id === 'acp-bridge');
  const cloud = list.modules.find((x) => x.id === 'cloudcli');
  assert.equal(acp.health, 'degraded');
  assert.match(acp.error, /acp boom/);
  assert.equal(cloud.health, 'ok');
  assert.equal(cloud.status.running, true);
  assert.equal(cloud.enabled, true);
}

async function testToggleEffects() {
  let saved = null;
  const calls = {
    stopCloudcliLocal: 0,
    stopRemoteCloudcli: 0,
    syncAcp: 0,
    stopFriday: 0,
  };
  let prefs = {
    workbenchMode: 'both',
    modules: {
      cloudcli: { enabled: true },
      friday: { enabled: true },
      'acp-bridge': { enabled: false },
    },
    cloudcliRemoteAccess: { enabled: false, acked: false },
  };

  const reg = createRegistry({
    getPrefs: () => prefs,
    savePrefs: (patch) => {
      saved = patch;
      prefs = { ...prefs, ...patch, modules: patch.modules || prefs.modules };
    },
    stopCloudcliLocal: async () => { calls.stopCloudcliLocal += 1; return { stopped: true }; },
    stopRemoteCloudcli: async () => { calls.stopRemoteCloudcli += 1; return { stopped: true }; },
    syncAcp: async () => { calls.syncAcp += 1; return { synced: true }; },
    stopFriday: async () => { calls.stopFriday += 1; return { stopped: true }; },
    getCloudcliStatus: async () => ({ running: false }),
    getAcpStatus: async () => ({ ok: true }),
    getFridayStatus: async () => ({ running: false }),
  });

  // Disable cloudcli + stopRemote
  let r = await reg.toggleModule('cloudcli', { enabled: false, stopRemote: true });
  assert.equal(r.ok, true);
  assert.equal(r.module.enabled, false);
  assert.equal(calls.stopCloudcliLocal, 1);
  assert.equal(calls.stopRemoteCloudcli, 1);
  assert.equal(r.effects.stopCloudcliLocal.ok, true);
  assert.equal(r.effects.stopRemoteCloudcli.ok, true);
  assert.equal(saved.modules.cloudcli.enabled, false);
  assert.ok(saved.workbenchMode === 'friday' || saved.workbenchMode === 'cloudcli' || saved.workbenchMode === 'both');
  assert.equal(saved.workbenchMode, 'friday');

  // Enable acp-bridge → syncAcp (fault-tolerant)
  r = await reg.toggleModule('acp-bridge', { enabled: true });
  assert.equal(r.module.enabled, true);
  assert.equal(calls.syncAcp, 1);
  assert.equal(r.effects.syncAcp.ok, true);

  // Disable friday — verify shielded error by default, then enable env to verify legacy toggle path
  let fridayShieldErr = null;
  try {
    await reg.toggleModule('friday', { enabled: false });
  } catch (err) {
    fridayShieldErr = err;
  }
  assert.ok(fridayShieldErr && fridayShieldErr.code === 'MODULE_DISABLED' && fridayShieldErr.statusCode === 404, 'friday toggle must be blocked with 404 when shielded');

  const prevFri = process.env.CLAUDEBRIDGE_ENABLE_FRIDAY;
  process.env.CLAUDEBRIDGE_ENABLE_FRIDAY = '1';
  try {
    r = await reg.toggleModule('friday', { enabled: false });
    assert.equal(r.module.enabled, false);
    assert.equal(calls.stopFriday, 1);
    assert.equal(saved.modules.cloudcli.enabled, false);
    assert.equal(saved.modules.friday.enabled, false);
    assert.equal(saved.workbenchMode, 'friday');
  } finally {
    if (prevFri === undefined) delete process.env.CLAUDEBRIDGE_ENABLE_FRIDAY;
    else process.env.CLAUDEBRIDGE_ENABLE_FRIDAY = prevFri;
  }

  // remote-access mirrors cloudcliRemoteAccess
  r = await reg.toggleModule('remote-access', { enabled: true });
  assert.equal(saved.cloudcliRemoteAccess.enabled, true);
  assert.equal(saved.modules['remote-access'].enabled, true);

  // Illegal id
  let threw = false;
  try {
    await reg.toggleModule('no-such-module', { enabled: true });
  } catch (err) {
    threw = true;
    assert.match(String(err.message || err), /unknown_module/);
  }
  assert.equal(threw, true);

  // syncAcp failure must not block toggle
  const reg2 = createRegistry({
    getPrefs: () => ({ modules: { 'acp-bridge': { enabled: false } } }),
    savePrefs: () => {},
    syncAcp: async () => { throw new Error('sync fail'); },
  });
  r = await reg2.toggleModule('acp-bridge', { enabled: true });
  assert.equal(r.ok, true);
  assert.equal(r.module.enabled, true);
  assert.equal(r.effects.syncAcp.ok, false);
  assert.match(r.effects.syncAcp.error, /sync fail/);
}

function testRemoteScript() {
  const dedupe = buildRemoteCloudcliInspectAndDedupeScript({ keepPort: 3101 });
  const stop = buildRemoteCloudcliInspectAndDedupeScript({ stopAll: true });

  for (const script of [dedupe, stop]) {
    assert.match(script, /\bid -u\b/);
    assert.match(script, /\bid -un\b/);
    assert.ok(script.includes(MARKER), 'exact CloudCLI marker');
    assert.ok(!/pkill\s+-f\s+node\b/.test(script), 'no blanket pkill -f node');
    assert.ok(!/killall\s+node\b/.test(script), 'no killall node');
    assert.ok(script.includes('os.getuid()') || script.includes('owner_uid'), 'uid scoped');
    assert.ok(script.includes('SIGTERM'));
    assert.ok(script.includes('SIGKILL'));
    assert.ok(script.includes('python3'));
  }
  assert.ok(dedupe.includes('3101') || dedupe.includes('KEEP_PORT = 3101'));
  assert.ok(stop.includes('"stop_all"') || stop.includes("'stop_all'") || stop.includes('stop_all'));
  assert.ok(dedupe.includes('dedupe'));

  const parsed = parseRemoteCloudcliScriptOutput(
    'noise\n{"action":"dedupe","user":"dev","foundPids":[11,22],"keptPid":22,"killedPids":[11],"remainingCount":1,"error":null}\n',
  );
  assert.equal(parsed.action, 'dedupe');
  assert.equal(parsed.user, 'dev');
  assert.deepEqual(parsed.foundPids, [11, 22]);
  assert.equal(parsed.keptPid, 22);
  assert.deepEqual(parsed.killedPids, [11]);
  assert.equal(parsed.remainingCount, 1);
  assert.equal(parsed.error, null);

  const empty = parseRemoteCloudcliScriptOutput('no json here');
  assert.equal(empty.error, 'no_json');
  assert.deepEqual(empty.foundPids, []);
}

async function main() {
  testCatalog();
  testNormalizeMigration();
  testDeriveLegacy();
  await testListIsolation();
  await testToggleEffects();
  testRemoteScript();
  console.log('module-registry: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
