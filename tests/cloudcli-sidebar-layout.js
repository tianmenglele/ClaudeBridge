'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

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
const start = ui.indexOf('var FOOTER_HIDE');
const headerFn = extractFn(ui, 'projectHeaderFrom');
const block = ui.slice(start, ui.indexOf(headerFn) + headerFn.length);
const ctx = vm.createContext({ document: { body: { tag: 'body' } } });
vm.runInContext(block, ctx);

assert.equal(ctx.footerActionHidden('报告问题', ''), true);
assert.equal(ctx.footerActionHidden('加入社区', ''), true);
assert.equal(ctx.footerActionHidden('', 'Report Issue'), true);
assert.equal(ctx.footerActionHidden('设置', ''), false);
assert.equal(ctx.footerActionHidden('云端工作区', ''), false);
assert.equal(ctx.sessionIdFromPath('/session/1ba8723d-1f16-45a1-9e95-a65e6470f46e'), '1ba8723d-1f16-45a1-9e95-a65e6470f46e');
assert.equal(ctx.sessionIdFromPath('/session/a%2Fb'), 'a/b');
assert.equal(ctx.sessionIdFromPath('/'), '');

function el(text, kids, isButton) {
  const node = {
    textContent: text || '',
    children: kids || [],
    parentElement: null,
    matches(sel) { return !!isButton && String(sel).indexOf('button') >= 0; },
    querySelector(sel) {
      if (String(sel).indexOf('/session/') >= 0) {
        for (const child of this.children) {
          const hit = child.querySelector(sel);
          if (hit) return hit;
        }
      }
      if (String(sel).indexOf('button') >= 0) {
        for (const child of this.children) {
          if (child.matches && child.matches('button')) return child;
          const hit = child.querySelector(sel);
          if (hit) return hit;
        }
      }
      return null;
    },
    contains(other) {
      if (this === other) return true;
      return this.children.some((child) => child.contains(other));
    },
  };
  node.children.forEach((child) => { child.parentElement = node; });
  return node;
}

const link = el('', [], false);
link.querySelector = function () { return null; };
const list = el('', [link], false);
const fresh = el('新建会话', [], true);
const body = el('', [fresh, list], false);
const header = el('云端工作区', [], true);
const project = el('', [header, body], false);
project.parentElement = ctx.document.body;
assert.equal(ctx.projectHeaderFrom(link), header);

const link2 = el('', [], false);
link2.querySelector = function () { return null; };
const list2 = el('', [link2], false);
const selectBar = el('选择', [], true);
const header2 = el('云端工作区', [], true);
const project2 = el('', [header2, selectBar, list2], false);
project2.parentElement = ctx.document.body;
assert.equal(ctx.projectHeaderFrom(link2), header2);

const arrange = extractFn(ui, 'arrangeSessionRows');
vm.runInContext(arrange, ctx);
const plan = ctx.arrangeSessionRows([
  { id: 'a', pinned: false, project: 'Godot 游戏主工程' },
  { id: 'b', pinned: true, project: '云端工作区' },
  { id: 'c', pinned: false, project: 'Godot 游戏主工程' },
  { id: 'd', pinned: false, project: '多AI协同中心' },
  { id: 'e', pinned: true, project: '' },
]);
assert.deepEqual(plan.pins.map((row) => row.id), ['b', 'e']);
assert.deepEqual(plan.groups.map((group) => group.name), ['Godot 游戏主工程', '多AI协同中心']);
assert.deepEqual(plan.groups[0].rows.map((row) => row.id), ['a', 'c']);
assert.deepEqual(plan.groups[1].rows.map((row) => row.id), ['d']);

assert.equal(ctx.isNewSessionLabel('新建会话'), true);
assert.equal(ctx.isNewSessionLabel('+ 新建会话'), true);
assert.equal(ctx.isNewSessionLabel('选择'), false);
assert.equal(ctx.isSelectLabel('选择'), true);
assert.equal(ctx.isSelectLabel('Select'), true);
assert.equal(ctx.isSelectLabel('云端工作区'), false);

const css = ui.indexOf('a.takt-session-current,a[href^="/session/"][class*="bg-primary/5"]{') >= 0 && ui.indexOf('takt-project-plus') >= 0 && ui.indexOf('takt-session-tree') >= 0 && ui.indexOf('mask-image:linear-gradient') >= 0 && ui.indexOf('height:24px') < 0 && ui.indexOf('.h-5.w-5{display:none') < 0;
assert.equal(css, true);
// 悬停出现置顶/三点按钮时：行预留右侧按钮区（标题在按钮前截断），按钮图标须清晰可见
assert.match(ui, /mask-image:linear-gradient\(to right,#000 0,#000 calc\(100% - 48px\),transparent 100%\)/);
assert.match(ui, /> span\.ml-auto\{opacity:1 !important;min-width:30px/);
assert.match(ui, /#takt-pin-zone a\[href\^="\/session\/"\]:not\(\.takt-session-current\)\{background:transparent !important/);
assert.match(ui, /width:100% !important;max-width:100% !important;min-width:0 !important/);
assert.match(ui, /\.takt-session-row:hover > a\[href\^="\/session\/"\] \.truncate,/);
assert.match(ui, /takt-row-actions\{opacity:0/);
assert.match(ui, /a\[href\^="\/session\/"\] \+ div\[class\*="absolute"\] button:not\(\[aria-pressed="true"\]\)\{color:inherit !important;opacity:\.88/);
assert.match(ui, /置顶/);
assert.match(ui, /\.takt-session-row > a\[href\^="\/session\/"\] > div\.absolute\.left-0\{left:22px !important;top:15px !important;transform:none !important;z-index:2;\}/);
assert.match(ui, /#takt-pin-zone a\[href\^="\/session\/"\] > div\.absolute\.left-0\{display:none !important;\}/);
assert.equal(ui.indexOf('.takt-pin-inline-hidden{display:none'), -1);
assert.equal(ui.indexOf('function hideInlinePins'), -1);
assert.match(ui, /auth-token/);
assert.match(ui, /takt-pin-book/);
assert.match(ui, /function residentRows/);
assert.match(ui, /function openSession/);
assert.match(ui, /M12 17v5/);
assert.equal(ui.indexOf('M12 2C8.1 2'), -1);
assert.match(ui, /data-takt-open/);
assert.match(ui, /\/__takt\/collab-status/);
assert.match(ui, /a\.takt-session-current,a\[href\^="\/session\/"\]\[class\*="bg-primary\/5"\]\{background:hsl\(var\(--primary\) \/ \.2\) !important;box-shadow:inset 3px 0 0 hsl\(var\(--primary\)\)/);
assert.match(ui, /attributeFilter: \['class'\]/);
assert.match(ui, /function sessionLinkLostMark/);
assert.match(ui, /function applyCollabChips/);
assert.match(ui, /\/provider-id'/, 'CloudCLI session ids must be mapped to provider (Claude) session ids');
assert.match(ui, /var st = collabFor\(id\)/);
assert.match(ui, /SKIP_ANCESTORS = 'script,style,textarea,input,\[contenteditable="true"\]/);
assert.equal(ui.indexOf('new MutationObserver(schedule)'), -1);
assert.equal(ui.indexOf('id = \'takt-settings-extra\'') >= 0 || ui.indexOf("id = 'takt-settings-extra'") >= 0, true);
assert.match(ui, /报告问题/);
assert.match(ui, /加入社区/);

console.log('cloudcli-sidebar-layout: ok');
