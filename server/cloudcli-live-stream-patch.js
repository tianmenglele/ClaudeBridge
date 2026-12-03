'use strict';
/**
 * CloudCLI 主 bundle 运行期实时刷新补丁（经 quota proxy 在响应里改写，绝不改 CloudCLI 安装文件）。
 *
 * 根因（CloudCLI 1.37.x 前端）：
 *   claude-exec 在 VPS 上用 `claude -p --resume` 跑主脑时，CloudCLI 通过
 *   ~/.claude/sessions/<pid>.json 判定该会话「Running in the Claude CLI」，前端把它标成 isProcessing。
 *   但这条 run 不归 CloudCLI 所有，没有任何 WebSocket 流式事件；而前端两处门控在 isProcessing 时
 *   主动丢弃了文件监听推来的 session_upserted 刷新：
 *     G1 项目钩子：`cur&&up.sessionId===cur.id&&!isSessionProcessing(id) ? bump(externalMessageUpdate) : markUnread(id)`
 *     G2 聊天钩子：externalMessageUpdate 触发的重拉被 `if(!isProcessing){...}` 包住
 *   于是整轮运行期间页面不会重拉 JSONL，只能等 run 结束（isProcessing 翻 false）才一次性刷出。
 *   另外 spinner 条件是 `(isLoadingSessionMessages||isProcessing)&&messages.length===0`：
 *   首拉失败/超时（30s）后 store 只静默置 status=error，isProcessing 仍为 true → 无限转圈且无报错。
 *
 * 补丁（四处全部唯一命中才生效，否则原样放行；与 patchServiceWorker 同一 fail-safe 原则）：
 *   P1 识别 rye 钩子内 isProcessing / 运行项变量名；
 *   P2 G2 放行「CLI 外部运行」(canInterrupt===false) 的外部更新重拉；
 *   P3 新增一个 useEffect：CLI 外部运行期间每 3s 调 requestLatestMessages 兜底（页面隐藏时跳过）；
 *   P4 G1 对当前打开的会话始终 bump externalMessageUpdate（CloudCLI 自有 run 仍被 G2 的 canInterrupt 判定挡住）。
 * spinner 的报错/重试由注入脚本 claudebridge-cloudcli-live.js 负责。
 *
 * live-2 · 首屏慢（第 3 轮）根因：服务端读 20 条只要几十毫秒、隧道往返约 0.4s，但前端
 *   ① 首拉 `fetchFromServer(limit:20)` 用固定 30s `AbortSignal.timeout`，卡住一次就整整等 30s；
 *   ② 失败只静默置 status=error，不重试；
 *   ③ 兜底重拉（P3 轮询 / 外部更新）走同一个按会话串行的 `_historyMutationQueue`，全部排在卡住的首拉后面。
 *   于是任何一次瞬时卡顿（隧道抖动、上游短暂阻塞）都会变成 ≥30s 转圈。
 * 补丁（各自唯一命中才生效，不影响 P1–P4）：
 *   P5 分页读取（limit≤100）超时改为 4s 起、连续超时逐级放宽（见 PAGE_TIMEOUT_STEPS），成功即复位；
 *      整段历史（limit=null）仍用原 30s。每次请求记入 window.__taktLiveNet.log，供诊断面板显示。
 *   P6 首拉失败（status=error）自动退避重试（0.1s 起翻倍，封顶 3s，最多 12 次），会话切走即停止。
 */

const PATCH_VERSION = 'live-2';
const MAIN_BUNDLE_RE = /^\/assets\/index-[A-Za-z0-9_-]{6,}\.js$/;
const POLL_MS = 3000;
/**
 * 分页读取超时阶梯（毫秒）：按连续超时次数取值，成功一次复位到第 0 档。
 * 正常 20 条一页 = 服务端几十毫秒 + 隧道往返约 0.4s，4s 仍有约 10 倍余量；先多给几次短超时，
 * 上游一恢复就能在数秒内接上（同一时刻只有 1 个请求在途，不占满浏览器 6 条连接）；
 * 真慢的链路靠后续逐级放宽兜底。
 */
const PAGE_TIMEOUT_STEPS = [4000, 4000, 4000, 4000, 5000, 6000, 8000, 12000, 20000, 30000];
const FIRST_LOAD_MAX_ATTEMPTS = 12;
const FIRST_RETRY_BASE_MS = 100;
const MARKER_OK = `window.__TAKT_LIVE_PATCH__=${JSON.stringify(PATCH_VERSION)};`;
const MARKER_SKIP = 'window.__TAKT_LIVE_PATCH__="skip";';

/**
 * 注入到 bundle 顶部的网络辅助（ES5，模块作用域内执行，只挂 window.__taktLiveNet）。
 * run(sid, query, defaultMs, fn)：按阶梯算超时 → fn(ms) 发请求，记录耗时/结果。
 * retryFirst(fn, alive)：fn 返回 status==="error" 的 slot 时退避重试。
 */
const NET_HELPER = '(function(w){if(!w||w.__taktLiveNet)return;'
  + `var STEPS=${JSON.stringify(PAGE_TIMEOUT_STEPS)},MAX=${FIRST_LOAD_MAX_ATTEMPTS},fails=0,log=[];`
  + 'function isPage(q){return!!q&&typeof q.limit==="number"&&q.limit>0&&q.limit<=100}'
  + 'function push(r){log.push(r);if(log.length>60)log.splice(0,log.length-60)}'
  + 'function pageMs(def){var v=STEPS[Math.min(fails,STEPS.length-1)];return def?Math.min(v,def):v}'
  + 'w.__taktLiveNet={log:log,steps:STEPS,maxAttempts:MAX,'
  + 'state:function(){return{consecutiveTimeouts:fails,nextPageTimeoutMs:pageMs(0)}},'
  + 'run:function(sid,q,def,fn){var page=isPage(q),ms=page?pageMs(def):def,'
  + 'rec={sid:String(sid||""),page:page,limit:q&&q.limit,offset:(q&&q.offset)||0,timeoutMs:ms,start:Date.now(),end:0,status:0,error:""};push(rec);'
  + 'return Promise.resolve().then(function(){return fn(ms)}).then(function(r){rec.end=Date.now();rec.status=(r&&r.status)||0;if(page&&r&&r.ok)fails=0;return r},'
  + 'function(e){rec.end=Date.now();var n=e&&e.name;rec.error=(n==="TimeoutError"||n==="AbortError")?"timeout":String((e&&e.message)||e);'
  + 'if(page&&rec.error==="timeout")fails+=1;throw e})},'
  + 'retryFirst:function(fn,alive){var n=0;function go(){n+=1;return Promise.resolve(fn()).then(function(r){'
  + `if(r&&r.status==="error"&&n<MAX&&(!alive||alive())){var wait=Math.min(${FIRST_RETRY_BASE_MS}*Math.pow(2,n-1),3000);`
  + 'return new Promise(function(res){setTimeout(res,wait)}).then(function(){return(!alive||alive())?go():r})}return r})}return go()}};'
  + '})(typeof window!=="undefined"?window:null);';

const ID = '[A-Za-z_$][\\w$]*';

function esc(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isMainBundlePath(urlPath) {
  const p = String(urlPath || '').split('?')[0];
  return MAIN_BUNDLE_RE.test(p);
}

function countMatches(text, re) {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
  let n = 0;
  while (g.exec(text)) n += 1;
  return n;
}

/**
 * @param {string} text  bundle 源码
 * @returns {{ text: string, applied: boolean, reason: string, names?: object }}
 */
function patchBundleText(text) {
  const src = String(text || '');
  const fail = (reason) => ({ text: MARKER_SKIP + src, applied: false, reason });
  if (src.includes('__TAKT_LIVE_PATCH__')) return { text: src, applied: false, reason: 'already-marked' };

  // P1: `Te=he!==null&&!he.background,ve=Te&&he.canInterrupt`
  const p1 = new RegExp(`(${ID})=(${ID})!==null&&!\\2\\.background,${ID}=\\1&&\\2\\.canInterrupt`);
  if (countMatches(src, p1) !== 1) return fail('P1 processing vars not unique');
  const m1 = p1.exec(src);
  const TE = m1[1];
  const HE = m1[2];

  // rye 钩子签名，拿 isActive / project / session / externalMessageUpdate 名称
  const sig = new RegExp(`function ${ID}\\(\\{isActive:(${ID}),selectedProject:(${ID}),selectedSession:(${ID}),ws:${ID},sendMessage:${ID},externalMessageUpdate:(${ID}),`);
  if (countMatches(src, sig) !== 1) return fail('rye signature not unique');
  const ms = sig.exec(src);
  const ACTIVE = ms[1];
  const PROJ = ms[2];
  const SESS = ms[3];
  const EXT = ms[4];

  // P2: 外部更新重拉 effect
  const p2 = new RegExp(
    `(${ID})\\.useEffect\\(\\(\\)=>\\{if\\(!${esc(EXT)}\\|\\|!${esc(SESS)}\\|\\|!${esc(PROJ)}\\)return;\\(async\\(\\)=>\\{try\\{if\\(!${esc(TE)}\\)\\{`
  );
  if (countMatches(src, p2) !== 1) return fail('P2 external-update effect not unique');
  const m2 = p2.exec(src);
  const REACT = m2[1];
  const p2End = src.indexOf('Error reloading messages from external update', m2.index);
  if (p2End < 0 || p2End - m2.index > 600) return fail('P2 anchor text missing');

  // P3: 该 effect 的依赖数组 `},[o,We,Ct,t,n,Te])`
  const depRe = /\}\)\(\)\},\[([^\]]*)\]\)/g;
  depRe.lastIndex = p2End;
  const md = depRe.exec(src);
  if (!md || md.index - p2End > 300) return fail('P3 deps not found');
  const deps = md[1].split(',');
  if (deps.length !== 6 || deps[0] !== EXT || deps[3] !== PROJ || deps[4] !== SESS || deps[5] !== TE) {
    return fail('P3 deps shape changed');
  }
  const REQ = deps[1];
  if (!new RegExp(`^${ID}$`).test(REQ)) return fail('P3 request fn name invalid');
  const insertAt = md.index + md[0].length;

  // P4: 项目钩子 session_upserted 门控
  const p4 = new RegExp(
    `(${ID})&&(${ID})\\.sessionId===\\1\\.id&&!(${ID})\\(\\2\\.sessionId\\)\\?(${ID})\\((${ID})=>\\5\\+1\\):(${ID})\\(\\2\\.sessionId\\)`
  );
  if (countMatches(src, p4) !== 1) return fail('P4 upsert gate not unique');

  const cliRun = `${HE}&&${HE}.canInterrupt===!1`;
  const pollEffect = `,${REACT}.useEffect(()=>{if(!${ACTIVE}||!${SESS}||!${PROJ}||!${TE}||!(${cliRun}))return;`
    + `const __taktLive=setInterval(()=>{if(typeof document!=="undefined"&&document.hidden)return;`
    + `try{Promise.resolve(${REQ}(${SESS}.id)).catch(()=>{})}catch(__e){}},${POLL_MS});`
    + `return()=>clearInterval(__taktLive)},[${ACTIVE},${SESS}&&${SESS}.id,${PROJ},${TE},${cliRun},${REQ}])`;

  // 从后往前拼，避免偏移失效
  let out = src.slice(0, insertAt) + pollEffect + src.slice(insertAt);
  const p2Old = m2[0];
  const p2New = p2Old.replace(new RegExp(`if\\(!${esc(TE)}\\)\\{$`), `if(!${TE}||(${cliRun})){`);
  if (p2New === p2Old) return fail('P2 rewrite failed');
  out = out.slice(0, m2.index) + p2New + out.slice(m2.index + p2Old.length);
  out = out.replace(p4, (_all, cur, up, _isProc, bump, v, mark) => `${cur}&&${up}.sessionId===${cur}.id?${bump}(${v}=>${v}+1):${mark}(${up}.sessionId)`);

  // P5/P6 首屏加速（可选：各自唯一命中才改，不命中不影响 P1–P4 的实时刷新）
  const firstLoad = { p5: false, p6: false };
  const p5 = new RegExp(`const (${ID})=await (${ID})\\.providers\\.sessionMessages\\((${ID}),(${ID}),\\{signal:AbortSignal\\.timeout\\((${ID})\\)\\}\\)`);
  if (countMatches(out, p5) === 1) {
    out = out.replace(p5, (_a, res, api, sid, q, def) => `const ${res}=await window.__taktLiveNet.run(${sid},${q},${def},(__taktMs)=>${api}.providers.sessionMessages(${sid},${q},{signal:AbortSignal.timeout(__taktMs)}))`);
    firstLoad.p5 = true;
  }
  const p6 = new RegExp(`(${ID})\\.fetchFromServer\\((${ID}),\\{limit:(${ID}),offset:0,canRequest:\\(\\)=>(${ID})\\.current&&(${ID})\\.current===\\2\\}\\)\\.then\\(`);
  if (countMatches(out, p6) === 1) {
    out = out.replace(p6, (_a, store, sid, lim, act, cur) => {
      const alive = `()=>${act}.current&&${cur}.current===${sid}`;
      return `window.__taktLiveNet.retryFirst(()=>${store}.fetchFromServer(${sid},{limit:${lim},offset:0,canRequest:${alive}}),${alive}).then(`;
    });
    firstLoad.p6 = true;
  }
  const head = MARKER_OK + `window.__TAKT_LIVE_FIRSTLOAD__=${JSON.stringify(firstLoad)};` + NET_HELPER;

  return {
    text: head + out,
    applied: true,
    reason: 'ok',
    names: { TE, HE, ACTIVE, PROJ, SESS, EXT, REACT, REQ },
    firstLoad,
  };
}

/** Buffer 版本：失败/异常一律返回原始 Buffer（加 skip 标记），永不抛错。 */
function patchBundleBuffer(raw) {
  try {
    const res = patchBundleText(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || ''));
    return { body: Buffer.from(res.text, 'utf8'), applied: res.applied, reason: res.reason };
  } catch (e) {
    return { body: raw, applied: false, reason: 'error: ' + (e && e.message ? e.message : String(e)) };
  }
}

/** 补丁后内容与上游不同，ETag 必须区分，避免浏览器拿上游 304 复用旧缓存。 */
function patchedEtag(upstreamEtag) {
  const base = String(upstreamEtag || '').replace(/^W\//, '').replace(/"/g, '');
  return `W/"${base || 'cc'}-takt-${PATCH_VERSION}"`;
}

module.exports = {
  PATCH_VERSION,
  POLL_MS,
  PAGE_TIMEOUT_STEPS,
  FIRST_LOAD_MAX_ATTEMPTS,
  isMainBundlePath,
  patchBundleText,
  patchBundleBuffer,
  patchedEtag,
};
