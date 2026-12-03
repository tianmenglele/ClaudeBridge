const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const os = require('os');
const assert = require('assert');
const crypto = require('crypto');

function get(port, p) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: p, headers: { Host: '127.0.0.1:' + port, Origin: 'http://127.0.0.1:' + port } }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => resolve({ status: res.statusCode, ct: res.headers['content-type'], body: b }));
    });
    req.on('error', reject); req.end();
  });
}

function assertStaticHtml(html, label) {
  assert.ok(html.includes('id="host"'), label + ' host');
  assert.ok(/class="panel on"[^>]*id="p_connect"|id="p_connect"[^>]*class="panel on"/.test(html) || html.includes('id="p_connect"') && html.includes('class="panel on"'), label + ' panel on');
  assert.ok(html.includes('data-step="connect"'), label + ' rail step');
  assert.ok(html.includes('bootBanner'), label + ' boot banner');
  assert.ok(html.includes('wizard-app.js?v='), label + ' cache bust');
  // must NOT rely only on empty rail
  const rail = html.match(/id="rail"[\s\S]*?<\/ol>/);
  assert.ok(rail && rail[0].includes('<li'), label + ' static li');
}

(async () => {
  const diskHtml = fs.readFileSync('server/public/wizard.html', 'utf8');
  assertStaticHtml(diskHtml, 'disk');

  // live old 3080 evidence (do not restart)
  let live404 = null;
  try {
    const liveJs = await get(3080, '/wizard-app.js');
    live404 = liveJs.status;
    const liveHtml = await get(3080, '/wizard.html');
    console.log(JSON.stringify({ liveWizardAppStatus: liveJs.status, liveWizardHtmlStatus: liveHtml.status, liveHtmlHasStaticForm: liveHtml.body.includes('id="host"') && liveHtml.body.includes('panel on'), note: 'live 3080 process may still be pre-route; static html on disk is new but process serves memory? actually serves files from disk for html' }));
    // Live HTML is read from disk each request - so NEW static form should already appear on 3080 HTML even while JS 404s!
  } catch (e) {
    console.log('live3080 unreachable', String(e.message || e));
  }

  // fresh isolated server
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-pe-'));
  const uiPort = 13610 + Math.floor(Math.random() * 200);
  const mcpPort = 28910 + Math.floor(Math.random() * 200);
  const env = { ...process.env, CLAUDEBRIDGE_HOME: tmp, TAKT_HOME: tmp, TAKT_PORT: String(uiPort), PORT: String(uiPort), CLAUDEBRIDGE_PORT: String(uiPort), TAKT_MCP_PORT: String(mcpPort), CLAUDEBRIDGE_MCP_PORT: String(mcpPort), TAKT_REQUIRE_MCP_TOKEN: '1' };
  const wb = spawn(process.execPath, ['server/server.js'], { cwd: process.cwd(), env, stdio: 'ignore' });
  const mcp = spawn(process.execPath, ['mcp-server/server.js', '--http'], { cwd: process.cwd(), env, stdio: 'ignore' });
  await new Promise(r => setTimeout(r, 1200));
  try {
    const html = await get(uiPort, '/wizard.html');
    const js = await get(uiPort, '/wizard-app.js');
    const jsV = await get(uiPort, '/wizard-app.js?v=LAYOUT-20261109-ux1');
    const plat = await get(uiPort, '/api/platform');
    assert.equal(html.status, 200);
    assert.equal(js.status, 200);
    assert.equal(jsV.status, 200);
    assert.ok((js.ct || '').includes('javascript'));
    assertStaticHtml(html.body, 'fresh');
    const pj = JSON.parse(plat.body);
    assert.equal(pj.uiAssetsVersion, 'LAYOUT-20261118-redesign-v3');
    assert.equal(pj.assetProto, 1);
    // non-empty fixture home without secrets: empty nodes placeholder
    fs.writeFileSync(path.join(tmp, 'nodes.json'), JSON.stringify([{ id: 'node-1', name: 'Linux 鑺傜偣 1', badge: 'LX-1', sshHost: '', remoteWorkDir: '/root/work', enabled: false }], null, 2));
    const html2 = await get(uiPort, '/wizard.html');
    assertStaticHtml(html2.body, 'nonempty-home');
    console.log(JSON.stringify({
      ok: true,
      liveWizardAppStatus: live404,
      fresh: { uiPort, wizardHtml: html.status, wizardApp: js.status, ct: js.ct, uiAssetsVersion: pj.uiAssetsVersion, htmlSha16: crypto.createHash('sha256').update(html.body).digest('hex').slice(0,16), jsSha16: crypto.createHash('sha256').update(js.body).digest('hex').slice(0,16) },
      diskHtmlHasStaticForm: true,
      evidence: 'fresh stack serves wizard-app.js; live 3080 may still 404 until process refresh'
    }, null, 2));
  } finally {
    try { wb.kill(); } catch {}
    try { mcp.kill(); } catch {}
  }
})().catch(e => { console.error(e); process.exit(1); });
