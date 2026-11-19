'use strict';
const http = require('http');
const path = require('path');
const S = path.join(__dirname, '..', 'server');
const vsb = require(path.join(S, 'vps-safe-browser.js'));
const { createCloudCliQuotaProxy } = require(path.join(S, 'cloudcli-quota-proxy.js'));

let fails = 0;
const check = (name, cond, extra) => {
  if (!cond) fails++;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`);
};

function req(port, method, p, headers, body) {
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* ignore */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', (e) => resolve({ status: 0, json: { error: e.message } }));
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  check('TARGET_URL 硬编码', vsb.TARGET_URL === 'https://claude.ai/settings/usage');

  const st = vsb.getStatus();
  check('getStatus 读取 VPS 连接', st.vpsConfigured === true, `browser=${st.browser.name}`);

  const bad = await vsb.openResetUsageBrowser({
    vpsWizard: { loadState: () => ({ connection: { host: '203.0.113.9', user: 'nobody', port: 22 } }) },
  });
  check('无效主机 Fail-Closed', bad.ok === false && bad.failClosed === true && !bad.launched, bad.error);
  check('Fail-Closed 后无残留隧道', vsb.getStatus().tunnel.active === false);

  const dry = await vsb.openResetUsageBrowser({ dryRun: true });
  check('真实 VPS dryRun 隧道就绪', dry.ok === true && dry.dryRun === true && dry.launched === false, dry.error || `socks=${dry.socksPort}`);
  if (dry.ok) {
    const need = ['--proxy-server=socks5://127.0.0.1:' + dry.socksPort, '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
      '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy', '--disable-background-networking', vsb.TARGET_URL];
    check('浏览器参数齐全', need.every((a) => dry.args.includes(a)));
    const dry2 = await vsb.openResetUsageBrowser({ dryRun: true });
    check('二次调用复用隧道', dry2.ok && dry2.tunnelReused === true);
  }
  const stop = vsb.stopSocksTunnel();
  check('stopSocksTunnel 结束隧道', stop.ok && vsb.getStatus().tunnel.active === false);

  let opened = 0;
  const up = http.createServer((q, s) => s.end('up')).listen(0, '127.0.0.1');
  await new Promise((r) => up.once('listening', r));
  const listenPort = 30000 + Math.floor(Math.random() * 20000);
  const px = createCloudCliQuotaProxy({
    upstreamPort: up.address().port, listenPort,
    getClaudeUsage: async () => ({ ok: true }),
    getResetBrowserStatus: () => ({ targetUrl: vsb.TARGET_URL }),
    openResetBrowser: async (o) => { opened++; return { ok: true, dryRun: o.dryRun }; },
  });
  await px.ready;
  const s1 = await req(listenPort, 'GET', '/__takt/reset-browser-status', { Host: `127.0.0.1:${listenPort}` });
  check('回环 status canLaunchOnHost=true', s1.status === 200 && s1.json.canLaunchOnHost === true);
  const s2 = await req(listenPort, 'GET', '/__takt/reset-browser-status', { Host: `192.168.1.5:${listenPort}` });
  check('非回环 Host status canLaunchOnHost=false', s2.status === 200 && s2.json.canLaunchOnHost === false && s2.json.remoteBlocked === true);
  const p1 = await req(listenPort, 'POST', '/__takt/open-reset-browser', { Host: `192.168.1.5:${listenPort}`, 'Content-Type': 'application/json' }, '{"dryRun":true}');
  check('非回环 POST 返回 403', p1.status === 403 && p1.json.remoteBlocked === true && p1.json.ok === false && opened === 0, p1.json && p1.json.error);
  const p2 = await req(listenPort, 'POST', '/__takt/open-reset-browser', { Host: `localhost:${listenPort}`, 'Content-Type': 'application/json' }, '{"dryRun":true}');
  check('回环 POST 透传 dryRun', p2.status === 200 && p2.json.dryRun === true && opened === 1);
  await px.close();
  up.close();

  console.log(fails ? `FAILED ${fails}` : 'ALL PASS');
  process.exit(fails ? 1 : 0);
})();
