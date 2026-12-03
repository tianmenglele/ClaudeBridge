'use strict';
/**
 * Route selection: local / vm / vps — mock only, no real SSH.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-routes-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
process.env.TAKT_REQUIRE_MCP_TOKEN = '1';

const envRoutes = require('../server/env-routes');
const wizard = require('../server/vps-wizard');

async function main() {
  assert.equal(envRoutes.normalizeRoute(''), null);
  assert.equal(envRoutes.normalizeRoute(null), null);
  assert.equal(envRoutes.normalizeRoute('VPS').id, 'vps');
  assert.equal(envRoutes.normalizeRoute('vm').needsRemoteSsh, true);
  assert.equal(envRoutes.normalizeRoute('local').needsRemoteSsh, false);

  assert.deepEqual(envRoutes.stepsForRoute(null), ['route']);
  assert.deepEqual(envRoutes.stepsForRoute('local'), ['route', 'preflight', 'plan', 'auth', 'done']);
  assert.deepEqual(envRoutes.stepsForRoute('vm'), [
    'route', 'connect', 'fingerprint', 'preflight', 'plan', 'auth', 'done',
  ]);
  assert.deepEqual(envRoutes.stepsForRoute('vps'), envRoutes.stepsForRoute('vm'));

  const localChoices = envRoutes.normalizeChoices({
    projectSource: 'remote',
    wantNovnc: true,
    wantTempBbr: true,
    wantGit: true,
    wantLiveness: true,
    autoAptBasics: true,
    installNodeClaude: false,
  }, 'local');
  assert.equal(localChoices.wantNovnc, false);
  assert.equal(localChoices.wantTempBbr, false);
  assert.equal(localChoices.wantGit, false);
  assert.equal(localChoices.wantLiveness, false);
  assert.equal(localChoices.autoAptBasics, false);
  assert.equal(localChoices.installNodeClaude, false);
  assert.equal(localChoices.projectSource, 'remote');

  const vpsChoices = envRoutes.normalizeChoices({
    wantNovnc: true,
    wantTempBbr: true,
    wantLiveness: false,
  }, 'vps');
  assert.equal(vpsChoices.wantNovnc, true);
  assert.equal(vpsChoices.wantTempBbr, true);
  assert.equal(vpsChoices.wantLiveness, false);

  let threw = false;
  try {
    wizard.setRoute({});
  } catch {
    threw = true;
  }
  assert.equal(threw, true);

  const setLocal = wizard.setRoute({
    route: 'local',
    choices: { installNodeClaude: true, projectSource: 'windows' },
  });
  assert.equal(setLocal.state.route, 'local');
  assert.deepEqual(setLocal.steps, envRoutes.stepsForRoute('local'));
  assert.equal(setLocal.state.routeMeta.needsRemoteSsh, false);

  threw = false;
  try {
    await wizard.startConnection({ host: '127.0.0.1', user: 'x' });
  } catch (e) {
    threw = /本机路线|无需/.test(String(e && e.message || e));
  }
  assert.equal(threw, true, 'local route must reject remote SSH start');

  const localPf = await wizard.runLocalPreflight();
  assert.equal(localPf.state.route, 'local');
  assert.ok(localPf.preflight && localPf.preflight.local);
  assert.ok(localPf.plan && Array.isArray(localPf.plan.items));
  assert.ok(localPf.plan.items.some((i) => i.id === 'local_route_note'));
  assert.equal(localPf.plan.items.some((i) => i.id === 'novnc_stack'), false);
  assert.equal(localPf.state.stage, 'plan');

  const setVm = wizard.setRoute({
    route: 'vm',
    choices: { wantNovnc: true, wantGit: false, wantLiveness: true },
  });
  assert.equal(setVm.state.route, 'vm');
  assert.equal(setVm.state.connection, null, 'changing route clears connection');
  assert.equal(setVm.state.routeChoices.wantNovnc, true);
  assert.equal(setVm.state.routeChoices.wantGit, false);
  assert.ok(setVm.steps.includes('connect'));
  assert.ok(setVm.steps.includes('fingerprint'));

  const setVps = wizard.setRoute({
    route: 'vps',
    choices: { wantNovnc: false, wantTempBbr: true, autoAptBasics: false },
  });
  assert.equal(setVps.state.route, 'vps');
  assert.equal(setVps.state.routeChoices.wantTempBbr, true);
  assert.equal(setVps.state.routeChoices.autoAptBasics, false);
  assert.equal(setVps.state.execLocation.model, 'vps');

  const pub = wizard.publicState();
  assert.equal(pub.route, 'vps');
  assert.ok(Array.isArray(pub.routes) && pub.routes.length === 3);
  assert.ok(pub.routes.every((r) => r.id && r.label && typeof r.needsRemoteSsh === 'boolean'));

  console.log('wizard-routes: ok');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
