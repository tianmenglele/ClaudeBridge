'use strict';
/**
 * VPS environment preparation wizard (P0).
 * - Never uses StrictHostKeyChecking=no
 * - Readonly preflight until user confirms an install plan
 * - Does not store plaintext secrets; uses system OpenSSH / agent / key files by path
 * - Real SSH execution is available; unit/integration tests should inject runners (mocks)
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const cfg = require('../config');
const platform = require('./platform');
const trust = require('./ssh-trust');
const creds = require('./ssh-credentials');
const sshExec = require('./ssh-exec');
const sshConfig = require('./ssh-config-parse');
const installers = require('./vps-installers');
const catalog = require('./install-catalog');
const claudeAuth = require('./public/wizard-auth-status');
const envLiveness = require('./env-liveness');
const envDesktop = require('./env-desktop');
const envSafecode = require('./env-safecode');
const envRoutes = require('./env-routes');

const STATE_FILE = path.join(cfg.WIZARD_DIR, 'state.json');
const LOG_FILE = path.join(cfg.WIZARD_DIR, 'wizard.log');

const SUPPORTED_OS_HINTS = [
  { id: 'ubuntu-22.04', match: /ubuntu.*22\.04/i, label: 'Ubuntu 22.04 LTS' },
  { id: 'ubuntu-24.04', match: /ubuntu.*24\.04/i, label: 'Ubuntu 24.04 LTS' },
  { id: 'debian-12', match: /debian.*12|bookworm/i, label: 'Debian 12' },
];

function nowIso() {
  return new Date().toISOString();
}

const PLAN_TTL_MS = Number(process.env.TAKT_WIZARD_PLAN_TTL_MS || 30 * 60 * 1000);

function emptyState() {
  return {
    version: 3,
    stage: 'route', // route|idle|fingerprint|preflight|plan|await_confirm|executing|verify|done|failed|rolled_back|cancelled
    updatedAt: nowIso(),
    route: null, // local|vm|vps
    routeChoices: null,
    connection: null,
    fingerprint: null,
    preflight: null,
    plan: null,
    evidence: null,
    lastError: null,
    lastErrorCode: null,
    lastErrorNext: null,
    ownedArtifacts: [],
    execLocation: { model: 'vps', projectSource: 'windows', engines: 'windows' },
    cancelRequested: false,
    activeJob: null, // { pid, startedAt, script } wizard-owned only
    runLog: [], // recent redacted log lines for UI
    lastProbe: null,
    firewallPreview: null,
  };
}

function loadState() {
  platform.ensureDataDirs();
  try {
    if (fs.existsSync(STATE_FILE)) {
      return { ...emptyState(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
    }
  } catch {}
  return emptyState();
}

function saveState(state) {
  platform.ensureDataDirs();
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  state.updatedAt = nowIso();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

function appendLog(line) {
  platform.ensureDataDirs();
  const safe = trust.redactSecrets(line);
  fs.appendFileSync(LOG_FILE, `[${nowIso()}] ${safe}\n`, 'utf8');
  try {
    const raw = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) : emptyState();
    raw.runLog = (raw.runLog || []).concat([`[${nowIso()}] ${safe}`]).slice(-200);
    raw.updatedAt = nowIso();
    fs.writeFileSync(STATE_FILE, JSON.stringify(raw, null, 2), 'utf8');
  } catch {}
}

function runProcess(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs || 20000;
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      windowsHide: true,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, timeoutMs);
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: String(err.message || err) });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code == null ? 1 : code, stdout, stderr });
    });
  });
}

function defaultRunner() {
  return {
    run: runProcess,
    keyscan: async (host, port) => {
      const bin = platform.findSshKeyscan();
      if (!bin) return { exitCode: 127, stdout: '', stderr: 'ssh-keyscan not found' };
      // Explicit types: modern clients do not use DSA; keep order stable for UI对照.
      return runProcess(bin, ['-p', String(port || 22), '-T', '5', '-t', 'rsa,ecdsa,ed25519', host], { timeoutMs: 15000 });
    },
    ssh: async (conn, remoteCmd, extraArgs = []) => {
      return sshExec.execCommand(conn, remoteCmd, { extraArgs, timeoutMs: 25000 });
    },
  };
}


function detectOsSupport(osReleaseText) {
  const text = String(osReleaseText || '').replace(/[|\r\n]+/g, ' ');
  for (const hint of SUPPORTED_OS_HINTS) {
    if (hint.match.test(text)) return { supported: true, id: hint.id, label: hint.label, raw: text.slice(0, 500) };
  }
  return {
    supported: false,
    id: 'unsupported',
    label: '未在支持列表中',
    raw: text.slice(0, 500),
    supportedList: SUPPORTED_OS_HINTS.map((x) => x.label),
  };
}

const PREFLIGHT_REMOTE = `
set -e
echo __TAKT_BEGIN__
echo OS_RELEASE="$( (cat /etc/os-release 2>/dev/null || true) | tr '\\n' '|' )"
echo UNAME="$(uname -a 2>/dev/null || true)"
echo ARCH="$(uname -m 2>/dev/null || true)"
echo ID_U="$(id -u 2>/dev/null || true)"
echo ID_NAME="$(id -un 2>/dev/null || true)"
echo SUDO="$(command -v sudo >/dev/null 2>&1 && echo yes || echo no)"
echo DF_ROOT="$(df -Pk / 2>/dev/null | awk 'NR==2{print $4}')"
echo MEM_TOTAL_MB="$(free -m 2>/dev/null | awk '/^Mem:/{print $2}')"
echo MEM_AVAILABLE_MB="$(free -m 2>/dev/null | awk '/^Mem:/{print $7}')"
echo SWAP_TOTAL_MB="$(free -m 2>/dev/null | awk '/^Swap:/{print $2}')"
echo EARLYOOM="$(systemctl is-active earlyoom 2>/dev/null || echo missing)"
echo BBR="$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo unknown)"
echo BBR_AVAIL="$(sysctl -n net.ipv4.tcp_available_congestion_control 2>/dev/null || echo unknown)"
echo UFW="$(command -v ufw >/dev/null 2>&1 && (ufw status 2>/dev/null | head -1 | tr ' ' '_') || echo missing)"
echo OOM_RECENT="$(journalctl -k -b --no-pager 2>/dev/null | grep -iE 'out of memory|oom-kill' >/dev/null && echo yes || echo no)"
echo HAS_NODE="$(command -v node >/dev/null 2>&1 && node -v || echo missing)"
echo HAS_NPM="$(command -v npm >/dev/null 2>&1 && npm -v || echo missing)"
echo HAS_TMUX="$(command -v tmux >/dev/null 2>&1 && tmux -V || echo missing)"
echo HAS_PYTHON3="$(command -v python3 >/dev/null 2>&1 && python3 -V 2>&1 || echo missing)"
echo HAS_CLAUDE="$(command -v claude >/dev/null 2>&1 && claude --version 2>&1 | head -1 || echo missing)"
echo HAS_CURL="$(command -v curl >/dev/null 2>&1 && echo yes || echo no)"
echo HAS_GIT="$(command -v git >/dev/null 2>&1 && git --version || echo missing)"
echo HAS_NOVNC="$(if [ -x \"$HOME/.takt/novnc/start.sh\" ] || command -v websockify >/dev/null 2>&1; then echo yes; else echo no; fi)"
echo HAS_WORKSPACE="$(if [ -d \"$HOME/work\" ]; then echo yes; else echo no; fi)"
echo EGRESS_IP="$(curl -fsS -m 5 https://api.ipify.org 2>/dev/null || echo unknown)"
echo NET_OK="$(getent hosts registry.npmjs.org >/dev/null 2>&1 && echo yes || (ping -c1 -W2 1.1.1.1 >/dev/null 2>&1 && echo icmp_only || echo no))"
echo __TAKT_END__
`.trim();

function parsePreflightStdout(stdout) {
  const map = {};
  const body = String(stdout || '');
  const start = body.indexOf('__TAKT_BEGIN__');
  const end = body.indexOf('__TAKT_END__');
  const slice = start >= 0 && end > start ? body.slice(start, end) : body;
  for (const line of slice.split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) map[m[1]] = m[2];
  }
  return map;
}

function buildCorePlanItems(facts, choices = {}, routeId = 'vps') {
  const items = [];
  const route = envRoutes.normalizeRoute(routeId);
  const c = envRoutes.normalizeChoices(choices, routeId);
  const need = (id, title, reason, { sudo = false, commandPreview = '', reuse = false, source = '', version = 'detect-at-execute', permission = '', impact = '', riskTier = 'B' } = {}) => {
    items.push({
      id, title, reason, sudo, commandPreview, reuse, source, version,
      permission: permission || (sudo ? 'sudo' : 'user'),
      impact,
      riskTier: reuse ? 'A' : riskTier,
      status: 'pending',
      core: true,
    });
  };

  if (route && !route.needsRemoteSsh) {
    need('local_route_note', '路线：本机', 'Claude 与授权在本机完成；本向导不通过 SSH 改装远程机', {
      sudo: false, commandPreview: '# local route', riskTier: 'A',
    });
    if (c.installNodeClaude) {
      const nodePlan = installers.planNodeItem(facts);
      items.push({ ...nodePlan, riskTier: nodePlan.reuse ? 'A' : 'B', core: true, status: nodePlan.reuse ? 'pending' : 'needs_manual', commandPreview: nodePlan.reuse ? '# reuse local node' : '# 请在本机按官方方式安装 Node ≥22；向导不自动改装本机系统' });
      const claudePlan = installers.planClaudeItem(facts);
      items.push({ ...claudePlan, riskTier: claudePlan.reuse ? 'A' : 'B', core: true, status: claudePlan.reuse ? 'pending' : 'needs_manual', commandPreview: claudePlan.reuse ? '# reuse local claude' : '# 请在本机按官方文档安装 Claude Code；工具不代登' });
    }
    need('local_proxy_note', '本机代理 / 防火墙（自选）', 'Clash / 系统防火墙等请按你的本机路线自行配置；工具不代改系统防火墙', {
      sudo: false, commandPreview: '# guidance only', riskTier: 'A',
    });
    need('mcp_tunnel_note', '本机 MCP（可选）', '本机 Claude 可直连本机 MCP；无需 ssh -R', {
      sudo: false, commandPreview: '# local MCP loopback', riskTier: 'A',
    });
    return items.map((it) => (it.id === 'local_route_note' || it.id === 'local_proxy_note' || it.id === 'mcp_tunnel_note' ? { ...it, status: 'noted' } : it));
  }

  if (c.autoAptBasics) {
    if (!facts.HAS_TMUX || facts.HAS_TMUX === 'missing') {
      need('tmux', '安装 tmux', '持久会话需要 tmux', {
        sudo: true,
        commandPreview: 'apt-get update && apt-get install -y tmux',
        source: 'distro-apt',
        version: 'distro-default',
        impact: '安装系统包 tmux；不改 sshd/防火墙',
      });
    } else {
      need('tmux', '复用已有 tmux', facts.HAS_TMUX, { reuse: true, commandPreview: '# reuse', riskTier: 'A' });
    }

    if (!facts.HAS_PYTHON3 || facts.HAS_PYTHON3 === 'missing') {
      need('python3', '安装 python3', '远端探测与会话脚本需要 python3', {
        sudo: true,
        commandPreview: 'apt-get install -y python3',
      });
    } else {
      need('python3', '复用已有 python3', facts.HAS_PYTHON3, { reuse: true, riskTier: 'A' });
    }

    if (!facts.HAS_CURL || facts.HAS_CURL === 'no') {
      need('curl', '安装 curl', '健康检查与下载需要 curl', {
        sudo: true,
        commandPreview: 'apt-get install -y curl',
      });
    }
  } else {
    need('apt_basics_skipped', '跳过系统基础包自动安装', '你在路线偏好里关闭了「自动安装 tmux/python/curl」', {
      sudo: false, commandPreview: '# skipped by user choice', riskTier: 'A',
    });
    items[items.length - 1].status = 'noted';
  }

  if (c.installNodeClaude) {
    const nodePlan = installers.planNodeItem(facts);
    items.push({ ...nodePlan, riskTier: nodePlan.reuse ? 'A' : 'B', core: true });
    const claudePlan = installers.planClaudeItem(facts);
    items.push({ ...claudePlan, riskTier: claudePlan.reuse ? 'A' : 'B', core: true });
  } else {
    need('node_claude_skipped', '跳过 Node / Claude 自动安装', '你选择自行安装；授权步仍须官方登录', {
      sudo: false, commandPreview: '# skipped by user choice', riskTier: 'A',
    });
    items[items.length - 1].status = 'noted';
  }

  need('workdir', '确保工作目录存在', '创建远端工作目录（默认 ~/work）并标记为本工具管理', {
    sudo: false,
    commandPreview: 'mkdir -p "$HOME/work" && touch "$HOME/work/.takt-owned"',
    riskTier: 'A',
  });

  need('mcp_tunnel_note', '配置反向 MCP 入口（本机 loopback）', '不在向导中改 sshd/防火墙；隧道由本机 OpenSSH -R 建立', {
    sudo: false,
    commandPreview: '# local: ssh -R 18765:127.0.0.1:18765 …',
    riskTier: 'A',
  });

  return items;
}

function buildPlan(preflight, selectedOptionalIds, routeId, routeChoices) {
  const facts = preflight.facts || {};
  const stateHint = (() => { try { return loadState(); } catch { return {}; } })();
  const rid = routeId || stateHint.route || 'vps';
  const choices = routeChoices || stateHint.routeChoices || {};
  const route = envRoutes.normalizeRoute(rid);
  const osInfo = preflight.osInfo || detectOsSupport((facts.OS_RELEASE || '').replace(/\|/g, '\n'));
  const liveness = preflight.liveness || envLiveness.parseLivenessFacts(facts);
  const localMode = route && !route.needsRemoteSsh;

  if (!localMode && !osInfo.supported) {
    return {
      canAutoInstall: false,
      stopReason: `检测到的系统不在自动安装支持列表：${osInfo.label}。支持：${(osInfo.supportedList || []).join(', ')}。已停止自动安装。`,
      osInfo,
      liveness,
      items: [],
      optionalCandidates: [],
      selectedOptionalIds: [],
      sudoRequired: false,
      route: rid,
    };
  }

  const coreItems = buildCorePlanItems(facts, choices, rid);
  let optionalCandidates = localMode ? [] : envLiveness.buildOptionalCandidates(liveness, facts);
  if (!localMode) {
    try {
      const envSafecode = require('./env-safecode');
      const norm = envRoutes.normalizeChoices(choices, rid);
      optionalCandidates = optionalCandidates.concat(envSafecode.buildOptionalCandidates(facts, norm));
    } catch (_e) { /* optional */ }
  }
  optionalCandidates = envRoutes.applyChoicesToOptionalDefaults(optionalCandidates, envRoutes.normalizeChoices(choices, rid));
  // Safe Code–aligned opts: if user toggled preference, default-select matching plan rows
  if (!localMode && selectedOptionalIds == null) {
    const norm = envRoutes.normalizeChoices(choices, rid);
    const auto = [];
    if (norm.wantAptPrep) auto.push('apt_prep');
    if (norm.wantWorkUser) auto.push('work_user');
    if (norm.wantXfceXrdp) auto.push('xfce_xrdp');
    if (norm.wantChrome) auto.push('chrome');
    if (norm.wantFcitx5) auto.push('fcitx5');
    if (norm.wantWebdav) auto.push('webdav_stack');
    for (const c of optionalCandidates) {
      if (auto.includes(c.id)) c.defaultSelected = !c.blocked;
    }
  }
  const chosen = selectedOptionalIds == null
    ? envLiveness.defaultSelectedIds(optionalCandidates)
    : selectedOptionalIds;
  const merged = envLiveness.selectPlanItems(coreItems, optionalCandidates, chosen);
  // Keep note-only rows always visible even when nothing else selected
  const items = merged.items.map((it) => {
    if (it.id === 'mcp_tunnel_note') return { ...it, status: 'noted', riskTier: it.riskTier || 'A' };
    return it;
  });
  const sudoRequired = items.some((i) => i.sudo && !i.reuse && i.status === 'pending');
  const warnings = localMode
    ? [
        `路线：本机。Claude 授权在 Windows 本机完成`,
        '本路线不通过 SSH 改装远程机，也不自动改本机防火墙',
        '缺 Node/Claude 时清单标为需你本人按官方方式安装（needs_manual）',
        'Claude 官方登录须用户本人完成',
      ]
    : [
        `路线：${(route && route.label) || rid}`,
        '不会修改 sshd、防火墙或 SSH 端口（C 档项仅说明，不自动执行）',
        '保活 / noVNC / 中文环境 / 时区 / CloudCLI / 临时 BBR 可在路线偏好与清单中自选',
        '不会默认安装 Tailscale',
        '不会盲升 Node / 不会替换已有 Claude CLI',
        'Claude 官方登录须用户本人完成',
        `Node pinned ${catalog.NODE.version} + SHASUMS256; Claude pinned ${catalog.CLAUDE.version} + manifest SHA256`,
        '环境保活思路参考 Claude-Guardian；CloudCLI 为 AGPL 外链安装；未嵌入 FAswitch / claudecodeui 源码',
      ];
  return {
    canAutoInstall: true,
    stopReason: null,
    osInfo,
    liveness,
    items,
    optionalCandidates,
    selectedOptionalIds: merged.selectedOptionalIds,
    defaultOptionalIds: merged.defaultOptionalIds,
    sudoRequired,
    route: rid,
    localMode: !!localMode,
    warnings,
  };
}

function setRoute(input = {}) {
  const route = envRoutes.normalizeRoute(input.route);
  if (!route) throw new Error('请选择路线：本机、虚拟机或 VPS');
  const choices = envRoutes.normalizeChoices(input.choices || {}, route.id);
  const soft = !!(input && input.soft);
  const state = loadState();
  const changed = state.route && state.route !== route.id;
  state.route = route.id;
  state.routeChoices = choices;
  state.execLocation = envRoutes.buildExecLocation(route.id, choices);
  if (changed) {
    state.connection = null;
    state.fingerprint = null;
    state.preflight = null;
    state.plan = null;
    state.evidence = null;
    state.firewallPreview = null;
    state.lastProbe = null;
    state.lastError = null;
    state.lastErrorCode = null;
    state.lastErrorNext = null;
    state.cancelRequested = false;
    if (!soft) state.stage = 'idle';
  } else if (!soft) {
    state.stage = 'idle';
    state.lastError = null;
  }
  saveState(state);
  appendLog(`route set ${route.id}${soft ? ' (autosave)' : ''} projectSource=${choices.projectSource} novnc=${choices.wantNovnc} liveness=${choices.wantLiveness}`);
  return {
    state: publicState(state),
    routes: envRoutes.listRoutes(),
    steps: envRoutes.stepsForRoute(route.id, choices),
  };
}

function saveConnectionDraft(input = {}) {
  const state = loadState();
  if (!state.route) throw new Error('请先选择路线');
  if (state.route === 'local') {
    return { state: publicState(state), saved: false, reason: 'local' };
  }
  const host = String(input.host || '').trim();
  const user = String(input.user || '').trim();
  const port = Number(input.port || 22);
  const authMethod = String(input.authMethod || 'password');
  const identityFile = input.identityFile ? String(input.identityFile).trim() : '';
  const configAlias = input.configAlias ? String(input.configAlias).trim() : '';
  const savePasswordToDisk = input.savePasswordToDisk === true || input.savePasswordToDisk === '1' || input.savePasswordToDisk === 1;
  if (host && /\s/.test(host)) throw new Error('地址不能包含空格');
  if (port && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('非法 SSH 端口');
  const prev = state.connection || {};
  const sameTarget = prev.host === host && Number(prev.port || 22) === port && prev.user === user;
  state.connection = {
    host: host || prev.host || '',
    user: user || prev.user || '',
    port: port || prev.port || 22,
    authMethod: authMethod || prev.authMethod || 'password',
    identityFile: identityFile || undefined,
    configAlias: configAlias || undefined,
    savePasswordToDisk: !!savePasswordToDisk,
  };
  if (!sameTarget && (prev.host || prev.user)) {
    state.fingerprint = null;
    state.preflight = null;
    state.plan = null;
    state.evidence = null;
    state.lastProbe = null;
  }
  const connForCred = {
    host: state.connection.host,
    user: state.connection.user,
    port: state.connection.port,
    authMethod: state.connection.authMethod,
    identityFile: state.connection.identityFile,
    configAlias: state.connection.configAlias,
    persistDisk: !!savePasswordToDisk,
  };
  if (input.password || input.passphrase || input.savePasswordToDisk !== undefined) {
    creds.remember(connForCred, {
      password: input.password ? String(input.password) : undefined,
      passphrase: input.passphrase ? String(input.passphrase) : undefined,
      persistDisk: !!savePasswordToDisk,
    });
  }
  // Keep stage at least idle/connect-ready when drafting
  if (!state.stage || state.stage === 'route') state.stage = 'idle';
  saveState(state);
  appendLog(`connection draft saved ${state.connection.user || '-'}@${state.connection.host || '-'}:${state.connection.port} auth=${state.connection.authMethod} diskPw=${savePasswordToDisk ? 'yes' : 'no'}`);
  return { state: publicState(state), saved: true };
}

function probeLocalTool(cmd, args) {
  try {
    const r = require('node:child_process').spawnSync(cmd, args, {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    });
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
    if (r.error || r.status !== 0) return 'missing';
    return out.split(/\r?\n/)[0].slice(0, 160) || 'present';
  } catch {
    return 'missing';
  }
}

async function runLocalPreflight() {
  const state = loadState();
  if (!state.route || state.route !== 'local') throw new Error('当前不是本机路线');
  const facts = {
    OS_RELEASE: `NAME="${process.platform}"|VERSION_ID="${process.version}"|`,
    UNAME: `${process.platform} ${os.hostname()}`,
    ARCH: process.arch,
    ID_U: 'local',
    ID_NAME: process.env.USERNAME || process.env.USER || 'local',
    SUDO: 'n/a',
    DF_ROOT: '0',
    MEM_TOTAL_MB: '0',
    MEM_AVAILABLE_MB: '0',
    SWAP_TOTAL_MB: '0',
    EARLYOOM: 'n/a',
    BBR: 'n/a',
    BBR_AVAIL: 'n/a',
    UFW: 'n/a',
    OOM_RECENT: 'n/a',
    HAS_NODE: process.version || 'missing',
    HAS_NPM: probeLocalTool('npm', ['-v']),
    HAS_TMUX: 'n/a',
    HAS_PYTHON3: probeLocalTool('python', ['--version']) !== 'missing' ? probeLocalTool('python', ['--version']) : probeLocalTool('py', ['-3', '--version']),
    HAS_CLAUDE: probeLocalTool('claude', ['--version']),
    HAS_CURL: probeLocalTool('curl', ['--version']) !== 'missing' ? 'yes' : 'no',
    HAS_GIT: probeLocalTool('git', ['--version']),
    HAS_NOVNC: 'n/a',
    HAS_WORKSPACE: 'n/a',
    EGRESS_IP: 'skipped_local',
    NET_OK: 'local',
    ROUTE: 'local',
  };
  const osInfo = { id: 'windows-local', label: 'Windows 本机', supported: true, raw: process.platform };
  const liveness = {
    level: 'ok',
    summary: '本机路线：不做远程保活安装；请确认本机 Node / Claude / 代理按你的选择准备。',
    issues: [],
    memAvailMb: 0,
    memTotalMb: 0,
    swapTotalMb: 0,
    diskAvailMb: 0,
    earlyoom: 'n/a',
    bbr: 'n/a',
    ufw: 'n/a',
    oomRecent: 'n/a',
    hasGit: facts.HAS_GIT !== 'missing',
    hasWorkspace: false,
    hasNovnc: false,
    egressIp: null,
    lowMem: false,
    swapMissing: false,
    recommendedSwapGb: 0,
  };
  state.preflight = { at: nowIso(), facts, osInfo, liveness, readonly: true, local: true };
  const plan = buildPlan(state.preflight, null, 'local', state.routeChoices);
  const expiresAt = new Date(Date.now() + PLAN_TTL_MS).toISOString();
  const binding = { host: 'local', port: 0, user: facts.ID_NAME };
  const confirmToken = planConfirmToken(plan, { host: 'local', port: 0, user: facts.ID_NAME }, expiresAt);
  state.plan = {
    ...plan,
    confirmed: false,
    createdAt: nowIso(),
    expiresAt,
    binding,
    confirmToken,
    summary: `本机路线清单 ${plan.items.length} 项；过期 ${expiresAt}`,
  };
  state.connection = { host: 'local', user: facts.ID_NAME, port: 0, authMethod: 'local' };
  state.fingerprint = { sha256: 'local', confirmed: true, keys: [] };
  state.stage = 'plan';
  state.lastError = null;
  saveState(state);
  appendLog('local preflight done');
  return { state: publicState(state), plan: state.plan, preflight: state.preflight };
}

function applyPlanOptions(selectedOptionalIds) {
  const state = loadState();
  if (!state.preflight) throw new Error('请先完成只读预检');
  if (state.stage === 'executing') throw new Error('正在执行安装，不能改清单');
  if (state.plan && state.plan.confirmed && state.stage === 'await_confirm') {
    // Allow changing options only by rebuilding an unconfirmed plan
  }
  const plan = buildPlan(state.preflight, selectedOptionalIds || [], state.route, state.routeChoices);
  const expiresAt = new Date(Date.now() + PLAN_TTL_MS).toISOString();
  const binding = state.connection
    ? { host: state.connection.host, port: state.connection.port, user: state.connection.user }
    : { host: 'local', port: 0, user: 'local' };
  const confirmToken = planConfirmToken(plan, state.connection || binding, expiresAt);
  state.plan = {
    ...plan,
    confirmed: false,
    createdAt: nowIso(),
    expiresAt,
    binding,
    confirmToken,
    summary: `将在 ${binding.user}@${binding.host}:${binding.port} 上处理 ${plan.items.filter((i) => i.status === 'pending' || i.status === 'noted' || i.reuse).length} 项（sudo=${plan.sudoRequired}）；过期 ${expiresAt}`,
  };
  state.stage = plan.canAutoInstall ? 'plan' : 'failed';
  state.lastError = plan.canAutoInstall ? null : plan.stopReason;
  saveState(state);
  appendLog(`plan options applied selected=${(selectedOptionalIds || []).join(',') || '(none)'}`);
  return { state: publicState(state), plan: state.plan };
}


function classifyKeyscanFailure(scan) {
  const stderr = String(scan && scan.stderr || '');
  const stdout = String(scan && scan.stdout || '');
  const blob = `${stderr}\n${stdout}`.toLowerCase();
  const code = scan && scan.exitCode;
  if (code === 127 || /not found|enoent|不是内部或外部命令/.test(blob)) {
    return {
      code: 'no_openssh',
      message: '本机没有可用的 ssh-keyscan（OpenSSH）。请先安装 OpenSSH 客户端；本工具不会自动安装。',
      next: '安装完成后回到本页点「重试」。不支持在网页填密码。',
    };
  }
  if (/timed out|timeout|连接 timed out|操作超时/.test(blob) || (code && code !== 0 && !stdout.trim() && /kill/i.test(stderr))) {
    return {
      code: 'timeout',
      message: '探测主机指纹超时：对方没有在限定时间内响应。',
      next: '请核对地址与端口，确认服务器开机且安全组放行 SSH，然后点「重试」。',
    };
  }
  if (/connection refused|actively refused|拒绝|econnrefused/.test(blob)) {
    return {
      code: 'refused',
      message: '连接被拒绝：该地址端口没有接受 SSH（或被防火墙挡住）。',
      next: '请确认公网 IP/端口是否正确，以及云控制台安全组是否放行，然后点「重试」。',
    };
  }
  if (/no route|network is unreachable|name or service not known|getaddrinfo|could not resolve/.test(blob)) {
    return {
      code: 'resolve',
      message: '无法解析或到达该地址。',
      next: '请检查地址是否写错、本机网络是否正常，然后点「重试」。',
    };
  }
  return {
    code: 'probe_failed',
    message: `主机指纹探测失败。${(stderr || stdout || '').trim().slice(0, 220)}`,
    next: '请检查地址/端口后重试。本步不会改你的服务器。',
  };
}

async function startConnection(input, runner = defaultRunner()) {
  const state = loadState();
  if (!state.route) throw new Error('请先选择路线：本机、虚拟机或 VPS');
  const route = envRoutes.normalizeRoute(state.route);
  if (!route || !route.needsRemoteSsh) throw new Error('本机路线无需填写远程 SSH；请改走「本机环境检查」');
  let host = String(input.host || '').trim();
  let user = String(input.user || '').trim() || 'root';
  let port = Number(input.port || 22);
  let authMethod = String(input.authMethod || (input.password ? 'password' : 'agent'));
  let identityFile = input.identityFile ? String(input.identityFile) : '';
  let configAlias = input.configAlias ? String(input.configAlias).trim() : '';
  if (authMethod === 'sshConfig') {
    if (!configAlias) throw new Error('请选择一个本机 OpenSSH config 中的主机别名（只读扫描，不会改你的配置）。');
    const alias = sshConfig.resolveAlias(configAlias);
    host = String(input.host || alias.hostName || alias.alias).trim();
    user = String(input.user || alias.user || user).trim() || 'root';
    port = Number(input.port || alias.port || port || 22);
    if (alias.identityFile && !identityFile) identityFile = alias.identityFile;
  }
  const validated = trust.validateSshTarget({ host, user, port, identityFile: (authMethod === 'identityFile' || identityFile) ? identityFile : '' });
  host = validated.host; user = validated.user; port = validated.port; identityFile = validated.identityFile || '';
  if (authMethod === 'password' && !input.password && !creds.hasUsableSecret({ host, user, port, authMethod })) {
    // Keyscan does not need the password. Auth happens later, only after host identity is verified.
  }
  if (authMethod === 'identityFile' && !identityFile) {
    throw new Error('请填写本机私钥文件路径。');
  }
  const savePasswordToDisk = input.savePasswordToDisk === true
    || input.savePasswordToDisk === '1'
    || input.savePasswordToDisk === 1
    || !!(state.connection && state.connection.savePasswordToDisk);
  creds.remember({ host, user, port, authMethod, identityFile, configAlias, persistDisk: savePasswordToDisk }, {
    password: input.password ? String(input.password) : undefined,
    passphrase: input.passphrase ? String(input.passphrase) : undefined,
    persistDisk: savePasswordToDisk,
  });
  // Never put raw password into wizard state.json — only a flag for disk preference.
  state.connection = {
    host,
    user,
    port,
    authMethod,
    identityFile: identityFile || undefined,
    configAlias: configAlias || undefined,
    savePasswordToDisk: !!savePasswordToDisk,
  };
  state.stage = 'fingerprint';
  state.lastError = null;
  state.cancelRequested = false;
  state.activeJob = null;
  state.fingerprint = null;
  state.preflight = null;
  state.plan = null;
  state.evidence = null;
  saveState(state);
  appendLog(`connection set ${user}@${host}:${port} auth=${authMethod}`);

  const scan = await runner.keyscan(host, port);
  if (scan.exitCode !== 0 || !scan.stdout.trim()) {
    const classified = classifyKeyscanFailure(scan);
    state.stage = 'failed';
    state.lastError = classified.message;
    state.lastErrorCode = classified.code;
    state.lastErrorNext = classified.next;
    // Keep connection draft for retry; do not clear host/user/port.
    saveState(state);
    const err = new Error(classified.message);
    err.code = classified.code;
    err.next = classified.next;
    throw err;
  }
  const scanned = trust.parseKeyscanLines(scan.stdout);
  if (!scanned.length) {
    state.stage = 'failed';
    state.lastError = '扫描结果中没有可识别的主机公钥。已阻止连接。';
    saveState(state);
    throw new Error(state.lastError);
  }
  const conflict = trust.detectConflictsWithScannedKeys(host, port, scanned.map((k) => k.line));
  if (conflict.conflict) {
    state.stage = 'failed';
    state.lastError = conflict.message;
    saveState(state);
    throw new Error(conflict.message);
  }
  const sha256 = scanned[0].sha256;
  state.fingerprint = {
    hostKeyLine: scanned[0].line,
    hostKeyLines: scanned.map((k) => k.line),
    keys: scanned.map((k) => ({ type: k.type, sha256: k.sha256 })),
    sha256,
    confirmed: false,
    rawScan: trust.redactSecrets(scan.stdout).slice(0, 2000),
  };
  saveState(state);
  return { state: publicState(state), fingerprint: publicState(state).fingerprint };
}

async function confirmFingerprint(acceptedSha256, optsOrRunner, maybeRunner) {
  // Backward compatible: confirmFingerprint(sha) | confirmFingerprint(sha, runner) | confirmFingerprint(sha, { skip }, runner)
  let opts = {};
  let runner = defaultRunner();
  if (typeof optsOrRunner === 'function' || (optsOrRunner && typeof optsOrRunner.keyscan === 'function')) {
    runner = optsOrRunner;
  } else if (optsOrRunner && typeof optsOrRunner === 'object') {
    opts = optsOrRunner;
    if (maybeRunner) runner = maybeRunner;
  }
  void runner;
  const skip = !!(opts.skip || opts.skipped);
  const state = loadState();
  if (!state.fingerprint || !state.connection) throw new Error('尚无指纹可确认');
  const knownShas = [
    state.fingerprint.sha256,
    ...((state.fingerprint.keys || []).map((k) => k.sha256)),
  ].filter(Boolean);
  const sha = skip ? (state.fingerprint.sha256 || knownShas[0]) : acceptedSha256;
  if (!sha || !knownShas.includes(sha)) {
    throw new Error(skip
      ? '还没有扫描到主机指纹，不能跳过。请先回到连接步骤点「测试连接」。'
      : '指纹不匹配：请核对后重新确认（禁止静默忽略）');
  }
  const lines = state.fingerprint.hostKeyLines && state.fingerprint.hostKeyLines.length
    ? state.fingerprint.hostKeyLines
    : [state.fingerprint.hostKeyLine];
  const conflict = trust.detectConflictsWithScannedKeys(
    state.connection.host,
    state.connection.port,
    lines
  );
  if (conflict.conflict) throw new Error(conflict.message);
  trust.recordConfirmedHostKeys(state.connection.host, state.connection.port, lines);
  state.fingerprint.confirmed = true;
  state.fingerprint.skipped = skip;
  state.ownedArtifacts.push({ type: 'file', path: cfg.WIZARD_KNOWN_HOSTS, note: 'wizard known_hosts' });
  state.stage = 'preflight';
  saveState(state);
  const listed = (state.fingerprint.keys || []).map((k) => `${k.type} ${k.sha256}`).join('; ') || state.fingerprint.sha256;
  appendLog(skip ? `fingerprint skipped (trust scan without console check) ${listed}` : `fingerprint confirmed ${listed}`);
  return publicState(state);
}

async function skipFingerprint(runner = defaultRunner()) {
  return confirmFingerprint(null, { skip: true }, runner);
}

function attachPlanFromPreflight(state, preflight) {
  const plan = buildPlan(preflight, null, state.route, state.routeChoices);
  const expiresAt = new Date(Date.now() + PLAN_TTL_MS).toISOString();
  const binding = state.connection
    ? { host: state.connection.host, port: state.connection.port, user: state.connection.user }
    : { host: 'local', port: 0, user: process.env.USERNAME || 'local' };
  const confirmToken = planConfirmToken(plan, state.connection || binding, expiresAt);
  const actionable = (plan.items || []).filter((i) => i.status === 'pending' || i.reuse || i.status === 'noted').length;
  const routeLabel = (envRoutes.normalizeRoute(state.route) || {}).short || state.route;
  const skipNote = preflight && preflight.skipped ? ' · 已跳过预检' : '';
  state.preflight = preflight;
  state.plan = {
    ...plan,
    confirmed: false,
    createdAt: nowIso(),
    expiresAt,
    binding,
    confirmToken,
    summary: `路线 ${routeLabel} · ${binding.user}@${binding.host}:${binding.port} · ${actionable} 项（sudo=${plan.sudoRequired}；可选 ${(plan.selectedOptionalIds || []).join(',') || '无'}）${skipNote}；过期 ${expiresAt}`,
    warnings: [
      ...((plan.warnings) || []),
      ...(preflight && preflight.skipped ? ['已跳过环境检查：清单可能不准，执行安装前请自行确认服务器状态'] : []),
    ],
  };
  state.stage = plan.canAutoInstall ? 'plan' : 'failed';
  if (!plan.canAutoInstall) state.lastError = plan.stopReason;
  return { plan: state.plan, preflight: state.preflight };
}

async function skipPreflight() {
  const state = loadState();
  if (!state.route) throw new Error('请先选择路线：本机、虚拟机或 VPS');
  if (state.route === 'local') return runLocalPreflight();
  if (!state.connection || !state.fingerprint?.confirmed) {
    throw new Error('请先完成主机指纹确认（或跳过指纹核对），再跳过环境检查。');
  }
  const osInfo = { supported: true, id: 'skipped', label: '未检查（已跳过预检）', raw: '' };
  const facts = { OS_RELEASE: 'NAME="SkippedPreflight"\nID=skipped\n', SKIPPED_PREFLIGHT: '1' };
  const liveness = envLiveness.parseLivenessFacts(facts);
  const preflight = {
    at: nowIso(),
    facts,
    osInfo,
    liveness,
    readonly: true,
    skipped: true,
  };
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastErrorNext = null;
  const out = attachPlanFromPreflight(state, preflight);
  saveState(state);
  appendLog('preflight skipped (soft gate) → plan');
  return { state: publicState(state), plan: out.plan, preflight: out.preflight };
}

/**
 * 环境已就绪：跳过预检与安装清单，直接进入授权验证。
 * 仍要求远程路线已完成连接 + 指纹确认（或跳过核对）。
 */
async function skipInstallToVerify() {
  const state = loadState();
  if (!state.route) throw new Error('请先选择路线：本机、虚拟机或 VPS');
  if (state.route === 'local') {
    throw new Error('本机路线没有「跳过安装」；请走环境检查，或本人装好后直接验证。');
  }
  if (!state.connection || !state.fingerprint?.confirmed) {
    throw new Error('请先完成连接测试与主机指纹确认（或跳过核对），再跳过安装。');
  }
  const binding = {
    host: state.connection.host,
    port: state.connection.port,
    user: state.connection.user,
  };
  const expiresAt = new Date(Date.now() + PLAN_TTL_MS).toISOString();
  const osInfo = { supported: true, id: 'skipped-install', label: '已跳过安装（环境已就绪）', raw: '' };
  const facts = {
    OS_RELEASE: 'NAME="SkippedInstall"\nID=skipped\n',
    SKIPPED_PREFLIGHT: '1',
    SKIPPED_INSTALL: '1',
  };
  const preflight = {
    at: nowIso(),
    facts,
    osInfo,
    liveness: envLiveness.parseLivenessFacts(facts),
    readonly: true,
    skipped: true,
  };
  const plan = {
    items: [{
      id: 'install_skipped',
      title: '跳过变更清单与安装',
      reason: '用户声明 VPS/虚拟机已搭建好，只接入并验证授权',
      status: 'noted',
      reuse: true,
      riskTier: 'A',
      core: false,
      selected: false,
    }],
    canAutoInstall: true,
    sudoRequired: false,
    selectedOptionalIds: [],
    warnings: ['已跳过安装：假定远端已有 Claude / 基础工具。若验证失败，请回退走完整检查与清单。'],
    confirmed: true,
    createdAt: nowIso(),
    expiresAt,
    binding,
    confirmToken: 'skip-install:' + binding.user + '@' + binding.host + ':' + binding.port,
    summary: `已跳过安装 · ${binding.user}@${binding.host}:${binding.port}`,
    skippedInstall: true,
  };
  state.preflight = preflight;
  state.plan = plan;
  state.stage = 'verify';
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastErrorNext = null;
  state.cancelRequested = false;
  if (!state.routeChoices) state.routeChoices = {};
  state.routeChoices.skipInstall = true;
  saveState(state);
  appendLog('install skipped → verify (ready mode)');
  return { state: publicState(state), plan: state.plan, preflight: state.preflight };
}

async function runPreflight(runner = defaultRunner()) {
  const state = loadState();
  if (!state.route) throw new Error('请先选择路线：本机、虚拟机或 VPS');
  if (state.route === 'local') return runLocalPreflight();
  if (!state.connection || !state.fingerprint?.confirmed) throw new Error('请先完成主机指纹确认');
  if (state.connection.authMethod === 'password' && !creds.hasUsableSecret(state.connection)) {
    state.stage = 'failed';
    state.preflight = null;
    state.lastError = '当前会话里没有可用的 SSH 登录密码（密码只保存在内存，刷新页面或等待过久会失效）。请返回第 1 步重新输入，主机、用户名和端口会保留。';
    state.lastErrorCode = 'secret_missing';
    state.lastErrorNext = '返回第 1 步，重新输入 SSH 登录密码后再探测并确认指纹。不要把密码发到聊天里。';
    saveState(state);
    appendLog('preflight aborted: secret_missing (no remote contact)');
    const err = new Error(state.lastError);
    err.code = state.lastErrorCode;
    err.next = state.lastErrorNext;
    throw err;
  }
  const res = await runner.ssh(state.connection, PREFLIGHT_REMOTE);
  if (res.exitCode !== 0) {
    const classified = (res.code
      ? { code: res.code, message: res.stderr || res.stdout || '预检失败', next: res.next }
      : null) || sshExec.classifyAuthFailure((res.stderr || '') + '\n' + (res.stdout || ''), state.connection);
    state.stage = 'failed';
    state.preflight = null;
    if (classified && classified.message) {
      state.lastError = String(classified.message).slice(0, 400);
      state.lastErrorCode = classified.code || 'auth_failed';
      state.lastErrorNext = classified.next || '请查看说明后重试。不要把密码发到聊天里。';
    } else {
      const raw = creds.redact((res.stderr || res.stdout || '').trim() || '未知错误');
      state.lastError = ('只读预检未能完成：' + raw).slice(0, 400);
      state.lastErrorCode = res.code || 'preflight_failed';
      state.lastErrorNext = '请查看上方说明后重试。若刚输入过密码，可返回第 1 步重新输入再确认指纹。不要把密码发到聊天里。';
    }
    saveState(state);
    appendLog('preflight failed code=' + state.lastErrorCode);
    const err = new Error(state.lastError);
    err.code = state.lastErrorCode;
    err.next = state.lastErrorNext;
    throw err;
  }
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastErrorNext = null;
  const facts = parsePreflightStdout(res.stdout);
  const osInfo = detectOsSupport((facts.OS_RELEASE || '').replace(/\|/g, '\n'));
  const liveness = envLiveness.parseLivenessFacts(facts);
  const preflight = {
    at: nowIso(),
    facts,
    osInfo,
    liveness,
    readonly: true,
    skipped: false,
  };
  const out = attachPlanFromPreflight(state, preflight);
  saveState(state);
  appendLog(`preflight done supported=${out.plan.canAutoInstall} liveness=${liveness.level}`);
  return { state: publicState(state), plan: out.plan, preflight: out.preflight };
}

async function confirmPlan(confirmToken) {
  const state = loadState();
  if (!state.plan) throw new Error('尚无安装计划');
  if (!state.plan.canAutoInstall) throw new Error(state.plan.stopReason || '系统不支持自动安装');
  if (!state.plan.expiresAt || Date.parse(state.plan.expiresAt) < Date.now()) {
    throw new Error('计划已过期，请重新预检');
  }
  const expect = planConfirmToken(state.plan, state.connection, state.plan.expiresAt);
  if (String(confirmToken || '') !== expect || expect !== state.plan.confirmToken) {
    throw new Error('确认令牌不匹配或清单已变化：请使用当前计划确认码');
  }
  state.plan.confirmed = true;
  state.plan.confirmedAt = nowIso();
  state.cancelRequested = false;
  state.stage = 'await_confirm';
  saveState(state);
  appendLog('plan confirmed for ' + state.plan.summary);
  return publicState(state);
}

function planConfirmToken(plan, connection, expiresAt) {
  const payload = JSON.stringify({
    items: (plan.items || []).map((i) => ({ id: i.id, sudo: !!i.sudo, reuse: !!i.reuse, preview: i.commandPreview || '', selected: !!i.selected })),
    selectedOptionalIds: plan.selectedOptionalIds || [],
    os: plan.osInfo && plan.osInfo.id,
    bind: connection ? { host: connection.host, port: connection.port, user: connection.user } : null,
    exp: expiresAt || plan.expiresAt || null,
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

function assertPlanFresh(state) {
  if (!state.plan) throw new Error('尚无安装计划');
  if (!state.plan.confirmed) throw new Error('计划未确认');
  if (!state.plan.expiresAt || Date.parse(state.plan.expiresAt) < Date.now()) {
    throw new Error('计划已过期，请重新预检并确认（不会使用过期清单执行）');
  }
  if (!state.connection || !state.plan.binding) throw new Error('计划未绑定目标');
  const b = state.plan.binding;
  const c = state.connection;
  if (b.host !== c.host || Number(b.port) !== Number(c.port) || b.user !== c.user) {
    throw new Error('计划绑定的目标与当前连接不一致，已阻止执行');
  }
  const expect = planConfirmToken(state.plan, state.connection, state.plan.expiresAt);
  if (state.plan.confirmToken !== expect) {
    throw new Error('计划令牌与当前清单不匹配（可能被篡改），已阻止执行');
  }
}

function assertCanMutateRemote(nodeOrConn = {}) {
  const state = loadState();
  assertPlanFresh(state);
  if (state.route === 'local' || (state.connection && state.connection.host === 'local')) {
    throw new Error('本机路线不会通过向导改装远程机');
  }
  const host = nodeOrConn.sshHost || nodeOrConn.host || '';
  if (!host || host !== state.connection.host) {
    throw new Error('远端变更被拒绝：目标主机与已确认向导计划不一致');
  }
  if (state.cancelRequested) throw new Error('向导任务已取消');
  return state;
}


/**
 * Execute only after confirmPlan. Missing installs are applied; reuse items skipped.
 * Does NOT touch sshd/firewall. Does NOT auto-login Claude.
 * runner.executeItem optional for tests.
 */
async function executePlan(runner = defaultRunner()) {
  const state = loadState();
  assertPlanFresh(state);
  if (!state.connection) throw new Error('无连接信息');
  if (state.cancelRequested) throw new Error('任务已取消');
  // Idempotent: if already finished items recorded, do not redo successful ones
  state.stage = 'executing';
  saveState(state);
  appendLog('execute start ' + state.plan.summary);

  const results = [];
  for (const item of state.plan.items) {
    const live = loadState();
    if (live.cancelRequested) {
      state.cancelRequested = true;
      appendLog('execute cancelled before item ' + item.id);
      state.stage = 'cancelled';
      saveState(state);
      break;
    }
    if (item.status === 'done' || item.status === 'skipped_reuse' || item.status === 'noted' || item.status === 'needs_manual' || String(item.status || '').startsWith('blocked_')) {
      results.push({ id: item.id, status: item.status, resumed: true });
      continue; // do not re-run writes
    }
    if (item.id === 'local_route_note' || item.id === 'local_proxy_note' || item.id === 'apt_basics_skipped' || item.id === 'node_claude_skipped') {
      item.status = 'noted';
      results.push({ id: item.id, status: 'noted' });
      continue;
    }
    if (state.route === 'local' && (item.id === 'node' || item.id === 'claude') && !item.reuse) {
      item.status = 'needs_manual';
      results.push({ id: item.id, status: 'needs_manual', detail: '本机路线不自动改装系统；请按官方方式安装后继续授权' });
      continue;
    }
    if (item.reuse) {
      item.status = 'skipped_reuse';
      results.push({ id: item.id, status: 'skipped_reuse' });
      continue;
    }
    if (typeof runner.executeItem === 'function') {
      const r = await runner.executeItem(item, state);
      item.status = r.status || 'done';
      results.push({ id: item.id, ...r });
      if (r.owned) state.ownedArtifacts.push(r.owned);
      continue;
    }
    // Built-in conservative executor — only safe mkdir / package installs when sudo was declared
    if (item.id === 'workdir') {
      const cmd = 'mkdir -p "$HOME/work" && touch "$HOME/work/.takt-owned" && echo WORKDIR_OK';
      const res = await runner.ssh(state.connection, cmd);
      item.status = res.exitCode === 0 ? 'done' : 'failed';
      results.push({ id: item.id, status: item.status, detail: (res.stdout || res.stderr).slice(0, 200) });
      if (res.exitCode === 0) state.ownedArtifacts.push({ type: 'remote_marker', path: '$HOME/work/.takt-owned' });
      continue;
    }
    if (item.id === 'mcp_tunnel_note') {
      item.status = 'noted';
      results.push({ id: item.id, status: 'noted', detail: '隧道由本机工作台建立，不改远端 sshd' });
      continue;
    }
    if (item.id === 'tmux' || item.id === 'python3' || item.id === 'curl' || item.id === 'git') {
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo 但远端不可用；已停止该项自动安装' });
        continue;
      }
      // Refuse to run apt without explicit package allowlist match already in plan
      const pkg = item.id === 'tmux' ? 'tmux' : item.id === 'python3' ? 'python3' : item.id === 'git' ? 'git' : 'curl';
      const cmd = `sudo -n apt-get update -y && sudo -n apt-get install -y ${pkg} && echo INSTALL_OK_${pkg}`;
      const res = await runner.ssh(state.connection, cmd);
      item.status = res.exitCode === 0 && /INSTALL_OK_/.test(res.stdout) ? 'done' : 'failed';
      results.push({ id: item.id, status: item.status, detail: (res.stdout || res.stderr).slice(0, 300) });
      continue;
    }
    if (item.id === 'swapfile') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const gb = (item.meta && item.meta.swapGb) || Number(String(item.version || '').replace(/G$/i, '')) || 2;
      const script = envLiveness.buildSwapInstallScript(gb);
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /SWAP_INSTALL_OK|SWAP_ALREADY_OK/.test(out);
      item.status = ok ? 'done' : (/SWAP_DISK_SHORT/.test(out) ? 'failed_disk' : 'failed');
      if (ok) state.ownedArtifacts.push({ type: 'remote_swap', path: '/swapfile', note: 'takt-owned-swap fstab marker; rollback: swapoff + remove fstab line' });
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 400) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'swapfile install failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'earlyoom') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const script = envLiveness.buildEarlyoomInstallScript();
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /EARLYOOM_INSTALL_OK|EARLYOOM_ALREADY_OK/.test(out);
      item.status = ok ? 'done' : 'failed';
      if (ok) state.ownedArtifacts.push({ type: 'remote_service', path: 'earlyoom', note: 'disable with systemctl disable --now earlyoom' });
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 400) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'earlyoom install failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'bbr_info' || item.id === 'firewall_c_note' || item.id === 'egress_note'
      || item.id === 'ip_policy_note' || item.id === 'host_control_note' || item.id === 'codex_bridge_note') {
      item.status = 'noted';
      results.push({ id: item.id, status: 'noted', detail: 'informational only; not executed' });
      continue;
    }
    if (item.id === 'novnc_stack') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const script = envDesktop.buildNovncInstallScript();
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /NOVNC_INSTALL_OK/.test(out);
      item.status = ok ? 'done' : 'failed';
      if (ok) {
        state.ownedArtifacts.push({ type: 'remote_novnc', path: '$HOME/.takt/novnc', note: 'loopback-only; use takt-novnc-start/stop; never expose 6080 publicly' });
        state.execLocation = { ...(state.execLocation || {}), novnc: true };
      }
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 500) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'novnc_stack install failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'zh_locale') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const script = envDesktop.buildZhLocaleInstallScript();
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /ZH_LOCALE_INSTALL_OK/.test(out);
      item.status = ok ? 'done' : 'failed';
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 500) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'zh_locale install failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'timezone_set') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const tz = (state.routeChoices && state.routeChoices.timezone) || 'Asia/Shanghai';
      const script = envDesktop.buildTimezoneScript(tz);
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /TIMEZONE_OK/.test(out);
      item.status = ok ? 'done' : 'failed';
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 500) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'timezone_set failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'cloudcli_stack') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      const script = envDesktop.buildCloudCliInstallScript();
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /CLOUDCLI_INSTALL_OK/.test(out);
      item.status = ok ? 'done' : 'failed';
      let onboardOut = '';
      if (ok) {
        try {
          const ob = await runner.ssh(state.connection, envDesktop.buildCloudCliOnboardingScript());
          onboardOut = `${ob.stdout || ''}\n${ob.stderr || ''}`;
        } catch (e) {
          onboardOut = 'onboarding: ' + (e && e.message ? e.message : String(e));
        }
        state.ownedArtifacts.push({
          type: 'remote_cloudcli',
          path: '$HOME/.takt/cloudcli',
          note: 'AGPL third-party; env lock HOME/CLAUDE_CLI_PATH/PATH/HOST/SERVER_PORT/DATABASE_PATH; onboarding skip; SSH -L to remote 127.0.0.1:3001',
        });
        state.execLocation = { ...(state.execLocation || {}), cloudcli: true };
      }
      results.push({
        id: item.id,
        status: item.status,
        detail: trust.redactSecrets(`${out}\n${onboardOut}`).slice(0, 800),
      });
      if (!ok) { state.stage = 'failed'; state.lastError = 'cloudcli_stack install failed'; saveState(state); break; }
      continue;
    }
    const runSafecodeItem = async (id, script, okRe) => {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        return 'skip';
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        return 'skip';
      }
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state);
        return 'break';
      }
      const ok = res.exitCode === 0 && okRe.test(out);
      item.status = ok ? 'done' : 'failed';
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 600) });
      if (!ok) { state.stage = 'failed'; state.lastError = id + ' failed'; saveState(state); return 'break'; }
      return 'ok';
    };
    if (item.id === 'apt_prep') {
      const r = await runSafecodeItem('apt_prep', envSafecode.buildAptPrepScript(), /APT_PREP_OK/);
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'work_user') {
      const ch = state.routeChoices || {};
      const r = await runSafecodeItem('work_user', envSafecode.buildWorkUserScript({
        username: ch.workUsername || 'workspace',
        password: '', // never take password from persisted choices; optional live secret later
        hostname: ch.workHostname || '',
      }), /WORK_USER_OK|WORK_USER_EXISTS/);
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'xfce_xrdp') {
      const r = await runSafecodeItem('xfce_xrdp', envSafecode.buildXfceXrdpScript(), /XFCE_XRDP_OK/);
      if (r === 'ok') {
        state.ownedArtifacts.push({ type: 'remote_xrdp', path: 'xrdp', note: 'RISK: use SSH -L 13389:127.0.0.1:3389; do not expose 3389 publicly' });
        state.execLocation = { ...(state.execLocation || {}), xrdp: true };
      }
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'chrome') {
      const r = await runSafecodeItem('chrome', envSafecode.buildChromeScript(), /CHROME_OK|CHROME_ALREADY_OK/);
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'fcitx5') {
      const r = await runSafecodeItem('fcitx5', envSafecode.buildFcitx5Script(), /FCITX5_OK/);
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'webdav_stack') {
      const r = await runSafecodeItem('webdav_stack', envSafecode.buildWebdavStackScript(), /WEBDAV_STACK_OK/);
      if (r === 'ok') {
        state.ownedArtifacts.push({ type: 'remote_webdav', path: '$HOME/.takt/webdav', note: 'HIGH RISK anonymous loopback; SSH -L only' });
      }
      if (r === 'break') break;
      continue;
    }
    if (item.id === 'bbr_temp') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked' });
        continue;
      }
      if (item.sudo && String(state.preflight?.facts?.SUDO) !== 'yes') {
        item.status = 'blocked_no_sudo';
        results.push({ id: item.id, status: 'blocked_no_sudo', detail: '需要 sudo' });
        continue;
      }
      const script = envDesktop.buildBbrTempScript();
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      if (res.exitCode === 75 || /CANCELLED/.test(out)) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      const ok = res.exitCode === 0 && /BBR_TEMP_OK|BBR_ALREADY_OK/.test(out);
      item.status = ok ? 'done' : (/BBR_UNAVAILABLE/.test(out) ? 'failed_unavailable' : 'failed');
      if (ok) state.ownedArtifacts.push({ type: 'remote_sysctl_temp', path: '$HOME/.takt/bbr-original.txt', note: 'temporary BBR; rollback via recorded original' });
      results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 400) });
      if (!ok) { state.stage = 'failed'; state.lastError = 'bbr_temp failed'; saveState(state); break; }
      continue;
    }
    if (item.id === 'node' || item.id === 'claude') {
      if (item.blocked || String(item.status || '').startsWith('blocked_')) {
        results.push({ id: item.id, status: item.status || 'blocked', detail: item.reason || 'blocked by policy' });
        continue;
      }
      if (!item.artifact || !item.artifact.sha256 || !item.artifact.url) {
        item.status = 'failed';
        results.push({ id: item.id, status: 'failed', detail: 'plan missing pinned artifact' });
        state.stage = 'failed';
        state.lastError = item.id + ' missing pinned artifact';
        saveState(state);
        break;
      }
      const liveCancel = loadState();
      if (liveCancel.cancelRequested) {
        state.cancelRequested = true;
        item.status = 'cancelled';
        results.push({ id: item.id, status: 'cancelled' });
        state.stage = 'cancelled';
        saveState(state);
        break;
      }
      let script;
      try {
        script = item.id === 'node'
          ? installers.buildNodeInstallScript(item.artifact)
          : installers.buildClaudeInstallScript(item.artifact);
        installers.assertNoPipeInstall(script);
      } catch (e) {
        item.status = 'failed';
        results.push({ id: item.id, status: 'failed', detail: String(e.message || e) });
        state.stage = 'failed';
        state.lastError = String(e.message || e);
        saveState(state);
        break;
      }
      const res = await runner.ssh(state.connection, script);
      const out = `${res.stdout || ''}\n${res.stderr || ''}`;
      const cancelled = res.exitCode === 75 || /CANCELLED/.test(out);
      const hashFail = /sha256sum|Checksum verification failed/i.test(out) && res.exitCode !== 0;
      const probeFail = /NODE_PROBE_FAIL|CLAUDE_PROBE_FAIL/.test(out);
      const ok = res.exitCode === 0 && /NODE_INSTALL_OK|NODE_ALREADY_OK|CLAUDE_INSTALL_OK|CLAUDE_ALREADY_OK|CLAUDE_EXISTING_REUSE/.test(out);
      if (cancelled) {
        item.status = 'cancelled'; state.stage = 'cancelled'; state.cancelRequested = true;
        results.push({ id: item.id, status: 'cancelled', detail: out.slice(0, 400) });
        saveState(state); break;
      }
      if (!ok) {
        item.status = hashFail ? 'failed_hash' : probeFail ? 'failed_probe' : 'failed';
        state.stage = 'failed';
        state.lastError = `${item.id} install failed (exit=${res.exitCode})`;
        results.push({ id: item.id, status: item.status, detail: trust.redactSecrets(out).slice(0, 600) });
        saveState(state); appendLog(item.id + ' failed — stop remaining writes'); break;
      }
      item.status = 'done';
      state.ownedArtifacts.push({ type: 'remote_takt_tool', path: item.id === 'node' ? '$HOME/.takt/tools/node' : '$HOME/.takt/tools/claude', version: item.version, note: 'takt-owned user-level; reversible under ~/.takt' });
      results.push({ id: item.id, status: 'done', detail: trust.redactSecrets(out).slice(0, 400) });
      continue;
    }
    item.status = 'skipped_unknown';
    results.push({ id: item.id, status: 'skipped_unknown' });
  }

  state.plan.executionResults = results;
  if (state.stage !== 'cancelled') state.stage = 'verify';
  saveState(state);
  const idempotent = results.length > 0 && results.every((r) => r.resumed === true);
  appendLog(`execute finished${idempotent ? ' (idempotent resume)' : ''} ${results.map((r) => r.id + ':' + r.status).join(',')}`);
  return { state: publicState(state), results, idempotent };
}

async function collectEvidence(runner = defaultRunner()) {
  const state = loadState();
  if (!state.connection || !state.fingerprint?.confirmed) throw new Error('向导未就绪');
  const checks = {};
  const localRoute = state.route === 'local' || state.connection.host === 'local';

  if (localRoute) {
    const cliOut = probeLocalTool('claude', ['--version']);
    checks.cliRunnable = {
      ok: cliOut !== 'missing',
      detail: cliOut,
      location: 'windows-local',
    };
    let authText = '';
    let authExit = 1;
    try {
      const r = require('node:child_process').spawnSync('claude', ['auth', 'status'], { windowsHide: true, encoding: 'utf8', timeout: 12000 });
      authText = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      authExit = r.status == null ? 1 : r.status;
      if (r.error) { authText = 'NO_CLI'; authExit = 2; }
    } catch {
      authText = 'NO_CLI';
      authExit = 2;
    }
    const authVerdict = claudeAuth.interpretClaudeAuthStatus(authText, authExit);
    checks.authStatus = {
      ok: !!authVerdict.ok,
      detail: authText.slice(0, 2000),
      location: 'windows-local',
      exitCode: authExit,
      code: authVerdict.code,
      reason: authVerdict.reason,
      note: '本机路线：请在 Windows 完成本人官方登录。工具不代登。',
    };
    checks.tmuxAttachable = {
      ok: true,
      detail: '本机路线不要求远端 tmux',
      location: 'windows-local',
      skipped: true,
    };
  } else {
  // 1 CLI runnable
  const cli = await runner.ssh(state.connection, 'command -v claude >/dev/null && claude --version 2>&1 | head -3 || echo CLI_MISSING');
  checks.cliRunnable = {
    ok: cli.exitCode === 0 && !/CLI_MISSING/.test(cli.stdout),
    detail: (cli.stdout || cli.stderr).trim().slice(0, 300),
    location: state.route === 'vm' ? 'vm' : 'vps',
  };

  // 2 auth status — parse official JSON; never infer success from exit 0 or missing phrases
  const auth = await runner.ssh(state.connection, 'if command -v claude >/dev/null; then claude auth status 2>&1; else echo NO_CLI; exit 2; fi');
  const authText = String((auth.stdout || '') + (auth.stderr ? ('\n' + auth.stderr) : '')).trim();
  const authVerdict = claudeAuth.interpretClaudeAuthStatus(authText, auth.exitCode);
  checks.authStatus = {
    ok: !!authVerdict.ok,
    detail: authText.slice(0, 2000),
    location: state.route === 'vm' ? 'vm' : 'vps',
    exitCode: auth.exitCode,
    code: authVerdict.code,
    reason: authVerdict.reason,
    note: '最终以官方流程为准；工具不代登。loggedIn 不是 true 或 authMethod 为 none 时不能通过。',
  };

  // 3 tmux
  const tmux = await runner.ssh(state.connection, 'command -v tmux && tmux -V && tmux new-session -d -s takt_wizard_probe "sleep 2" && tmux has-session -t takt_wizard_probe && tmux kill-session -t takt_wizard_probe && echo TMUX_OK');
  checks.tmuxAttachable = {
    ok: /TMUX_OK/.test(tmux.stdout),
    detail: (tmux.stdout || tmux.stderr).trim().slice(0, 300),
    location: state.route === 'vm' ? 'vm' : 'vps',
  };
  }

  // 4 reverse entry loopback — check local MCP health (local evidence); VPS-side tunnel check separate
  let localMcp = { ok: false, detail: 'not checked' };
  try {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 1500);
    const res = await fetch(`http://127.0.0.1:${cfg.MCP_PORT}/health`, { signal: ac.signal });
    clearTimeout(t);
    localMcp = { ok: res.ok, detail: `local /health ${res.status}`, location: 'windows-loopback' };
  } catch (e) {
    localMcp = { ok: false, detail: String(e.message || e), location: 'windows-loopback' };
  }
  checks.reverseLoopbackLocal = localMcp;

  if (localRoute) {
    checks.reverseLoopbackViaVps = {
      ok: true,
      skipped: true,
      detail: '本机路线不需要 SSH 反向隧道',
      location: 'windows-local',
    };
    checks.localReadonlyTool = {
      ok: false,
      unverified: true,
      placeholder: true,
      detail: '本机路线下 MCP 只读工具仍为占位；不作为完成门禁。',
      location: 'windows-local',
    };
    checks.envHealth = {
      ok: true,
      detail: '本机路线跳过远端保活快照',
      level: 'ok',
      location: 'windows-local',
      skipped: true,
    };
    checks.egressIp = {
      ok: false,
      detail: '本机路线未在此步探测出口 IP（可按你的代理客户端自行核对）',
      ip: null,
      location: 'windows-local',
      skipped: true,
    };
    checks.novncAccess = {
      ok: true,
      skipped: true,
      detail: '本机路线不使用 VPS noVNC',
      location: 'windows-local',
    };
  } else {
  const remoteMcp = await runner.ssh(state.connection, `curl -fsS -m 2 http://127.0.0.1:${cfg.MCP_PORT}/health && echo MCP_TUNNEL_OK || echo MCP_TUNNEL_DOWN`);
  checks.reverseLoopbackViaVps = {
    ok: /MCP_TUNNEL_OK/.test(remoteMcp.stdout),
    detail: (remoteMcp.stdout || remoteMcp.stderr).trim().slice(0, 300),
    location: 'vps->windows-tunnel',
    note: '需本机已建立 ssh -R；未建隧道时失败属预期',
  };

  // 5 local readonly tool via MCP — only if token/local server available
  checks.localReadonlyTool = {
    ok: false,
    unverified: true,
    placeholder: true,
    detail: '尚未验证（尚不可用）：需在 MCP 已启动且隧道连通后才能调用只读工具。本步不做该项实测，不能当作已通过。',
    location: 'vps->windows-mcp',
  };

  // 5b environment health snapshot (informational; not a done-gate)
  const liveFactsCmd = [
    'echo MEM_AVAILABLE_MB="$(free -m 2>/dev/null | awk \'/^Mem:/{print $7}\')"',
    'echo SWAP_TOTAL_MB="$(free -m 2>/dev/null | awk \'/^Swap:/{print $2}\')"',
    'echo EARLYOOM="$(systemctl is-active earlyoom 2>/dev/null || echo missing)"',
    'echo BBR="$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo unknown)"',
  ].join('; ');
  const liveRes = await runner.ssh(state.connection, liveFactsCmd);
  const liveMap = parsePreflightStdout(liveRes.stdout || '');
  const live = envLiveness.parseLivenessFacts(liveMap);
  checks.envHealth = {
    ok: live.level !== 'critical',
    unverified: false,
    detail: live.summary,
    level: live.level,
    issues: live.issues,
    snapshot: {
      memAvailMb: live.memAvailMb,
      swapTotalMb: live.swapTotalMb,
      earlyoom: live.earlyoom,
      bbr: live.bbr,
    },
    location: 'vps',
    note: '保活快照仅供参考，不单独作为进入完成的依据。',
  };

  const eg = await runner.ssh(state.connection, 'curl -fsS -m 5 https://api.ipify.org 2>/dev/null || echo unknown');
  const egIp = String(eg.stdout || '').trim().split(/\s+/)[0] || 'unknown';
  checks.egressIp = {
    ok: eg.exitCode === 0 && egIp && egIp !== 'unknown',
    detail: egIp === 'unknown' ? '未能探测出口 IP' : `出口 IP：${egIp}（只读核对，不等于账号安全）`,
    ip: egIp !== 'unknown' ? egIp : null,
    location: 'vps',
    note: '不作为进入完成的硬门禁。',
  };

  const novncHint = envDesktop.buildSshForwardHint(state.connection);
  checks.novncAccess = {
    ok: true,
    unverified: !(state.ownedArtifacts || []).some((a) => a.type === 'remote_novnc') && String(state.preflight?.facts?.HAS_NOVNC || '') !== 'yes',
    detail: (state.ownedArtifacts || []).some((a) => a.type === 'remote_novnc') || String(state.preflight?.facts?.HAS_NOVNC || '') === 'yes'
      ? `远程桌面仅本机监听。在 Windows 执行：${novncHint.novncForward}，然后打开 ${novncHint.novncUrl}。远端先 ${novncHint.startRemote}`
      : '未安装 noVNC 栈时跳过；可在变更清单勾选「临时远程桌面」。',
    hint: novncHint,
    location: 'windows->vps-loopback',
  };
  }

  // 6 location labels
  checks.executionLocation = {
    ok: true,
    detail: claudeAuth.formatExecLocation(state.execLocation),
    location: 'meta',
  };

  state.evidence = { at: nowIso(), checks, verificationSource: 'live-ssh-if-connected', note: 'Fields reflect actual probe results; UI must not label mock as real.' };
  const ready = claudeAuth.requiredEvidenceReady({ checks });
  const criticalOk = !!ready.ok;
  state.stage = criticalOk ? 'done' : 'verify';
  saveState(state);
  appendLog(`evidence collected criticalOk=${criticalOk} missing=${(ready.missing || []).join(',')}`);
  return { state: publicState(state), evidence: state.evidence };
}

function publicState(state) {
  const s = loadState();
  const cur = state || s;
  const evidence = claudeAuth.sanitizeEvidence(cur.evidence);
  let stage = cur.stage;
  if (stage === 'done' && !claudeAuth.requiredEvidenceReady(evidence).ok) {
    stage = 'verify';
    cur.stage = 'verify';
    if (evidence) cur.evidence = evidence;
    try { saveState(cur); } catch {}
  }
  const routeMeta = envRoutes.normalizeRoute(cur.route);
  return {
    stage,
    updatedAt: cur.updatedAt,
    route: cur.route || null,
    routeMeta: routeMeta
      ? { id: routeMeta.id, label: routeMeta.label, short: routeMeta.short, needsRemoteSsh: routeMeta.needsRemoteSsh, blurb: routeMeta.blurb, connectLabel: routeMeta.connectLabel }
      : null,
    routeChoices: cur.routeChoices || null,
    routes: envRoutes.listRoutes(),
    steps: envRoutes.stepsForRoute(cur.route, cur.routeChoices),
    lastError: cur.lastError || null,
    lastErrorCode: cur.lastErrorCode || null,
    lastErrorNext: cur.lastErrorNext || null,
    connection: cur.connection
      ? (() => {
          const sec = creds.get(cur.connection);
          return {
            host: cur.connection.host,
            port: cur.connection.port,
            user: cur.connection.user,
            authMethod: cur.connection.authMethod,
            identityFile: cur.connection.identityFile || undefined,
            hasIdentityFile: Boolean(cur.connection.identityFile),
            hasSecret: Boolean(sec && (sec.password || sec.passphrase)),
            hasPassword: Boolean(sec && sec.password),
            hasPassphrase: Boolean(sec && sec.passphrase),
            savePasswordToDisk: !!cur.connection.savePasswordToDisk,
            persistDisk: !!(sec && sec.persistDisk) || !!cur.connection.savePasswordToDisk,
            configAlias: cur.connection.configAlias || undefined,
          };
        })()
      : null,
    fingerprint: cur.fingerprint
      ? {
          sha256: cur.fingerprint.sha256,
          confirmed: cur.fingerprint.confirmed,
          skipped: !!cur.fingerprint.skipped,
          keys: (cur.fingerprint.keys || []).map((k) => ({ type: k.type, sha256: k.sha256 })),
        }
      : null,
    preflight: cur.preflight
      ? {
          ...cur.preflight,
          liveness: cur.preflight.liveness || (cur.preflight.facts ? envLiveness.parseLivenessFacts(cur.preflight.facts) : null),
        }
      : null,
    plan: cur.plan
      ? {
          canAutoInstall: cur.plan.canAutoInstall,
          stopReason: cur.plan.stopReason,
          sudoRequired: cur.plan.sudoRequired,
          warnings: cur.plan.warnings,
          osInfo: cur.plan.osInfo,
          liveness: cur.plan.liveness || null,
          items: cur.plan.items,
          optionalCandidates: cur.plan.optionalCandidates || [],
          selectedOptionalIds: cur.plan.selectedOptionalIds || [],
          defaultOptionalIds: cur.plan.defaultOptionalIds || [],
          confirmed: cur.plan.confirmed,
          confirmToken: cur.plan.confirmToken || planConfirmToken(cur.plan, cur.connection, cur.plan.expiresAt),
          expiresAt: cur.plan.expiresAt || null,
          binding: cur.plan.binding || null,
          summary: cur.plan.summary || null,
          executionResults: cur.plan.executionResults || null,
          expired: !!(cur.plan.expiresAt && Date.parse(cur.plan.expiresAt) < Date.now()),
        }
      : null,
    evidence,
    lastProbe: cur.lastProbe || null,
    lastError: cur.lastError,
    execLocation: cur.execLocation,
    ownedArtifactCount: (cur.ownedArtifacts || []).length,
    logPath: LOG_FILE,
    runLog: cur.runLog || [],
    cancelRequested: !!cur.cancelRequested,
    sshHints: cur.connection ? envDesktop.buildSshForwardHint(cur.connection) : null,
    firewallPreview: cur.firewallPreview || null,
  };
}

function previewFirewall(input = {}) {
  const state = loadState();
  const sshPort = Number(input.sshPort || (state.connection && state.connection.port) || 22);
  const preview = envDesktop.buildFirewallPreview({
    adminNet: input.adminNet,
    sshPort,
  });
  state.firewallPreview = {
    ...preview,
    at: nowIso(),
    autoExecute: false,
  };
  saveState(state);
  appendLog(`firewall preview ok=${preview.ok} adminNet=${preview.adminNet || '-'}`);
  return { state: publicState(state), preview: state.firewallPreview };
}

function classifyScannedIdentity(host, port, scanned) {
  const lines = (scanned || []).map((k) => k.line).filter(Boolean);
  const conflict = trust.detectConflictsWithScannedKeys(host, port, lines);
  if (conflict.conflict) {
    return { status: 'conflict', label: '冲突，已阻止', message: conflict.message };
  }
  const st = trust.getTrustStatus(host, port);
  if (!st.trusted) {
    return { status: 'pending', label: '待核对', message: '已扫到主机指纹，但还不能算登录成功。请先人工对照并确认身份，确认前不会向这台主机发送登录凭据。' };
  }
  const by = st.fingerprintsByType || {};
  let matched = 0;
  for (const s of scanned || []) {
    if (s.type && by[s.type]) {
      if (by[s.type] !== s.sha256) {
        return { status: 'conflict', label: '冲突，已阻止', message: `指纹变更冲突：已存 ${s.type} ${by[s.type]}，扫描到 ${s.type} ${s.sha256}。已阻止发送凭据。` };
      }
      matched += 1;
    }
  }
  if (matched > 0) {
    return { status: 'trusted_match', label: '与已保存指纹一致', message: '主机身份与已保存指纹一致（未跳过核对）。可以在不修改服务器的前提下测试 SSH 账号。' };
  }
  return { status: 'pending', label: '待核对', message: '已有其他算法的指纹记录，但本次扫描没有可对照的同算法项。请先人工确认，确认前不会发送登录凭据。' };
}


function isTechnicalExceptionMessage(msg) {
  const s = String(msg || '');
  return /cannot read propert|typeerror|referenceerror|undefined is not|is not a function|unexpected token|syntaxerror/i.test(s);
}
function sectionStatus(section) {
  if (!section || typeof section !== 'object') return 'untested';
  const st = String(section.status || 'untested').trim();
  return st || 'untested';
}
function probeHasEvidence(probe) {
  if (!probe || typeof probe !== 'object') return false;
  const r = sectionStatus(probe.reachable || probe.network);
  const i = sectionStatus(probe.identity || probe.host || probe.hostIdentity);
  const a = sectionStatus(probe.auth || probe.account || probe.sshAuth);
  return [r, i, a].some((st) => st !== 'untested');
}
function humanizeWizardError(err) {
  const raw = err && (err.message || err.error) ? String(err.message || err.error) : String(err || '');
  let redacted = raw;
  try { redacted = trust.redactSecrets(raw); } catch {}
  if (isTechnicalExceptionMessage(redacted) || !String(redacted).trim()) {
    return {
      message: '测试未完成，没有得到可用结果。请重试。',
      next: '请再点「测试连接」。不会改服务器。',
      code: (err && err.code) || 'probe_failed',
      tech: String(redacted || '').slice(0, 200),
    };
  }
  return {
    message: String(redacted).slice(0, 220),
    next: (err && err.next) || '请查看说明后重试。不会改服务器。',
    code: (err && err.code) || 'probe_failed',
    tech: '',
  };
}
function markIncompleteProbe(probe, human) {
  const p = probe || emptyProbe();
  if (sectionStatus(p.reachable) === 'untested') {
    p.reachable = { status: 'failed', label: '未完成', detail: human.message };
  }
  if (sectionStatus(p.identity) === 'untested') {
    p.identity = { status: 'untested', label: '未测', detail: '这次没有得到可用的身份结果，不能判断是否已连上。' };
  }
  if (sectionStatus(p.auth) === 'untested') {
    p.auth = { status: 'untested', label: '未测', detail: '这次没有得到可用的账号认证结果。' };
  }
  p.next = human.next || '请重试「测试连接」。不能把这次不完整的结果说成已连上。';
  if (human.tech) p.tech = human.tech;
  return p;
}

function emptyProbe() {
  return {
    at: nowIso(),
    reachable: { status: 'untested', label: '未测', detail: '' },
    identity: { status: 'untested', label: '未测', detail: '' },
    auth: { status: 'untested', label: '未测', detail: '' },
    next: '',
    secretSent: false,
  };
}

function sanitizeProbe(probe) {
  const raw = JSON.stringify(probe || {});
  const clean = trust.redactSecrets(raw);
  try { return JSON.parse(clean); } catch { return probe; }
}

async function testConnection(input, runner = defaultRunner()) {
  const state = loadState();
  let host = String(input.host || '').trim();
  let user = String(input.user || '').trim() || 'root';
  let port = Number(input.port || 22);
  let authMethod = String(input.authMethod || (input.password ? 'password' : 'agent'));
  let identityFile = input.identityFile ? String(input.identityFile) : '';
  let configAlias = input.configAlias ? String(input.configAlias).trim() : '';
  if (authMethod === 'sshConfig') {
    if (!configAlias) throw new Error('请选择一个本机 OpenSSH config 中的主机别名（只读扫描，不会改你的配置）。');
    const alias = sshConfig.resolveAlias(configAlias);
    host = String(input.host || alias.hostName || alias.alias).trim();
    user = String(input.user || alias.user || user).trim() || 'root';
    port = Number(input.port || alias.port || port || 22);
    if (alias.identityFile && !identityFile) identityFile = alias.identityFile;
  }
  const validated = trust.validateSshTarget({ host, user, port, identityFile: (authMethod === 'identityFile' || identityFile) ? identityFile : '' });
  host = validated.host; user = validated.user; port = validated.port; identityFile = validated.identityFile || '';

  if (input.password || input.passphrase) {
    creds.remember({ host, user, port, authMethod, identityFile, configAlias }, {
      password: input.password ? String(input.password) : undefined,
      passphrase: input.passphrase ? String(input.passphrase) : undefined,
    });
  }

  const probe = emptyProbe();
  const prevFp = state.fingerprint;
  const sameHost = !!(state.connection && state.connection.host === host && Number(state.connection.port) === port);
  state.connection = { host, user, port, authMethod, identityFile: identityFile || undefined, configAlias: configAlias || undefined };
  state.lastError = null;
  state.lastErrorCode = null;
  state.lastErrorNext = null;
  state.lastProbe = probe;
  saveState(state);
  appendLog(`test-connection begin ${user}@${host}:${port} auth=${authMethod} (keyscan first, no claim of login)`);
  try {

  appendLog(`$ ssh-keyscan -p ${port} -T 5 -t rsa,ecdsa,ed25519 ${host}`);
  const scan = await runner.keyscan(host, port);
  {
    const errBrief = trust.redactSecrets(String(scan.stderr || '').trim()).slice(0, 240);
    const outBrief = trust.redactSecrets(String(scan.stdout || '').trim());
    const keyLines = outBrief ? outBrief.split(/\r?\n/).filter(Boolean).length : 0;
    appendLog(`  exit=${scan.exitCode} host_key_lines=${keyLines}${errBrief ? ` stderr=${errBrief}` : ''}`);
    if (keyLines > 0) {
      outBrief.split(/\r?\n/).filter(Boolean).slice(0, 6).forEach((ln) => appendLog(`  ${ln.slice(0, 220)}`));
    }
  }
  if (scan.exitCode !== 0 || !String(scan.stdout || '').trim()) {
    const classified = classifyKeyscanFailure(scan);
    probe.reachable = { status: 'unreachable', label: '不可达', detail: classified.message, code: classified.code };
    probe.identity = { status: 'skipped', label: '未测', detail: '还不能核对主机身份：服务器或 SSH 端口未能连通。' };
    probe.auth = { status: 'skipped', label: '尚未进行', detail: '还不能测试账号：先要服务器可达，并且已核对主机身份。不会把未连通说成登录成功。' };
    probe.next = classified.next || '请检查地址、端口和实例是否开机后重试。不会改你的服务器。';
    state.lastError = classified.message;
    state.lastErrorCode = classified.code;
    state.lastErrorNext = probe.next;
    state.lastProbe = sanitizeProbe(probe);
    saveState(state);
    const err = new Error(classified.message);
    err.code = classified.code;
    err.next = probe.next;
    err.probe = state.lastProbe;
    throw err;
  }

  const scanned = trust.parseKeyscanLines(scan.stdout);
  if (!scanned.length) {
    probe.reachable = { status: 'reachable', label: '端口可达', detail: '已联系到 SSH 端口，但没有识别到主机公钥。不会把端口可达说成登录成功。' };
    probe.identity = { status: 'failed', label: '无法识别', detail: '扫描结果中没有可识别的主机公钥。已阻止发送凭据。' };
    probe.auth = { status: 'skipped', label: '尚未进行', detail: '未发送登录凭据。' };
    probe.next = '请稍后重试「测试连接」。不要把端口可达当成登录成功。';
    state.lastProbe = sanitizeProbe(probe);
    state.lastError = probe.identity.detail;
    saveState(state);
    const err = new Error(probe.identity.detail);
    err.next = probe.next;
    err.probe = state.lastProbe;
    throw err;
  }

  probe.reachable = { status: 'reachable', label: '端口可达', detail: '已联系到 SSH 端口（只读探测，尚未登录）。' };
  const ident = classifyScannedIdentity(host, port, scanned);
  probe.identity = { status: ident.status, label: ident.label, detail: ident.message };

  const alreadyConfirmed = !!(sameHost && prevFp && prevFp.confirmed);
  const sameKeys = alreadyConfirmed && prevFp.sha256 && scanned.some((k) => k.sha256 === prevFp.sha256);
  state.fingerprint = {
    hostKeyLine: scanned[0].line,
    hostKeyLines: scanned.map((k) => k.line),
    keys: scanned.map((k) => ({ type: k.type, sha256: k.sha256 })),
    sha256: scanned[0].sha256,
    confirmed: !!(sameKeys && ident.status === 'trusted_match'),
    rawScan: trust.redactSecrets(scan.stdout).slice(0, 2000),
  };
  if (!state.fingerprint.confirmed && state.stage !== 'executing') {
    state.stage = ident.status === 'conflict' ? 'failed' : (state.stage === 'idle' || !state.stage || state.stage === 'failed' ? 'fingerprint' : state.stage);
  }

  if (ident.status === 'conflict') {
    probe.auth = { status: 'blocked', label: '已阻止', detail: '发现指纹冲突，未发送登录凭据。' };
    probe.next = '请先处理指纹冲突，不要盲点确认，也不要把扫到的指纹当成登录成功。';
    state.lastError = ident.message;
    state.lastErrorCode = 'fingerprint_conflict';
    state.lastErrorNext = probe.next;
    state.lastProbe = sanitizeProbe(probe);
    saveState(state);
    const err = new Error(ident.message);
    err.code = 'fingerprint_conflict';
    err.next = probe.next;
    err.probe = state.lastProbe;
    throw err;
  }

  if (ident.status !== 'trusted_match') {
    probe.auth = { status: 'skipped_pending_identity', label: '尚未进行', detail: '还不能测试 SSH 账号：需要先核对主机指纹。不会把扫到指纹说成登录成功。' };
    probe.next = '请点「下一步：核对指纹」，在控制台对照后确认。确认前不会向服务器发送密码或密钥。';
    state.lastProbe = sanitizeProbe(probe);
    saveState(state);
    return { ok: true, probe: state.lastProbe, state: publicState(state), fingerprint: publicState(state).fingerprint };
  }

  const conn = { host, user, port, authMethod, identityFile, configAlias };
  if (!creds.hasUsableSecret(conn)) {
    probe.auth = { status: 'skipped_missing_secret', label: '请先补填登录凭据', detail: '主机身份与已保存指纹一致，但当前会话没有可用的登录密码或密钥。请在本页补填后再测账号。不会改服务器。' };
    probe.next = '补填登录方式后再次点「测试连接」，也可以先去核对指纹。';
    state.lastProbe = sanitizeProbe(probe);
    saveState(state);
    return { ok: true, probe: state.lastProbe, state: publicState(state), fingerprint: publicState(state).fingerprint };
  }

  const remoteCmd = 'echo TAKT_AUTH_OK';
  appendLog(`$ ssh ${user}@${host} -p ${port} -- '${remoteCmd}'  (auth=${authMethod}; password/key not printed)`);
  const res = runner.ssh
    ? await runner.ssh(conn, remoteCmd)
    : await sshExec.execCommand(conn, remoteCmd, { timeoutMs: 20000 });
  const stdout = trust.redactSecrets(String((res && res.stdout) || ''));
  const stderr = trust.redactSecrets(String((res && res.stderr) || ''));
  appendLog(`  exit=${res && res.exitCode}`);
  if (stdout.trim()) appendLog(`  stdout=${stdout.trim().slice(0, 300)}`);
  if (stderr.trim()) appendLog(`  stderr=${stderr.trim().slice(0, 300)}`);
  probe.secretSent = true;
  if (res && res.exitCode === 0 && /TAKT_AUTH_OK/.test(stdout)) {
    probe.auth = { status: 'success', label: '账号可用', detail: 'SSH 账号认证成功（只读探测，没有安装或修改服务器）。' };
    probe.next = state.fingerprint.confirmed
      ? '连接测试完成。可以进入环境检查。'
      : '账号已能登录，但仍请到下一步确认列出的主机指纹（不会替你自动信任）。';
  } else {
    const classified = sshExec.classifyAuthFailure(stderr + '\n' + stdout, conn);
    probe.auth = { status: 'failed', label: '认证未成功', detail: classified.message || 'SSH 账号认证未成功。', code: classified.code };
    probe.next = classified.next || '请检查账号或密码后重试。不会改你的服务器。';
  }
  state.lastProbe = sanitizeProbe(probe);
  saveState(state);
  appendLog(`test-connection done reachable=${probe.reachable.status} identity=${probe.identity.status} auth=${probe.auth.status}`);
  return { ok: true, probe: state.lastProbe, state: publicState(state), fingerprint: publicState(state).fingerprint };

  } catch (e) {
    const human = humanizeWizardError(e);
    if (e && e.probe && probeHasEvidence(e.probe) && !isTechnicalExceptionMessage(e && e.message)) {
      if (!state.lastProbe) {
        state.lastProbe = sanitizeProbe(e.probe);
        saveState(state);
      }
      throw e;
    }
    const current = (probeHasEvidence(probe) ? probe : (e && e.probe)) || probe || emptyProbe();
    if (probeHasEvidence(current) && sectionStatus(current.auth) === 'untested' && isTechnicalExceptionMessage(e && e.message)) {
      current.auth = { status: 'failed', label: '认证未完成', detail: human.message };
      current.next = human.next;
      if (human.tech) current.tech = human.tech;
    }
    const saved = sanitizeProbe(probeHasEvidence(current) ? current : markIncompleteProbe(current, human));
    state.lastProbe = saved;
    state.lastError = human.message;
    state.lastErrorCode = human.code || (e && e.code) || 'probe_failed';
    state.lastErrorNext = human.next;
    saveState(state);
    const err = new Error(human.message);
    err.code = state.lastErrorCode;
    err.next = human.next;
    err.probe = saved;
    if (human.tech) err.tech = human.tech;
    throw err;
  }
}

async function rollbackOwned() {
  const state = loadState();
  const removed = [];
  for (const art of [...(state.ownedArtifacts || [])].reverse()) {
    if (art.type === 'file' && art.path && String(art.path).startsWith(cfg.WIZARD_DIR)) {
      try {
        await fsp.unlink(art.path);
        removed.push(art.path);
      } catch {}
    }
    // remote markers / packages: do not auto-purge user software
  }
  state.ownedArtifacts = [];
  state.stage = 'rolled_back';
  saveState(state);
  appendLog(`rollback removed ${removed.length} local owned files`);
  return { removed, note: '仅回滚本工具拥有且可逆的本地向导文件；不卸载远端 apt 包、不删用户数据' };
}

function resetWizardSoft() {
  // Keep address draft + route preferences. Only clear progress / fingerprints / plans.
  // Memory secrets without「落盘」勾选会丢；已落盘的密码会保留。
  const prev = loadState();
  try { creds.clearMemoryKeepingDisk(); } catch {}
  const state = emptyState();
  state.route = prev.route || null;
  state.routeChoices = prev.routeChoices || null;
  state.execLocation = prev.execLocation || state.execLocation;
  if (prev.connection && (prev.connection.host || prev.connection.user || prev.connection.identityFile || prev.connection.configAlias)) {
    state.connection = {
      host: prev.connection.host || '',
      user: prev.connection.user || '',
      port: prev.connection.port || 22,
      authMethod: prev.connection.authMethod || 'password',
      identityFile: prev.connection.identityFile || undefined,
      configAlias: prev.connection.configAlias || undefined,
      savePasswordToDisk: !!prev.connection.savePasswordToDisk,
    };
  }
  state.stage = state.route ? 'idle' : 'route';
  saveState(state);
  appendLog('soft reset (kept connection draft + route)');
  return publicState(state);
}

async function cancelWizard() {
  try { const st = loadState(); if (st.connection) creds.clear(st.connection); } catch {}
  const state = loadState();
  state.cancelRequested = true;
  if (state.activeJob && state.activeJob.pid) {
    try { process.kill(state.activeJob.pid); } catch {}
    appendLog('cancelled wizard job pid=' + state.activeJob.pid);
    state.activeJob = null;
  } else {
    appendLog('cancel requested (no active child pid; loop will stop before next write item)');
  }
  if (state.stage === 'executing') state.stage = 'cancelled';
  saveState(state);
  return publicState(state);
}

/** Ad-hoc remote script for maintain APIs (fingerprint must already be confirmed). */
async function runRemoteScript(remoteCmd, { timeoutMs = 120000, keepTail = false } = {}) {
  const state = loadState();
  if (!state.connection || !(state.fingerprint && state.fingerprint.confirmed)) {
    throw new Error('请先完成 SSH 连接与指纹确认');
  }
  let connForExec = state.connection;
  if (connForExec.authMethod === 'password' && !creds.hasUsableSecret(connForExec)) {
    let fallbackKey = '';
    try {
      const host = String(connForExec.host || '').trim();
      const user = String(connForExec.user || 'root').trim() || 'root';
      const port = Number(connForExec.port || 22) || 22;
      const listed = sshConfig.listHosts();
      const hosts = (listed && Array.isArray(listed.hosts)) ? listed.hosts : [];
      const hit = hosts.find((h) => h && h.usable !== false && h.identityFile
        && String(h.hostName || '').trim() === host
        && Number(h.port || 22) === port
        && (!h.user || String(h.user).trim() === user));
      if (hit && hit.identityFile) {
        let cand = String(hit.identityFile).trim().replace(/^["']|["']$/g, '');
        if (cand === '~') cand = os.homedir();
        else if (cand.startsWith('~/') || cand.startsWith('~\\')) cand = path.join(os.homedir(), cand.slice(2));
        if (cand && fs.existsSync(cand)) fallbackKey = cand;
      }
    } catch { /* ignore sshConfig lookup failure */ }
    if (!fallbackKey) {
      throw new Error('会话中没有可用 SSH 密码，请回向导重新输入');
    }
    connForExec = { ...connForExec, authMethod: 'identityFile', identityFile: fallbackKey };
  }
  const res = await sshExec.execCommand(connForExec, remoteCmd, { timeoutMs });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  appendLog('maintain remote script exit=' + res.exitCode);
  const redacted = trust.redactSecrets(out);
  const output = keepTail && redacted.length > 4000 ? redacted.slice(-4000) : redacted.slice(0, 4000);
  return {
    exitCode: res.exitCode,
    output,
    ok: res.exitCode === 0,
  };
}

/**
 * Prepare OpenSSH Host alias + credential keys so workbench can `ssh <alias>`.
 * Does not touch nodes.json — caller binds the returned fields onto a node.
 */
function prepareWorkbenchSshBind(connection, nodeId) {
  const conn = connection || {};
  const host = String(conn.host || '').trim();
  const user = String(conn.user || 'root').trim() || 'root';
  const port = Number(conn.port || 22);
  const authMethod = String(conn.authMethod || 'password');
  const identityFile = conn.identityFile ? String(conn.identityFile) : '';
  const existingAlias = conn.configAlias ? String(conn.configAlias).trim() : '';
  if (!host || host === 'local') {
    const err = new Error('还没有可用的服务器连接信息，请先完成连接步骤');
    err.code = 'finish_no_connection';
    throw err;
  }
  let sshHost;
  let managed = null;
  if (authMethod === 'sshConfig' && existingAlias) {
    sshHost = existingAlias;
  } else {
    const id = String(nodeId || 'node-1').replace(/[^a-zA-Z0-9_-]/g, '-') || 'node-1';
    sshHost = `takt-${id}`;
    managed = sshConfig.ensureManagedHost({
      alias: sshHost,
      hostName: host,
      user,
      port,
      identityFile: authMethod === 'identityFile' ? identityFile : '',
    });
  }
  const secret = creds.get({ host, user, port }) || creds.get({ host: sshHost, user, port });
  if (secret && (secret.password || secret.passphrase || secret.identityFile)) {
    const payload = {
      password: secret.password || undefined,
      passphrase: secret.passphrase || undefined,
      persistDisk: !!secret.persistDisk,
    };
    creds.remember({
      host: sshHost,
      user,
      port,
      authMethod: secret.authMethod || authMethod,
      identityFile: identityFile || secret.identityFile || '',
      configAlias: sshHost,
    }, payload);
    if (host !== sshHost) {
      creds.remember({
        host,
        user,
        port,
        authMethod: secret.authMethod || authMethod,
        identityFile: identityFile || secret.identityFile || '',
        configAlias: sshHost,
      }, payload);
    }
  }
  appendLog(`workbench bind prepared alias=${sshHost} ${user}@${host}:${port} auth=${authMethod}`);
  return {
    sshHost,
    sshUser: user,
    sshPort: port,
    hostName: host,
    authMethod,
    identityFile: identityFile || undefined,
    configAlias: sshHost,
    managed,
  };
}

function assertFinishReady(state) {
  const st = state || loadState();
  if (!(st.connection && st.connection.host && st.connection.host !== 'local')) {
    const err = new Error('还没有可用的服务器连接信息，请先完成连接步骤');
    err.code = 'finish_no_connection';
    throw err;
  }
  if (st.stage !== 'done' && st.stage !== 'verify') {
    const err = new Error('向导尚未完成到可进入工作台的步骤（当前：' + (st.stage || '?') + '）');
    err.code = 'finish_not_ready';
    throw err;
  }
  return st;
}

module.exports = {
  loadState,
  saveState,
  publicState,
  startConnection,
  testConnection,
  classifyScannedIdentity,
  probeHasEvidence,
  humanizeWizardError,
  isTechnicalExceptionMessage,
  confirmFingerprint,
  skipFingerprint,
  skipPreflight,
  skipInstallToVerify,
  setRoute,
  saveConnectionDraft,
  runLocalPreflight,
  runPreflight,
  confirmPlan,
  applyPlanOptions,
  previewFirewall,
  executePlan,
  collectEvidence,
  rollbackOwned,
  resetWizardSoft,
  cancelWizard,
  runRemoteScript,
  assertCanMutateRemote,
  assertPlanFresh,
  planConfirmToken,
  buildPlan,
  detectOsSupport,
  sha256FingerprintFromKeyLine: trust.sha256FingerprintFromKeyLine,
  parsePreflightStdout,
  defaultRunner,
  prepareWorkbenchSshBind,
  assertFinishReady,
  SUPPORTED_OS_HINTS,
  installers,
  catalog,
  envLiveness,
  envDesktop,
  envRoutes,
  STATE_FILE,
  LOG_FILE,
};