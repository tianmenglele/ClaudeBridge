'use strict';
// CloudCLI 运行期实时显示补丁：纯函数 + quota proxy 集成（模拟上游，不依赖真实 CloudCLI）。
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const live = require('../integrations/cloudcli/cloudcli-live-stream-patch');
const PV = live.PATCH_VERSION;
const { createCloudCliQuotaProxy } = require('../integrations/cloudcli/cloudcli-quota-proxy');

// 与 CloudCLI 1.37.x 压缩产物同形的最小片段（变量名刻意与线上不同，验证按结构而非按名字匹配）
const FIXTURE = [
  'import{x as qq}from"./vendor-react-AAAAAAAA.js";',
  'function zzA({isActive:aa,selectedProject:bb,selectedSession:cc,ws:dd,sendMessage:ee,externalMessageUpdate:ff,newSessionTrigger:gg,processingSessions:hh}){',
  'const ii=cc?.id||null,jj=ii&&hh?.get(ii)||null,kk=jj!==null&&!jj.background,ll=kk&&jj.canInterrupt;',
  'const mm=R.useCallback((x)=>Promise.resolve(x),[]),nn=()=>{},oo=()=>!0;',
  'R.useEffect(()=>{if(!ff||!cc||!bb)return;(async()=>{try{if(!kk){const st=oo();await mm(cc.id),st&&setTimeout(()=>{nn()},200)}}catch(st){console.error("Error reloading messages from external update:",st)}})()},[ff,mm,nn,bb,cc,kk]),R.useEffect(()=>{},[]);',
  'return{kk,ll}}',
  'zzA({isActive:aa,selectedProject:bb,selectedSession:cc,ws:dd,sendMessage:ee,externalMessageUpdate:ff});',
  'async function Lq(e,t){const n=await yy.providers.sessionMessages(e,t,{signal:AbortSignal.timeout(Jq)});if(!n.ok)throw new Error("HTTP "+n.status);return n}',
  'function eff(){hh2.fetchFromServer(Oz,{limit:zo,offset:0,canRequest:()=>se2.current&&be2.current===Oz}).then(Ce=>{yv(!1)}).catch(()=>{yv(!1)})}',
  'function zzB(){const vv=H.current;vv&&up.sessionId===vv.id&&!isP(up.sessionId)?bump(q=>q+1):mark(up.sessionId)}',
].join('\n');

(async () => {
  // 1) 纯函数：四处补丁全部命中
  const r = live.patchBundleText(FIXTURE);
  assert.equal(r.applied, true, r.reason);
  assert.deepEqual(r.names, { TE: 'kk', HE: 'jj', ACTIVE: 'aa', PROJ: 'bb', SESS: 'cc', EXT: 'ff', REACT: 'R', REQ: 'mm' });
  assert.ok(r.text.startsWith(`window.__TAKT_LIVE_PATCH__=${JSON.stringify(PV)};`));
  assert.deepEqual(r.firstLoad, { p5: true, p6: true }, '首屏 P5/P6 命中');
  assert.ok(r.text.includes('const n=await window.__taktLiveNet.run(e,t,Jq,(__taktMs)=>yy.providers.sessionMessages(e,t,{signal:AbortSignal.timeout(__taktMs)}))'), 'P5 分页超时阶梯');
  assert.ok(r.text.includes('window.__taktLiveNet.retryFirst(()=>hh2.fetchFromServer(Oz,{limit:zo,offset:0,canRequest:()=>se2.current&&be2.current===Oz}),()=>se2.current&&be2.current===Oz).then(Ce=>'), 'P6 首拉失败自动重试');
  assert.ok(!r.text.includes('AbortSignal.timeout(Jq)'));
  assert.ok(r.text.includes('if(!kk||(jj&&jj.canInterrupt===!1)){'), 'G2 放行 CLI 外部运行');
  assert.ok(r.text.includes('setInterval(()=>{if(typeof document!=="undefined"&&document.hidden)return;try{Promise.resolve(mm(cc.id))'), 'P3 轮询');
  assert.ok(r.text.includes('},[ff,mm,nn,bb,cc,kk]),R.useEffect(()=>{if(!aa||!cc||!bb||!kk||!(jj&&jj.canInterrupt===!1))return;'), 'P3 紧跟外部更新 effect 插入');
  assert.ok(r.text.includes('vv&&up.sessionId===vv.id?bump(q=>q+1):mark(up.sessionId)'), 'G1 当前会话始终 bump');
  assert.ok(!r.text.includes('!isP(up.sessionId)'));
  // 补丁后仍是合法 ESM（node --check 按 .mjs 解析）
  const tmp = path.join(require('node:os').tmpdir(), `takt-live-${process.pid}.mjs`);
  fs.writeFileSync(tmp, r.text);
  const { execFileSync } = require('node:child_process');
  execFileSync(process.execPath, ['--check', tmp]);
  fs.unlinkSync(tmp);
  // 幂等：已打过标记的不再改
  assert.equal(live.patchBundleText(r.text).applied, false);
  assert.equal(live.patchBundleText(r.text).text, r.text);

  // 2) fail-safe：任一处结构变化 → 原样放行 + skip 标记
  const broken = FIXTURE.replace('!isP(up.sessionId)', '!isP2(up.sessionId,1)');
  const rb = live.patchBundleText(broken);
  assert.equal(rb.applied, false);
  assert.equal(rb.text, 'window.__TAKT_LIVE_PATCH__="skip";' + broken);
  const dup = live.patchBundleText(FIXTURE + '\n' + FIXTURE.split('\n')[2]);
  assert.equal(dup.applied, false, '不唯一必须放弃');
  assert.equal(live.patchBundleBuffer(Buffer.from('const a=1;')).applied, false);

  assert.equal(live.isMainBundlePath('/assets/index-BYQr8OGp.js'), true);
  assert.equal(live.isMainBundlePath('/assets/index-BYQr8OGp.js?v=1'), true);
  assert.equal(live.isMainBundlePath('/assets/vendor-react-BGZc9oRE.js'), false);
  assert.equal(live.isMainBundlePath('/assets/index-BYQr8OGp.css'), false);
  assert.equal(live.patchedEtag('W/"38f78a-1a2"'), `W/"38f78a-1a2-takt-${PV}"`);

  // 2b) P5/P6 可选：不命中只跳过自身，P1–P4 照常生效
  const noFirst = FIXTURE.replace(/\nasync function Lq[^\n]*/, '').replace(/\nfunction eff\(\)[^\n]*/, '');
  const rn = live.patchBundleText(noFirst);
  assert.equal(rn.applied, true, rn.reason);
  assert.deepEqual(rn.firstLoad, { p5: false, p6: false });
  assert.ok(rn.text.includes('window.__TAKT_LIVE_FIRSTLOAD__={"p5":false,"p6":false};'));

  // 2c) 注入的网络辅助：超时阶梯 / 复位 / 非分页不变 / 首拉重试
  {
    const win = {};
    vm.runInNewContext(r.text.slice(0, r.text.indexOf('import{')), { window: win, Promise, setTimeout, Date, Math, JSON, String });
    const net = win.__taktLiveNet;
    assert.ok(net && typeof net.run === 'function', 'helper 挂到 window.__taktLiveNet');
    assert.deepEqual(net.steps, live.PAGE_TIMEOUT_STEPS);
    const seenMs = [];
    const timeoutErr = () => { const e = new Error('timed out'); e.name = 'TimeoutError'; return e; };
    const page = { limit: 20, offset: 0 };
    const tmo = () => net.run('s1', page, 30000, (ms) => { seenMs.push(ms); return Promise.reject(timeoutErr()); }).catch(() => {});
    const okRun = (q) => net.run('s1', q || page, 30000, (ms) => { seenMs.push(ms); return Promise.resolve({ ok: true, status: 200 }); });
    for (let i = 0; i < 5; i += 1) await tmo();
    await okRun();
    await okRun();
    await okRun({ limit: null, offset: 0 });
    assert.deepEqual(seenMs, [4000, 4000, 4000, 4000, 5000, 6000, 4000, 30000], '4s 起步、连续超时逐级放宽、成功复位、整段历史保持 30s');
    assert.equal(net.log.length, 8);
    assert.deepEqual(net.log.map((x) => x.error || x.status), ['timeout', 'timeout', 'timeout', 'timeout', 'timeout', 200, 200, 200]);
    assert.ok(net.log.every((x) => x.sid === 's1' && x.end >= x.start));
    assert.equal(net.log[7].page, false);
    // 默认上限更小时取更小值；HTTP 错误不放宽超时（只有超时才放宽）
    await net.run('s1', page, 3000, (ms) => { assert.equal(ms, 3000); return Promise.resolve({ ok: true, status: 200 }); });
    await net.run('s1', page, 30000, () => Promise.resolve({ ok: false, status: 500 }));
    assert.equal(net.state().nextPageTimeoutMs, 4000);
    assert.equal(net.maxAttempts, live.FIRST_LOAD_MAX_ATTEMPTS);

    let calls = 0;
    const t0 = Date.now();
    const got = await net.retryFirst(() => { calls += 1; return Promise.resolve({ status: calls < 3 ? 'error' : 'idle', n: calls }); }, () => true);
    assert.equal(calls, 3, '失败自动重试直到成功');
    assert.equal(got.n, 3);
    assert.ok(Date.now() - t0 >= 250 && Date.now() - t0 < 2000, '退避 0.1s+0.2s');
    calls = 0;
    const capped = await net.retryFirst(() => { calls += 1; return Promise.resolve({ status: 'error' }); }, () => calls < 4);
    assert.equal(calls, 4, 'alive() 变 false 后停止');
    assert.equal(capped.status, 'error');
    calls = 0;
    const gone = await net.retryFirst(() => { calls += 1; return Promise.resolve({ status: 'error' }); }, () => false);
    assert.equal(calls, 1, '会话已切走不再重试');
    assert.equal(gone.status, 'error');
    calls = 0;
    const nul = await net.retryFirst(() => { calls += 1; return Promise.resolve(null); }, () => true);
    assert.equal(calls, 1, 'canRequest=false 返回 null 时不重试');
    assert.equal(nul, null);
  }

  // 2d) 真实 CloudCLI 主 bundle（线上 1.37.11 副本 / 本地 1.37.9）：六处全部命中且补丁后仍是合法 ESM
  {
    const root = path.join(__dirname, '..');
    const cands = [];
    const liveDir = path.join(root, 'work', 'cloudcli-live');
    if (fs.existsSync(liveDir)) for (const f of fs.readdirSync(liveDir)) if (/^index-[A-Za-z0-9_-]+\.js$/.test(f)) cands.push(path.join(liveDir, f));
    const distDir = path.join(root, 'work', 'cloudcli-runtime', 'node_modules', '@cloudcli-ai', 'cloudcli', 'dist', 'assets');
    if (fs.existsSync(distDir)) for (const f of fs.readdirSync(distDir)) if (/^index-[A-Za-z0-9_-]+\.js$/.test(f)) cands.push(path.join(distDir, f));
    for (const f of cands) {
      const rr = live.patchBundleText(fs.readFileSync(f, 'utf8'));
      assert.equal(rr.applied, true, `${path.basename(f)}: ${rr.reason}`);
      assert.deepEqual(rr.firstLoad, { p5: true, p6: true }, `${path.basename(f)} 首屏补丁`);
      const tmpReal = path.join(require('node:os').tmpdir(), `takt-live-real-${process.pid}.mjs`);
      fs.writeFileSync(tmpReal, rr.text);
      try { require('node:child_process').execFileSync(process.execPath, ['--check', tmpReal]); } finally { fs.unlinkSync(tmpReal); }
    }
    console.log(`cloudcli-live-stream-patch: real bundles checked = ${cands.length}`);
  }

  // 3) quota proxy 集成
  const seen = [];
  const BUNDLE = '/assets/index-Zx9Qw81k.js';
  const upstream = http.createServer((q, s) => {
    seen.push({ url: q.url, inm: q.headers['if-none-match'] || '' });
    if (q.url === '/') {
      s.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      s.end(`<!doctype html><html><head><script type="module" crossorigin src="${BUNDLE}"></script></head><body><div id="root"></div></body></html>`);
      return;
    }
    if (q.url === BUNDLE) {
      if (q.headers['if-none-match']) { s.writeHead(304); s.end(); return; }
      const body = Buffer.from(FIXTURE);
      s.writeHead(200, { 'Content-Type': 'application/javascript; charset=UTF-8', 'Cache-Control': 'public, max-age=31536000, immutable', ETag: 'W/"up-1"', 'Content-Length': body.length });
      s.end(body);
      return;
    }
    s.writeHead(404); s.end();
  });
  await new Promise((res) => upstream.listen(0, '127.0.0.1', res));
  const port = await new Promise((res) => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => res(p)); }); });
  const proxy = createCloudCliQuotaProxy({ upstreamPort: upstream.address().port, listenPort: port, getClaudeUsage: async () => ({}) });
  await proxy.ready;
  const get = (p, headers = {}) => new Promise((res) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (rs) => {
      const ch = []; rs.on('data', (c) => ch.push(c)); rs.on('end', () => res({ status: rs.statusCode, headers: rs.headers, body: Buffer.concat(ch).toString('utf8') }));
    });
  });
  try {
    const html = await get('/');
    assert.ok(html.body.includes("<script defer src='/__takt/cloudcli-live.js'></script>"), '注入守护脚本');
    assert.ok(html.body.includes(`src="${BUNDLE}"`), '不改主 bundle URL（避免懒加载 chunk 二次实例化）');

    const js1 = await get(BUNDLE, { 'If-None-Match': 'W/"up-1"' });
    assert.equal(js1.status, 200, '浏览器带旧 ETag 也必须拿到补丁全文');
    assert.equal(seen.find((x) => x.url === BUNDLE).inm, '', '条件头不得透传上游');
    assert.equal(js1.headers['x-takt-live-patch'], PV);
    assert.equal(js1.headers.etag, `W/"up-1-takt-${PV}"`);
    assert.equal(Number(js1.headers['content-length']), Buffer.byteLength(js1.body));
    assert.ok(js1.body.startsWith(`window.__TAKT_LIVE_PATCH__=${JSON.stringify(PV)};`));

    const before = seen.length;
    const js2 = await get(BUNDLE);
    assert.equal(seen.length, before, '第二次命中内存缓存');
    assert.equal(js2.body, js1.body, '缓存里是补丁后的内容');
    assert.equal(js2.headers.etag, `W/"up-1-takt-${PV}"`);

    const w = await get('/__takt/cloudcli-live.js');
    assert.equal(w.status, 200);
    assert.ok(w.body.startsWith(`window.__TAKT_LIVE_EXPECT__=${JSON.stringify(PV)};`));
    assert.match(w.headers['cache-control'], /no-store/);
    // 守护脚本本身语法正确
    new vm.Script(w.body);
  } finally {
    await proxy.close();
    upstream.close();
  }
  console.log('cloudcli-live-stream-patch: OK');
})().catch((e) => { console.error(e); process.exit(1); });
