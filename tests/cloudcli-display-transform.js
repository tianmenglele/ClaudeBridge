'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const t = require('../server/cloudcli-display-transform');

function project(path, extra) {
  return {
    projectId: 'pid-' + path,
    path,
    fullPath: path,
    displayName: path.split('/').filter(Boolean).pop() || path,
    sessionMeta: { total: 2, hasMore: false },
    ...extra,
  };
}

const list = t.transformPayload('projects', [
  project('/home/dev/work/XX', { sessionMeta: { total: 2 } }),
  project('/home/dev/work/XX', { projectId: 'dup', displayName: 'XX', sessionMeta: { total: 1 } }),
  project('/home/dev/work/Godot/XX', { sessionMeta: { total: 4 } }),
  project('/home/dev/work/配套工具/tools/ai-collab-hub', { sessionMeta: { total: 4 } }),
  project('/home/dev/work', { displayName: 'work', sessionMeta: { total: 6 } }),
  project('/home/dev/work/WF-E2E-1128', { sessionMeta: { total: 1 } }),
  project('/home/dev/work/Godot/WF-E2E-1128', { sessionMeta: { total: 0 } }),
  project('/home/dev/work/ai-collab-hub', { displayName: 'ai-collab-hub', sessionMeta: { total: 0 } }),
  project('/home/dev/work/beta', { displayName: '后端服务', sessionMeta: { total: 0 } }),
]);

assert.deepEqual(list.map((p) => p.displayName), [
  '主工程(历史)',
  'Godot 游戏主工程',
  '多AI协同中心',
  '云端工作区',
  '后端服务',
]);
assert.equal(list.length, 5);
assert.equal(list[0].projectId, 'pid-/home/dev/work/XX');
assert.equal(list[0].fullPath, '/home/dev/work/XX');
assert.equal(list[0].path, '/home/dev/work/XX');
for (const name of list.map((p) => p.displayName)) {
  if (name === '后端服务') continue;
  assert.ok(name.length >= 4 && name.length <= 14, name);
}

const sessions = t.transformPayload('sessions', {
  sessions: [
    { id: 'a', title: '【多AI协同总包派单】【请求档位:high】修复额度探测超时', summary: '【云桥台 · AIDeck 协同约束 · 方案 A 隐私防风控盾】\n请核对会话标题展示' },
    { id: 'b', title: '主工程功能联调对话', summary: '保持原有中文标题不要截断这段正常说明' },
  ],
});
assert.equal(sessions.sessions[0].id, 'a');
assert.equal(sessions.sessions[0].title, '修复额度探测超时');
assert.equal(sessions.sessions[0].summary, '核对会话标题展示');
assert.equal(sessions.sessions[1].title, '主工程功能联调对话');
assert.equal(sessions.sessions[1].summary, '保持原有中文标题不要截断这段正常说明');
assert.ok(sessions.sessions[0].title.length >= 4 && sessions.sessions[0].title.length <= 14);

const one = t.transformPayload('session', {
  id: 'c',
  summary: '【请求档位：低】清理空项目目录并复核侧边栏',
});
assert.equal(one.id, 'c');
assert.equal(one.summary, '清理空项目目录并复核侧边栏');

assert.equal(t.shouldTransform('/api/projects'), 'projects');
assert.equal(t.shouldTransform('/api/projects/archived'), 'projects');
assert.equal(t.shouldTransform('/api/projects/pid/sessions?limit=20'), 'sessions');
assert.equal(t.shouldTransform('/api/providers/sessions/abc'), 'session');
assert.equal(t.shouldTransform('/api/providers/sessions/archived'), '');
assert.equal(t.shouldTransform('/api/projects/pid/sessions/abc/messages'), '');

const constraint = [
  '【云桥台 · AIDeck 协同约束 · 方案 A 隐私防风控盾】',
  '- 目标工程虚拟路径: /workspace/XX',
  '- 模式: discuss（只读）。仅可使用只读工具查看本机授权目录；禁止修改任何文件。',
  '- 严禁将源码或任何文件写入 / 同步到 VPS 本地磁盘。',
  '- 对外路径一律使用 /workspace、/extra/<alias>、/chats 虚拟路径。',
  '',
].join('\n');

assert.equal(
  t.displaySessionTitle(constraint + '你是主脑。请直接调用协同中心完成派发并回执'),
  '直接调用协同中心完成派发并回'
);
assert.equal(
  t.displaySessionTitle(constraint + '只读连通性校验，确认会话仍可继续'),
  '只读连通性校验，确认会话仍可'
);
assert.equal(
  t.displaySessionTitle(constraint + [
    '【协同回唤·VPS 主脑无人值守全自动闭环】',
    '- 本轮继续无人值守闭环',
    '请主脑对阶段结果做独立审阅',
  ].join('\n')),
  '主脑对阶段结果做独立审阅'
);
assert.equal(t.displaySessionTitle(constraint + '阶段 B4 全部完成待主脑验收'), '阶段 B4 全部完成待主脑验');
assert.equal(t.displaySessionTitle('主工程功能联调对话'), '主工程功能联调对话');
assert.equal(t.displaySessionTitle('保持原有中文标题不要截断这段正常说明'), '保持原有中文标题不要截断这段正常说明');
assert.equal(t.displaySessionTitle(constraint.trim()), '协同任务');
assert.equal(t.displaySessionTitle(constraint + '你是主脑。请直接调用协同中心完成派发并回执').length <= 14, true);

function extractFn(src, name) {
  const token = 'function ' + name;
  const start = src.indexOf(token);
  assert.ok(start >= 0, 'missing ' + name);
  let i = src.indexOf('{', start);
  let depth = 0;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error('unclosed ' + name);
}

const ui = fs.readFileSync(path.join(__dirname, '..', 'server', 'public', 'claudebridge-cloudcli-display.js'), 'utf8');
const uiStart = ui.indexOf('var PREFIX');
const uiTopic = extractFn(ui, 'topic');
const uiBlock = ui.slice(uiStart, ui.indexOf(uiTopic) + uiTopic.length);
const ctx = vm.createContext({});
vm.runInContext(uiBlock, ctx);
const samples = [
  constraint + '你是主脑。请直接调用协同中心完成派发并回执',
  constraint + '只读连通性校验，确认会话仍可继续',
  constraint + '【协同回唤·VPS 主脑无人值守全自动闭环】\n- 本轮继续无人值守闭环\n请主脑对阶段结果做独立审阅',
  '主工程功能联调对话',
  constraint.trim(),
];
for (const sample of samples) {
  assert.equal(ctx.sessionTitleFrom(sample), t.displaySessionTitle(sample));
}
assert.equal(ctx.topic(constraint + '你是主脑。请直接调用协同中心完成派发并回执'), '直接调用协同中心完成派发并回');
assert.equal(ctx.topic('主工程功能联调对话'), '');
assert.equal(ctx.topic('【云桥台 · AIDeck 协同约束 · 方案 A 隐私防风控盾】'), '');
assert.equal(ctx.topic('- 目标工程虚拟路径: /workspace/XX'), '');

console.log('cloudcli-display-transform: ok');
