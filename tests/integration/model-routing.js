'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');

const { HOST_ROOT, PLUGIN_ROOT, requirePlugin, pluginPublic } = require('./_plugin-path');
const root = HOST_ROOT;
const modelRouting = requirePlugin('server/model-routing-engine');
const acpProxy = require('../../server/acp-stdio-proxy');
const privacyShield = require('../../mcp-server/privacy-shield');

function createTempOpts() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mr-test-'));
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return {
    base,
    dataDir,
    storePath: path.join(dataDir, 'aionui-team-roles.json'),
    telemetryPath: path.join(dataDir, 'model-routing-telemetry.json'),
    runtimePath: path.join(dataDir, 'model-routing-runtime.json'),
    limitsSnapshotPath: path.join(dataDir, 'ai-limits-snapshot.json'),
  };
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function httpRequest(port, method, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (opts.body !== undefined) {
      req.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body));
    }
    req.end();
  });
}

async function waitPort(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await new Promise((resolve, reject) => {
        const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(); });
        s.on('error', reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error(`Port ${port} not ready within ${timeoutMs}ms`);
}

function testConfigNormalizationAndRedline() {
  const engineTxt = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'model-routing-engine.js'), 'utf8');
  const banned = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'Godot', '美术', '数值'];
  for (const w of banned) {
    assert.equal(engineTxt.toLowerCase().includes(w.toLowerCase()), false, `model-routing-engine.js must not contain ${w}`);
  }

  const def = modelRouting.defaultModelRoutingConfig();
  assert.equal(def.enabled, true);
  assert.equal(def.autoTuneMode, 'auto');
  assert.equal(def.tiers.flagship.claude.model, 'fable');
  assert.equal(def.tiers.standard.antigravity.model, 'gemini-helium-high');
  assert.equal(def.tiers.light.antigravity.model, 'gemini-helium-medium');
  assert.equal(def.domains.aesthetic_review.locked, true);
  assert.equal(def.domains.aesthetic_review.aestheticFloor, true);
  assert.equal(def.domains.visual_3d.noAutoDowngrade, true);
  assert.equal(def.domains.visual_3d.aestheticFloor, true);

  const clamped = modelRouting.normalizeModelRoutingConfig({
    lowQuotaThresholdPct: 2,
    fableReservePct: 99,
    domains: {
      aesthetic_review: { tier: 'light', minTier: 'light', maxTier: 'flagship', locked: true },
    },
  });
  assert.equal(clamped.lowQuotaThresholdPct, 5);
  assert.equal(clamped.fableReservePct, 60);
  console.log('config normalization + redline: ok');
}

function testHintsAndVerdicts() {
  const h1 = modelRouting.parseTaskRoutingHints('[领域:审美定调] [档位:旗舰] [模型:fable] [强度:high] 请审核心主视图排版');
  assert.equal(h1.explicitDomain, 'aesthetic_review');
  assert.equal(h1.explicitTier, 'flagship');
  assert.equal(h1.explicitModel, 'fable');
  assert.equal(h1.explicitEffort, 'high');

  const h2 = modelRouting.parseTaskRoutingHints('排查一下 shader 与 3D 场景光照材质表现');
  assert.equal(h2.inferredDomain, 'visual_3d');

  const h3 = modelRouting.parseTaskRoutingHints('批量导出配表数据并跑自动化测试脚本');
  assert.equal(h3.inferredDomain, 'data_test_docs');

  const h4 = modelRouting.parseTaskRoutingHints('做一次严谨逻辑与边界检查');
  assert.equal(h4.inferredDomain, 'local_claude_logic');

  const hStrip = modelRouting.parseTaskRoutingHints('【工作区协同约束】\n- 严禁触碰核心架构与存档防刷\n\n【本单红线】\n- 不要动核心状态机\n\n做一次文档更新');
  assert.equal(hStrip.inferredDomain, 'data_test_docs', 'policy/redline blocks must be stripped before keyword matching');

  const hLight = modelRouting.parseTaskRoutingHints('【轻单·3项】小改一下存档防刷提示文案');
  assert.equal(hLight.inferredDomain, 'data_test_docs', '【轻单·3项】 must win before heavy arch_core keywords');

  const hNeg = modelRouting.parseTaskRoutingHints('只改 README 文档更新，不要动核心架构，不碰核心状态机');
  assert.equal(hNeg.inferredDomain, 'data_test_docs', 'negated arch_core mentions must be ignored');

  const hNegOnly = modelRouting.parseTaskRoutingHints('调整按钮间距，不要动核心架构');
  assert.equal(hNegOnly.inferredDomain, '', 'pure negated arch_core mention must not infer arch_core');

  const hNegColon = modelRouting.parseTaskRoutingHints('严禁触碰：核心架构，仅改文档更新');
  assert.equal(hNegColon.inferredDomain, 'data_test_docs', 'negated keyword with colon must be ignored');

  const hVisCase = modelRouting.parseTaskRoutingHints('检查 Shader 与 RENDER_PREVIEW 输出表现');
  assert.equal(hVisCase.inferredDomain, 'visual_3d', 'visual_3d keywords must match case-insensitively');

  const hMultiTag = modelRouting.parseTaskRoutingHints('【功能：未知标签】 【功能：审美定调】 查看界面排版');
  assert.equal(hMultiTag.explicitDomain, 'aesthetic_review', 'domain tag scan must skip unknown tags and pick first recognized');

  assert.equal(modelRouting.detectVerdictHint('[通过] 验收无误'), 'ok');
  assert.equal(modelRouting.detectVerdictHint('【视觉不过】光影层次扁平，请重做'), 'aesthetic_reject');
  assert.equal(modelRouting.detectVerdictHint('[打回返工] 接口漏了空值判断'), 'retry');
  assert.equal(modelRouting.detectVerdictHint('【请求升级】连续两轮未定位根因'), 'escalated');
  console.log('hints and verdict detection: ok');
}

function testFourPoolResolveRoute() {
  const cfg = modelRouting.defaultModelRoutingConfig();

  // 1. 审美定调锁死 Fable 5.2（>=10%），仅 <10% 急救平滑降至 Opus
  const aesOk = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'aesthetic_review',
    quota: { available: true, vpsFablePct: 12, vpsGeneralPct: 5, localGeminiPct: 10, localClaudePct: 10 },
  });
  assert.equal(aesOk.model, 'fable');
  assert.equal(aesOk.effort, 'high');
  assert.equal(aesOk.pool, 'vps_fable');

  const aesEmergency = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'aesthetic_review',
    quota: { available: true, vpsFablePct: 8, vpsGeneralPct: 90, localGeminiPct: 80, localClaudePct: 80 },
  });
  assert.equal(aesEmergency.model, 'opus');
  assert.equal(aesEmergency.effort, 'high');
  assert.equal(aesEmergency.downgradedByQuota, true);

  // 2. 核心架构默认走 Fable 专池：通用池低(10%)但 Fable 专池足(80%)时，不倒灌 Opus
  const archFableKeep = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'arch_core',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 10, localGeminiPct: 80, localClaudePct: 80 },
  });
  assert.equal(archFableKeep.model, 'fable');
  assert.equal(archFableKeep.downgradedByQuota, false);

  // Fable 专池 <15% 时为审美保底预留，将核心架构切到 Opus 高
  const archReserveFable = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'arch_core',
    quota: { available: true, vpsFablePct: 12, vpsGeneralPct: 80, localGeminiPct: 80, localClaudePct: 80 },
  });
  assert.equal(archReserveFable.model, 'opus');
  assert.equal(archReserveFable.effort, 'high');
  assert.equal(archReserveFable.downgradedByQuota, true);

  // 3. 3D与视觉实装绝不降为 Hydrogen（视觉审美保底）
  const visFloor = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'visual_3d',
    tier: 'light',
    quota: { available: true, vpsFablePct: 100, vpsGeneralPct: 100, localGeminiPct: 10, localClaudePct: 80 },
  });
  assert.equal(/hydrogen/i.test(visFloor.model), false, 'visual_3d must never downgrade to Hydrogen');
  assert.equal(/orchestrator/i.test(visFloor.model), false, 'visual_3d aestheticFloor must not force fallback to orchestrator');
  assert.equal(visFloor.tier, 'standard');

  // 3b. aestheticFloor Hydrogen fallback must use heavy tier model (not standard)
  const customHydrogenStd = modelRouting.normalizeModelRoutingConfig({
    tiers: {
      standard: { antigravity: { model: 'gemini-4-hydrogen-high' } },
      heavy: { antigravity: { model: 'gemini-4-neon-high' } },
    },
  });
  const visHeavyFallback = modelRouting.resolveTaskRoute({
    routingConfig: customHydrogenStd,
    targetAgentKind: 'antigravity',
    domainId: 'visual_3d',
    tier: 'standard',
  });
  assert.equal(visHeavyFallback.model, 'gemini-4-neon-high', 'aestheticFloor Hydrogen fallback must use heavy antigravity model');

  // 3c. noAutoDowngrade domain stays Opus high on low routine VPS general quota
  const archLowGen = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'arch_core',
    tier: 'heavy',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 5, localGeminiPct: 80, localClaudePct: 80 },
  });
  assert.equal(archLowGen.model, 'opus');
  assert.equal(archLowGen.effort, 'high', 'noAutoDowngrade domain must not step effort down on low routine quota');
  assert.equal(archLowGen.downgradedByQuota, false);

  // 3d. non-locked supplied tier clamps to [minTier, maxTier]
  const archClamped = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'claude',
    domainId: 'arch_core',
    tier: 'light',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 80, localGeminiPct: 80, localClaudePct: 80 },
  });
  assert.equal(archClamped.tier, 'heavy', 'non-locked domain supplied tier must clamp to minTier');

  // 4. 本地 Gemini 紧张时（<25%）且本地 Claude 充裕（>=55%），常规逻辑自动分流本机 Claude
  const spillover = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'logic_ui',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 80, localGeminiPct: 15, localClaudePct: 80 },
  });
  assert.equal(spillover.pool, 'local_claude');
  assert.equal(spillover.model, 'claude-sonnet-5-5-medium');
  assert.equal(spillover.downgradedByQuota, true);

  const dataSpill = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'data_test_docs',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 80, localGeminiPct: 15, localClaudePct: 80 },
  });
  assert.equal(dataSpill.pool, 'local_claude');
  assert.equal(dataSpill.model, 'claude-sonnet-5-5-low');
  assert.equal(dataSpill.downgradedByQuota, true);

  const visNoSpill = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'visual_3d',
    quota: { available: true, vpsFablePct: 80, vpsGeneralPct: 80, localGeminiPct: 15, localClaudePct: 80 },
  });
  assert.equal(visNoSpill.pool, 'local_gemini', 'visual_3d aestheticFloor must stay on local_gemini');

  // 5. 临时分身默认轻量档
  const tempRes = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    isTempWorker: true,
  });
  assert.equal(tempRes.tier, 'light');
  assert.equal(tempRes.model, 'gemini-helium-medium');
  console.log('four-pool resolution + aesthetic floor + spillover: ok');
}

function testDynamicAutoTuning() {
  const ctx = createTempOpts();
  try {
    // 初始化 store
    fs.writeFileSync(ctx.storePath, JSON.stringify({ version: 1, modelRouting: modelRouting.defaultModelRoutingConfig() }, null, 2));

    // A. 连续 2 次失败 -> 自动升档 (logic_ui: standard -> heavy)
    let r = modelRouting.recordTaskOutcome({ domainId: 'logic_ui', outcome: 'retry' }, ctx);
    assert.equal(r.configChanged, false);
    r = modelRouting.recordTaskOutcome({ domainId: 'logic_ui', outcome: 'retry' }, ctx);
    assert.equal(r.configChanged, true);
    assert.equal(r.modelRouting.domains.logic_ui.tier, 'heavy');
    assert.equal(r.adjustments[0].kind, 'tier_up');
    const adjIdToRevert = r.adjustments[0].id;

    // 撤销测试：应当恢复为 standard 且设置冷却期
    const rev = modelRouting.revertAdjustment(adjIdToRevert, ctx);
    assert.equal(rev.ok, true);
    assert.equal(rev.modelRouting.domains.logic_ui.tier, 'standard');

    // B. 非保底域 (core_review: heavy) 连胜 5 次 -> 试探降档为 standard -> 失败 1 次立刻弹回 + 24h 冷却
    let t0 = 1_700_000_000_000;
    for (let i = 0; i < 5; i += 1) {
      r = modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'ok' }, { ...ctx, now: t0 + i * 1000 });
    }
    assert.equal(r.modelRouting.domains.core_review.tier, 'standard');
    assert.equal(r.stat.trialDowngrade, true);

    r = modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'retry' }, { ...ctx, now: t0 + 10000 });
    assert.equal(r.modelRouting.domains.core_review.tier, 'heavy', 'first fail after trial must bounce back immediately');
    assert.equal(r.stat.trialDowngrade, false);
    assert.ok(Date.parse(r.stat.cooldownUntil) >= t0 + modelRouting.TRIAL_COOLDOWN_MS - 1000);

    // 冷却期内即使再连胜 5 次，也不再试探降档
    for (let i = 0; i < 5; i += 1) {
      r = modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'ok' }, { ...ctx, now: t0 + 20000 + i * 1000 });
    }
    assert.equal(r.modelRouting.domains.core_review.tier, 'heavy', 'cooldown must suppress premature trial downgrade');

    // C. 审美与核心保护域连胜 10 次绝不自动降档
    for (let i = 0; i < 10; i += 1) {
      modelRouting.recordTaskOutcome({ domainId: 'aesthetic_review', outcome: 'ok' }, { ...ctx, now: t0 + 50000 + i * 100 });
      modelRouting.recordTaskOutcome({ domainId: 'arch_core', outcome: 'ok' }, { ...ctx, now: t0 + 60000 + i * 100 });
      modelRouting.recordTaskOutcome({ domainId: 'visual_3d', outcome: 'ok' }, { ...ctx, now: t0 + 70000 + i * 100 });
    }
    const afterProt = JSON.parse(fs.readFileSync(ctx.storePath, 'utf8')).modelRouting;
    assert.equal(afterProt.domains.aesthetic_review.tier, 'flagship');
    assert.equal(afterProt.domains.arch_core.tier, 'flagship');
    assert.equal(afterProt.domains.visual_3d.tier, 'heavy');

    // D. 连续 2 次 timeout -> 只降 effort（不被 tier_up 抢先）
    r = modelRouting.recordTaskOutcome({ domainId: 'local_claude_logic', outcome: 'timeout', durationMs: 45000 }, { ...ctx, now: t0 + 80000 });
    assert.equal(r.configChanged, false);
    r = modelRouting.recordTaskOutcome({ domainId: 'local_claude_logic', outcome: 'timeout', durationMs: 52000 }, { ...ctx, now: t0 + 81000 });
    assert.equal(r.configChanged, true);
    assert.equal(r.adjustments[0].kind, 'effort_down');
    assert.equal(r.modelRouting.tiers.standard.claude.effort, 'low');

    // E. suggest 模式 -> 产生待审核建议 + 采纳 / 忽略
    const cfgSuggest = modelRouting.normalizeModelRoutingConfig(afterProt);
    cfgSuggest.autoTuneMode = 'suggest';
    cfgSuggest.domains.data_test_docs.tier = 'light';
    fs.writeFileSync(ctx.storePath, JSON.stringify({ version: 1, modelRouting: cfgSuggest }, null, 2));

    modelRouting.recordTaskOutcome({ domainId: 'data_test_docs', outcome: 'retry' }, { ...ctx, now: t0 + 82000 });
    const sugRes = modelRouting.recordTaskOutcome({ domainId: 'data_test_docs', outcome: 'retry' }, { ...ctx, now: t0 + 83000 });
    assert.equal(sugRes.configChanged, false, 'suggest mode must not mutate config directly');
    assert.ok(sugRes.suggestions.length >= 1);
    const pendingSug = sugRes.suggestions[0];
    assert.equal(pendingSug.toTier, 'standard');

    const ap = modelRouting.applySuggestion(pendingSug.id, { ...ctx, now: t0 + 83500 });
    assert.equal(ap.ok, true);
    assert.equal(ap.modelRouting.domains.data_test_docs.tier, 'standard');
    const telAfterUp = modelRouting.loadTelemetry(ctx);
    assert.equal(telAfterUp.stats.data_test_docs.consecutiveFail, 0, 'applySuggestion tier_up must reset consecutiveFail');
    assert.ok(Date.parse(telAfterUp.stats.data_test_docs.cooldownUntil) >= t0 + 83500 + modelRouting.TRIAL_COOLDOWN_MS - 1000, 'applySuggestion tier_up must set cooldown');

    // E2. applySuggestion tier_down sets trialDowngrade, trialPrevTier, resets consecutiveOk, sets cooldown
    for (let i = 0; i < 5; i += 1) {
      modelRouting.recordTaskOutcome({ domainId: 'data_test_docs', outcome: 'ok' }, { ...ctx, now: t0 + 200_000_000 + i * 1000 });
    }
    const telDownSug = modelRouting.loadTelemetry(ctx);
    const downSug = telDownSug.suggestions.find((s) => !s.handled && s.kind === 'tier_down' && s.domainId === 'data_test_docs');
    assert.ok(downSug, 'expected pending tier_down suggestion after 5 wins');
    const apDown = modelRouting.applySuggestion(downSug.id, { ...ctx, now: t0 + 200_010_000 });
    assert.equal(apDown.ok, true);
    const telAfterDown = modelRouting.loadTelemetry(ctx);
    assert.equal(telAfterDown.stats.data_test_docs.consecutiveOk, 0);
    assert.equal(telAfterDown.stats.data_test_docs.trialDowngrade, true);
    assert.equal(telAfterDown.stats.data_test_docs.trialPrevTier, downSug.fromTier);
    assert.ok(Date.parse(telAfterDown.stats.data_test_docs.cooldownUntil) >= t0 + 200_010_000 + modelRouting.TRIAL_COOLDOWN_MS - 1000);

    // E3. applySuggestion effort_down resets consecutiveTimeout and sets cooldown
    modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'timeout' }, { ...ctx, now: t0 + 300_000_000 });
    modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'timeout' }, { ...ctx, now: t0 + 300_001_000 });
    const telEffSug = modelRouting.loadTelemetry(ctx);
    const effSug = telEffSug.suggestions.find((s) => !s.handled && s.kind === 'effort_down' && s.domainId === 'core_review');
    assert.ok(effSug, 'expected pending effort_down suggestion after 2 timeouts');
    const apEff = modelRouting.applySuggestion(effSug.id, { ...ctx, now: t0 + 300_002_000 });
    assert.equal(apEff.ok, true);
    const apEffDup = modelRouting.applySuggestion(effSug.id, { ...ctx, now: t0 + 300_002_500 });
    assert.equal(apEffDup.ok, false, 'duplicate applySuggestion must fail');
    assert.equal(apEffDup.error, 'SUGGESTION_ALREADY_HANDLED');
    const telAfterEff = modelRouting.loadTelemetry(ctx);
    assert.equal(telAfterEff.stats.core_review.consecutiveTimeout, 0);
    assert.ok(Date.parse(telAfterEff.stats.core_review.cooldownUntil) >= t0 + 300_002_000 + modelRouting.TRIAL_COOLDOWN_MS - 1000);

    // E4. Rule 3: noAutoDowngrade and shared protected VPS flagship tier must NOT auto-lower effort
    const cfgProtEff = modelRouting.normalizeModelRoutingConfig(apEff.modelRouting);
    cfgProtEff.autoTuneMode = 'auto';
    cfgProtEff.domains.core_review.tier = 'flagship';
    cfgProtEff.tiers.flagship.claude.effort = 'high';
    fs.writeFileSync(ctx.storePath, JSON.stringify({ version: 1, modelRouting: cfgProtEff }, null, 2));
    modelRouting.recordTaskOutcome({ domainId: 'arch_core', outcome: 'timeout' }, { ...ctx, now: t0 + 400_000_000 });
    const archTo = modelRouting.recordTaskOutcome({ domainId: 'arch_core', outcome: 'timeout' }, { ...ctx, now: t0 + 400_001_000 });
    assert.equal(archTo.modelRouting.tiers.flagship.claude.effort, 'high', 'noAutoDowngrade domain must not step effort down');
    modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'timeout' }, { ...ctx, now: t0 + 400_002_000 });
    const sharedTo = modelRouting.recordTaskOutcome({ domainId: 'core_review', outcome: 'timeout' }, { ...ctx, now: t0 + 400_003_000 });
    assert.equal(sharedTo.modelRouting.tiers.flagship.claude.effort, 'high', 'auto mode must not mutate shared flagship effort protected by aesthetic_review');

    // E5. Quota reserve clamp when minTier === 'flagship' keeps model aligned with effectiveTier
    const cfgFlagMin = modelRouting.normalizeModelRoutingConfig({
      domains: { arch_core: { tier: 'flagship', minTier: 'flagship', maxTier: 'flagship' } },
    });
    const flagRes = modelRouting.resolveTaskRoute({
      routingConfig: cfgFlagMin,
      targetAgentKind: 'claude',
      domainId: 'arch_core',
      quota: { available: true, vpsFablePct: 10, vpsGeneralPct: 80, localGeminiPct: 80, localClaudePct: 80 },
    });
    assert.equal(flagRes.tier, 'flagship');
    assert.equal(flagRes.model, 'fable', 'model must match effectiveTier when minTier is flagship');

    // 恢复 suggest 模式供后续忽略建议测试使用
    fs.writeFileSync(ctx.storePath, JSON.stringify({ version: 1, modelRouting: cfgSuggest }, null, 2));

    // 忽略建议测试
    modelRouting.recordTaskOutcome({ domainId: 'logic_ui', outcome: 'retry' }, { ...ctx, now: t0 + 84000 });
    const sug2 = modelRouting.recordTaskOutcome({ domainId: 'logic_ui', outcome: 'retry' }, { ...ctx, now: t0 + 85000 });
    const dis = modelRouting.dismissSuggestion(sug2.suggestions[0].id, ctx);
    assert.equal(dis.ok, true);
    assert.equal(dis.suggestions[0].handled, true);
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('dynamic auto-tuning + trial bounce + timeout effort + suggest mode: ok');
}

function testQueuesAndOverrides() {
  const ctx = createTempOpts();
  try {
    const sw = modelRouting.enqueueMemberSwitch({
      teamId: 't1',
      slotId: 'slot1',
      conversationId: 'conv-1',
      assistantId: 'bare:vps_claude_cc_remote',
      agentKind: 'claude',
      domainId: 'aesthetic_review',
      tier: 'flagship',
      model: 'fable',
      effort: 'high',
      reason: 'test',
    }, ctx);
    const ta = modelRouting.enqueueTeamAction({
      kind: 'create_team',
      payload: { name: '新建测试团队', workspace: 'D:\\ws', members: [{ assistantId: 'bare:a9f3c21e' }] },
    }, ctx);
    assert.equal(modelRouting.listPendingSwitches(ctx).length, 2);

    const peeked = modelRouting.peekClaudeOverride('conv-1', ctx);
    assert.equal(peeked.model, 'fable');
    const consumed = modelRouting.consumeClaudeOverride('conv-1', ctx);
    assert.equal(consumed.model, 'fable');
    assert.equal(modelRouting.peekClaudeOverride('conv-1', ctx), null);

    const ack = modelRouting.ackPendingSwitches([sw.id, ta.id], ctx);
    assert.equal(ack.removed, 2);
    assert.equal(modelRouting.listPendingSwitches(ctx).length, 0);
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('queues and claude overrides: ok');
}

async function testAcpProxySetConfigOption() {
  const ctx = createTempOpts();
  try {
    fs.writeFileSync(ctx.storePath, JSON.stringify({
      version: 1,
      globalDefaults: { rules: ['zh'], protectedFiles: [] },
      modelRouting: modelRouting.defaultModelRoutingConfig(),
      teams: {},
      conversations: {},
      projects: {},
    }, null, 2));

    const inS = new PassThrough();
    const outS = new PassThrough();
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    const forwardedToChild = [];

    let cBuf = '';
    childStdin.on('data', (d) => {
      cBuf += d.toString('utf8');
      let nl;
      while ((nl = cBuf.indexOf('\n')) >= 0) {
        const line = cBuf.slice(0, nl).trim();
        cBuf = cBuf.slice(nl + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        forwardedToChild.push(m);
        if (m.method === 'session/new') {
          childStdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              sessionId: 'S-ROUTE',
              configOptions: [
                {
                  id: 'model',
                  type: 'select',
                  currentValue: 'opus',
                  options: [
                    { value: 'opus', name: 'Opus' },
                    { value: 'sonnet', name: 'Sonnet' },
                    { value: 'fable', name: 'Fable' },
                  ],
                },
                {
                  id: 'effort',
                  type: 'select',
                  currentValue: 'medium',
                  options: [
                    { value: 'low', name: 'Low' },
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ],
                },
              ],
            },
          })}\n`);
        } else if (m.method === 'session/set_config_option') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })}\n`);
        } else if (m.method === 'session/prompt') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });

    const outMsgs = [];
    let oBuf = '';
    outS.on('data', (d) => {
      oBuf += d.toString('utf8');
      let nl;
      while ((nl = oBuf.indexOf('\n')) >= 0) {
        const line = oBuf.slice(0, nl).trim();
        oBuf = oBuf.slice(nl + 1);
        if (!line) continue;
        try { outMsgs.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    });

    const p = acpProxy.runProxy({
      argv: ['--cc-remote', 'mock-cc', '--roles', ctx.storePath],
      conversationId: 'conv-route-test',
      telemetryPath: ctx.telemetryPath,
      runtimePath: ctx.runtimePath,
      limitsSnapshotPath: ctx.limitsSnapshotPath,
      quotaPayload: {
        ok: true,
        tools: {
          claude: { name: 'VPS Claude', windows: [{ kind: 'five_hour', remainingPct: 80 }, { kind: 'scoped-fable', remainingPct: 90 }] },
        },
      },
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      spawnImpl: () => {
        const em = new EventEmitter();
        em.stdin = childStdin;
        em.stdout = childStdout;
        em.stderr = childStderr;
        em.kill = () => {};
        em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 25));
        return em;
      },
    });

    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: ctx.dataDir, mcpServers: [] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 'S-ROUTE', prompt: [{ type: 'text', text: '[领域:审美定调] 请审核主界面构图' }] },
    })}\n`);
    await new Promise((r) => setTimeout(r, 80));

    // 客户端手动切回 sonnet，代理应同步缓存；下一轮再次命中 aesthetic_review 时必须能重新切回 fable
    inS.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_config_option',
      params: { sessionId: 'S-ROUTE', configId: 'model', value: 'sonnet' },
    })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/prompt',
      params: { sessionId: 'S-ROUTE', prompt: [{ type: 'text', text: '[领域:审美定调] 复核对比方案' }] },
    })}\n`);
    await new Promise((r) => setTimeout(r, 80));
    inS.end();

    const code = await p;
    assert.equal(code, 0);

    const setOpts = forwardedToChild.filter((m) => m.method === 'session/set_config_option');
    assert.equal(setOpts.length, 4, 'proxy must send initial fable+high, forward manual sonnet, then re-switch to fable');
    assert.deepEqual(setOpts[0].params, { sessionId: 'S-ROUTE', configId: 'model', value: 'fable' });
    assert.deepEqual(setOpts[1].params, { sessionId: 'S-ROUTE', configId: 'effort', value: 'high' });
    assert.deepEqual(setOpts[2].params, { sessionId: 'S-ROUTE', configId: 'model', value: 'sonnet' });
    assert.deepEqual(setOpts[3].params, { sessionId: 'S-ROUTE', configId: 'model', value: 'fable' });

    const setOptIdx = forwardedToChild.findIndex((m) => m.method === 'session/set_config_option');
    const promptIdx = forwardedToChild.findIndex((m) => m.method === 'session/prompt');
    assert.ok(setOptIdx >= 0 && promptIdx > setOptIdx, 'set_config_option must precede session/prompt');

    // 验证 outMsgs 收到了标准无 id 的 config_option_update 通知且最终选项与切换一致
    const cfgUpdates = outMsgs.filter((m) => (
      m && m.method === 'session/update'
      && m.params && m.params.update
      && m.params.update.sessionUpdate === 'config_option_update'
    ));
    assert.ok(cfgUpdates.length >= 2, 'proxy must emit synthetic config_option_update notifications to keep UI selector synced');
    for (const u of cfgUpdates) {
      assert.equal(u.id, undefined, 'config_option_update must be a JSON-RPC notification without id');
      assert.equal(u.params.sessionId, 'S-ROUTE');
    }
    const lastOpts = cfgUpdates[cfgUpdates.length - 1].params.update.configOptions;
    const modelOpt = lastOpts.find((o) => o.id === 'model');
    const effortOpt = lastOpts.find((o) => o.id === 'effort');
    assert.equal(modelOpt.currentValue, 'fable');
    assert.equal(modelOpt.current_value, 'fable');
    assert.equal(effortOpt.currentValue, 'high');
    assert.equal(effortOpt.current_value, 'high');

    // 确保合成 __cb_mr_* 响应没有泄露给上层 outS
    const leaked = outMsgs.filter((m) => String(m.id || '').startsWith('__cb_mr_'));
    assert.equal(leaked.length, 0, 'synthetic set_config_option responses must be swallowed');

    // 确保完成后写入了遥测统计
    const tel = modelRouting.loadTelemetry(ctx);
    assert.ok(tel.stats.aesthetic_review.ok >= 2, 'proxy must record completion telemetry');
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('acp-stdio-proxy synthetic set_config_option + telemetry: ok');
}

async function testRoutingHttpE2e() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-mr-http-'));
  const home = path.join(base, 'home');
  const dataHome = path.join(home, '.claudebridge');
  const appDataDir = path.join(base, 'AppData', 'Roaming');
  fs.mkdirSync(dataHome, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });

  const port = await findFreePort();
  const mcpPort = await findFreePort();
  const edaPort = await findFreePort();
  const testSecret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dataHome, 'media-auth-secret'), `${testSecret}\n`, 'utf8');
  const tok = crypto.createHmac('sha256', testSecret).update('aionui-local-media-v1').digest('hex');

  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDEBRIDGE_PORT: String(port),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_EDA_PORT: String(edaPort),
      CLAUDEBRIDGE_HOME: dataHome,
      TAKT_HOME: dataHome,
      APPDATA: appDataDir,
      USERPROFILE: home,
      HOME: home,
      CLAUDEBRIDGE_ENABLE_AIONUI_PATCH_GUARD: '0',
      CLAUDEBRIDGE_AIONUI_PLUGIN_DIR: PLUGIN_ROOT,
    },
  });

  try {
    await waitPort(port, 20000);
    const headers = { 'Content-Type': 'application/json', 'x-cb-media-tok': tok };

    const stRes = await httpRequest(port, 'GET', `/__takt/team-roles/routing/state?tok=${encodeURIComponent(tok)}`);
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.ok, true);
    assert.ok(stRes.json.modelRouting.tiers.flagship);

    const swRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/switch', {
      headers,
      body: { assistantId: 'bare:vps_claude_cc_remote', domain: 'aesthetic_review', conversationId: 'conv-http-1' },
    });
    assert.equal(swRes.status, 200);
    assert.equal(swRes.json.resolved.model, 'fable');

    const pendRes = await httpRequest(port, 'GET', `/__takt/team-roles/routing/pending-switches?tok=${encodeURIComponent(tok)}`);
    assert.equal(pendRes.status, 200);
    assert.equal(pendRes.json.items.length, 1);

    const ackRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/pending-switches/ack', {
      headers,
      body: { ids: [swRes.json.switchEntry.id] },
    });
    assert.equal(ackRes.status, 200);
    assert.equal(ackRes.json.removed, 1);

    // 切 suggest 测试 suggestion apply / dismiss + feedback + revert
    const cfgRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/config', {
      headers,
      body: { modelRouting: { autoTuneMode: 'auto' } },
    });
    assert.equal(cfgRes.status, 200);

    await httpRequest(port, 'POST', '/__takt/team-roles/routing/feedback', {
      headers,
      body: { domainId: 'logic_ui', outcome: 'retry' },
    });
    const fb2 = await httpRequest(port, 'POST', '/__takt/team-roles/routing/feedback', {
      headers,
      body: { domainId: 'logic_ui', outcome: 'retry' },
    });
    assert.equal(fb2.status, 200);
    assert.equal(fb2.json.configChanged, true);
    assert.equal(fb2.json.modelRouting.domains.logic_ui.tier, 'heavy');

    const revRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/adjustment/revert', {
      headers,
      body: { id: fb2.json.adjustments[0].id },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.json.modelRouting.domains.logic_ui.tier, 'standard');

    const taRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/team-action', {
      headers,
      body: { kind: 'create_team', payload: { name: 'E2E团队' } },
    });
    assert.equal(taRes.status, 200);
    assert.equal(taRes.json.action.kind, 'create_team');

    // 验证局部 PATCH orchestrationMode / speedBoost 不会冲掉已保存的自定义阈值和领域配置
    const customCfgRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/config', {
      headers,
      body: { modelRouting: { lowQuotaThresholdPct: 33, domains: { logic_ui: { tier: 'heavy' } } } },
    });
    assert.equal(customCfgRes.status, 200);
    assert.equal(customCfgRes.json.modelRouting.lowQuotaThresholdPct, 33);
    assert.equal(customCfgRes.json.modelRouting.domains.logic_ui.tier, 'heavy');

    const partialHiveRes = await httpRequest(port, 'POST', '/__takt/team-roles/routing/config', {
      headers,
      body: { modelRouting: { orchestrationMode: 'swarm' } },
    });
    assert.equal(partialHiveRes.status, 200);
    assert.equal(partialHiveRes.json.modelRouting.orchestrationMode, 'hive', 'swarm alias must normalize to hive');
    assert.equal(partialHiveRes.json.modelRouting.lowQuotaThresholdPct, 33, 'partial update must preserve lowQuotaThresholdPct');
    assert.equal(partialHiveRes.json.modelRouting.domains.logic_ui.tier, 'heavy', 'partial update must preserve custom domain tier');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('routing HTTP E2E endpoints: ok');
}

async function testAcpProxyFallbackConfigOptionUpdate() {
  const ctx = createTempOpts();
  try {
    fs.writeFileSync(ctx.storePath, JSON.stringify({
      version: 1,
      globalDefaults: { rules: ['zh'], protectedFiles: [] },
      modelRouting: modelRouting.defaultModelRoutingConfig(),
      teams: {},
      conversations: {},
      projects: {},
    }, null, 2));

    const inS = new PassThrough();
    const outS = new PassThrough();
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();

    let cBuf = '';
    childStdin.on('data', (d) => {
      cBuf += d.toString('utf8');
      let nl;
      while ((nl = cBuf.indexOf('\n')) >= 0) {
        const line = cBuf.slice(0, nl).trim();
        cBuf = cBuf.slice(nl + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.method === 'session/new') {
          // 刻意不返回 configOptions，验证代理无初始缓存时的合成回推兜底
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-NOINIT' } })}\n`);
        } else if (m.method === 'session/set_config_option') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })}\n`);
        } else if (m.method === 'session/prompt') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });

    const outMsgs = [];
    let oBuf = '';
    outS.on('data', (d) => {
      oBuf += d.toString('utf8');
      let nl;
      while ((nl = oBuf.indexOf('\n')) >= 0) {
        const line = oBuf.slice(0, nl).trim();
        oBuf = oBuf.slice(nl + 1);
        if (!line) continue;
        try { outMsgs.push(JSON.parse(line)); } catch { /* ignore */ }
      }
    });

    const p = acpProxy.runProxy({
      argv: ['--cc-remote', 'mock-cc', '--roles', ctx.storePath],
      conversationId: 'conv-noinit-test',
      telemetryPath: ctx.telemetryPath,
      runtimePath: ctx.runtimePath,
      limitsSnapshotPath: ctx.limitsSnapshotPath,
      quotaPayload: {
        ok: true,
        tools: {
          claude: { name: 'VPS Claude', windows: [{ kind: 'five_hour', remainingPct: 80 }, { kind: 'scoped-fable', remainingPct: 90 }] },
        },
      },
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      spawnImpl: () => {
        const em = new EventEmitter();
        em.stdin = childStdin;
        em.stdout = childStdout;
        em.stderr = childStderr;
        em.kill = () => {};
        em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 25));
        return em;
      },
    });

    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: ctx.dataDir, mcpServers: [] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/prompt',
      params: { sessionId: 'S-NOINIT', prompt: [{ type: 'text', text: '[领域:审美定调] 兜底选项推送校验' }] },
    })}\n`);
    await new Promise((r) => setTimeout(r, 80));
    inS.end();

    const code = await p;
    assert.equal(code, 0);

    const cfgUpdates = outMsgs.filter((m) => (
      m && m.method === 'session/update'
      && m.params && m.params.update
      && m.params.update.sessionUpdate === 'config_option_update'
    ));
    assert.ok(cfgUpdates.length >= 2, 'proxy must synthesize config_option_update even when session/new omitted configOptions');
    for (const u of cfgUpdates) {
      assert.equal(u.id, undefined);
      assert.equal(u.params.sessionId, 'S-NOINIT');
    }
    const finalOpts = cfgUpdates[cfgUpdates.length - 1].params.update.configOptions;
    const mOpt = finalOpts.find((o) => o.id === 'model');
    const eOpt = finalOpts.find((o) => o.id === 'effort');
    assert.equal(mOpt && mOpt.currentValue, 'fable');
    assert.equal(eOpt && eOpt.currentValue, 'high');

    const leaked = outMsgs.filter((m) => String(m.id || '').startsWith('__cb_mr_'));
    assert.equal(leaked.length, 0);
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('acp-stdio-proxy fallback config_option_update without initial configOptions: ok');
}

async function testSpeedBoostAndInitialAppliedSync() {
  // 1. 验证 speedBoost 提速降档同时保护审美与旗舰重档
  const cfg = modelRouting.normalizeModelRoutingConfig({ speedBoost: true });
  assert.equal(cfg.speedBoost, true);
  const fastAgy = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'antigravity', domainId: 'logic_ui' });
  assert.equal(fastAgy.model, 'gemini-helium-medium', 'speedBoost should route Antigravity regular domain to faster model');
  const fastClaude = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'claude', domainId: 'logic_ui' });
  assert.equal(fastClaude.effort, 'low', 'speedBoost should step Claude standard effort down to low');

  const safeAesthetic = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'claude', domainId: 'aesthetic_review' });
  assert.equal(safeAesthetic.model, 'fable', 'aesthetic_review must remain locked to fable even under speedBoost');
  assert.equal(safeAesthetic.effort, 'high', 'aesthetic_review effort must remain protected');
  const safeVisual3d = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'antigravity', domainId: 'visual_3d' });
  assert.equal(/hydrogen/i.test(safeVisual3d.model), false, 'aestheticFloor domain must never drop to hydrogen under speedBoost');
  const fastLocalClaude = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'antigravity', domainId: 'local_claude_logic' });
  assert.equal(fastLocalClaude.pool, 'local_claude');
  assert.equal(fastLocalClaude.model, 'claude-sonnet-5-5-low', 'speedBoost should also step local_claude standard domain down to light');
  const safeDeepDebug = modelRouting.resolveTaskRoute({ routingConfig: cfg, targetAgentKind: 'antigravity', domainId: 'deep_debug' });
  assert.equal(safeDeepDebug.model, 'claude-opus-5-5-high', 'speedBoost must not downgrade heavy deep_debug domain');

  // 2. 验证 session/new 返回当前已有 model/effort 时代理直接复用并跳过冗余 set_config_option 往返
  const ctx = createTempOpts();
  try {
    fs.writeFileSync(ctx.storePath, JSON.stringify({
      version: 1,
      globalDefaults: { rules: ['zh'], protectedFiles: [] },
      modelRouting: modelRouting.defaultModelRoutingConfig(),
      teams: {},
      conversations: {},
      projects: {},
    }, null, 2));

    const inS = new PassThrough();
    const outS = new PassThrough();
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    const forwardedToChild = [];

    let cBuf = '';
    childStdin.on('data', (d) => {
      cBuf += d.toString('utf8');
      let nl;
      while ((nl = cBuf.indexOf('\n')) >= 0) {
        const line = cBuf.slice(0, nl).trim();
        cBuf = cBuf.slice(nl + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        forwardedToChild.push(m);
        if (m.method === 'session/new') {
          childStdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              sessionId: 'S-SKIP',
              configOptions: [
                { id: 'model', type: 'select', currentValue: 'fable', options: [{ value: 'fable', name: 'Fable' }] },
                { id: 'effort', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
              ],
            },
          })}\n`);
        } else if (m.method === 'session/prompt') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });

    const p = acpProxy.runProxy({
      argv: ['--cc-remote', 'mock-cc', '--roles', ctx.storePath],
      conversationId: 'conv-skip-test',
      telemetryPath: ctx.telemetryPath,
      runtimePath: ctx.runtimePath,
      limitsSnapshotPath: ctx.limitsSnapshotPath,
      quotaPayload: { ok: true, tools: { claude: { name: 'VPS Claude', windows: [{ kind: 'five_hour', remainingPct: 80 }, { kind: 'scoped-fable', remainingPct: 90 }] } } },
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      spawnImpl: () => {
        const em = new EventEmitter();
        em.stdin = childStdin;
        em.stdout = childStdout;
        em.stderr = childStderr;
        em.kill = () => {};
        em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 25));
        return em;
      },
    });

    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: ctx.dataDir, mcpServers: [] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'S-SKIP', prompt: [{ type: 'text', text: '[领域:审美定调] 首轮直接复用' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 60));
    inS.end();
    assert.equal(await p, 0);

    const redundantSetOpts = forwardedToChild.filter((m) => m.method === 'session/set_config_option');
    assert.equal(redundantSetOpts.length, 0, 'proxy must skip redundant set_config_option when session already matches target model and effort');
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('speedBoost routing + proxy redundant set_config_option skip: ok');
}

function testPrivacyShieldTeamTools() {
  assert.equal(privacyShield.isSafeToolName('team_set_member_model'), true);
  assert.equal(privacyShield.isSafeToolName('team_report_task_outcome'), true);
  const prevSafe = process.env.CLAUDEBRIDGE_MCP_SAFE_MODE;
  process.env.CLAUDEBRIDGE_MCP_SAFE_MODE = '1';
  try {
    const kept = privacyShield.filterSafeTools([
      { name: 'team_set_member_model' },
      { name: 'team_report_task_outcome' },
      { name: 'mac_host_exec' },
    ]).map((t) => t.name);
    assert.deepEqual(kept, ['team_set_member_model', 'team_report_task_outcome']);
  } finally {
    if (prevSafe === undefined) delete process.env.CLAUDEBRIDGE_MCP_SAFE_MODE;
    else process.env.CLAUDEBRIDGE_MCP_SAFE_MODE = prevSafe;
  }
  console.log('privacy-shield team tools whitelist: ok');
}

function testAnyDomainLocalClaudePool() {
  const cfg = modelRouting.normalizeModelRoutingConfig({
    speedBoost: false,
    quotaGuardEnabled: true,
    lowQuotaThresholdPct: 20,
    domains: {
      logic_ui: {
        preferredPool: 'local_claude',
      },
    },
  });
  const hit = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'logic_ui',
    quota: { available: true, localClaudePct: 80, localGeminiPct: 90 },
  });
  assert.equal(hit.pool, 'local_claude', 'logic_ui with local_claude should use local Claude pool');
  assert.equal(hit.model, 'claude-sonnet-5-5-medium', 'logic_ui standard tier should pick claude-sonnet-5-5-medium');

  const fallback = modelRouting.resolveTaskRoute({
    routingConfig: cfg,
    targetAgentKind: 'antigravity',
    domainId: 'logic_ui',
    quota: { available: true, localClaudePct: 12, localGeminiPct: 75 },
  });
  assert.equal(fallback.pool, 'local_gemini', 'low local Claude quota should fall back smoothly to local Gemini');
  assert.equal(fallback.downgradedByQuota, true);
  console.log('any-domain local_claude pool + quota fallback: ok');
}

function testResolveRoutingSwitchTarget() {
  const snapTeams = [
    {
      id: 'team-alpha',
      name: '团队甲',
      archived: false,
      members: [
        { slotId: 'slot-a-lead', conversationId: 'conv-a-lead', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', backend: 'custom', status: 'active' },
        { slotId: 'slot-a-agy', conversationId: 'conv-a-agy', assistantId: 'bare:a9f3c21e', name: 'Antigravity', backend: 'antigravity', status: 'active' },
      ],
    },
    {
      id: 'team-beta',
      name: '团队乙',
      archived: false,
      members: [
        { slotId: 'slot-b-lead', conversationId: 'conv-b-lead', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', backend: 'custom', status: 'active' },
        { slotId: 'slot-b-agy', conversationId: 'conv-b-agy', assistantId: 'bare:a9f3c21e', name: 'Antigravity', backend: 'antigravity', status: 'active' },
      ],
    },
  ];
  // 1. 传 slot_id（不传 team_id）必须精准命中所属团队且识别为 antigravity，绝不误算为 claude
  const bySlot = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { target: '01a277d9-dddb-76d0-b993-3e3026f254bb' },
  });
  assert.equal(bySlot.ok, false, 'unknown UUID slot target must fail loudly instead of falling back to claude');
  assert.equal(bySlot.status, 404);
  assert.equal(bySlot.error, 'target_not_found');

  const hitSlotB = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { target: 'slot-b-agy' },
  });
  assert.equal(hitSlotB.ok, true);
  assert.equal(hitSlotB.agentKind, 'antigravity');
  assert.equal(hitSlotB.matchedTarget.teamId, 'team-beta');
  assert.equal(hitSlotB.matchedTarget.slotId, 'slot-b-agy');
  assert.equal(hitSlotB.matchedTarget.conversationId, 'conv-b-agy');

  // 2. 传模糊成员名且不传 team_id 且多个团队命中时必须返回 400 ambiguous_target
  const amb = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { target: 'Antigravity' },
  });
  assert.equal(amb.ok, false);
  assert.equal(amb.status, 400);
  assert.equal(amb.error, 'ambiguous_target');
  assert.equal(amb.candidates.length, 2);

  const ambZh = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { target: '反重力' },
  });
  assert.equal(ambZh.ok, false);
  assert.equal(ambZh.error, 'ambiguous_target');

  // 3. 传中文别名 + team_id 时精准命中目标团队反重力
  const hitZh = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { teamId: 'team-beta', target: '反重力' },
  });
  assert.equal(hitZh.ok, true);
  assert.equal(hitZh.agentKind, 'antigravity');
  assert.equal(hitZh.matchedTarget.teamId, 'team-beta');
  assert.equal(hitZh.matchedTarget.slotId, 'slot-b-agy');

  // 4. 传不存在的 team_id 时拒绝跨团队查找
  const badTeam = modelRouting.resolveRoutingSwitchTarget({
    snapTeams,
    snapConvs: [],
    body: { teamId: 'team-none', target: 'slot-b-agy' },
  });
  assert.equal(badTeam.ok, false);
  assert.equal(badTeam.status, 404);
  assert.equal(badTeam.error, 'team_not_found');

  // 5. 空库兼容存量 HTTP 冒烟（assistantId + conversationId）
  const emptyCompat = modelRouting.resolveRoutingSwitchTarget({
    snapTeams: [],
    snapConvs: [],
    body: { assistantId: 'bare:vps_claude_cc_remote', conversationId: 'conv-http-1' },
  });
  assert.equal(emptyCompat.ok, true);
  assert.equal(emptyCompat.agentKind, 'claude');

  // 6. 与 resolveTaskRoute 联调：team-beta 的 slot_id 必须走 local_gemini 而不是 vps_claude
  const routed = modelRouting.resolveTaskRoute({
    routingConfig: modelRouting.normalizeModelRoutingConfig({}),
    targetAgentKind: hitSlotB.agentKind,
    domainId: 'visual_3d',
  });
  assert.equal(routed.agentKind, 'antigravity');
  assert.equal(routed.pool, 'local_gemini');
  console.log('resolveRoutingSwitchTarget anti-crosstalk & antigravity detection: ok');
}

async function main() {
  testConfigNormalizationAndRedline();
  testHintsAndVerdicts();
  testFourPoolResolveRoute();
  testAnyDomainLocalClaudePool();
  testResolveRoutingSwitchTarget();
  testDynamicAutoTuning();
  testQueuesAndOverrides();
  testPrivacyShieldTeamTools();
  await testAcpProxySetConfigOption();
  await testAcpProxyFallbackConfigOptionUpdate();
  await testSpeedBoostAndInitialAppliedSync();
  await testRoutingHttpE2e();
  console.log(JSON.stringify({ ok: true, suite: 'model-routing' }));
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
