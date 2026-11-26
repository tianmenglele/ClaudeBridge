'use strict';
/**
 * Unit & API contract checks for server/app-updater.js.
 * Isolated temp CLAUDEBRIDGE_HOME; zero external network access.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claudebridge-updater-'));
process.env.CLAUDEBRIDGE_HOME = tmpHome;
process.env.TAKT_HOME = tmpHome;
process.env.CLAUDEBRIDGE_DISABLE_AUTO_UPDATE_CHECK = '1';

const updater = require('../server/app-updater');

function cleanup() {
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
}

async function main() {
  try {
    // 1. Semver comparison
    assert.equal(updater.compareSemverLt('1.0.0', '1.0.1'), true);
    assert.equal(updater.compareSemverLt('v1.0.0', 'v1.1.0'), true);
    assert.equal(updater.compareSemverLt('1.2.3', '1.2.3'), false);
    assert.equal(updater.compareSemverLt('2.0.0', '1.9.9'), false);
    assert.equal(updater.compareSemverLt('1.0.0-beta.1', '1.0.0'), true);
    assert.equal(updater.compareSemverLt('1.0.0', '1.0.0-beta.1'), false);

    // 2. Release asset picker & SHA256SUMS parser
    const picked = updater.pickReleaseAssets([
      { name: 'notes.txt', browser_download_url: 'https://github.com/a/b/notes.txt', size: 10 },
      { name: 'ClaudeBridge-win-x64-v1.2.0.zip', browser_download_url: 'https://github.com/tianmenglele/ClaudeBridge/releases/download/v1.2.0/ClaudeBridge-win-x64-v1.2.0.zip', size: 12345 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/tianmenglele/ClaudeBridge/releases/download/v1.2.0/SHA256SUMS.txt', size: 96 },
    ]);
    assert.equal(picked.asset.name, 'ClaudeBridge-win-x64-v1.2.0.zip');
    assert.ok(picked.checksumsUrl.endsWith('/SHA256SUMS.txt'));

    const digest = updater.parseSha256Sums(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  ClaudeBridge-win-x64-v1.2.0.zip\n',
      'ClaudeBridge-win-x64-v1.2.0.zip'
    );
    assert.equal(digest, '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    assert.equal(updater.parseSha256Sums('badline', 'ClaudeBridge-win-x64-v1.2.0.zip'), null);

    // 3. Strict HTTPS GitHub download URL allowlist
    assert.equal(updater.isAllowedDownloadUrl('https://github.com/tianmenglele/ClaudeBridge/releases/download/v1.0.0/ClaudeBridge-win-x64-v1.0.0.zip'), true);
    assert.equal(updater.isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/123'), true);
    assert.equal(updater.isAllowedDownloadUrl('http://github.com/tianmenglele/ClaudeBridge/a.zip'), false);
    assert.equal(updater.isAllowedDownloadUrl('https://evil.example.com/ClaudeBridge.zip'), false);

    // 4. Detached updater script preserves .git / WebView2Runtime, backs up exe, relaunches
    const ps1 = updater.buildUpdaterScript({
      appRoot: 'C:\\Apps\\ClaudeBridge',
      stagingDir: 'C:\\Temp\\stage',
      exeName: 'ClaudeBridge.exe',
      targetVersion: '1.2.0',
      resultFile: path.join(tmpHome, 'last-apply.json'),
    });
    assert.ok(ps1.includes('$skipTop = @(".git", "WebView2Runtime")'));
    assert.ok(ps1.includes('Copy-Item -LiteralPath $exePath -Destination $bakPath -Force'));
    assert.ok(ps1.includes('Start-Process -FilePath $exePath'));

    // 5. Reject applyAppUpdate without explicit confirm=true
    await assert.rejects(() => updater.applyAppUpdate({}), /confirm=true/);

    // 6. Cached summary shape
    const summary = updater.getAppUpdateSummary();
    assert.equal(summary.repo, 'tianmenglele/ClaudeBridge');
    assert.ok(typeof summary.currentVersion === 'string' && summary.currentVersion.length > 0);
    assert.equal(summary.hasUpdate, false);

    // 7. Quick loopback HTTP contract for buildUpdaterScript/apply validation (no real GitHub hit)
    const srv = http.createServer(async (req, res) => {
      if (req.url === '/api/updates/app/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, app: updater.getAppUpdateSummary(), job: updater.getApplyJob() }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const p = srv.address().port;
    const stRes = await fetch(`http://127.0.0.1:${p}/api/updates/app/status`).then((r) => r.json());
    assert.equal(stRes.ok, true);
    assert.equal(stRes.app.repo, 'tianmenglele/ClaudeBridge');
    await new Promise((r) => srv.close(r));

    console.log(JSON.stringify({ ok: true, repo: summary.repo, version: summary.currentVersion }));
  } finally {
    cleanup();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
