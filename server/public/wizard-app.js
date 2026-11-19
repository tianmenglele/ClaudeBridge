window.__TAKT_WIZARD_APP__ = true;
window.__TAKT_ASSET_PROTO__ = 1;
const $=id=>document.getElementById(id);
const STEP_DEFS={
  route:{id:'route',title:'选择运行路线',sub:'本机 / 虚拟机 / VPS · 先选路线再往下走',panel:'p_route'},
  connect:{id:'connect',title:'填写连接信息',sub:'只探测连接 · 不安装软件',panel:'p_connect'},
  fingerprint:{id:'fingerprint',title:'核对主机指纹',sub:'在服务商控制台对照后，再回本软件确认',panel:'p_fingerprint'},
  preflight:{id:'preflight',title:'环境检查',sub:'只读预检 · 不改系统',panel:'p_preflight'},
  plan:{id:'plan',title:'变更清单与安装',sub:'看清清单 → 确认 → 再执行',panel:'p_plan'},
  auth:{id:'auth',title:'Claude 授权与验证',sub:'你本人完成官方登录 · 本工具不代登',panel:'p_auth'},
  done:{id:'done',title:'完成',sub:'可以回工作台使用',panel:'p_done'}
};
function stepsForRouteId(routeId, skipInstall){
  if(routeId==='local') return ['route','preflight','plan','auth','done'];
  if(skipInstall && (routeId==='vm'||routeId==='vps')) return ['route','connect','fingerprint','auth','done'];
  if(routeId==='vm'||routeId==='vps') return ['route','connect','fingerprint','preflight','plan','auth','done'];
  return ['route','connect','fingerprint','preflight','plan','auth','done'];
}
function wantSkipInstallSteps(w){
  if(w&&w.routeChoices&&w.routeChoices.skipInstall) return true;
  if(w&&w.plan&&w.plan.skippedInstall) return true;
  if($('choiceSkipInstall')&&$('choiceSkipInstall').checked) return true;
  try{
    if(new URLSearchParams(location.search||'').get('mode')==='ready') return true;
  }catch(_e){}
  return false;
}
function stepsForWizard(w){
  const skip=wantSkipInstallSteps(w);
  let ids=(w&&Array.isArray(w.steps)&&w.steps.length)?w.steps:null;
  // 后端若仍返回含 preflight/plan 的旧 steps，前端按 skip 再裁一遍
  if(ids && ids.length>1 && skip){
    ids=ids.filter(function(id){ return id!=='preflight' && id!=='plan'; });
  }
  if(!ids || (ids.length<=1 && !(w&&w.route))){
    const picked=(typeof document!=='undefined' && document.querySelector && (document.querySelector('input[name=routePick]:checked')||{}).value) || (w&&w.route) || 'vps';
    ids=stepsForRouteId(picked, skip);
  }
  return ids.map(id=>STEP_DEFS[id]).filter(Boolean);
}
function applyReadyModeFromUrl(){
  try{
    const q=new URLSearchParams(location.search||'');
    if(q.get('mode')!=='ready') return false;
    window.__taktReadyModePreferred=true;
    if($('choiceSkipInstall')) $('choiceSkipInstall').checked=true;
    if($('choiceInstallNodeClaude')) $('choiceInstallNodeClaude').checked=false;
    return true;
  }catch(_e){ return false; }
}
function syncSkipInstallCheckbox(w){
  if(!$('choiceSkipInstall')) return;
  const c=(w&&w.routeChoices)||{};
  const hasSaved=!!(w&&w.routeChoices && Object.prototype.hasOwnProperty.call(w.routeChoices,'skipInstall'));
  if(hasSaved){
    $('choiceSkipInstall').checked=!!c.skipInstall;
    if(!c.skipInstall) window.__taktReadyModePreferred=false;
  }else if(window.__taktReadyModePreferred){
    $('choiceSkipInstall').checked=true;
    if($('choiceInstallNodeClaude')) $('choiceInstallNodeClaude').checked=false;
  }else{
    $('choiceSkipInstall').checked=!!c.skipInstall;
  }
}
let STEPS=stepsForWizard(null);
let lastWizard=null, uiStep='route';
let lastPrep=null;
const wizardBusy=(typeof createWizardBusy==='function')?createWizardBusy():{begin:function(){return {ok:true,gen:1}},end:function(){return true},stale:function(){return false},get:function(){return {on:false,op:'',label:'',elapsedMs:0,gen:0}},isOn:function(){return false},onChange:function(){}};
let busyTick=null;
function updateStepCue(){
  const w=lastWizard||{};
  const busy=wizardBusy.get();
  const fn=(typeof describeWizardStep==='function')?describeWizardStep:null;
  if(!fn) return;
  const d=fn(uiStep,w,busy);
  const st=$('cueStatus');
  const wh=$('cueWhere');
  const nx=$('cueNext');
  const why=$('cueWhy');
  if(st){
    st.textContent='状态：'+(d.status||'');
    st.className='cue-chip'+(d.kind && d.kind!=='idle' ? ' '+d.kind : '');
  }
  if(wh){
    const place=d.where||'本软件';
    wh.textContent=place.indexOf('本软件')===0 && place.indexOf('控制台')<0 ? ('在'+place+'操作') : place;
  }
  if(nx) nx.textContent=d.next||'';
  if(why) why.textContent=d.why||'';
  setMainCta(d.mainId);
}
function setMainCta(id){
  document.querySelectorAll('.actions button, .actions a').forEach(function(el){
    el.classList.toggle('cta', !!(id && el.id===id));
  });
}
function postBusyToShell(on,label){
  try{
    if(window.chrome&&chrome.webview&&chrome.webview.postMessage){
      chrome.webview.postMessage(JSON.stringify({type:'takt-wizard-busy',on:!!on,label:label||''}));
    }
  }catch(e){}
}
function isDesktopShell(){
  try{
    return !!(window.chrome&&chrome.webview&&chrome.webview.postMessage);
  }catch(e){ return false; }
}
function workbenchUrl(){
  return String(location.origin||'http://127.0.0.1:3080').replace(/\/$/,'')+'/?stay=1';
}
function markFinishOpened(msg){
  try{
    const box=$('finishDoneNote')||$('err_finish');
    if(box){ box.hidden=false; box.textContent=msg||''; }
    const btn=$('btnGoHome');
    if(btn){
      btn.textContent='再次打开工作台';
      btn.title='在系统默认浏览器中打开工作台';
      btn.dataset.finished='1';
    }
  }catch(e){}
}
/**
 * Open workbench in the OS default browser.
 * Prefer /api/open-url (works even if the desktop shell ignores webview messages).
 */
async function openWorkbenchAfterFinish(){
  const url=workbenchUrl();
  let opened=false;
  let err='';
  try{
    const res=await fetch('/api/open-url',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url}),
    });
    const j=await res.json().catch(function(){ return {}; });
    opened=!!(j&&j.ok);
    if(!opened) err=(j&&j.error)||('HTTP '+res.status);
  }catch(e){
    err=(e&&e.message)||String(e);
  }
  // Tell desktop shell: leave setup chrome; open browser only if API failed.
  try{
    if(isDesktopShell()){
      chrome.webview.postMessage(JSON.stringify({
        type:'takt-setup-done',
        openBrowser:!opened,
        url:url,
      }));
    }
  }catch(e){}
  if(opened){
    markFinishOpened('配置已写入。工作台已在系统浏览器打开；本窗口已切到日常主界面（配置入口退居「重新配置」）。');
    return true;
  }
  if(isDesktopShell()){
    markFinishOpened('配置已写入，但自动打开浏览器失败'+(err?('：'+err):'')+'。请点「启动工作台」，或日常主界面里的一键入口。');
    return false;
  }
  location.replace(url);
  return true;
}
function formatElapsed(ms){
  const s=Math.max(0,Math.floor((ms||0)/1000));
  if(s<60) return s+' 秒';
  return Math.floor(s/60)+' 分 '+(s%60)+' 秒';
}
function busyTimeText(st){
  return '已等待 '+formatElapsed(st.elapsedMs)+'。下方实时同步正在跑的命令与结果。完成前请不要重复点击、刷新或切换步骤。';
}
let busyLogPoll=null;
let busyLogBase=0;
function stopBusyLiveLog(){
  if(busyLogPoll){ clearInterval(busyLogPoll); busyLogPoll=null; }
}
function renderBusyLiveLog(lines){
  const el=$('busyLiveLog');
  if(!el) return;
  const slice=(lines||[]).slice(Math.max(0, busyLogBase));
  const text=slice.length?slice.join('\n'):'等待命令输出…';
  if(el.textContent!==text){
    el.textContent=text;
    el.scrollTop=el.scrollHeight;
  }
}
function startBusyLiveLog(){
  stopBusyLiveLog();
  busyLogBase=((lastWizard&&lastWizard.runLog)||[]).length;
  renderBusyLiveLog([]);
  busyLogPoll=setInterval(async function(){
    if(!wizardBusy.isOn()){ stopBusyLiveLog(); return; }
    try{
      const j=await api('/api/wizard/state');
      const log=(j&&j.wizard&&j.wizard.runLog)||[];
      if(lastWizard) lastWizard.runLog=log;
      renderBusyLiveLog(log);
      const drawer=$('runLog');
      if(drawer) drawer.textContent=(log||[]).slice(-80).join('\n')||'（空）';
    }catch(e){}
  },400);
}
function isBusyExempt(n){
  if(!n) return false;
  const st=wizardBusy.get();
  if(n.id==='btnCancel' && st.op!=='cancel') return true;
  if(n.id==='btnLog'||n.id==='btnCopyFpCmd'||n.id==='btnCopyAuthCmd'||n.id==='btnCopyAuthLogin') return true;
  if(n.closest&&n.closest('#logDrawer,#runLog')) return true;
  const tx=String(n.textContent||'').trim();
  if(tx==='复制'||tx==='已复制'||tx==='请手动选择') return true;
  return false;
}
let busyModalPrev={locked:false,overflow:'',htmlOverflow:'',scrollX:0,scrollY:0,focus:null};
let busyModalGuardsOn=false;
function targetInBusyDialog(el){
  const m=$('wizardBusyModal');
  return !!(m && el && m.contains(el));
}
function busyDialogFocusables(){
  const dlg=$('wizardBusyDialog')||$('wizardBusyModal');
  if(!dlg) return [];
  return [...dlg.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(function(n){
    if(n.disabled) return false;
    if(n.hidden||n.getAttribute('hidden')!==null) return false;
    if(n.offsetParent===null && n!==dlg) return false;
    return true;
  });
}
function cycleBusyFocus(shift){
  const list=busyDialogFocusables();
  const dlg=$('wizardBusyDialog');
  if(!list.length){ if(dlg) dlg.focus(); return; }
  const cur=document.activeElement;
  let i=list.indexOf(cur);
  if(i<0) i=shift?0:list.length-1;
  const fn=(typeof nextTrappedFocusIndex==='function')?nextTrappedFocusIndex:function(n,c,s){ return s? (c-1+n)%n : (c+1)%n; };
  list[fn(list.length,i,shift)].focus();
}
function installBusyModalGuards(){
  if(busyModalGuardsOn) return;
  busyModalGuardsOn=true;
  function blockBg(e){
    const st=wizardBusy.get();
    const block=(typeof shouldBlockBackgroundEvent==='function')
      ? shouldBlockBackgroundEvent(st, targetInBusyDialog(e.target))
      : !!(st&&st.on && !targetInBusyDialog(e.target));
    if(!block) return;
    e.preventDefault();
    e.stopPropagation();
  }
  ['wheel','touchmove','pointerdown','mousedown','click'].forEach(function(type){
    document.addEventListener(type, blockBg, {passive:false, capture:true});
  });
  window.addEventListener('scroll', function(e){
    if(!wizardBusy.isOn()) return;
    if(targetInBusyDialog(e.target)) return;
    e.preventDefault();
    window.scrollTo(busyModalPrev.scrollX, busyModalPrev.scrollY);
  }, {passive:false, capture:true});
  document.addEventListener('keydown', function(e){
    if(!wizardBusy.isOn()) return;
    if(e.key==='Tab'){
      e.preventDefault();
      e.stopPropagation();
      cycleBusyFocus(!!e.shiftKey);
      return;
    }
    if(!targetInBusyDialog(e.target)){
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
}
function placeCancelButton(inDialog){
  const btn=$('btnCancel');
  const home=$('btnCancelHome');
  const slot=$('busyDialogActions');
  if(!btn) return;
  if(inDialog && slot && btn.parentElement!==slot) slot.appendChild(btn);
  else if(!inDialog && home && btn.parentElement!==home) home.appendChild(btn);
}
function applyBusyModal(on, label){
  const modal=$('wizardBusyModal');
  const dlg=$('wizardBusyDialog');
  installBusyModalGuards();
  if(on){
    if(!busyModalPrev.locked){
      busyModalPrev.overflow=document.body.style.overflow;
      busyModalPrev.htmlOverflow=document.documentElement.style.overflow;
      busyModalPrev.scrollX=window.scrollX||0;
      busyModalPrev.scrollY=window.scrollY||0;
      busyModalPrev.focus=document.activeElement;
      busyModalPrev.locked=true;
    }
    document.documentElement.classList.add('takt-busy');
    document.body.classList.add('takt-busy');
    document.body.style.overflow='hidden';
    document.documentElement.style.overflow='hidden';
    placeCancelButton(true);
    if(modal){
      modal.hidden=false;
      modal.removeAttribute('inert');
    }
    if(dlg){
      try{ dlg.focus(); }catch(e){}
    }
  }else{
    document.documentElement.classList.remove('takt-busy');
    document.body.classList.remove('takt-busy');
    placeCancelButton(false);
    if(modal){
      modal.hidden=true;
      modal.setAttribute('inert','');
    }
    if(busyModalPrev.locked){
      document.body.style.overflow=busyModalPrev.overflow||'';
      document.documentElement.style.overflow=busyModalPrev.htmlOverflow||'';
      try{ window.scrollTo(busyModalPrev.scrollX, busyModalPrev.scrollY); }catch(e){}
      const prev=busyModalPrev.focus;
      busyModalPrev.locked=false;
      busyModalPrev.focus=null;
      if(prev && prev.focus && document.contains(prev) && !prev.disabled && prev.offsetParent!==null){
        try{ prev.focus(); }catch(e){}
      }
    }
  }
}
function syncActionButtons(w){
  w=w||lastWizard||{};
  if($('fpValue')) renderFingerprint(w);
  else if(($('btnConfirmFp')||$('btnSkipFp')) && typeof fingerprintConfirmState==='function'){
    applyFpButtons(fingerprintConfirmState(w.fingerprint, wizardBusy.get()));
  }
  if($('preOut')) renderPreflight(w);
  if($('planBody')) renderPlan(w.plan);
  if($('evBody')) renderEvidence(w.evidence);
  renderProbe(w.lastProbe||null);
  renderSshHints(w);
  syncConnectActions(w);
}
function applyBusyChrome(){
  const st=wizardBusy.get();
  const bar=$('wizardBusy');
  const lab=$('wizardBusyLabel');
  const time=$('wizardBusyTime');
  if(lab) lab.textContent=st.on?(st.label||'正在处理…'):'';
  if(time) time.textContent=st.on?busyTimeText(st):'';
  postBusyToShell(st.on,st.label||'');
  document.querySelectorAll('button, input, select, textarea, a.btn').forEach(function(n){
    if(n.closest && n.closest('#wizardBusyModal')) return;
    if(isBusyExempt(n)){
      if(n.tagName==='BUTTON'||n.tagName==='INPUT'||n.tagName==='SELECT'||n.tagName==='TEXTAREA') n.disabled=false;
      return;
    }
    if(st.on){
      if(n.dataset._taktPrevDis==null) n.dataset._taktPrevDis=n.disabled?'1':'0';
      n.disabled=true;
    }else{
      // Unlock after the task ends. Do not restore a stale disabled snapshot
      // (that re-greyed Confirm after a successful scan). Model sync follows.
      if(n.dataset._taktPrevDis!=null) delete n.dataset._taktPrevDis;
      if(n.tagName==='BUTTON'||n.tagName==='INPUT'||n.tagName==='SELECT'||n.tagName==='TEXTAREA') n.disabled=false;
    }
  });
  document.querySelectorAll('#rail li').forEach(function(n){
    if(st.on) n.setAttribute('aria-disabled','true');
    else n.removeAttribute('aria-disabled');
  });
  applyBusyModal(!!st.on, st.label||'');
  if(!st.on) syncActionButtons(lastWizard||{});
  updateCancelVisibility(lastWizard||{});
  updateStepCue();
}
function startBusy(op,label){
  const t=wizardBusy.begin(op,label);
  if(!t.ok) return null;
  if(busyTick) clearInterval(busyTick);
  busyTick=setInterval(function(){
    const cur=wizardBusy.get();
    if(!cur.on){ clearInterval(busyTick); busyTick=null; return; }
    const time=$('wizardBusyTime');
    if(time) time.textContent=busyTimeText(cur);
  },500);
  startBusyLiveLog();
  applyBusyChrome();
  return t;
}
function endBusy(gen){
  wizardBusy.end(gen);
  if(!wizardBusy.isOn()){
    if(busyTick){ clearInterval(busyTick); busyTick=null; }
    stopBusyLiveLog();
    applyBusyChrome();
  }
}
async function runBusy(op,label,fn){
  const t=startBusy(op,label);
  if(!t){
    setErr('err_connect','');
    const msg='正在'+(wizardBusy.get().label||'处理中')+'，请稍候，不要重复操作。';
    const pre=$('err_pre'); if(pre&&uiStep==='preflight') setErr('err_pre',msg);
    else if($('status')) setErr('status',msg);
    return null;
  }
  try{
    const out=await fn(t.gen);
    if(wizardBusy.stale(t.gen)) return null;
    return out;
  }catch(e){
    if(wizardBusy.stale(t.gen)) return null;
    throw e;
  }finally{
    endBusy(t.gen);
  }
}
function setStepError(id,err){
  const el=$(id);
  if(!el) return;
  const human=(typeof humanizeWizardError==='function')?humanizeWizardError(err):null;
  const msg=human?human.message:(typeof err==='string'?err:(err&&(err.message||err.error)||''));
  const next=(human&&human.next)||(err&&err.next);
  const code=(human&&human.code)||(err&&err.code);
  const tech=(human&&human.tech)||(err&&err.tech)||'';
  const techEl=$('probeTech');
  if(techEl){
    techEl.textContent=tech||'';
    techEl.hidden=!tech;
  }
  el.textContent='';
  el.hidden=false;
  if(!msg&&!next){ el.hidden=true; return; }
  const p=document.createElement('div');
  p.textContent=msg||'';
  el.appendChild(p);
  if(next){
    const n=document.createElement('div');
    n.className='muted';
    n.style.marginTop='6px';
    n.textContent=next;
    el.appendChild(n);
  }
  if(code==='secret_missing'||code==='auth_failed'){
    const b=document.createElement('button');
    b.type='button';
    b.className='secondary';
    b.style.marginTop='8px';
    b.textContent='返回第 1 步重新输入密码';
    b.onclick=function(){
      if(wizardBusy.isOn()) return;
      showStep('connect',lastWizard||{});
      const pw=$('sshPassword'); if(pw){ pw.value=''; pw.focus(); }
    };
    el.appendChild(b);
  }
}

const FP_CHECK_CMD='for f in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -E sha256 -lf "$f"; done';
function algoLabel(t){
  t=String(t||'');
  if(t==='ssh-ed25519') return 'ED25519（ssh-ed25519）';
  if(t==='ssh-rsa') return 'RSA（ssh-rsa）';
  if(t==='ecdsa-sha2-nistp256') return 'ECDSA（nistp256）';
  if(t==='ecdsa-sha2-nistp384') return 'ECDSA（nistp384）';
  if(t==='ecdsa-sha2-nistp521') return 'ECDSA（nistp521）';
  if(t==='ssh-dss') return 'DSA（ssh-dss，现代客户端通常不扫）';
  return t||'（未知算法）';
}
function sortFpKeys(keys){
  const rank=function(t){
    t=String(t||'');
    if(t==='ssh-ed25519') return 1;
    if(t.indexOf('ecdsa-')===0) return 2;
    if(t==='ssh-rsa') return 3;
    if(t==='ssh-dss') return 9;
    return 5;
  };
  return (keys||[]).slice().sort(function(a,b){ return rank(a&&a.type)-rank(b&&b.type); });
}
async function copyText(text){
  const s=String(text||'');
  if(!s) return false;
  try{
    if(navigator.clipboard && navigator.clipboard.writeText){
      await navigator.clipboard.writeText(s);
      return true;
    }
  }catch(e){}
  try{
    const ta=document.createElement('textarea');
    ta.value=s; ta.setAttribute('readonly','');
    ta.style.position='fixed'; ta.style.left='-9999px';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    const ok=document.execCommand('copy');
    document.body.removeChild(ta);
    return !!ok;
  }catch(e){ return false; }
}
function setCopyStatus(el, ok, okMsg, failMsg){
  if(!el) return;
  el.hidden=false;
  el.className=ok?'muted ok':'muted';
  el.textContent=ok?okMsg:failMsg;
}
async function copyCommand(cmdId, statusId, okMsg){
  const box=$(cmdId);
  const st=$(statusId);
  const cmd=(box && box.textContent || '').trim();
  const ok=await copyText(cmd);
  if(ok) setCopyStatus(st,true,okMsg||'命令已复制。请在服务器上运行，不要在 Windows 上运行。','');
  else {
    setCopyStatus(st,false,'','无法自动复制。请手动选中上面的命令，用 Ctrl+C 复制，再到服务器上粘贴。不要在 Windows 上运行。');
    try{
      const r=document.createRange();
      r.selectNodeContents(box);
      const sel=window.getSelection();
      sel.removeAllRanges(); sel.addRange(r);
    }catch(e){}
  }
  return ok;
}
async function copyFpCommand(){
  return copyCommand('fpCmd','fpCmdCopyStatus','命令已复制。请粘贴到服务商控制台里运行，不要在 Windows 上运行。');
}
function applyFpButtons(cstate){
  const btn=$('btnConfirmFp');
  const skip=$('btnSkipFp');
  if(btn) btn.disabled=!!(cstate&&cstate.disabled);
  if(skip) skip.disabled=!!(cstate&&(cstate.skipDisabled!=null?cstate.skipDisabled:cstate.disabled));
  const why=$('fpConfirmWhy');
  if(why) why.textContent=(cstate&&cstate.why)||'';
}
function renderFingerprint(w){
  const box=$('fpValue');
  if(!box) return;
  box.replaceChildren();
  if(!(w&&w.fingerprint)){
    box.textContent='（等待探测）';
    const empty=(typeof fingerprintConfirmState==='function')?fingerprintConfirmState(null, wizardBusy.get()):{disabled:true,skipDisabled:true,why:'还没有扫描到主机指纹，不能确认或跳过。'};
    applyFpButtons(empty);
    updateStepCue();
    return;
  }
  let keys=Array.isArray(w.fingerprint.keys)?w.fingerprint.keys.slice():[];
  if(!keys.length && w.fingerprint.sha256) keys=[{type:'',sha256:w.fingerprint.sha256}];
  keys=sortFpKeys(keys);
  keys.forEach(function(k){
    const row=document.createElement('div');
    row.className='fp-row';
    const lab=document.createElement('div');
    lab.className='fp-alg';
    lab.textContent=algoLabel(k.type);
    const val=document.createElement('code');
    val.className='fp-sha';
    val.textContent=k.sha256||'';
    const b=document.createElement('button');
    b.type='button';
    b.className='secondary';
    b.textContent='复制';
    b.onclick=async function(){
      const ok=await copyText(k.sha256||'');
      b.textContent=ok?'已复制':'请手动选择';
      if(!ok){ try{ const r=document.createRange(); r.selectNodeContents(val); const sel=window.getSelection(); sel.removeAllRanges(); sel.addRange(r);}catch(e){} }
      setTimeout(function(){ b.textContent='复制'; }, 1800);
    };
    row.append(lab,val,b);
    box.appendChild(row);
  });
  const mark=document.createElement('div');
  mark.className='muted fp-mark';
  mark.textContent=w.fingerprint.confirmed
    ? (w.fingerprint.skipped?'状态：已跳过核对':'状态：已确认')
    : '状态：待确认（可跳过）';
  box.appendChild(mark);
  const cstate=(typeof fingerprintConfirmState==='function')
    ? fingerprintConfirmState(w.fingerprint, wizardBusy.get())
    : {disabled:!!(w.fingerprint&&w.fingerprint.confirmed), skipDisabled:!!(w.fingerprint&&w.fingerprint.confirmed), why:''};
  applyFpButtons(cstate);
  updateStepCue();
}
function showFail(err){
  const box=$('failBox'); if(!box) return;
  box.hidden=false;
  $('failTitle').textContent = (err && err.code === 'timeout') ? '探测超时'
    : (err && err.code === 'refused') ? '连接被拒绝'
    : (err && err.code === 'no_openssh') ? '本机缺少 OpenSSH'
    : (err && err.code === 'resolve') ? '地址无法到达'
    : '连接未成功';
  $('failMsg').textContent = (err && err.message) || '未知错误';
  $('failNext').textContent = (err && err.next) || (lastWizard && lastWizard.lastErrorNext) || '请修正后重试。不会改你的服务器。';
}
function hideFail(){ const box=$('failBox'); if(box) box.hidden=true; }
async function loadPrep(){
  const body=$('prepBody');
  const fold=$('prepDetails');
  if(!body) return;
  try{
    const j=await api('/api/local-ssh-prep');
    lastPrep=j;
    const lines=[];
    lines.push(j.opensshInstalled ? 'OpenSSH：已安装（仅检测程序存在）' : 'OpenSSH：未找到 ssh/ssh-keyscan');
    lines.push('代理：' + (j.agentDetail || j.agentStatus || '未知'));
    if (j.canTryAgent) lines.push('建议：可选用「本机 SSH 代理」。');
    else if (j.canTryFile) lines.push('建议：请改用「私钥文件路径」，或先在本机自行配置代理密钥。');
    else lines.push('建议：先安装 OpenSSH 客户端后再继续。');
    lines.push(j.passwordSupported ? '可以用 SSH 密码、私钥、代理或 config 别名（密码只留在本次会话内存）。' : '当前构建未启用密码登录。');
    if (j.hints && j.hints.length) lines.push(j.hints[j.hints.length-1]);
    lines.push('本机环境深度检查请到「监测」页手动点「一键监测」（向导不会自动扫杀软）。');
    body.textContent=lines.join('\n');
    const sum=$('prepSummary');
    if(sum){
      if(!j.opensshInstalled) sum.textContent='未找到 OpenSSH，测连可能失败';
      else if(j.canTryAgent) sum.textContent='OpenSSH 已就绪';
      else sum.textContent='OpenSSH 已安装';
    }
    // Collapsed by default — only auto-expand when OpenSSH is missing.
    if(fold){
      fold.open=(!j.opensshInstalled);
      fold.classList.remove('bad','warn');
      if (!j.opensshInstalled) fold.classList.add('bad');
      else if (!j.canTryAgent) fold.classList.add('warn');
    }
    // Suggest method without claiming detection beyond prep.
    if ($('authMethod') && j.opensshInstalled){
      if (j.canTryAgent) {
        // leave user choice; only auto-switch if still default agent
      } else if ($('authMethod').value==='agent') {
        // keep agent selected but user sees warning — do not silently force file
      }
    }
  }catch(e){
    body.textContent='无法检查本机准备状态：'+(e&&e.message||e)+'。仍可填写地址；若本机无 OpenSSH，下一步会失败并提示。';
    const sum=$('prepSummary');
    if(sum) sum.textContent='本机检查暂不可用';
    if(fold){ fold.classList.add('warn'); fold.open=false; }
  }
}

function updateCancelVisibility(w){
  const btn = $('btnCancel');
  if (!btn) return;
  const op = wizardBusy.get();
  const show = (typeof cancelButtonShouldShow==='function')
    ? cancelButtonShouldShow(w, op)
    : !!(op && op.on);
  btn.hidden = !show;
  btn.style.display = show ? 'inline-block' : 'none';
  if(op.on && op.op==='cancel') btn.disabled=true;
  else if(show) btn.disabled=false;
}
function probeRowClass(status){
  if(!status||status==='untested'||status==='skipped') return '';
  if(status==='reachable'||status==='trusted_match'||status==='success') return 'ok';
  if(status==='pending'||status==='skipped_pending_identity'||status==='skipped_missing_secret'||status==='wait') return 'wait';
  return 'bad';
}
function fillLoginFields(){
  showStep('connect', lastWizard||{});
  syncAuthHelp();
  const method=$('authMethod')&&$('authMethod').value;
  let target=null;
  if(method==='identityFile') target=$('identityFile');
  else if(method==='sshConfig') target=$('configAlias');
  else if(method==='password') target=$('sshPassword');
  else target=$('host');
  if(target){
    try{ target.focus(); if(target.select) target.select(); }catch(e){}
  }
}
function syncConnectActions(w){
  w=w||lastWizard||{};
  const busy=wizardBusy.isOn();
  const view=(typeof describeProbeResult==='function')?describeProbeResult(w.lastProbe,w):null;
  const test=$('btnTestConnect');
  const start=$('btnStart');
  const act=$('btnProbeAction');
  const action=view&&view.action;
  const hasFp=!!(w.fingerprint&&w.fingerprint.sha256);
  const confirmed=!!(w.fingerprint&&w.fingerprint.confirmed);
  // 中间结果卡不再放按钮；上一步 / 测试 / 下一步 固定在底部竖排。
  if(act){ act.hidden=true; act.disabled=true; }
  if(test){
    test.hidden=false;
    test.disabled=!!busy;
    test.textContent=action==='retry'?'① 重新测试连接':'① 测试连接';
  }
  let nextLabel='② 下一步：核对指纹';
  let nextAction='fingerprint';
  let nextEnabled=false;
  if(confirmed){
    nextLabel='② 下一步：环境检查';
    nextAction='continue';
    nextEnabled=true;
  }else if(action==='fingerprint' || (hasFp && view && view.showNextFingerprint)){
    nextLabel='② 下一步：核对指纹';
    nextAction='fingerprint';
    nextEnabled=true;
  }else if(hasFp && (!view || view.showNextFingerprint!==false) && action!=='fill' && action!=='retry' && action!=='test'){
    nextLabel='② 下一步：核对指纹';
    nextAction='fingerprint';
    nextEnabled=true;
  }
  if(busy) nextEnabled=false;
  if(start){
    start.hidden=false;
    start.textContent=nextLabel;
    start.disabled=!nextEnabled;
    start.setAttribute('data-next-action', nextEnabled?nextAction:'none');
  }
  const nextReady=!!(start && !start.disabled);
  if(test){
    if(nextReady){ test.classList.remove('cta','primary'); test.classList.add('secondary'); }
    else { test.classList.add('cta','primary'); test.classList.remove('secondary'); }
  }
  if(start){
    if(nextReady){ start.classList.add('cta','primary'); start.classList.remove('secondary'); }
    else { start.classList.remove('cta','primary'); start.classList.add('secondary'); }
  }
}
function bindProbeAction(view){
  // Compatibility stub: mid-card probe button stays hidden; bottom stack handles actions.
  const act=$('btnProbeAction');
  if(!act) return;
  act.hidden=true;
  act.onclick=function(){
    if(wizardBusy.isOn()) return;
    if(!view) return;
    if(view.action==='fill') fillLoginFields();
    else if(view.action==='fingerprint') showStep('fingerprint', lastWizard||{});
    else if(view.action==='retry'||view.action==='test') runTestConnect(false);
    else if(view.action==='continue'){
      const w=lastWizard||{};
      if(w.fingerprint&&w.fingerprint.confirmed) showStep('preflight', w);
      else if(w.fingerprint) showStep('fingerprint', w);
    }
  };
}
function revealProbeCard(){
  const box=$('probeBox');
  if(!box||box.hidden) return;
  try{ if(box.scrollIntoView) box.scrollIntoView({block:'nearest', behavior:'smooth'}); }catch(e){}
  const start=$('btnStart');
  const test=$('btnTestConnect');
  const focusEl=(start&&!start.hidden&&!start.disabled)?start:((test&&!test.disabled)?test:box);
  if(focusEl&&focusEl.focus){ try{ focusEl.focus(); }catch(e){} }
  try{
    const bar=$('connectActions');
    if(bar&&bar.scrollIntoView) bar.scrollIntoView({block:'nearest', behavior:'smooth'});
  }catch(e){}
}
function renderProbe(probe){
  const box=$('probeBox');
  const reach=$('probeReach'); const ident=$('probeIdentity'); const auth=$('probeAuth'); const next=$('probeNext');
  const verdict=$('probeVerdict'); const reason=$('probeReason');
  const norm=(typeof normalizeProbe==='function')?normalizeProbe(probe):null;
  const view=(typeof describeProbeResult==='function')?describeProbeResult(probe, lastWizard||{}):null;
  if(box){
    if(!probe){
      box.hidden=true;
      box.setAttribute('data-kind','untested');
    }else{
      box.hidden=false;
      box.setAttribute('data-kind', (view&&view.kind)||'wait');
    }
  }
  if(verdict) verdict.textContent=probe?((view&&view.title)||''):'';
  if(reason) reason.textContent=probe?((view&&view.reason)||''):'';
  if(reach){
    if(!probe){ reach.textContent='\u670d\u52a1\u5668 / SSH \u7aef\u53e3\uff1a\u672a\u6d4b'; reach.className='probe-row'; }
    else {
      const r=(norm&&norm.reachable)||(probe&&probe.reachable)||{};
      reach.textContent='\u670d\u52a1\u5668 / SSH \u7aef\u53e3\uff1a'+(r.label||'\u672a\u6d4b')+(r.detail?('\u3002'+r.detail):'');
      reach.className='probe-row '+probeRowClass(r.status);
    }
  }
  if(ident){
    if(!probe){ ident.textContent='\u4e3b\u673a\u8eab\u4efd\uff1a\u672a\u6d4b'; ident.className='probe-row'; }
    else {
      const i=(norm&&norm.identity)||(probe&&probe.identity)||{};
      ident.textContent='\u4e3b\u673a\u8eab\u4efd\uff1a'+(i.label||'\u672a\u6d4b')+(i.detail?('\u3002'+i.detail):'');
      ident.className='probe-row '+probeRowClass(i.status);
    }
  }
  if(auth){
    if(!probe){ auth.textContent='SSH \u8d26\u53f7\u8ba4\u8bc1\uff1a\u672a\u6d4b'; auth.className='probe-row'; }
    else {
      const a=(norm&&norm.auth)||(probe&&probe.auth)||{};
      auth.textContent='SSH \u8d26\u53f7\u8ba4\u8bc1\uff1a'+(a.label||'\u672a\u6d4b')+(a.detail?('\u3002'+a.detail):'');
      auth.className='probe-row '+probeRowClass(a.status);
    }
  }
  if(next){ next.textContent=''; next.hidden=true; }
  const details=$('probeDetails');
  if(details && !probe) details.open=false;
  const techEl=$('probeTech');
  if(techEl){
    const tech=probe&&probe.tech?String(probe.tech):'';
    techEl.textContent=tech;
    techEl.hidden=!tech;
  }
  bindProbeAction(view);
  syncConnectActions(lastWizard||{});
}
async function runTestConnect(thenGoFingerprint){
  setErr('err_connect',''); hideFail();
  try{
    const host=$('host').value.trim();
    const user=$('user').value.trim();
    const port=Number($('port').value||22);
    if(!host) throw new Error('请填写服务器地址（例如 203.0.113.10）');
    if(/\s/.test(host)) throw new Error('地址不能包含空格');
    if(!user) throw new Error('请填写登录账号');
    if(!port||port<1||port>65535) throw new Error('端口无效（1–65535）');
    const method=$('authMethod').value;
    if(method==='identityFile'&&!$('identityFile').value.trim()) throw new Error('请填写私钥文件路径');
    if(method==='sshConfig'&&!$('configAlias').value) throw new Error('请选择一个可用的 OpenSSH config 主机别名');
    const body={
      host,port,user,authMethod:method,
      identityFile:$('identityFile').value.trim()||undefined,
      configAlias:$('configAlias')&&$('configAlias').value||undefined,
      savePasswordToDisk:!!($('savePasswordToDisk')&&$('savePasswordToDisk').checked)
    };
    if(method==='password'&&$('sshPassword').value) body.password=$('sshPassword').value;
    if($('keyPassphrase')&&$('keyPassphrase').value) body.passphrase=$('keyPassphrase').value;
    try{ await autosaveConnectionDraft(); }catch(_e){}
    const out=await runBusy('test-connect','正在测试连接（只读，先探测主机，不会把扫到指纹说成登录成功）…', async function(gen){
      try{
        const j=await api('/api/wizard/test-connection',{method:'POST',body:JSON.stringify(body)});
        if(wizardBusy.stale(gen)) return null;
        if($('sshPassword')) $('sshPassword').value='';
        if($('keyPassphrase')) $('keyPassphrase').value='';
        await refresh({force:true});
        return j;
      }catch(e){
        if(wizardBusy.stale(gen)) return null;
        const human=(typeof humanizeWizardError==='function')?humanizeWizardError(e):null;
        await refresh({force:true});
        if(human&&human.tech&&lastWizard){
          lastWizard.lastProbe=lastWizard.lastProbe||{};
          if(!lastWizard.lastProbe.tech) lastWizard.lastProbe.tech=human.tech;
          renderProbe(lastWizard.lastProbe);
        }
        setStepError('err_connect',e);
        if(!(lastWizard&&lastWizard.lastProbe)) showFail(e);
        return null;
      }
    });
    const view=(typeof describeProbeResult==='function')?describeProbeResult((lastWizard&&lastWizard.lastProbe)||null, lastWizard||{}):null;
    if(thenGoFingerprint && lastWizard && lastWizard.fingerprint && view && view.action==='fingerprint') showStep('fingerprint', lastWizard);
    else revealProbeCard();
    return out;
  }catch(e){
    setStepError('err_connect',e);
    showFail(e);
    return null;
  }
}
function setAuthPanel(el, on){
  if(!el) return;
  el.classList.toggle('is-on', !!on);
  el.hidden = !on;
  el.style.display = on ? 'block' : 'none';
}
function syncAuthHelp(){
  const method = ($('authMethod') && $('authMethod').value) || (document.querySelector('input[name=authPick]:checked')||{}).value || 'password';
  if($('authMethod') && $('authMethod').value!==method) $('authMethod').value=method;
  setAuthPanel($('panelPassword'), method === 'password');
  setAuthPanel($('panelKey'), method === 'identityFile');
  setAuthPanel($('panelAgent'), method === 'agent');
  setAuthPanel($('panelConfig'), method === 'sshConfig');
}
async function loadConfigHosts(){
  const sel = $('configAlias'); if (!sel) return;
  try{
    const j = await api('/api/ssh-config-hosts');
    const hosts = (j && j.hosts) || [];
    sel.innerHTML = '';
    if (!hosts.length){
      const o=document.createElement('option'); o.value=''; o.textContent='（本机 config 里没有可用的主机别名）'; sel.appendChild(o);
    } else {
      const ph=document.createElement('option'); ph.value=''; ph.textContent='请选择别名'; sel.appendChild(ph);
      hosts.forEach(h=>{
        const o=document.createElement('option');
        o.value=h.alias;
        o.textContent = h.usable
          ? (h.alias + ' → ' + (h.user?h.user+'@':'') + h.hostName + ':' + (h.port||22))
          : (h.alias + '（未支持：' + (h.unsupported||[]).join(', ') + '）');
        o.disabled = !h.usable;
        sel.appendChild(o);
      });
    }
    sel.onchange = ()=>{
      const h = ((j && j.hosts) || []).find(x=>x.alias===sel.value);
      if (!h) return;
      if (h.hostName && $('host') && !$('host').value.trim()) $('host').value=h.hostName;
      if (h.user && $('user') && !$('user').value.trim()) $('user').value=h.user;
      if (h.port && $('port')) $('port').value=String(h.port);
      if (h.identityFile && $('identityFile')) $('identityFile').value=h.identityFile;
    };
  }catch(e){
    sel.innerHTML = '';
    const o=document.createElement('option'); o.value=''; o.textContent='无法读取 SSH config（不会修改该文件）'; sel.appendChild(o);
  }
}

function hideBoot(){ const b=$('bootBanner'); if(b) b.classList.remove('on'); }
async function api(path, opts){
  const r=await fetch(path,Object.assign({headers:{'Content-Type':'application/json','Origin':location.origin}},opts||{}));
  const t=await r.text(); let j; try{j=JSON.parse(t)}catch{j={ok:false,error:t}}
  if(!r.ok){
    const err=new Error(j.error||t||('HTTP '+r.status));
    err.code=j.code||null;
    err.next=j.next||null;
    throw err;
  }
  return j;
}
function stageToStep(st,w){
  if(!st||st==='route') return 'route';
  if(st==='idle') return (w&&w.route==='local')?'preflight':((w&&w.route)?'connect':'route');
  if(st==='fingerprint') return 'fingerprint';
  if(st==='preflight') return 'preflight';
  if(st==='plan'||st==='await_confirm'||st==='executing') return 'plan';
  if(st==='verify') return 'auth';
  if(st==='done'){
    const readyDone=(typeof canEnterDone==='function')?canEnterDone(w):(typeof evidenceReady==='function'&&evidenceReady(w&&w.evidence).ok);
    return readyDone?'done':'auth';
  }
  if(st==='failed'||st==='cancelled'||st==='rolled_back'){
    if(w&&w.evidence) return 'auth';
    if(wantSkipInstallSteps(w) && w&&w.fingerprint&&w.fingerprint.confirmed) return 'auth';
    if(w&&w.plan && !(w.plan.skippedInstall)) return 'plan';
    if(w&&w.fingerprint&&w.fingerprint.confirmed) return wantSkipInstallSteps(w)?'auth':'preflight';
    if(w&&w.fingerprint) return 'fingerprint';
    if(w&&w.route) return w.route==='local'?'preflight':'connect';
    return 'route';
  }
  return uiStep||'route';
}
function canEnter(id,w){
  const st=(w&&w.stage)||'route';
  const fp=w&&w.fingerprint;
  const hasRoute=!!(w&&w.route);
  const local=w&&w.route==='local';
  if(id==='route') return true;
  if(id==='connect') return hasRoute && !local;
  if(id==='fingerprint') return !local && (!!fp || st==='fingerprint');
  if(id==='preflight'){
    if(local) return hasRoute;
    return !!(fp&&fp.confirmed) || ['preflight','plan','await_confirm','executing','verify','done'].includes(st);
  }
  if(id==='plan') return !!(w&&w.plan) || ['plan','await_confirm','executing','verify','done'].includes(st);
  if(id==='auth') return ['await_confirm','executing','verify','done'].includes(st) || !!(w&&w.evidence);
  if(id==='done') return (typeof canEnterDone==='function') ? canEnterDone(w) : (typeof evidenceReady==='function' && evidenceReady(w&&w.evidence).ok);
  return false;
}
function showStep(id,w){
  w=w||lastWizard||{};
  STEPS=stepsForWizard(w);
  if(!STEPS.some(s=>s.id===id)) id=STEPS[0]?STEPS[0].id:'route';
  uiStep=id;
  const meta=STEPS.find(s=>s.id===id)||STEP_DEFS.route;
  if(id==='connect' && w.routeMeta && w.routeMeta.connectLabel){
    $('title').textContent=w.routeMeta.connectLabel;
    $('subtitle').textContent='连接信息 · 不安装软件 · 下一步才探测指纹';
  }else{
    $('title').textContent=meta.title;
    $('subtitle').textContent=meta.sub;
  }
  Object.keys(STEP_DEFS).forEach(function(k){
    const el=$(STEP_DEFS[k].panel);
    if(!el) return;
    const on = STEP_DEFS[k].id===id;
    el.classList.toggle('on', on);
    // Hard hide previous steps — class alone can be overridden by other CSS.
    if(on){
      el.removeAttribute('hidden');
      el.removeAttribute('inert');
    }else{
      el.setAttribute('hidden','');
      el.setAttribute('inert','');
    }
    el.setAttribute('aria-hidden', on ? 'false' : 'true');
  });
  const stepBody=document.querySelector('.stepbody');
  if(stepBody) stepBody.scrollTop=0;
  const lead=$('connectLead');
  if(lead){
    if(w.route==='vm') lead.innerHTML='填虚拟机的 SSH 信息。先测试连通，再进下一步；<strong>不会改虚拟机</strong>。';
    else lead.innerHTML='信息在购买服务器的网站控制台里。先测试连通，再进下一步；不会改服务器。不要填云厂商「网站账号」密码。';
  }
  if(id==='connect'){
    if(w.connection && w.connection.authMethod) applyAuthPick(w.connection.authMethod);
    else if(typeof syncAuthFromPick==='function') syncAuthFromPick();
    else syncAuthHelp();
  }
  const preHint=$('preflightEasyHint');
  if(preHint){
    if(w.route==='local') preHint.innerHTML='点「开始检查」，通过后再进下一步。在<strong>本机</strong>只读检查（Node / Claude 等），不通过 SSH 改装远程机。';
    else preHint.innerHTML='点「开始检查」，通过后再进下一步。通过已确认的 SSH 做<strong>只读检查</strong>，一般不会在服务器上装东西。';
  }
  const planEasyHint=$('p_plan')&&$('p_plan').querySelector('.easy .hint');
  if(planEasyHint){
    if(w.route==='local') planEasyHint.innerHTML='本机路线<strong>不自动改 Windows 系统</strong>；缺 Node/Claude 时会标为需你本人安装。不代登 Claude。';
    else if(w.route==='vm') planEasyHint.innerHTML='确认后由本软件在<strong>虚拟机</strong>上执行清单项。不改 sshd/防火墙/SSH 端口，不代登 Claude。高级防火墙预演一般不用管。';
    else planEasyHint.innerHTML='确认后由本软件在<strong>服务器</strong>上执行清单项。不改 sshd/防火墙/SSH 端口，不代登 Claude。高级防火墙预演一般不用管。';
  }
  const backFp=$('btnBackFp');
  if(backFp) backFp.textContent=w.route==='local'?'上一步：路线':'上一步';
  const remoteOnly=w.route!=='local';
  ['choiceAutoApt','choiceGit','choiceLiveness','choiceNovnc','choiceBbr'].forEach(function(cid){
    const el=$(cid); if(!el||!el.closest) return;
    const row=el.closest('.pref-check')||el.closest('.pref-line')||el.closest('label');
    if(row) row.style.opacity=remoteOnly?'':'0.45';
    el.disabled=!remoteOnly && (cid!=='choiceInstallNodeClaude');
  });
  syncPlanActionCta(w);
  renderRouteForm(w);
  renderRail(w);
  updateCancelVisibility(w);
  updateStepCue();
}
function syncPlanActionCta(w){
  w=w||lastWizard||{};
  const confirm=$('btnConfirmPlan');
  const exec=$('btnExecute');
  const toPlan=$('btnToPlan');
  const pre=$('btnPreflight');
  const preOk=!!(w.preflight);
  if(pre){
    if(preOk){ pre.classList.remove('cta','primary'); pre.classList.add('secondary'); }
    else { pre.classList.add('cta','primary'); pre.classList.remove('secondary'); }
  }
  if(toPlan){
    const ready=preOk && !toPlan.disabled;
    if(ready){ toPlan.classList.add('cta','primary'); toPlan.classList.remove('secondary'); }
    else { toPlan.classList.remove('cta','primary'); toPlan.classList.add('secondary'); }
  }
  const stage=String(w.stage||'');
  const confirmed=stage==='await_confirm'||stage==='executing'||stage==='verify'||stage==='done';
  if(confirm){
    if(!confirmed && !confirm.disabled){ confirm.classList.add('cta','primary'); confirm.classList.remove('secondary'); }
    else { confirm.classList.remove('cta','primary'); confirm.classList.add('secondary'); }
  }
  if(exec){
    if(confirmed && !exec.disabled){ exec.classList.add('cta','primary'); exec.classList.remove('secondary'); }
    else { exec.classList.remove('cta','primary'); exec.classList.add('secondary'); }
  }
  const verify=$('btnVerify');
  const done=$('btnToDone');
  const doneReady=!!(done && !done.disabled);
  if(verify){
    if(doneReady){ verify.classList.remove('cta','primary'); verify.classList.add('secondary'); }
    else { verify.classList.add('cta','primary'); verify.classList.remove('secondary'); }
  }
  if(done){
    if(doneReady){ done.classList.add('cta','primary'); done.classList.remove('secondary'); }
    else { done.classList.remove('cta','primary'); done.classList.add('secondary'); }
  }
}
function syncChoiceVisual(box){
  if(!box) return;
  box.querySelectorAll('.choice').forEach(function(el){
    const input=el.querySelector('input');
    el.classList.toggle('on', !!(input&&input.checked));
  });
}
function applyProjectSourcePick(v){
  v=v||'windows';
  document.querySelectorAll('input[name=projectSourcePick]').forEach(function(el){ el.checked=el.value===v; });
  if($('choiceProjectSource')) $('choiceProjectSource').value=v;
  syncChoiceVisual($('projectSourceCards'));
}
function applyAuthPick(v){
  v=v||'password';
  document.querySelectorAll('input[name=authPick]').forEach(function(el){ el.checked=el.value===v; });
  if($('authMethod')) $('authMethod').value=v;
  syncChoiceVisual($('authMethodCards'));
  syncAuthHelp();
}
function syncProjectSourceFromPick(){
  const v=(document.querySelector('input[name=projectSourcePick]:checked')||{}).value||'windows';
  if($('choiceProjectSource')) $('choiceProjectSource').value=v;
  syncChoiceVisual($('projectSourceCards'));
}
function syncAuthFromPick(){
  const v=(document.querySelector('input[name=authPick]:checked')||{}).value||'password';
  if($('authMethod')) $('authMethod').value=v;
  syncChoiceVisual($('authMethodCards'));
  syncAuthHelp();
}
function renderRouteForm(w){
  if(!w) return;
  if(w.route){
    document.querySelectorAll('input[name=routePick]').forEach(function(el){ el.checked=el.value===w.route; });
  }
  const c=w.routeChoices||{};
  applyProjectSourcePick(c.projectSource||($('choiceProjectSource')&&$('choiceProjectSource').value)||'windows');
  if($('choiceInstallNodeClaude')){
    if(window.__taktReadyModePreferred && !c.skipInstall && !Object.prototype.hasOwnProperty.call(c,'installNodeClaude')){
      $('choiceInstallNodeClaude').checked=false;
    }else{
      $('choiceInstallNodeClaude').checked=c.installNodeClaude!==false;
    }
  }
  syncSkipInstallCheckbox(w);
  if($('choiceAutoApt')) $('choiceAutoApt').checked=c.autoAptBasics!==false;
  if($('choiceGit')) $('choiceGit').checked=c.wantGit!==false;
  if($('choiceLiveness')) $('choiceLiveness').checked=c.wantLiveness!==false;
  if($('choiceNovnc')) $('choiceNovnc').checked=!!c.wantNovnc;
  if($('choiceBbr')) $('choiceBbr').checked=!!c.wantTempBbr;
  if($('choiceZhLocale')) $('choiceZhLocale').checked=!!c.wantZhLocale;
  if($('choiceTimezone')) $('choiceTimezone').checked=!!c.wantTimezone;
  if($('choiceTimezoneValue')&&c.timezone) $('choiceTimezoneValue').value=c.timezone;
  const wantCloud=!!c.wantCloudCli;
  var pickedNow=(document.querySelector('input[name=routePick]:checked')||{}).value||w.route||'';
  if($('choiceCloudCliLocal')) $('choiceCloudCliLocal').checked=wantCloud && pickedNow==='local';
  if($('choiceCloudCliRemote')) $('choiceCloudCliRemote').checked=wantCloud && pickedNow!=='local';
  if($('choiceAptPrep')) $('choiceAptPrep').checked=!!c.wantAptPrep;
  if($('choiceWorkUser')) $('choiceWorkUser').checked=!!c.wantWorkUser;
  if($('choiceWorkUsername')&&c.workUsername) $('choiceWorkUsername').value=c.workUsername;
  if($('choiceWorkHostname')) $('choiceWorkHostname').value=c.workHostname||'';
  if($('choiceXfceXrdp')) $('choiceXfceXrdp').checked=!!c.wantXfceXrdp;
  if($('choiceChrome')) $('choiceChrome').checked=!!c.wantChrome;
  if($('choiceFcitx5')) $('choiceFcitx5').checked=!!c.wantFcitx5;
  if($('choiceWebdav')) $('choiceWebdav').checked=!!c.wantWebdav;
  syncRouteCardStyles();
  updateRouteCapabilityPreview();
  syncSkipInstallButtons(w);
}
function collectRouteChoices(){
  const route=(document.querySelector('input[name=routePick]:checked')||{}).value||'';
  const wantCloudCli = route==='local'
    ? !!($('choiceCloudCliLocal')&&$('choiceCloudCliLocal').checked)
    : !!($('choiceCloudCliRemote')&&$('choiceCloudCliRemote').checked);
  return {
    route,
    choices:{
      projectSource:($('choiceProjectSource')&&$('choiceProjectSource').value)||'windows',
      installNodeClaude:!($('choiceInstallNodeClaude')&&!$('choiceInstallNodeClaude').checked),
      skipInstall:!!($('choiceSkipInstall')&&$('choiceSkipInstall').checked),
      autoAptBasics:!($('choiceAutoApt')&&!$('choiceAutoApt').checked),
      wantGit:!($('choiceGit')&&!$('choiceGit').checked),
      wantLiveness:!($('choiceLiveness')&&!$('choiceLiveness').checked),
      wantNovnc:!!($('choiceNovnc')&&$('choiceNovnc').checked),
      wantTempBbr:!!($('choiceBbr')&&$('choiceBbr').checked),
      wantZhLocale:!!($('choiceZhLocale')&&$('choiceZhLocale').checked),
      wantTimezone:!!($('choiceTimezone')&&$('choiceTimezone').checked),
      timezone:($('choiceTimezoneValue')&&$('choiceTimezoneValue').value)||'Asia/Shanghai',
      wantCloudCli,
      wantAptPrep:!!($('choiceAptPrep')&&$('choiceAptPrep').checked),
      wantWorkUser:!!($('choiceWorkUser')&&$('choiceWorkUser').checked),
      workUsername:($('choiceWorkUsername')&&$('choiceWorkUsername').value)||'workspace',
      workHostname:($('choiceWorkHostname')&&$('choiceWorkHostname').value)||'',
      wantXfceXrdp:!!($('choiceXfceXrdp')&&$('choiceXfceXrdp').checked),
      wantChrome:!!($('choiceChrome')&&$('choiceChrome').checked),
      wantFcitx5:!!($('choiceFcitx5')&&$('choiceFcitx5').checked),
      wantWebdav:!!($('choiceWebdav')&&$('choiceWebdav').checked)
    }
  };
}
function isReadySkipMode(w){
  w=w||lastWizard||{};
  if(w.routeChoices&&w.routeChoices.skipInstall) return true;
  if($('choiceSkipInstall')&&$('choiceSkipInstall').checked) return true;
  try{
    const q=new URLSearchParams(location.search||'');
    if(q.get('mode')==='ready') return true;
  }catch(_e){}
  return false;
}
function syncSkipInstallButtons(w){
  w=w||lastWizard||{};
  const ready=isReadySkipMode(w);
  const remote=w.route&&w.route!=='local';
  const fpOk=!!(w.fingerprint&&w.fingerprint.confirmed);
  [['btnSkipInstallFp', ready && remote],
   ['btnSkipInstallPre', remote],
   ['btnSkipInstallPlan', remote]].forEach(function(pair){
    const el=$(pair[0]); if(!el) return;
    el.hidden=!pair[1];
    if(pair[0]==='btnSkipInstallFp') el.disabled=!fpOk;
  });
  const row=$('skipInstallRow');
  if(row){
    const route=(document.querySelector('input[name=routePick]:checked')||{}).value||w.route||'vps';
    row.style.display = route==='local' ? 'none' : '';
  }
}
async function runSkipInstallToVerify(){
  if(wizardBusy.isOn()) return;
  if(!confirm('跳过环境检查与安装清单？\n\n将假定 VPS/虚拟机已搭建好，直接进入「Claude 授权验证」。\n若远端还没装好 Claude，验证会失败，那时请回来走完整步骤。\n\n确定跳过？')) return;
  await runBusy('skip-install','正在跳过安装，进入验证…', async function(gen){
    try{
      const out=await api('/api/wizard/skip-install',{method:'POST',body:'{}'});
      if(wizardBusy.stale(gen)) return;
      lastWizard=(out&&out.state)||lastWizard;
      uiStep='auth';
      await refresh({force:true});
      if(!wizardBusy.stale(gen)) showStep('auth', lastWizard||{});
    }catch(e){
      if(wizardBusy.stale(gen)) return;
      alert((e&&e.message)||e);
      await refresh({force:true});
    }
  });
}
async function updateRouteCapabilityPreview(){
  const sum=$('routeCapSummary');
  const localRow=$('localCloudCliRow');
  const adv=$('advPrefs');
  const route=(document.querySelector('input[name=routePick]:checked')||{}).value||'vps';
  if(localRow) localRow.style.display = route==='local' ? '' : 'none';
  if(adv) adv.style.opacity = route==='local' ? '.55' : '1';
  if(!sum) return;
  try{
    const j=await api('/api/capabilities?route='+encodeURIComponent(route));
    const c=j.capabilities||{};
    const loc=(c.local||[]).map(function(x){return x.title;}).slice(0,4);
    const rem=(c.remote||[]).map(function(x){return x.title;}).slice(0,5);
    if(route==='local'){
      sum.textContent='本机路线能力：'+(loc.join(' · ')||'监测 / 急救 / 本机准备')+'。完整列表见「能力」页。';
    }else{
      sum.textContent='远程路线：本机仍可用监测/急救；远程可装：'+(rem.join(' · ')||'SSH / 保活 / 桌面')+'。';
    }
  }catch(_e){
    sum.textContent=route==='local'?'本机路线：跳过 SSH，用监测与本机准备。':'远程路线：需要 SSH；保活/桌面/CloudCLI 等在进阶选项。';
  }
  syncSkipInstallButtons(lastWizard||{});
}
function renderRail(w){
  const cur=STEPS.findIndex(s=>s.id===uiStep);
  const idx=$('stepIndex');
  if(idx){
    const n=Math.max(1, cur+1);
    idx.textContent='第 '+n+' 步 · 共 '+STEPS.length+' 步'+(w&&w.routeMeta&&w.routeMeta.short ? ' · 路线：'+w.routeMeta.short : (w&&w.route ? ' · 路线：'+w.route : ''));
  }
  function paintList(container){
    if(!container) return;
    container.innerHTML=STEPS.map((s,i)=>{
      let cls='';
      if(s.id===uiStep) cls='on';
      else if(canEnter(s.id,w) && i<cur) cls='done';
      else if(!canEnter(s.id,w)) cls='lock';
      if(container.id==='mobileSteps'){
        return '<button type="button" class="ms '+cls+'" data-step="'+s.id+'">'+(i+1)+' '+s.title+'</button>';
      }
      return '<li class="'+cls+'" data-step="'+s.id+'">'+s.title+'</li>';
    }).join('');
    [...container.querySelectorAll('[data-step]')].forEach(li=>{
      li.onclick=()=>{
        if(wizardBusy.isOn()) return;
        const id=li.getAttribute('data-step');
        if(!canEnter(id,lastWizard||{})){
          const why=$('cueWhy');
          if(why) why.textContent='还不能进入「'+(li.textContent||id)+'」。请先完成前面的步骤。';
          return;
        }
        showStep(id,lastWizard||{});
      };
    });
  }
  paintList($('rail'));
  paintList($('mobileSteps'));
  syncRouteCardStyles();
}
function syncRouteCardStyles(){
  const picked=(document.querySelector('input[name=routePick]:checked')||{}).value||'';
  document.querySelectorAll('.route-card').forEach(function(card){
    const v=card.getAttribute('data-route')||((card.querySelector('input')||{}).value);
    card.classList.toggle('on', v===picked);
  });
  const remote=picked!=='local';
  const adv=$('advPrefs');
  if(adv){
    if(remote){ try{ adv.open=false; }catch(e){} }
    else { try{ adv.open=false; }catch(e){} }
  }
}
function renderLiveness(w){
  const card=$('livenessCard');
  if(!card) return;
  const live=(w&&w.preflight&&w.preflight.liveness)||(w&&w.plan&&w.plan.liveness)||null;
  if(!live){ card.hidden=true; return; }
  card.hidden=false;
  const verdict=$('livenessVerdict');
  const summary=$('livenessSummary');
  const issues=$('livenessIssues');
  const level=live.level||'ok';
  if(verdict){
    verdict.textContent='保活：'+(level==='critical'?'告急':(level==='warn'?'有风险':'正常'));
    verdict.className='probe-verdict'+(level==='ok'?'':(level==='critical'?' bad':''));
  }
  if(summary){
    summary.textContent=(live.summary||'')+
      ' · 内存可用 '+(live.memAvailMb||0)+'MB / 总量 '+(live.memTotalMb||0)+'MB'+
      ' · swap '+(live.swapTotalMb||0)+'MB'+
      ' · earlyoom '+(live.earlyoom||'-')+
      ' · BBR '+(live.bbr||'-');
  }
  if(issues){
    const list=live.issues||[];
    issues.innerHTML=list.length?list.map(i=>'<li>'+(i.text||i.id)+'</li>').join(''):'<li>未发现额外保活告警。</li>';
  }
}
function renderPreflight(w){
  const pre=$('preOut');
  const btn=$('btnToPlan');
  if(!pre) return;
  const status=$('preStatus');
  const wrap=$('preOutWrap');
  if(!(w&&w.preflight)){
    if(w&&w.lastError&&(w.stage==='failed'||w.lastErrorCode)){
      pre.textContent=w.lastError+(w.lastErrorNext?('\n'+w.lastErrorNext):'');
      setStepError('err_pre',{message:w.lastError,next:w.lastErrorNext,code:w.lastErrorCode});
      if(status){ status.textContent='状态：预检失败'; status.className='result-chip cue-chip bad'; }
      if(wrap) wrap.open=true;
    }else{
      pre.textContent='尚未运行';
      setErr('err_pre','');
      if(status){ status.textContent='状态：尚未运行'; status.className='result-chip'; }
      if(wrap) wrap.open=false;
    }
    renderLiveness(w);
    if(btn) btn.disabled=!canEnter('plan',w);
    syncPlanActionCta(w);
    updateStepCue();
    return;
  }
  setErr('err_pre','');
  const f=w.preflight.facts||{};
  const os=w.preflight.osInfo||{};
  const lines=[
    w.preflight.skipped?'【已跳过环境检查】清单可能不准，执行前请自行确认。':'',
    '系统：'+(os.label||'未知')+(os.supported===false?'（不在自动安装支持列表）':(os.supported?'（支持自动安装）':'')),
    '用户：'+(f.ID_NAME||'-')+'  uid='+(f.ID_U||'-')+'  sudo='+(f.SUDO||'未知'),
    '内存：可用 '+(f.MEM_AVAILABLE_MB||'-')+'MB / 总量 '+(f.MEM_TOTAL_MB||'-')+'MB · swap '+(f.SWAP_TOTAL_MB||'-')+'MB',
    'earlyoom：'+(f.EARLYOOM||'-')+' · BBR：'+(f.BBR||'-')+' · 可用：'+(f.BBR_AVAIL||'-')+' · ufw：'+(f.UFW||'-')+' · 近期 OOM：'+(f.OOM_RECENT||'-'),
    '出口 IP：'+(f.EGRESS_IP||'-')+'（只读核对）',
    'Node：'+(f.HAS_NODE||'-')+'    Claude：'+(f.HAS_CLAUDE||'-'),
    'tmux：'+(f.HAS_TMUX||'-')+'    python3：'+(f.HAS_PYTHON3||'-')+'    curl：'+(f.HAS_CURL||'-')+'    git：'+(f.HAS_GIT||'-')+'    noVNC：'+(f.HAS_NOVNC||'-'),
    '网络探测：'+(f.NET_OK||'-')
  ];
  if(w.preflight.readonly) lines.push('本次为只读检查，没有在服务器上安装软件。');
  pre.textContent=lines.join('\n');
  const osOk=os.supported!==false;
  if(status){
    if(w.preflight.skipped){
      status.textContent='状态：已跳过检查（清单可能不准）';
      status.className='result-chip cue-chip busy';
    }else{
      status.textContent=osOk?'状态：预检成功（只读，没有安装软件）':'状态：已检查，不能自动安装';
      status.className='result-chip '+(osOk?'cue-chip ok':'cue-chip bad');
    }
  }
  if(wrap) wrap.open=(!osOk || !!w.preflight.skipped);
  renderLiveness(w);
  if(btn) btn.disabled=false;
  syncPlanActionCta(w);
  updateStepCue();
}
function tierLabel(t){
  if(t==='A') return 'A 只读';
  if(t==='C') return 'C 锁死风险';
  if(t==='B') return 'B 可确认执行';
  return t||'-';
}
function collectOptionalSelection(){
  const box=$('planOptionalList');
  if(!box) return [];
  return Array.from(box.querySelectorAll('input[type=checkbox][data-opt-id]:checked')).map(el=>el.getAttribute('data-opt-id'));
}
async function syncPlanOptionsFromUi(){
  const selected=collectOptionalSelection().slice().sort();
  const cur=((lastWizard&&lastWizard.plan&&lastWizard.plan.selectedOptionalIds)||[]).slice().sort();
  const same=selected.length===cur.length && selected.every((id,i)=>id===cur[i]);
  if(same) return lastWizard;
  await api('/api/wizard/plan-options',{method:'POST',body:JSON.stringify({selectedOptionalIds:selected})});
  const st=await api('/api/wizard/state');
  lastWizard=st.wizard||st;
  renderPlan(lastWizard.plan);
  return lastWizard;
}
function renderPlan(plan){
  const hints=$('planHints');
  const optBox=$('planOptionalBox');
  const optList=$('planOptionalList');
  if(!plan){
    $('planBody').innerHTML='';
    $('planMeta').textContent='';
    if(hints){hints.textContent='';hints.className='plan-hints';}
    if(optBox) optBox.hidden=true;
    if(optList) optList.innerHTML='';
    $('btnConfirmPlan').disabled=true;
    $('btnExecute').disabled=true;
    syncPlanActionCta(lastWizard||{});
    updateStepCue();
    return;
  }
  $('planMeta').textContent=(plan.summary||'')+(plan.expired?' 【已过期】':'')+(plan.confirmToken?' · 已生成一次性确认令牌（不展示原文）':'')+(plan.expiresAt?(' · 过期 '+plan.expiresAt):'');
  const candidates=(plan.optionalCandidates||[]).filter(c=>!c.optionalNoteOnly);
  if(optBox&&optList){
    if(!candidates.length || plan.confirmed || ['await_confirm','executing','done'].includes((lastWizard&&lastWizard.stage)||'')){
      optBox.hidden=true;
    }else{
      optBox.hidden=false;
      const selected=new Set(plan.selectedOptionalIds||[]);
      optList.innerHTML=candidates.map(c=>{
        const blocked=!!c.blocked || String(c.status||'').startsWith('blocked_');
        const checked=selected.has(c.id)?' checked':'';
        const dis=blocked?' disabled':'';
        return '<label style="display:block;margin:4px 0"><input type="checkbox" data-opt-id="'+c.id+'"'+checked+dis+'> <b>'+(c.title||c.id)+'</b> <span class="muted">['+tierLabel(c.riskTier)+'] '+(c.reason||'')+'</span></label>';
      }).join('');
      optList.querySelectorAll('input[data-opt-id]').forEach(el=>{
        el.onchange=()=>{ syncPlanOptionsFromUi().catch(e=>setErr('err_plan',String(e.message||e))); };
      });
    }
  }
  $('planBody').innerHTML=(plan.items||[]).map(it=>`<tr><td><b>${it.title||it.id}</b><div class="muted">${it.reason||''}</div></td><td>${tierLabel(it.riskTier)}</td><td>${it.version||'-'}</td><td>${it.permission||(it.sudo?'sudo':'user')}</td><td>${it.impact||'-'}</td><td>${it.status||'pending'}</td></tr>`).join('');
  const bits=[];
  if(plan.stopReason) bits.push(plan.stopReason);
  if(plan.canAutoInstall===false) bits.push('自动安装不可用，「确认清单 / 执行安装」已禁用。不要盲点执行。');
  else if(plan.sudoRequired) bits.push('清单含需要 sudo 的系统包。本工具使用 sudo -n，没有权限会停止该项，不会强行改系统。');
  if((plan.warnings||[]).length) bits.push(plan.warnings[0]);
  if(lastWizard&&lastWizard.lastError) bits.push('上次错误：'+lastWizard.lastError);
  if(hints){
    hints.textContent=bits.join(' ');
    hints.className='plan-hints'+(plan.canAutoInstall===false||plan.stopReason||(lastWizard&&lastWizard.lastError)?' bad':'');
  }
  const st=(lastWizard&&lastWizard.stage)||'';
  const allow=plan.canAutoInstall!==false && !plan.expired;
  $('btnConfirmPlan').disabled=!allow || !(plan.confirmToken) || ['await_confirm','executing','done'].includes(st);
  $('btnExecute').disabled=!allow || st!=='await_confirm';
  syncPlanActionCta(lastWizard||{});
  updateStepCue();
}
function checkResultLabel(k,c){
  if(k==='localReadonlyTool' || (c&&(c.unverified||c.placeholder))) return {cls:'muted',text:'未验证'};
  if(k==='envHealth'){
    if(!c) return {cls:'muted',text:'未测'};
    if(c.level==='critical') return {cls:'bad',text:'告急'};
    if(c.level==='warn') return {cls:'muted',text:'有风险'};
    return {cls:c.ok?'ok':'bad',text:c.ok?'正常':'异常'};
  }
  if(k==='egressIp') return {cls:c&&c.ok?'ok':'muted',text:c&&c.ok?'已探测':'未探测'};
  if(k==='novncAccess') return {cls:(c&&c.unverified)?'muted':'ok',text:(c&&c.unverified)?'未安装':'说明已给'};
  if(k==='executionLocation') return {cls:c&&c.ok?'ok':'bad',text:c&&c.ok?'已记录':'未记录'};
  return {cls:c&&c.ok?'ok':'bad',text:c&&c.ok?'通过':'未通过'};
}
function renderSshHints(w){
  const h=w&&w.sshHints;
  if($('novncFwdCmd')&&h&&h.novncForward) $('novncFwdCmd').textContent=h.novncForward;
  if($('novncStartCmd')&&h&&h.startRemote) $('novncStartCmd').textContent=h.startRemote;
  if($('cloudcliFwdCmd')&&h&&h.cloudcliForward) $('cloudcliFwdCmd').textContent=h.cloudcliForward;
  if($('cloudcliStartCmd')&&h&&h.cloudcliStartRemote) $('cloudcliStartCmd').textContent=h.cloudcliStartRemote;
  if($('cloudcliFwdCmd')&&h&&h.cloudcliForward) $('cloudcliFwdCmd').textContent=h.cloudcliForward;
  if($('cloudcliStartCmd')&&h&&h.cloudcliStartRemote) $('cloudcliStartCmd').textContent=h.cloudcliStartRemote;
  const fw=w&&w.firewallPreview;
  if($('fwPreviewOut')&&fw&&fw.preview){
    $('fwPreviewOut').textContent=(fw.ok?'':'【预演未通过校验】\n')+(fw.preview||'')+(fw.note?('\n\n'+fw.note):'');
  }
}
function formatCheckDetail(k,c){
  if(k==='executionLocation'){
    if(typeof formatExecLocation==='function') return formatExecLocation(c&&c.detail);
    if(c&&c.detail&&typeof c.detail==='object'){
      const loc=c.detail;
      const parts=[];
      if(loc.model==='vps') parts.push('命令在 VPS 上执行');
      else if(loc.model) parts.push('执行位置：'+String(loc.model));
      if(loc.projectSource==='windows') parts.push('项目来源是 Windows 本机');
      else if(loc.projectSource) parts.push('项目来源：'+String(loc.projectSource));
      const plat=loc.platform||loc.engines;
      if(plat) parts.push('工作台环境：'+String(plat));
      return parts.join('；')||'已记录执行位置';
    }
  }
  if(c&&c.detail==null) return '';
  if(typeof (c&&c.detail)==='object') return JSON.stringify(c.detail);
  return String(c.detail||'');
}
function renderAuthCard(ev){
  const card=$('authResultCard');
  if(!card) return;
  const checks=(ev&&ev.checks)||{};
  const ready=(typeof evidenceReady==='function')?evidenceReady(ev):{ok:false};
  const auth=checks.authStatus;
  const interp=(typeof interpretClaudeAuthStatus==='function')
    ? interpretClaudeAuthStatus(auth&&(auth.detail!=null?auth.detail:auth.raw), auth&&auth.exitCode)
    : {ok:false,reason:'尚未验证',next:'在VPS的ubuntu环境完成官方授权，再重新验证',raw:auth&&auth.detail};
  const verdict=$('authVerdict');
  const reason=$('authReason');
  const btn=$('btnAuthAction');
  const raw=$('authRaw');
  card.hidden=false;
  if(btn){ btn.hidden=true; btn.disabled=true; }
  if(!ev){
    card.setAttribute('data-kind','need');
    if(verdict) verdict.textContent='尚未验证';
    if(reason) reason.textContent='请先在远程环境完成官方授权，再点底部「开始验证」。';
    if(raw) raw.textContent='（还没有验证输出）';
    return;
  }
  if(ready.ok){
    card.setAttribute('data-kind','ok');
    if(verdict) verdict.textContent='授权已确认';
    if(reason) reason.textContent='可点底部「下一步：进入完成」。这不代表 MCP 隧道或全部功能已就绪。';
  }else if(interp&&interp.ok===false){
    card.setAttribute('data-kind','bad');
    if(verdict) verdict.textContent='授权未完成';
    if(reason) reason.textContent=interp.next||'在远程环境完成官方授权后，再点底部开始验证';
  }else{
    card.setAttribute('data-kind','bad');
    if(verdict) verdict.textContent='验证未齐';
    if(reason) reason.textContent='还缺：'+((ready.missing||[]).join('、')||'必要检查')+'。请点底部重新验证。';
  }
  if(raw) raw.textContent=String((auth&&(auth.detail||auth.raw))||'（无原始输出）');
}
function renderEvidence(ev){
  const checks=(ev&&ev.checks)||{};
  const labels={cliRunnable:'CLI 可运行',authStatus:'授权状态',tmuxAttachable:'tmux',reverseLoopbackLocal:'本机 MCP',reverseLoopbackViaVps:'VPS 隧道',localReadonlyTool:'本地只读工具',executionLocation:'执行位置'};
  if($('evBody')){
    $('evBody').innerHTML=Object.keys(labels).map(k=>{
      const c=checks[k]||{ok:false,detail:'未测',location:'-'};
      const lab=checkResultLabel(k,c);
      const detail=formatCheckDetail(k,c).slice(0,240);
      return `<tr><td>${labels[k]}</td><td class="${lab.cls}">${lab.text}</td><td>${c.location||'-'}</td><td class="mono">${detail}</td></tr>`;
    }).join('');
  }
  renderAuthCard(ev);
  const authOut=$('authOut');
  if(authOut) authOut.hidden=true;
  const ready=(typeof evidenceReady==='function')?evidenceReady(ev):{ok:false};
  if($('btnToDone')) $('btnToDone').disabled=!ready.ok;
  syncPlanActionCta(lastWizard||{});
  updateStepCue();
}
function setErr(id,m){ const el=$(id); if(!el) return; el.textContent=m||''; if(el.hasAttribute('hidden')||id==='err_finish') el.hidden=!m; }
function applyConnectionDraft(w){
  if(!(w&&w.connection)) return;
  const c=w.connection;
  if(c.host!=null && $('host')) $('host').value=c.host;
  if(c.port!=null && $('port')) $('port').value=String(c.port);
  if(c.user!=null && $('user')) $('user').value=c.user;
  if(c.authMethod) applyAuthPick(c.authMethod);
  if(c.identityFile!=null && $('identityFile')) $('identityFile').value=c.identityFile||'';
  if(c.configAlias!=null && $('configAlias')){
    const sel=$('configAlias');
    const want=c.configAlias||'';
    if([].some.call(sel.options,function(o){return o.value===want;})) sel.value=want;
  }
  if($('savePasswordToDisk')) $('savePasswordToDisk').checked=!!(c.savePasswordToDisk||c.persistDisk);
  const hint=$('pwSavedHint');
  if(hint){
    const kept=!!(c.hasPassword||c.hasSecret);
    hint.hidden=!kept;
    if(kept){
      hint.textContent=c.persistDisk||c.savePasswordToDisk
        ? '已记住密码（落盘）：留空则继续使用；改密码请重新输入。'
        : '本次进程已记住密码：留空则继续使用；关掉软件后需重填（未勾选落盘）。';
    }
  }
  if($('sshPassword') && (c.hasPassword||c.hasSecret) && !$('sshPassword').value){
    $('sshPassword').placeholder='已记住，留空沿用';
  }
}
let _routeSaveTimer=null;
let _connectSaveTimer=null;
let _routeSaveSeq=0;
let _connectSaveSeq=0;
async function autosaveRouteChoices(){
  if(wizardBusy.isOn()) return;
  const picked=collectRouteChoices();
  if(!picked.route) return;
  const seq=++_routeSaveSeq;
  try{
    const out=await api('/api/wizard/set-route',{method:'POST',body:JSON.stringify({route:picked.route,choices:picked.choices,soft:true})});
    if(seq!==_routeSaveSeq) return;
    // 静默合并状态，不重绘表单，避免勾选/下拉时界面闪烁
    if(out&&out.state){
      lastWizard=Object.assign({}, lastWizard||{}, {
        route:out.state.route,
        routeChoices:out.state.routeChoices,
        routeMeta:out.state.routeMeta,
        execLocation:out.state.execLocation,
        steps:out.state.steps
      });
    }
  }catch(e){
    try{ console.warn('[takt] route autosave failed', e&&e.message||e); }catch(_e){}
  }
}
function scheduleRouteAutosave(){
  clearTimeout(_routeSaveTimer);
  _routeSaveTimer=setTimeout(function(){ autosaveRouteChoices(); }, 450);
}
async function autosaveConnectionDraft(){
  if(wizardBusy.isOn()) return;
  if((lastWizard&&lastWizard.route)==='local') return;
  const method=$('authMethod')&&$('authMethod').value;
  const body={
    host:($('host')&&$('host').value||'').trim(),
    port:Number(($('port')&&$('port').value)||22),
    user:($('user')&&$('user').value||'').trim(),
    authMethod:method||'password',
    identityFile:($('identityFile')&&$('identityFile').value||'').trim()||undefined,
    configAlias:($('configAlias')&&$('configAlias').value)||undefined,
    savePasswordToDisk:!!($('savePasswordToDisk')&&$('savePasswordToDisk').checked)
  };
  if(method==='password'&&$('sshPassword')&&$('sshPassword').value) body.password=$('sshPassword').value;
  if(method==='identityFile'&&$('keyPassphrase')&&$('keyPassphrase').value) body.passphrase=$('keyPassphrase').value;
  if(!body.host && !body.user && !body.identityFile && !body.configAlias) return;
  const seq=++_connectSaveSeq;
  try{
    const out=await api('/api/wizard/connection-draft',{method:'POST',body:JSON.stringify(body)});
    if(seq!==_connectSaveSeq) return;
    if(out&&out.state&&out.state.connection){
      lastWizard=Object.assign({}, lastWizard||{}, { connection: out.state.connection });
      applyConnectionDraft(lastWizard);
    }
  }catch(e){
    try{ console.warn('[takt] connection autosave failed', e&&e.message||e); }catch(_e){}
  }
}
function scheduleConnectAutosave(){
  clearTimeout(_connectSaveTimer);
  _connectSaveTimer=setTimeout(function(){ autosaveConnectionDraft(); }, 500);
}
async function refresh(opts){
  if(wizardBusy.isOn() && !(opts&&opts.force)) return;
  try{
    const j=await api('/api/wizard/state'); const w=j.wizard||{}; lastWizard=w;
    hideBoot();
    applyConnectionDraft(w);
    renderFingerprint(w);
    renderPreflight(w);
    renderPlan(w.plan); renderEvidence(w.evidence);
    renderProbe(w.lastProbe||null);
    renderSshHints(w);
    $('runLog').textContent=(w.runLog||[]).slice(-80).join('\n')||'（无）';
    const auto=stageToStep(w.stage,w);
    if(!window.__taktWizardBooted){
      window.__taktWizardBooted=true;
      if(window.__taktFreshBoot) showStep('route',w);
      else showStep(auto,w);
    }else if(canEnter(uiStep,w)){
      showStep(uiStep,w);
    }else{
      showStep(auto,w);
    }
    if(wizardBusy.isOn()) applyBusyChrome();
  }catch(e){
    if (typeof taktShowBoot === 'function') {
      taktShowBoot('无法读取向导状态：'+(e&&e.message||e)+'。第 1 步表单仍可见。可刷新本页，或关闭窗口后打开 TAKT-Windows-layout.exe。');
    }
    showStep('route', lastWizard||{});
  }
}
function wire(){
  if(!$('btnStart') && !$('btnSetRoute')) return;

  function syncRoutePreferenceLocks(){
    const route=(document.querySelector('input[name=routePick]:checked')||{}).value||'';
    const remote=route!=='local';
    ['choiceAutoApt','choiceGit','choiceLiveness','choiceNovnc','choiceBbr','choiceZhLocale','choiceTimezone','choiceTimezoneValue','choiceCloudCliRemote'].forEach(function(cid){
      const el=$(cid); if(!el||!el.closest) return;
      const row=el.closest('.pref-check')||el.closest('.pref-line')||el.closest('label');
      if(row) row.style.opacity=remote?'':'0.45';
      el.disabled=!remote;
    });
    if($('choiceCloudCliLocal')) $('choiceCloudCliLocal').disabled=remote;
    syncRouteCardStyles();
    updateStepCue();
    updateRouteCapabilityPreview();
  }
  document.querySelectorAll('input[name=routePick]').forEach(function(el){
    el.addEventListener('change', function(){
      syncRoutePreferenceLocks();
      syncSkipInstallButtons(lastWizard||{});
      STEPS=stepsForWizard(Object.assign({}, lastWizard||{}, {route:el.value}));
      renderRail(Object.assign({}, lastWizard||{}, {route:el.value}));
      scheduleRouteAutosave();
    });
  });
  document.querySelectorAll('.route-card').forEach(function(card){
    card.addEventListener('click', function(){
      const input=card.querySelector('input[type=radio]');
      if(input && !input.checked){ input.checked=true; input.dispatchEvent(new Event('change')); }
    });
  });
  document.querySelectorAll('input[name=projectSourcePick]').forEach(function(el){
    el.addEventListener('change', function(){ syncProjectSourceFromPick(); scheduleRouteAutosave(); });
  });
  [
    'choiceInstallNodeClaude','choiceSkipInstall','choiceCloudCliLocal','choiceAutoApt','choiceGit','choiceLiveness',
    'choiceAptPrep','choiceWorkUser','choiceXfceXrdp','choiceChrome','choiceFcitx5','choiceWebdav',
    'choiceWorkUsername','choiceWorkHostname',
    'choiceNovnc','choiceZhLocale','choiceTimezone','choiceTimezoneValue','choiceCloudCliRemote','choiceBbr'
  ].forEach(function(id){
    const el=$(id); if(!el) return;
    el.addEventListener('change', scheduleRouteAutosave);
    if(el.tagName==='SELECT') el.addEventListener('input', scheduleRouteAutosave);
  });
  document.querySelectorAll('input[name=authPick]').forEach(function(el){
    el.addEventListener('change', function(){ syncAuthFromPick(); scheduleConnectAutosave(); });
  });
  document.querySelectorAll('#projectSourceCards .choice, #authMethodCards .choice').forEach(function(card){
    card.addEventListener('click', function(){
      const input=card.querySelector('input[type=radio]');
      if(input && !input.checked){ input.checked=true; input.dispatchEvent(new Event('change')); }
    });
  });
  ['host','port','user','sshPassword','identityFile','keyPassphrase','configAlias','savePasswordToDisk'].forEach(function(id){
    const el=$(id); if(!el) return;
    el.addEventListener('change', scheduleConnectAutosave);
    el.addEventListener('input', scheduleConnectAutosave);
  });
  document.addEventListener('click', function(e){
    const tip=e.target&&e.target.closest&&e.target.closest('.tip');
    if(!tip) return;
    e.preventDefault();
    e.stopPropagation();
    tip.focus();
  }, true);
  try{
    const q=new URLSearchParams(location.search||'');
    const welcomeRoute=q.get('route');
    if(q.get('from')==='welcome' && welcomeRoute && ['local','vm','vps'].indexOf(welcomeRoute)>=0){
      document.querySelectorAll('input[name=routePick]').forEach(function(el){ el.checked=el.value===welcomeRoute; });
      syncRouteCardStyles();
    }
    applyReadyModeFromUrl();
  }catch(e){}
  syncProjectSourceFromPick();
  syncAuthFromPick();
  syncRoutePreferenceLocks();
  syncSkipInstallButtons(lastWizard||{});
  STEPS=stepsForWizard(lastWizard||{});
  renderRail(lastWizard||{});
  if($('btnSetRoute')){
    $('btnSetRoute').onclick=async()=>{
      if(wizardBusy.isOn()) return;
      const picked=collectRouteChoices();
      if(!picked.route){ setErr('err_route','请先选择本机、虚拟机或 VPS'); return; }
      await runBusy('set-route','正在保存路线与偏好…', async function(gen){
        try{
          setErr('err_route','');
          const out=await api('/api/wizard/set-route',{method:'POST',body:JSON.stringify(picked)});
          if(wizardBusy.stale(gen)) return;
          const w=(out&&out.state)||{};
          lastWizard=w;
          uiStep=w.route==='local'?'preflight':'connect';
          await refresh({force:true});
          // Explicit panel switch — do not leave route UI visible after continue.
          if(!wizardBusy.stale(gen)) showStep(uiStep, lastWizard||w);
        }catch(e){
          if(wizardBusy.stale(gen)) return;
          setStepError('err_route',e);
          await refresh({force:true});
        }
      });
    };
  }
  if($('btnBackRoute')) $('btnBackRoute').onclick=()=>{ if(wizardBusy.isOn()) return; showStep('route', lastWizard||{}); };

  if($('btnGoHome')) $('btnGoHome').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    // Already finished once — just reopen workbench in the OS browser.
    if($('btnGoHome').dataset.finished==='1'){
      await openWorkbenchAfterFinish();
      return;
    }
    setErr('err_finish','');
    let finishedOk=false;
    try{
      await runBusy('finish','正在把服务器连接写入工作台…', async function(gen){
        const out=await api('/api/wizard/finish',{method:'POST',body:JSON.stringify({force:true})});
        if(wizardBusy.stale(gen)) return;
        if(!(out&&out.ok&&out.node&&out.node.sshHost)){
          throw new Error((out&&out.error)||'未能启用工作台节点');
        }
        // Confirm workbench can see the node before leaving the wizard.
        try{
          const nj=await api('/api/nodes');
          const list=(nj&&nj.nodes)||[];
          const ready=list.some(function(n){ return n&&n.enabled&&String(n.sshHost||'').trim(); });
          if(!ready) throw new Error('节点已写入但工作台尚未读到，请刷新后再进工作台');
        }catch(e2){
          if(e2&&e2.message&&/尚未读到/.test(e2.message)) throw e2;
        }
        finishedOk=true;
      });
    }catch(e){
      setStepError('err_finish',e);
      return;
    }
    if(finishedOk) await openWorkbenchAfterFinish();
  };

  if($('btnPrepRefresh')) $('btnPrepRefresh').onclick=()=>loadPrep();
  if($('btnRetryConnect')) $('btnRetryConnect').onclick=()=>{ hideFail(); setErr('err_connect',''); showStep('connect', lastWizard||{}); };
  loadPrep();

  if($('authMethod')) $('authMethod').onchange=()=>syncAuthHelp();
  syncAuthHelp();
  loadConfigHosts();
  updateCancelVisibility(lastWizard||{});
  $('btnRefresh').onclick=()=>{ if(wizardBusy.isOn()) return; refresh(); };
  $('btnCancel').onclick=async()=>{
    if(wizardBusy.isOn()&&wizardBusy.get().op==='cancel') return;
    if(!confirm('取消当前进行中的步骤？这只会发出取消请求：后台已开始的当前写入项会先安全结束，不会因为这次点击就假装已经停掉。不会删除已填的地址草稿。')) return;
    if(wizardBusy.isOn()){
      try{
        await api('/api/wizard/cancel',{method:'POST',body:'{}'});
        const lab=$('wizardBusyLabel');
        if(lab) lab.textContent='已发出取消请求。正在等待当前步骤安全结束，不会假装已经停掉。';
      }catch(e){
        setStepError('err_connect',e);
      }
      return;
    }
    await runBusy('cancel','正在请求取消。后台当前步骤可能会先安全结束，不会因为这次点击就立刻停止。', async function(gen){
      try{
        await api('/api/wizard/cancel',{method:'POST',body:'{}'});
        if(wizardBusy.stale(gen)) return;
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_connect',e);
        await refresh({force:true});
      }
    });
  };
  if($('btnTestConnect')) $('btnTestConnect').onclick=()=>runTestConnect(false);
  $('btnStart').onclick=async()=>{
    const w=lastWizard||{};
    const nextAction=($('btnStart')&&$('btnStart').getAttribute('data-next-action'))||'';
    if(nextAction==='continue' || (w.fingerprint&&w.fingerprint.confirmed)){
      showStep('preflight', w);
      return;
    }
    if(nextAction==='fingerprint' || (w.fingerprint && w.fingerprint.sha256)){
      showStep('fingerprint', w);
      return;
    }
    await runTestConnect(true);
  };
  $('btnCopyFpCmd')&&($('btnCopyFpCmd').onclick=()=>copyFpCommand());
  $('btnCopyAuthCmd')&&($('btnCopyAuthCmd').onclick=()=>copyCommand('authCmd','authCmdCopyStatus','命令已复制。请粘贴到服务器里运行，不要在 Windows 上运行。'));
  $('btnCopyAuthLogin')&&($('btnCopyAuthLogin').onclick=()=>copyCommand('authLoginCmd','authCmdCopyStatus','登录命令已复制。请粘贴到服务器里运行，不要在 Windows 上运行。'));

  async function continueAfterFingerprint(gen){
    if(wizardBusy.stale(gen)) return;
    await refresh({force:true});
    if(wizardBusy.stale(gen)) return;
    if(isReadySkipMode(lastWizard||{})){
      const out=await api('/api/wizard/skip-install',{method:'POST',body:'{}'});
      if(wizardBusy.stale(gen)) return;
      lastWizard=(out&&out.state)||lastWizard;
      uiStep='auth';
      await refresh({force:true});
      if(!wizardBusy.stale(gen)) showStep('auth', lastWizard||{});
      return;
    }
    uiStep='preflight';
    showStep('preflight', lastWizard||{});
  }
  $('btnConfirmFp').onclick=async()=>{
    const ready=isReadySkipMode(lastWizard||{});
    if(ready && !confirm('已勾选「环境已就绪」。确认指纹后将跳过安装，直接进入授权验证。确定？')) return;
    await runBusy('confirm-fingerprint', ready?'正在确认指纹并跳过安装…':'正在确认主机指纹…', async function(gen){
      try{
        setErr('err_fp','');
        const sha=lastWizard&&lastWizard.fingerprint&&lastWizard.fingerprint.sha256;
        await api('/api/wizard/confirm-fingerprint',{method:'POST',body:JSON.stringify({sha256:sha})});
        await continueAfterFingerprint(gen);
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_fp',e);
        await refresh({force:true});
      }
    });
  };
  if($('btnSkipFp')) $('btnSkipFp').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    if(!lastWizard||!lastWizard.fingerprint||!lastWizard.fingerprint.sha256){
      setErr('err_fp','还没有扫描到主机指纹，不能跳过。请先回到连接步骤点「测试连接」。');
      return;
    }
    const ready=isReadySkipMode(lastWizard||{});
    if(!confirm(ready
      ? '跳过指纹核对，并跳过安装，直接验证授权？\n\n若地址填错可能连到别人的机器。确定？'
      : '跳过控制台核对？\n\n将直接信任本机扫描到的主机指纹并继续。若服务器地址填错，可能连到别人的机器。\n\n确定跳过？')) return;
    await runBusy('skip-fingerprint', ready?'正在跳过指纹与安装…':'正在跳过指纹核对…', async function(gen){
      try{
        setErr('err_fp','');
        await api('/api/wizard/skip-fingerprint',{method:'POST',body:'{}'});
        await continueAfterFingerprint(gen);
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_fp',e);
        await refresh({force:true});
      }
    });
  };
  if($('btnSkipInstallFp')) $('btnSkipInstallFp').onclick=()=>runSkipInstallToVerify();
  if($('btnSkipInstallPre')) $('btnSkipInstallPre').onclick=()=>runSkipInstallToVerify();
  if($('btnSkipInstallPlan')) $('btnSkipInstallPlan').onclick=()=>runSkipInstallToVerify();
  if($('choiceSkipInstall')){
    $('choiceSkipInstall').addEventListener('change', function(){
      if($('choiceSkipInstall').checked){
        window.__taktReadyModePreferred=true;
        if($('choiceInstallNodeClaude')) $('choiceInstallNodeClaude').checked=false;
      }else{
        window.__taktReadyModePreferred=false;
      }
      syncSkipInstallButtons(lastWizard||{});
      STEPS=stepsForWizard(lastWizard||{});
      renderRail(lastWizard||{});
      updateRouteCapabilityPreview();
      scheduleRouteAutosave();
    });
  }
  $('btnRejectFp').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    await runBusy('reset','正在复位向导（不会删除你已填的地址草稿）…', async function(gen){
      try{
        await api('/api/wizard/reset',{method:'POST',body:JSON.stringify({confirm:true})});
        if(wizardBusy.stale(gen)) return;
        uiStep='connect';
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_fp',e);
      }
    });
  };
  $('btnPreflight').onclick=async()=>{
    await runBusy('preflight','正在做只读环境预检。这可能需要几秒到一两分钟，请稍候。', async function(gen){
      try{
        setErr('err_pre','');
        await api('/api/wizard/preflight',{method:'POST',body:'{}'});
        if(wizardBusy.stale(gen)) return;
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        await refresh({force:true});
        setStepError('err_pre',e);
      }
    });
  };
  if($('btnSkipPre')) $('btnSkipPre').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    if(!confirm('跳过环境检查？\n\n将直接生成变更清单，但可能不准。执行安装前请自行确认服务器状态。\n\n确定跳过？')) return;
    await runBusy('skip-preflight','正在跳过环境检查…', async function(gen){
      try{
        setErr('err_pre','');
        await api('/api/wizard/skip-preflight',{method:'POST',body:'{}'});
        if(wizardBusy.stale(gen)) return;
        uiStep='plan';
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_pre',e);
        await refresh({force:true});
      }
    });
  };
  $('btnToPlan').onclick=()=>{ if(wizardBusy.isOn()) return; if(!canEnter('plan',lastWizard||{})){alert('请先完成预检，或点「跳过检查，先看清单」');return;} showStep('plan',lastWizard||{}); };
  $('btnConfirmPlan').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    try{
      setErr('err_plan','');
      await syncPlanOptionsFromUi();
      const token=lastWizard&&lastWizard.plan&&lastWizard.plan.confirmToken;
      if(!token) throw new Error('无确认令牌');
      if(!confirm('确认变更清单？\n'+(lastWizard.plan.summary||'')+'\n\n将使用一次性确认令牌（不展示原文）。')) return;
    }catch(e){ setStepError('err_plan',e); return; }
    await runBusy('confirm-plan','正在确认变更清单…', async function(gen){
      try{
        const token=lastWizard&&lastWizard.plan&&lastWizard.plan.confirmToken;
        await api('/api/wizard/confirm-plan',{method:'POST',body:JSON.stringify({confirmToken:token})});
        if(wizardBusy.stale(gen)) return;
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_plan',e);
        await refresh({force:true});
      }
    });
  };
  $('btnExecute').onclick=async()=>{
    if(wizardBusy.isOn()) return;
    try{
      setErr('err_plan','');
      if((lastWizard&&lastWizard.stage)!=='await_confirm') throw new Error('请先确认清单');
    }catch(e){ setStepError('err_plan',e); return; }
    await runBusy('execute','正在按已确认计划执行安装。这可能需要几分钟。若取消，当前正在写入的一项会先安全结束，不会假装已经立即停止。', async function(gen){
      try{
        await api('/api/wizard/execute',{method:'POST',body:'{}'});
        if(wizardBusy.stale(gen)) return;
        uiStep='auth';
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_plan',e);
        await refresh({force:true});
      }
    });
  };
  async function runVerify(){
    await runBusy('verify','正在收集只读验证结果，请稍候…', async function(gen){
      try{
        await api('/api/wizard/verify',{method:'POST',body:'{}'});
        if(wizardBusy.stale(gen)) return;
        await refresh({force:true});
      }catch(e){
        if(wizardBusy.stale(gen)) return;
        setStepError('err_auth',e);
        await refresh({force:true});
      }
    });
  }
  $('btnWaitAuth').onclick=()=>runVerify();
  $('btnVerify').onclick=()=>runVerify();
  function guardedShow(id){ return function(){ if(wizardBusy.isOn()) return; showStep(id,lastWizard||{}); }; }
  $('btnToDone').onclick=function(){
    if(wizardBusy.isOn()) return;
    const w=lastWizard||{};
    const allowed=(typeof canEnterDone==='function')?canEnterDone(w):(typeof evidenceReady==='function'&&evidenceReady(w.evidence).ok);
    if(!allowed){
      setStepError('err_auth', new Error('授权未完成，不能进入完成。在VPS的ubuntu环境完成官方授权，再重新验证'));
      return;
    }
    showStep('done', w);
  };
  $('btnBackConnect').onclick=guardedShow('connect');
  if($('btnBackFp')){
    $('btnBackFp').onclick=function(){
      if(wizardBusy.isOn()) return;
      const w=lastWizard||{};
      if(w.route==='local') showStep('route', w);
      else showStep('fingerprint', w);
    };
  }
  $('btnBackPre').onclick=guardedShow('preflight');
  if($('btnFwPreview')){
    $('btnFwPreview').onclick=async()=>{
      if(wizardBusy.isOn()) return;
      try{
        setErr('err_plan','');
        const adminNet=($('fwAdminNet')&&$('fwAdminNet').value||'').trim();
        const sshPort=Number(($('fwSshPort')&&$('fwSshPort').value)||22);
        await api('/api/wizard/firewall-preview',{method:'POST',body:JSON.stringify({adminNet,sshPort})});
        await refresh({force:true});
      }catch(e){ setStepError('err_plan',e); }
    };
  }
  if($('btnCopyNovncFwd')){
    $('btnCopyNovncFwd').onclick=async()=>{
      const t=($('novncFwdCmd')&&$('novncFwdCmd').textContent)||'';
      try{
        await navigator.clipboard.writeText(t);
        const s=$('novncFwdCopyStatus'); if(s){ s.hidden=false; s.textContent='已复制'; }
      }catch(e){
        const s=$('novncFwdCopyStatus'); if(s){ s.hidden=false; s.textContent='复制失败，请手动选中命令'; }
      }
    };
  }
  if($('btnCopyCloudcliFwd')){
    $('btnCopyCloudcliFwd').onclick=async()=>{
      const t=($('cloudcliFwdCmd')&&$('cloudcliFwdCmd').textContent)||'';
      try{
        await navigator.clipboard.writeText(t);
        const s=$('cloudcliFwdCopyStatus'); if(s){ s.hidden=false; s.textContent='已复制'; }
      }catch(e){
        const s=$('cloudcliFwdCopyStatus'); if(s){ s.hidden=false; s.textContent='复制失败，请手动选中命令'; }
      }
    };
  }

  document.addEventListener('submit', function(e){
    if(wizardBusy.isOn()){ e.preventDefault(); e.stopPropagation(); }
  }, true);
  document.addEventListener('keydown', function(e){
    if(e.key!=='Enter') return;
    const tgt=e.target;
    if(!tgt||!tgt.closest) return;
    if(tgt.closest('#logDrawer,#runLog')) return;
    if(tgt.tagName==='TEXTAREA') return;
    if(tgt.closest('#p_connect')||tgt.closest('form')||(tgt.tagName==='INPUT'||tgt.tagName==='SELECT')){
      e.preventDefault();
      if(wizardBusy.isOn()) return;
      if(uiStep==='connect'&&$('btnStart')) $('btnStart').click();
    }
  }, true);
  window.addEventListener('beforeunload', function(e){
    if(!wizardBusy.isOn()) return;
    e.preventDefault();
    e.returnValue='向导正在进行，离开或刷新可能中断当前等待界面；后台已发出的步骤不一定会立刻停止。';
  });
}
wire();
(async function bootWizard(){
  const q=new URLSearchParams(location.search||'');
  try{
    if(q.get('fresh')==='1'){
      window.__taktFreshBoot=true;
      try{
        await api('/api/wizard/reset',{method:'POST',body:JSON.stringify({confirm:true})});
      }catch(_){}
      ['host','user','sshPassword','identityFile','keyPassphrase'].forEach(function(id){
        const el=$(id); if(el) el.value='';
      });
      if($('port')) $('port').value='22';
      const welcomeRoute=q.get('route');
      const bootRoute=(welcomeRoute==='local'||welcomeRoute==='vm'||welcomeRoute==='vps')?welcomeRoute:'vps';
      document.querySelectorAll('input[name=routePick]').forEach(function(el){ el.checked=el.value===bootRoute; });
      document.querySelectorAll('input[name=projectSourcePick]').forEach(function(el){ el.checked=el.value==='windows'; });
      applyReadyModeFromUrl();
      if(typeof syncRouteCardStyles==='function') syncRouteCardStyles();
      if(typeof syncProjectSourceFromPick==='function') syncProjectSourceFromPick();
      if(typeof syncAuthFromPick==='function') syncAuthFromPick();
      if(typeof syncSkipInstallButtons==='function') syncSkipInstallButtons({});
    }
  }catch(_){}
  showStep('route',{});
  await refresh({force:true});
  applyReadyModeFromUrl();
  if(window.__taktFreshBoot){
    showStep('route', lastWizard||{});
    // mode=ready：把勾选立刻软写入状态，侧栏立刻变短，避免只勾了 UI、点连接时丢偏好
    if(wantSkipInstallSteps(lastWizard||{}) && typeof autosaveRouteChoices==='function'){
      try{ await autosaveRouteChoices(); }catch(_e){}
      STEPS=stepsForWizard(lastWizard||{});
      renderRail(lastWizard||{});
      syncSkipInstallButtons(lastWizard||{});
    }
  } else if(q.get('need')==='connect' || q.get('from')==='workbench'){
    // Workbench "去配置 VPS": heal bind if wizard already done; else connect step (never fake-done).
    const w=lastWizard||{};
    let hasReadyNode=false;
    try{
      const nj=await api('/api/nodes');
      const list=(nj&&nj.nodes)||[];
      hasReadyNode=list.some(function(n){ return n&&n.enabled&&String(n.sshHost||'').trim(); });
    }catch(_e){}
    if(hasReadyNode){
      openWorkbenchAfterFinish();
      return;
    }
    if((w.stage==='done'||w.stage==='verify') && w.connection && w.connection.host && w.connection.host!=='local'){
      try{
        const fin=await api('/api/wizard/finish',{method:'POST',body:JSON.stringify({force:true})});
        if(fin&&fin.ok&&fin.node&&fin.node.sshHost){
          openWorkbenchAfterFinish();
          return;
        }
      }catch(_e){}
    }
    if(w.route==='local') showStep('route', w);
    else if(w.route==='vm'||w.route==='vps') showStep('connect', w);
    else showStep('route', w);
  }
})();
