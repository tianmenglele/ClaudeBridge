(function () {
  try {
    var rawPrefs = localStorage.getItem('user-preferences');
    var prefs = rawPrefs ? JSON.parse(rawPrefs) : null;
    var uiPrefs = prefs && prefs.uiPreferences;
    if (uiPrefs && typeof uiPrefs === 'object' && uiPrefs.showThinking === false) {
      uiPrefs.showThinking = true;
      prefs.uiPreferences = uiPrefs;
      localStorage.setItem('user-preferences', JSON.stringify(prefs));
      if (sessionStorage.getItem('takt-thinking-reloaded') !== '1') {
        sessionStorage.setItem('takt-thinking-reloaded', '1');
        location.reload();
        return;
      }
    }
  } catch (e) { /* ignore */ }
  try {
    if (/[?&]takt_ui=off(?:&|$)/.test(String(window.location.search || ''))) return;
  } catch (e) { /* ignore */ }
  var EXACT = {
    '/home/dev/work': '云端工作区'
  };
  try {
    var userAliases = window.__CLAUDEBRIDGE_PROJECT_ALIASES__;
    if (userAliases && typeof userAliases === 'object') {
      for (var ak in userAliases) {
        if (Object.prototype.hasOwnProperty.call(userAliases, ak) && typeof userAliases[ak] === 'string' && userAliases[ak]) {
          EXACT[ak] = userAliases[ak];
        }
      }
    }
  } catch (e) { /* ignore */ }
  var PREFIX = /^(?:【云桥台[^】]*】|【多AI协同总包派单[^】]*】|【请求档位[:：][^】]*】|【多AI协同[^】]*】)\s*/;

  var MACHINE = /【(?:云桥台|多AI协同|请求档位|协同回唤)/;
  var HEADER_LINE = /^【(?:协同回唤|云桥台|请求档位|多AI协同)/;

  function polishTitleLine(line) {
    var text = String(line || '').trim();
    if (text.indexOf('你是主脑。') === 0) text = text.slice('你是主脑。'.length).trim();
    if (text.indexOf('请') === 0) text = text.slice(1).trim();
    if (!text) return '';
    return text.length <= 14 ? text : text.slice(0, 14);
  }

  function isSkippedTitleLine(line) {
    if (!line) return true;
    if (line.indexOf('- ') === 0) return true;
    if (HEADER_LINE.test(line)) return true;
    return false;
  }

  function sessionTitleFrom(raw) {
    var original = String(raw || '').trim();
    if (!original) return original;
    if (!MACHINE.test(original)) return original;
    var text = original;
    var i;
    for (i = 0; i < 6; i += 1) {
      var next = text.replace(PREFIX, '').trim();
      if (next === text) break;
      text = next;
    }
    var lines = text.split(/\r?\n/);
    var n;
    for (n = 0; n < lines.length; n += 1) {
      var trimmed = lines[n].trim();
      if (isSkippedTitleLine(trimmed)) continue;
      var title = polishTitleLine(trimmed);
      if (title) return title;
    }
    return '协同任务';
  }

  function topic(raw) {
    var original = String(raw || '').trim();
    if (!original) return '';
    var title = sessionTitleFrom(original);
    if (!title || title === original) return '';
    if (original.indexOf('\n') < 0 && title === '协同任务') return '';
    return title;
  }

  var FOOTER_HIDE = {
    '报告问题': 1,
    '加入社区': 1,
    'Report Issue': 1,
    'Join Community': 1
  };
  var NEW_SESSION_LABEL = {
    '新建会话': 1,
    'New Session': 1,
    '+ 新建会话': 1,
    '+ New Session': 1,
    '选择': 1,
    'Select': 1
  };
  var savedFooterLinks = {
    report: 'https://github.com/siteboon/claudecodeui/issues/new',
    community: 'https://discord.gg/buxwujPNRE'
  };

  function footerActionHidden(text, label) {
    var a = String(text || '').trim();
    var b = String(label || '').trim();
    return !!(FOOTER_HIDE[a] || FOOTER_HIDE[b]);
  }

  function sessionIdFromPath(path) {
    var match = String(path || '').match(/^\/session\/([^/?#]+)/);
    if (!match) return '';
    try { return decodeURIComponent(match[1]); } catch (e) { return match[1]; }
  }

  function headerLabel(el) {
    if (!el) return '';
    var btn = el.matches && el.matches('button, a') ? el : (el.querySelector ? el.querySelector('button, a') : null);
    var raw = (btn && btn.textContent) || el.textContent || '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }

  function isNewSessionLabel(text) {
    var t = String(text || '').replace(/\s+/g, '').replace(/^\+/, '');
    return t === '新建会话' || t === 'NewSession';
  }

  function isSelectLabel(text) {
    var t = String(text || '').replace(/\s+/g, '');
    return t === '选择' || t === 'Select';
  }

  function projectHeaderFrom(link) {
    if (!link) return null;
    var node = link.parentElement;
    while (node && node !== document.body) {
      var kids = node.children;
      var idx = -1;
      var i;
      for (i = 0; i < kids.length; i += 1) {
        if (kids[i].contains(link)) { idx = i; break; }
      }
      if (idx > 0) {
        var chosen = null;
        for (i = idx - 1; i >= 0; i -= 1) {
          if (kids[i].querySelector && kids[i].querySelector('a[href^="/session/"]')) continue;
          var text = headerLabel(kids[i]);
          if (!text || NEW_SESSION_LABEL[text]) continue;
          if (text.length > 80) continue;
          chosen = kids[i];
        }
        if (chosen) return chosen;
      }
      node = node.parentElement;
    }
    return null;
  }

  function ensureLayoutStyle() {
    if (document.getElementById('takt-sidebar-layout')) return;
    var style = document.createElement('style');
    style.id = 'takt-sidebar-layout';
    style.textContent = [
      'a[href^="/session/"]:not(.takt-pin-link){border:none !important;background:transparent !important;box-shadow:none !important;min-height:28px !important;height:auto !important;max-height:none !important;width:100% !important;max-width:100% !important;min-width:0 !important;box-sizing:border-box !important;margin:0 !important;padding:3px 8px !important;overflow:hidden !important;border-radius:6px !important;}',
      'a[href^="/session/"]:not(.takt-pin-link) > .flex{width:100% !important;min-width:0 !important;}',
      'a[href^="/session/"]:not(.takt-pin-link) .min-w-0.flex-1 > .flex.items-center{min-width:0 !important;gap:6px !important;}',
      'a[href^="/session/"]:not(.takt-pin-link) .min-w-0.flex-1 > .flex.items-center > span.ml-auto{opacity:1 !important;min-width:30px;margin-left:auto !important;text-align:right;font-size:11px !important;line-height:20px;color:hsl(var(--muted-foreground)) !important;font-weight:400 !important;font-variant-numeric:tabular-nums;white-space:nowrap;}',
      'a[href^="/session/"]:not(.takt-pin-link) .min-w-0{height:auto !important;max-height:none !important;overflow:hidden !important;}',
      'a[href^="/session/"]:not(.takt-pin-link) .truncate{font-size:13px !important;line-height:20px !important;font-weight:400 !important;}',
      'div:hover > a[href^="/session/"]:not(.takt-session-current){background:rgba(255,255,255,.06) !important;}',
      'a.takt-session-current,a[href^="/session/"][class*="bg-primary/5"]{background:hsl(var(--primary) / .2) !important;box-shadow:inset 3px 0 0 hsl(var(--primary)) !important;border-radius:6px !important;}',
      'a.takt-session-current .truncate,a[href^="/session/"][class*="bg-primary/5"] .truncate{color:hsl(var(--foreground)) !important;font-weight:600 !important;}',
      '#takt-pin-zone a[href^="/session/"]:not(.takt-session-current){background:transparent !important;box-shadow:none !important;}',
      '#takt-pin-zone a[href^="/session/"]:not(.takt-session-current) .truncate{font-weight:400 !important;}',
      'a[href^="/session/"]:not(.takt-pin-link) .min-w-0.flex-1>.mt-0\\.5{display:none !important;}',
      '.takt-session-tree{margin:2px 0 2px 20px !important;padding-left:10px !important;border-left:1px solid rgba(255,255,255,.32) !important;}',
      '.takt-conv-list{border-left-width:0 !important;border-left-color:transparent !important;margin-left:0 !important;}',
      '.takt-pin-mark{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;margin-right:6px;color:hsl(var(--primary));flex:0 0 auto;}',
      '.takt-pin-mark svg{width:14px;height:14px;display:block;fill:hsl(var(--primary) / .15);stroke:currentColor;}',
      '.takt-session-row > a[href^="/session/"] > div.absolute.left-0{left:22px !important;top:15px !important;transform:none !important;z-index:2;}',
      '#takt-pin-zone a[href^="/session/"] > div.absolute.left-0{display:none !important;}',
      '#takt-pin-zone .takt-row-actions{display:none !important;}',
      '#takt-pin-zone .takt-pin-mark{cursor:pointer;}',
      '.takt-session-row{position:relative;}',
      '.takt-collab-chip{flex:0 0 auto;max-width:64px;padding:0 6px;height:18px;line-height:18px;border-radius:9px;font-size:10.5px;font-weight:600 !important;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.takt-session-row:hover .takt-collab-chip,.takt-session-row:focus-within .takt-collab-chip{opacity:0;}',
      '.takt-collab-working{background:rgba(245,193,108,.16);color:#f5c16c;}',
      '.takt-collab-working::before{content:"";display:inline-block;width:6px;height:6px;margin-right:4px;border-radius:50%;background:currentColor;vertical-align:1px;animation:takt-collab-pulse 1.4s ease-in-out infinite;}',
      '.takt-collab-delivered{background:rgba(74,222,128,.16);color:#4ade80;}',
      '.takt-collab-failed{background:rgba(248,113,113,.18);color:#f87171;}',
      '.takt-collab-stale{background:rgba(251,146,60,.16);color:#fb923c;}',
      '.takt-collab-woken{background:rgba(147,197,253,.14);color:#93c5fd;}',
      '@keyframes takt-collab-pulse{0%,100%{opacity:1}50%{opacity:.3}}',
      '.takt-row-actions{opacity:0 !important;pointer-events:none !important;z-index:3;}',
      '.takt-session-row:hover>.takt-row-actions,.takt-session-row:focus-within>.takt-row-actions{opacity:1 !important;pointer-events:auto !important;background:linear-gradient(90deg,rgba(23,23,23,0) 0,rgba(23,23,23,.96) 18px) !important;padding-left:20px !important;margin-left:-20px !important;}',
      '.group .text-xs.text-muted-foreground{display:none !important;}',
      '.group>button.w-full{padding:2px 6px !important;min-height:28px !important;height:auto !important;}',
      '.takt-session-row:hover > a[href^="/session/"]:not(.takt-session-current){background:rgba(255,255,255,.06) !important;}',
      '.takt-session-row:hover > a[href^="/session/"] .truncate,.takt-session-row:focus-within > a[href^="/session/"] .truncate{-webkit-mask-image:linear-gradient(to right,#000 0,#000 calc(100% - 48px),transparent 100%);mask-image:linear-gradient(to right,#000 0,#000 calc(100% - 48px),transparent 100%);}',
      'a[href^="/session/"] + div[class*="absolute"]{right:42px !important;gap:2px !important;}',
      'a[href^="/session/"] + div[class*="absolute"] button{width:1.5rem !important;height:1.5rem !important;border-radius:5px !important;}',
      'a[href^="/session/"] + div[class*="absolute"] button:not([aria-pressed="true"]){color:inherit !important;opacity:.88 !important;}',
      'a[href^="/session/"] + div[class*="absolute"] button:hover{background:rgba(255,255,255,.14) !important;opacity:1 !important;}',
      '.takt-new-session-source{display:none !important;}',
      '.takt-project-plus{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin:0;padding:0;border:0;border-radius:4px;background:transparent;color:inherit;font-size:16px;line-height:1;cursor:pointer;opacity:0;flex:0 0 auto;}',
      '.group:hover .takt-project-plus,.takt-project-plus:focus{opacity:1;}',
      '.takt-project-plus:hover{background:rgba(255,255,255,.14);}',
      '#takt-pin-zone{margin:2px 4px 8px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,.08);}',
      '.takt-pin-label{height:22px;padding:0 8px;font-size:11px;line-height:22px;font-weight:600;opacity:.62;}',
      '.takt-pin-row{display:flex;align-items:center;min-height:28px;border-radius:6px;}',
      '.takt-pin-row:hover{background:rgba(255,255,255,.06);}',
      '.takt-pin-row:hover .takt-pin-unpin{opacity:1;pointer-events:auto;}',
      'a.takt-pin-link{flex:1;min-width:0;padding:0 8px;overflow:hidden;color:inherit;text-decoration:none;font-size:13px;line-height:28px;white-space:nowrap;text-overflow:ellipsis;}',
      '.takt-pin-row:has(a.takt-session-current){background:transparent;box-shadow:none;}',
      '.takt-pin-unpin{opacity:0;pointer-events:none;width:22px;height:22px;margin-right:4px;border:0;border-radius:4px;background:transparent;color:inherit;cursor:pointer;}',
      '#takt-settings-extra{margin:12px 16px 20px;padding-top:12px;border-top:1px solid rgba(128,128,128,.35);display:flex;flex-direction:column;gap:6px;}',
      '#takt-settings-extra .takt-settings-label{font-size:12px;opacity:.7;margin:0 0 4px;}',
      '#takt-settings-extra a{display:block;padding:8px 10px;border-radius:8px;color:inherit;text-decoration:none;}',
      '#takt-settings-extra a:hover{background:rgba(128,128,128,.16);}'
    ].join('');
    document.head.appendChild(style);
  }

  function rememberFooterLink(el) {
    var text = String(el.textContent || '').trim();
    var label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
    var href = el.getAttribute('href') || '';
    if (!href) return;
    if (text === '报告问题' || label === '报告问题' || text === 'Report Issue' || label === 'Report Issue') {
      savedFooterLinks.report = href;
    }
    if (text === '加入社区' || label === '加入社区' || text === 'Join Community' || label === 'Join Community') {
      savedFooterLinks.community = href;
    }
  }

  function hideFooterExtras() {
    var nodes = document.querySelectorAll('a, button');
    var i;
    for (i = 0; i < nodes.length; i += 1) {
      var el = nodes[i];
      if (el.closest && el.closest('#takt-settings-extra')) continue;
      var text = String(el.textContent || '').trim();
      var label = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      if (!footerActionHidden(text, label)) continue;
      rememberFooterLink(el);
      var row = el.parentElement && el.parentElement.childElementCount === 1 ? el.parentElement : el;
      if (row.getAttribute('data-takt-footer-hidden') === '1') continue;
      row.setAttribute('data-takt-footer-hidden', '1');
      row.style.display = 'none';
    }
  }

  function findExactText(value) {
    var nodes = document.querySelectorAll('button, a, span, div');
    var i;
    for (i = 0; i < nodes.length; i += 1) {
      var text = String(nodes[i].textContent || '').trim();
      if (text === value) return nodes[i];
    }
    return null;
  }

  function findSettingsPanel() {
    var seed = findExactText('外观') || findExactText('Appearance');
    if (!seed) return null;
    var best = null;
    var node = seed;
    while (node && node !== document.body) {
      var text = node.textContent || '';
      var hasBoth = (text.indexOf('外观') >= 0 || text.indexOf('Appearance') >= 0)
        && (text.indexOf('账户') >= 0 || text.indexOf('Account') >= 0);
      if (hasBoth && !(node.querySelector && node.querySelector('a[href^="/session/"]'))) best = node;
      node = node.parentElement;
    }
    return best;
  }

  function ensureSettingsLinks() {
    var panel = findSettingsPanel();
    if (!panel || panel.querySelector('#takt-settings-extra')) return;
    var box = document.createElement('section');
    box.id = 'takt-settings-extra';
    var label = document.createElement('p');
    label.className = 'takt-settings-label';
    label.textContent = '更多';
    var report = document.createElement('a');
    report.href = savedFooterLinks.report;
    report.target = '_blank';
    report.rel = 'noopener noreferrer';
    report.textContent = '报告问题';
    var community = document.createElement('a');
    community.href = savedFooterLinks.community;
    community.target = '_blank';
    community.rel = 'noopener noreferrer';
    community.textContent = '加入社区';
    box.appendChild(label);
    box.appendChild(report);
    box.appendChild(community);
    panel.appendChild(box);
  }

  function rowIsSession(child) {
    if (!child || child.nodeType !== 1 || !child.querySelector) return false;
    if (child.classList && child.classList.contains('takt-tree-label')) return false;
    if (child.matches && child.matches('a[href^="/session/"]')) return true;
    return child.querySelectorAll('a[href^="/session/"]').length === 1;
  }

  function rowLink(child) {
    if (child.matches && child.matches('a[href^="/session/"]')) return child;
    return child.querySelector('a[href^="/session/"]');
  }

  function rowPinned(child) {
    return !!child.querySelector('button[aria-pressed="true"]');
  }

  function rowProject(child) {
    if (child.hasAttribute && child.hasAttribute('data-takt-project')) {
      return child.getAttribute('data-takt-project') || '';
    }
    var name = '';
    var lines = String(child.innerText || '').split(/\n/);
    var i;
    for (i = 1; i < lines.length; i += 1) {
      var cut = lines[i].trim().split('·');
      if (cut.length >= 2 && cut[0].trim()) { name = cut[0].trim(); break; }
    }
    if (child.setAttribute) child.setAttribute('data-takt-project', name);
    return name;
  }

  function arrangeSessionRows(rows) {
    var pins = [];
    var groups = [];
    var seen = {};
    var i;
    for (i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      if (row.pinned) { pins.push(row); continue; }
      var name = row.project || '';
      if (!name) {
        var last = groups[groups.length - 1];
        if (!last || last.name) groups.push({ name: '', rows: [row] });
        else last.rows.push(row);
        continue;
      }
      if (seen[name] == null) {
        seen[name] = groups.length;
        groups.push({ name: name, rows: [] });
      }
      groups[seen[name]].rows.push(row);
    }
    return { pins: pins, groups: groups };
  }

  function treeSignature(plan) {
    var parts = [];
    var i;
    for (i = 0; i < plan.pins.length; i += 1) parts.push('p:' + plan.pins[i].id);
    for (i = 0; i < plan.groups.length; i += 1) {
      var group = plan.groups[i];
      parts.push('g:' + group.name);
      var n;
      for (n = 0; n < group.rows.length; n += 1) parts.push('r:' + group.rows[n].id);
    }
    return parts.join('|');
  }

  function collectSessionRows(container) {
    var out = [];
    var kids = container.children;
    var i;
    for (i = 0; i < kids.length; i += 1) {
      if (!rowIsSession(kids[i])) continue;
      var link = rowLink(kids[i]);
      out.push({
        el: kids[i],
        id: sessionIdFromPath((link && link.getAttribute('href')) || ''),
        pinned: rowPinned(kids[i]),
        project: rowProject(kids[i])
      });
    }
    return out;
  }

  function makeTreeLabel(text, kind) {
    var div = document.createElement('div');
    div.className = 'takt-tree-label takt-tree-label-' + kind;
    div.textContent = text;
    return div;
  }

  function tagSessionRows(rows) {
    var i;
    for (i = 0; i < rows.length; i += 1) {
      rows[i].el.classList.add('takt-tree-child');
      if (rows[i].pinned) rows[i].el.classList.add('takt-tree-pin');
      else rows[i].el.classList.remove('takt-tree-pin');
    }
  }

  function applySessionTree(container) {
    var rows = collectSessionRows(container);
    if (!rows.length) return;
    var plan = arrangeSessionRows(rows);
    var sig = treeSignature(plan);
    var need = (plan.pins.length ? 1 : 0);
    var i;
    for (i = 0; i < plan.groups.length; i += 1) if (plan.groups[i].name) need += 1;
    var labels = container.querySelectorAll(':scope > .takt-tree-label');
    if (container.getAttribute('data-takt-order') === sig && labels.length === need) {
      tagSessionRows(rows);
      return;
    }
    for (i = labels.length - 1; i >= 0; i -= 1) labels[i].parentElement.removeChild(labels[i]);
    var marker = document.createComment('takt-tree');
    container.insertBefore(marker, rows[0].el);
    if (plan.pins.length) container.insertBefore(makeTreeLabel('置顶', 'pin'), marker);
    for (i = 0; i < plan.pins.length; i += 1) {
      plan.pins[i].el.classList.add('takt-tree-child', 'takt-tree-pin');
      container.insertBefore(plan.pins[i].el, marker);
    }
    for (i = 0; i < plan.groups.length; i += 1) {
      var group = plan.groups[i];
      if (group.name) container.insertBefore(makeTreeLabel(group.name, 'project'), marker);
      var n;
      for (n = 0; n < group.rows.length; n += 1) {
        group.rows[n].el.classList.add('takt-tree-child');
        group.rows[n].el.classList.remove('takt-tree-pin');
        container.insertBefore(group.rows[n].el, marker);
      }
    }
    if (marker.parentNode) marker.parentNode.removeChild(marker);
    container.setAttribute('data-takt-order', sig);
  }

  function ownsSeveralLists(el) {
    var count = 0;
    var kids = el.children || [];
    var i;
    for (i = 0; i < kids.length; i += 1) {
      if (kids[i].querySelectorAll && kids[i].querySelectorAll('a[href^="/session/"]').length >= 2) count += 1;
    }
    return count >= 2;
  }

  function sessionListOf(link) {
    var node = link.parentElement;
    while (node && node.parentElement && node.parentElement !== document.body) {
      var parent = node.parentElement;
      if (ownsSeveralLists(parent)) break;
      var parentCount = parent.querySelectorAll('a[href^="/session/"]').length;
      var nodeCount = node.querySelectorAll ? node.querySelectorAll('a[href^="/session/"]').length : 0;
      if (parentCount > nodeCount) { node = parent; continue; }
      break;
    }
    return node;
  }

  function arrangeSessionTrees() {
    var links = document.querySelectorAll('a[href^="/session/"]');
    var seen = [];
    var i;
    for (i = 0; i < links.length; i += 1) {
      var list = sessionListOf(links[i]);
      if (!list || seen.indexOf(list) >= 0) continue;
      seen.push(list);
      applySessionTree(list);
    }
  }

  var pinState = { at: 0, sessions: null, pending: false, domKey: '', loaded: false, gen: 0 };
  var pinBook = {};
  var PIN_BOOK_KEY = 'takt-pin-book';

  function loadPinBook() {
    try {
      var raw = sessionStorage.getItem(PIN_BOOK_KEY);
      var data = raw ? JSON.parse(raw) : null;
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      pinBook = data;
    } catch (e) {}
  }

  function savePinBook() {
    try { sessionStorage.setItem(PIN_BOOK_KEY, JSON.stringify(pinBook)); } catch (e) {}
  }

  function apiHeaders(json) {
    var headers = { Accept: 'application/json' };
    if (json) headers['Content-Type'] = 'application/json';
    try {
      var token = window.localStorage && localStorage.getItem('auth-token');
      if (token) headers.Authorization = 'Bearer ' + token;
    } catch (e) {}
    return headers;
  }

  loadPinBook();

  function isConversationPane() {
    var inputs = document.querySelectorAll('input[placeholder]');
    var i;
    for (i = 0; i < inputs.length; i += 1) {
      var ph = inputs[i].getAttribute('placeholder') || '';
      if (ph.indexOf('搜索对话') >= 0 || ph.indexOf('Search conversations') >= 0) return true;
    }
    return false;
  }

  function sidebarScroller() {
    var seed = document.querySelector('.group') || document.querySelector('a[href^="/session/"]');
    var node = seed && seed.parentElement;
    while (node && node !== document.body) {
      var cls = String(node.className || '');
      if (cls.indexOf('overflow-y-auto') >= 0) return node;
      node = node.parentElement;
    }
    return document.querySelector('div.overflow-y-auto.overscroll-contain');
  }

  function projectListRoot() {
    var groups = document.querySelectorAll('.group');
    if (!groups.length) return sidebarScroller();
    var block = groups[0].parentElement;
    var list = block && block.parentElement;
    if (!list || list === document.body) return sidebarScroller();
    return list;
  }

  function sessionRowOf(link) {
    var parent = link.parentElement;
    if (!parent) return link;
    if (parent.closest && parent.closest('#takt-pin-zone')) return parent;
    var count = parent.querySelectorAll ? parent.querySelectorAll('a[href^="/session/"]').length : 0;
    return count === 1 ? parent : link;
  }

  function isProjectActionTitle(title) {
    return title.indexOf('重命名') >= 0 || title.indexOf('Rename') >= 0
      || title.indexOf('移除项目') >= 0 || title.indexOf('Remove project') >= 0;
  }

  function projectBlock(cluster) {
    var group = cluster.closest && cluster.closest('.group');
    if (group && group.parentElement) return group.parentElement;
    var button = cluster.closest && cluster.closest('button');
    return (button && button.parentElement) || cluster.parentElement;
  }

  function newSessionButtonIn(root) {
    if (!root || !root.querySelectorAll) return null;
    var buttons = root.querySelectorAll('button');
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      if (buttons[i].classList.contains('takt-project-plus')) continue;
      if (isNewSessionLabel(buttons[i].textContent)) return buttons[i];
    }
    return null;
  }

  function hideNewSessionBars() {
    var buttons = document.querySelectorAll('button');
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      if (btn.classList.contains('takt-project-plus')) continue;
      if (!isNewSessionLabel(btn.textContent)) continue;
      var hide = btn.parentElement && btn.parentElement.childElementCount === 1 ? btn.parentElement : btn;
      hide.classList.add('takt-new-session-source');
    }
  }

  function hideSelectBars() {
    var buttons = document.querySelectorAll('button');
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      var btn = buttons[i];
      if (btn.closest && (btn.closest('a[href^="/session/"]') || btn.closest('#takt-settings-extra'))) continue;
      if (!isSelectLabel(btn.textContent)) continue;
      var node = btn;
      var guard = 0;
      while (node.parentElement && guard < 4) {
        var parent = node.parentElement;
        if (parent.querySelector && parent.querySelector('a[href^="/session/"]')) break;
        if (parent.childElementCount !== 1) break;
        node = parent;
        guard += 1;
      }
      node.classList.add('takt-new-session-source');
    }
  }

  function projectNameFrom(root) {
    var title = root && root.querySelector ? root.querySelector('.truncate') : null;
    return title ? String(title.textContent || '').trim() : '';
  }

  function headerButton(cluster) {
    var node = cluster;
    while (node && node.tagName !== 'BUTTON') node = node.parentElement;
    return node && node.tagName === 'BUTTON' ? node : null;
  }

  function openNewSession(cluster) {
    var root = projectBlock(cluster);
    var btn = newSessionButtonIn(root);
    if (btn) {
      if (root) root.removeAttribute('data-takt-arm-new');
      btn.click();
      return;
    }
    if (root) root.setAttribute('data-takt-arm-new', '1');
    var header = headerButton(cluster);
    if (header) header.click();
  }

  function ensureProjectPlus(cluster) {
    var plus = cluster.querySelector('.takt-project-plus');
    if (!plus) {
      plus = document.createElement('div');
      plus.className = 'takt-project-plus';
      plus.setAttribute('role', 'button');
      plus.tabIndex = 0;
      plus.textContent = '+';
      var chevron = cluster.lastElementChild;
      if (chevron && chevron.getAttribute && chevron.getAttribute('title')) cluster.appendChild(plus);
      else cluster.insertBefore(plus, chevron);
    }
    var root = projectBlock(cluster);
    var name = projectNameFrom(root);
    plus.title = name ? ('在「' + name + '」新建会话') : '新建会话';
    plus.setAttribute('aria-label', plus.title);
    plus.onmousedown = function (ev) {
      ev.stopPropagation();
    };
    plus.onclick = function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openNewSession(cluster);
    };
  }

  function consumeArmedNewSession() {
    var roots = document.querySelectorAll('[data-takt-arm-new="1"]');
    var i;
    for (i = 0; i < roots.length; i += 1) {
      var btn = newSessionButtonIn(roots[i]);
      if (!btn) continue;
      roots[i].removeAttribute('data-takt-arm-new');
      btn.click();
    }
  }

  function dockNewSessionButtons() {
    var titled = document.querySelectorAll('[title]');
    var seen = [];
    var i;
    for (i = 0; i < titled.length; i += 1) {
      var title = titled[i].getAttribute('title') || '';
      if (!isProjectActionTitle(title)) continue;
      var cluster = titled[i].parentElement;
      if (!cluster || seen.indexOf(cluster) >= 0) continue;
      seen.push(cluster);
      ensureProjectPlus(cluster);
    }
    hideNewSessionBars();
    hideSelectBars();
    consumeArmedNewSession();
  }

  function pinSessionId(session) {
    return String((session && (session.sessionId || session.id)) || '');
  }

  function pinSessionTitle(session) {
    var raw = session.sessionTitle || session.summary || session.title || session.name || '';
    var next = '';
    try { next = sessionTitleFrom(String(raw)); } catch (e) { next = ''; }
    return next || raw || '未命名会话';
  }

  function domPinKey() {
    var buttons = document.querySelectorAll('button[aria-pressed="true"]');
    var ids = [];
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      if (buttons[i].closest && buttons[i].closest('#takt-pin-zone')) continue;
      var row = buttons[i].closest ? buttons[i].closest('a[href^="/session/"]') : null;
      if (!row && buttons[i].parentElement) {
        var parent = buttons[i].parentElement;
        row = parent.querySelector ? parent.querySelector('a[href^="/session/"]') : null;
        if (!row && parent.parentElement && parent.parentElement.querySelector) {
          row = parent.parentElement.querySelector('a[href^="/session/"]');
        }
      }
      var id = row ? sessionIdFromPath((row.getAttribute('href') || '').split('?')[0]) : '';
      if (id) ids.push(id);
    }
    ids.sort();
    return ids.join('|');
  }

  function pinMark() {
    var span = document.createElement('span');
    span.className = 'takt-pin-mark';
    span.title = '置顶';
    span.setAttribute('data-takt-pin-icon', 'pin');
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    var paths = [
      'M12 17v5',
      'M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z'
    ];
    var i;
    for (i = 0; i < paths.length; i += 1) {
      var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', paths[i]);
      svg.appendChild(path);
    }
    span.appendChild(svg);
    return span;
  }

  function ensurePinMark(link) {
    if (!link || !link.querySelector) return;
    var old = link.querySelector('.takt-pin-mark');
    if (old && old.getAttribute('data-takt-pin-icon') === 'pin') return;
    var mark = pinMark();
    if (old) link.replaceChild(mark, old);
    else link.insertBefore(mark, link.firstChild);
  }

  function collectPinnedRows() {
    var buttons = document.querySelectorAll('button[aria-pressed="true"]');
    var out = [];
    var seen = {};
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      if (buttons[i].closest && (buttons[i].closest('#takt-pin-zone') || buttons[i].closest('.takt-pin-clone'))) continue;
      var parent = buttons[i].parentElement;
      var link = null;
      if (parent && parent.parentElement) link = parent.parentElement.querySelector('a[href^="/session/"]');
      if (!link && parent) link = parent.querySelector('a[href^="/session/"]');
      if (!link || (link.closest && link.closest('#takt-pin-zone'))) continue;
      var id = sessionIdFromPath((link.getAttribute('href') || '').split('?')[0]);
      if (!id || seen[id]) continue;
      seen[id] = 1;
      var titleEl = link.querySelector('.truncate');
      out.push({
        id: id,
        title: (titleEl && titleEl.textContent) || '',
        sourceRow: sessionRowOf(link)
      });
    }
    return out;
  }

  function pinsFromDom() {
    var buttons = document.querySelectorAll('button[aria-pressed="true"]');
    var out = [];
    var seen = {};
    var i;
    for (i = 0; i < buttons.length; i += 1) {
      if (buttons[i].closest && buttons[i].closest('#takt-pin-zone')) continue;
      var parent = buttons[i].parentElement;
      var link = null;
      if (parent && parent.parentElement) link = parent.parentElement.querySelector('a[href^="/session/"]');
      if (!link && parent) link = parent.querySelector('a[href^="/session/"]');
      if (!link) continue;
      var id = sessionIdFromPath((link.getAttribute('href') || '').split('?')[0]);
      if (!id || seen[id]) continue;
      seen[id] = 1;
      var titleEl = link.querySelector('.truncate');
      out.push({ sessionId: id, sessionTitle: (titleEl && titleEl.textContent) || '' });
    }
    return out;
  }

  function showInlinePins() {
    var hidden = document.querySelectorAll('.takt-pin-inline-hidden');
    var i;
    for (i = 0; i < hidden.length; i += 1) hidden[i].classList.remove('takt-pin-inline-hidden');
  }

  function bindUnpin(node, id) {
    if (!node || node.getAttribute('data-takt-unpin') === '1') return;
    node.setAttribute('data-takt-unpin', '1');
    node.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      unpinSession(id);
    });
  }

  function reactProps(el) {
    if (!el) return null;
    var keys = Object.keys(el);
    var i;
    for (i = 0; i < keys.length; i += 1) {
      if (keys[i].indexOf('__reactProps') === 0) return el[keys[i]];
    }
    return null;
  }

  function originalSessionLink(id) {
    var links = document.querySelectorAll('a[href^="/session/"]');
    var i;
    for (i = 0; i < links.length; i += 1) {
      if (links[i].closest && links[i].closest('#takt-pin-zone')) continue;
      if (links[i].classList.contains('takt-pin-link')) continue;
      var href = (links[i].getAttribute('href') || '').split('?')[0];
      if (sessionIdFromPath(href) === id) return links[i];
    }
    return null;
  }

  function spaGo(path) {
    if (!path || window.location.pathname === path) return;
    var state = window.history.state;
    window.history.pushState(state, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: state }));
  }

  function openSession(id, ev) {
    if (ev && (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button)) return;
    if (ev) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    var link = originalSessionLink(id);
    var props = reactProps(link);
    if (props && typeof props.onClick === 'function') {
      try {
        props.onClick({
          preventDefault: function () {},
          stopPropagation: function () {},
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          detail: 1,
          button: 0,
          type: 'click',
          target: link,
          currentTarget: link
        });
        return;
      } catch (e) {}
    }
    spaGo('/session/' + encodeURIComponent(id));
  }

  function bindOpenSession(link, id) {
    if (!link || link.getAttribute('data-takt-open') === '1') return;
    link.setAttribute('data-takt-open', '1');
    link.addEventListener('click', function (ev) {
      var target = ev.target;
      if (target && target.closest && target.closest('.takt-pin-mark,[data-takt-unpin]')) return;
      openSession(id, ev);
    });
  }

  function decoratePinnedClone(row, id) {
    row.classList.add('takt-pin-clone');
    var cloned = row.querySelector ? row.querySelector('a[href^="/session/"]') : null;
    if (!cloned && row.matches && row.matches('a[href^="/session/"]')) cloned = row;
    ensurePinMark(cloned);
    bindOpenSession(cloned, id);
    var mark = cloned && cloned.querySelector ? cloned.querySelector('.takt-pin-mark') : null;
    if (mark) {
      mark.title = '取消置顶';
      bindUnpin(mark, id);
    }
    var pinBtn = row.querySelector ? row.querySelector('button[aria-pressed="true"]') : null;
    if (pinBtn) bindUnpin(pinBtn, id);
    return row;
  }

  function rowFromHtml(id, html) {
    if (!html || String(html).indexOf('/session/') < 0) return null;
    var holder = document.createElement('div');
    holder.innerHTML = html;
    var row = holder.firstElementChild;
    if (!row) return null;
    return decoratePinnedClone(row, id);
  }

  function unpinSession(id) {
    var links = document.querySelectorAll('a[href^="/session/"]');
    var i;
    var clicked = false;
    if (pinBook[id]) delete pinBook[id];
    savePinBook();
    if (Array.isArray(pinState.sessions)) {
      pinState.sessions = pinState.sessions.filter(function (session) { return pinSessionId(session) !== id; });
    }
    pinState.at = 0;
    pinState.gen += 1;
    pinState.pending = false;
    for (i = 0; i < links.length; i += 1) {
      if (links[i].closest && links[i].closest('#takt-pin-zone')) continue;
      var href = (links[i].getAttribute('href') || '').split('?')[0];
      if (sessionIdFromPath(href) !== id) continue;
      var row = sessionRowOf(links[i]);
      var btn = row && row.querySelector ? row.querySelector('button[aria-pressed="true"]') : null;
      if (btn) { clicked = true; btn.click(); break; }
    }
    var root = projectListRoot();
    if (root && !isConversationPane() && !document.querySelector('[data-testid="pinned-sessions-section"]')) {
      renderPinZone(root, residentRows());
    }
    if (clicked) return;
    fetch('/api/providers/sessions/' + encodeURIComponent(id) + '/pin', {
      method: 'PUT',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: apiHeaders(true),
      body: JSON.stringify({ isPinned: false })
    }).catch(function () {});
  }

  function plainPinRow(id, title) {
    var row = document.createElement('div');
    row.className = 'takt-pin-row';
    var link = document.createElement('a');
    link.className = 'takt-pin-link';
    link.href = '/session/' + encodeURIComponent(id);
    ensurePinMark(link);
    var mark = link.querySelector('.takt-pin-mark');
    if (mark) {
      mark.title = '取消置顶';
      bindUnpin(mark, id);
    }
    bindOpenSession(link, id);
    link.appendChild(document.createTextNode(title || '未命名会话'));
    link.title = title || '未命名会话';
    row.appendChild(link);
    return row;
  }

  function pinZoneSig(rows) {
    var parts = [];
    var i;
    for (i = 0; i < rows.length; i += 1) {
      if (!rows[i].id) continue;
      parts.push(rows[i].id + ':' + (rows[i].title || '') + (rows[i].sourceRow ? '*' : rows[i].html ? '+' : ''));
    }
    return parts.join('|');
  }

  function renderPinZone(scroller, rows) {
    var sig = pinZoneSig(rows);
    var zone = document.getElementById('takt-pin-zone');
    if (!sig) {
      if (zone && zone.parentElement) zone.parentElement.removeChild(zone);
      return;
    }
    if (!zone) {
      zone = document.createElement('div');
      zone.id = 'takt-pin-zone';
    }
    if (zone.parentElement !== scroller || scroller.firstChild !== zone) {
      scroller.insertBefore(zone, scroller.firstChild);
    }
    if (zone.getAttribute('data-takt-pins') !== sig) {
      while (zone.firstChild) zone.removeChild(zone.firstChild);
      var label = document.createElement('div');
      label.className = 'takt-pin-label';
      label.textContent = '置顶';
      zone.appendChild(label);
      var i;
      for (i = 0; i < rows.length; i += 1) {
        var item = rows[i];
        if (!item.id) continue;
        var row;
        if (item.sourceRow) {
          row = decoratePinnedClone(item.sourceRow.cloneNode(true), item.id);
        } else if (item.html) {
          row = rowFromHtml(item.id, item.html) || plainPinRow(item.id, item.title);
        } else {
          row = plainPinRow(item.id, item.title);
        }
        zone.appendChild(row);
      }
      zone.setAttribute('data-takt-pins', sig);
    }
  }

  function decorateNativePins() {
    var section = document.querySelector('[data-testid="pinned-sessions-section"]');
    if (!section) return;
    if (!section.querySelector('.takt-pin-label')) {
      var label = document.createElement('div');
      label.className = 'takt-pin-label';
      label.textContent = '置顶';
      section.insertBefore(label, section.firstChild);
    }
    var links = section.querySelectorAll('a[href^="/session/"]');
    var i;
    for (i = 0; i < links.length; i += 1) ensurePinMark(links[i]);
  }

  function mergePinRows(domRows, extra) {
    var merged = domRows.slice();
    var seen = {};
    var i;
    for (i = 0; i < merged.length; i += 1) seen[merged[i].id] = 1;
    for (i = 0; i < extra.length; i += 1) {
      if (!extra[i].id || seen[extra[i].id]) continue;
      seen[extra[i].id] = 1;
      merged.push(extra[i]);
    }
    return merged;
  }

  function rememberDomPins(rows) {
    var dirty = false;
    var i;
    for (i = 0; i < rows.length; i += 1) {
      var item = rows[i];
      if (!item.id) continue;
      var prev = pinBook[item.id] || {};
      var html = '';
      try { html = item.sourceRow && item.sourceRow.outerHTML ? item.sourceRow.outerHTML : ''; } catch (e) { html = ''; }
      var title = item.title || prev.title || '';
      var nextHtml = html || prev.html || '';
      if (prev.title !== title || prev.html !== nextHtml) {
        pinBook[item.id] = { id: item.id, title: title, html: nextHtml };
        dirty = true;
      }
    }
    return dirty;
  }

  function forgetUnpinnedVisible() {
    var links = document.querySelectorAll('a[href^="/session/"]');
    var dirty = false;
    var i;
    for (i = 0; i < links.length; i += 1) {
      if (links[i].closest && links[i].closest('#takt-pin-zone')) continue;
      var id = sessionIdFromPath((links[i].getAttribute('href') || '').split('?')[0]);
      if (!id || !pinBook[id]) continue;
      var row = sessionRowOf(links[i]);
      var pinBtn = row && row.querySelector ? row.querySelector('button[aria-pressed]') : null;
      if (pinBtn && pinBtn.getAttribute('aria-pressed') !== 'true') {
        delete pinBook[id];
        dirty = true;
      }
    }
    return dirty;
  }

  function bookRows() {
    var out = [];
    var id;
    for (id in pinBook) {
      if (!Object.prototype.hasOwnProperty.call(pinBook, id)) continue;
      var item = pinBook[id];
      if (!item || !item.id) continue;
      out.push({ id: item.id, title: item.title || '', sourceRow: null, html: item.html || '' });
    }
    return out;
  }

  function residentRows() {
    var domRows = collectPinnedRows();
    if (rememberDomPins(domRows) || forgetUnpinnedVisible()) savePinBook();
    return mergePinRows(domRows, bookRows());
  }

  function applyApiSessions(sessions) {
    var next = {};
    var i;
    for (i = 0; i < sessions.length; i += 1) {
      var id = pinSessionId(sessions[i]);
      if (!id) continue;
      var prev = pinBook[id] || {};
      next[id] = { id: id, title: prev.title || pinSessionTitle(sessions[i]) || '', html: prev.html || '' };
    }
    pinBook = next;
    savePinBook();
    pinState.sessions = sessions;
    pinState.loaded = true;
  }

  function syncPinZone() {
    showInlinePins();
    if (isConversationPane() || document.querySelector('[data-testid="pinned-sessions-section"]')) {
      var old = document.getElementById('takt-pin-zone');
      if (old && old.parentElement) old.parentElement.removeChild(old);
      decorateNativePins();
      return;
    }
    var rows = residentRows();
    var root = projectListRoot();
    if (root && (rows.length || pinState.loaded)) renderPinZone(root, rows);
    var key = domPinKey();
    var now = Date.now();
    var wait = pinState.loaded ? 8000 : 2000;
    if (pinState.pending || (pinState.at && pinState.domKey === key && now - pinState.at < wait)) return;
    var gen = pinState.gen;
    pinState.pending = true;
    fetch('/api/providers/sessions/pinned', { credentials: 'same-origin', cache: 'no-store', headers: apiHeaders(false) })
      .then(function (res) { return res.ok ? res.json() : null; })
      .then(function (data) {
        if (gen !== pinState.gen) return;
        pinState.pending = false;
        pinState.at = Date.now();
        pinState.domKey = key;
        var sessions = null;
        if (Array.isArray(data)) sessions = data;
        else if (data && data.data && Array.isArray(data.data.sessions)) sessions = data.data.sessions;
        else if (data && Array.isArray(data.sessions)) sessions = data.sessions;
        if (!Array.isArray(sessions) || isConversationPane()) return;
        applyApiSessions(sessions);
        var box = projectListRoot();
        if (box) renderPinZone(box, residentRows());
      })
      .catch(function () {
        if (gen === pinState.gen) pinState.pending = false;
      });
  }

  function markCurrentSession() {
    var id = sessionIdFromPath(location.pathname);
    var links = document.querySelectorAll('a[href^="/session/"]');
    var i;
    for (i = 0; i < links.length; i += 1) {
      var href = links[i].getAttribute('href') || '';
      var on = !!id && sessionIdFromPath(href.split('?')[0]) === id;
      if (links[i].classList.contains('takt-session-current') !== on) {
        links[i].classList.toggle('takt-session-current', on);
      }
    }
  }

  function sessionLinkLostMark(el) {
    if (!el || el.nodeType !== 1 || el.tagName !== 'A') return false;
    var href = el.getAttribute('href') || '';
    if (href.indexOf('/session/') !== 0) return false;
    var id = sessionIdFromPath(href.split('?')[0]);
    var on = !!id && id === sessionIdFromPath(location.pathname);
    if (el.classList.contains('takt-session-current') !== on) return true;
    return !!collabFor(id) !== el.classList.contains('takt-has-collab');
  }

  function markCurrentProject() {
    var id = sessionIdFromPath(location.pathname);
    var prev = document.querySelectorAll('.takt-project-current');
    var link = null;
    if (id) {
      var links = document.querySelectorAll('a[href^="/session/"]');
      var i;
      for (i = 0; i < links.length; i += 1) {
        var href = links[i].getAttribute('href') || '';
        if (sessionIdFromPath(href.split('?')[0]) === id) { link = links[i]; break; }
      }
    }
    var header = projectHeaderFrom(link);
    if (!header && prev.length === 0) return;
    if (header && prev.length === 1 && prev[0] === header) return;
    var n;
    for (n = 0; n < prev.length; n += 1) prev[n].classList.remove('takt-project-current');
    if (header) header.classList.add('takt-project-current');
  }

  function markSessionTree() {
    if (isConversationPane()) {
      var lines = document.querySelectorAll('.takt-session-tree, [class*="border-l"]');
      var p;
      for (p = 0; p < lines.length; p += 1) {
        if (!lines[p].classList.contains('takt-session-tree') && !(lines[p].querySelector && lines[p].querySelector('a[href^="/session/"]'))) continue;
        lines[p].classList.remove('takt-session-tree');
        lines[p].classList.add('takt-conv-list');
      }
    }
    var links = document.querySelectorAll('a[href^="/session/"]');
    var seen = [];
    var i;
    for (i = 0; i < links.length; i += 1) {
      var link = links[i];
      if (link.classList.contains('takt-pin-link')) continue;
      if (link.closest && (link.closest('#takt-pin-zone') || link.closest('[data-testid="pinned-sessions-section"]'))) continue;
      var row = link.parentElement;
      if (!row || !row.classList) continue;
      row.classList.add('takt-session-row');
      if (row.style.position !== 'relative') row.style.position = 'relative';
      var actions = link.nextElementSibling;
      if (actions && actions.classList && String(actions.className || '').indexOf('absolute') >= 0) {
        actions.classList.add('takt-row-actions');
      }
      var list = row.parentElement;
      if (!list || seen.indexOf(list) >= 0) continue;
      var node = list;
      var guard = 0;
      while (node && node !== document.body && guard < 5) {
        var cls = String(node.className || '');
        if (cls.indexOf('border-l') >= 0) { list = node; break; }
        node = node.parentElement;
        guard += 1;
      }
      if (seen.indexOf(list) >= 0) continue;
      if (list.querySelectorAll('a[href^="/session/"]').length < 1) continue;
      if (isConversationPane()) {
        list.classList.remove('takt-session-tree');
        list.classList.add('takt-conv-list');
        var borders = list.querySelectorAll('[class*="border-l"]');
        var b;
        for (b = 0; b < borders.length; b += 1) {
          borders[b].classList.remove('takt-session-tree');
          borders[b].classList.add('takt-conv-list');
        }
      } else {
        list.classList.remove('takt-conv-list');
        list.classList.add('takt-session-tree');
      }
      seen.push(list);
    }
  }

  var collab = { sessions: {}, busy: false, nextAt: 0 };
  // CloudCLI 的会话 ID 与 Claude 原生会话 ID（协同中心记录的 CallerSessionId）不同，需经接口换算。
  var PROVIDER_IDS_KEY = 'takt-provider-session-ids';
  var providerIds = loadProviderIds();
  var providerPending = {};
  var providerFailAt = {};
  var providerActive = 0;

  function loadProviderIds() {
    try {
      var o = JSON.parse(localStorage.getItem(PROVIDER_IDS_KEY) || '{}');
      return o && typeof o === 'object' ? o : {};
    } catch (e) { return {}; }
  }

  function saveProviderIds() {
    try {
      var keys = Object.keys(providerIds);
      for (var k = 0; k < keys.length - 500; k += 1) delete providerIds[keys[k]];
      localStorage.setItem(PROVIDER_IDS_KEY, JSON.stringify(providerIds));
    } catch (e) { /* ignore */ }
  }

  function collabFor(id) {
    if (!id) return null;
    return collab.sessions[id] || (providerIds[id] ? collab.sessions[providerIds[id]] : null) || null;
  }

  function resolveProviderId(id) {
    if (providerPending[id] || providerActive >= 3) return;
    if (providerFailAt[id] && Date.now() - providerFailAt[id] < 600000) return;
    var token = null;
    try { token = localStorage.getItem('auth-token'); } catch (e) { /* ignore */ }
    var headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    providerPending[id] = true;
    providerActive += 1;
    fetch('/api/providers/sessions/' + encodeURIComponent(id) + '/provider-id', { headers: headers, cache: 'no-store', credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var pid = d && d.data && d.data.sessionId;
        if (typeof pid === 'string' && pid) {
          providerIds[id] = pid;
          saveProviderIds();
          applyCollabChips();
        } else {
          providerFailAt[id] = Date.now();
        }
      })
      .catch(function () { providerFailAt[id] = Date.now(); })
      .then(function () { providerPending[id] = false; providerActive -= 1; });
  }
  var COLLAB_LABEL = { working: '等回执', delivered: '待验收', failed: '派单失败', stale: '回执超时', woken: '已回唤' };
  var COLLAB_SHORT = { working: '等回执', delivered: '待验收', failed: '失败', stale: '超时', woken: '已回唤' };

  function minutesSince(iso) {
    var t = Date.parse(iso || '');
    if (!isFinite(t)) return '';
    var m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 60) return m + '分';
    return Math.floor(m / 60) + '时' + (m % 60 ? (m % 60) + '分' : '');
  }

  function collabChipText(st) {
    return COLLAB_SHORT[st.phase] || '';
  }

  function collabTooltip(st) {
    var lines = [(COLLAB_LABEL[st.phase] || '') + (st.agent ? ' · ' + st.agent : '')];
    if (st.task) lines.push('任务：' + st.task);
    if (st.receipt) lines.push('回执：' + st.receipt);
    if (st.since) lines.push('自 ' + new Date(st.since).toLocaleTimeString() + '（' + minutesSince(st.since) + '前）');
    if (st.error) lines.push('原因：' + st.error);
    if (st.count > 1) lines.push('该会话共 ' + st.count + ' 单派单记录');
    return lines.join('\n');
  }

  function applyCollabChips() {
    var links = document.querySelectorAll('a[href^="/session/"]');
    var i;
    for (i = 0; i < links.length; i += 1) {
      var link = links[i];
      var id = sessionIdFromPath((link.getAttribute('href') || '').split('?')[0]);
      if (id && !providerIds[id]) resolveProviderId(id);
      var st = collabFor(id);
      var chip = link.querySelector('.takt-collab-chip');
      if (!st) {
        if (chip && chip.parentNode) chip.parentNode.removeChild(chip);
        if (link.classList.contains('takt-has-collab')) link.classList.remove('takt-has-collab');
        continue;
      }
      var text = collabChipText(st);
      var cls = 'takt-collab-chip takt-collab-' + st.phase;
      var tip = collabTooltip(st);
      var titleRow = link.querySelector('.min-w-0.flex-1 > .flex.items-center');
      var host = titleRow || link;
      if (!chip) chip = document.createElement('span');
      if (chip.parentNode !== host) {
        var timeEl = titleRow ? titleRow.querySelector(':scope > span.ml-auto') : null;
        if (timeEl) host.insertBefore(chip, timeEl);
        else host.appendChild(chip);
      }
      if (chip.className !== cls) chip.className = cls;
      if (chip.textContent !== text) chip.textContent = text;
      if (chip.title !== tip) chip.title = tip;
      if (!link.classList.contains('takt-has-collab')) link.classList.add('takt-has-collab');
    }
  }

  function pollCollab() {
    if (collab.busy || Date.now() < collab.nextAt) return;
    if (document.visibilityState === 'hidden') return;
    collab.busy = true;
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var abortTimer = ctrl ? setTimeout(function () { ctrl.abort(); }, 8000) : 0;
    fetch('/__takt/collab-status', { credentials: 'same-origin', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        if (!r.ok) {
          collab.nextAt = Date.now() + (r.status === 403 ? 600000 : 30000);
          return null;
        }
        collab.nextAt = Date.now() + 5000;
        return r.json();
      })
      .then(function (d) {
        if (!d || !d.sessions) return;
        collab.sessions = d.sessions;
        applyCollabChips();
      })
      .catch(function () { collab.nextAt = Date.now() + 10000; })
      .then(function () { clearTimeout(abortTimer); collab.busy = false; });
  }

  function layoutSidebar() {
    ensureLayoutStyle();
    hideFooterExtras();
    ensureSettingsLinks();
    dockNewSessionButtons();
    markSessionTree();
    syncPinZone();
    markCurrentSession();
    markCurrentProject();
    applyCollabChips();
  }

  function rewrite(text) {
    var trimmed = String(text || '').trim();
    if (EXACT[trimmed]) return String(text).replace(trimmed, EXACT[trimmed]);
    if (!trimmed) return text;
    if (trimmed.length > 240 && !HEADER_LINE.test(trimmed)) return text;
    var next = topic(trimmed);
    if (!next || next === trimmed) return text;
    return String(text).replace(trimmed, next);
  }

  function walk(node) {
    if (!node) return;
    if (node.nodeType === 3) {
      var next = rewrite(node.nodeValue || '');
      if (next !== node.nodeValue) node.nodeValue = next;
      return;
    }
    if (node.nodeType !== 1) return;
    var tag = node.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'INPUT') return;
    if (node.getAttribute && (node.getAttribute('contenteditable') === 'true' || node.getAttribute('role') === 'textbox')) return;
    if (node.classList && node.classList.contains('takt-collab-chip')) return;
    var children = Array.prototype.slice.call(node.childNodes);
    for (var i = 0; i < children.length; i += 1) walk(children[i]);
  }

  var SKIP_ANCESTORS = 'script,style,textarea,input,[contenteditable="true"],[role="textbox"],.takt-collab-chip';
  var scheduled = false;
  var fullWalk = true;
  var dirty = [];
  function run() {
    scheduled = false;
    var nodes = dirty;
    dirty = [];
    try { var dt = rewrite(document.title); if (dt !== document.title) document.title = dt; } catch (e) {}
    try {
      if (fullWalk || nodes.length > 400) {
        fullWalk = false;
        if (document.body) walk(document.body);
      } else {
        for (var i = 0; i < nodes.length; i += 1) {
          var n = nodes[i];
          if (!n.isConnected) continue;
          var host = n.nodeType === 1 ? n : n.parentElement;
          if (host && host.closest && host.closest(SKIP_ANCESTORS)) continue;
          walk(n);
        }
      }
    } catch (e) { /* ignore */ }
    try { layoutSidebar(); } catch (e) { /* ignore */ }
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 16);
  }
  function onMutations(muts) {
    var relevant = false;
    for (var k = 0; k < muts.length; k += 1) {
      if (muts[k].type !== 'attributes') { relevant = true; break; }
      if (sessionLinkLostMark(muts[k].target)) { relevant = true; break; }
    }
    if (!relevant) return;
    for (var i = 0; i < muts.length && dirty.length <= 400; i += 1) {
      var m = muts[i];
      if (m.type === 'attributes') {
        continue;
      } else if (m.type === 'characterData') {
        dirty.push(m.target);
      } else {
        for (var j = 0; j < m.addedNodes.length; j += 1) dirty.push(m.addedNodes[j]);
      }
    }
    schedule();
  }
  function start() {
    if (!document.body) return;
    try {
      var obs = new MutationObserver(onMutations);
      obs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    } catch (e) { /* ignore */ }
    schedule();
    pollCollab();
    setInterval(pollCollab, 5000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      collab.nextAt = 0;
      pollCollab();
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
