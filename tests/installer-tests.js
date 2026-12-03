'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const installers = require('../server/vps-installers');
const catalog = require('../server/install-catalog');

async function main() {
  const report = { ok: true, mock: true, realVpsAcceptance: false, executedUntrustedCode: false, checks: {} };
  assert.equal(installers.classifyExistingNode('missing').present, false);
  assert.equal(installers.classifyExistingNode('v24.22.2').reusable, true);
  assert.equal(installers.classifyExistingNode('v18.20.8').tooOld, true);
  assert.equal(installers.classifyExistingClaude('missing').present, false);
  report.checks.classify = true;

  const facts = { ARCH: 'x86_64', HAS_NODE: 'missing', HAS_CLAUDE: 'missing' };
  const nodeItem = installers.planNodeItem(facts);
  assert.equal(nodeItem.artifact.sha256.length, 64);
  assert.match(nodeItem.artifact.url, /^https:\/\/nodejs\.org\/dist\//);
  const claudeItem = installers.planClaudeItem(facts);
  assert.equal(claudeItem.artifact.sha256.length, 64);
  assert.match(claudeItem.artifact.url, /^https:\/\/downloads\.claude\.ai\/claude-code-releases\//);
  report.checks.planArtifacts = true;

  assert.equal(installers.planNodeItem({ ARCH: 'ppc64le', HAS_NODE: 'missing' }).blocked, true);
  assert.equal(installers.planNodeItem({ ARCH: 'x86_64', HAS_NODE: 'v16.20.0' }).blocked, true);
  report.checks.unsupportedAndNoBlindUpgrade = true;

  const nodeScript = installers.buildNodeInstallScript(nodeItem.artifact);
  const claudeScript = installers.buildClaudeInstallScript(claudeItem.artifact);
  installers.assertNoPipeInstall(nodeScript);
  installers.assertNoPipeInstall(claudeScript);
  assert.match(nodeScript, /sha256sum -c/);
  assert.match(claudeScript, /sha256sum -c/);
  assert.match(nodeScript, /NODE_INSTALL_OK|NODE_PROBE_FAIL/);
  assert.match(claudeScript, /CLAUDE_INSTALL_OK|CLAUDE_PROBE_FAIL/);
  assert.doesNotMatch(nodeScript, /curl[^\n]*\|\s*bash/);
  report.checks.scriptSafety = true;

  const live = await installers.verifyCatalogAgainstOfficial();
  assert.equal(live.ok, true);
  report.checks.verifyCatalogLive = live;

  let mismatch = false;
  try {
    await installers.downloadAndVerify(catalog.NODE.sources.shasums, path.join(os.tmpdir(), 'takt-bad-' + Date.now()), '0'.repeat(64), { maxBytes: 1024 * 1024 });
  } catch (e) { mismatch = /sha256 mismatch|HTTP/.test(String(e.message || e)); }
  assert.equal(mismatch, true);
  report.checks.hashMismatchAborts = true;

  let inj = false;
  try { installers.buildNodeInstallScript({ url: 'https://evil.example/x.tgz', sha256: 'a'.repeat(64), file: 'x.tar.gz' }); } catch { inj = true; }
  assert.equal(inj, true);
  let inj2 = false;
  try { installers.buildClaudeInstallScript({ url: 'https://evil.example/claude', sha256: 'b'.repeat(64) }); } catch { inj2 = true; }
  assert.equal(inj2, true);
  report.checks.urlAllowlist = true;

  // Remote node/claude execute installs from the pinned script.
  // Local route may set needs_manual so the wizard does not modify the Windows host.
  const wiz = fs.readFileSync(path.join(__dirname, '../server/vps-wizard.js'), 'utf8');
  assert.match(wiz, /buildNodeInstallScript/);
  assert.match(wiz, /buildClaudeInstallScript/);
  assert.match(wiz, /state\.route === 'local' && \(item\.id === 'node' \|\| item\.id === 'claude'\)/);
  assert.doesNotMatch(wiz, /if \(item\.id === 'node' \|\| item\.id === 'claude'\) \{[\s\S]{0,220}needs_manual/);
  report.checks.wizardWired = true;

  console.log(JSON.stringify(report, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
