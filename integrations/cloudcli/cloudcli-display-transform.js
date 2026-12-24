'use strict';

const PREFIX_RE = /^(?:【工作区协同约束[^】]*】|【云桥台[^】]*】|【多AI协同总包派单[^】]*】|【请求档位[:：][^】]*】|【多AI协同[^】]*】)\s*/;

const NAMES = {
  work: '云端工作区',
};

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function projectBlob(project) {
  if (!project || typeof project !== 'object') return '';
  return [
    project.fullPath,
    project.path,
    project.project_path,
    project.displayName,
    project.name,
  ].filter((v) => typeof v === 'string').join('\n');
}

function isEmptyShell(project) {
  const path = normalizePath(project.fullPath || project.path || project.project_path || '');
  if (!path) return false;
  return false;
}

function chineseProjectName(project, opts) {
  const path = normalizePath(project.fullPath || project.path || project.project_path || '');
  const raw = projectBlob(project);
  const aliases = (opts && opts.projectAliases && typeof opts.projectAliases === 'object')
    ? opts.projectAliases
    : null;
  if (aliases) {
    if (path && typeof aliases[path] === 'string' && aliases[path]) return aliases[path];
    for (const key of Object.keys(aliases)) {
      if (key && raw.includes(key) && typeof aliases[key] === 'string' && aliases[key]) {
        return aliases[key];
      }
    }
  }
  if (path === '/home/dev/work' || raw.trim() === '-home-dev-work') return NAMES.work;
  return '';
}

function sessionCount(project) {
  if (!project || typeof project !== 'object') return 0;
  const total = project.sessionMeta && Number(project.sessionMeta.total);
  if (Number.isFinite(total)) return total;
  if (Array.isArray(project.sessions)) return project.sessions.length;
  return 0;
}

function routeKey(project) {
  const path = normalizePath(project.fullPath || project.path || project.project_path || '');
  if (path) return path.toLowerCase();
  return 'id:' + String(project.projectId || project.id || '');
}

const MACHINE_RE = /【(?:工作区协同约束|云桥台|多AI协同|请求档位|协同回唤)/;
const HEADER_LINE_RE = /^【(?:协同回唤|工作区协同约束|云桥台|请求档位|多AI协同)/;

function polishTitleLine(line) {
  let text = String(line || '').trim();
  if (text.startsWith('你是主脑。')) text = text.slice('你是主脑。'.length).trim();
  if (text.startsWith('请')) text = text.slice(1).trim();
  if (!text) return '';
  return text.length <= 14 ? text : text.slice(0, 14);
}

function isSkippedTitleLine(line) {
  if (!line) return true;
  if (line.startsWith('- ')) return true;
  if (HEADER_LINE_RE.test(line)) return true;
  return false;
}

function displaySessionTitle(raw) {
  const original = String(raw || '').trim();
  if (!original) return original;
  if (!MACHINE_RE.test(original)) return original;
  let text = original;
  for (let i = 0; i < 6; i += 1) {
    const next = text.replace(PREFIX_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (isSkippedTitleLine(trimmed)) continue;
    const title = polishTitleLine(trimmed);
    if (title) return title;
  }
  return '协同任务';
}

function transformSession(session) {
  if (!session || typeof session !== 'object' || Array.isArray(session)) return session;
  const out = { ...session };
  for (const key of ['title', 'summary', 'name', 'firstMessage']) {
    if (typeof out[key] === 'string') out[key] = displaySessionTitle(out[key]);
  }
  return out;
}

function decorateProject(project, opts) {
  const out = { ...project };
  const label = chineseProjectName(out, opts);
  if (label) out.displayName = label;
  if (Array.isArray(out.sessions)) out.sessions = out.sessions.map(transformSession);
  return out;
}

function transformProjectList(list, opts) {
  const kept = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      kept.push(item);
      continue;
    }
    if (isEmptyShell(item)) continue;
    kept.push(decorateProject(item, opts));
  }
  const best = new Map();
  for (const item of kept) {
    if (!item || typeof item !== 'object') continue;
    const key = routeKey(item);
    const prev = best.get(key);
    if (!prev || sessionCount(item) > sessionCount(prev)) best.set(key, item);
  }
  const seen = new Set();
  const out = [];
  for (const item of kept) {
    if (!item || typeof item !== 'object') {
      out.push(item);
      continue;
    }
    const key = routeKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(best.get(key));
  }
  return out;
}

function transformSessionsBody(body) {
  if (Array.isArray(body)) return body.map(transformSession);
  if (!body || typeof body !== 'object') return body;
  if (Array.isArray(body.sessions)) {
    return { ...body, sessions: body.sessions.map(transformSession) };
  }
  if (typeof body.summary === 'string' || typeof body.title === 'string' || typeof body.firstMessage === 'string') {
    return transformSession(body);
  }
  return body;
}

function shouldTransform(urlPath) {
  const p = String(urlPath || '').split('?')[0];
  if (p === '/api/projects' || p === '/api/projects/archived') return 'projects';
  if (/^\/api\/projects\/[^/]+\/sessions$/.test(p)) return 'sessions';
  if (/^\/api\/providers\/sessions\/[^/]+$/.test(p)) {
    const tail = p.slice(p.lastIndexOf('/') + 1);
    if (tail === 'archived' || tail === 'running' || tail === 'pinned') return '';
    return 'session';
  }
  return '';
}

function transformPayload(kind, body, opts) {
  if (kind === 'projects') {
    if (Array.isArray(body)) return transformProjectList(body, opts);
    if (body && Array.isArray(body.projects)) {
      return { ...body, projects: transformProjectList(body.projects, opts) };
    }
    return body;
  }
  if (kind === 'sessions' || kind === 'session') return transformSessionsBody(body);
  return body;
}

module.exports = {
  NAMES,
  shouldTransform,
  transformPayload,
  displaySessionTitle,
  chineseProjectName,
  isEmptyShell,
};
