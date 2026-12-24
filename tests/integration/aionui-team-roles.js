#!/usr/bin/env node
'use strict';
/**
 * 隔离测试：AionUi 内嵌「AI 分工与规则勾选」完整链路：
 * - 去主题红线校验（0 禁用词、0 预设主题）
 * - 策略优先级与未知目录零污染
 * - AionUi SQLite 只读探测
 * - 非破坏性 assistant-rules 同步与新 AI 自动纳管
 * - Python 3.7 动态守卫脚本实跑 (guard & remind for claude/cursor/antigravity)
 * - 隐私安全代理注入 & acp-stdio-proxy 集成
 * - ASAR static-server 代理编译与隔离 server.js HTTP 接口端到端验证
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const vm = require('node:vm');

const { HOST_ROOT, PLUGIN_ROOT, requirePlugin, pluginPublic } = require('./_plugin-path');
const root = HOST_ROOT;
const teamRoles = requirePlugin('server/aionui-team-roles');
const acpProxy = require('../../server/acp-stdio-proxy');
const patch = requirePlugin('server/aionui-media-patch');
const mediaAuth = require('../../server/media-auth');

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function waitPort(port, ms = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const s = net.connect({ host: '127.0.0.1', port }, () => {
        s.end();
        resolve();
      });
      s.on('error', () => {
        if (Date.now() - start > ms) reject(new Error(`timeout port ${port}`));
        else setTimeout(tryOnce, 150);
      });
    };
    tryOnce();
  });
}

function httpRequest(port, method, reqPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const hdrs = { ...headers };
    let payload = null;
    if (body != null) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      if (!hdrs['Content-Type']) hdrs['Content-Type'] = 'application/json; charset=utf-8';
      hdrs['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: hdrs,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        resolve({ status: res.statusCode, body: text, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createTempContext() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-team-roles-'));
  const home = path.join(base, 'home');
  const dataHome = path.join(home, '.claudebridge');
  const appDataDir = path.join(home, 'AppData', 'Roaming');
  const aionDir = path.join(appDataDir, 'AionUi', 'aionui');
  const rulesBase = path.join(aionDir, 'assistant-rules', 'users');
  const userDirId = '01a2359f-test';
  fs.mkdirSync(path.join(rulesBase, userDirId), { recursive: true });
  fs.mkdirSync(dataHome, { recursive: true });

  const dbPath = path.join(aionDir, 'aionui-backend.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE system_settings (user_id TEXT, language TEXT);
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, workspace TEXT, lead_agent_id TEXT, agents TEXT, updated_at INTEGER);
    CREATE TABLE agent_metadata (id TEXT PRIMARY KEY, name TEXT, backend TEXT, agent_type TEXT, agent_source TEXT, enabled INTEGER, command TEXT, sort_order INTEGER);
  `);
  db.prepare('INSERT INTO system_settings (user_id, language) VALUES (?, ?)').run(`user_${userDirId}`, 'zh-CN');
  const wsA = path.join(base, 'workspace_alpha');
  const wsUnknown = path.join(base, 'workspace_unknown');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsUnknown, { recursive: true });

  const agentsJson = JSON.stringify([
    { slot_id: 's1', name: 'VPS Claude (主脑)', role: 'lead', backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote', model: 'opus' },
    { slot_id: 's2', name: 'Antigravity', role: 'teammate', backend: 'antigravity', assistant_id: 'bare:a9f3c21e', model: 'gemini' },
    { slot_id: 's3', name: 'Cursor', role: 'teammate', backend: 'cursor', assistant_id: 'bare:a0dfb1ec', model: 'default' },
  ]);
  db.prepare('INSERT INTO teams VALUES (?, ?, ?, ?, ?, ?)').run('team-alpha', '项目团队 Alpha', wsA, 's1', agentsJson, 1000);
  db.prepare('INSERT INTO agent_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('vps_claude_cc_remote', 'VPS Claude (主脑)', 'custom', 'acp', 'custom', 1, 'node', 1);
  db.prepare('INSERT INTO agent_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('8e1acf31', 'Codex CLI', 'codex', 'acp', 'builtin', 1, 'codex', 2);
  db.prepare('INSERT INTO agent_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('a9f3c21e', 'Antigravity', 'antigravity', 'acp', 'builtin', 1, 'agy', 3);
  db.close();

  return {
    base,
    home,
    dataHome,
    appDataDir,
    dbPath,
    rulesBase,
    userDirId,
    wsA,
    wsUnknown,
    opts: {
      homedir: home,
      dataHome,
      appDataDir,
      aionUiDbPath: dbPath,
      assistantRulesBase: rulesBase,
      storePath: path.join(dataHome, 'aionui-team-roles.json'),
      guardScriptPath: path.join(dataHome, 'team-roles-guard.py'),
      cursorHooksPath: path.join(home, '.cursor', 'hooks.json'),
      antigravityHooksPath: path.join(home, '.gemini', 'antigravity', 'hooks.json'),
    },
  };
}

function testNoThemesRedline() {
  const files = [
    path.join(PLUGIN_ROOT, 'server', 'model-routing-engine.js'),
    path.join(PLUGIN_ROOT, 'server', 'team-roles-aionui-adapter.js'),
    path.join(PLUGIN_ROOT, 'server', 'team-roles-engine.js'),
    path.join(PLUGIN_ROOT, 'server', 'aionui-team-roles.js'),
    pluginPublic('aionui-team-roles.js'),
    path.join(root, 'server', 'public', 'claudebridge-rules-modal.js'),
  ];
  const banned = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'Godot', '美术', '数值'];
  for (const f of files) {
    const txt = fs.readFileSync(f, 'utf8');
    for (const word of banned) {
      assert.equal(txt.toLowerCase().includes(word.toLowerCase()), false, `${f} must not contain banned theme word: ${word}`);
    }
  }
  const def = teamRoles.defaultConfig();
  assert.equal(def.customPresets.length, 0, 'customPresets must start empty with zero presets');
  console.log('de-themed redline: ok');
}

function testStandaloneEngineWithoutAionUi() {
  const engine = requirePlugin('server/team-roles-engine');
  const adapter = requirePlugin('server/team-roles-aionui-adapter');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-engine-noaion-'));
  try {
    const home = path.join(tmp, 'home');
    const dataHome = path.join(home, '.claudebridge');
    const appDataDir = path.join(tmp, 'AppData', 'Roaming');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(appDataDir, { recursive: true });
    const opts = {
      homedir: home,
      dataHome,
      appDataDir,
      storePath: path.join(dataHome, 'aionui-team-roles.json'),
      guardScriptPath: path.join(dataHome, 'team-roles-guard.py'),
      cursorHooksPath: path.join(home, '.cursor', 'hooks.json'),
      antigravityHooksPath: path.join(home, '.gemini', 'antigravity', 'hooks.json'),
    };
    assert.equal(adapter.isAionUiAvailable(opts), false);
    const saved = engine.saveGlobalConfig({
      globalDefaults: {
        rules: ['zh', 'report', 'lock'],
        protectedFiles: ['config.json'],
      },
    }, opts);
    assert.equal(saved.ok, true);
    assert.equal(saved.sync.aionUiSkipped, true, 'must skip AionUi sync when AionUi absent');
    assert.equal(fs.existsSync(path.join(appDataDir, 'AionUi')), false, 'must NOT create empty AionUi dir');
    assert.equal(fs.existsSync(opts.guardScriptPath), true, 'must generate python guard script');

    const sum = engine.getSummary(opts);
    assert.equal(sum.ok, true);
    assert.equal(sum.configured, true);
    assert.equal(sum.enabledRuleCount, 3);
    assert.equal(sum.totalRuleCount, 8);
    assert.equal(sum.protectedCount, 1);
    assert.equal(sum.guardExists, true);
    assert.equal(sum.aionUiConnected, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('standalone engine without AionUi: ok');
}

function testSnapshotPolicyAndZeroRepoPollution() {
  const ctx = createTempContext();
  try {
    const snap = teamRoles.readAionUiSnapshot(ctx.opts);
    assert.equal(snap.ok, true);
    assert.equal(snap.userDirId, ctx.userDirId);
    assert.equal(snap.teams.length, 1);
    assert.equal(snap.agents.length, 3);

    const subDir = path.join(ctx.base, 'work_sub_dir');
    const nestedDir = path.join(subDir, 'nested', 'leaf');
    fs.mkdirSync(nestedDir, { recursive: true });

    const saved = teamRoles.saveConfig({
      globalDefaults: { rules: ['zh', 'report'], protectedFiles: [] },
      directories: {
        [subDir]: { path: subDir, rules: ['zh', 'backup', 'nogit'], protectedFiles: ['.env'] },
      },
      teams: {
        'team-alpha': {
          id: 'team-alpha',
          name: '项目团队 Alpha',
          workspace: ctx.wsA,
          rules: ['zh', 'report', 'step', 'mcp', 'backup', 'nogit', 'lock'],
          protectedFiles: ['C:\\Users\\alice\\secret\\.env', 'config.json'],
          members: [
            {
              assistantId: 'bare:vps_claude_cc_remote',
              name: 'VPS Claude (主脑)',
              isLead: true,
              memberRoles: ['核心攻坚', '方案拍板', '审稿终验'],
              duties: ['fast_execution', 'ui_shader_vfx', 'data_config'],
              permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
              checks: { dispatch7: true, review: true },
            },
            {
              assistantId: 'bare:a9f3c21e',
              name: 'Antigravity',
              isLead: false,
              memberRole: '快速响应与复核',
              duties: ['fast_execution', 'text_writing'],
              permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: true },
              checks: { draft: true, nodone: false },
            },
            {
              assistantId: 'bare:a0dfb1ec',
              name: 'Cursor',
              isLead: false,
              status: 'disabled',
              memberRoles: ['主力开发'],
              duties: ['fast_execution'],
              permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: false },
              checks: { draft: true, nodone: true },
            },
          ],
        },
      },
    }, ctx.opts);

    // 0. 3 态参与状态 + 8 项协作角色归并 & 旧单选/多选迁移校验
    assert.deepEqual(
      teamRoles.normalizeRoleState('', ['核心开发与攻坚', '暂不启用'], '', true),
      { status: 'disabled', roles: ['核心攻坚'], forcedReadOnly: false },
      'legacy 暂不启用 token must switch status to disabled cleanly',
    );
    assert.deepEqual(
      teamRoles.normalizeRoleState('', ['暂不启用', '轻度开发与小改', '快速响应短单'], '', false),
      { status: 'active', roles: ['轻改快办'], forcedReadOnly: false },
      'selecting active roles after 暂不启用 must restore active status',
    );
    assert.deepEqual(
      teamRoles.normalizeRoleState('active', [], '', true),
      { status: 'active', roles: [], forcedReadOnly: false },
      'explicit empty role list must stay empty',
    );
    assert.deepEqual(
      teamRoles.defaultRolesFor(true),
      ['核心攻坚', '方案拍板', '拆单派活', '审稿终验'],
    );
    assert.deepEqual(
      teamRoles.defaultRolesFor(false),
      ['主力开发', '深度排障'],
    );
    assert.equal(teamRoles.formatRoleSummary('disabled', ['核心攻坚']), '暂不启用');
    assert.equal(teamRoles.formatRoleSummary('standby', ['主力开发']), '替补待命（主力开发）');

    // 旧版纯分析角色迁移：关闭直接改文件，不留重复角色名；旧版已下线领域自动回退默认，显式空保持 []
    const legacyRO = teamRoles.normalizeRoleState('', ['仅分析与审查'], '', false);
    assert.equal(legacyRO.forcedReadOnly, true);
    assert.deepEqual(legacyRO.roles, ['方案拍板', '审稿终验']);
    const normDutyCheck = teamRoles.normalizeConfig({
      teams: {
        dcheck: {
          id: 'dcheck',
          members: [
            { assistantId: 'bare:x1', isLead: false, duties: ['brain_analysis', 'deep_debug'] },
            { assistantId: 'bare:x2', isLead: false, duties: [] },
          ],
        },
      },
    });
    assert.deepEqual(normDutyCheck.teams.dcheck.members[0].duties, ['fast_execution', 'ui_shader_vfx']);
    assert.deepEqual(normDutyCheck.teams.dcheck.members[1].duties, []);

    // 1. 团队与单聊按对话 ID 各自独立，优先级 conversation > team > directory > global
    const saved2 = teamRoles.saveConversationConfig({
      conversationId: 'conv-indep-1',
      name: '单聊调试窗口',
      workspace: ctx.wsA,
      assistantId: 'bare:vps_claude_cc_remote',
      rules: ['zh', 'nogit'],
      protectedFiles: ['README.md'],
      memberRoles: ['仅分析与审查'],
      duties: ['deep_debug'],
      checks: { draft: true, nodone: true },
    }, ctx.opts);
    assert.equal(saved2.ok, true);
    const pConv = teamRoles.resolveEffectivePolicy({
      cwd: path.join(ctx.wsA, 'src'),
      teamId: 'team-alpha',
      conversationId: 'conv-indep-1',
      agentId: 'vps_claude_cc_remote',
      config: saved2.config,
      snapshot: snap,
    });
    assert.equal(pConv.scope, 'conversation');
    assert.equal(pConv.memberStatus, 'active');
    assert.deepEqual(pConv.memberRoles, ['方案拍板', '审稿终验']);
    assert.equal(pConv.memberPermissions.allowDirectWrite, false, 'legacy 仅分析与审查 must enforce read-only permission');
    assert.equal(Object.prototype.hasOwnProperty.call(pConv.memberChecks, 'nodone'), false, 'standalone conversation checks must omit nodone');
    assert.equal(pConv.memberChecks.draft, true);
    assert.deepEqual(pConv.memberDuties, ['fast_execution', 'ui_shader_vfx'], 'deprecated duty-only input must fall back gracefully');
    assert.deepEqual(pConv.rules, ['zh', 'nogit']);

    const pTeam = teamRoles.resolveEffectivePolicy({
      cwd: path.join(ctx.wsA, 'src'),
      teamId: 'team-alpha',
      agentId: 'vps_claude_cc_remote',
      config: saved,
      snapshot: snap,
    });
    assert.equal(pTeam.scope, 'team');
    assert.equal(pTeam.memberStatus, 'active');
    assert.deepEqual(pTeam.memberRoles, ['核心攻坚', '方案拍板', '审稿终验']);
    assert.equal(pTeam.memberRole, '核心攻坚、方案拍板、审稿终验');
    assert.deepEqual(pTeam.memberDuties, ['fast_execution', 'ui_shader_vfx', 'data_config']);
    assert.equal(pTeam.memberPermissions.allowDirectWrite, false);
    assert.equal(pTeam.memberPermissions.allowMultiDir, true);
    assert.equal(pTeam.isLead, true);

    const pLegacy = teamRoles.resolveEffectivePolicy({
      cwd: path.join(ctx.wsA, 'src'),
      agentId: 'a9f3c21e',
      config: saved,
      snapshot: snap,
    });
    assert.deepEqual(
      pLegacy.memberRoles,
      ['轻改快办', '跑测取证'],
      'legacy role label must migrate cleanly into deduplicated v6 roles',
    );
    assert.equal(pLegacy.memberRole, '轻改快办、跑测取证');
    assert.equal(pLegacy.memberPermissions.hasVisualAccept, true);

    const pDisabled = teamRoles.resolveEffectivePolicy({
      cwd: path.join(ctx.wsA, 'src'),
      teamId: 'team-alpha',
      agentId: 'a0dfb1ec',
      config: saved,
      snapshot: snap,
    });
    assert.equal(pDisabled.memberStatus, 'disabled');
    const disabledRem = teamRoles.buildPrivacySafeProxyReminder({
      cwd: path.join(ctx.wsA, 'src'),
      teamId: 'team-alpha',
      assistantId: 'bare:a0dfb1ec',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(disabledRem.includes('暂不启用') || disabledRem.includes('暂停参与'));
    assert.equal(disabledRem.includes('允许直接改文件'), false, 'disabled member must not receive active write permissions');
    assert.equal(disabledRem.includes('负责领域：'), false, 'disabled member must not receive active duties');

    // 2. 目录最深前缀覆盖命中
    const pDir = teamRoles.resolveEffectivePolicy({ cwd: nestedDir, config: saved, snapshot: snap });
    assert.equal(pDir.scope, 'directory');
    assert.deepEqual(pDir.rules, ['zh', 'backup', 'nogit']);

    // 3. 未知目录回退全局，且绝不写入隐藏文件
    const pUnknown = teamRoles.resolveEffectivePolicy({ cwd: ctx.wsUnknown, config: saved, snapshot: snap });
    assert.equal(pUnknown.scope, 'global');
    assert.deepEqual(pUnknown.rules, ['zh', 'report']);
    assert.deepEqual(fs.readdirSync(ctx.wsUnknown), [], 'unknown workspace must stay completely clean (decision 2A)');

    // 4. 校验无 icon 列旧库空字串回退 + 有 icon 列实时库原生图标透传
    assert.equal(snap.agents[0].icon, '', 'legacy schema without icon column must degrade cleanly to empty string');
    const iconDb = new DatabaseSync(ctx.dbPath);
    iconDb.exec('ALTER TABLE agent_metadata ADD COLUMN icon TEXT;');
    iconDb.prepare('UPDATE agent_metadata SET icon = ? WHERE id = ?').run('/api/assets/logos/ai-major/claude.svg', 'vps_claude_cc_remote');
    iconDb.prepare('UPDATE agent_metadata SET icon = ? WHERE id = ?').run('/api/assets/logos/ai-major/antigravity.svg', 'a9f3c21e');
    iconDb.close();
    const stWithIcons = teamRoles.getState(ctx.opts);
    const alphaMembers = stWithIcons.snapshot.teams[0].members;
    assert.equal(alphaMembers[0].icon, '/api/assets/logos/ai-major/claude.svg');
    assert.equal(alphaMembers[1].icon, '/api/assets/logos/ai-major/antigravity.svg');
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('snapshot + policy priority + zero pollution: ok');
}

function testNonDestructiveSyncAndNewAiOnboarding() {
  const ctx = createTempContext();
  try {
    const existingRuleFile = path.join(ctx.rulesBase, ctx.userDirId, `${encodeURIComponent('bare:vps_claude_cc_remote')}.zh-CN.md`);
    const originalBody = '【原有手写规则】\n1. 这段文字不能丢失。\n';
    fs.writeFileSync(existingRuleFile, originalBody, 'utf8');

    // 预置既有 Cursor & Antigravity hooks.json
    fs.mkdirSync(path.dirname(ctx.opts.cursorHooksPath), { recursive: true });
    fs.writeFileSync(ctx.opts.cursorHooksPath, JSON.stringify({
      version: 1,
      hooks: { preToolUse: [{ command: 'echo keep-existing-cursor-hook' }] },
    }, null, 2), 'utf8');
    fs.mkdirSync(path.dirname(ctx.opts.antigravityHooksPath), { recursive: true });
    fs.writeFileSync(ctx.opts.antigravityHooksPath, JSON.stringify({
      'existing-user-hook': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'echo keep' }] }] },
    }, null, 2), 'utf8');

    // 团队配置里显式加入新 AI Codex CLI (bare:8e1acf31)
    const res = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'nogit', 'lock'],
      protectedFiles: ['package.json', '.env'],
      members: [
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: true,
          memberRoles: ['核心攻坚', '方案拍板', '拆单派活', '审稿终验'],
          duties: ['fast_execution', 'text_writing'],
          permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
          checks: { dispatch7: true, review: true },
        },
        {
          assistantId: 'bare:8e1acf31',
          name: 'Codex CLI',
          isLead: false,
          memberRoles: ['轻改快办', '跑测取证'],
          duties: ['fast_execution', 'data_config'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: false },
          checks: { draft: true, nodone: true },
        },
      ],
    }, { ...ctx.opts, syncLocalHooks: true });

    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(`${existingRuleFile}${teamRoles.BACKUP_SUFFIX}`), 'existing assistant rule must be backed up once');
    const updatedText = fs.readFileSync(existingRuleFile, 'utf8');
    assert.ok(updatedText.includes(originalBody.trim()), 'original handwritten rule must remain intact');
    assert.ok(updatedText.includes(teamRoles.MARK_START) && updatedText.includes(teamRoles.MARK_END));
    assert.ok(updatedText.includes('协作角色：核心攻坚、方案拍板、拆单派活、审稿终验'));
    assert.ok(updatedText.includes('逻辑代码、文档文案'));
    assert.ok(updatedText.includes('禁止直接改文件'));

    // 新 AI Codex CLI 自动生成规则文件
    const codexRuleFile = path.join(ctx.rulesBase, ctx.userDirId, `${encodeURIComponent('bare:8e1acf31')}.zh-CN.md`);
    assert.equal(fs.existsSync(codexRuleFile), true, 'newly joined Codex CLI must receive assistant rule file automatically');
    const codexText = fs.readFileSync(codexRuleFile, 'utf8');
    assert.ok(codexText.includes('轻改快办、跑测取证'));
    assert.ok(codexText.includes('逻辑代码、配置数据'));

    // 验证 Cursor / Antigravity hooks 增量合并保留原钩子
    const curHooks = JSON.parse(fs.readFileSync(ctx.opts.cursorHooksPath, 'utf8'));
    assert.equal(curHooks.hooks.preToolUse.length, 2);
    assert.equal(curHooks.hooks.preToolUse[0].command, 'echo keep-existing-cursor-hook');
    const agyHooks = JSON.parse(fs.readFileSync(ctx.opts.antigravityHooksPath, 'utf8'));
    assert.ok(agyHooks['existing-user-hook'], 'existing antigravity hook must be kept');
    assert.ok(agyHooks['claudebridge-team-roles'], 'new antigravity hook block must be added');

    // 验证宿主 ~/.claude 未被触碰（不出现在任何 updated 列表里）
    assert.equal(res.sync.hooksUpdated.some((p) => p.includes('.claude')), false);

    // 二次幂等同步不应改写文件内容
    const res2 = teamRoles.syncRulesToTargets(res.config, { ...ctx.opts, syncLocalHooks: true });
    assert.equal(res2.assistantFilesUpdated.length, 0);
    assert.equal(res2.hooksUpdated.length, 0);
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('non-destructive sync + new AI auto-onboarding: ok');
}

function testPythonRuntimeGuardExecution() {
  const ctx = createTempContext();
  try {
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'nogit', 'lock'],
      protectedFiles: ['package.json', '.env'],
      members: [],
    }, ctx.opts);

    const guardPy = ctx.opts.guardScriptPath;
    const runPy = (args, stdinObj) => {
      const r = spawnSync('python', [guardPy, ...args], {
        input: stdinObj ? JSON.stringify(stdinObj) : '',
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(r.status, 0, r.stderr || r.stdout);
      return r.stdout;
    };

    // 1. ~/.claude 拦截 (claude/cursor/antigravity)
    const claudeDeny = JSON.parse(runPy(['guard', 'claude'], {
      tool_name: 'Read',
      tool_input: { file_path: 'C:/Users/alice/.claude/credentials.json' },
      cwd: ctx.wsUnknown,
    }));
    assert.equal(claudeDeny.hookSpecificOutput.permissionDecision, 'deny');

    const claudeSpaceCmdDeny = JSON.parse(runPy(['guard', 'claude'], {
      tool_name: 'Bash',
      tool_input: { command: 'cat .claude/settings.json' },
      cwd: ctx.wsUnknown,
    }));
    assert.equal(claudeSpaceCmdDeny.hookSpecificOutput.permissionDecision, 'deny');

    // 2. git commit 在 team-alpha (启用 nogit) 被询/拦，在 wsUnknown (未启用 nogit) 放行
    const gitTeam = JSON.parse(runPy(['guard', 'claude'], {
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m test' },
      cwd: ctx.wsA,
    }));
    assert.equal(gitTeam.hookSpecificOutput.permissionDecision, 'ask');

    const gitCursor = JSON.parse(runPy(['guard', 'cursor'], {
      tool_name: 'Shell',
      tool_input: { command: 'git commit -m test' },
      cwd: ctx.wsA,
    }));
    assert.equal(gitCursor.permission, 'deny');

    const gitUnknown = JSON.parse(runPy(['guard', 'claude'], {
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m test' },
      cwd: ctx.wsUnknown,
    }));
    assert.deepEqual(gitUnknown, {});

    // 3. 受保护文件：写入被拦，只读放行，未配置目录放行
    const protWrite = JSON.parse(runPy(['guard', 'antigravity'], {
      toolCall: { name: 'edit_file', args: { Path: path.join(ctx.wsA, 'package.json') } },
      cwd: ctx.wsA,
    }));
    assert.equal(protWrite.decision, 'deny');

    const protRead = JSON.parse(runPy(['guard', 'antigravity'], {
      toolCall: { name: 'read_file', args: { Path: path.join(ctx.wsA, 'package.json') } },
      cwd: ctx.wsA,
    }));
    assert.equal(protRead.decision, 'allow');

    const protUnknown = JSON.parse(runPy(['guard', 'antigravity'], {
      toolCall: { name: 'edit_file', args: { Path: path.join(ctx.wsUnknown, 'package.json') } },
      cwd: ctx.wsUnknown,
    }));
    assert.equal(protUnknown.decision, 'allow');

    // 4. remind 三端协议格式校验 & inheritRules 自动继承全局/目录更新
    const remAgy = JSON.parse(runPy(['remind', 'antigravity'], { cwd: ctx.wsA }));
    assert.ok(remAgy.injectSteps[0].systemMessage.systemMessage.includes('拦截 git 提交'));
    const remCur = JSON.parse(runPy(['remind', 'cursor'], { cwd: ctx.wsA }));
    assert.ok(remCur.additional_context.includes('受保护文件: package.json, .env'));

    const inhTeam = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      inheritRules: true,
      rules: null,
      protectedFiles: null,
      members: [
        { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, memberRoles: ['核心攻坚', '拆单派活'], duties: ['fast_execution'] },
      ],
    }, ctx.opts);
    assert.equal(inhTeam.ok, true);
    const afterGlobal = teamRoles.saveGlobalConfig({
      globalDefaults: { rules: ['zh', 'nogit', 'lock'], protectedFiles: ['secret.json'] },
    }, ctx.opts);
    const pInh = teamRoles.resolveEffectivePolicy({
      cwd: ctx.wsA,
      teamId: 'team-alpha',
      agentId: 'vps_claude_cc_remote',
      config: afterGlobal.config,
    });
    assert.equal(pInh.scope, 'team');
    assert.equal(pInh.memberRole, '核心攻坚、拆单派活');
    assert.deepEqual(pInh.memberRoles, ['核心攻坚', '拆单派活']);
    assert.deepEqual(pInh.rules, ['zh', 'nogit', 'lock']);
    assert.deepEqual(pInh.protectedFiles, ['secret.json']);
    const pyInh = JSON.parse(runPy(['guard', 'claude'], {
      tool_name: 'Edit',
      tool_input: { file_path: path.join(ctx.wsA, 'secret.json') },
      cwd: ctx.wsA,
    }));
    assert.equal(pyInh.hookSpecificOutput.permissionDecision, 'deny', 'inheritRules team must enforce latest global protectedFiles in Python guard');
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('python 3.7 runtime guard execution: ok');
}

async function testPrivacySafeProxyReminderAndAcpInjection() {
  const ctx = createTempContext();
  try {
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'nogit', 'lock'],
      protectedFiles: ['C:\\Users\\alice\\work\\.env', 'config/settings.json'],
      members: [
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: true,
          memberRoles: ['核心攻坚', '方案拍板'],
          duties: ['fast_execution', 'ui_shader_vfx'],
          permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
          checks: { dispatch7: true, review: true },
        },
      ],
    }, ctx.opts);

    const rem = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(rem.includes('核心攻坚、方案拍板'));
    assert.ok(rem.includes('逻辑代码、界面动效'));
    assert.ok(rem.includes('禁止直接改文件'));
    assert.ok(rem.includes('.env'));
    assert.equal(/[A-Za-z]:\\/.test(rem), false, 'remote reminder must contain zero Windows drive letters');
    assert.equal(/AppData|alice|Administrator|UTC\+8|北京时间/i.test(rem), false, 'remote reminder must contain zero local fingerprints');

    // 验证停用状态远程提醒也必须抑制写权限与工作领域
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh'],
      protectedFiles: [],
      members: [
        {
          assistantId: 'bare:a0dfb1ec',
          name: 'Cursor',
          isLead: false,
          status: 'disabled',
          memberRoles: ['主力开发'],
          duties: ['fast_execution'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: false },
        },
      ],
    }, ctx.opts);
    const remDisabled = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      assistantId: 'bare:a0dfb1ec',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(remDisabled.includes('暂不启用'));
    assert.equal(remDisabled.includes('直接改文件'), false, 'disabled remote reminder must suppress active write permissions');
    assert.equal(remDisabled.includes('负责领域：'), false, 'disabled remote reminder must suppress active duties');

    // 恢复团队给后续 acp-stdio-proxy 校验
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'nogit', 'lock'],
      protectedFiles: ['C:\\Users\\alice\\work\\.env', 'config/settings.json'],
      members: [
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: true,
          memberRoles: ['核心攻坚', '方案拍板'],
          duties: ['fast_execution', 'ui_shader_vfx'],
          permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
          checks: { dispatch7: true, review: true },
        },
      ],
    }, ctx.opts);

    // 验证 acp-stdio-proxy runProxy 集成：第一轮给完整块，第二轮给精简汇报提醒
    const inS = new PassThrough();
    const outS = new PassThrough();
    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    const forwarded = [];
    let buf = '';
    childStdin.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        forwarded.push(msg);
        if (msg.method === 'session/new') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'S-ROLE-1' } })}\n`);
        } else if (msg.method === 'session/prompt') {
          childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        }
      }
    });

    const p = acpProxy.runProxy({
      argv: ['--cc-remote', 'mock-cc', '--roles', ctx.opts.storePath],
      inStream: inS,
      outStream: outS,
      skipMcpPreflight: true,
      spawnImpl: () => {
        const em = new EventEmitter();
        em.stdin = childStdin;
        em.stdout = childStdout;
        em.stderr = childStderr;
        em.kill = () => {};
        em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 20));
        return em;
      },
    });

    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: ctx.wsA, mcpServers: [] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'S-ROLE-1', prompt: [{ type: 'text', text: '首轮任务' }] } })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'S-ROLE-1', prompt: [{ type: 'text', text: '次轮继续' }] } })}\n`);
    inS.end();
    await p;

    const prompts = forwarded.filter((m) => m.method === 'session/prompt');
    assert.equal(prompts.length, 2);
    assert.ok(prompts[0].params.prompt[0].text.includes('<team-roles-policy>'));
    assert.ok(prompts[0].params.prompt[0].text.includes('核心攻坚、方案拍板'));
    assert.equal(/[A-Za-z]:\\/.test(prompts[0].params.prompt[0].text), false);
    assert.ok(prompts[1].params.prompt[0].text.includes('本轮继续执行已勾选规则'));
  } finally {
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('privacy-safe proxy reminder + acp injection: ok');
}

async function testAsarPatchAndServerHttpE2e() {
  const ctx = createTempContext();
  const tmpAsarDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tr-asar-'));

  // 构造最小 mock ASAR 并验证 teamRolesPanel 开关控制静态代理与前端脚本注入
  const vm = require('node:vm');
  const mockStatic = [
    '"use strict";',
    'const http = require("node:http");',
    'function isDesktopPairingAuth() { return true; }',
    'function getRemoteIp() { return "127.0.0.1"; }',
    'async function probeCoreUser() { return true; }',
    'function respondJson(res, s, b) { res.writeHead(s); res.end(JSON.stringify(b)); }',
    'function forwardToBackend() {}',
    'async function handle(req, res, opts) {',
    '  if (req.url.startsWith("/api/") || req.url.startsWith("/api?") || req.url === "/login" || req.url === "/logout") {',
    '    forwardToBackend(req, res, opts.backendPort);',
    '    return;',
    '  }',
    '}',
    'module.exports = { handle };',
  ].join('\n');
  const patchedStatic = patch.injectStaticServer(mockStatic, {
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-tr-test',
    features: { quotaWidget: false, mediaInlinePlayer: false, teamRolesPanel: true },
  });
  assert.ok(patchedStatic && patchedStatic.includes('/api/__cb/team-roles'), 'static proxy must mount /api/__cb/team-roles');
  new vm.Script(patchedStatic, { filename: 'static-server-check.js' });

  const scriptOn = patch.buildInjectedScript({
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-tr-test',
    features: { teamRolesPanel: true, quotaWidget: false, mediaInlinePlayer: false },
  });
  assert.ok(scriptOn.includes('__CB_AIONUI_TEAM_ROLES__'), 'enabled teamRolesPanel must inject frontend module');

  const scriptOff = patch.buildInjectedScript({
    mediaBaseUrl: 'http://127.0.0.1:3080',
    mediaToken: 'tok-tr-test',
    features: {
      teamRolesPanel: false,
      compactTeamTabs: false,
      projectFolders: false,
      composerPrefs: false,
      agentConnectButtons: false,
      efficiencyViz: false,
      quotaWidget: false,
      mediaInlinePlayer: false,
    },
  });
  assert.equal(scriptOff.includes('__CB_AIONUI_TEAM_ROLES__'), false, 'disabled all role-slice features must omit frontend module');

  // 隔离启动 server/server.js 实测 /__takt/team-roles/* 鉴权与闭环读写
  const port = await findFreePort();
  const mcpPort = await findFreePort();
  const edaPort = await findFreePort();
  const child = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    cwd: root,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CLAUDEBRIDGE_PORT: String(port),
      CLAUDEBRIDGE_MCP_PORT: String(mcpPort),
      CLAUDEBRIDGE_EDA_PORT: String(edaPort),
      CLAUDEBRIDGE_HOME: ctx.dataHome,
      TAKT_HOME: ctx.dataHome,
      APPDATA: ctx.appDataDir,
      USERPROFILE: ctx.home,
      HOME: ctx.home,
      CLAUDEBRIDGE_ENABLE_AIONUI_PATCH_GUARD: '0',
      CLAUDEBRIDGE_AIONUI_PLUGIN_DIR: PLUGIN_ROOT,
    },
  });

  try {
    const testSecret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(ctx.dataHome, 'media-auth-secret'), `${testSecret}\n`, 'utf8');
    const tok = crypto.createHmac('sha256', testSecret).update('aionui-local-media-v1').digest('hex');

    await waitPort(port, 20000);
    assert.ok(tok.length >= 16, 'isolated media token must exist');

    // 跨站无 tok 拒绝 (403)
    const denied = await httpRequest(port, 'GET', '/__takt/team-roles/state', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(denied.status, 403);

    // 跨源 Origin 无 tok 的 OPTIONS 与 POST 必须被拒绝 (403)
    const deniedOpt = await httpRequest(port, 'OPTIONS', '/__takt/team-roles/team', {
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(deniedOpt.status, 403);

    const deniedPostOrigin = await httpRequest(port, 'POST', '/__takt/team-roles/team', {
      headers: { origin: 'null', 'sec-fetch-site': 'cross-site' },
      body: { teamId: 'team-alpha' },
    });
    assert.equal(deniedPostOrigin.status, 403);

    // 合法 tok + AionUi 跨源 Origin (null / 127.0.0.1:25808) 必须放行预检 (204) 与 POST (200)
    const okOptNull = await httpRequest(port, 'OPTIONS', `/__takt/team-roles/team?tok=${encodeURIComponent(tok)}`, {
      headers: {
        origin: 'null',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    assert.equal(okOptNull.status, 204);
    assert.equal(okOptNull.headers['access-control-allow-origin'], '*');
    assert.ok(String(okOptNull.headers['access-control-allow-methods'] || '').includes('POST'));
    assert.equal(okOptNull.headers['access-control-allow-private-network'], 'true');

    const okOptHttp = await httpRequest(port, 'OPTIONS', `/__takt/team-roles/team?tok=${encodeURIComponent(tok)}`, {
      headers: { origin: 'http://127.0.0.1:25808' },
    });
    assert.equal(okOptHttp.status, 204);

    const okPostNull = await httpRequest(port, 'POST', `/__takt/team-roles/test-cold-start?tok=${encodeURIComponent(tok)}`, {
      headers: { origin: 'null', 'sec-fetch-site': 'cross-site' },
      body: { cwd: ctx.wsUnknown },
    });
    assert.equal(okPostNull.status, 200);
    assert.equal(okPostNull.json.ok, true);
    assert.equal(okPostNull.headers['access-control-allow-origin'], '*');

    // 跨站合法 tok 放行 (200)
    const stRes = await httpRequest(port, 'GET', `/__takt/team-roles/state?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(stRes.status, 200);
    assert.equal(stRes.json.ok, true);
    assert.equal(stRes.json.snapshot.teams.length, 1);
    assert.equal(stRes.json.catalogs.roleDefs.length, 8);
    assert.equal(stRes.json.catalogs.duties.length, 8);
    assert.equal(stRes.json.catalogs.permissions.length, 4);

    // POST 保存团队配置 -> 写盘并编译规则
    const saveRes = await httpRequest(port, 'POST', `/__takt/team-roles/team?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: {
        teamId: 'team-alpha',
        name: '项目团队 Alpha',
        workspace: ctx.wsA,
        rules: ['zh', 'report', 'nogit'],
        protectedFiles: [],
        members: [],
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.ok, true);
    assert.equal(fs.existsSync(ctx.opts.storePath), true);

    const sumRes = await httpRequest(port, 'GET', '/api/team-roles/summary');
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.json.ok, true);
    assert.equal(sumRes.json.configured, true);
    assert.equal(sumRes.json.totalRuleCount, 8);
    assert.equal(sumRes.json.guardExists, true);

    const healthRes = await httpRequest(port, 'GET', '/api/team-roles/session-health');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.json.ok, true);

    const effRes = await httpRequest(port, 'GET', `/__takt/team-roles/efficiency?tok=${encodeURIComponent(tok)}&teamId=team-alpha`, {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(effRes.status, 200);
    assert.equal(effRes.json.ok, true);
    assert.ok(effRes.json.teamMembers && typeof effRes.json.teamMembers === 'object');

    const slimPreviewRes = await httpRequest(port, 'GET', '/api/team-roles/db-slim/preview');
    assert.equal(slimPreviewRes.status, 200);
    assert.equal(slimPreviewRes.json.ok, true);

    const swapHttpRes = await httpRequest(port, 'POST', '/api/team-roles/team/swap-leader', {
      body: {
        teamId: 'team-alpha',
        newLeadSlotId: 's2',
        newLeadAssistantId: 'bare:a9f3c21e',
      },
    });
    assert.equal(swapHttpRes.status, 200);
    assert.equal(swapHttpRes.json.ok, true);
    assert.equal(swapHttpRes.json.newLeadSlotId, 's2');
    assert.equal(swapHttpRes.json.config.teams['team-alpha'].members[0].assistantId, 'bare:a9f3c21e');
    assert.equal(swapHttpRes.json.config.teams['team-alpha'].members[0].isLead, true);

    // swap back to s1 before project save tests below
    const swapBackRes = await httpRequest(port, 'POST', `/__takt/team-roles/team/swap-leader?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { teamId: 'team-alpha', newLeadSlotId: 's1', newLeadAssistantId: 'bare:vps_claude_cc_remote' },
    });
    assert.equal(swapBackRes.status, 200);
    assert.equal(swapBackRes.json.ok, true);

    // POST 冷启动测试 & 单聊接口端到端保存
    const convSave = await httpRequest(port, 'POST', `/__takt/team-roles/conversation?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: {
        conversationId: 'conv-e2e-9',
        name: '独立调试单聊',
        workspace: ctx.wsA,
        rules: ['zh'],
        memberRoles: ['主力开发', '轻改快办'],
      },
    });
    assert.equal(convSave.status, 200);
    assert.equal(convSave.json.ok, true);
    assert.equal(convSave.json.conversationId, 'conv-e2e-9');
    assert.deepEqual(
      convSave.json.config.conversations['conv-e2e-9'].roles,
      ['主力开发', '轻改快办'],
    );

    const coldRes = await httpRequest(port, 'POST', `/__takt/team-roles/test-cold-start?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { cwd: ctx.wsUnknown },
    });
    assert.equal(coldRes.status, 200);
    assert.equal(coldRes.json.effective.scope, 'global');
    assert.equal(coldRes.json.wouldTouchRepoFiles, false);

    // POST 项目文件夹全链路 HTTP E2E
    const projSave = await httpRequest(port, 'POST', `/__takt/team-roles/project?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: {
        name: '核心业务项目',
        workspace: ctx.wsA,
        color: 'green',
        pinned: true,
        defaultLeadId: 'bare:vps_claude_cc_remote',
        primaryTeamId: 'team-alpha',
        members: [
          { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', isLead: true, enabled: true },
          { assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, enabled: false },
        ],
      },
    });
    assert.equal(projSave.status, 200);
    assert.equal(projSave.json.ok, true);
    const pid = projSave.json.projectId;
    assert.ok(pid);

    const pinRes = await httpRequest(port, 'POST', `/__takt/team-roles/item/pin?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { kind: 'conversation', id: 'conv-e2e-9', pinned: true },
    });
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.json.ok, true);

    const archRes = await httpRequest(port, 'POST', `/__takt/team-roles/item/archive?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { kind: 'conversation', id: 'conv-e2e-9', archived: true },
    });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.json.ok, true);

    const srchAll = await httpRequest(port, 'GET', `/__takt/team-roles/search?tok=${encodeURIComponent(tok)}&q=${encodeURIComponent('独立调试')}&scope=archived&projectId=${encodeURIComponent(pid)}`);
    assert.equal(srchAll.status, 200);
    assert.equal(srchAll.json.ok, true);
    assert.equal(srchAll.json.items.some((x) => x.id === 'conv-e2e-9' && x.archived === true), true);

    const cleanRes = await httpRequest(port, 'POST', `/__takt/team-roles/item/cleanup?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { kind: 'conversation', id: 'conv-e2e-9' },
    });
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.json.ok, true);

    const projDel = await httpRequest(port, 'POST', `/__takt/team-roles/project/delete?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { id: pid },
    });
    assert.equal(projDel.status, 200);
    assert.equal(projDel.json.removed, true);

    // POST 分工方案保存、设默认、状态读取与删除 HTTP E2E
    const dpSave = await httpRequest(port, 'POST', '/api/team-roles/division-preset/save', {
      body: {
        name: 'HTTP标准协同',
        kind: 'team',
        setAsDefault: true,
        members: [
          {
            assistantId: 'bare:a9f3c21e',
            name: 'Antigravity',
            isLead: true,
            status: 'active',
            memberRoles: ['方案拍板', '主力开发'],
            duties: ['fast_execution', 'ui_shader_vfx'],
            permissions: { allowDirectWrite: true, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: true },
            checks: { dispatch7: true, review: true, delegate_heavy: true, parallel_burst: true },
          },
          {
            assistantId: 'bare:vps_claude_cc_remote',
            name: 'VPS Claude (主脑)',
            isLead: false,
            status: 'active',
            memberRoles: ['核心攻坚', '审稿终验'],
            duties: ['fast_execution'],
            permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: false, hasVisualAccept: false },
            checks: { draft: true, nodone: true, quiet_wait: true },
          },
        ],
      },
    });
    assert.equal(dpSave.status, 200);
    assert.equal(dpSave.json.ok, true);
    const dpId = dpSave.json.preset.id;
    assert.ok(dpId);
    assert.equal(dpSave.json.defaultTeamPresetId, dpId);

    const stAfterDp = await httpRequest(port, 'GET', '/api/team-roles/state');
    assert.equal(stAfterDp.status, 200);
    assert.equal(stAfterDp.json.config.defaultTeamPresetId, dpId);
    assert.equal(stAfterDp.json.config.divisionPresets.some((p) => p.id === dpId && p.name === 'HTTP标准协同'), true);

    const dpClrDef = await httpRequest(port, 'POST', `/__takt/team-roles/division-preset/default?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { kind: 'team', presetId: '' },
    });
    assert.equal(dpClrDef.status, 200);
    assert.equal(dpClrDef.json.defaultTeamPresetId, '');

    const dpSetDef = await httpRequest(port, 'POST', `/__takt/team-roles/division-preset/default?tok=${encodeURIComponent(tok)}`, {
      headers: { 'sec-fetch-site': 'cross-site' },
      body: { kind: 'team', presetId: dpId },
    });
    assert.equal(dpSetDef.status, 200);
    assert.equal(dpSetDef.json.defaultTeamPresetId, dpId);

    const dpDel = await httpRequest(port, 'POST', '/api/team-roles/division-preset/delete', {
      body: { id: dpId },
    });
    assert.equal(dpDel.status, 200);
    assert.equal(dpDel.json.ok, true);
    assert.equal(dpDel.json.defaultTeamPresetId, '');
    assert.equal(dpDel.json.divisionPresets.some((p) => p.id === dpId), false);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 250));
    fs.rmSync(tmpAsarDir, { recursive: true, force: true });
    fs.rmSync(ctx.base, { recursive: true, force: true });
  }
  console.log('asar static proxy + isolated server e2e: ok');
}

async function testFastPaceRuleAndSessionHealth() {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-health-'));
  const absentDir = path.join(tmp, 'no-aion');
  try {
    // 1. 无 AionUi 库时安全返回 available=false 且绝不创建目录
    const missing = teamRoles.readAionUiSessionHealth({ appDataDir: absentDir });
    assert.equal(missing.ok, true);
    assert.equal(missing.available, false);
    assert.equal(fs.existsSync(absentDir), false, 'readAionUiSessionHealth must not create empty AppData dir');

    // 2. fast_pace + delegate_heavy + quiet_wait 同步与冷启动脱敏提醒
    const ctx = createTempContext();
    try {
      const saved = teamRoles.saveTeamConfig({
        teamId: 'team-fast',
        name: '高速协同团队',
        workspace: ctx.wsA,
        rules: ['zh', 'report', 'fast_pace'],
        protectedFiles: [],
        members: [
          { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, checks: { dispatch7: true, review: true, delegate_heavy: true } },
          { assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, checks: { draft: true, nodone: true, quiet_wait: true } },
        ],
      }, ctx.opts);
      assert.equal(saved.ok, true);
      assert.equal(teamRoles.MEMBER_CHECK_CATALOG.lead.length, 4);
      assert.ok(teamRoles.MEMBER_CHECK_CATALOG.lead.some((c) => c.key === 'parallel_burst'));
      const reminder = teamRoles.buildPrivacySafeProxyReminder({
        cwd: ctx.wsA,
        assistantId: 'bare:vps_claude_cc_remote',
        isFirstTurn: true,
        storePath: ctx.opts.storePath,
      });
      assert.match(reminder, /高效节拍/);
      assert.match(reminder, /轻控分流/);
      assert.match(reminder, /并发提速/);
      assert.match(reminder, /内置轻量只读子代理/);
      assert.match(reminder, /按需/);
      assert.match(reminder, /不强制/);
      assert.match(reminder, /Agent\(subagent_type="Explore"/);
      assert.match(reminder, /general-purpose/);
      assert.ok(!/flash_lite|invoke_subagent/i.test(reminder), 'Claude reminder must not contain Antigravity subagent tool names');
      assert.match(reminder, /轻单·3项/);
      assert.match(reminder, /立即(?:正式)?解散/);
      assert.match(reminder, /协作节拍：/);
      assert.match(reminder, /双池并行/);
      // 非队长 Antigravity 队友也必须收到其原生强制子代理提示，且不混入 Claude 工具名
      const agyMateRem = teamRoles.buildPrivacySafeProxyReminder({
        cwd: ctx.wsA,
        assistantId: 'bare:a9f3c21e',
        isFirstTurn: true,
        storePath: ctx.opts.storePath,
      });
      assert.match(agyMateRem, /invoke_subagent/);
      assert.match(agyMateRem, /research/);
      assert.match(agyMateRem, /Gemini Helium \(High\)/);
      assert.match(agyMateRem, /self/);
      assert.match(agyMateRem, /run_workflow/);
      assert.match(agyMateRem, /按需/);
      assert.match(agyMateRem, /不强制/);
      const agyBlock = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', saved.config);
      assert.match(agyBlock, /invoke_subagent/);
      assert.match(agyBlock, /run_workflow/);
      // 独立单聊在全局启用 fast_pace 时，即使无团队绑定也必须收到对应客户端的强制子代理提示
      teamRoles.saveGlobalConfig({
        globalDefaults: {
          rules: ['zh', 'report', 'fast_pace'],
          protectedFiles: [],
        },
      }, ctx.opts);
      const soloAgyRem = teamRoles.buildPrivacySafeProxyReminder({
        cwd: path.join(ctx.base, 'unmatched-solo-ws'),
        assistantId: 'bare:a9f3c21e',
        isFirstTurn: true,
        storePath: ctx.opts.storePath,
      });
      assert.match(soloAgyRem, /invoke_subagent/);
      assert.match(soloAgyRem, /按需/);
      assert.match(soloAgyRem, /不强制/);
      const aionRuleText = fs.readFileSync(saved.sync.assistantFilesUpdated[0], 'utf8');
      assert.match(aionRuleText, /双池并行/);
      assert.match(aionRuleText, /轻单 3 项/);
      assert.match(aionRuleText, /临时分身/);

      // 3. 含大 base64 会话的只读 SQLite 体检统计
      const dbPath = path.join(tmp, 'mock-aion.db');
      const db = new DatabaseSync(dbPath);
      db.exec(`
        CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, agents TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, content TEXT, created_at INTEGER);
      `);
      db.prepare('INSERT INTO conversations (id, name) VALUES (?, ?)').run('conv-heavy', '重负载主脑会话');
      db.prepare('INSERT INTO conversations (id, name) VALUES (?, ?)').run('conv-light', '轻会话');
      db.prepare('INSERT INTO teams (id, name, agents) VALUES (?, ?, ?)').run(
        't1',
        '研发团队',
        JSON.stringify([{ conversation_id: 'conv-heavy', name: '主脑', role: 'lead' }]),
      );
      const bigImgPayload = JSON.stringify({ type: 'image', source: { type: 'base64', data: 'A'.repeat(1100000) } });
      const ins = db.prepare('INSERT INTO messages (conversation_id, content, created_at) VALUES (?, ?, ?)');
      for (let i = 0; i < 35; i += 1) ins.run('conv-heavy', bigImgPayload, 1000 + i);
      ins.run('conv-light', 'hello world', 2000);
      db.close();

      const health = teamRoles.readAionUiSessionHealth({ aionUiDbPath: dbPath, warnMb: 30, criticalMb: 100 });
      assert.equal(health.ok, true);
      assert.equal(health.available, true);
      assert.equal(health.totalSessions, 2);
      assert.equal(health.warnCount, 1);
      assert.equal(health.criticalCount, 0);
      assert.equal(health.status, 'warn');
      assert.equal(health.sessions[0].id, 'conv-heavy');
      assert.equal(health.sessions[0].teamLabel, '研发团队 · 主脑');
      assert.equal(health.sessions[0].level, 'warn');
      assert.ok(health.sessions[0].imageRatioPct >= 95);

      const healthAsync = await teamRoles.readAionUiSessionHealthAsync({ aionUiDbPath: dbPath, warnMb: 30, criticalMb: 100 });
      assert.equal(healthAsync.ok, true);
      assert.equal(healthAsync.available, true);
      assert.equal(healthAsync.totalSessions, 2);
    } finally {
      fs.rmSync(ctx.base, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('fast_pace rule + read-only session health: ok');
}

async function main() {
  testNoThemesRedline();
  testStandaloneEngineWithoutAionUi();
  testSnapshotPolicyAndZeroRepoPollution();
  testNonDestructiveSyncAndNewAiOnboarding();
  testPythonRuntimeGuardExecution();
  await testFastPaceRuleAndSessionHealth();
  testMandatorySubagentGuardAndEfficiency();
  testBlindReviewPitfallAndGuardCompactGate();
  await testGuardHardeningAndNeutrality();
  testProjectFoldersLifecycleAndSearch();
  await testPrivacySafeProxyReminderAndAcpInjection();
  await testDisabledMemberMessageBlocking();
  await testDivisionPresetsAndAutoInheritance();
  await testRenameSnapshotsAndMandatoryReviewGate();
  await testPreWorkCouncilAndUiEnhancements();
  await testAsarPatchAndServerHttpE2e();
  console.log(JSON.stringify({ ok: true, suite: 'aionui-team-roles' }));
}

function testProjectFoldersLifecycleAndSearch() {
  const { DatabaseSync } = require('node:sqlite');
  const ctx = createTempContext();
  const wsB = path.join(ctx.base, 'workspace_beta');
  fs.mkdirSync(wsB, { recursive: true });
  try {
    // 补充 second team + conversations + messages 表到 mock sqlite 库
    const db = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY,
          name TEXT,
          type TEXT,
          pinned INTEGER DEFAULT 0,
          extra TEXT,
          updated_at INTEGER
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT,
          msg_id TEXT,
          type TEXT,
          content TEXT,
          position TEXT,
          status TEXT,
          hidden INTEGER DEFAULT 0,
          created_at INTEGER,
          backend_turn_id TEXT
        );
      `);
      const teamAlphaAgents = [
        { slot_id: 's1', name: 'VPS Claude (主脑)', role: 'lead', backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote', model: 'opus', conversation_id: 'conv-ta-lead' },
        { slot_id: 's2', name: 'Antigravity', role: 'teammate', backend: 'antigravity', assistant_id: 'bare:a9f3c21e', model: 'gemini', conversation_id: 'conv-ta-2' },
        { slot_id: 's3', name: 'Cursor', role: 'teammate', backend: 'cursor', assistant_id: 'bare:a0dfb1ec', model: 'default', conversation_id: 'conv-ta-3' },
      ];
      db.prepare('UPDATE teams SET agents = ? WHERE id = ?').run(JSON.stringify(teamAlphaAgents), 'team-alpha');
      const teamBetaAgents = [
        { slot_id: 'slot-b1', role: 'lead', name: 'Antigravity', backend: 'antigravity', assistant_id: 'a9f3c21e', conversation_id: 'conv-tb-lead' },
        { slot_id: 'slot-b2', role: 'teammate', name: 'VPS Claude (主脑)', backend: 'custom', assistant_id: 'vps_claude_cc_remote', conversation_id: 'conv-tb-2' },
      ];
      db.prepare('INSERT INTO teams (id, name, workspace, lead_agent_id, agents, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('team-beta', '研发团队 Beta', ctx.wsA, 'slot-b1', JSON.stringify(teamBetaAgents), 20000);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('conv-solo-1', '独立单聊', 'acp', JSON.stringify({ workspace: ctx.wsA, backend: 'cursor', customAgentId: 'bare:a0dfb1ec' }), 15000);
      db.prepare('INSERT INTO conversations (id, name, type, pinned, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('conv-native-pin', '原生置顶会话', 'acp', 1, JSON.stringify({ workspace: ctx.wsA, backend: 'cursor' }), 14500);
      db.prepare('INSERT INTO conversations (id, name, type, pinned, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('conv-native-unpin', '原生取消置顶会话', 'acp', 1, JSON.stringify({ workspace: ctx.wsA, backend: 'cursor', pinned: false }), 14000);
      db.prepare('INSERT INTO messages (id, conversation_id, type, content, hidden, created_at) VALUES (?, ?, ?, ?, 0, ?)')
        .run('m-1', 'conv-ta-lead', 'text', JSON.stringify({ content: '发现关键 ShaderPipelineFix 渲染管线告警' }), 12000);
      db.prepare('INSERT INTO messages (id, conversation_id, type, content, hidden, created_at) VALUES (?, ?, ?, ?, 0, ?)')
        .run('m-2', 'conv-solo-1', 'text', '纯单聊排查 AlphaBodyToken 问题', 16000);
    } finally {
      db.close();
    }

    // 先将 team-alpha 保存，含定制成员 roles 与停用成员
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '研发团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report'],
      protectedFiles: ['AGENTS.md'],
      members: [
        { slotId: 'slot-lead', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, memberRoles: ['核心攻坚', '拆单派活'], permissions: { allowDirectWrite: true } },
        { slotId: 'slot-agy', assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, memberRoles: ['主力开发'] },
      ],
    }, ctx.opts);

    // 1. bootstrapProjectsFromSnapshot 自动归组
    const bootRes = teamRoles.bootstrapProjectsFromSnapshot({}, ctx.opts);
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.createdCount, 1);
    const projAId = bootRes.projects[0].id;
    assert.equal(bootRes.projects[0].primaryTeamId, 'team-beta');

    // 2. saveProjectConfig 停用团队成员并验证状态同步
    const saveP = teamRoles.saveProjectConfig({
      id: projAId,
      name: '主项目A',
      workspace: ctx.wsA,
      color: 'amber',
      pinned: true,
      primaryTeamId: 'team-alpha',
      defaultLeadId: 'bare:vps_claude_cc_remote',
      members: [
        { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', isLead: true, enabled: true },
        { assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, enabled: false },
      ],
    }, ctx.opts);
    assert.equal(saveP.ok, true);
    assert.equal(saveP.config.teams['team-alpha'].members.find((m) => m.assistantId === 'bare:a9f3c21e').status, 'disabled');

    // 重新启用 -> 恢复 active
    const reEnable = teamRoles.saveProjectConfig({
      id: projAId,
      name: '主项目A',
      workspace: ctx.wsA,
      primaryTeamId: 'team-alpha',
      defaultLeadId: 'bare:vps_claude_cc_remote',
      members: [
        { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', isLead: true, enabled: true },
        { assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, enabled: true },
      ],
    }, ctx.opts);
    assert.equal(reEnable.config.teams['team-alpha'].members.find((m) => m.assistantId === 'bare:a9f3c21e').status, 'active');

    // 3. recordTeamHandover: 由 team-alpha 交接给 team-beta，并归档 team-alpha
    const hoRes = teamRoles.recordTeamHandover({
      projectId: projAId,
      oldTeamId: 'team-alpha',
      newTeamId: 'team-beta',
      newLeadId: 'bare:a9f3c21e',
      workspace: ctx.wsA,
    }, ctx.opts);
    assert.equal(hoRes.ok, true);
    assert.equal(hoRes.project.primaryTeamId, 'team-beta');
    assert.equal(hoRes.project.archivedTeamIds.includes('team-alpha'), true);
    assert.equal(hoRes.config.teams['team-beta'].members.find((m) => m.assistantId === 'bare:a9f3c21e').isLead, true);

    // 3b. archiveOld: false 时不得将旧团队移入 archivedTeamIds
    const hoKeepRes = teamRoles.recordTeamHandover({
      projectId: projAId,
      oldTeamId: 'team-beta',
      newTeamId: 'team-gamma',
      newLeadId: 'bare:vps_claude_cc_remote',
      archiveOld: false,
      workspace: ctx.wsA,
    }, ctx.opts);
    assert.equal(hoKeepRes.ok, true);
    assert.equal(hoKeepRes.project.archivedTeamIds.includes('team-beta'), false, 'archiveOld:false must not archive old team');

    // 3c. swapTeamLeaderInPlace: 原地切换队长并 100% 保留 messages 与置顶状态
    const dbPrep = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      dbPrep.prepare('INSERT OR REPLACE INTO conversations (id, name, type, extra, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('conv-ta-lead', '主脑对话', 'acp', JSON.stringify({ teamId: 'team-alpha', slot_id: 's1', role: 'lead' }), 15000);
      dbPrep.prepare('INSERT OR REPLACE INTO conversations (id, name, type, extra, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('conv-ta-2', '队员对话', 'antigravity', JSON.stringify({ teamId: 'team-alpha', slot_id: 's2', role: 'teammate' }), 15000);
      dbPrep.prepare('INSERT OR IGNORE INTO messages (id, conversation_id, type, content, hidden, created_at) VALUES (?, ?, ?, ?, 0, ?)')
        .run('m-3', 'conv-ta-2', 'text', '原地换队长保留记录测试消息', 15100);
    } finally {
      dbPrep.close();
    }
    teamRoles.setItemArchiveState({ kind: 'team', id: 'team-alpha', archived: false, projectId: projAId }, ctx.opts);
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '研发团队 Alpha',
      workspace: ctx.wsA,
      members: [
        { slotId: 's1', conversationId: 'conv-ta-lead', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, status: 'active' },
        { slotId: 's2', conversationId: 'conv-ta-2', assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, status: 'active' },
        { slotId: 's3', conversationId: 'conv-ta-3', assistantId: 'bare:a0dfb1ec', name: 'Cursor', isLead: false, status: 'disabled' },
      ],
    }, ctx.opts);

    const disabledSwap = teamRoles.swapTeamLeaderInPlace({
      teamId: 'team-alpha',
      newLeadSlotId: 's3',
      newLeadAssistantId: 'bare:a0dfb1ec',
    }, ctx.opts);
    assert.equal(disabledSwap.ok, false);
    assert.equal(disabledSwap.error, 'TARGET_MEMBER_DISABLED');

    const okSwap = teamRoles.swapTeamLeaderInPlace({
      teamId: 'team-alpha',
      newLeadSlotId: 's2',
      newLeadAssistantId: 'bare:a9f3c21e',
    }, ctx.opts);
    assert.equal(okSwap.ok, true);
    assert.equal(okSwap.newLeadSlotId, 's2');

    const dbVerify = new DatabaseSync(ctx.opts.aionUiDbPath, { readOnly: true });
    try {
      const tRow = dbVerify.prepare('SELECT lead_agent_id, agents FROM teams WHERE id = ?').get('team-alpha');
      assert.equal(tRow.lead_agent_id, 's2');
      const ags = JSON.parse(tRow.agents);
      assert.equal(ags[0].slot_id, 's2');
      assert.equal(ags[0].role, 'lead');
      assert.equal(ags.find((a) => a.slot_id === 's1').role, 'teammate');
      const c1 = JSON.parse(dbVerify.prepare('SELECT extra FROM conversations WHERE id = ?').get('conv-ta-lead').extra);
      const c2 = JSON.parse(dbVerify.prepare('SELECT extra FROM conversations WHERE id = ?').get('conv-ta-2').extra);
      assert.equal(c1.role, 'teammate');
      assert.equal(c2.role, 'lead');
      const msgsTa = dbVerify.prepare("SELECT id, content FROM messages WHERE conversation_id IN ('conv-ta-lead', 'conv-ta-2') ORDER BY id").all();
      assert.equal(msgsTa.length, 2);
      assert.ok(msgsTa.some((m) => m.id === 'm-1' && m.content.includes('ShaderPipelineFix')));
      assert.ok(msgsTa.some((m) => m.id === 'm-3' && m.content === '原地换队长保留记录测试消息'));
    } finally {
      dbVerify.close();
    }
    teamRoles.setItemArchiveState({ kind: 'team', id: 'team-alpha', archived: true, projectId: projAId }, ctx.opts);

    // 4. 置顶 + 跨项目移动 + 全文正文搜索
    const projB = teamRoles.saveProjectConfig({
      name: '工具项目B',
      workspace: wsB,
      color: 'purple',
      members: [{ assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', isLead: true, enabled: true }],
    }, ctx.opts);
    assert.equal(projB.ok, true);

    teamRoles.setItemPinState({ kind: 'conversation', id: 'conv-solo-1', pinned: true }, ctx.opts);
    teamRoles.moveItemToProject({ kind: 'conversation', id: 'conv-solo-1', projectId: projB.projectId }, ctx.opts);

    const stNow = teamRoles.getState(ctx.opts);
    assert.equal(stNow.snapshot.pinnedConvIds.includes('conv-solo-1'), true);
    assert.equal(stNow.snapshot.pinnedConvIds.includes('conv-native-pin'), true, 'native pinned=1 conversation must sync into pinnedConvIds');
    assert.equal(stNow.snapshot.pinnedConvIds.includes('conv-native-unpin'), false, 'extra.pinned=false must override pinned=1 column');
    assert.equal(stNow.snapshot.conversations.find((c) => c.id === 'conv-native-pin').pinned, true);
    assert.equal(stNow.snapshot.conversations.find((c) => c.id === 'conv-native-unpin').pinned, false);

    // globalDefaults.inputPrefs 默认值、保存、部分更新保留规则、非法值回退
    assert.deepEqual(stNow.config.globalDefaults.inputPrefs, { followUpMode: 'queue', sendKey: 'enter' });
    const gSave1 = teamRoles.saveGlobalConfig({
      globalDefaults: {
        rules: ['zh', 'report'],
        protectedFiles: ['AGENTS.md'],
        inputPrefs: { followUpMode: 'immediate', sendKey: 'ctrl_enter' },
      },
    }, ctx.opts);
    assert.equal(gSave1.ok, true);
    assert.deepEqual(gSave1.config.globalDefaults.inputPrefs, { followUpMode: 'immediate', sendKey: 'ctrl_enter' });
    const gSave2 = teamRoles.saveGlobalConfig({
      globalDefaults: { inputPrefs: { followUpMode: 'bad_mode', sendKey: 'enter' } },
    }, ctx.opts);
    assert.equal(gSave2.ok, true);
    assert.deepEqual(gSave2.config.globalDefaults.inputPrefs, { followUpMode: 'queue', sendKey: 'enter' });
    assert.equal(gSave2.config.globalDefaults.rules.includes('zh'), true);
    assert.equal(gSave2.config.globalDefaults.protectedFiles.includes('AGENTS.md'), true);
    const sProjA = stNow.snapshot.projects.find((p) => p.id === projAId);
    const sProjB = stNow.snapshot.projects.find((p) => p.id === projB.projectId);
    assert.equal(sProjA.convIds.includes('conv-solo-1'), false, 'moved conversation must not duplicate in source workspace project');
    assert.equal(sProjB.convIds.includes('conv-solo-1'), true);

    // 全文消息搜索：团队子消息映射到归档团队 team-alpha
    const msgSearchArch = teamRoles.searchDialogs({ q: 'ShaderPipelineFix', scope: 'archived' }, ctx.opts);
    assert.equal(msgSearchArch.ok, true);
    assert.equal(msgSearchArch.items.some((x) => x.kind === 'team' && x.id === 'team-alpha' && x.archived === true && x.snippet.includes('ShaderPipelineFix')), true);

    // 按项目范围搜索单聊消息
    const msgSearchProjB = teamRoles.searchDialogs({ q: 'AlphaBodyToken', scope: 'active', projectId: projB.projectId }, ctx.opts);
    assert.equal(msgSearchProjB.items.some((x) => x.kind === 'conversation' && x.id === 'conv-solo-1'), true);
    const msgSearchProjA = teamRoles.searchDialogs({ q: 'AlphaBodyToken', scope: 'active', projectId: projAId }, ctx.opts);
    assert.equal(msgSearchProjA.items.length, 0);

    // 5. 归档/激活团队与项目、cleanupDeletedItem、deleteProjectConfig
    teamRoles.setItemArchiveState({ kind: 'team', id: 'team-alpha', archived: false, projectId: projAId, activateAsPrimary: true }, ctx.opts);
    assert.equal(teamRoles.getState(ctx.opts).snapshot.projects.find((p) => p.id === projAId).primaryTeamId, 'team-alpha');

    teamRoles.setItemArchiveState({ kind: 'project', id: projB.projectId, archived: true }, ctx.opts);
    assert.equal(teamRoles.getState(ctx.opts).snapshot.projects.find((p) => p.id === projB.projectId).archived, true);

    teamRoles.cleanupDeletedItem({ kind: 'conversation', id: 'conv-solo-1' }, ctx.opts);
    assert.equal(teamRoles.getState(ctx.opts).snapshot.pinnedConvIds.includes('conv-solo-1'), false);

    const delP = teamRoles.deleteProjectConfig({ id: projAId }, ctx.opts);
    assert.equal(delP.removed, true);
    assert.ok(delP.config.teams['team-alpha'], 'deleting project folder must preserve existing team configs');

    // 6. 校验 aionui-team-roles.js 严格 ES5（去注释与引号字符串后不得含 => / const / let / 反引号）
    const frontPath = pluginPublic('aionui-team-roles.js');
    const frontSrc = fs.readFileSync(frontPath, 'utf8');
    const stripped = frontSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')
      .replace(/'(?:\\.|[^'\\])*'/g, "''")
      .replace(/"(?:\\.|[^"\\])*"/g, '""');
    assert.equal(/=>/.test(stripped), false, 'frontend must remain strict ES5 (no arrow functions)');
    assert.equal(/\b(?:const|let)\b/.test(stripped), false, 'frontend must remain strict ES5 (no const/let)');
    assert.equal(/`/.test(stripped), false, 'frontend must remain strict ES5 (no template literals)');

    // 7. 校验官方 Agents 连接/断开按钮及细粒度开关门控存在
    assert.ok(frontSrc.includes('syncAgentManagementButtons'), 'missing syncAgentManagementButtons');
    assert.ok(frontSrc.includes('agent-management-official-section'), 'missing official section selector');
    assert.ok(frontSrc.includes('cb-tr-agent-conn-btn'), 'missing connect/disconnect button class');
    assert.ok(frontSrc.includes('/api/agents/'), 'missing /api/agents/ endpoint');
    assert.ok(frontSrc.includes('/enabled'), 'missing /enabled toggle call');
    assert.ok(frontSrc.includes('/health-check'), 'missing /health-check reconnect probe');
    assert.ok(frontSrc.includes('enableProjectFolders'), 'missing enableProjectFolders gate');
    assert.ok(frontSrc.includes('enableComposerPrefs'), 'missing enableComposerPrefs gate');
    assert.ok(frontSrc.includes('enableAgentConnect'), 'missing enableAgentConnect gate');
    assert.ok(frontSrc.includes('syncTeamPickerRecheckButtons'), 'missing syncTeamPickerRecheckButtons');
    assert.ok(frontSrc.includes('recheckManagedAgent'), 'missing recheckManagedAgent');
    assert.ok(frontSrc.includes('maybeAutoRecoverQuotaOfflineAgents'), 'missing maybeAutoRecoverQuotaOfflineAgents');
    assert.ok(frontSrc.includes('cb-tr-picker-recheck-btn'), 'missing cb-tr-picker-recheck-btn class');
    assert.ok(frontSrc.includes('cb:ai-limits-updated'), 'missing cb:ai-limits-updated listener');

    // 7b. 提取并单测限流恢复判定与添加成员重测逻辑（纯函数行为校验）
    const fnMapQuota = frontSrc.match(/function mapManagedAgentToQuotaId\([\s\S]*?\n  \}/);
    const fnLimitOffline = frontSrc.match(/function isQuotaLimitOfflineAgent\([\s\S]*?\n  \}/);
    const fnQuotaRecov = frontSrc.match(/function isQuotaToolRecovered\([\s\S]*?\n  \}/);
    const fnCanRecheck = frontSrc.match(/function canOfferPickerRecheck\([\s\S]*?\n  \}/);
    assert.ok(fnMapQuota && fnLimitOffline && fnQuotaRecov && fnCanRecheck, 'missing quota recovery helper functions');
    const qSandbox = {};
    vm.runInNewContext(`${fnMapQuota[0]}\n${fnLimitOffline[0]}\n${fnQuotaRecov[0]}\n${fnCanRecheck[0]}`, qSandbox);

    assert.equal(qSandbox.mapManagedAgentToQuotaId({ id: 'vps_claude_cc_remote', name: 'VPS Claude (主脑)', backend: 'custom', agent_source: 'custom', agent_type: 'acp' }), 'claude');
    assert.equal(qSandbox.mapManagedAgentToQuotaId({ id: 'a9f3c21e', name: 'Antigravity', backend: 'antigravity', agent_source: 'builtin', agent_type: 'antigravity' }), '');
    assert.equal(qSandbox.mapManagedAgentToQuotaId({ id: 'custom_agy', name: 'My Agy Proxy', backend: 'custom', agent_source: 'custom', command: 'agy' }), '');

    assert.equal(qSandbox.isQuotaLimitOfflineAgent({
      id: 'vps_claude_cc_remote',
      enabled: true,
      status: 'offline',
      last_check_error_code: 'session_send_failed',
      last_check_error_message: "Agent internal error (code -32603): Internal error: You've hit your weekly limit · resets 3am (America/Los_Angeles)",
    }), true);
    assert.equal(qSandbox.isQuotaLimitOfflineAgent({
      id: '145a4e5c',
      enabled: true,
      status: 'offline',
      last_check_error_code: 'auth_required',
      last_check_error_message: 'Agent reachable but requires login/authorization',
    }), false);
    assert.equal(qSandbox.isQuotaLimitOfflineAgent({
      id: 'vps_claude_cc_remote',
      enabled: false,
      status: 'offline',
      last_check_error_code: 'session_send_failed',
      last_check_error_message: 'weekly limit',
    }), false);
    assert.equal(qSandbox.isQuotaLimitOfflineAgent({
      id: 'vps_claude_cc_remote',
      enabled: true,
      status: 'online',
      last_check_error_code: 'session_send_failed',
      last_check_error_message: 'weekly limit',
    }), false);

    assert.equal(qSandbox.isQuotaToolRecovered({
      tools: [{
        id: 'claude',
        status: 'ok',
        stale: false,
        windows: [
          { kind: 'fiveHour', label: '5h 窗口', remainingPercent: 100 },
          { kind: 'sevenDay', label: '本周总额', remainingPercent: 100 },
          { kind: 'scoped-fable', label: 'Fable', remainingPercent: 0 },
        ],
      }],
    }, 'claude'), true);
    assert.equal(qSandbox.isQuotaToolRecovered({
      tools: [{
        id: 'claude',
        status: 'ok',
        stale: false,
        windows: [
          { kind: 'fiveHour', label: '5h 窗口', remainingPercent: 100 },
          { kind: 'sevenDay', label: '本周总额', remainingPercent: 0 },
        ],
      }],
    }, 'claude'), false);
    const baseNow = 1797425700000;
    assert.equal(qSandbox.isQuotaToolRecovered({
      tools: [{
        id: 'claude',
        status: 'ok',
        stale: true,
        windows: [
          { kind: 'fiveHour', label: '5h 窗口', remainingPercent: 100 },
          { kind: 'sevenDay', label: '本周总额', remainingPercent: 100 },
        ],
      }],
    }, 'claude', { failureAt: baseNow - 6 * 60 * 1000, now: baseNow }), true);
    assert.equal(qSandbox.isQuotaToolRecovered({
      tools: [{
        id: 'claude',
        status: 'ok',
        stale: true,
        windows: [
          { kind: 'fiveHour', label: '5h 窗口', remainingPercent: 100 },
          { kind: 'sevenDay', label: '本周总额', remainingPercent: 100 },
        ],
      }],
    }, 'claude', { failureAt: baseNow - 60 * 1000, now: baseNow }), false);
    assert.equal(qSandbox.isQuotaToolRecovered({
      tools: [{
        id: 'claude',
        status: 'limited',
        stale: true,
        windows: [
          { kind: 'fiveHour', label: '5h 窗口', remainingPercent: 15 },
          { kind: 'sevenDay', label: '本周总额', remainingPercent: 100 },
        ],
      }],
    }, 'claude', { failureAt: baseNow - 10 * 60 * 1000, now: baseNow }), false);

    assert.equal(qSandbox.canOfferPickerRecheck({ id: 'vps_claude_cc_remote', enabled: true, team_capable: true, agent_source: 'custom', agent_type: 'acp', status: 'offline', last_check_error_code: 'session_send_failed' }, null), true);
    assert.equal(qSandbox.canOfferPickerRecheck({ id: '145a4e5c', enabled: true, team_capable: false, agent_source: 'builtin', agent_type: 'acp', status: 'offline', last_check_error_code: 'auth_required' }, null), false);
    assert.equal(qSandbox.canOfferPickerRecheck({ id: '632f31d2', enabled: true, team_capable: true, agent_source: 'internal', agent_type: 'aionrs', status: 'offline', last_check_error_code: 'no_provider' }, null), false);
    assert.equal(qSandbox.canOfferPickerRecheck({ id: '2d23ff1c', enabled: true, team_capable: true, agent_source: 'builtin', agent_type: 'acp', status: 'missing', last_check_error_code: 'command_not_found' }, null), false);

    // 7c. 校验侧栏重建防空白、状态自动重连、签名覆盖与原生项目分组去重
    assert.ok(frontSrc.includes('function buildSidebarContentSig('), 'missing buildSidebarContentSig');
    assert.ok(frontSrc.includes('function refreshRemoteState('), 'missing refreshRemoteState');
    assert.ok(frontSrc.includes('function runInPlaceTeamLeaderSwap('), 'missing runInPlaceTeamLeaderSwap');
    assert.ok(frontSrc.includes('/team/swap-leader'), 'missing /team/swap-leader call');
    assert.ok(frontSrc.includes('archiveOld: false'), 'handover must preserve old team with archiveOld: false');
    assert.ok(frontSrc.includes('if (sig === lastSidebarSig && bodyEl.childNodes.length > 0) return;'), 'missing empty-body sidebar rebuild guard');
    assert.ok(frontSrc.includes('ownedProjKeys'), 'missing ownedProjKeys for native project folder dedupe');
    assert.ok(frontSrc.includes('.workspace-collapse'), 'missing native .workspace-collapse dedupe selector');
    assert.ok(frontSrc.includes('function renderDivisionPresetBar('), 'missing renderDivisionPresetBar');
    assert.ok(frontSrc.includes('/division-preset/save'), 'missing /division-preset/save call');
    assert.ok(frontSrc.includes('/division-preset/delete'), 'missing /division-preset/delete call');
    assert.ok(frontSrc.includes('/division-preset/default'), 'missing /division-preset/default call');
    assert.ok(frontSrc.includes('function renderModalRoutingBody('), 'missing renderModalRoutingBody');
    assert.ok(frontSrc.includes('function applyPendingRoutingItem('), 'missing applyPendingRoutingItem');
    assert.ok(frontSrc.includes('/routing/switch'), 'missing /routing/switch call');
    assert.ok(frontSrc.includes('/routing/pending-switches'), 'missing /routing/pending-switches call');
    const routingSectionIdx = frontSrc.indexOf('var ROUTING_TIER_KEYS =');
    assert.ok(routingSectionIdx > 0, 'missing routing UI block');
    const routingUiSlice = frontSrc.slice(routingSectionIdx, frontSrc.indexOf('function addMembersSequentially('));
    assert.equal(/\b(const|let)\s+/.test(routingUiSlice), false, 'routing UI block must stay strict ES5');
    assert.equal(/=>/.test(routingUiSlice), false, 'routing UI block must not use arrow functions');
    assert.equal(/`/.test(routingUiSlice), false, 'routing UI block must not use template literals');
    assert.ok(frontSrc.includes('cb-tr-scope cb-tr-route-pop'), 'quick route popover must mount .cb-tr-scope');
    assert.ok(frontSrc.includes('applyThemeAttrs(pop)'), 'quick route popover must apply theme attrs');
    assert.ok(frontSrc.includes('/agent/rename'), 'missing /agent/rename call');
    assert.ok(frontSrc.includes('renameAgentOpen'), 'missing inline renameAgentOpen state');
    const syncFnSrc = frontSrc.match(/function syncProjectFoldersSidebar\([\s\S]*?\n    bodyEl\.innerHTML = '';/);
    assert.ok(syncFnSrc, 'missing syncProjectFoldersSidebar header body');
    assert.ok(syncFnSrc[0].includes("if (!toggle) {\n      lastSidebarSig = '';\n      return;\n    }"), 'must clear lastSidebarSig when toggle unmounted');
    assert.ok(syncFnSrc[0].includes("if (createdOrMoved) {\n      lastSidebarSig = '';\n    }"), 'must clear lastSidebarSig when sidebar recreated or moved');

    const fnBuildSig = frontSrc.match(/function buildSidebarContentSig\([\s\S]*?\n  \}/);
    const fnSetDedupe = frontSrc.match(/function setDedupeAttr\([\s\S]*?\n  \}/);
    const fnSyncDedupe = frontSrc.match(/function syncSidebarDedupe\([\s\S]*?\n  \}/);
    assert.ok(fnBuildSig && fnSetDedupe && fnSyncDedupe, 'missing sidebar sig/dedupe functions');

    function makeMockNode(tag, attrs = {}, text = '') {
      const el = {
        tagName: tag.toUpperCase(),
        attrs: { ...attrs },
        children: [],
        parentNode: null,
        textContent: text,
        style: {},
        classList: {
          contains: (cls) => String(el.attrs.class || '').split(/\s+/).includes(cls),
        },
        getAttribute: (k) => (k in el.attrs ? el.attrs[k] : null),
        setAttribute: (k, v) => { el.attrs[k] = String(v); },
        hasAttribute: (k) => (k in el.attrs),
        removeAttribute: (k) => { delete el.attrs[k]; },
        appendChild: (ch) => { ch.parentNode = el; el.children.push(ch); return ch; },
        get nextElementSibling() {
          if (!el.parentNode) return null;
          const idx = el.parentNode.children.indexOf(el);
          return (idx >= 0 && idx + 1 < el.parentNode.children.length) ? el.parentNode.children[idx + 1] : null;
        },
        closest: (sel) => {
          let cur = el;
          while (cur) {
            if (sel === '#cb-tr-proj-sidebar' && cur.attrs.id === 'cb-tr-proj-sidebar') return cur;
            if (sel === '.group' && cur.classList.contains('group')) return cur;
            if (sel === '[data-cb-deduped="1"]' && cur.attrs['data-cb-deduped'] === '1') return cur;
            cur = cur.parentNode;
          }
          return null;
        },
        querySelectorAll: (sel) => {
          const out = [];
          const sels = sel.split(',').map((s) => s.trim());
          const matchOne = (n, s) => {
            if (s === '[data-cb-deduped="1"]') return n.attrs['data-cb-deduped'] === '1';
            if (s === '.workspace-collapse') return n.classList.contains('workspace-collapse');
            if (s === '.sider-section-label') return n.classList.contains('sider-section-label');
            if (s === '.truncate') return n.classList.contains('truncate');
            const mPref = /^\[data-testid\^="([^"]+)"\]$/.exec(s);
            if (mPref) return String(n.attrs['data-testid'] || '').startsWith(mPref[1]);
            return false;
          };
          const walk = (n) => {
            for (const c of n.children) {
              if (sels.some((s) => matchOne(c, s))) out.push(c);
              walk(c);
            }
          };
          walk(el);
          return out;
        },
        querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      };
      return el;
    }

    const sbSandbox = {
      remoteState: null,
      lastNativePinSig: '',
      nativePinRefreshTimer: null,
      lastNativeItemsSig: '',
      nativeItemsRefreshTimer: null,
      refreshRemoteState: () => {},
      setTimeout,
      clearTimeout,
    };
    vm.runInNewContext(`${fnBuildSig[0]}\n${fnSetDedupe[0]}\n${fnSyncDedupe[0]}`, sbSandbox);

    const baseSigInput = {
      stateReady: true,
      stateError: false,
      curRoute: '/team/t1|',
      filterText: '',
      renameId: '',
      archProjectsOpen: false,
      otherArchOpen: false,
      archTeamIds: [],
      pinTeamIds: ['t1'],
      pinConvIds: [],
      projCollapsedCache: {},
      projArchiveOpenCache: {},
      projects: [{ id: 'p1', name: 'XX', color: 'blue', pinned: false, archived: false, primaryTeamId: 't1', teamIds: ['t1'], convIds: ['c1'], archivedTeamIds: [], archivedConvIds: [] }],
      teams: [{ id: 't1', name: '主脑团队' }],
      convs: [{ id: 'c1', name: '数值调优' }, { id: 'c2', name: '其他单聊' }],
    };
    const sigBase = sbSandbox.buildSidebarContentSig(baseSigInput);
    const sigRenamedProj = sbSandbox.buildSidebarContentSig({
      ...baseSigInput,
      projects: [{ ...baseSigInput.projects[0], name: 'XX2' }],
    });
    const sigRenamedTeam = sbSandbox.buildSidebarContentSig({
      ...baseSigInput,
      teams: [{ id: 't1', name: '新团队名' }],
    });
    const sigMovedConv = sbSandbox.buildSidebarContentSig({
      ...baseSigInput,
      projects: [{ ...baseSigInput.projects[0], convIds: ['c2'] }],
    });
    const sigLoading = sbSandbox.buildSidebarContentSig({ ...baseSigInput, stateReady: false });
    assert.notEqual(sigBase, sigRenamedProj, 'project rename must invalidate sidebar sig');
    assert.notEqual(sigBase, sigRenamedTeam, 'team rename must invalidate sidebar sig');
    assert.notEqual(sigBase, sigMovedConv, 'conversation move must invalidate sidebar sig');
    assert.notEqual(sigBase, sigLoading, 'stateReady change must invalidate sidebar sig');

    const mountParent = makeMockNode('div');
    const teamWrap = makeMockNode('div');
    const toggleEl = makeMockNode('div', { 'data-testid': 'team-section-toggle' });
    teamWrap.appendChild(toggleEl);
    mountParent.appendChild(teamWrap);

    const projSecBox = makeMockNode('div', { class: 'min-w-0' });
    const projSecLbl = makeMockNode('div', { class: 'sider-section-label' }, '项目');
    const nxOuter = makeMockNode('div', { class: 'min-w-0' });
    const nxWc = makeMockNode('div', { class: 'workspace-collapse min-w-0' });
    nxWc.appendChild(makeMockNode('span', { class: 'truncate' }, 'NX'));
    nxOuter.appendChild(nxWc);
    projSecBox.appendChild(projSecLbl);
    projSecBox.appendChild(nxOuter);
    mountParent.appendChild(projSecBox);

    sbSandbox.syncSidebarDedupe(toggleEl, mountParent, {}, {}, true, { nx: true, xx: true });
    assert.equal(nxOuter.getAttribute('data-cb-deduped'), '1', 'native owned workspace group NX should be hidden');
    assert.equal(projSecLbl.getAttribute('data-cb-deduped'), '1', 'empty native 项目 header should be hidden');

    const extraOuter = makeMockNode('div', { class: 'min-w-0' });
    const extraWc = makeMockNode('div', { class: 'workspace-collapse min-w-0' });
    extraWc.appendChild(makeMockNode('span', { class: 'truncate' }, 'UnownedProj'));
    extraOuter.appendChild(extraWc);
    projSecBox.appendChild(extraOuter);
    sbSandbox.syncSidebarDedupe(toggleEl, mountParent, {}, {}, true, { nx: true, xx: true });
    assert.equal(nxOuter.getAttribute('data-cb-deduped'), '1', 'owned NX stays hidden');
    assert.equal(extraOuter.getAttribute('data-cb-deduped'), null, 'unowned project group remains visible');
    assert.equal(projSecLbl.getAttribute('data-cb-deduped'), null, '项目 header stays visible when unowned group exists');

    // 8. 校验云桥台规则弹窗包含输入框偏好设置
    const rulesModalPath = path.join(root, 'server', 'public', 'claudebridge-rules-modal.js');
    const rulesModalSrc = fs.readFileSync(rulesModalPath, 'utf8');
    assert.ok(rulesModalSrc.includes('inputPrefs'), 'rules modal missing inputPrefs');
    assert.ok(rulesModalSrc.includes('followUpMode'), 'rules modal missing followUpMode');
    assert.ok(rulesModalSrc.includes('sendKey'), 'rules modal missing sendKey');

    // 9. 校验原生建单聊 / 建团队保留 bare: 助手前缀
    assert.ok(frontSrc.includes('function ensureNativeAssistantId('), 'missing ensureNativeAssistantId');
    const convFnMatch = frontSrc.match(/function createNativeConversation\([\s\S]*?\n  \}/);
    assert.ok(convFnMatch, 'missing createNativeConversation');
    assert.ok(convFnMatch[0].includes('ensureNativeAssistantId('), 'createNativeConversation must call ensureNativeAssistantId');
    assert.equal(convFnMatch[0].includes('stripBarePrefix('), false, 'createNativeConversation must not strip bare: prefix');
    const payloadFnMatch = frontSrc.match(/function buildNativeAgentPayload\([\s\S]*?\n  \}/);
    assert.ok(payloadFnMatch, 'missing buildNativeAgentPayload');
    assert.ok(payloadFnMatch[0].includes('ensureNativeAssistantId('), 'buildNativeAgentPayload must call ensureNativeAssistantId');
    assert.equal(payloadFnMatch[0].includes('stripBarePrefix('), false, 'buildNativeAgentPayload must not strip bare: prefix');

    const stripFnMatch = frontSrc.match(/function stripBarePrefix\([\s\S]*?\n  \}/);
    const ensureFnMatch = frontSrc.match(/function ensureNativeAssistantId\([\s\S]*?\n  \}/);
    assert.ok(stripFnMatch && ensureFnMatch, 'missing assistant id helper functions');
    const sandbox = {
      remoteState: {
        snapshot: {
          agents: [
            { id: 'vps_claude_cc_remote', assistantId: 'bare:vps_claude_cc_remote' },
            { id: 'a9f3c21e', assistantId: 'bare:a9f3c21e' },
          ],
        },
      },
    };
    vm.runInNewContext(`${stripFnMatch[0]}\n${ensureFnMatch[0]}`, sandbox);
    assert.equal(sandbox.ensureNativeAssistantId('bare:vps_claude_cc_remote'), 'bare:vps_claude_cc_remote');
    assert.equal(sandbox.ensureNativeAssistantId('vps_claude_cc_remote'), 'bare:vps_claude_cc_remote');
    assert.equal(sandbox.ensureNativeAssistantId('BARE:a9f3c21e'), 'bare:a9f3c21e');
    assert.equal(sandbox.ensureNativeAssistantId(''), '');

    // 10. 校验助手在线状态解析、候选列表过滤与 SQLite 扩展列读取
    const fmtFnMatch = frontSrc.match(/function formatAgentOfflineLabel\([\s\S]*?\n  \}/);
    const avFnMatch = frontSrc.match(/function resolveAgentAvailability\([\s\S]*?\n  \}/);
    const candFnMatch = frontSrc.match(/function collectProjectSoloCandidates\([\s\S]*?\n  \}/);
    assert.ok(fmtFnMatch && avFnMatch && candFnMatch, 'missing agent availability/candidate functions');
    const avSandbox = {
      agentConnState: {
        byId: {
          a9f3c21e: { id: 'a9f3c21e', status: 'online', enabled: true },
          cc126dd5: { id: 'cc126dd5', status: 'online', enabled: true },
        },
      },
      remoteState: {
        snapshot: {
          agents: [
            { id: 'vps_claude_cc_remote', assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', backend: 'custom', agentType: 'acp', checkStatus: 'offline', checkErrorCode: 'session_send_failed', checkErrorMessage: "You've hit your weekly limit", supportsTeam: true },
            { id: '632f31d2', assistantId: 'bare:632f31d2', name: 'Aion CLI', backend: '', agentType: 'aionrs', checkStatus: 'offline', checkErrorCode: 'no_provider', checkErrorMessage: 'No model provider is configured', supportsTeam: true },
            { id: 'a9f3c21e', assistantId: 'bare:a9f3c21e', name: 'Antigravity', backend: 'antigravity', agentType: 'antigravity', checkStatus: 'online', supportsTeam: true },
            { id: 'cc126dd5', assistantId: 'bare:cc126dd5', name: 'Gemini CLI', backend: 'gemini', agentType: 'acp', checkStatus: 'online', supportsTeam: true },
            { id: '54c5ccf0', assistantId: 'bare:54c5ccf0', name: 'Kilo', backend: 'kilo', agentType: 'acp', checkStatus: '', supportsTeam: true },
          ],
        },
      },
    };
    vm.runInNewContext(`${stripFnMatch[0]}\n${ensureFnMatch[0]}\n${fmtFnMatch[0]}\n${avFnMatch[0]}\n${candFnMatch[0]}`, avSandbox);
    const avOnline = avSandbox.resolveAgentAvailability('bare:a9f3c21e');
    assert.equal(avOnline.state, 'online');
    assert.equal(avOnline.usableForSolo, true);
    assert.equal(avOnline.usableForTeam, true);
    const avLimit = avSandbox.resolveAgentAvailability('vps_claude_cc_remote');
    assert.equal(avLimit.state, 'offline');
    assert.equal(avLimit.label, '额度受限');
    assert.equal(avLimit.usableForTeam, false);
    const avNoProv = avSandbox.resolveAgentAvailability('632f31d2');
    assert.equal(avNoProv.state, 'offline');
    assert.equal(avNoProv.label, '未配模型');
    assert.equal(avNoProv.usableForSolo, false);
    assert.equal(avNoProv.usableForTeam, false);

    const cands = avSandbox.collectProjectSoloCandidates({
      id: 'proj_nx',
      name: 'NX',
      defaultLeadId: 'bare:vps_claude_cc_remote',
      members: [
        { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', enabled: true },
        { assistantId: 'bare:632f31d2', name: 'Aion CLI', enabled: true },
      ],
    });
    assert.equal(cands[0].bareId, 'a9f3c21e', 'online agent must sort before offline project members');
    assert.equal(cands[1].bareId, 'cc126dd5', 'all online agents should appear first');
    assert.equal(cands.some((c) => c.bareId === '54c5ccf0'), false, 'untested unknown agents outside project must be excluded');

    // 验证 readAionUiSnapshot 从含扩展状态列的 SQLite 正确读出状态
    const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-tr-ext-'));
    try {
      const extAppData = path.join(extDir, 'AppData', 'Roaming');
      const extAion = path.join(extAppData, 'AionUi', 'aionui');
      fs.mkdirSync(extAion, { recursive: true });
      const extDb = new DatabaseSync(path.join(extAion, 'aionui-backend.db'));
      extDb.exec(`
        CREATE TABLE system_settings (user_id TEXT, language TEXT);
        CREATE TABLE agent_metadata (id TEXT PRIMARY KEY, name TEXT, backend TEXT, agent_type TEXT, agent_source TEXT, enabled INTEGER, command TEXT, icon TEXT, behavior_policy TEXT, last_check_status TEXT, last_check_error_code TEXT, last_check_error_message TEXT, sort_order INTEGER);
      `);
      extDb.prepare('INSERT INTO system_settings VALUES (?, ?)').run('user_test', 'zh-CN');
      extDb.prepare('INSERT INTO agent_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'a9f3c21e', 'Antigravity', 'antigravity', 'antigravity', 'builtin', 1, '', '', '{"supports_team":true}', 'online', null, null, 1
      );
      extDb.prepare('INSERT INTO agent_metadata VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'vps_claude_cc_remote', 'VPS Claude', 'custom', 'acp', 'custom', 1, '', '', '{"supports_team":false}', 'offline', 'session_send_failed', 'weekly limit', 2
      );
      extDb.close();
      const adapter = requirePlugin('server/team-roles-aionui-adapter');
      const snapExt = adapter.readAionUiSnapshot({ homedir: extDir, appDataDir: extAppData });
      assert.equal(snapExt.ok, true);
      const ag1 = snapExt.agents.find((x) => x.id === 'a9f3c21e');
      const ag2 = snapExt.agents.find((x) => x.id === 'vps_claude_cc_remote');
      assert.equal(ag1.checkStatus, 'online');
      assert.equal(ag1.supportsTeam, true);
      assert.equal(ag2.checkStatus, 'offline');
      assert.equal(ag2.checkErrorCode, 'session_send_failed');
      assert.equal(ag2.checkErrorMessage, 'weekly limit');
      assert.equal(ag2.supportsTeam, false);
    } finally {
      try { fs.rmSync(extDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    // 11. 校验停用成员顶栏右对齐展示、悬停/选中虚线态、分屏按选中态门控及防踢回逻辑
    const escAttrMatch = frontSrc.match(/function escapeAttrSelectorVal\([\s\S]*?\n  \}/);
    const cssFnMatch = frontSrc.match(/function buildDisabledMembersCss\([\s\S]*?\n  \}/);
    const syncHiddenMatch = frontSrc.match(/function syncHiddenMembersView\([\s\S]*?\n  \}/);
    assert.ok(escAttrMatch && cssFnMatch && syncHiddenMatch, 'missing disabled member CSS/sync functions');

    const cssSandbox = {};
    vm.runInNewContext(`${escAttrMatch[0]}\n${cssFnMatch[0]}`, cssSandbox);
    assert.equal(cssSandbox.buildDisabledMembersCss([]), '');

    const disabledCss = cssSandbox.buildDisabledMembersCss(['slot-claude', 'slot-cursor']);
    assert.ok(disabledCss.includes('[data-testid="team-tab-slot-claude"], [data-testid="team-tab-slot-cursor"] { order: 100 !important;'));
    assert.ok(disabledCss.includes('[data-testid="team-tab-slot-claude"] { margin-left: auto !important; margin-inline-start: auto !important; }'));
    assert.equal(disabledCss.includes('[data-testid="team-tab-slot-cursor"] { margin-left: auto'), false, 'only the first disabled slot may carry margin-left: auto');
    assert.equal(/\[data-testid="team-tab-slot-(?:claude|cursor)"\]\s*\{[^}]*display:\s*none/i.test(disabledCss), false, 'disabled tabs must stay visible in team bar');
    assert.ok(disabledCss.includes('[data-testid="team-tab-drag-slot-claude"], [data-testid="team-tab-drag-slot-cursor"] { display: none !important; }'));
    assert.ok(disabledCss.includes('body:not(:has([data-testid="team-tab-slot-claude"][data-active="true"])) [data-slot-id="slot-claude"]'));
    assert.ok(disabledCss.includes('body:not(:has([data-testid="team-tab-slot-claude"][data-active="true"])) [data-testid="activity-board-column"][data-lane-id="slot-claude"]'));
    assert.ok(disabledCss.includes('[data-testid="team-tab-slot-claude"][data-active="false"]'));
    const activeRuleMatch = disabledCss.match(/\[data-testid="team-tab-slot-claude"\]\[data-active="true"\][^{]*\{([^}]*)\}/);
    assert.ok(activeRuleMatch, 'missing [data-active="true"] dashed rule for disabled tabs');
    assert.ok(activeRuleMatch[1].includes('border-style: dashed !important;'));
    assert.equal(activeRuleMatch[1].includes('border-color'), false, 'active disabled tab must keep native inline --mc border-color');

    assert.ok(syncHiddenMatch[0].includes('buildDisabledMembersCss('), 'syncHiddenMembersView must use buildDisabledMembersCss');
    assert.ok(syncHiddenMatch[0].includes('userPickedTabInTeamVisit'), 'syncHiddenMembersView must guard against kicking back after user click');
    assert.ok(syncHiddenMatch[0].includes('lastLandedTeamId'), 'syncHiddenMembersView must track initial team landing once per visit');
    assert.ok(frontSrc.includes('function syncDisabledSendboxes('), 'missing syncDisabledSendboxes');
    assert.ok(frontSrc.includes('function installDisabledSendboxGuard('), 'missing installDisabledSendboxGuard');
    assert.ok(frontSrc.includes('cb-tr-disabled-send-ov'), 'missing disabled sendbox overlay CSS class');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* Windows sqlite handle delay */ }
  }
  console.log('project folders lifecycle + es5 + full-text search: ok');
}

async function testDisabledMemberMessageBlocking() {
  const ctx = createTempContext();
  try {
    const leadSlot = '01a24781-aa17-7d62-b289-264ecc1ae607';
    const agySlot = '01a24781-aa51-7f93-87c0-b03fc50d1cd3';
    const curSlot = '01a24781-aaa5-7ff0-a389-d3cc06df5c90';

    // 给 mock AionUi 数据库写入团队 conversation_id，验证自动回填
    const db = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      db.prepare('UPDATE teams SET agents = ? WHERE id = ?').run(JSON.stringify([
        { slot_id: leadSlot, name: 'VPS Claude (主脑)', role: 'lead', backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote', conversation_id: 'conv-lead-disabled' },
        { slot_id: agySlot, name: 'Antigravity', role: 'teammate', backend: 'antigravity', assistant_id: 'bare:a9f3c21e', conversation_id: 'conv-agy-active' },
        { slot_id: curSlot, name: 'Cursor', role: 'teammate', backend: 'cursor', assistant_id: 'bare:a0dfb1ec', conversation_id: 'conv-cur-disabled' },
      ]), 'team-alpha');
    } finally {
      db.close();
    }

    const saved = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '主脑测试团队',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'fast_pace'],
      protectedFiles: [],
      members: [
        { slotId: leadSlot, assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude (主脑)', isLead: true, status: 'disabled', memberRoles: ['核心攻坚'] },
        { slotId: agySlot, assistantId: 'bare:a9f3c21e', name: 'Antigravity', isLead: false, status: 'active', memberRoles: ['主力开发'] },
        { slotId: curSlot, assistantId: 'bare:a0dfb1ec', name: 'Cursor', isLead: false, status: 'disabled', memberRoles: ['深度排障'] },
      ],
    }, ctx.opts);
    assert.equal(saved.ok, true);

    const teamSaved = saved.config.teams['team-alpha'];
    assert.equal(teamSaved.members.find((m) => m.slotId === leadSlot).conversationId, 'conv-lead-disabled', 'must backfill lead conversationId');
    assert.equal(teamSaved.members.find((m) => m.slotId === agySlot).conversationId, 'conv-agy-active', 'must backfill active conversationId');

    // 1. 规则文本向活跃成员明确告知停用队友清单及原队长已停用
    const blockAgy = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', saved.config);
    assert.ok(blockAgy.includes('已停用队友'), 'assistant-rules must warn active member about disabled peers');
    assert.ok(blockAgy.includes(leadSlot) && blockAgy.includes('原队长已停用'), 'assistant-rules must note disabled former lead');

    const remAgy1 = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      conversationId: 'conv-agy-active',
      assistantId: 'bare:a9f3c21e',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(remAgy1.includes('已停用队友') && remAgy1.includes(leadSlot));
    assert.equal(/[A-Za-z]:\\|AppData|Administrator|UTC\+8|北京时间/i.test(remAgy1), false, 'proxy reminder must remain privacy-safe');

    const remAgy2 = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      conversationId: 'conv-agy-active',
      assistantId: 'bare:a9f3c21e',
      isFirstTurn: false,
      storePath: ctx.opts.storePath,
    });
    assert.ok(remAgy2.includes('已停用队友'), 'follow-up turn reminder must still list disabled peers');
    assert.ok(remAgy2.includes('内置子代理'), 'follow-up turn reminder with fast_pace must nudge subagent usage');

    // 2. checkTeamMessageTargetBlocked 多维度拦截与放行
    const blkSlot = teamRoles.checkTeamMessageTargetBlocked({
      toolName: 'mcp__aionui-team__team_send_message',
      args: { to: leadSlot, message: '占用开始' },
      cwd: ctx.wsA,
      storePath: ctx.opts.storePath,
    });
    assert.equal(blkSlot.blocked, true);
    assert.ok(blkSlot.reason.includes('VPS Claude'));

    const blkName = teamRoles.checkTeamMessageTargetBlocked({
      toolName: 'team_task_create',
      args: { subject: '子单', owner: 'Cursor' },
      cwd: ctx.wsA,
      storePath: ctx.opts.storePath,
    });
    assert.equal(blkName.blocked, true);

    const blkLead = teamRoles.checkTeamMessageTargetBlocked({
      toolName: 'team_send_message',
      args: { to: 'lead', message: '完成' },
      cwd: ctx.wsA,
      storePath: ctx.opts.storePath,
    });
    assert.equal(blkLead.blocked, true);

    const blkBroadcast = teamRoles.checkTeamMessageTargetBlocked({
      toolName: 'team_broadcast',
      args: { message: '同步大家' },
      cwd: ctx.wsA,
      storePath: ctx.opts.storePath,
    });
    assert.equal(blkBroadcast.blocked, true);

    const allowActive = teamRoles.checkTeamMessageTargetBlocked({
      toolName: 'mcp__aionui-team__team_send_message',
      args: { to: agySlot, message: '正常消息' },
      cwd: ctx.wsA,
      storePath: ctx.opts.storePath,
    });
    assert.equal(allowActive.blocked, false);

    // 3. Python 运行时守卫实测（Antigravity run_command 调 AIONUI_HELPER_BIN + MCP 工具 + remind）
    const guardPy = ctx.opts.guardScriptPath;
    const runPy = (args, stdinObj) => {
      const r = spawnSync('python', [guardPy, ...args], {
        input: stdinObj ? JSON.stringify(stdinObj) : '',
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(r.status, 0, r.stderr || r.stdout);
      return JSON.parse(r.stdout);
    };

    const shellDeny = runPy(['guard', 'antigravity'], {
      toolCall: {
        name: 'run_command',
        args: {
          CommandLine: `@'\nimport os, json, subprocess\nbin_p = os.environ.get("AIONUI_HELPER_BIN")\npayload = json.dumps({"to": "${leadSlot}", "message": "占用开始"})\nsubprocess.run([bin_p, "team", "send-message"], input=payload.encode("utf-8"))\n'@ | python -`,
        },
      },
      cwd: ctx.wsA,
    });
    assert.equal(shellDeny.decision, 'deny', 'run_command sending team message to disabled slot must be denied');

    const mcpDeny = runPy(['guard', 'cursor'], {
      tool_name: 'mcp__aionui-team__team_task_create',
      tool_input: { subject: '测试', owner: leadSlot },
      cwd: ctx.wsA,
    });
    assert.equal(mcpDeny.permission, 'deny', 'MCP team_task_create targeting disabled member must be denied');

    const mcpAllow = runPy(['guard', 'antigravity'], {
      toolCall: {
        name: 'mcp__aionui-team__team_send_message',
        args: { to: agySlot, message: '正常协作' },
      },
      cwd: ctx.wsA,
    });
    assert.equal(mcpAllow.decision, 'allow', 'MCP message targeting active member must be allowed');

    const remindOut = runPy(['remind', 'antigravity'], { cwd: ctx.wsA });
    const remindTxt = remindOut.injectSteps[0].systemMessage.systemMessage;
    assert.ok(remindTxt.includes('已停用成员') && remindTxt.includes(leadSlot));

    // 4. acp-stdio-proxy 对已停用团队成员短路拦截（idle_notification 静默吞掉 + 普通消息本地拒收），且不误伤独立单聊
    const runMockProxyPrompt = async (convId, promptPayloads) => {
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
            childStdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-MOCK' } })}\n`);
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
        argv: ['--cc-remote', 'mock-cc', '--roles', ctx.opts.storePath],
        conversationId: convId,
        inStream: inS,
        outStream: outS,
        skipMcpPreflight: true,
        spawnImpl: () => {
          const em = new EventEmitter();
          em.stdin = childStdin;
          em.stdout = childStdout;
          em.stderr = childStderr;
          em.kill = () => {};
          em.stdin.on('end', () => setTimeout(() => em.emit('close', 0, null), 20));
          return em;
        },
      });

      inS.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: ctx.wsA, mcpServers: [] } })}\n`);
      await new Promise((r) => setTimeout(r, 35));
      for (let i = 0; i < promptPayloads.length; i += 1) {
        inS.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: i + 2,
          method: 'session/prompt',
          params: { sessionId: 'S-MOCK', prompt: [{ type: 'text', text: promptPayloads[i] }] },
        })}\n`);
        await new Promise((r) => setTimeout(r, 35));
      }
      inS.end();
      const exitCode = await p;
      assert.equal(exitCode, 0);
      return { forwardedToChild, outMsgs };
    };

    const disabledRun = await runMockProxyPrompt('conv-lead-disabled', [
      '<teammate-message from="Antigravity">idle</teammate-message>',
      '【占用开始】请查收一下进度',
    ]);
    assert.equal(
      disabledRun.forwardedToChild.filter((m) => m.method === 'session/prompt').length,
      0,
      'disabled team member proxy must never forward session/prompt to remote child',
    );
    const chunkTexts = disabledRun.outMsgs
      .filter((m) => m.method === 'session/update')
      .map((m) => m.params.update.content.text);
    assert.equal(chunkTexts.length, 1, 'pure idle_notification must be swallowed silently while non-idle gets 1 notice');
    assert.ok(chunkTexts[0].includes('已停用拦截'));
    assert.equal(disabledRun.outMsgs.filter((m) => m.id === 2 || m.id === 3).length, 2, 'must respond end_turn for both prompts');

    const soloRun = await runMockProxyPrompt('conv-standalone-solo', ['正常单聊测试问题']);
    assert.equal(
      soloRun.forwardedToChild.filter((m) => m.method === 'session/prompt').length,
      1,
      'standalone conversation must NOT be blocked even if same assistantId is disabled in a team',
    );
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('disabled member five-layer blocking: ok');
}

async function testDivisionPresetsAndAutoInheritance() {
  const { DatabaseSync } = require('node:sqlite');
  const ctx = createTempContext();
  try {
    // 补充新未配置团队与新未配置单聊对话到 mock DB
    const db = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (
          id TEXT PRIMARY KEY,
          name TEXT,
          type TEXT,
          pinned INTEGER DEFAULT 0,
          extra TEXT,
          updated_at INTEGER
        );
      `);
      const uncfgAgents = [
        { slot_id: 'su1', name: 'Antigravity', role: 'lead', backend: 'antigravity', assistant_id: 'bare:a9f3c21e', model: 'gemini', conversation_id: 'conv-uncfg-lead' },
        { slot_id: 'su2', name: 'VPS Claude (主脑)', role: 'teammate', backend: 'custom', assistant_id: 'bare:vps_claude_cc_remote', model: 'opus', conversation_id: 'conv-uncfg-m2' },
        { slot_id: 'su3', name: '全新自定义助手', role: 'teammate', backend: 'custom', assistant_id: 'bare:custom_extra', model: 'default', conversation_id: 'conv-uncfg-m3' },
      ];
      db.prepare('INSERT INTO teams (id, name, workspace, lead_agent_id, agents, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('team-uncfg', '未配置新团队', ctx.wsA, 'su1', JSON.stringify(uncfgAgents), 30000);
      db.prepare('INSERT INTO conversations (id, name, type, pinned, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('conv-solo-uncfg', '未配置新单聊', 'antigravity', 0, JSON.stringify({ workspace: ctx.wsA, customAgentId: 'a9f3c21e', backend: 'antigravity' }), 31000);
      db.prepare('INSERT INTO conversations (id, name, type, pinned, extra, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('conv-solo-saved', '已保存单聊', 'antigravity', 0, JSON.stringify({ workspace: ctx.wsA, customAgentId: 'a9f3c21e', backend: 'antigravity' }), 32000);
    } finally {
      db.close();
    }

    // 1. 保存团队方案并设为默认 + 同名覆盖更新
    const s1 = teamRoles.saveDivisionPreset({
      name: '  主副高效协同  ',
      kind: 'team',
      setAsDefault: true,
      members: [
        {
          slotId: 'old-slot-1',
          conversationId: 'old-conv-1',
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板', '主力开发', '跑测取证'],
          duties: ['fast_execution', 'ui_shader_vfx', 'data_config'],
          permissions: { allowDirectWrite: true, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: true },
          checks: { dispatch7: true, review: true, delegate_heavy: true, parallel_burst: false },
        },
        {
          slotId: 'old-slot-2',
          conversationId: 'old-conv-2',
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: false,
          status: 'standby',
          memberRoles: ['核心攻坚', '审稿终验'],
          duties: ['fast_execution'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: false, hasVisualAccept: false },
          checks: { draft: true, nodone: true, quiet_wait: false },
        },
      ],
    }, ctx.opts);
    assert.equal(s1.ok, true);
    assert.equal(s1.preset.name, '主副高效协同');
    assert.equal(s1.preset.leadAssistantId, 'bare:a9f3c21e');
    assert.equal(s1.preset.members[0].slotId, '', 'preset must strip instance slotId');
    assert.equal(s1.preset.members[0].conversationId, '', 'preset must strip instance conversationId');
    assert.equal(s1.defaultTeamPresetId, s1.preset.id);

    // 同名覆盖更新保留原 id
    const s1Update = teamRoles.saveDivisionPreset({
      name: '主副高效协同',
      kind: 'team',
      members: [
        {
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板', '主力开发', '跑测取证'],
          duties: ['fast_execution', 'ui_shader_vfx', 'data_config'],
          permissions: { allowDirectWrite: true, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: true },
          checks: { dispatch7: true, review: true, delegate_heavy: true, parallel_burst: true },
        },
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: false,
          status: 'active',
          memberRoles: ['核心攻坚', '审稿终验', '深度排障'],
          duties: ['fast_execution'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: false, hasVisualAccept: false },
          checks: { draft: true, nodone: true, quiet_wait: true },
        },
      ],
    }, ctx.opts);
    assert.equal(s1Update.ok, true);
    assert.equal(s1Update.preset.id, s1.preset.id);
    assert.equal(s1Update.divisionPresets.length, 1);

    // 保存第二套备用团队方案（不设为默认）+ 单聊默认方案
    const s2 = teamRoles.saveDivisionPreset({
      name: '备用团队方案',
      kind: 'team',
      members: [
        {
          assistantId: 'bare:custom_lead',
          name: '备用队长',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板', '拆单派活'],
          duties: ['text_writing'],
          permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: false, hasVisualAccept: false },
          checks: { dispatch7: true, review: true, delegate_heavy: true, parallel_burst: true },
        },
        {
          assistantId: 'bare:custom_mem',
          name: '备用队员',
          isLead: false,
          status: 'active',
          memberRoles: ['轻改快办'],
          duties: ['data_config'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: false },
          checks: { draft: false, nodone: true, quiet_wait: true },
        },
      ],
    }, ctx.opts);
    assert.equal(s2.ok, true);

    const sc = teamRoles.saveDivisionPreset({
      name: '默认单聊稳健方案',
      kind: 'conversation',
      setAsDefault: true,
      members: [
        {
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          status: 'active',
          memberRoles: ['核心攻坚', '轻改快办'],
          duties: ['fast_execution', 'data_config'],
          permissions: { allowDirectWrite: true, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
          checks: { draft: false },
        },
      ],
    }, ctx.opts);
    assert.equal(sc.ok, true);
    assert.equal(sc.defaultConvPresetId, sc.preset.id);

    // 2. 已单独保存团队 team-alpha & 已单独保存单聊 conv-solo-saved 不应被默认方案覆盖
    teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '已配置旧团队',
      workspace: ctx.wsA,
      inheritRules: true,
      members: [
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板'],
        },
      ],
    }, ctx.opts);
    teamRoles.saveConversationConfig({
      conversationId: 'conv-solo-saved',
      name: '已保存单聊',
      workspace: ctx.wsA,
      assistantId: 'bare:a9f3c21e',
      memberRoles: ['跑测取证'],
      checks: { draft: true },
    }, ctx.opts);

    // 3. 验证 getState() 自动给未配置团队与单聊沿用默认方案（包含按 assistantId、按身份回退），不覆盖已配置对话
    const state = teamRoles.getState(ctx.opts);
    const uncfgTeam = state.snapshot.teams.find((t) => t.id === 'team-uncfg');
    const alphaTeam = state.snapshot.teams.find((t) => t.id === 'team-alpha');
    assert.ok(uncfgTeam);
    assert.equal(uncfgTeam.configured, false);
    assert.equal(uncfgTeam.appliedDefaultPresetId, s1.preset.id);
    assert.equal(uncfgTeam.appliedDefaultPresetName, '主副高效协同');
    const umLead = uncfgTeam.members.find((m) => m.slotId === 'su1');
    const umClaude = uncfgTeam.members.find((m) => m.slotId === 'su2');
    const umExtra = uncfgTeam.members.find((m) => m.slotId === 'su3');
    assert.deepEqual(umLead.roles, ['方案拍板', '主力开发', '跑测取证']);
    assert.deepEqual(umClaude.roles, ['核心攻坚', '审稿终验', '深度排障']);
    assert.equal(umClaude.permissions.allowShellBuild, false);
    // 第3名未出现在模板中的队员通过同身份(isLead=false)回退继承模板队员配置
    assert.deepEqual(umExtra.roles, ['核心攻坚', '审稿终验', '深度排障']);

    assert.equal(alphaTeam.configured, true);
    assert.equal(alphaTeam.appliedDefaultPresetId, '');
    assert.deepEqual(alphaTeam.members[0].roles, ['方案拍板']);

    const uncfgConv = state.snapshot.conversations.find((c) => c.id === 'conv-solo-uncfg');
    const savedConv = state.snapshot.conversations.find((c) => c.id === 'conv-solo-saved');
    assert.equal(uncfgConv.configured, false);
    assert.equal(uncfgConv.appliedDefaultPresetId, sc.preset.id);
    assert.deepEqual(uncfgConv.roles, ['核心攻坚', '轻改快办']);
    assert.equal(uncfgConv.checks.draft, false);
    assert.equal(savedConv.configured, true);
    assert.equal(savedConv.appliedDefaultPresetId, '');
    assert.deepEqual(savedConv.roles, ['跑测取证']);
    assert.equal(savedConv.checks.draft, true);

    // 4. resolveEffectivePolicy 对未保存团队/单聊兜底生效
    const snap = teamRoles.readAionUiSnapshot(ctx.opts);
    const polUncfgTeam = teamRoles.resolveEffectivePolicy({
      cwd: ctx.wsA,
      teamId: 'team-uncfg',
      agentId: 'bare:vps_claude_cc_remote',
      config: state.config,
      snapshot: snap,
    });
    assert.equal(polUncfgTeam.scope, 'team');
    assert.deepEqual(polUncfgTeam.memberRoles, ['核心攻坚', '审稿终验', '深度排障']);
    assert.equal(polUncfgTeam.memberPermissions.allowShellBuild, false);

    const polUncfgConv = teamRoles.resolveEffectivePolicy({
      cwd: ctx.wsA,
      conversationId: 'conv-solo-uncfg',
      agentId: 'bare:a9f3c21e',
      config: state.config,
      snapshot: snap,
    });
    assert.equal(polUncfgConv.scope, 'conversation');
    assert.deepEqual(polUncfgConv.memberRoles, ['核心攻坚', '轻改快办']);
    assert.equal(polUncfgConv.memberChecks.draft, false);

    // 5. buildAssistantRuleBlock 包含默认方案提示，saveGlobalConfig 保留 divisionPresets & defaultIds
    const block = teamRoles.buildAssistantRuleBlock('bare:vps_claude_cc_remote', state.config);
    assert.ok(block.includes('新建团队默认分工方案「主副高效协同」'));
    assert.ok(block.includes('新建单聊默认分工方案「默认单聊稳健方案」'));

    const gSave = teamRoles.saveGlobalConfig({
      globalDefaults: { rules: ['zh', 'report', 'mcp'], protectedFiles: [] },
    }, ctx.opts);
    assert.equal(gSave.ok, true);
    assert.equal(gSave.config.defaultTeamPresetId, s1.preset.id);
    assert.equal(gSave.config.defaultConvPresetId, sc.preset.id);
    assert.equal(gSave.config.divisionPresets.length, 3);

    // 6. recordTeamHandover 优先沿用默认方案 & 显式 presetId
    const hDef = teamRoles.recordTeamHandover({
      oldTeamId: 'team-alpha',
      newTeamId: 'team-uncfg',
      newLeadId: 'bare:a9f3c21e',
      archiveOld: false,
      name: '默认方案测试团队',
      workspace: ctx.wsA,
    }, ctx.opts);
    assert.equal(hDef.ok, true);
    const hLead = hDef.config.teams['team-uncfg'].members.find((m) => m.assistantId === 'bare:a9f3c21e');
    const hMem = hDef.config.teams['team-uncfg'].members.find((m) => m.assistantId === 'bare:vps_claude_cc_remote');
    assert.deepEqual(hLead.roles, ['方案拍板', '主力开发', '跑测取证']);
    assert.deepEqual(hMem.roles, ['核心攻坚', '审稿终验', '深度排障']);

    const hExp = teamRoles.recordTeamHandover({
      oldTeamId: 'team-alpha',
      newTeamId: 'team-uncfg',
      newLeadId: 'bare:a9f3c21e',
      presetId: s2.preset.id,
      archiveOld: false,
      name: '指定方案测试团队',
      workspace: ctx.wsA,
    }, ctx.opts);
    assert.equal(hExp.ok, true);
    const hExpLead = hExp.config.teams['team-uncfg'].members.find((m) => m.assistantId === 'bare:a9f3c21e');
    const hExpMem = hExp.config.teams['team-uncfg'].members.find((m) => m.assistantId === 'bare:vps_claude_cc_remote');
    assert.deepEqual(hExpLead.roles, ['方案拍板', '拆单派活']);
    assert.deepEqual(hExpMem.roles, ['轻改快办']);

    // 7. setDefaultDivisionPreset 错误校验 + deleteDivisionPreset 级联清理默认 ID
    const badDef = teamRoles.setDefaultDivisionPreset({ kind: 'team', presetId: 'dp_missing' }, ctx.opts);
    assert.equal(badDef.ok, false);
    assert.equal(badDef.error, 'PRESET_NOT_FOUND');

    const delS1 = teamRoles.deleteDivisionPreset({ id: s1.preset.id }, ctx.opts);
    assert.equal(delS1.ok, true);
    assert.equal(delS1.defaultTeamPresetId, '');
    assert.equal(delS1.defaultConvPresetId, sc.preset.id);
    assert.equal(delS1.divisionPresets.length, 2);
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('division presets + auto-inheritance + handover/policy fallback: ok');
}

async function testRenameSnapshotsAndMandatoryReviewGate() {
  const { DatabaseSync } = require('node:sqlite');
  const ctx = createTempContext();
  try {
    const db = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, extra TEXT, updated_at INTEGER, archived_at INTEGER);
        CREATE TABLE IF NOT EXISTS conversation_assistant_snapshots (conversation_id TEXT PRIMARY KEY, assistant_id TEXT, rules_content TEXT, updated_at INTEGER);
        CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT, type TEXT, content TEXT, hidden INTEGER DEFAULT 0, created_at INTEGER);
      `);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)')
        .run('conv-agy-lead', 'Antigravity', 'antigravity', JSON.stringify({
          teamId: 'team-alpha',
          slot_id: 's2',
          role: 'lead',
          assistant_id: 'bare:a9f3c21e',
          preset_context: '【原生协作开头】\n保留原有前文\n\n<!-- CLAUDEBRIDGE-TEAM-ROLES:START -->\n旧版冻结规则\n<!-- CLAUDEBRIDGE-TEAM-ROLES:END -->',
        }), 12345);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)')
        .run('conv-claude-default', 'VPS Claude (主脑)', 'acp', JSON.stringify({
          teamId: 'team-alpha',
          slot_id: 's1',
          role: 'teammate',
          assistant_id: 'bare:vps_claude_cc_remote',
          preset_context: '用户自定义保留前文',
        }), 22345);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)')
        .run('conv-claude-custom-title', '我的专属调研对话', 'acp', JSON.stringify({
          assistant_id: 'bare:vps_claude_cc_remote',
          preset_context: '',
        }), 32345);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, 99999)')
        .run('conv-agy-archived', '已归档对话', 'antigravity', JSON.stringify({
          assistant_id: 'bare:a9f3c21e',
          preset_context: '<!-- CLAUDEBRIDGE-TEAM-ROLES:START -->\n归档冻结不动\n<!-- CLAUDEBRIDGE-TEAM-ROLES:END -->',
        }), 42345);
      db.prepare('INSERT INTO conversation_assistant_snapshots (conversation_id, assistant_id, rules_content, updated_at) VALUES (?, ?, ?, ?)')
        .run('conv-agy-lead', 'bare:a9f3c21e', '原生规则头\n<!-- CLAUDEBRIDGE-TEAM-ROLES:START -->\n老快照\n<!-- CLAUDEBRIDGE-TEAM-ROLES:END -->', 12345);
      db.prepare('INSERT INTO conversation_assistant_snapshots (conversation_id, assistant_id, rules_content, updated_at) VALUES (?, ?, ?, ?)')
        .run('conv-agy-archived', 'bare:a9f3c21e', '归档快照不动', 42345);
      db.prepare('INSERT INTO messages (id, conversation_id, type, content, hidden, created_at) VALUES (?, ?, ?, ?, 0, ?)')
        .run('msg-keep-1', 'conv-claude-default', 'text', '历史关键对话必须完整保留', 50000);
    } finally {
      db.close();
    }

    const saved = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '核心研发协作队',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'fast_pace'],
      protectedFiles: [],
      members: [
        {
          slotId: 's2',
          conversationId: 'conv-agy-lead',
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板', '拆单派活', '主力开发'],
          checks: { dispatch7: true, review: true },
        },
        {
          slotId: 's1',
          conversationId: 'conv-claude-default',
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: false,
          status: 'active',
          memberRoles: ['核心攻坚', '审稿终验'],
        },
      ],
    }, ctx.opts);
    assert.equal(saved.ok, true);

    teamRoles.saveDivisionPreset({
      name: '预设方案测试',
      kind: 'team',
      members: saved.config.teams['team-alpha'].members,
      setAsDefault: true,
    }, ctx.opts);

    // 1. 验证规则块与代理首轮提醒同时暴露启用审稿成员与独立复核强制交付闸门
    const blockAgy = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', teamRoles.getState(ctx.opts).config);
    assert.ok(blockAgy.includes('启用协作成员：VPS Claude (主脑)（核心攻坚、审稿终验）'));
    assert.ok(blockAgy.includes('独立复核强制交付闸门'));

    const remLead = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      conversationId: 'conv-agy-lead',
      assistantId: 'bare:a9f3c21e',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(remLead.includes('启用协作成员：VPS Claude (主脑)（核心攻坚、审稿终验）'));
    assert.ok(remLead.includes('独立复核硬闸门'));
    assert.equal(/[A-Za-z]:\\|AppData|Administrator|UTC\+8|北京时间/i.test(remLead), false);

    // 2. 验证老会话 preset_context & conversation_assistant_snapshots 已刷新且保留前文、不动 updated_at、不碰归档会话
    const dbCheck1 = new DatabaseSync(ctx.opts.aionUiDbPath, { readOnly: true });
    try {
      const rowAgy = dbCheck1.prepare('SELECT extra, updated_at FROM conversations WHERE id = ?').get('conv-agy-lead');
      assert.equal(rowAgy.updated_at, 12345, 'must not alter updated_at on snapshot refresh');
      const exAgy = JSON.parse(rowAgy.extra);
      assert.ok(exAgy.preset_context.includes('保留原有前文'));
      assert.ok(exAgy.preset_context.includes('独立复核强制交付闸门'));
      assert.equal(exAgy.preset_context.includes('旧版冻结规则'), false);

      const snapAgy = dbCheck1.prepare('SELECT rules_content FROM conversation_assistant_snapshots WHERE conversation_id = ?').get('conv-agy-lead');
      assert.ok(snapAgy.rules_content.startsWith('原生规则头'));
      assert.ok(snapAgy.rules_content.includes('独立复核强制交付闸门'));

      const archRow = dbCheck1.prepare('SELECT extra FROM conversations WHERE id = ?').get('conv-agy-archived');
      assert.ok(JSON.parse(archRow.extra).preset_context.includes('归档冻结不动'));
    } finally {
      dbCheck1.close();
    }

    // 3. 验证 renameAgentInPlace 原子更新 DB、团队、预设与老会话快照，保留自定义对话名与 messages
    const renamed = teamRoles.renameAgentInPlace({
      assistantId: 'bare:vps_claude_cc_remote',
      name: 'VPS Claude',
    }, ctx.opts);
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    assert.equal(renamed.oldName, 'VPS Claude (主脑)');
    assert.equal(renamed.newName, 'VPS Claude');
    assert.equal(renamed.teamsUpdated, 1);
    assert.equal(renamed.conversationsRenamed, 1);

    const dbCheck2 = new DatabaseSync(ctx.opts.aionUiDbPath, { readOnly: true });
    try {
      assert.equal(dbCheck2.prepare("SELECT name FROM agent_metadata WHERE id = 'vps_claude_cc_remote'").get().name, 'VPS Claude');
      const tAgents = JSON.parse(dbCheck2.prepare("SELECT agents FROM teams WHERE id = 'team-alpha'").get().agents);
      assert.equal(tAgents.find((a) => a.assistant_id === 'bare:vps_claude_cc_remote').name, 'VPS Claude');
      assert.equal(dbCheck2.prepare("SELECT name FROM conversations WHERE id = 'conv-claude-default'").get().name, 'VPS Claude');
      assert.equal(dbCheck2.prepare("SELECT name FROM conversations WHERE id = 'conv-claude-custom-title'").get().name, '我的专属调研对话');
      const keptMsg = dbCheck2.prepare("SELECT content FROM messages WHERE id = 'msg-keep-1'").get();
      assert.equal(keptMsg.content, '历史关键对话必须完整保留');
      const exAfter = JSON.parse(dbCheck2.prepare("SELECT extra FROM conversations WHERE id = 'conv-agy-lead'").get().extra);
      assert.equal(exAfter.preset_context.includes('VPS Claude (主脑)'), false);
      assert.ok(exAfter.preset_context.includes('启用协作成员：VPS Claude（核心攻坚、审稿终验）'));
    } finally {
      dbCheck2.close();
    }

    const stAfter = teamRoles.getState(ctx.opts);
    assert.equal(stAfter.config.teams['team-alpha'].members.find((m) => m.assistantId === 'bare:vps_claude_cc_remote').name, 'VPS Claude');
    assert.equal(stAfter.config.divisionPresets[0].members.find((m) => m.assistantId === 'bare:vps_claude_cc_remote').name, 'VPS Claude');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('rename agent +老会话快照自动刷新 + 独立复核强制交付闸门: ok');
}

async function testPreWorkCouncilAndUiEnhancements() {
  const { DatabaseSync } = require('node:sqlite');
  const engine = requirePlugin('server/team-roles-engine');
  const ctx = createTempContext();
  try {
    const db = new DatabaseSync(ctx.opts.aionUiDbPath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, name TEXT, type TEXT, extra TEXT, updated_at INTEGER, archived_at INTEGER);
        CREATE TABLE IF NOT EXISTS conversation_assistant_snapshots (conversation_id TEXT PRIMARY KEY, assistant_id TEXT, rules_content TEXT, updated_at INTEGER);
      `);
      db.prepare('INSERT INTO conversations (id, name, type, extra, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, NULL)')
        .run('conv-lead-1', 'Antigravity', 'antigravity', JSON.stringify({
          teamId: 'team-alpha',
          slot_id: 's2',
          role: 'lead',
          assistant_id: 'bare:a9f3c21e',
          preset_context: '【原有规则头】',
        }), 10001);
      db.prepare('INSERT INTO conversation_assistant_snapshots (conversation_id, assistant_id, rules_content, updated_at) VALUES (?, ?, ?, ?)')
        .run('conv-lead-1', 'bare:a9f3c21e', '原生规则头', 10001);
    } finally {
      db.close();
    }

    // 1. normalizePreWorkCouncil 默认与自定义规整
    const defNorm = engine.normalizePreWorkCouncil(null);
    assert.equal(defNorm.enabled, false);
    assert.equal(defNorm.trigger, 'complex');
    assert.equal(defNorm.maxRounds, 2);
    assert.deepEqual(defNorm.topics, ['plan', 'risks', 'division']);
    assert.equal(defNorm.afterConsensus, 'auto_start');

    const custNorm = engine.normalizePreWorkCouncil({
      enabled: true,
      trigger: 'always',
      participantIds: ['vps_claude_cc_remote', 'bare:a9f3c21e', 'vps_claude_cc_remote'],
      moderatorId: 'a9f3c21e',
      maxRounds: 5,
      topics: ['plan', 'experience', 'invalid_topic', 'verify'],
      afterConsensus: 'wait_user',
      customPrompt: '先查 C:\\Users\\alice\\AppData\\demo.txt，北京时间别瞎改',
    });
    assert.equal(custNorm.enabled, true);
    assert.equal(custNorm.trigger, 'always');
    assert.deepEqual(custNorm.participantIds, ['bare:vps_claude_cc_remote', 'bare:a9f3c21e']);
    assert.equal(custNorm.moderatorId, 'bare:a9f3c21e');
    assert.equal(custNorm.maxRounds, 3);
    assert.deepEqual(custNorm.topics, ['plan', 'experience', 'verify']);
    assert.equal(custNorm.afterConsensus, 'wait_user');

    // 2. saveTeamConfig 保存会商配置并验证 catalogs.preWorkTopics 长度为 5
    const saved = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '核心研发协作队',
      workspace: ctx.wsA,
      rules: ['zh', 'report'],
      protectedFiles: [],
      preWorkCouncil: custNorm,
      members: [
        {
          slotId: 's2',
          conversationId: 'conv-lead-1',
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          isLead: true,
          status: 'active',
          memberRoles: ['方案拍板', '拆单派活'],
        },
        {
          slotId: 's1',
          conversationId: 'conv-claude-1',
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: false,
          status: 'active',
          memberRoles: ['核心攻坚', '审稿终验'],
        },
        {
          slotId: 's3',
          conversationId: 'conv-cur-1',
          assistantId: 'bare:a0dfb1ec',
          name: 'Cursor',
          isLead: false,
          status: 'disabled',
          memberRoles: ['轻改快办'],
        },
      ],
    }, ctx.opts);
    assert.equal(saved.ok, true);

    const state = teamRoles.getState(ctx.opts);
    assert.equal(state.catalogs.preWorkTopics.length, 5, 'catalogs.preWorkTopics must expose 5 topics');
    assert.equal(state.config.teams['team-alpha'].preWorkCouncil.enabled, true);

    // 3. 保存团队分工预设保留 preWorkCouncil，交接与原地换帅保持 preWorkCouncil
    const presetRes = teamRoles.saveDivisionPreset({
      name: '会商预设方案',
      kind: 'team',
      preWorkCouncil: custNorm,
      members: saved.config.teams['team-alpha'].members,
      setAsDefault: true,
    }, ctx.opts);
    assert.equal(presetRes.ok, true);
    assert.equal(presetRes.preset.preWorkCouncil.enabled, true);
    assert.equal(presetRes.preset.preWorkCouncil.maxRounds, 3);

    const handover = teamRoles.recordTeamHandover({
      oldTeamId: 'team-alpha',
      newTeamId: 'team-beta',
      newLeadId: 'bare:vps_claude_cc_remote',
      presetId: presetRes.preset.id,
      archiveOld: false,
      name: '交接新团',
      workspace: ctx.wsA,
    }, ctx.opts);
    assert.equal(handover.ok, true);
    assert.equal(handover.config.teams['team-beta'].preWorkCouncil.enabled, true);
    assert.equal(handover.config.teams['team-beta'].preWorkCouncil.afterConsensus, 'wait_user');

    const swapped = teamRoles.swapTeamLeaderInPlace({
      teamId: 'team-alpha',
      newLeadSlotId: 's1',
      newLeadAssistantId: 'bare:vps_claude_cc_remote',
    }, ctx.opts);
    assert.equal(swapped.ok, true);
    assert.equal(swapped.config.teams['team-alpha'].preWorkCouncil.enabled, true);
    assert.equal(swapped.config.teams['team-alpha'].preWorkCouncil.trigger, 'always');

    // 4. 验证主持人、参与方与停用成员在规则块中的会商视角与脱敏
    const latestCfg = swapped.config;
    const modBlock = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', latestCfg);
    const partBlock = teamRoles.buildAssistantRuleBlock('bare:vps_claude_cc_remote', latestCfg);
    const disBlock = teamRoles.buildAssistantRuleBlock('bare:a0dfb1ec', latestCfg);
    assert.ok(modBlock.includes('开工前多 AI 会商'));
    assert.ok(modBlock.includes('你担任会商主持'));
    assert.ok(modBlock.includes('反例与风险'));
    assert.ok(modBlock.includes('先向用户汇报摘要并等用户拍板再开工'));
    assert.ok(partBlock.includes('开工前多 AI 会商'));
    assert.ok(partBlock.includes('你担任会商参与方'));
    assert.ok(partBlock.includes('独立批判'));
    assert.equal(disBlock.includes('你担任会商'), false, 'disabled member must not participate in council');

    // 5. DB 老会话 preset_context 与快照刷新包含会商章节
    const dbCheck = new DatabaseSync(ctx.opts.aionUiDbPath, { readOnly: true });
    try {
      const convRow = dbCheck.prepare('SELECT extra FROM conversations WHERE id = ?').get('conv-lead-1');
      assert.ok(JSON.parse(convRow.extra).preset_context.includes('开工前多 AI 会商'));
      const snapRow = dbCheck.prepare('SELECT rules_content FROM conversation_assistant_snapshots WHERE conversation_id = ?').get('conv-lead-1');
      assert.ok(snapRow.rules_content.includes('开工前多 AI 会商'));
    } finally {
      dbCheck.close();
    }

    // 6. 隐私安全远程代理提醒脱敏检查（零本机路径、零时区、保留会商摘要）
    const remRemote = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      conversationId: 'conv-claude-1',
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(remRemote.includes('开工前多 AI 会商'));
    assert.ok(remRemote.includes('你担任会商参与方'));
    assert.ok(remRemote.includes('独立批判'));
    assert.equal(/[A-Za-z]:\\/.test(remRemote), false, 'council remote reminder must scrub Windows drive paths');
    assert.equal(/AppData|alice|Administrator|北京时间|UTC\+8/i.test(remRemote), false, 'council remote reminder must have zero local fingerprints');

    // 7. Python guard remind 输出包含会商摘要（若环境有 python）
    const pyCheck = spawnSync('python', [ctx.opts.guardScriptPath, 'remind', 'antigravity'], {
      input: JSON.stringify({ cwd: ctx.wsA, conversationId: 'conv-lead-1' }),
      encoding: 'utf8',
      windowsHide: true,
    });
    if (!pyCheck.error && pyCheck.status === 0 && pyCheck.stdout && pyCheck.stdout.trim()) {
      const pyJson = JSON.parse(pyCheck.stdout);
      const sysMsg = pyJson && pyJson.injectSteps && pyJson.injectSteps[0]
        && pyJson.injectSteps[0].systemMessage && pyJson.injectSteps[0].systemMessage.systemMessage;
      assert.ok(String(sysMsg || '').includes('开工前多AI会商'));
    }

    // 8. 前端脚本静态能力、严格 ES5、零未知 CSS 变量与防重复监听器校验
    const trSrc = fs.readFileSync(pluginPublic('aionui-team-roles.js'), 'utf8');
    const qwSrc = fs.readFileSync(pluginPublic('aionui-quota-widget.js'), 'utf8');

    for (const sym of [
      'syncLiveConversationConfigOption',
      'expandConfigOptionAliases',
      '/runtime/ensure',
      'data-command-queue-list',
      'quickSaveTeamCouncil',
      'moderatorSlotId',
      'teamName',
      'cb-tr-send-mode',
      'cb-tr-busy-send-btn',
      'ensureQueueAutoMode',
      'triggerQueueItemSendNow',
      'cb-prework-council-card',
      'cb-council-btn',
      'cb:lead-changed',
      'cb-live-dock',
      'cb-live-workers-btn',
      'cb-live-worker-card',
      'workersSummary',
      '子线程',
      'syncLiveActivityDock',
      'refreshLiveActivity',
      'humanizeViewSteps',
      'renderSimpleMarkdownHtml',
      'speedBoost',
      'readNativeSendBoxRunState',
      'cb-live-prog-fill.is-indet',
      'uiBusy=',
      'thinkingFromPrevTurn',
      'cb-lin-think',
      'cb-lin-plan',
      'cb-vs-agg-label',
      'cb-live-foot',
      'upsertLinearThinkingNode',
      'upsertLinearPlanCard',
      'timelineThinking',
      'data-cb-lin-ui',
      'cb-overview-trigger',
      'app-titlebar__toolbar',
      'cb-ov-panel',
      'cb-ov-pin-btn',
      'cb-ov-dots',
      'cb-ov-ring',
      'cb-ov-tools-btn',
      'renderOverviewPanel',
      'cb-lin-steps',
      'cb-lin-steps-bottom-wrap',
      'cb-lin-steps-min-btn',
      'cb-lin-steps-hd-ico',
      'cb-lin-step-list',
      'is-pending',
      'is-before-progress',
      'is-final-done',
      'is-all-done',
      'bottomStepsPrevAllDone',
      'cb-step-dots-ico',
      'cbStepDotWave',
      'is-minimal',
      'cb-bottom-steps-card',
      'syncBottomStepsCard',
      'removeBottomStepsCards',
      'cb-flow-live-status',
      'cb-flow-live-wrap',
      'syncFlowLiveStatus',
      'removeFlowLiveStatus',
      'applyMessageWidthClasses',
      'cb-thought-hint',
      'syncNativeThoughtHint',
      'summarizeCommandClient',
      'data-cb-vs-row-sig',
      'resolveFullPlanMarkdownClient',
      'wrap.className = \'cb-tr-scope cb-lin-think\'',
      'cbShimmerText',
      'cbSpinArc',
      'cbRingRipple',
      'cbCorePulse',
      'cbDotsSweep',
      'cb-ov-ring-orbit',
      'cb-ov-ring-ripple',
      'cb-ov-dots.is-running',
      'data-cb-native-banner-collapsed',
      'cb-flow-live-queue',
      'formatPlanCardTitleClient',
      'formatZhSec',
      'cb-live-phase-sec',
      'cb-vs-live-sec',
      'totalThinkingSec',
      'evaluateAutoCompact',
      'triggerContextCompactNow',
      'cb-ac-banner',
      'computeEffectiveCompactLimit',
      'autoCompact',
      'cb-vs-row-milestone',
      'cb-lin-step-num',
      'tool-group-summary__body',
      'unwrapPlanTextClient',
      'buildLinearThinkingBody',
      'isWarmSession',
      '<ol start="',
      'isOwnCbUiNode',
    ]) {
      assert.ok(trSrc.includes(sym), `aionui-team-roles.js missing ${sym}`);
    }
    assert.ok(!trSrc.includes('cb-chat-live-wrap'), 'chat live card must stay removed from message stream');
    const syncLiveCardMatch = trSrc.match(/function syncChatLiveCard\b[\s\S]*?\n  \}/);
    assert.ok(syncLiveCardMatch && syncLiveCardMatch[0].includes('removeChatLiveCards()'), 'syncChatLiveCard must only clean up existing chat cards');
    const syncBadgesMatch = trSrc.match(/function syncSubagentBadges\b[\s\S]*?\n  \}/);
    assert.ok(syncBadgesMatch && !syncBadgesMatch[0].includes('upsertLinearStepsCard(') && !syncBadgesMatch[0].includes('upsertLinearPlanCard('), 'syncSubagentBadges must not mount steps or plan cards inside old tool groups');
    const planCardMatch = trSrc.match(/function upsertLinearPlanCard\b[\s\S]*?\n  \}/);
    assert.ok(planCardMatch && !planCardMatch[0].includes('cb-lin-plan-body') && planCardMatch[0].includes('[data-cb-lin-plan="1"]'), 'upsertLinearPlanCard must only clean up inline chat plan cards');
    const widthFnMatch = trSrc.match(/function applyMessageWidthClasses\b[\s\S]*?\n  \}/);
    assert.ok(widthFnMatch && widthFnMatch[0].includes('chat-surface-fluid') && widthFnMatch[0].includes('hasWidthCap'), 'applyMessageWidthClasses must match chat-surface-fluid and check hasWidthCap');
    assert.ok(trSrc.includes('.cb-lin-steps-bottom-wrap:not(.cb-flow-align)') && trSrc.includes('max-width: 100%'), 'bottom steps card CSS must align width cleanly without narrow 600px cap');
    assert.ok(trSrc.includes("'.tool-group-summary__body > * { padding: 2px 6px; border-radius: 6px; box-sizing: border-box; }'"), 'all tool-group-summary__body direct children must share consistent padding');
    assert.ok(trSrc.includes("'.tool-group-summary__body .cb-vs-verb { min-width: 54px; justify-content: center; box-sizing: border-box; }'"), 'tool step verb badges must align vertically with min-width 54px');
    assert.ok(!trSrc.includes("'.cb-vs-row-milestone { background: rgba(148, 163, 184, 0.06); border-radius: 6px; padding: 2px 6px; }'"), 'milestone row must not add extra asymmetric padding');
    const thinkNodeMatch = trSrc.match(/function upsertLinearThinkingNode\b[\s\S]*?\n  \}/);
    assert.ok(thinkNodeMatch && !thinkNodeMatch[0].includes('firstPreview') && thinkNodeMatch[0].includes('is-static'), 'upsertLinearThinkingNode must stay clean and mark empty live button static');
    assert.ok(!trSrc.includes('.cb-lin-steps.is-minimal .cb-lin-step-row::before { display: none; }'), 'minimal bottom steps must keep vertical progression guide lines');
    const buildRowsMatch = trSrc.match(/function buildLinearStepRows\b[\s\S]*?\n  \}/);
    assert.ok(buildRowsMatch && !buildRowsMatch[0].includes('if (!minimal)') && buildRowsMatch[0].includes('cb-lin-step-list') && buildRowsMatch[0].includes('is-before-progress') && buildRowsMatch[0].includes('is-final-done'), 'buildLinearStepRows must always show step numbers and progression state classes');
    const bottomStepsMatch = trSrc.match(/function syncBottomStepsCard\b[\s\S]*?\n  \}/);
    assert.ok(bottomStepsMatch && bottomStepsMatch[0].includes('var defaultOpen = false;') && !bottomStepsMatch[0].includes("'正在：'") && bottomStepsMatch[0].includes("isOpen ? '▾' : '›'") && bottomStepsMatch[0].includes('buildLinearStepRows(list, true, true, isRunning)') && bottomStepsMatch[0].includes('if (allDone)') && bottomStepsMatch[0].includes('removeBottomStepsCards();') && bottomStepsMatch[0].includes('hasServerSteps'), 'syncBottomStepsCard must default collapsed, avoid duplicating active step text, use unified chevron, hide once allDone, and never revive prev-turn steps from DOM fallback');
    const flowLiveMatch = trSrc.match(/function syncFlowLiveStatus\b[\s\S]*?\n  \}/);
    assert.ok(flowLiveMatch && flowLiveMatch[0].includes('explicitFocus') && flowLiveMatch[0].includes('正在规划方案…') && !flowLiveMatch[0].includes('d.currentFocus') && !flowLiveMatch[0].includes('cb-flow-roster-strip') && !flowLiveMatch[0].includes("flowMode = 'done'") && flowLiveMatch[0].includes('cb-flow-live-queue') && flowLiveMatch[0].includes('本轮异常中止'), 'syncFlowLiveStatus must use explicitFocus cleanly, remove duplicated roster strip and done state, show queue count, and display readable error summary');
    assert.ok(flowLiveMatch && flowLiveMatch[0].includes('等待队员反馈') && flowLiveMatch[0].includes('正在思考分析…') && flowLiveMatch[0].includes('等待模型响应…') && flowLiveMatch[0].includes('正在生成回复…'), 'syncFlowLiveStatus must support 等待队员反馈 and guarantee non-empty fallback labels');
    const slotFlowMatch = trSrc.match(/function syncMultiPaneSlotFlowStatuses\b[\s\S]*?\n  \}/);
    assert.ok(slotFlowMatch && slotFlowMatch[0].includes("mState !== 'working' && mState !== 'thinking' && mState !== 'waiting' && mState !== 'error'") && !slotFlowMatch[0].includes("mState === 'done'"), 'syncMultiPaneSlotFlowStatuses must skip done/idle states');
    assert.ok(slotFlowMatch && slotFlowMatch[0].includes('正在思考分析…') && slotFlowMatch[0].includes('正在处理任务…'), 'syncMultiPaneSlotFlowStatuses must guarantee non-empty fallback labels');
    assert.ok(!trSrc.includes('cb-flow-roster-strip'), 'must not render duplicated in-chat team roster strip');
    assert.ok(!trSrc.includes('概览 ↗'), 'must not duplicate overview entry inside native sendbox banner');
    assert.ok(syncBadgesMatch && !syncBadgesMatch[0].includes('{ live: true'), 'syncSubagentBadges must not mount a second live thinking row colliding with cb-flow-live-status');
    assert.ok(syncBadgesMatch && syncBadgesMatch[0].includes('isFocusedPane') && syncBadgesMatch[0].includes('grpSrvSummaries'), 'syncSubagentBadges must scope timelineThinking and toolSummaries to focused pane only');
    const humanizeMatch = trSrc.match(/function humanizeViewSteps\b[\s\S]*?\n  \}/);
    assert.ok(humanizeMatch && humanizeMatch[0].includes('hasSaBadgeRow') && humanizeMatch[0].includes("infoRow.cat === 'subagent'"), 'humanizeViewSteps must avoid double subagent badges on the same row');
    const ovMatch = trSrc.match(/function renderOverviewPanel\b[\s\S]*?\n  \}/);
    assert.ok(ovMatch && ovMatch[0].includes('cb-ov-compact-now-btn') && ovMatch[0].includes('cb-ov-autocompact-btn') && ovMatch[0].includes('if (!(tid && teamRoster.length > 0) && wSum.teammates > 0)') && !ovMatch[0].includes('Math.min(changedFiles.length, 2)') && !ovMatch[0].includes('cb-ov-hero-sec'), 'renderOverviewPanel must expose unified compact controls while removing duplicated roster/files/timer blocks');
    assert.ok(ovMatch && !ovMatch[0].includes('var totalDots = 16;') && ovMatch[0].includes('progressItems.length') && ovMatch[0].includes('cb-ov-dots-fill') && ovMatch[0].includes('cb-ov-step-txt'), 'renderOverviewPanel must use dynamic step-count dots, progress fill, and single-line step truncation');
    assert.ok(trSrc.includes(".cb-ov-step-txt { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }"), 'cb-ov-step-txt CSS must enforce single-line ellipsis');
    assert.ok(trSrc.includes('[data-cb-native-banner-collapsed="1"] { display: none !important; }'), 'collapsed native banner CSS rule missing');
    assert.ok(trSrc.includes('teamTasks.length, (d.running ? 0 : Math.floor(Number(d.elapsedMs || 0) / 1000)), Number(d.phaseStartedAt || 0)'), 'renderOverviewPanel sig must track phaseStartedAt without 1.2s elapsedMs churn');
    assert.ok(trSrc.includes('liveActState.acCountdownKey !== tgt.key'), 'evaluateAutoCompact must cancel banner on conversation switch');
    for (const renSym of ['findReactFiber', 'readNativeHeaderTitleInfo', 'applyLocalDialogRename', 'installNativeRenameSyncHook', 'headerTitleSyncState', 'origValue', 'onRenameTitle']) {
      assert.ok(trSrc.includes(renSym), `aionui-team-roles.js missing rename sync helper ${renSym}`);
    }
    assert.ok(trSrc.includes('function findReactFiber(el)'), 'must define findReactFiber');
    assert.ok(trSrc.includes("fastKey = curCidHdr + '|' + curTidHdr + '|' + remoteStateFetchedAt + '|' + sbFilterText + '|' + (archProjectsOpen ? '1' : '0') + '|' + (otherArchOpen ? '1' : '0') + '|' + (inlineRenameState.kind || '') + ':' + (inlineRenameState.id || '')"), 'fastKey must include inlineRenameState');
    assert.ok(trSrc.includes("document.addEventListener('focusout', scheduleHeaderRenameRefresh"), 'boot must listen for .chat-layout-header focusout rename refresh');
    {
      const findFiberFnMatch = trSrc.match(/function findReactFiber\(el\)\s*\{[\s\S]*?\n  \}/);
      const readHdrFnMatch = trSrc.match(/function readNativeHeaderTitleInfo\(\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(findFiberFnMatch && readHdrFnMatch, 'must extract findReactFiber and readNativeHeaderTitleInfo for runtime vm test');
      const fakeRenameFn = () => true;
      const childNode = {
        __reactFiber$test: {
          memoizedProps: { editingTitle: false },
          return: {
            memoizedProps: { title: '休场景', onRenameTitle: fakeRenameFn },
            return: null,
          },
        },
      };
      const hdrNode = {
        querySelector: () => null,
        querySelectorAll: () => [childNode],
      };
      const vmCtx = {
        document: { querySelector: (sel) => (sel === '.chat-layout-header' ? hdrNode : null) },
      };
      const resolveHdrFnMatch = trSrc.match(/  function resolveCurrentFiber\(fiber\) \{[\s\S]*?\n  \}/);
      assert.ok(resolveHdrFnMatch, 'resolveCurrentFiber must be extractable for header test');
      vm.runInNewContext(`${resolveHdrFnMatch[0]}\n${findFiberFnMatch[0]}\n${readHdrFnMatch[0]}`, vmCtx);
      assert.equal(vmCtx.findReactFiber(childNode), childNode.__reactFiber$test, 'findReactFiber must resolve fiber object without error');
      const hdrInfo = vmCtx.readNativeHeaderTitleInfo();
      assert.equal(hdrInfo.title, '休场景', 'readNativeHeaderTitleInfo must read merged title from Fiber chain');
      assert.equal(hdrInfo.editingTitle, false);
      assert.equal(hdrInfo.onRenameTitle, fakeRenameFn);
      hdrNode.querySelector = () => ({ tagName: 'INPUT' });
      assert.equal(vmCtx.readNativeHeaderTitleInfo().editingTitle, true, 'readNativeHeaderTitleInfo must detect active input editingTitle');
    }
    const submitRenameMatch = trSrc.match(/function submitInlineRename\b[\s\S]*?\n  \}/);
    assert.ok(submitRenameMatch && submitRenameMatch[0].includes('nextName === origName') && submitRenameMatch[0].includes('onRenameTitle') && submitRenameMatch[0].includes('applyLocalDialogRename'), 'submitInlineRename must prevent unchanged blur overwrites and sync native header SWR');
    const renameCfg = { teams: { 'team-ren-1': { id: 'team-ren-1', name: '旧团队名', members: [] } } };
    const renChanged = teamRoles.backfillTeamMemberMetadata(renameCfg, { teams: [{ id: 'team-ren-1', name: '新团队名', agents: [] }] });
    assert.equal(renChanged, true, 'backfillTeamMemberMetadata must detect snapshot team name updates');
    assert.equal(renameCfg.teams['team-ren-1'].name, '新团队名', 'config team name must sync from authoritative snapshot name');
    // 8b. 验证后端 normalizeAutoCompact 边界校验与 saveGlobalConfig 持久化
    assert.deepEqual(teamRoles.normalizeAutoCompact(null), {
      enabled: true,
      mode: 'smart',
      tokenThreshold: 250000,
      pctThreshold: 75,
      cooldownMinutes: 15,
    });
    assert.deepEqual(teamRoles.normalizeAutoCompact({
      enabled: false,
      mode: 'notify',
      tokenThreshold: 9999999,
      pctThreshold: 12,
      cooldownMinutes: 999,
    }), {
      enabled: false,
      mode: 'notify',
      tokenThreshold: 800000,
      pctThreshold: 35,
      cooldownMinutes: 120,
    });
    const acSave = teamRoles.saveGlobalConfig({
      globalDefaults: {
        autoCompact: { enabled: true, mode: 'smart', tokenThreshold: 180000, pctThreshold: 70, cooldownMinutes: 10 },
      },
    }, ctx.opts);
    assert.equal(acSave.ok, true);
    assert.equal(acSave.config.globalDefaults.autoCompact.tokenThreshold, 180000);
    assert.equal(acSave.config.globalDefaults.autoCompact.pctThreshold, 70);
    const reloadedCfg = teamRoles.loadConfig(ctx.opts);
    assert.equal(reloadedCfg.globalDefaults.autoCompact.tokenThreshold, 180000);
    assert.equal(reloadedCfg.globalDefaults.autoCompact.cooldownMinutes, 10);
    assert.equal(trSrc.includes('txtEl.querySelector(\'[data-cb-vs-row="1"]\')) continue'), false, 'humanizeViewSteps must not lock row after initial frame');
    assert.ok(trSrc.includes('document.body.appendChild(dock)'), 'overview dock must mount onto document.body so sendbox top stays clean');
    const meSrc = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
    assert.ok(meSrc.includes('scheduleScan'), 'aionui-media-enhance.js must throttle scan via scheduleScan');
    new vm.Script(meSrc, { filename: 'aionui-media-enhance-check.js' });
    assert.equal(trSrc.includes('Promise.all(tasks)'), false, 'aionui-team-roles.js must serialize switch_model option sync rather than Promise.all(tasks)');
    assert.equal(trSrc.includes('--cb-accent'), false, 'aionui-team-roles.js must not reference undefined --cb-accent');
    assert.equal(/\bwindow\.(prompt|confirm)\b/.test(trSrc), false, 'aionui-team-roles.js must not use window.prompt/confirm');
    new vm.Script(trSrc, { filename: 'aionui-team-roles-check.js' });

    for (const sym of [
      'resolveLeadQuotaId',
      'lead-badge',
      'lead-crown',
      'lead-team',
      'acp-stdio-proxy|cc-remote',
      'M1.5 9.2h9l-.7-4.7-2.2 1.8L6 3.2 4.4 6.3 2.2 4.5z',
      'cb:lead-changed',
    ]) {
      assert.ok(qwSrc.includes(sym), `aionui-quota-widget.js missing ${sym}`);
    }
    const agentsChangedListeners = qwSrc.match(/addEventListener\(['"]cb:agents-changed['"]/g) || [];
    assert.equal(agentsChangedListeners.length, 1, 'cb:agents-changed listener must only be registered once (outside render)');
    new vm.Script(qwSrc, { filename: 'aionui-quota-widget-check.js' });

    // 运行时验证模型/强度拆分引擎与原生 Fiber 解析器（非静态字符串检查）
    {
      const startMarker = '  var SPLIT_EFFORT_META = {';
      const endMarker = '  var splitSelSeq = 0;';
      const sIdx = trSrc.indexOf(startMarker);
      const eIdx = trSrc.indexOf(endMarker);
      assert.ok(sIdx > 0 && eIdx > sIdx, 'split model selector pure block must be extractable');
      const resolveFnMatch = trSrc.match(/  function resolveCurrentFiber\(fiber\) \{[\s\S]*?\n  \}/);
      assert.ok(resolveFnMatch, 'resolveCurrentFiber must be extractable');
      const fiberFnMatch = trSrc.match(/  function findReactFiber\(el\) \{[\s\S]*?\n  \}/);
      assert.ok(fiberFnMatch, 'findReactFiber must be extractable');
      const splitCtx = {};
      vm.runInNewContext(resolveFnMatch[0] + '\n' + fiberFnMatch[0] + '\n' + trSrc.slice(sIdx, eIdx), splitCtx);

      // 1) 扁平组合拆分（Antigravity + Gemini Helium + Orchestrator 不误拆）
      const flatModels = [
        { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
        { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
        { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
        { id: 'gemini-4-carbon-low', label: 'Gemini Carbon (Low)' },
        { id: 'gemini-4-carbon-medium', label: 'Gemini Carbon (Medium)' },
        { id: 'gemini-4-carbon-high', label: 'Gemini Carbon (High)' },
        { id: 'gemini-helium-low', label: 'Gemini Helium (Low)' },
        { id: 'gemini-helium-medium', label: 'Gemini Helium (Medium)' },
        { id: 'gemini-helium-high', label: 'Gemini Helium (High)' },
        { id: 'gemini-helium-xhigh', label: 'Gemini Helium (XHigh)' },
        { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
        { id: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
        { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
        { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      ];
      const flatSpec = splitCtx.buildSplitModelSpec({
        models: flatModels,
        currentModelId: 'gemini-4-neon-xhigh',
      });
      assert.equal(flatSpec.mode, 'flat');
      assert.equal(flatSpec.shouldSplit, true);
      assert.equal(flatSpec.activeModel.label, 'Gemini Neon');
      assert.deepEqual(
        Array.from(flatSpec.effortItems, (x) => x.effortKey),
        ['low', 'medium', 'high', 'xhigh'],
        'variants must sort from low to xhigh',
      );
      assert.equal(flatSpec.activeEffort.value, 'gemini-4-neon-xhigh');
      const orchNeon = flatSpec.groups.find((g) => g.baseLabel === 'Orchestrator (Neon)');
      const orchCarbon = flatSpec.groups.find((g) => g.baseLabel === 'Orchestrator (Carbon)');
      assert.ok(orchNeon && orchNeon.hasEfforts === false && orchNeon.variants.length === 1, 'Orchestrator (Neon) must NOT be split');
      assert.ok(orchCarbon && orchCarbon.hasEfforts === false && orchCarbon.variants.length === 1, 'Orchestrator (Carbon) must NOT be split');
      const heliumGrp = flatSpec.groups.find((g) => g.baseLabel === 'Gemini Helium');
      assert.ok(heliumGrp && heliumGrp.hasEfforts === true && heliumGrp.variants.length === 4, 'Gemini Helium must expose 4 effort tiers');
      const carbonGrp = flatSpec.groups.find((g) => g.baseLabel === 'Gemini Carbon');
      assert.equal(splitCtx.pickVariantForGroup(carbonGrp, 'xhigh').id, 'gemini-4-carbon-high', 'xhigh -> Carbon must fall back to closest high');
      assert.equal(splitCtx.pickVariantForGroup(heliumGrp, '').id, 'gemini-helium-medium', 'no preferred effort must prefer medium');

      // 2) 原生 thought_level Fiber 解析（Claude Code / Codex）
      const selectedCalls = [];
      const effortCalls = [];
      const mockBtn = {
        disabled: false,
        querySelector: () => null,
        __reactFiber$mock: {
          memoizedProps: {},
          return: {
            memoizedProps: {
              droplist: {
                props: {
                  children: [
                    {
                      key: 'model',
                      props: {
                        children: {
                          props: {
                            models: [
                              { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
                              { id: 'claude-opus-4-6', label: 'Opus 4.6' },
                            ],
                            currentModelId: 'claude-opus-4-6',
                            disabled: false,
                            onSelect: (id) => selectedCalls.push(id),
                          },
                        },
                      },
                    },
                    {
                      key: 'thought-level',
                      props: {
                        children: [
                          {
                            key: '.$low',
                            props: {
                              className: '',
                              onClick: () => effortCalls.push('low'),
                              children: { props: { selected: false, children: 'Low' } },
                            },
                          },
                          {
                            key: '.$high',
                            props: {
                              className: 'bg-2!',
                              onClick: () => effortCalls.push('high'),
                              children: { props: { selected: true, children: 'High' } },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      };
      const nativeSpec = splitCtx.readNativeModelSelectorSpec(mockBtn);
      assert.ok(nativeSpec && nativeSpec.mode === 'native' && nativeSpec.shouldSplit === false, 'native thought_level must keep AionUi built-in submenu');
      assert.equal(nativeSpec.activeModel.id, 'claude-opus-4-6');
      assert.equal(nativeSpec.activeEffort.value, 'high');
      nativeSpec.onSelectModel('claude-sonnet-4-6');
      nativeSpec.effortItems[0].onSelect();
      assert.deepEqual(selectedCalls, ['claude-sonnet-4-6']);
      assert.deepEqual(effortCalls, ['low']);

      // 3) 扁平模式 Fiber 解析（Antigravity 无 thought-level 子菜单）
      const agPicked = [];
      const mockAgBtn = {
        disabled: false,
        querySelector: () => null,
        __reactFiber$mock: {
          memoizedProps: {},
          return: {
            memoizedProps: {
              droplist: {
                props: {
                  children: {
                    props: {
                      models: flatModels,
                      currentModelId: 'gemini-helium-high',
                      disabled: false,
                      onSelect: (id) => agPicked.push(id),
                    },
                  },
                },
              },
            },
          },
        },
      };
      const agFiberSpec = splitCtx.readNativeModelSelectorSpec(mockAgBtn);
      assert.ok(agFiberSpec && agFiberSpec.mode === 'flat' && agFiberSpec.shouldSplit === true);
      assert.equal(agFiberSpec.activeModel.label, 'Gemini Helium');
      assert.equal(agFiberSpec.activeEffort.value, 'gemini-helium-high');
      agFiberSpec.onSelectModel('gemini-helium-xhigh');
      assert.deepEqual(agPicked, ['gemini-helium-xhigh']);

      // 4) 二级菜单左右防遮挡定位
      const rightEdgePos = splitCtx.computeSubmenuPosition(
        { left: 1020, right: 1260, width: 240 },
        { top: 120 },
        180,
        160,
        1280,
        720,
      );
      assert.equal(rightEdgePos.side, 'left', 'right-side chat header must open submenu to the left');
      assert.ok(rightEdgePos.left + 180 <= 1020, 'left-side submenu must not overlap L1 menu');

      const leftEdgePos = splitCtx.computeSubmenuPosition(
        { left: 140, right: 380, width: 240 },
        { top: 120 },
        180,
        160,
        1280,
        720,
      );
      assert.equal(leftEdgePos.side, 'right', 'left-side home selector must open submenu to the right');
      assert.ok(leftEdgePos.left >= 380, 'right-side submenu must not overlap L1 menu');

      const clampedBottomPos = splitCtx.computeSubmenuPosition(
        { left: 1020, right: 1260, width: 240 },
        { top: 640 },
        180,
        160,
        1280,
        720,
      );
      assert.ok(clampedBottomPos.top + 160 <= 710, 'submenu must clamp inside viewport bottom');

      // 5) 对角防误触安全三角判定
      const leftSubRect = { left: 834, right: 1014, top: 115, bottom: 275 };
      assert.equal(
        splitCtx.isPointerTowardRect({ x: 1120, y: 140 }, { x: 1090, y: 160 }, leftSubRect, 'left'),
        true,
        'diagonal move toward left submenu must return true',
      );
      assert.equal(
        splitCtx.isPointerTowardRect({ x: 1120, y: 140 }, { x: 1120, y: 175 }, leftSubRect, 'left'),
        false,
        'vertical row switch must return false',
      );

      // 6) 2 级菜单树（Antigravity）
      const agTree = splitCtx.buildCascadeMenuTree(flatSpec);
      assert.equal(agTree.groupedByFamily, false, 'Antigravity 8 base models must stay flat L1');
      assert.equal(agTree.maxDepth, 2, 'Antigravity tree must be 2 levels');
      const heliumNode = agTree.rootNodes.find((n) => n.label === 'Gemini Helium');
      assert.ok(heliumNode && heliumNode.children.length === 4, 'Gemini Helium must expose 4 L2 effort nodes');
      const orchNode = agTree.rootNodes.find((n) => n.label === 'Orchestrator (Neon)');
      assert.ok(orchNode && orchNode.children.length === 0, 'Orchestrator (Neon) must be a leaf node');

      // 7) 3 级菜单树（同模型 + 同强度 + 附加选项绝不丢弃）
      const threeLvlModels = [
        { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
        { id: 'claude-opus-5-5-high-fast', label: 'Claude Opus 5.5 (High, Fast)' },
      ];
      const threeLvlSpec = splitCtx.buildSplitModelSpec({
        models: threeLvlModels,
        currentModelId: 'claude-opus-5-5-high-fast',
      });
      assert.equal(threeLvlSpec.mode, 'flat');
      assert.equal(threeLvlSpec.groups.length, 1);
      assert.equal(threeLvlSpec.groups[0].variants.length, 3, 'High and High, Fast must both be preserved');
      const threeLvlTree = splitCtx.buildCascadeMenuTree(threeLvlSpec);
      assert.equal(threeLvlTree.maxDepth, 3, 'same effort with extra option must expand to 3 levels');
      const opusNode = threeLvlTree.rootNodes[0];
      const highBranch = opusNode.children.find((c) => c.label === '高');
      assert.ok(highBranch && highBranch.kind === 'effort' && highBranch.children.length === 2, 'High bucket must expand 2 L3 leaf options');
      assert.equal(highBranch.active, true);
      assert.equal(highBranch.badgeText, 'Fast');

      // 8) 多品牌大列表自动家族分组（Cursor 风格 >= 14 模型）
      const multiBrandModels = [
        { id: 'default[]', label: 'Auto' },
        { id: 'claude-opus-5-5', label: 'claude-opus-5-5' },
        { id: 'claude-sonnet-5-5', label: 'claude-sonnet-5-5' },
        { id: 'claude-haiku-5-5', label: 'claude-haiku-5-5' },
        { id: 'claude-fable-5-2', label: 'claude-fable-5-2' },
        { id: 'gemini-4-neon', label: 'gemini-4-neon' },
        { id: 'gemini-4-carbon', label: 'gemini-4-carbon' },
        { id: 'gemini-4-hydrogen', label: 'gemini-4-hydrogen' },
        { id: 'gemini-4-argon', label: 'gemini-4-argon' },
        { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' },
        { id: 'gpt-6.1-sol', label: 'gpt-6.1-sol' },
        { id: 'gpt-6-astra', label: 'gpt-6-astra' },
        { id: 'grok-4.7', label: 'grok-4.7' },
        { id: 'grok-4.6', label: 'grok-4.6' },
        { id: 'kimi-k3', label: 'kimi-k3' },
        { id: 'glm-5.2', label: 'glm-5.2' },
      ];
      const groupedSpec = splitCtx.buildSplitModelSpec({
        models: multiBrandModels,
        currentModelId: 'claude-fable-5-2',
      });
      assert.equal(groupedSpec.shouldSplit, true, 'large multi-brand list must enable cascade menu');
      assert.equal(groupedSpec.mode, 'grouped');
      const groupedTree = splitCtx.buildCascadeMenuTree(groupedSpec);
      assert.equal(groupedTree.groupedByFamily, true);
      assert.ok(groupedTree.maxDepth >= 2);
      assert.equal(groupedTree.rootNodes[0].label, 'Auto', 'Auto must be pinned first');
      for (const famName of ['Claude', 'Gemini', 'GPT', 'Grok']) {
        assert.ok(groupedTree.rootNodes.some((n) => n.kind === 'family' && n.label === famName), `missing family node ${famName}`);
      }
      const claudeFam = groupedTree.rootNodes.find((n) => n.kind === 'family' && n.label === 'Claude');
      assert.equal(claudeFam.active, true);
      assert.equal(claudeFam.badgeText, 'claude-fable-5-2');

      // 9) 3 级继续向左外延定位（绝不覆盖父级 2 级菜单）
      const l3LeftPos = splitCtx.computeSubmenuPosition(
        { left: 834, right: 1014, width: 180 },
        { top: 160 },
        170,
        120,
        1280,
        720,
        'left',
      );
      assert.equal(l3LeftPos.side, 'left', 'L3 with preferredSide=left must continue expanding left');
      assert.ok(l3LeftPos.left + 170 <= 834, 'L3 submenu must not overlap L2 menu');

      // 10) React 19 双缓冲旧 Fiber 切换后防卡死回归测试
      const staleCalls = [];
      const freshCalls = [];
      const fiberRoot = { current: null };
      const hostRootA = { tag: 3, stateNode: fiberRoot, return: null, alternate: null, child: null };
      const hostRootB = { tag: 3, stateNode: fiberRoot, return: null, alternate: hostRootA, child: null };
      hostRootA.alternate = hostRootB;
      fiberRoot.current = hostRootB;
      const dropdownA = {
        tag: 0,
        return: hostRootA,
        alternate: null,
        sibling: null,
        memoizedProps: {
          droplist: {
            props: {
              children: {
                props: {
                  models: flatModels,
                  currentModelId: 'gemini-4-neon-high',
                  disabled: true,
                  onSelect: (id) => staleCalls.push(id),
                },
              },
            },
          },
        },
      };
      const dropdownB = {
        tag: 0,
        return: hostRootB,
        alternate: dropdownA,
        sibling: null,
        memoizedProps: {
          droplist: {
            props: {
              children: {
                props: {
                  models: flatModels,
                  currentModelId: 'gemini-pro-orchestrator',
                  disabled: false,
                  onSelect: (id) => freshCalls.push(id),
                },
              },
            },
          },
        },
      };
      dropdownA.alternate = dropdownB;
      hostRootA.child = dropdownA;
      hostRootB.child = dropdownB;
      const btnFiberA = { tag: 5, return: dropdownA, alternate: null, sibling: null, memoizedProps: {} };
      const btnFiberB = { tag: 5, return: dropdownB, alternate: btnFiberA, sibling: null, memoizedProps: {} };
      btnFiberA.alternate = btnFiberB;
      dropdownA.child = btnFiberA;
      dropdownB.child = btnFiberB;
      const staleDomBtn = {
        disabled: false,
        querySelector: () => null,
        __reactFiber$mock: btnFiberA,
      };
      const recoveredSpec = splitCtx.readNativeModelSelectorSpec(staleDomBtn);
      assert.ok(recoveredSpec, 'must recover spec from committed alternate tree');
      assert.equal(recoveredSpec.disabled, false, 'must NOT stay stuck disabled from stale alternate fiber');
      assert.equal(recoveredSpec.activeModel.label, 'Orchestrator (Carbon)');
      assert.equal(recoveredSpec.activeVariant.id, 'gemini-pro-orchestrator');
      recoveredSpec.onSelectModel('gemini-helium-xhigh');
      assert.deepEqual(staleCalls, [], 'stale onSelect closure must NOT be called');
      assert.deepEqual(freshCalls, ['gemini-helium-xhigh'], 'fresh committed onSelect closure must be called');

      // 11) 共享父节点 bailout 分支（parentA.child === parentB.child）
      const bailRootObj = { current: null };
      const bailRootA = { tag: 3, stateNode: bailRootObj, return: null, alternate: null, child: null };
      const bailRootB = { tag: 3, stateNode: bailRootObj, return: null, alternate: bailRootA, child: null };
      bailRootA.alternate = bailRootB;
      bailRootObj.current = bailRootB;
      const sharedChildA = { tag: 5, return: bailRootA, alternate: null, sibling: null };
      const sharedChildB = { tag: 5, return: bailRootB, alternate: sharedChildA, sibling: null };
      sharedChildA.alternate = sharedChildB;
      bailRootA.child = sharedChildB;
      bailRootB.child = sharedChildB;
      assert.equal(splitCtx.resolveCurrentFiber(sharedChildA), sharedChildB, 'bailout branch must return committed childB');
      assert.equal(splitCtx.resolveCurrentFiber(sharedChildB), sharedChildB, 'bailout branch must keep committed childB');

      // 12) 单按钮 + 递归多级菜单 + 防卡死静态守卫
      for (const reqTok of ['cb-split-subpopover', 'cb-split-row-arrow', 'cb-split-pill-eff', 'computeSubmenuPosition', 'buildCascadeMenuTree', 'resolveCurrentFiber', 'ensureSplitBusyPoll']) {
        assert.ok(trSrc.includes(reqTok), `aionui-team-roles.js missing ${reqTok}`);
      }
      assert.equal(trSrc.includes('cb-split-effort-btn'), false, 'old split effort button must be removed');
    }

    // 13) 被取代/中断的旧工具步止转验证（buildAggregatedGroupSummaryInfo + humanizeViewSteps 已中断分支）
    {
      function extractFn(src, sigRegex) {
        const m = src.match(sigRegex);
        assert.ok(m, `extractFn failed for ${sigRegex}`);
        return m[0];
      }
      const fnCode = [
        extractFn(trSrc, /  function parseJsonSafeClient\(raw\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function shortFileBaseClient\(rawPath\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function formatZhSec\(secVal\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function lookupMsgStartedAtClient\(msg, serverSummaries\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function lookupServerSummaryClient\(msg, c, serverSummaries\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function parseOutcomeMetaClient\(rawOut, srvSum, isRun\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function cleanPlanTitleClient\(raw\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function summarizeCommandClient\(rawCmd, toolSummary\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function classifyToolVerbClient\(msg, serverSummaries\) \{[\s\S]*?\n  \}/),
        extractFn(trSrc, /  function buildAggregatedGroupSummaryInfo\(toolMsgs, serverSummaries, opts\) \{[\s\S]*?\n  \}/),
      ].join('\n');
      const aggCtx = { Date, Math, Number, String, Array, Boolean, Object, RegExp, JSON };
      vm.runInNewContext(fnCode, aggCtx);
      const staleInProg = [{
        type: 'acp_tool_call',
        created_at: Date.now() - 344000,
        content: {
          update: {
            status: 'in_progress',
            kind: 'read',
            title: 'Read /workspace/scripts/game.gd',
            raw_input: { file_path: '/workspace/scripts/game.gd' },
          },
        },
      }];
      const liveInfo = aggCtx.buildAggregatedGroupSummaryInfo(staleInProg, {}, { superseded: false });
      assert.equal(liveInfo.running, true, 'active in_progress tool group should report running=true');
      assert.ok(String(liveInfo.text).includes('正在执行'), 'active group text should contain 正在执行');
      const supInfo = aggCtx.buildAggregatedGroupSummaryInfo(staleInProg, {}, { superseded: true });
      assert.equal(supInfo.running, false, 'superseded in_progress tool group must stop spinning');
      assert.equal(String(supInfo.text).includes('正在执行'), false, 'superseded group text must not contain 正在执行');
      assert.ok(trSrc.includes("meta: '已中断'"), 'humanizeViewSteps must mark superseded running rows as 已中断');
      assert.ok(trSrc.includes('hasLaterChatSiblingAfterGroup'), 'syncSubagentBadges must check later chat siblings');
    }

    // 14) 全类型错误卡片分类、备用模型降级、6 条安全门槛、熔断与忙时切模型避让
    {
      function extractErrFn(src, sigRegex) {
        const m = src.match(sigRegex);
        assert.ok(m, `extractErrFn failed for ${sigRegex}`);
        return m[0];
      }
      const errCode = [
        'var ERR_REC_WINDOW_MS = 10 * 60 * 1000;',
        'var ERR_REC_MAX_ATTEMPTS = 2;',
        extractErrFn(trSrc, /  var QUOTA_WINDOW_LIMIT_RE = [^\n]+;/),
        extractErrFn(trSrc, /  function parseQuotaResetTs\(txt, nowTs\) \{[\s\S]*?\n  \}/),
        extractErrFn(trSrc, /  function formatHm\(ts\) \{[\s\S]*?\n  \}/),
        extractErrFn(trSrc, /  function classifyChatErrorCard\(rawText, ctxText\) \{[\s\S]*?\n  \}/),
        extractErrFn(trSrc, /  function resolveFallbackModelForError\(currentModel, backend, exhaustedHint\) \{[\s\S]*?\n  \}/),
        extractErrFn(trSrc, /  function shouldAutoResumeErrorCard\(params\) \{[\s\S]*?\n  \}/),
      ].join('\n');
      const errCtx = { Date, Math, Number, String, Array, Boolean, Object, RegExp, Intl, isFinite };
      vm.runInNewContext(errCode, errCtx);

      // 8 类错误精准分类
      const c1 = errCtx.classifyChatErrorCard('UNKNOWN_UPSTREAM_ERROR Output retries exhausted after 4 attempts');
      assert.equal(c1.kind, 'output_truncated');
      assert.equal(c1.autoResume, true);
      assert.equal(c1.autoSwitchOnFirst, false);
      assert.equal(c1.autoSwitchOnSecond, true);

      const c2 = errCtx.classifyChatErrorCard("You've hit your Fable limit · resets Dec 16. Switch to another model");
      assert.equal(c2.kind, 'single_model_limit');
      assert.equal(c2.autoResume, true);
      assert.equal(c2.autoSwitchOnFirst, true);
      assert.equal(c2.exhaustedModel, 'Fable');

      const c3 = errCtx.classifyChatErrorCard('Agent killed: team MCP rebuild');
      assert.equal(c3.kind, 'transport_killed');
      assert.equal(c3.autoResume, true);
      assert.equal(c3.autoSwitchOnSecond, false);

      const c4 = errCtx.classifyChatErrorCard('上游 Agent 或模型服务商出错 可重试 UNKNOWN_UPSTREAM_ERROR 503');
      assert.equal(c4.kind, 'generic_upstream_retryable');
      assert.equal(c4.autoResume, true);
      assert.equal(c4.autoSwitchOnSecond, true);

      const c5 = errCtx.classifyChatErrorCard('print timeout after 1h0m0s while waiting on 1 background task(s)');
      assert.equal(c5.kind, 'agy_bg_timeout');
      assert.equal(c5.autoResume, false);

      const c6 = errCtx.classifyChatErrorCard("You've hit your weekly limit rate_limit");
      assert.equal(c6.kind, 'pool_quota_limit');
      assert.equal(c6.autoResume, false);

      const c7 = errCtx.classifyChatErrorCard('FAILED_PRECONDITION (code 400): User location is not supported for the API use.');
      assert.equal(c7.kind, 'location_proxy');
      assert.equal(c7.autoResume, false);

      const c8 = errCtx.classifyChatErrorCard('Authentication required close_reason_summary=Authentication required');
      assert.equal(c8.kind, 'auth_required');
      assert.equal(c8.autoResume, false);

      const c10 = errCtx.classifyChatErrorCard('上游 Agent 或模型服务商出错 可重试 UNKNOWN_UPSTREAM_ERROR root agent idle; waiting up to 1h0m0s for 1 background task(s)');
      assert.equal(c10.kind, 'bg_wait_interrupted');
      assert.equal(c10.autoResume, false);
      assert.equal(c10.autoSwitchOnFirst, false);
      assert.equal(c10.autoSwitchOnSecond, false);
      assert.equal(c10.isInfo, true);

      const c11 = errCtx.classifyChatErrorCard('error: There was a network issue connecting to the server, please try again. (response may be truncated)');
      assert.equal(c11.kind, 'network_transient');
      assert.equal(c11.autoResume, true);
      assert.equal(c11.autoSwitchOnFirst, false);
      assert.equal(c11.autoSwitchOnSecond, false);

      const c12 = errCtx.classifyChatErrorCard('Stream cancelled by user');
      assert.equal(c12.kind, 'user_cancelled');
      assert.equal(c12.autoResume, false);
      assert.equal(c12.isInfo, true);

      const c13 = errCtx.classifyChatErrorCard('HTTP 529 overloaded_error unexpected EOF');
      assert.equal(c13.kind, 'network_transient');
      assert.equal(c13.autoResume, true);
      assert.equal(c13.autoSwitchOnSecond, false);

      // 历史引用 5-hour limit 不得覆盖明确的 bg_wait_interrupted
      const c14 = errCtx.classifyChatErrorCard(
        'root agent idle; waiting up to 1h0m0s for 1 background task(s)',
        "You've hit your 5-hour limit · resets 3:50am (America/Los_Angeles)"
      );
      assert.equal(c14.kind, 'bg_wait_interrupted');

      // 1M 大窗口上下文压缩上限按百分比计算（不再被 150K 截断在 15%）
      const fnCompactLimit = extractErrFn(trSrc, /  function computeEffectiveCompactLimit\(d, cfg\) \{[\s\S]*?\n  \}/);
      const compactCtx = { Math, Number, getAutoCompactCfg: () => ({ tokenThreshold: 150000, pctThreshold: 55 }) };
      vm.runInNewContext(fnCompactLimit, compactCtx);
      assert.equal(compactCtx.computeEffectiveCompactLimit({ contextWindow: 1000000 }, { tokenThreshold: 150000, pctThreshold: 55 }), 550000);
      assert.equal(compactCtx.computeEffectiveCompactLimit({ contextWindow: 200000 }, { tokenThreshold: 150000, pctThreshold: 55 }), 110000);

      // 5 小时额度窗口识别（上下文原文在错误卡上方）
      const c9 = errCtx.classifyChatErrorCard(
        '上游 Agent 或模型服务商出错 可重试 UNKNOWN_UPSTREAM_ERROR 503',
        "You've hit your 5-hour limit · resets 3:50am (America/Los_Angeles)"
      );
      assert.equal(c9.kind, 'window_quota_limit');
      assert.equal(c9.autoResume, false);
      assert.equal(c9.autoSwitchOnFirst, false);
      assert.equal(c9.autoSwitchOnSecond, false);
      const c9NoCtx = errCtx.classifyChatErrorCard('上游 Agent 或模型服务商出错 可重试 UNKNOWN_UPSTREAM_ERROR 503');
      assert.equal(c9NoCtx.kind, 'generic_upstream_retryable');
      assert.equal(
        errCtx.parseQuotaResetTs('resets 3:50am (America/Los_Angeles)', Date.UTC(2026, 11, 23, 11, 20)),
        Date.UTC(2026, 11, 23, 11, 50)
      );
      assert.equal(errCtx.parseQuotaResetTs('no reset hint here', Date.UTC(2026, 11, 23, 11, 20)), 0);

      // 备用模型降级映射
      assert.equal(errCtx.resolveFallbackModelForError('gemini-pro-orchestrator', 'antigravity', ''), 'gemini-4-neon-high');
      assert.equal(errCtx.resolveFallbackModelForError('gemini-4-carbon-high', 'antigravity', ''), 'gemini-4-neon-high');
      assert.equal(errCtx.resolveFallbackModelForError('gemini-4-neon-high', 'antigravity', ''), 'gemini-helium-high');
      assert.equal(errCtx.resolveFallbackModelForError('gemini-helium-high', 'antigravity', ''), 'gemini-helium-medium');
      assert.equal(errCtx.resolveFallbackModelForError('gemini-helium-medium', 'antigravity', ''), 'claude-sonnet-5-5-medium');
      assert.equal(errCtx.resolveFallbackModelForError('claude-opus-5-5-high', 'antigravity', ''), 'gemini-4-neon-high');
      assert.equal(errCtx.resolveFallbackModelForError('claude-sonnet-5-5-medium', 'antigravity', ''), 'gemini-helium-high');
      assert.equal(errCtx.resolveFallbackModelForError('claude-sonnet-5-5-medium', '', ''), 'gemini-helium-high');
      assert.equal(errCtx.resolveFallbackModelForError('', 'antigravity', ''), 'gemini-helium-high');
      assert.equal(errCtx.resolveFallbackModelForError('claude-fable-5-2', 'custom', 'Fable'), 'opus');
      assert.equal(errCtx.resolveFallbackModelForError('opus', 'claude', ''), 'sonnet');

      // 6 条安全门槛 + 10 分钟 2 次熔断
      const now = 1700000000000;
      const baseOk = { cls: c1, autoEnabled: true, isHistorical: false, isLatest: true, isBusy: false, hasDraft: false, alreadyHandled: false, attempts: [], nowTs: now };
      assert.deepEqual(JSON.parse(JSON.stringify(errCtx.shouldAutoResumeErrorCard(baseOk))), { allow: true, reason: 'ok', switchModel: false, attemptNo: 1 });
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, isHistorical: true }).reason, 'historical_card');
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, isBusy: true }).reason, 'conversation_busy');
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, hasDraft: true }).reason, 'draft_active');
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, isLatest: false }).reason, 'not_latest');
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, autoEnabled: false }).reason, 'disabled_by_user');
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, alreadyHandled: true }).reason, 'already_handled');
      // 第 2 次自动切稳健模型
      assert.deepEqual(JSON.parse(JSON.stringify(errCtx.shouldAutoResumeErrorCard({ ...baseOk, attempts: [now - 60000] }))), { allow: true, reason: 'ok', switchModel: true, attemptNo: 2 });
      // 第 3 次触发熔断
      assert.equal(errCtx.shouldAutoResumeErrorCard({ ...baseOk, attempts: [now - 120000, now - 30000] }).reason, 'circuit_breaker');
      // Fable 限流第 1 次就切模型
      assert.deepEqual(JSON.parse(JSON.stringify(errCtx.shouldAutoResumeErrorCard({ ...baseOk, cls: c2 }))), { allow: true, reason: 'ok', switchModel: true, attemptNo: 1 });

      // 静态守卫：忙时切模型避让、卡死预警、自动压缩兜底值与 MutationObserver 白名单
      assert.ok(trSrc.includes('isConversationBusyForModelSwitch'), 'switch_model must defer while busy');
      assert.ok(trSrc.includes("ev.kind === 'quota_window_reset'"), 'SSE handler must dispatch quota_window_reset');
      assert.ok(trSrc.includes('function deliverQuotaResetResume(ev)'), 'deliverQuotaResetResume helper missing');
      assert.ok(trSrc.includes("!paneTgt.tid && cls.kind === 'window_quota_limit'"), 'card-based quota auto-resume must be solo-only');
      assert.ok(trSrc.includes('getCurrentTeamMemberModelId'), 'switch_model must skip redundant PATCH when model already matches');
      assert.ok(trSrc.includes('疑似命令卡住 '), 'syncFlowLiveStatus must warn when tool runs >= 10 min');
      // VM 验证：computeStallWarnMinutes 5 场景防误报（思考态/activeAct.at/并发推进/长运行）
      {
        const fnStall = extractErrFn(trSrc, /  function computeStallWarnMinutes\(opts\) \{[\s\S]*?\n  \}/);
        const stallCtx = { Date, Number, String, Array, Math };
        vm.runInNewContext(fnStall, stallCtx);
        const baseNow = 1800000000000;
        assert.equal(stallCtx.computeStallWarnMinutes({
          now: baseNow, phase: 'thinking', activeAct: null,
          runningNonMate: [{ startedAt: baseNow - 22 * 60000, updatedAt: baseNow - 22 * 60000 }],
          actions: [{ at: baseNow - 5000 }], turnStartedAt: baseNow - 5 * 60000, phaseStartedAt: baseNow - 5000,
        }), 0, 'thinking phase must not warn about 22m stale bg task');
        assert.equal(stallCtx.computeStallWarnMinutes({
          now: baseNow, phase: 'executing', activeAct: { at: baseNow - 5000 },
          runningNonMate: [], actions: [], turnStartedAt: baseNow - 20 * 60000, phaseStartedAt: baseNow - 5000,
        }), 0, 'activeAct with only .at running 5s must not warn even if turn is 20m old');
        assert.equal(stallCtx.computeStallWarnMinutes({
          now: baseNow, phase: 'executing', activeAct: { at: baseNow - 12 * 60000 },
          runningNonMate: [], actions: [], turnStartedAt: baseNow - 15 * 60000, phaseStartedAt: baseNow - 12 * 60000,
        }), 12, 'activeAct with only .at running 12m must return 12');
        assert.equal(stallCtx.computeStallWarnMinutes({
          now: baseNow, phase: 'executing', activeAct: null,
          runningNonMate: [{ startedAt: baseNow - 15 * 60000, updatedAt: baseNow - 15 * 60000 }],
          actions: [{ at: baseNow - 10000, verb: '改文件' }], turnStartedAt: baseNow - 16 * 60000, phaseStartedAt: baseNow - 10000,
        }), 0, 'active progress 10s ago must suppress bg-task stall warning');
        assert.equal(stallCtx.computeStallWarnMinutes({
          now: baseNow, phase: 'executing', activeAct: null,
          runningNonMate: [{ startedAt: baseNow - 14 * 60000, updatedAt: baseNow - 14 * 60000 }],
          actions: [{ at: baseNow - 14 * 60000 }], turnStartedAt: baseNow - 14 * 60000, phaseStartedAt: baseNow - 14 * 60000,
        }), 14, 'silent 14m current-turn bg task with no newer steps must return 14');
      }
      assert.ok(trSrc.includes('data-cb-err-recovery'), 'error recovery nodes must be whitelisted in MutationObserver');
      assert.ok(trSrc.includes('data-cb-raw-fp'), 'error card clean fingerprint caching missing');
      assert.ok(trSrc.includes('function readCleanErrorCardText('), 'readCleanErrorCardText helper missing');
      assert.ok(trSrc.includes('cb-conv-clear-ctx-btn'), 'solo conversation compact button missing');
      assert.ok(trSrc.includes('/compact-handoff'), 'compact-handoff endpoint wiring missing');
      assert.ok(trSrc.includes('/events/busy'), 'SSE /events/busy wiring missing');
      assert.ok(trSrc.includes('cb-err-rec-bar.is-info'), 'info bar style missing for bg_wait_interrupted');
      assert.ok(trSrc.includes('检查后台并续跑'), 'bg_wait_interrupted button label missing');
      assert.ok(trSrc.includes('新指令已在继续执行，本条仅为上一轮打断留下的状态提示，可忽略。'), 'bg_wait_interrupted busy status text missing');
      assert.ok(trSrc.includes(': 150000,') && trSrc.includes(': 55,') && trSrc.includes(': 10,'), 'autoCompact fallback defaults must match backend 150000/55/10');
      assert.ok(trSrc.includes('function buildLiveStateIconHtml('), 'icon-only live state helper missing');
      assert.ok(trSrc.includes('function syncMultiPaneSlotFlowStatuses('), 'multi-pane per-slot status bar helper missing');
      assert.ok(trSrc.includes('cb-flow-live-status-slot'), 'multi-pane slot status testid missing');
      assert.ok(trSrc.includes('.cb-st-ico'), 'unified state icon CSS class missing');
      assert.ok(trSrc.includes('[data-testid^="team-tab-status-"] { display: none !important; }'), 'native team-tab-status dot must be hidden when custom icon active');
      assert.equal(trSrc.includes('cb-tab-live-txt'), false, 'tab live pill must stay icon-only without text');
      assert.equal(trSrc.includes('cb-sb-live-txt'), false, 'sidebar live badge must stay icon-only without text');
      assert.equal(trSrc.includes('cb-flow-roster-strip'), false, 'in-chat team roster strip must stay removed to avoid duplicating team tab bar');
      // VM 验证：折叠原生重复横幅后 readNativeSendBoxRunState 仍保持 busy=true 并准确提取 queuedCount
      {
        const fnElapsed = extractErrFn(trSrc, /  function parseElapsedBannerSeconds\(txt\) \{[\s\S]*?\n  \}/);
        const fnReadNative = extractErrFn(trSrc, /  function readNativeSendBoxRunState\(panel, trackKey\) \{[\s\S]*?\n  \}/);
        const natCtx = {
          Date, Number, String, Boolean, Math, RegExp,
          liveActState: { uiBusyKey: '', uiBusySince: 0, lastNativeStatus: '' },
          isSendBoxBusy: () => false,
          getActiveVisibleSendBoxPanel: () => null,
          isActiveTeamTabNativeActive: () => false,
        };
        vm.runInNewContext(fnElapsed + '\n' + fnReadNative, natCtx);
        const outer = { tagName: 'DIV' };
        const collapsedBanner = {
          className: 'mb--20px rd-t-20px',
          offsetParent: null,
          textContent: '正在处理……已排队 2 条 (1分 23秒)',
          getAttribute: (k) => (k === 'data-cb-native-banner-collapsed' ? '1' : null),
        };
        const hostParent = { offsetParent: {}, children: [collapsedBanner, outer] };
        outer.parentElement = hostParent;
        const panel = { parentElement: outer };
        const res = natCtx.readNativeSendBoxRunState(panel, 't1|c1');
        assert.equal(res.busy, true, 'collapsed native banner must still keep busy=true');
        assert.equal(res.queuedCount, 2, 'must extract queuedCount=2 from collapsed native banner');
        assert.equal(res.stoppedLike, false, 'processing banner must not be marked stoppedLike');
        // 隐藏 Tab 的 hostParent 不得误读
        const hiddenHost = { offsetParent: null, children: [collapsedBanner, { parentElement: null }] };
        hiddenHost.children[1].parentElement = hiddenHost;
        const resHidden = natCtx.readNativeSendBoxRunState({ parentElement: hiddenHost.children[1] }, 't1|c2');
        assert.equal(resHidden.busy, false, 'hidden hostParent must not report busy=true');
      }
    }
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
  console.log('pre-work council + UI static enhancements: ok');
}

function testMandatorySubagentGuardAndEfficiency() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-subagent-guard-'));
  try {
    const storePath = path.join(tmp, 'roles.json');
    const guardPath = path.join(tmp, 'team-roles-guard.py');
    teamRoles.saveGlobalConfig({
      globalDefaults: {
        rules: ['zh', 'lock', 'fast_pace'],
        protectedFiles: ['project.godot'],
      },
    }, { storePath, guardScriptPath: guardPath, dataHome: tmp, appDataDir: path.join(tmp, 'no-aion') });
    assert.equal(fs.existsSync(guardPath), true, 'guardPath must stay isolated under tmp');
    // 兼容 guardPath 别名：同样不得污染宿主 ~/.takt-ai/team-roles-guard.py
    const guardAliasPath = path.join(tmp, 'team-roles-guard-alias.py');
    teamRoles.saveGlobalConfig({
      globalDefaults: {
        rules: ['zh', 'lock', 'fast_pace'],
        protectedFiles: ['project.godot'],
      },
    }, { storePath, guardPath: guardAliasPath, dataHome: tmp, appDataDir: path.join(tmp, 'no-aion') });
    assert.equal(fs.existsSync(guardAliasPath), true, 'guardPath alias must redirect guard write into tmp');
    fs.writeFileSync(guardPath, teamRoles.buildRuntimeGuardPythonSource(storePath), 'utf8');

    const runPy = (mode, payload) => {
      const r = spawnSync('python', [guardPath, mode, 'antigravity'], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, `python guard exited ${r.status}: ${r.stderr}`);
      return r.stdout;
    };

    // 1. Antigravity SessionStart 必须注入按需子代理提醒
    const remindOut = runPy('remind', { cwd: tmp });
    const remindObj = JSON.parse(remindOut);
    const remindMsg = remindObj && remindObj.injectSteps && remindObj.injectSteps[0]
      && remindObj.injectSteps[0].systemMessage && remindObj.injectSteps[0].systemMessage.systemMessage;
    assert.ok(remindMsg && remindMsg.includes('[按需合理用子代理]'), `remind missing subagent tag: ${remindOut}`);
    assert.ok(remindMsg.includes('invoke_subagent'), `remind missing invoke_subagent: ${remindOut}`);

    // 2. 开启 lock 保护 project.godot 时，只读子代理（research）不得误拦，直接编辑仍须拦截
    const allowOut = runPy('guard', {
      tool_name: 'invoke_subagent',
      tool_input: { TypeName: 'research', Role: 'Config Reader', Prompt: 'Check project.godot', path: 'project.godot' },
      cwd: tmp,
    });
    assert.equal(JSON.parse(allowOut).decision, 'allow');

    const denyOut = runPy('guard', {
      tool_name: 'edit_file',
      tool_input: { Path: 'project.godot', Target: 'a', Replacement: 'b' },
      cwd: tmp,
    });
    assert.equal(JSON.parse(denyOut).decision, 'deny');

    // 3. readConversationEfficiency 必须正确统计 invoke_subagent/run_workflow/Agent/Task 且不误计 TaskCreate
    const dbPath = path.join(tmp, 'eff.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversations (id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, agents TEXT, lead_agent_id TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT, type TEXT, content TEXT, created_at INTEGER);
    `);
    db.prepare('INSERT INTO conversations (id, name) VALUES (?, ?)').run('c-eff', '效率测试会话');
    const ins = db.prepare('INSERT INTO messages (conversation_id, type, content, created_at) VALUES (?, ?, ?, ?)');
    ins.run('c-eff', 'tool_call', JSON.stringify({ name: 'subagent: Legacy', args: { type: 'image-generator' }, status: 'completed' }), 100);
    ins.run('c-eff', 'tool_call', JSON.stringify({ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Scanner' }, status: 'completed' }), 101);
    ins.run('c-eff', 'tool_call', JSON.stringify({ name: 'run_workflow', args: { Description: 'Batch scan' }, status: 'completed' }), 102);
    ins.run('c-eff', 'acp_tool_call', JSON.stringify({ update: { title: 'Agent: Explore auth', rawInput: { description: 'scan auth' }, status: 'completed', _meta: { claudeCode: { toolName: 'Agent' } } } }), 103);
    ins.run('c-eff', 'acp_tool_call', JSON.stringify({ update: { title: 'Task (parallel)', status: 'completed' } }), 104);
    ins.run('c-eff', 'acp_tool_call', JSON.stringify({ update: { title: 'TaskCreate', rawInput: { subject: 'create todo' }, status: 'completed' } }), 105);
    db.close();

    const eff = teamRoles.readConversationEfficiency({ aionUiDbPath: dbPath, conversationId: 'c-eff' });
    assert.equal(eff.ok, true);
    assert.equal(eff.subagentCount, 5, `expected 5 real subagents (excluding TaskCreate), got ${eff.subagentCount}`);
    assert.equal(eff.subagents.length, 5);
    assert.ok(!eff.subagents.some((s) => /TaskCreate/i.test(s.rawName || s.label)));
    console.log('mandatory subagent guard + efficiency stats: ok');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
}

function testBlindReviewPitfallAndGuardCompactGate() {
  const ctx = createTempContext();
  try {
    const saved = teamRoles.saveTeamConfig({
      teamId: 'team-alpha',
      name: '项目团队 Alpha',
      workspace: ctx.wsA,
      rules: ['zh', 'report', 'nogit', 'lock'],
      protectedFiles: ['C:\\Users\\alice\\work\\.env', 'note-UTC+8.txt', 'config/settings.json'],
      members: [
        {
          assistantId: 'bare:vps_claude_cc_remote',
          name: 'VPS Claude (主脑)',
          isLead: true,
          memberRoles: ['核心攻坚', '方案拍板', '审稿终验'],
          duties: ['fast_execution'],
          permissions: { allowDirectWrite: false, allowMultiDir: true, allowShellBuild: true, hasVisualAccept: false },
          checks: { dispatch7: true, review: true },
        },
        {
          assistantId: 'bare:a9f3c21e',
          name: 'Antigravity',
          isLead: false,
          memberRoles: ['主力开发'],
          duties: ['fast_execution'],
          permissions: { allowDirectWrite: true, allowMultiDir: false, allowShellBuild: true, hasVisualAccept: false },
          checks: { draft: true, nodone: true },
        },
      ],
    }, { ...ctx.opts, syncLocalHooks: true });
    assert.equal(saved.ok, true);

    // 1. 验证 blind review / 4-state receipt / P0/P1 证据 / 三行踩坑 / delivery-gate 提示
    const ruleBlock = teamRoles.buildAssistantRuleBlock('bare:vps_claude_cc_remote', saved.config);
    const remLead = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    const remTurn2 = teamRoles.buildPrivacySafeProxyReminder({
      cwd: ctx.wsA,
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: false,
      storePath: ctx.opts.storePath,
    });
    const requiredSnippets = [
      '[DONE]',
      '[DONE_WITH_CONCERNS]',
      '[NEEDS_CONTEXT]',
      '[BLOCKED]',
      '盲审',
      'P0/P1',
      '源码文件与行号',
      '复现命令',
      '实测输出',
      '现象',
      '根因',
      '规避',
      '.cursor/memory/shared-pitfalls.md',
      'work/shared-pitfalls.md',
      '.claude-bridge/delivery-gate.py',
      'cb-state:',
    ];
    for (const tok of requiredSnippets) {
      assert.ok(ruleBlock.includes(tok), `buildAssistantRuleBlock missing: ${tok}`);
      assert.ok(remLead.includes(tok), `buildPrivacySafeProxyReminder missing: ${tok}`);
    }
    for (const tag of ['[DONE]', '[DONE_WITH_CONCERNS]', '[NEEDS_CONTEXT]', '[BLOCKED]']) {
      assert.ok(remTurn2.includes(tag), `turn-2 reminder missing tag: ${tag}`);
    }
    assert.equal(/[A-Za-z]:\\/.test(remLead), false, 'remote reminder must contain zero Windows drive paths');
    assert.equal(/AppData|alice|Administrator|UTC\+8|北京时间/i.test(remLead), false, 'remote reminder must contain zero local fingerprints');
    assert.equal(remLead.includes('note-UTC+8.txt'), false, 'timezone-tagged protected file must be stripped from remote reminder');
    assert.ok(remLead.includes('.env'), 'basename of drive-letter protected file should remain');

    // 验证显式传入 antigravityHooksPath 时精确写入该路径，且不额外双写 ~/.gemini/config/hooks.json
    const agyHooks = JSON.parse(fs.readFileSync(ctx.opts.antigravityHooksPath, 'utf8'));
    const entryKeys = Object.keys(agyHooks['claudebridge-team-roles'] || {}).sort();
    assert.deepEqual(entryKeys, ['PostToolUse', 'PreInvocation', 'PreToolUse', 'SessionStart']);
    assert.ok(
      agyHooks['claudebridge-team-roles'].PostToolUse[0].hooks[0].command.includes('post_edit antigravity'),
      'PostToolUse hook must invoke post_edit antigravity',
    );
    assert.ok(
      agyHooks['claudebridge-team-roles'].PreInvocation[0].command.includes('pre_invoke antigravity'),
      'PreInvocation hook must invoke pre_invoke antigravity',
    );
    // 默认（未显式指定 antigravityHooksPath）时仅写入 ~/.gemini/config/hooks.json 并清理旧 ~/.gemini/antigravity/hooks.json 中的重复键
    const agyCfgHooksPath = teamRoles.defaultAntigravityConfigHooksPath({ homedir: ctx.opts.homedir });
    const agyLegacyHooksPath = teamRoles.defaultAntigravityHooksPath({ homedir: ctx.opts.homedir });
    fs.mkdirSync(path.dirname(agyLegacyHooksPath), { recursive: true });
    fs.writeFileSync(agyLegacyHooksPath, JSON.stringify({
      'claudebridge-team-roles': { PreInvocation: [] },
      'other-plugin': { keep: true },
    }), 'utf8');
    teamRoles.syncRulesToTargets(teamRoles.loadConfig(ctx.opts), { ...ctx.opts, antigravityHooksPath: '', syncLocalHooks: true });
    assert.ok(fs.existsSync(agyCfgHooksPath), 'must write ~/.gemini/config/hooks.json for antigravity-cli');
    const agyCfgHooks = JSON.parse(fs.readFileSync(agyCfgHooksPath, 'utf8'));
    assert.deepEqual(Object.keys(agyCfgHooks['claudebridge-team-roles'] || {}).sort(), ['PostToolUse', 'PreInvocation', 'PreToolUse', 'SessionStart']);
    assert.ok(
      agyCfgHooks['claudebridge-team-roles'].PreInvocation[0].command.includes('pre_invoke antigravity'),
      'config/hooks.json PreInvocation must invoke pre_invoke antigravity',
    );
    const agyLegacyAfter = JSON.parse(fs.readFileSync(agyLegacyHooksPath, 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(agyLegacyAfter, 'claudebridge-team-roles'), false, 'must remove duplicate key from legacy hooks.json');
    assert.deepEqual(agyLegacyAfter['other-plugin'], { keep: true }, 'must preserve unrelated entries in legacy hooks.json');
    assert.equal(saved.sync.hooksUpdated.some((p) => p.includes('.claude')), false);

    // 2. 验证生成的 guard Python 脚本语法干净且无 Python 3.8+ 语法
    const guardPy = ctx.opts.guardScriptPath;
    const guardSrc = fs.readFileSync(guardPy, 'utf8');
    assert.equal(guardSrc.includes(':='), false, 'guard script must stay Python 3.7 safe (no :=)');
    assert.equal(/\blist\[|\bdict\[/.test(guardSrc), false, 'guard script must stay Python 3.7 safe (no PEP 585)');
    assert.equal(/^\s*match\s+\w+:/m.test(guardSrc), false, 'guard script must stay Python 3.7 safe (no match/case)');
    const pyCompile = spawnSync('python', ['-m', 'py_compile', guardPy], { encoding: 'utf8', windowsHide: true });
    assert.equal(pyCompile.status, 0, pyCompile.stderr || pyCompile.stdout);

    const runPy = (args, stdinObj, runCwd) => {
      const r = spawnSync('python', [guardPy, ...args], {
        input: stdinObj ? JSON.stringify(stdinObj) : '',
        cwd: runCwd || ctx.wsUnknown,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(r.status, 0, `python guard exited ${r.status}: ${r.stderr || r.stdout}`);
      return JSON.parse(r.stdout);
    };

    // 3. 在临时 Git 仓库实跑 compact 与 remind
    const tmpGit = path.join(ctx.base, 'tmp_git_repo');
    fs.mkdirSync(tmpGit, { recursive: true });
    const gitRun = (gitArgs) => {
      const g = spawnSync('git', gitArgs, { cwd: tmpGit, encoding: 'utf8', windowsHide: true });
      assert.equal(g.status, 0, `git ${gitArgs.join(' ')} failed: ${g.stderr || g.stdout}`);
    };
    gitRun(['init']);
    gitRun(['config', 'user.email', 'test@example.com']);
    gitRun(['config', 'user.name', 'Test User']);
    fs.writeFileSync(path.join(tmpGit, 'tracked.txt'), 'line1\n', 'utf8');
    gitRun(['add', 'tracked.txt']);
    gitRun(['commit', '-m', 'init']);
    fs.writeFileSync(path.join(tmpGit, 'tracked.txt'), 'line1\nline2\n', 'utf8');
    fs.writeFileSync(path.join(tmpGit, 'untracked_note.txt'), 'temp\n', 'utf8');

    const compactObj = runPy(['compact', 'antigravity'], { cwd: tmpGit }, tmpGit);
    const compactMsg = compactObj.injectSteps && compactObj.injectSteps[0]
      && compactObj.injectSteps[0].systemMessage && compactObj.injectSteps[0].systemMessage.systemMessage;
    assert.ok(compactMsg && compactMsg.includes('[Git改动快照]'), `compact missing git snapshot: ${compactMsg}`);
    assert.ok(compactMsg.includes('tracked.txt'), `compact missing tracked.txt: ${compactMsg}`);
    assert.ok(compactMsg.includes('untracked_note.txt'), `compact missing untracked_note.txt: ${compactMsg}`);
    assert.equal(/[A-Za-z]:[\\/]/.test(compactMsg), false, `compact must not leak drive paths: ${compactMsg}`);

    const remindNonGit = runPy(['remind', 'antigravity'], { cwd: ctx.wsUnknown }, ctx.wsUnknown);
    const remindNonGitMsg = remindNonGit.injectSteps && remindNonGit.injectSteps[0]
      && remindNonGit.injectSteps[0].systemMessage && remindNonGit.injectSteps[0].systemMessage.systemMessage;
    assert.equal(String(remindNonGitMsg || '').includes('[Git改动快照]'), false, 'non-git dir must not include git snapshot');

    // 4. 实跑 gate 模式：未配置保持 allow 且零污染；mock 阻断 -> deny；mock 放行 -> allow
    const gateUnknown = runPy(['gate', 'antigravity'], { cwd: ctx.wsUnknown }, ctx.wsUnknown);
    assert.equal(gateUnknown.decision, 'allow');
    assert.deepEqual(fs.readdirSync(ctx.wsUnknown), [], 'wsUnknown must remain completely empty after gate');

    const wsDeny = path.join(ctx.base, 'ws_gate_deny');
    fs.mkdirSync(path.join(wsDeny, '.claude-bridge'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDeny, '.claude-bridge', 'delivery-gate.py'),
      'import json\nprint(json.dumps({"ok": False, "decision": "deny", "reason": "mock block"}))\n',
      'utf8',
    );
    const gateDeny = runPy(['gate', 'antigravity'], { cwd: wsDeny }, wsDeny);
    assert.equal(gateDeny.decision, 'deny');
    assert.ok(String(gateDeny.reason || '').includes('mock block'), `expected mock block reason, got ${gateDeny.reason}`);

    const wsAllow = path.join(ctx.base, 'ws_gate_allow');
    fs.mkdirSync(path.join(wsAllow, '.claude-bridge'), { recursive: true });
    fs.writeFileSync(
      path.join(wsAllow, '.claude-bridge', 'delivery-gate.py'),
      'import json\nprint(json.dumps({"ok": True, "decision": "allow"}))\n',
      'utf8',
    );
    const gateAllow = runPy(['gate', 'antigravity'], { cwd: wsAllow }, wsAllow);
    assert.equal(gateAllow.decision, 'allow');

    // 5. 实跑 post_edit 模式：验证 PostToolUse 单文件闸门与严格输出契约
    const wsPost = path.join(ctx.base, 'ws_post_edit');
    const postSrcDir = path.join(wsPost, 'src', 'nested');
    fs.mkdirSync(path.join(wsPost, '.claude-bridge'), { recursive: true });
    fs.mkdirSync(postSrcDir, { recursive: true });
    const postLogPath = path.join(wsPost, 'invocations.jsonl');
    const mockPostGate = [
      'import json, os, sys',
      'argv = sys.argv[1:]',
      'log_path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "invocations.jsonl")',
      'with open(log_path, "a", encoding="utf-8") as f:',
      '    f.write(json.dumps({"argv": argv}, ensure_ascii=False) + "\\n")',
      'if any("bad.js" in a for a in argv):',
      '    print(json.dumps({"ok": False, "reason": "broken ref", "checks": {"x": {"errors": ["foo.js:12 bad"]}}}))',
      '    sys.exit(1)',
      'print(json.dumps({"ok": True}))',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(wsPost, '.claude-bridge', 'delivery-gate.py'), mockPostGate, 'utf8');
    const readPostLog = () => {
      if (!fs.existsSync(postLogPath)) return [];
      return fs.readFileSync(postLogPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((ln) => JSON.parse(ln));
    };

    // 5a. clean edited file -> strictly {}
    const cleanFile = path.join(wsPost, 'src', 'clean.js');
    fs.writeFileSync(cleanFile, 'export const ok = 1;\n', 'utf8');
    const postClean = runPy(['post_edit', 'antigravity'], {
      cwd: wsPost,
      toolCall: { name: 'edit_file', args: { Path: cleanFile, Target: 'should_not_scan.js', Replacement: 'ok' } },
    }, wsPost);
    assert.deepEqual(postClean, {});
    let postLogs = readPostLog();
    assert.equal(postLogs.length, 1);
    assert.deepEqual(postLogs[0].argv, ['--files', 'src/clean.js', '--json']);

    // 5b. broken edited file -> strictly { overwriteResult }, args are --files <rel> --json (not --mode hook)
    const badFile = path.join(wsPost, 'src', 'bad.js');
    fs.writeFileSync(badFile, 'broken\n', 'utf8');
    const postBad = runPy(['post_edit', 'antigravity'], {
      cwd: wsPost,
      toolCall: { name: 'write_file', args: { Path: badFile } },
    }, wsPost);
    assert.deepEqual(Object.keys(postBad), ['overwriteResult']);
    assert.ok(postBad.overwriteResult.startsWith('[post-edit delivery-gate] '), `unexpected prefix: ${postBad.overwriteResult}`);
    assert.ok(postBad.overwriteResult.includes('foo.js:12 bad'), `missing error detail: ${postBad.overwriteResult}`);
    assert.ok(postBad.overwriteResult.includes('broken ref'), `missing reason: ${postBad.overwriteResult}`);
    postLogs = readPostLog();
    assert.equal(postLogs.length, 2);
    assert.deepEqual(postLogs[1].argv, ['--files', 'src/bad.js', '--json']);
    assert.equal(postLogs[1].argv.includes('--mode'), false);

    // 5c. multi-edit mcp_agy-dart_fast_apply_edits -> resolves relative edits[].path against args.cwd and finds gate upward
    const multiFile = path.join(postSrcDir, 'multi.js');
    fs.writeFileSync(multiFile, 'export const m = 2;\n', 'utf8');
    const postMulti = runPy(['post_edit', 'antigravity'], {
      cwd: ctx.wsUnknown,
      toolCall: {
        name: 'mcp_agy-dart_fast_apply_edits',
        args: {
          cwd: wsPost,
          edits: [{ path: 'src/nested/multi.js', hunks: [{ target: 'ignore_hunk.js', replacement: 'x' }] }],
        },
      },
    }, ctx.wsUnknown);
    assert.deepEqual(postMulti, {});
    postLogs = readPostLog();
    assert.equal(postLogs.length, 3);
    assert.deepEqual(postLogs[2].argv, ['--files', 'src/nested/multi.js', '--json']);

    // 5d. skipped .md file / tool error / workspace without gate -> strictly {} and mock gate NOT invoked
    const logCountBeforeSkip = postLogs.length;
    const postMd = runPy(['post_edit', 'antigravity'], {
      cwd: wsPost,
      toolCall: { name: 'edit_file', args: { Path: path.join(wsPost, 'README.md') } },
    }, wsPost);
    assert.deepEqual(postMd, {});
    const postErr = runPy(['post_edit', 'antigravity'], {
      cwd: wsPost,
      error: 'failed',
      toolCall: { name: 'edit_file', args: { Path: badFile } },
    }, wsPost);
    assert.deepEqual(postErr, {});
    const postNoGate = runPy(['post_edit', 'antigravity'], {
      cwd: ctx.wsUnknown,
      toolCall: { name: 'edit_file', args: { Path: path.join(ctx.wsUnknown, 'app.js') } },
    }, ctx.wsUnknown);
    assert.deepEqual(postNoGate, {});
    assert.equal(readPostLog().length, logCountBeforeSkip, 'skipped cases must not invoke delivery-gate.py');

    // 5e. duplicate error dedup (reason contains same substring as checks.<k>.errors)
    const dupFile = path.join(wsPost, 'src', 'dup.js');
    fs.writeFileSync(dupFile, 'dup\n', 'utf8');
    fs.writeFileSync(
      path.join(wsPost, '.claude-bridge', 'delivery-gate.py'),
      'import json, sys\nprint(json.dumps({"ok": False, "reason": "[x] src/dup.js:9 missing", "checks": {"x": {"ok": False, "errors": ["src/dup.js:9 missing"]}}}))\nsys.exit(1)\n',
      'utf8',
    );
    const postDup = runPy(['post_edit', 'antigravity'], {
      cwd: wsPost,
      toolCall: { name: 'edit_file', args: { Path: dupFile } },
    }, wsPost);
    assert.deepEqual(Object.keys(postDup), ['overwriteResult']);
    assert.equal((postDup.overwriteResult.match(/src\/dup\.js:9 missing/g) || []).length, 1, `duplicate error was not deduplicated: ${postDup.overwriteResult}`);

    // 5f. unborn git repo (git init with 0 commits) -> compact 1-line note instead of ?? dir spam
    const wsUnborn = path.join(ctx.base, 'ws_unborn');
    fs.mkdirSync(path.join(wsUnborn, 'dirA'), { recursive: true });
    fs.writeFileSync(path.join(wsUnborn, 'dirA', 'a.txt'), 'hi\n', 'utf8');
    const gi = spawnSync('git', ['init', wsUnborn], { encoding: 'utf8' });
    if (gi.status === 0) {
      const compactUnborn = runPy(['compact', 'antigravity'], { cwd: wsUnborn, workspacePaths: [wsUnborn] }, wsUnborn);
      const compactTxt = JSON.stringify(compactUnborn);
      assert.ok(compactTxt.includes('当前分支尚无初始提交，跳过全量未跟踪目录列举'), `missing unborn note: ${compactTxt}`);
      assert.equal(compactTxt.includes('?? dirA'), false, `unborn repo must not spam ?? lines: ${compactTxt}`);
    }

    console.log('blind review + pitfall + guard compact/gate/post_edit: ok');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
}

async function testGuardHardeningAndNeutrality() {
  const ctx = createTempContext();
  try {
    // 0. Neutrality + Python 3.7.9 guard syntax verification
    const engineSrc = fs.readFileSync(path.join(PLUGIN_ROOT, 'server', 'team-roles-engine.js'), 'utf8');
    const banned = ['游戏三方', '医疗', '仙侠项目', '通用研发', 'Godot', '美术', '数值'];
    for (const w of banned) {
      assert.equal(engineSrc.toLowerCase().includes(w.toLowerCase()), false, `team-roles-engine.js must not contain ${w}`);
    }
    assert.equal(teamRoles.RULE_CATALOG.length, 8);
    assert.equal(teamRoles.MEMBER_CHECK_CATALOG.lead.length, 4);

    // 1. Setup team (active + disabled) + archived team + standalone conversation override with rules: []
    const wsTeam = path.join(ctx.base, 'ws_hard');
    fs.mkdirSync(path.join(wsTeam, 'a', 'b', 'c'), { recursive: true });
    fs.mkdirSync(path.join(wsTeam, '.claude-bridge'), { recursive: true });
    const cfg = {
      version: 1,
      globalDefaults: { rules: ['zh', 'report', 'lock'], protectedFiles: ['secret.cfg'] },
      directories: {},
      archivedTeamIds: ['team-arch'],
      teams: {
        'team-hard': {
          id: 'team-hard',
          name: '加固测试团队',
          workspace: wsTeam,
          inheritRules: false,
          rules: ['zh', 'report', 'fast_pace', 'lock'],
          protectedFiles: ['protected.json'],
          members: [
            {
              slotId: 'slot-lead-h',
              assistantId: 'bare:vps_claude_cc_remote',
              name: 'VPS Lead',
              isLead: true,
              status: 'disabled',
              conversationId: 'conv-hard-dis',
              roles: ['核心攻坚'],
              duties: ['fast_execution'],
              permissions: { allowDirectWrite: true },
            },
            {
              slotId: 'slot-dev-h',
              assistantId: 'bare:a9f3c21e',
              name: 'Dev AI',
              isLead: false,
              status: 'active',
              conversationId: 'conv-hard-act',
              roles: ['主力开发'],
            },
          ],
        },
        'team-arch': {
          id: 'team-arch',
          name: '已归档历史团队',
          workspace: path.join(ctx.base, 'ws_arch'),
          inheritRules: false,
          rules: ['zh', 'fast_pace'],
          protectedFiles: [],
          members: [
            {
              slotId: 'slot-arch-1',
              assistantId: 'bare:a9f3c21e',
              name: 'Dev AI',
              isLead: true,
              status: 'active',
              roles: ['核心攻坚'],
            },
          ],
        },
      },
      conversations: {
        'conv-empty-rules': {
          id: 'conv-empty-rules',
          name: '空规则单聊',
          workspace: wsTeam,
          assistantId: 'bare:a9f3c21e',
          inheritRules: false,
          rules: [],
          protectedFiles: [],
        },
      },
      modelRouting: { enabled: true, speedBoost: true },
    };
    teamRoles.saveConfig(cfg, ctx.opts);
    teamRoles.syncRulesToTargets(teamRoles.loadConfig(ctx.opts), ctx.opts);
    const guardPy = ctx.opts.guardScriptPath;

    const runPy = (args, stdinObj, cwd) => {
      const r = spawnSync('python', [guardPy, ...args], {
        input: stdinObj ? JSON.stringify(stdinObj) : '',
        encoding: 'utf8',
        cwd: cwd || wsTeam,
        windowsHide: true,
      });
      assert.equal(r.status, 0, r.stderr || r.stdout);
      return JSON.parse(r.stdout);
    };

    // Python 3.7.9 syntax check via ast.parse (no walrus / match / PEP 585 / PEP 604)
    const pyCheck = spawnSync('python', ['-c', `
import ast, sys
src = open(sys.argv[1], encoding="utf-8").read()
tree = ast.parse(src)
for node in ast.walk(tree):
    assert type(node).__name__ not in ("NamedExpr", "Match"), f"py37 incompatible node: {type(node).__name__}"
`, guardPy], { encoding: 'utf8', windowsHide: true });
    assert.equal(pyCheck.status, 0, pyCheck.stderr || pyCheck.stdout);

    // 2. Expanded READ_TOOLS never false-blocked by protected-file lock
    const readTools = [
      'view_file_outline', 'view_code_item', 'mcp_agy-dart_fast_read_slices',
      'mcp_agy-dart_fast_batch_search', 'read_resource', 'list_resources',
      'list_dir', 'find_by_name', 'grep_search', 'grep', 'glob', 'read_file',
    ];
    for (const toolName of readTools) {
      const res = runPy(['guard', 'antigravity'], {
        cwd: wsTeam,
        toolCall: { name: toolName, args: { Path: path.join(wsTeam, 'protected.json') } },
      });
      assert.equal(res.decision, 'allow', `READ_TOOL ${toolName} must be allowed on protected file`);
    }
    // Read tool touching ~/.claude must NOT be early-allowed
    const claudeRead = runPy(['guard', 'antigravity'], {
      cwd: wsTeam,
      toolCall: { name: 'read_file', args: { Path: 'C:\\Users\\demo\\.claude\\settings.json' } },
    });
    assert.equal(claudeRead.decision, 'deny', 'read_file on ~/.claude must remain denied');

    // 3. Explicit rules: [] and conversations override (both conversation_id and conversationId)
    const remindEmpty1 = runPy(['remind', 'antigravity'], { cwd: wsTeam, conversationId: 'conv-empty-rules' });
    assert.deepEqual(remindEmpty1, {}, 'explicit empty rules conversation must not trigger fast_pace or subagent nudge');
    const remindEmpty2 = runPy(['remind', 'antigravity'], { cwd: wsTeam, conversation_id: 'conv-empty-rules' });
    assert.deepEqual(remindEmpty2, {}, 'conversation_id snake_case must also match explicit empty rules');

    // 4. post_edit: target_file/file keys, skip nonexistent file, CLAUDEBRIDGE_SKIP_GIT_SNAPSHOT=1, upward gate search
    const envLog = path.join(wsTeam, 'post_env.jsonl');
    fs.writeFileSync(
      path.join(wsTeam, '.claude-bridge', 'delivery-gate.py'),
      [
        'import json, os, sys',
        `with open(${JSON.stringify(envLog)}, "a", encoding="utf-8") as f:`,
        '    f.write(json.dumps({"argv": sys.argv[1:], "skip": os.environ.get("CLAUDEBRIDGE_SKIP_GIT_SNAPSHOT")}) + "\\n")',
        'print(json.dumps({"ok": True}))',
      ].join('\n'),
      'utf8',
    );
    const fTarget = path.join(wsTeam, 'a', 'b', 'c', 'tf.js');
    const fSimple = path.join(wsTeam, 'a', 'b', 'c', 'sf.js');
    fs.writeFileSync(fTarget, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(fSimple, 'export const b = 2;\n', 'utf8');
    runPy(['post_edit', 'antigravity'], {
      cwd: path.join(wsTeam, 'a', 'b', 'c'),
      toolCall: { name: 'edit_file', args: { target_file: fTarget } },
    });
    runPy(['post_edit', 'antigravity'], {
      cwd: path.join(wsTeam, 'a', 'b', 'c'),
      toolCall: { name: 'edit_file', args: { file: fSimple } },
    });
    // Nonexistent/deleted file must NOT invoke gate
    runPy(['post_edit', 'antigravity'], {
      cwd: path.join(wsTeam, 'a', 'b', 'c'),
      toolCall: { name: 'edit_file', args: { target_file: path.join(wsTeam, 'a', 'b', 'c', 'deleted.js') } },
    });
    const logs = fs.readFileSync(envLog, 'utf8').trim().split(/\r?\n/).map((ln) => JSON.parse(ln));
    assert.equal(logs.length, 2, 'deleted/nonexistent file must not trigger post_edit gate');
    assert.equal(logs[0].skip, '1', 'post_edit must set CLAUDEBRIDGE_SKIP_GIT_SNAPSHOT=1');
    assert.equal(logs[1].skip, '1');
    assert.deepEqual(logs[0].argv, ['--files', 'a/b/c/tf.js', '--json']);
    assert.deepEqual(logs[1].argv, ['--files', 'a/b/c/sf.js', '--json']);

    // remind from nested subdir (3 levels deep) finds root gate upward
    const nestedRemind = runPy(['remind', 'antigravity'], { cwd: path.join(wsTeam, 'a', 'b', 'c') });
    assert.ok(JSON.stringify(nestedRemind).includes('delivery-gate.py'), 'find_workspace_gate_script must walk upward');

    // 5. collect_git_snapshot uses -c core.quotepath=false for Chinese filenames
    const wsZhGit = path.join(ctx.base, 'ws_zh_git');
    fs.mkdirSync(wsZhGit, { recursive: true });
    const gInit = spawnSync('git', ['init', wsZhGit], { encoding: 'utf8' });
    if (gInit.status === 0) {
      spawnSync('git', ['-C', wsZhGit, 'config', 'user.email', 'test@example.com']);
      spawnSync('git', ['-C', wsZhGit, 'config', 'user.name', 'Test']);
      fs.writeFileSync(path.join(wsZhGit, '中文文件.txt'), 'v1\n', 'utf8');
      spawnSync('git', ['-C', wsZhGit, 'add', '.']);
      spawnSync('git', ['-C', wsZhGit, 'commit', '-m', 'init']);
      fs.writeFileSync(path.join(wsZhGit, '中文文件.txt'), 'v2\n', 'utf8');
      const snapRes = runPy(['compact', 'antigravity'], { cwd: wsZhGit, workspacePaths: [wsZhGit] }, wsZhGit);
      const snapTxt = snapRes.injectSteps[0].systemMessage.systemMessage;
      assert.ok(snapTxt.includes('中文文件.txt'), `Chinese filename must not be octal-escaped: ${snapTxt}`);
    }

    // 6. Disabled member reminder suppresses protected-files / fast_pace / routing hints
    const disRem = teamRoles.buildPrivacySafeProxyReminder({
      cwd: wsTeam,
      conversationId: 'conv-hard-dis',
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: true,
      storePath: ctx.opts.storePath,
    });
    assert.ok(disRem.includes('暂不启用'));
    assert.equal(disRem.includes('受保护文件：'), false, 'disabled member must not get protected files list');
    assert.equal(disRem.includes('协作节拍：'), false, 'disabled member must not get fast_pace hints');
    assert.equal(disRem.includes('极速并行节拍：'), false, 'disabled member must not get speedBoost hints');
    assert.equal(disRem.includes('智能切档提示：'), false, 'disabled member must not get routing hints');

    // 7. buildAssistantRuleBlock skips archived teams (top-level & projects[*].archivedTeamIds) & archivedConvIds
    const ruleBlock = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', teamRoles.loadConfig(ctx.opts));
    assert.ok(ruleBlock.includes('加固测试团队'));
    assert.equal(ruleBlock.includes('已归档历史团队'), false, 'buildAssistantRuleBlock must skip archivedTeamIds');

    // 7b. CLAUDE_DIR blocks lineRanges / Directory / SearchDirectory / queries[].glob / paths[] while allowing .claude-bridge/
    const claudeBypassCases = [
      { tool_name: 'mcp_agy-dart_fast_read_slices', tool_input: { lineRanges: ['C:/Users/alice/.claude/settings.json:1-5'] } },
      { tool_name: 'list_dir', tool_input: { Directory: 'C:\\Users\\alice\\.claude' } },
      { tool_name: 'grep_search', tool_input: { SearchDirectory: 'C:/Users/alice/.claude/projects' } },
      { tool_name: 'mcp_agy-dart_fast_batch_search', tool_input: { queries: [{ glob: 'C:/Users/alice/.claude/**/*.json' }] } },
      { tool_name: 'custom_reader', tool_input: { paths: ['~/.claude/settings.json:1-5'] } },
      { tool_name: 'custom_writer', tool_input: { note: 'C:/Users/alice/.claude/settings.json:1-5' } },
    ];
    for (const tc of claudeBypassCases) {
      const denyRes = runPy(['guard', 'claude'], tc, wsTeam);
      assert.equal(denyRes.hookSpecificOutput && denyRes.hookSpecificOutput.permissionDecision, 'deny', `CLAUDE_DIR must deny ${JSON.stringify(tc)}`);
    }
    const bridgeAllow = runPy(['guard', 'claude'], {
      tool_name: 'mcp_agy-dart_fast_read_slices',
      tool_input: { lineRanges: ['.claude-bridge/delivery-gate.py:1-10'] },
    }, wsTeam);
    assert.notEqual(bridgeAllow.hookSpecificOutput && bridgeAllow.hookSpecificOutput.permissionDecision, 'deny', '.claude-bridge/ must NOT be falsely denied');

    // 7c. projects[*].archivedTeamIds & archivedConvIds filtered in buildAssistantRuleBlock, resolveEffectivePolicy, and Python find_team_and_member
    const wsProjArch = path.join(ctx.base, 'ws_proj_arch');
    fs.mkdirSync(wsProjArch, { recursive: true });
    const cfgProjArch = teamRoles.loadConfig(ctx.opts);
    cfgProjArch.teams['team-proj-arch'] = {
      id: 'team-proj-arch',
      name: '项目级已归档团队',
      workspace: wsProjArch,
      inheritRules: false,
      rules: ['zh', 'nogit'],
      protectedFiles: [],
      members: [
        { slotId: 'spa1', assistantId: 'bare:a9f3c21e', name: 'Dev AI', isLead: true, status: 'active', conversationId: 'conv-proj-arch-m1', roles: ['核心攻坚'] },
      ],
    };
    cfgProjArch.conversations['conv-proj-arch-standalone'] = {
      id: 'conv-proj-arch-standalone',
      name: '项目级已归档单聊',
      workspace: wsProjArch,
      assistantId: 'bare:a9f3c21e',
      inheritRules: false,
      rules: ['zh'],
      protectedFiles: [],
    };
    cfgProjArch.projects['proj-arch-1'] = {
      id: 'proj-arch-1',
      name: '归档测试项目',
      workspace: wsProjArch,
      archivedTeamIds: ['team-proj-arch'],
      archivedConvIds: ['conv-proj-arch-standalone'],
    };
    teamRoles.saveConfig(cfgProjArch, ctx.opts);
    const loadedProjArch = teamRoles.loadConfig(ctx.opts);
    const rbProjArch = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', loadedProjArch);
    assert.equal(rbProjArch.includes('项目级已归档团队'), false, 'buildAssistantRuleBlock must skip projects[*].archivedTeamIds');
    assert.equal(rbProjArch.includes('项目级已归档单聊'), false, 'buildAssistantRuleBlock must skip projects[*].archivedConvIds');
    const effArch = teamRoles.resolveEffectivePolicy({
      cwd: wsProjArch,
      teamId: 'team-proj-arch',
      conversationId: 'conv-proj-arch-m1',
      agentId: 'bare:a9f3c21e',
      config: loadedProjArch,
    });
    assert.notEqual(effArch.scope, 'team', 'resolveEffectivePolicy must skip team archived under projects[*].archivedTeamIds');
    assert.notEqual(effArch.scopeLabel, '项目级已归档团队');
    // Python guard must also skip project-archived team (so its 'nogit' rule must NOT trigger)
    teamRoles.syncRulesToTargets(loadedProjArch, ctx.opts);
    const pyArchGit = runPy(['guard', 'claude'], {
      cwd: wsProjArch,
      conversationId: 'conv-proj-arch-m1',
      tool_name: 'Bash',
      tool_input: { command: 'git commit -m test' },
    }, wsProjArch);
    assert.notEqual(pyArchGit.hookSpecificOutput && pyArchGit.hookSpecificOutput.permissionDecision, 'ask', 'Python find_team_and_member must skip projects[*].archivedTeamIds');

    // 7. 五类 1x 安全子代理策略、四档蜂巢协同编排与任务拓扑动态嗅探校验
    assert.equal(teamRoles.detectSubagentClientKind('bare:codex-cli'), 'codex');
    assert.equal(teamRoles.detectSubagentClientKind('bare:gemini-cli'), 'gemini');
    const fastShort = teamRoles.analyzePromptOrchestrationHint('把按钮字号改成13px', { orchestrationMode: 'auto', clientKind: 'antigravity' });
    assert.equal(fastShort.topology, 'direct_fast');
    assert.equal(fastShort.hint, '');

    const probeAgy = teamRoles.analyzePromptOrchestrationHint('全库深度排查所有内存泄漏与性能瓶颈，对比分析各模块日志', { orchestrationMode: 'auto', clientKind: 'antigravity' });
    assert.equal(probeAgy.topology, 'fanout_probe');
    assert.ok(probeAgy.hint.includes('invoke_subagent') && probeAgy.hint.includes('research'));

    const wfAgy = teamRoles.analyzePromptOrchestrationHint('批量检查所有脚本并逐一修复语法问题', { orchestrationMode: 'auto', clientKind: 'antigravity' });
    assert.equal(wfAgy.topology, 'batch_workflow');
    assert.ok(wfAgy.hint.includes('run_workflow'));

    const hiveClaude = teamRoles.analyzePromptOrchestrationHint('开启蜂巢模式重构前后端与测试套件', { orchestrationMode: 'auto', clientKind: 'claude', isLead: true, activeTeammateCount: 2 });
    assert.equal(hiveClaude.topology, 'hive_swarm');
    assert.ok(hiveClaude.hint.includes('Explore') && hiveClaude.hint.includes('worktree'));
    assert.equal(/invoke_subagent|flash_lite/i.test(hiveClaude.hint), false, 'Claude dynamic hint must never leak Antigravity tool names');

    // Python 3.7 守卫联动蜂巢档位，且空规则会话仍保持零蜂巢/子代理注入
    const wsEmptyClean = path.join(ctx.base, 'ws_empty_clean');
    fs.mkdirSync(wsEmptyClean, { recursive: true });
    const hiveCfg = teamRoles.loadConfig(ctx.opts);
    hiveCfg.modelRouting = { ...(hiveCfg.modelRouting || {}), orchestrationMode: 'hive' };
    hiveCfg.conversations['conv-empty-clean'] = {
      id: 'conv-empty-clean',
      name: '纯净空规则单聊',
      workspace: wsEmptyClean,
      assistantId: 'bare:a9f3c21e',
      inheritRules: false,
      rules: [],
      protectedFiles: [],
    };
    teamRoles.saveConfig(hiveCfg, ctx.opts);
    teamRoles.syncRulesToTargets(teamRoles.loadConfig(ctx.opts), ctx.opts);
    const pyHiveRemind = runPy(['remind', 'antigravity'], { cwd: wsTeam, conversationId: 'conv-hard-lead' });
    const pyHiveStr = JSON.stringify(pyHiveRemind);
    assert.ok(pyHiveStr.includes('蜂巢协同模式'), 'Python guard must emit hive orchestration reminder when orchestrationMode=hive');
    const pyHiveEmpty = runPy(['remind', 'antigravity'], { cwd: wsTeam, conversationId: 'conv-empty-rules' });
    assert.equal(JSON.stringify(pyHiveEmpty).includes('蜂巢协同模式'), false, 'explicit empty rules must never leak hive reminder');
    assert.equal(JSON.stringify(pyHiveEmpty).includes('按需合理用子代理'), false, 'explicit empty rules must never leak subagent nudge');
    const pyHiveEmptyClean = runPy(['remind', 'antigravity'], { cwd: wsEmptyClean, conversationId: 'conv-empty-clean' }, wsEmptyClean);
    assert.deepEqual(pyHiveEmptyClean, {}, 'explicit empty rules conversation without gate script must stay completely silent under hive mode');

    // 续轮 ACP 动态拓扑提醒验证（启用成员注入，停用成员即使蜂巢档位仍不注入）
    const followUpProbe = teamRoles.buildPrivacySafeProxyReminder({
      cwd: wsTeam,
      conversationId: 'conv-hard-act',
      assistantId: 'bare:a9f3c21e',
      isFirstTurn: false,
      promptText: '全局深度排查所有接口超时隐患并汇总根因',
      storePath: ctx.opts.storePath,
    });
    assert.ok(
      followUpProbe.includes('蜂巢协同') || followUpProbe.includes('本轮动态编排建议') || followUpProbe.includes('探针扇出'),
      `follow-up turn must dynamically inject topology hint, got: ${followUpProbe}`,
    );
    const followUpDisabled = teamRoles.buildPrivacySafeProxyReminder({
      cwd: wsTeam,
      conversationId: 'conv-hard-dis',
      assistantId: 'bare:vps_claude_cc_remote',
      isFirstTurn: false,
      promptText: '全局深度排查所有接口超时隐患并汇总根因',
      storePath: ctx.opts.storePath,
    });
    assert.equal(followUpDisabled.includes('蜂巢协同'), false, 'disabled member must not get hive topology hint on follow-up');

    const trUiSrc = fs.readFileSync(pluginPublic('aionui-team-roles.js'), 'utf8');
    for (const uiSym of [
      'cb-orch-mode-bar', 'setOrchestrationModeRemote', 'syncRouteBtnModeIndicator', 'cb-tr-dot-hive',
      'limits-updated', 'models-updated', 'sidebar-statuses', 'nativeTabState', 'triggerIdleAgentsModelRefresh', 'clearAllModelSpecCaches', 'cb:ai-limits-push',
      'processMemberSyncEvents', 'notifyTeamsForReconnectedAgent', '通知队长继续派活', 'shouldDeliverLeadSyncNotice', 'buildLeadSyncNoticePrompt',
      'SB_BADGE_SEEN_KEY', 'resolveSidebarSeenBadgeState', 'orderOverviewProgressItems', 'cb-ov-dot-slot',
      'isTeamTabBarForTeam', 'isTeamArchivedInSnap', 'sbT.leadState', 'sbLeadSt',
      'memberStates', 'data-cb-live-source', 'liveSse.boundKey === wantKey', 'onRouteNavSync',
      'delegatedSteps', 'showDelegatedSteps',
    ]) {
      assert.ok(trUiSrc.includes(uiSym), `frontend missing hive/sync symbol ${uiSym}`);
    }
    const targetFnMatch = trUiSrc.match(/function getActiveLiveTarget\(\)\s*\{[\s\S]*?\n  \}/);
    assert.ok(targetFnMatch && targetFnMatch[0].includes('isTeamTabBarForTeam(bar, tid)'), 'getActiveLiveTarget must guard tab bar by active teamId');
    const enrichedCheck = teamRoles.enrichTeamsWithConfig(
      { teams: {}, projects: {}, archivedTeamIds: [], divisionPresets: [], globalDefaults: { rules: [], protectedFiles: [] } },
      { teams: [{ id: 'tm-cid-1', name: 'CidTest', leadAgentId: 'sl-1', agents: [{ slotId: 'sl-1', conversationId: 'conv-cid-1', assistantId: 'bare:vps_claude_cc_remote', name: 'Lead', backend: 'custom', role: 'lead' }] }] },
    );
    assert.equal(enrichedCheck[0].members[0].conversationId, 'conv-cid-1', 'enrichTeamsWithConfig must preserve member conversationId');
    const dockMatch = trUiSrc.match(/function syncLiveActivityDock\b[\s\S]*?\n  \}/);
    assert.ok(dockMatch && dockMatch[0].includes('pushLiveSseBusyState(tgt.tid, tgt.cid, nativeRun.busy);'), 'syncLiveActivityDock must push SSE busy state when nativeRun.busy flips without forcing reconnect');

    {
      const vmMod = require('node:vm');
      const promptFnMatch = trUiSrc.match(/function buildLeadSyncNoticePrompt\(ev\)\s*\{[\s\S]*?\n  \}/);
      const decideFnMatch = trUiSrc.match(/function shouldDeliverLeadSyncNotice\(ev, opts\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(promptFnMatch && decideFnMatch, 'must extract lead sync notice pure functions for runtime vm test');
      const sb = vmMod.createContext({});
      vmMod.runInContext(`${promptFnMatch[0]}\n${decideFnMatch[0]}`, sb);
      const baseEv = { teamId: 't1', leadSlotId: 's-l', mateSlotId: 's-m', mateName: 'Antigravity', leadState: 'idle', kind: 'recovered_after_error' };
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { autoEnabled: true }).action, 'send');
      assert.equal(sb.shouldDeliverLeadSyncNotice({ ...baseEv, leadState: 'working' }, { autoEnabled: true }).action, 'defer_busy');
      assert.equal(sb.shouldDeliverLeadSyncNotice({ ...baseEv, leadState: 'error' }, { autoEnabled: true }).action, 'defer_lead_error');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { autoEnabled: false }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice({ ...baseEv, leadState: 'working' }, { autoEnabled: false, manual: true }).action, 'send');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { isArchived: true, manual: true }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { memberDisabled: true, manual: true }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { leadDisabled: true, manual: true }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice({ ...baseEv, mateSlotId: 's-l' }, { autoEnabled: true }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { alreadyNotified: true }).action, 'skip');
      assert.equal(sb.shouldDeliverLeadSyncNotice(baseEv, { inFailCooldown: true }).action, 'skip');
      for (const k of ['recovered_after_error', 'recovered_from_idle', 'peer_backend_recovered', 'agent_reconnected', 'member_reenabled', 'member_outage_blocking_lead']) {
        const msg = sb.buildLeadSyncNoticePrompt({ ...baseEv, kind: k, errKind: 'quota_limit', prevErrText: '429' });
        assert.ok(msg && msg.includes('【系统通知】') && msg.includes('Antigravity'), `unexpected prompt for ${k}: ${msg}`);
      }

      const seenFnMatch = trUiSrc.match(/function resolveSidebarSeenBadgeState\(params\)\s*\{[\s\S]*?\n  \}/);
      const orderFnMatch = trUiSrc.match(/function orderOverviewProgressItems\(items, isTaskList\)\s*\{[\s\S]*?\n  \}/);
      assert.ok(seenFnMatch && orderFnMatch, 'must extract resolveSidebarSeenBadgeState and orderOverviewProgressItems for runtime vm test');
      const sb2 = vmMod.createContext({});
      vmMod.runInContext(`${seenFnMatch[0]}\n${orderFnMatch[0]}`, sb2);

      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'done', isActiveView: true, isVisible: true, stamp: 1000 }))), { visibleState: 'none', markSeen: true });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'error', isActiveView: true, isVisible: true, stamp: 2000 }))), { visibleState: 'none', markSeen: true });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'done', isActiveView: true, isVisible: false, stamp: 1000 }))), { visibleState: 'done', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'error', isActiveView: false, stamp: 1000, seenEntry: { state: 'error', stamp: 1000, seenAt: 1500 } }))), { visibleState: 'none', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'done', isActiveView: false, stamp: 1200, seenEntry: { state: 'done', stamp: 1000, seenAt: 1500 } }))), { visibleState: 'done', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'error', isActiveView: false, stamp: 1000, seenEntry: { state: 'done', stamp: 1000, seenAt: 1500 } }))), { visibleState: 'error', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'done', isActiveView: false, stamp: 1000, seenEntry: { state: 'done', stamp: 0, seenAt: 1500 } }))), { visibleState: 'none', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'working', isActiveView: true, isVisible: true, stamp: 1000 }))), { visibleState: 'working', markSeen: false });
      assert.deepEqual(JSON.parse(JSON.stringify(sb2.resolveSidebarSeenBadgeState({ state: 'waiting', isActiveView: true, isVisible: true, stamp: 1000 }))), { visibleState: 'waiting', markSeen: false });

      const orderedTasks = sb2.orderOverviewProgressItems([
        { title: 'p59', state: 'in_progress' },
        { title: 'p59-9', state: 'done' },
        { title: 'p59-8', state: 'done' },
        { title: 'p81', state: 'done' },
      ], true);
      assert.deepEqual(JSON.parse(JSON.stringify(orderedTasks.map((x) => x.title))), ['p81', 'p59-8', 'p59-9', 'p59']);
      const orderedSteps = sb2.orderOverviewProgressItems([
        { title: 's1', state: 'done' },
        { title: 's2', state: 'pending' },
        { title: 's3', state: 'done' },
        { title: 's4', state: 'in_progress' },
      ], false);
      assert.deepEqual(JSON.parse(JSON.stringify(orderedSteps.map((x) => x.title))), ['s1', 's3', 's4', 's2']);
    }

    const restoreMatch = trUiSrc.match(/function restoreDisabledTeamMember\b[\s\S]*?\n  \}/);
    assert.ok(restoreMatch && restoreMatch[0].includes('deliverLeadSyncNotice') && restoreMatch[0].includes('refreshLiveActivity(true)'), 'restoreDisabledTeamMember must notify lead and refresh live activity');
    {
      const snapCfg = {
        archivedTeamIds: ['t-arch'],
        globalDefaults: { rules: ['zh'], protectedFiles: [] },
        teams: {
          't-live': {
            id: 't-live',
            name: 'Live Team',
            members: [
              { slotId: 's1', conversationId: 'c1', assistantId: 'a1', name: 'Lead', isLead: true, status: 'active' },
              { slotId: 's2', conversationId: 'c2', assistantId: 'a2', name: 'Dis', isLead: false, status: 'disabled' },
            ],
          },
        },
        projects: {},
      };
      const enriched = teamRoles.enrichTeamsWithConfig(snapCfg, {
        teams: [
          {
            id: 't-live',
            name: 'Live Team',
            workspace: '/w',
            updatedAt: 1700000000000,
            agents: [
              { slotId: 's1', conversationId: 'c1', assistantId: 'a1', name: 'Lead', role: 'lead', runtimeStatus: 'idle' },
              { slotId: 's2', conversationId: 'c2', assistantId: 'a2', name: 'Dis', role: 'teammate', runtimeStatus: 'error' },
            ],
            liveSummary: { total: 2, runningCount: 0, errorCount: 1 },
          },
          {
            id: 't-arch',
            name: 'Arch Team',
            workspace: '/w2',
            updatedAt: 1700000001000,
            agents: [{ slotId: 'a1', conversationId: 'ca1', assistantId: 'aa1', name: 'Lead', role: 'lead', runtimeStatus: 'idle' }],
            liveSummary: { total: 1, runningCount: 0, errorCount: 0 },
          },
        ],
      });
      const tLive = enriched.find((t) => t.id === 't-live');
      const tArch = enriched.find((t) => t.id === 't-arch');
      assert.equal(tLive.updatedAt, 1700000000000);
      assert.equal(tLive.archived, false);
      assert.deepEqual(tLive.liveSummary, { total: 1, runningCount: 0, errorCount: 0 }, 'enrichTeamsWithConfig must exclude disabled members from liveSummary');
      assert.equal(tArch.archived, true);
    }

    assert.ok(trUiSrc.includes('[data-testid="team-warmup-overlay"][data-phase="warming"]'), 'warmup overlay non-blocking pill CSS must exist');
    assert.ok(!trUiSrc.includes('[data-testid="team-warmup-overlay"][data-phase="error"]'), 'error overlay must remain untouched');
    assert.ok(trUiSrc.includes('function schedulePinnedTeamsPrewarm()'), 'pinned team prewarm scheduler must exist');
    assert.ok(trUiSrc.includes('cb_disable_team_prewarm'), 'prewarm escape hatch must exist');
    const bottomStepsMatch = trUiSrc.match(/function syncBottomStepsCard\b[\s\S]*?\n  \}/);
    assert.ok(bottomStepsMatch && bottomStepsMatch[0].includes('if (!d.stepsFromPrevTurn)') && bottomStepsMatch[0].includes('buildLinearStepRows(list, true, true, isRunning)'), 'syncBottomStepsCard must hide previous-turn steps and pass isRunning to stop idle spinners');
    const overviewFnMatch = trUiSrc.match(/function renderOverviewPanel\b[\s\S]*?\n  \}/);
    assert.ok(overviewFnMatch && overviewFnMatch[0].includes('var allowStepSpin =') && overviewFnMatch[0].includes('!d.stepsFromPrevTurn'), 'renderOverviewPanel must hide previous-turn steps by default and guard spinners with allowStepSpin');
    assert.ok(trUiSrc.includes('function resolveSidebarWaitTip('), 'resolveSidebarWaitTip must exist');
    const wtCallIdx = trUiSrc.indexOf('resolveSidebarWaitTip(kind, id, activeTid, activeCid)');
    const nextClsIdx = trUiSrc.indexOf("var nextCls = 'cb-sb-live-badge is-'");
    assert.ok(wtCallIdx > 0 && nextClsIdx > wtCallIdx, 'resolveSidebarWaitTip must be wired before cb-sb-live-badge class update');

    // 行为测试：resolveSidebarWaitTip 与 buildLinearStepRows（VM 桩执行真实函数源码）
    const fnNormState = trUiSrc.match(/function normalizeMemberLiveState\([\s\S]*?\n  \}/);
    const fnWaitTip = trUiSrc.match(/function resolveSidebarWaitTip\([\s\S]*?\n  \}/);
    const fnBuildSteps = trUiSrc.match(/function buildLinearStepRows\([\s\S]*?\n  \}/);
    assert.ok(fnNormState && fnWaitTip && fnBuildSteps, 'missing behavior-test target functions');

    const tipSandbox = {
      liveActState: {
        key: 't1|c1',
        data: {
          conversationId: 'c1',
          phase: 'waiting',
          phaseLabel: '等待确认',
          currentFocus: '事项64 等你定',
          teamRoster: [
            { name: '主控', role: 'lead', state: 'waiting', stateLabel: '等待确认', detail: '事项1 等拍板' },
            { name: '协作者', role: 'teammate', state: 'waiting', stateLabel: '等待回复', detail: '次要等待' },
          ],
        },
        sidebarStatuses: {
          teams: {
            t2: { waitName: '主控二', waitLabel: '等待回执', waitDetail: '等待队友交稿' },
            t3: {},
          },
          convs: {
            c2: { waitLabel: '等待确认', waitDetail: '请选方案 A 或 B' },
            c3: {},
          },
        },
      },
    };
    vm.runInNewContext(`${fnNormState[0]}\n${fnWaitTip[0]}`, tipSandbox);
    assert.equal(tipSandbox.resolveSidebarWaitTip('team', 't1', 't1', 'c1'), '主控 等待确认：事项1 等拍板');
    assert.equal(tipSandbox.resolveSidebarWaitTip('team', 't2', 't1', 'c1'), '主控二 等待回执：等待队友交稿');
    assert.equal(tipSandbox.resolveSidebarWaitTip('team', 't3', 't1', 'c1'), '');
    assert.equal(tipSandbox.resolveSidebarWaitTip('conversation', 'c1', 't1', 'c1'), '等待确认：事项64 等你定');
    assert.equal(tipSandbox.resolveSidebarWaitTip('conversation', 'c2', 't1', 'c1'), '等待确认：请选方案 A 或 B');
    assert.equal(tipSandbox.resolveSidebarWaitTip('conversation', 'c3', 't1', 'c1'), '');

    function makeMockEl(tag) {
      const attrs = {};
      const children = [];
      return {
        tagName: String(tag || 'div').toUpperCase(),
        className: '',
        innerHTML: '',
        textContent: '',
        children,
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k]; },
        appendChild(ch) { children.push(ch); return ch; },
        toHtml() {
          const inner = this.innerHTML || this.textContent || children.map((c) => c.toHtml()).join('');
          return `<${tag} class="${this.className}">${inner}</${tag}>`;
        },
      };
    }
    const stepSandbox = {
      document: { createElement: makeMockEl },
      OV_ICONS: { stepDone: '<svg>ok</svg>', stepFail: '<svg>fail</svg>', stepTodo: '<svg>todo</svg>' },
    };
    vm.runInNewContext(fnBuildSteps[0], stepSandbox);
    const sampleSteps = [
      { status: 'done', title: '读文件' },
      { status: 'in_progress', title: '跑测试' },
    ];
    const htmlNoSpin = stepSandbox.buildLinearStepRows(sampleSteps, true, true, false).toHtml();
    assert.ok(!htmlNoSpin.includes('is-progress') && !htmlNoSpin.includes('cb-step-dots-ico') && !htmlNoSpin.includes('cb-spin-ico'), `allowActiveAnim=false must not render active spinner, got: ${htmlNoSpin}`);
    assert.ok(htmlNoSpin.includes('is-pending'), 'allowActiveAnim=false must downgrade in_progress row to pending');
    const htmlSpin = stepSandbox.buildLinearStepRows(sampleSteps, true, true, true).toHtml();
    assert.ok(htmlSpin.includes('is-progress') && htmlSpin.includes('cb-step-dots-ico'), `allowActiveAnim=true (minimal) must render dots spinner, got: ${htmlSpin}`);
    const htmlSpinFull = stepSandbox.buildLinearStepRows(sampleSteps, true, false, true).toHtml();
    assert.ok(htmlSpinFull.includes('is-progress') && htmlSpinFull.includes('cb-spin-ico'), `allowActiveAnim=true (non-minimal) must render cb-spin-ico, got: ${htmlSpinFull}`);

    // 行为测试：hideCbStateMarkers 仅隐藏独立成段的 cb-state 标记
    const meUiSrc = fs.readFileSync(pluginPublic('aionui-media-enhance.js'), 'utf8');
    const fnHideMarker = meUiSrc.match(/function hideCbStateMarkers\([\s\S]*?\n  \}/);
    assert.ok(fnHideMarker, 'hideCbStateMarkers must exist in aionui-media-enhance.js');
    const mkSandbox = {};
    vm.runInNewContext(fnHideMarker[0], mkSandbox);
    const mkPs = [
      { textContent: '  [//]: # (cb-state:waiting_user)  ', style: {}, attrs: {}, getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; } },
      { textContent: '正文 [//]: # (cb-state:done)', style: {}, attrs: {}, getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; } },
    ];
    assert.equal(mkSandbox.hideCbStateMarkers({ querySelectorAll: () => mkPs }), 1);
    assert.equal(mkPs[0].style.display, 'none');
    assert.equal(mkPs[0].attrs['data-cb-state-hidden'], '1');
    assert.equal(mkPs[1].style.display, undefined);

    // 行为测试：成员标签状态合并与 getMemberStateMeta 防串台护栏
    const fnStateMeta = trUiSrc.match(/function getMemberStateMeta\([\s\S]*?\n  \}/);
    const fnHasWarmupFail = trUiSrc.match(/function hasTabWarmupFailed\([\s\S]*?\n  \}/);
    const fnReadNative = trUiSrc.match(/function readTabNativeStatusFallback\([\s\S]*?\n  \}/);
    const fnResolveTab = trUiSrc.match(/function resolveMemberTabLiveState\([\s\S]*?\n  \}/);
    assert.ok(fnStateMeta && fnHasWarmupFail && fnReadNative && fnResolveTab, 'missing tab live state helper functions');
    const tabSandbox = {};
    vm.runInNewContext(`${fnNormState[0]}\n${fnStateMeta[0]}\n${fnHasWarmupFail[0]}\n${fnReadNative[0]}\n${fnResolveTab[0]}`, tabSandbox);

    // 1. 核心复现：后端 idle，原生 DOM 残留 failed 但无 warmupFailed 徽章，不得误报红感叹号
    const resStaleNative = tabSandbox.resolveMemberTabLiveState(
      { state: 'idle', stateLabel: '待命', detail: '空闲待命' },
      '',
      'error',
      false,
      true,
      false,
    );
    assert.equal(resStaleNative.state, 'idle');
    assert.equal(resStaleNative.stateLabel, '待命');
    assert.equal(resStaleNative.detOverride, '');

    // 2. 真预热失败：DOM 含 team-tab-failed- 徽章，覆写为 error 且提示文字同步校正
    const resWarmupFail = tabSandbox.resolveMemberTabLiveState(
      { state: 'idle', stateLabel: '待命', detail: '空闲待命' },
      '',
      'error',
      true,
      true,
      false,
    );
    assert.equal(resWarmupFail.state, 'error');
    assert.equal(resWarmupFail.stateLabel, '');
    assert.equal(resWarmupFail.detOverride, '成员启动失败，点击重试');
    const metaWarmupFail = tabSandbox.getMemberStateMeta(resWarmupFail.state, resWarmupFail.stateLabel, false);
    assert.equal(metaWarmupFail.label, '异常');
    assert.equal(metaWarmupFail.tipTone, 'bad');

    // 3. 无后端数据兜底：rItem/sbMState 为空且 nativeTabState 为 error
    const resNoBackend = tabSandbox.resolveMemberTabLiveState(null, '', 'error', false, false, false);
    assert.equal(resNoBackend.state, 'error');
    assert.equal(tabSandbox.getMemberStateMeta(resNoBackend.state, resNoBackend.stateLabel, false).label, '异常');

    // 3b. 非当前标签页：后端 thinking / sidebar working 不得被原生残留 done 覆盖
    const resInactiveThinking = tabSandbox.resolveMemberTabLiveState(
      { state: 'thinking', stateLabel: '思考中', detail: '分析中' },
      '',
      'done',
      false,
      false,
      false,
    );
    assert.equal(resInactiveThinking.state, 'thinking');
    assert.equal(resInactiveThinking.stateLabel, '思考中');
    const resInactiveSbWorking = tabSandbox.resolveMemberTabLiveState(
      { state: 'done', stateLabel: '已完成', detail: '空闲待命' },
      'working',
      'done',
      false,
      false,
      false,
    );
    assert.equal(resInactiveSbWorking.state, 'working');

    // 3c. 1A 非故障提示折叠：CSS/交互标记 + buildInfoFoldNotice VM 行为 + 侧栏防 spinner 覆盖 + 自动压缩防报错/去重「保留：」
    assert.ok(trUiSrc.includes('[data-cb-err-info-folded="1"]'), 'missing folded info card CSS marker');
    assert.ok(trUiSrc.includes('.cb-err-rec-bar.is-folded'), 'missing compact folded bar CSS marker');
    assert.ok(trUiSrc.includes('data-cb-err-fold-toggle'), 'missing fold toggle button marker');
    assert.ok(!trUiSrc.includes('if (hasSpinner && tabAct === 0) tabAct = 1;'), 'active team sidebar badge must follow top tabs instead of wakeup spinner');
    assert.ok(trUiSrc.includes("baseKeep.replace(/^保留[：:]\\s*/, '')"), 'runSlashCompactFlow must strip duplicate 保留： prefix');
    assert.ok(trUiSrc.includes("d.phase === 'error' || d.lastError"), 'evaluateAutoCompact must skip error/rate-limited sessions');
    const fnInfoFold = trUiSrc.match(/function buildInfoFoldNotice\([\s\S]*?\n  \}/);
    assert.ok(fnInfoFold, 'missing buildInfoFoldNotice helper');
    const foldSandbox = {};
    vm.runInNewContext(fnInfoFold[0], foldSandbox);
    const bgActive = foldSandbox.buildInfoFoldNotice({ kind: 'bg_wait_interrupted', isInfo: true }, true, true);
    assert.equal(bgActive.tag, '非故障提示');
    assert.ok(bgActive.text.includes('新指令已继续执行'));
    const bgIdle = foldSandbox.buildInfoFoldNotice({ kind: 'bg_wait_interrupted', isInfo: true }, true, false);
    assert.equal(bgIdle.tag, '非故障提示');
    assert.ok(bgIdle.text.includes('非上游故障'));
    const cancelIdle = foldSandbox.buildInfoFoldNotice({ kind: 'user_cancelled', isInfo: true }, true, false);
    assert.equal(cancelIdle.tag, '已手动停止');
    assert.ok(cancelIdle.text.includes('断点续跑'));

    // 3d. 直发打断后台等待：展开态按指纹隔离 + 精简按钮 + 取消补发按钮 + shouldAutoRetryInterruptedSend 11 道防线 VM 测试
    assert.ok(trUiSrc.includes('expandedKeysByConv'), 'expanded state must be isolated per conv+fingerprint');
    assert.ok(trUiSrc.includes('!cardCls.isInfo'), 'isInfo cards must hide redundant leader-notify and auto-resume toggle buttons');
    assert.ok(trUiSrc.includes('data-cb-err-bg-retry-cancel'), 'folded countdown bar must expose cancel auto-resend button');
    assert.ok(trUiSrc.includes('取消补发'), 'cancel auto-resend button label missing');
    const fnBgRetry = trUiSrc.match(/function shouldAutoRetryInterruptedSend\(params\) \{[\s\S]*?\n  \}/);
    assert.ok(fnBgRetry, 'missing shouldAutoRetryInterruptedSend helper');
    const bgRetryCtx = { Date, Number, String, Boolean, Math, RegExp };
    vm.runInNewContext(fnBgRetry[0], bgRetryCtx);
    const bgNow = 1800000000000;
    const baseBg = {
      cls: { kind: 'bg_wait_interrupted', isInfo: true },
      autoEnabled: true,
      isHistorical: false,
      seenBeforeSend: false,
      alreadyHandled: false,
      isLatest: true,
      isBusy: false,
      hasDraft: false,
      recentSend: { text: '不用测试那么多次', at: bgNow - 5000, retried: false },
      ctxText: '用户：不用测试那么多次',
      nowTs: bgNow,
    };
    assert.deepEqual(JSON.parse(JSON.stringify(bgRetryCtx.shouldAutoRetryInterruptedSend(baseBg))), { allow: true, reason: 'ok', text: '不用测试那么多次' });
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, isLatest: false }).reason, 'not_latest');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, isBusy: true }).reason, 'conversation_busy');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, hasDraft: true }).reason, 'draft_active');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, ctxText: '完全无关的前文' }).reason, 'preceding_mismatch');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, recentSend: { text: '不用测试那么多次', at: bgNow - 26000, retried: false } }).reason, 'send_expired');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, recentSend: { text: '不用测试那么多次', at: bgNow - 5000, retried: true } }).reason, 'no_recent_send');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, recentSend: { text: '/compact', at: bgNow - 5000, retried: false }, ctxText: '/compact' }).reason, 'slash_command');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, seenBeforeSend: true }).reason, 'historical_card');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, isHistorical: true }).reason, 'historical_card');
    assert.equal(bgRetryCtx.shouldAutoRetryInterruptedSend({ ...baseBg, autoEnabled: false }).reason, 'auto_disabled');

    // 4. getMemberStateMeta 防串台：冲突标签回退，合法细粒度标签保留
    const metaConflictErr = tabSandbox.getMemberStateMeta('error', '待命', false);
    assert.equal(metaConflictErr.label, '异常');
    assert.equal(metaConflictErr.tipTone, 'bad');
    assert.equal(tabSandbox.getMemberStateMeta('error', '限流异常', false).label, '限流异常');
    assert.equal(tabSandbox.getMemberStateMeta('waiting', '等待确认', false).label, '等待确认');
    assert.equal(tabSandbox.getMemberStateMeta('idle', '限流异常', false).label, '待命');

    // 5. readTabNativeStatusFallback：含 team-tab-failed- 节点时返回 error
    const mockFailedTab = { querySelector: (sel) => (sel.includes('team-tab-failed-') ? {} : null) };
    assert.equal(tabSandbox.readTabNativeStatusFallback(mockFailedTab), 'error');

    // 6. 顶栏标签不显示悬停踢出按钮（踢出只走分工弹窗），内联编辑按钮同样隐藏
    assert.ok(trUiSrc.includes('[data-testid="team-tab-bar"] [data-testid^="team-tab-remove-"] { display: none !important; }'), 'compact tabs must hide native team-tab-remove button');
    assert.ok(trUiSrc.includes('function removeNativeTeamAgent'), 'kick member must remain available in modal');
    assert.ok(trUiSrc.includes('[data-testid="team-tab-bar"] [data-testid^="team-tab-edit-"] { display: none !important; }'), 'compact tabs must still hide inline edit button');

    // 7. removeNativeTeamAgent VM 行为测试：缺参 reject，正常发 DELETE 并解包 data
    const fnRemoveAgent = trUiSrc.match(/function removeNativeTeamAgent\([\s\S]*?\n  \}/);
    assert.ok(fnRemoveAgent, 'removeNativeTeamAgent must exist in aionui-team-roles.js');
    const removeCalls = [];
    const rmSandbox = {
      aionCoreFetch: (url, opts) => {
        removeCalls.push({ url, opts });
        return Promise.resolve({ data: { removed: true } });
      },
    };
    vm.runInNewContext(fnRemoveAgent[0], rmSandbox);
    await assert.rejects(() => rmSandbox.removeNativeTeamAgent('', 'slot-1'));
    await assert.rejects(() => rmSandbox.removeNativeTeamAgent('team-a', ''));
    const rmRes = await rmSandbox.removeNativeTeamAgent('team/alpha', 'slot 2');
    assert.deepEqual(rmRes, { removed: true });
    assert.equal(removeCalls.length, 1);
    assert.equal(removeCalls[0].url, '/api/teams/team%2Falpha/agents/slot%202');
    assert.equal(removeCalls[0].opts.method, 'DELETE');

    // 8. 分工弹窗踢出入口、二次确认与队长/单聊保护护栏
    for (const marker of [
      'data-cb-remove-member-btn',
      'data-cb-remove-member-confirm',
      'data-cb-remove-member-ok',
      'removeAgentConfirmSlotId',
      'onRemoveAgent',
    ]) {
      assert.ok(trUiSrc.includes(marker), `missing remove-member marker: ${marker}`);
    }
    assert.ok(
      trUiSrc.includes("!isStandalone && cur && !cur.isLead && curSlotId && opts && typeof opts.onRemoveAgent === 'function'"),
      'remove-member button must guard against standalone chat and team lead',
    );
    assert.ok(
      trUiSrc.includes("!isStandalone && cur && !cur.isLead && curSlotId && modalState.removeAgentConfirmSlotId === curSlotId && opts && typeof opts.onRemoveAgent === 'function'"),
      'remove-member inline confirm must guard against standalone chat and team lead',
    );

    // 9. 步骤汇总行由云桥台接管后隐藏原生左侧图标，避免运行中出现灰圈+绿圈双转圈
    assert.ok(
      trUiSrc.includes('.tool-group-summary__header:has([data-cb-vs-hdr-ico="1"]) > .tool-group-summary__icon, .tool-group-summary__header.cb-vs-has-hdr-ico > .tool-group-summary__icon { display: none !important; }'),
      'missing CSS rule to hide native tool-group-summary__icon when hijacked',
    );
    assert.ok(trUiSrc.includes("hdr.classList.add('cb-vs-has-hdr-ico')"), 'missing cb-vs-has-hdr-ico add in humanizeViewSteps');
    assert.ok(trUiSrc.includes("hdr.classList.remove('cb-vs-has-hdr-ico')"), 'missing cb-vs-has-hdr-ico remove in humanizeViewSteps');

    // 10. 切档模型列表动态同步：识别 custom 后端 VPS Claude，不被旧版本号覆盖，且隔离 Grok/Antigravity
    assert.equal(trUiSrc.includes('Sonnet 4.6（日常主力）'), false, 'must not hardcode stale Sonnet 4.6 label');
    assert.equal(trUiSrc.includes('Opus 4.6（核心攻坚）'), false, 'must not hardcode stale Opus 4.6 label');
    const fnCollectRoutingModels = trUiSrc.match(/function collectModelOptionsForRouting\([\s\S]*?\n  \}/);
    assert.ok(fnCollectRoutingModels, 'collectModelOptionsForRouting must exist in aionui-team-roles.js');
    const routeModelSandbox = {
      remoteState: {
        snapshot: {
          agents: [
            {
              id: 'vps_claude_cc_remote',
              assistantId: 'bare:vps_claude_cc_remote',
              name: 'VPS Claude',
              backend: 'custom',
              availableModels: [
                { id: 'default', label: 'Default (recommended)' },
                { id: 'opus', label: 'Opus 5.6' },
                { id: 'sonnet', label: 'Sonnet 5.6' },
                { id: 'fable', label: 'Fable 5.2' },
                { id: 'haiku', label: 'Haiku 5.5' },
                { id: 'claude-opus-5-5', label: 'Opus 5.5' },
              ],
            },
            {
              id: 'a9f3c21e',
              assistantId: 'bare:a9f3c21e',
              name: 'Antigravity',
              backend: 'antigravity',
              availableModels: [
                { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
                { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
                { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
              ],
            },
            {
              id: '145a4e5c',
              assistantId: 'bare:145a4e5c',
              name: 'Grok Build',
              backend: 'grok',
              availableModels: [
                { id: 'grok-4.7', label: 'Grok 4.7' },
              ],
            },
          ],
        },
      },
    };
    vm.runInNewContext(fnCollectRoutingModels[0], routeModelSandbox);
    const claudeOpts = routeModelSandbox.collectModelOptionsForRouting('claude');
    const byIdClaude = Object.fromEntries(claudeOpts.map((o) => [o.id, o.label]));
    assert.equal(byIdClaude.opus, 'Opus 5.6（核心攻坚）');
    assert.equal(byIdClaude.sonnet, 'Sonnet 5.6（日常主力）');
    assert.equal(byIdClaude.haiku, 'Haiku 5.5（超轻高速）');
    assert.equal(byIdClaude['claude-opus-5-5'], 'Opus 5.5');
    assert.equal(byIdClaude['gemini-4-neon-high'], undefined);
    assert.equal(byIdClaude['grok-4.7'], undefined);
    const agOpts = routeModelSandbox.collectModelOptionsForRouting('antigravity');
    const agIds = agOpts.map((o) => o.id);
    assert.equal(agIds[0], 'default');
    assert.ok(agIds.includes('gemini-4-neon-high') && agIds.includes('gemini-4-neon-xhigh') && agIds.includes('claude-opus-5-5-high'));
    assert.equal(agIds.includes('opus'), false);
    assert.equal(agIds.includes('sonnet'), false);
    assert.equal(agIds.includes('claude-opus-5-5'), false);
    assert.equal(agIds.includes('grok-4.7'), false);

    // 11. 按 AI 独立 preferSubagent（优先开子代理提速）全链路测试：隔离、覆盖 lean、Python 守卫、预设/草稿/单聊往返、UI 标记与预热避让
    {
      const prefBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-pref-sub-'));
      try {
        const prefWs = path.join(prefBase, 'ws-alpha');
        fs.mkdirSync(prefWs, { recursive: true });
        const prefStore = path.join(prefBase, 'team-roles.json');
        const prefGuard = path.join(prefBase, 'team-roles-guard.py');
        const prefOpts = {
          storePath: prefStore,
          guardScriptPath: prefGuard,
          appDataDir: path.join(prefBase, 'appdata'),
          homedir: path.join(prefBase, 'home'),
          aionUiDbPath: path.join(prefBase, 'missing.db'),
        };
        const savedPrefTeam = teamRoles.saveTeamConfig({
          teamId: 'team-pref-sub',
          name: '提速测试团队',
          workspace: prefWs,
          inheritRules: false,
          rules: ['zh', 'report'],
          protectedFiles: [],
          members: [
            {
              slotId: 'slot-lead-claude',
              conversationId: 'conv-claude-1',
              assistantId: 'bare:vps_claude_cc_remote',
              name: 'VPS Claude',
              isLead: true,
              status: 'active',
              memberRoles: ['方案拍板'],
              preferSubagent: false,
            },
            {
              slotId: 'slot-mate-agy',
              conversationId: 'conv-agy-1',
              assistantId: 'bare:a9f3c21e',
              name: '反重力',
              isLead: false,
              status: 'active',
              memberRoles: ['代码实现'],
              preferSubagent: true,
            },
          ],
        }, prefOpts);
        assert.equal(savedPrefTeam.ok, true);
        // 设置全局为最保守的 lean 档，验证单个 AI 开启 preferSubagent 仍能覆盖全局
        const cfgObj = teamRoles.loadConfig(prefOpts);
        cfgObj.modelRouting = { ...(cfgObj.modelRouting || {}), enabled: true, orchestrationMode: 'lean', speedBoost: false };
        teamRoles.saveConfig(cfgObj, prefOpts);
        const latestPrefCfg = teamRoles.loadConfig(prefOpts);

        const polAgy = teamRoles.resolveEffectivePolicy({ cwd: prefWs, teamId: 'team-pref-sub', agentId: 'bare:a9f3c21e', config: latestPrefCfg });
        const polClaude = teamRoles.resolveEffectivePolicy({ cwd: prefWs, teamId: 'team-pref-sub', agentId: 'bare:vps_claude_cc_remote', config: latestPrefCfg });
        assert.equal(polAgy.memberPreferSubagent, true, 'Antigravity member must have memberPreferSubagent=true');
        assert.equal(polClaude.memberPreferSubagent, false, 'VPS Claude member must stay memberPreferSubagent=false');

        const blockAgyPref = teamRoles.buildAssistantRuleBlock('bare:a9f3c21e', latestPrefCfg);
        const blockClaudePref = teamRoles.buildAssistantRuleBlock('bare:vps_claude_cc_remote', latestPrefCfg);
        assert.ok(blockAgyPref.includes('优先开子代理提速'), 'Antigravity rule block must contain preferSubagent directive');
        assert.ok(blockAgyPref.includes('invoke_subagent'), 'Antigravity rule block must reference invoke_subagent');
        assert.equal(blockAgyPref.includes('常规 1-2 个中小文件主线程直改'), false, 'preferSubagent must suppress conservative 1-2 file single-thread wording');
        assert.equal(blockAgyPref.includes('省流单兵档'), false, 'preferSubagent must suppress lean single-thread notice');
        assert.equal(blockClaudePref.includes('专属提速策略（优先开子代理提速'), false, 'VPS Claude must NOT inherit Antigravity preferSubagent');

        const prefHiveRes = teamRoles.analyzePromptOrchestrationHint(
          '1. 排查 a.py 和 b.py 的差异；2. 写探针脚本复现；3. 跑回归验证',
          { orchestrationMode: 'auto', clientKind: 'antigravity', preferSubagent: true },
        );
        assert.equal(prefHiveRes.topology, 'hive_swarm', 'preferSubagent must escalate multi-step task to hive_swarm');
        assert.equal(prefHiveRes.autoEscalated, true);

        const prefWaveRes = teamRoles.analyzePromptOrchestrationHint(
          '排查两个模块的日志差异并核对基线数据',
          { orchestrationMode: 'auto', clientKind: 'antigravity', preferSubagent: true },
        );
        assert.equal(prefWaveRes.topology, 'wave_parallel', 'preferSubagent must route dual-item task to wave_parallel');

        const remAgy1 = teamRoles.buildPrivacySafeProxyReminder({
          cwd: prefWs,
          conversationId: 'conv-agy-1',
          assistantId: 'bare:a9f3c21e',
          isFirstTurn: true,
          promptText: '同时检查这两个独立模块并修掉问题',
          storePath: prefStore,
        });
        const remAgy2 = teamRoles.buildPrivacySafeProxyReminder({
          cwd: prefWs,
          conversationId: 'conv-agy-1',
          assistantId: 'bare:a9f3c21e',
          isFirstTurn: false,
          promptText: '继续分别处理两个配置文件',
          storePath: prefStore,
        });
        const remClaude1 = teamRoles.buildPrivacySafeProxyReminder({
          cwd: prefWs,
          conversationId: 'conv-claude-1',
          assistantId: 'bare:vps_claude_cc_remote',
          isFirstTurn: true,
          promptText: '同时检查这两个独立模块并修掉问题',
          storePath: prefStore,
        });
        assert.ok(remAgy1.includes('优先开子代理提速'), 'turn-1 proxy reminder for Antigravity must include preferSubagent');
        assert.ok(remAgy1.includes('≥2 个'), 'preferSubagent must lower parallel threshold to >=2');
        assert.ok(remAgy2.includes('优先开子代理提速'), 'turn-2+ proxy reminder for Antigravity must keep preferSubagent');
        assert.equal(remClaude1.includes('专属提速策略（优先开子代理提速'), false, 'turn-1 proxy reminder for VPS Claude must stay isolated');

        // Python 守卫脚本实跑：remind antigravity 命中专属提速，remind claude 不命中
        fs.writeFileSync(prefGuard, teamRoles.buildRuntimeGuardPythonSource(prefStore), 'utf8');
        const pyAgy = spawnSync('python', [prefGuard, 'remind', 'antigravity'], {
          input: JSON.stringify({ cwd: prefWs }),
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyAgy.status, 0, `python guard remind antigravity failed: ${pyAgy.stderr}`);
        const pyAgyMsg = JSON.parse(pyAgy.stdout).injectSteps[0].systemMessage.systemMessage;
        assert.ok(pyAgyMsg.includes('[优先子代理提速·内置1x]'), `missing antigravity preferSubagent remind: ${pyAgyMsg}`);
        assert.ok(pyAgyMsg.includes('invoke_subagent'), 'python guard remind must mention invoke_subagent');
        const pyClaude = spawnSync('python', [prefGuard, 'remind', 'claude'], {
          input: JSON.stringify({ cwd: prefWs }),
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyClaude.status, 0, `python guard remind claude failed: ${pyClaude.stderr}`);
        assert.equal(pyClaude.stdout.includes('[优先子代理提速'), false, 'claude guard remind must stay isolated');

        // Python 守卫 pre_invoke 实跑：acp_session UUID 反查 + invocationNum=0 强优先注入 + invocationNum=1 零注入 + 非开启会话次轮静音
        const mockAcpDb = path.join(prefBase, 'mock-aionui.db');
        const dbMock = new DatabaseSync(mockAcpDb);
        dbMock.exec('CREATE TABLE acp_session (conversation_id TEXT, session_id TEXT, session_status TEXT);');
        dbMock.prepare('INSERT INTO acp_session (conversation_id, session_id, session_status) VALUES (?, ?, ?)').run('conv-agy-1', 'uuid-agy-old-1', 'idle');
        dbMock.prepare('INSERT INTO acp_session (conversation_id, session_id, session_status) VALUES (?, ?, ?)').run('conv-claude-1', 'uuid-claude-old-1', 'idle');
        dbMock.close();
        const pyPreEnv = { ...process.env, CLAUDEBRIDGE_AIONUI_DB_PATH: mockAcpDb };
        const artAgy = path.join(prefBase, 'art-agy');
        const pyPre0 = spawnSync('python', [prefGuard, 'pre_invoke', 'antigravity'], {
          input: JSON.stringify({
            conversationId: 'uuid-agy-old-1',
            cwd: prefWs,
            artifactDirectoryPath: artAgy,
            invocationNum: 0,
            initialNumSteps: 200,
            lastUserInput: '<USER_REQUEST>排查这两个模块并写探针验证</USER_REQUEST>',
          }),
          env: pyPreEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyPre0.status, 0, `python pre_invoke(0) failed: ${pyPre0.stderr}`);
        const pre0Obj = JSON.parse(pyPre0.stdout);
        assert.equal(pre0Obj.terminationBehavior, '', 'PreInvocationHookResult must include terminationBehavior');
        const pre0Keys = Object.keys(pre0Obj).sort();
        assert.deepEqual(pre0Keys, ['injectSteps', 'terminationBehavior'], 'strict protojson keys only');
        const pre0Msg = pre0Obj.injectSteps[0].systemMessage.systemMessage;
        assert.ok(pre0Msg.includes('提速测试团队'), `missing team label in pre_invoke: ${pre0Msg}`);
        assert.ok(pre0Msg.includes('强制优先') && pre0Msg.includes('蜂巢'), `missing forced multi-subagent/hive directive: ${pre0Msg}`);

        const pyPre1 = spawnSync('python', [prefGuard, 'pre_invoke', 'antigravity'], {
          input: JSON.stringify({
            conversationId: 'uuid-agy-old-1',
            cwd: prefWs,
            artifactDirectoryPath: artAgy,
            invocationNum: 1,
            initialNumSteps: 202,
            lastUserInput: '<USER_REQUEST>排查这两个模块并写探针验证</USER_REQUEST>',
          }),
          env: pyPreEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyPre1.status, 0, `python pre_invoke(1) failed: ${pyPre1.stderr}`);
        assert.deepEqual(JSON.parse(pyPre1.stdout), {}, 'invocationNum != 0 must emit empty {} for KV cache safety');

        const artClaude = path.join(prefBase, 'art-claude');
        const pyClaudePre1 = spawnSync('python', [prefGuard, 'pre_invoke', 'antigravity'], {
          input: JSON.stringify({
            conversationId: 'uuid-claude-old-1',
            cwd: prefWs,
            artifactDirectoryPath: artClaude,
            invocationNum: 0,
            initialNumSteps: 50,
            lastUserInput: '<USER_REQUEST>看看这个小问题</USER_REQUEST>',
          }),
          env: pyPreEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyClaudePre1.status, 0);
        assert.equal(pyClaudePre1.stdout.includes('强制优先'), false, 'preferSubagent=false member must not get forced directive');
        const pyClaudePre2 = spawnSync('python', [prefGuard, 'pre_invoke', 'antigravity'], {
          input: JSON.stringify({
            conversationId: 'uuid-claude-old-1',
            cwd: prefWs,
            artifactDirectoryPath: artClaude,
            invocationNum: 0,
            initialNumSteps: 55,
            lastUserInput: '<USER_REQUEST>再看看另一个小问题</USER_REQUEST>',
          }),
          env: pyPreEnv,
          encoding: 'utf8',
          timeout: 15000,
        });
        assert.equal(pyClaudePre2.status, 0);
        assert.deepEqual(JSON.parse(pyClaudePre2.stdout), {}, 'unchanged preferSubagent=false session must stay silent on turn 2');

        // 预设、草稿绑定、独立对话、enrich 往返保留 preferSubagent
        const teamPresetRes = teamRoles.saveDivisionPreset({
          name: '子代理提速团队模板',
          kind: 'team',
          members: [
            { assistantId: 'bare:vps_claude_cc_remote', name: 'VPS Claude', isLead: true, preferSubagent: false },
            { assistantId: 'bare:a9f3c21e', name: '反重力', isLead: false, preferSubagent: true },
          ],
          setAsDefault: true,
        }, prefOpts);
        assert.equal(teamPresetRes.ok, true);
        assert.equal(teamPresetRes.preset.members[1].preferSubagent, true);

        const convPresetRes = teamRoles.saveDivisionPreset({
          name: '单聊提速模板',
          kind: 'conversation',
          members: [{ assistantId: 'bare:a9f3c21e', name: '反重力', isLead: false, preferSubagent: true }],
          setAsDefault: true,
        }, prefOpts);
        assert.equal(convPresetRes.ok, true);
        assert.equal(convPresetRes.preset.members[0].preferSubagent, true);

        const draftSave = teamRoles.saveTeamConfig({
          name: '草稿团队',
          workspace: prefWs,
          members: [{ assistantId: 'bare:a9f3c21e', name: '反重力', isLead: true, preferSubagent: true }],
        }, prefOpts);
        assert.equal(draftSave.isDraft, true);
        const boundRes = teamRoles.bindPendingDraft({ teamId: 'team-draft-bound' }, prefOpts);
        assert.equal(boundRes.bound, true);
        assert.equal(boundRes.config.teams['team-draft-bound'].members[0].preferSubagent, true);

        const convSave = teamRoles.saveConversationConfig({
          conversationId: 'conv-solo-pref',
          name: '单聊提速',
          workspace: prefWs,
          assistantId: 'bare:a9f3c21e',
          preferSubagent: true,
        }, prefOpts);
        assert.equal(convSave.config.conversations['conv-solo-pref'].preferSubagent, true);

        const enrichedState = teamRoles.getState(prefOpts);
        const enrichedTeam = enrichedState.snapshot.teams.find((t) => t.id === 'team-pref-sub');
        const enrichedAgy = enrichedTeam.members.find((m) => m.assistantId.includes('a9f3c21e'));
        assert.equal(enrichedAgy.preferSubagent, true, 'enrichTeamsWithConfig must preserve preferSubagent');
        const enrichedConv = enrichedState.snapshot.conversations.find((c) => c.id === 'conv-solo-pref');
        assert.equal(enrichedConv.preferSubagent, true, 'enrichConversationsWithConfig must preserve preferSubagent');

        // 前端标记与预热避让检查
        for (const uiMarker of ['data-cb-prefer-subagent', 'cb-tr-sub-badge', 'cb-tr-prefer-sub-row', 'isTeamBusyOrReadyFromState']) {
          assert.ok(trUiSrc.includes(uiMarker), `missing UI marker: ${uiMarker}`);
        }
      } finally {
        try { fs.rmSync(prefBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
      }
    }

    console.log('guard hardening + py37 + neutrality + archived skip + hive orchestration + preferSubagent: ok');
    // 12. 智能自适应 2.0：5维复杂度评分、四池额度感知、自动升档蜂巢、低额护航省流、独立生效与 Python 守卫额度联动
    {
      const adQa = teamRoles.analyzePromptOrchestrationHint('开子代理和蜂巢模式有啥区别', { orchestrationMode: 'auto', clientKind: 'claude' });
      assert.equal(adQa.topology, 'direct_fast');
      assert.equal(adQa.reason, 'pure_qa');
      assert.equal(adQa.hint, '');

      const adShort = teamRoles.analyzePromptOrchestrationHint('把标题改短一点', { orchestrationMode: 'auto', clientKind: 'antigravity' });
      assert.equal(adShort.topology, 'direct_fast');

      const adAudit = teamRoles.analyzePromptOrchestrationHint('全库深度排查所有内存泄漏与性能瓶颈，对比分析各模块日志', { orchestrationMode: 'auto', clientKind: 'antigravity' });
      assert.equal(adAudit.topology, 'fanout_probe');
      assert.equal(adAudit.autoEscalated, false);

      const adTeamHive = teamRoles.analyzePromptOrchestrationHint(
        '整体重构前后端架构，全面排查 server.js、proxy.js、engine.js、ui.js 四个模块的遗留问题并批量迁移测试',
        { orchestrationMode: 'auto', clientKind: 'claude', isLead: true, activeTeammateCount: 2 },
      );
      assert.equal(adTeamHive.topology, 'hive_swarm');
      assert.equal(adTeamHive.autoEscalated, true);
      assert.ok(adTeamHive.hint.includes('智能自适应已自动升档【蜂巢协同战术】'), `unexpected team hive hint: ${adTeamHive.hint}`);

      const adSoloHive = teamRoles.analyzePromptOrchestrationHint(
        '整体重构前后端架构，全面排查 server.js、proxy.js、engine.js、ui.js 四个模块并批量执行验证',
        { orchestrationMode: 'auto', clientKind: 'antigravity', isLead: false, activeTeammateCount: 0 },
      );
      assert.equal(adSoloHive.topology, 'hive_swarm');
      assert.equal(adSoloHive.autoEscalated, true);

      const adCrit = teamRoles.analyzePromptOrchestrationHint(
        '整体重构前后端架构，全面排查 server.js、proxy.js、engine.js、ui.js 四个模块并批量执行验证',
        { orchestrationMode: 'auto', clientKind: 'claude', isLead: true, activeTeammateCount: 2, quota: { available: true, vpsGeneralPct: 12, vpsFablePct: 12 } },
      );
      assert.equal(adCrit.topology, 'direct_fast');
      assert.equal(adCrit.quotaState, 'critical');
      assert.ok(adCrit.hint.includes('低额护航省流'), `unexpected critical quota hint: ${adCrit.hint}`);

      const adCritExplicit = teamRoles.analyzePromptOrchestrationHint(
        '开启蜂巢模式重构前后端',
        { orchestrationMode: 'auto', clientKind: 'claude', quota: { available: true, vpsGeneralPct: 12, vpsFablePct: 12 } },
      );
      assert.equal(adCritExplicit.topology, 'hive_swarm');

      const adTightProbe = teamRoles.analyzePromptOrchestrationHint(
        '全库深度排查所有内存泄漏与性能瓶颈，对比分析各模块日志',
        { orchestrationMode: 'auto', clientKind: 'claude', quota: { available: true, vpsGeneralPct: 24, vpsFablePct: 50 } },
      );
      assert.equal(adTightProbe.topology, 'fanout_probe');
      assert.equal(adTightProbe.quotaState, 'tight');
      assert.ok(adTightProbe.hint.includes('优先用最轻只读探针省额'));

      const adTightWrite = teamRoles.analyzePromptOrchestrationHint(
        '同时修改 server.js、proxy.js 并补一下对应单测说明',
        { orchestrationMode: 'auto', clientKind: 'claude', quota: { available: true, vpsGeneralPct: 24, vpsFablePct: 50 } },
      );
      assert.equal(adTightWrite.topology, 'direct_fast');
      const adTightWritePref = teamRoles.analyzePromptOrchestrationHint(
        '同时修改 server.js、proxy.js 并补一下对应单测说明',
        { orchestrationMode: 'auto', clientKind: 'claude', preferSubagent: true, quota: { available: true, vpsGeneralPct: 24, vpsFablePct: 50 } },
      );
      assert.equal(adTightWritePref.topology, 'wave_parallel');

      // 独立生效（不勾 fast_pace）+ Python 守卫读取 ai-limits-snapshot.json 三档阈值
      const adBase = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-adaptive-'));
      try {
        const adWs = path.join(adBase, 'ws');
        fs.mkdirSync(adWs, { recursive: true });
        const adStore = path.join(adBase, 'aionui-team-roles.json');
        const adGuard = path.join(adBase, 'team-roles-guard.py');
        const adSnap = path.join(adBase, 'ai-limits-snapshot.json');
        const adOpts = {
          storePath: adStore,
          guardScriptPath: adGuard,
          appDataDir: path.join(adBase, 'appdata'),
          homedir: path.join(adBase, 'home'),
          aionUiDbPath: path.join(adBase, 'missing.db'),
        };
        teamRoles.saveGlobalConfig({
          globalDefaults: { rules: ['zh', 'report'], protectedFiles: [] },
        }, adOpts);
        const adCfg = teamRoles.loadConfig(adOpts);
        adCfg.modelRouting = { ...(adCfg.modelRouting || {}), enabled: true, orchestrationMode: 'auto', speedBoost: false };
        teamRoles.saveConfig(adCfg, adOpts);

        const remComplex = teamRoles.buildPrivacySafeProxyReminder({
          cwd: adWs,
          assistantId: 'bare:vps_claude_cc_remote',
          isFirstTurn: true,
          promptText: '整体重构前后端架构，全面排查 server.js、proxy.js、engine.js、ui.js 四个模块并批量执行验证',
          storePath: adStore,
          quota: { available: true, vpsGeneralPct: 85, vpsFablePct: 90 },
        });
        assert.ok(remComplex.includes('智能自适应'), 'standalone auto must inject adaptive policy without fast_pace');
        assert.ok(remComplex.includes('自动升档【蜂巢协同战术】'), 'standalone auto must escalate high-complexity prompt');

        const remSimpleT2 = teamRoles.buildPrivacySafeProxyReminder({
          cwd: adWs,
          assistantId: 'bare:vps_claude_cc_remote',
          isFirstTurn: false,
          promptText: '把按钮改大一点',
          storePath: adStore,
          quota: { available: true, vpsGeneralPct: 85, vpsFablePct: 90 },
        });
        assert.equal(remSimpleT2.includes('蜂巢'), false, 'simple turn-2 under auto must stay lean');

        fs.writeFileSync(adGuard, teamRoles.buildRuntimeGuardPythonSource(adStore), 'utf8');
        const runGuardWithPct = (pct) => {
          fs.writeFileSync(adSnap, JSON.stringify({
            fetchedAt: new Date().toISOString(),
            tools: [{ id: 'antigravity', windows: [{ kind: 'gemini-5h', remainingPercent: pct }] }],
          }), 'utf8');
          const r = spawnSync('python', [adGuard, 'remind', 'antigravity'], {
            input: JSON.stringify({ cwd: adWs }),
            encoding: 'utf8',
            timeout: 15000,
          });
          assert.equal(r.status, 0, `guard failed: ${r.stderr}`);
          return JSON.parse(r.stdout).injectSteps[0].systemMessage.systemMessage;
        };
        assert.ok(runGuardWithPct(80).includes('[智能自适应·内置1x]'));
        assert.ok(runGuardWithPct(25).includes('[智能自适应·护额均衡]'));
        assert.ok(runGuardWithPct(10).includes('[智能自适应·低额护航]'));

        assert.ok(trUiSrc.includes('data-cb-auto-tiers'), 'UI must render auto 4-tier strip');
        assert.ok(trUiSrc.includes('复杂度+额度双自适应'), 'UI must show updated auto summary');
      } finally {
        try { fs.rmSync(adBase, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch { /* ignore */ }
      }
    }
    console.log('adaptive orchestration v2 (5-dim score + 4-pool quota + auto hive + standalone): ok');
  } finally {
    try { fs.rmSync(ctx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
