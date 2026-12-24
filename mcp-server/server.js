#!/usr/bin/env node
/**
 * ClaudeBridge (云桥台) — local MCP server ("mac-industrial-mcp")
 * --------------------------------------------------------------------------------------
 * Runs on YOUR machine (macOS) and is reverse-tunnelled (ssh -R) to every Linux node, so that
 * Claude Code running remotely can drive local applications and hardware:
 *   1. Blender            - bpy scripts, Metal GPU rendering, GUI launch
 *   2. FreeCAD            - freecadcmd parametric modeling, STEP inspection, GUI launch
 *   3. JLC EDA Pro (EasyEDA) - .epro/.epro2 parser & patcher, bridge scripts (optional external bridge)
 *   4. Local browser      - JS-rendered DOM dump, Markdown fetch, open URL
 *   5. Xcode / iPhone     - xcodebuild, xcrun devicectl, xctrace
 *   6. USB / serial       - enumeration and serial port I/O
 *   7. MCU flashing       - esptool / ESP-IDF, J-Link, dfu-util
 *   8. Host command bridge (mac_host_exec) and screen capture
 *   9. Built-in 3D model viewer at http://127.0.0.1:<port>/viewer
 *
 * Every tool is optional: tools whose application is not installed simply return an error message.
 * SECURITY: binds to 127.0.0.1 only and requires `Authorization: Bearer <token>` on /mcp
 * (token file: $CLAUDEBRIDGE_HOME/mcp-token). Do NOT expose this port to a network.
 */

const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');

const cfg = require('../config');
const privacy = require('./privacy-shield');
const { createLocalJobManager } = require('./local-jobs');
const { createLocalMcpProxy } = require('./local-mcp-proxy');
const { buildSpawnSpec } = require('./lazy-mcp-stdio-proxy');
const rtkWrap = require('./rtk-wrap');
let uiPrefs = null;
try {
  uiPrefs = require('../server/ui-prefs');
} catch {
  uiPrefs = null;
}

const MAC_WORK_DIR = cfg.DEFAULT_WORK_DIR;
const NODES_CONFIG_PATH = cfg.NODES_FILE;
const LINUX_WORK_DIR = '/root/work';
const LINUX_ALT_WORK_DIR = '/home/ubuntu/work';
const PORT = cfg.MCP_PORT;
const BIND_HOST = cfg.MCP_HOST;
const EDA_PORT = cfg.EDA_PORT;
const SYNCTHING_URL = cfg.SYNCTHING_URL;
const SSH_SOCKET_DIR = cfg.SSH_SOCKET_DIR;
const MCP_TOKEN = cfg.getMcpToken();
fs.mkdirSync(SSH_SOCKET_DIR, { recursive: true });

const PATHS = {
  blenderBin: '/Applications/Blender.app/Contents/MacOS/Blender',
  blenderApp: '/Applications/Blender.app',
  freecadCmd: '/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd',
  freecadApp: '/Applications/FreeCAD.app',
  jlcedaApp: '/Applications/嘉立创EDA(专业版).app',
  chromeBin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  xcodeBuild: '/usr/bin/xcodebuild',
  xcrun: '/usr/bin/xcrun',
  jlinkExe: '/usr/local/bin/JLinkExe',
  dfuUtil: '/opt/homebrew/bin/dfu-util',
  esptoolPy: path.join(cfg.ESP_PYTHON_ENV, 'bin/esptool.py'),
  espPython: path.join(cfg.ESP_PYTHON_ENV, 'bin/python'),
};

fs.mkdirSync(MAC_WORK_DIR, { recursive: true });

function assertDarwinTool(toolName) {
  if (process.platform !== 'darwin') {
    throw new Error(toolName + ' is macOS-only (current: ' + process.platform + '). Windows host will not call osascript/open/screencapture/Xcode/Blender.app paths.');
  }
}

function getLocalToolsConfig() {
  try {
    if (uiPrefs && typeof uiPrefs.load === 'function') {
      const p = uiPrefs.load();
      return uiPrefs.normalizeLocalTools(p && p.localTools);
    }
  } catch {}
  return { godotBin: '', blenderBin: '', customTools: [] };
}

function getActiveWorkDir() {
  try {
    if (uiPrefs && typeof uiPrefs.load === 'function') {
      const p = uiPrefs.load();
      if (p && p.workDir && fs.existsSync(p.workDir)) return p.workDir;
    }
  } catch {}
  const node = getActiveNodeConfig();
  return (node && node.localWorkDir) || MAC_WORK_DIR;
}

function normalizePathKey(p) {
  return process.platform === 'win32' ? String(p).toLowerCase() : String(p);
}

function isPathWithinRoot(candidate, root) {
  const cand = normalizePathKey(path.resolve(candidate));
  const rt = normalizePathKey(path.resolve(root));
  if (cand === rt) return true;
  const sep = path.sep;
  const prefix = rt.endsWith(sep) ? rt : rt + sep;
  return cand.startsWith(prefix);
}

function getAuthorizedLocalRoots() {
  // 2s TTL cache + chatsDir + virtual path metadata (privacy shield)
  return privacy.buildAuthorizedRoots(uiPrefs, getActiveWorkDir);
}

function mapRemotePrefixToRelative(p) {
  const s = String(p || '').trim();
  if (!s.startsWith('/')) return null;
  for (const n of loadConfiguredNodes()) {
    const rDir = (n.remoteWorkDir || '').replace(/\/+$/, '');
    if (rDir && (s === rDir || s.startsWith(rDir + '/'))) {
      return s.slice(rDir.length).replace(/^\/+/, '');
    }
  }
  for (const fixed of [LINUX_WORK_DIR, LINUX_ALT_WORK_DIR, '/home/ubuntu/Projects']) {
    if (s === fixed || s.startsWith(fixed + '/')) {
      return s.slice(fixed.length).replace(/^\/+/, '');
    }
  }
  const m = s.match(/^\/home\/[^/]+\/work(?:\/(.*))?$/);
  if (m) return m[1] || '';
  return null;
}

function resolveAuthorizedLocalPath(inputPath = '', opts = {}) {
  const allRoots = getAuthorizedLocalRoots();
  // 通用代码文件工具排除 chats 根（私钥等仅允许 local_chats_* 访问）
  const roots = opts.allowChats
    ? allRoots
    : allRoots.filter((r) => r.role !== 'chats');
  if (!roots.length) {
    throw new Error('尚未配置任何已授权的本机项目目录，请在云桥台「目录与设置」中配置主目录或关联子目录。');
  }
  const ws = roots.find((r) => r.role === 'workspace') || roots[0];
  const activeRoot = (ws && ws.rawPath) || getActiveWorkDir() || roots[0].rawPath;
  const raw = String(inputPath || '').trim();

  // 拒绝 .ssh 与私钥/证书等隐私保护路径
  const rawNorm = raw.replace(/\\/g, '/');
  if (privacy.isBlockedSecretPath(raw) || /(^|\/)\.ssh(\/|$)/i.test(rawNorm) || /(^|[\\/])\.ssh([\\/]|$)/i.test(raw)) {
    throw new Error('拒绝访问：路径命中隐私/私钥保护规则（禁止访问 .ssh、密钥、证书与敏感目录）。');
  }
  if (!opts.allowChats && (rawNorm === '/chats' || rawNorm.startsWith('/chats/'))) {
    throw new Error('拒绝访问：聊天目录请使用 local_chats_* 工具，不能经通用代码文件工具读取。');
  }

  let candidate;
  if (!raw) {
    candidate = activeRoot;
  } else {
    const virt = privacy.parseVirtualInput(raw, roots, activeRoot);
    if (virt) {
      if (!opts.allowChats && virt.via === 'chats') {
        throw new Error('拒绝访问：聊天目录请使用 local_chats_* 工具。');
      }
      candidate = virt.candidate;
    } else {
      const remoteRel = mapRemotePrefixToRelative(raw);
      if (remoteRel !== null) {
        candidate = path.resolve(activeRoot, remoteRel);
      } else if (/^[A-Za-z]:/.test(raw) || path.isAbsolute(raw)) {
        candidate = path.resolve(raw);
      } else {
        candidate = path.resolve(activeRoot, raw);
      }
    }
  }

  const candNorm = String(candidate).replace(/\\/g, '/');
  if (privacy.isBlockedSecretPath(candidate) || /(^|\/)\.ssh(\/|$)/i.test(candNorm)) {
    throw new Error('拒绝访问：路径命中隐私/私钥保护规则（禁止访问 .ssh、密钥、证书与敏感目录）。');
  }

  const lexicalAllowed = roots.some((r) => isPathWithinRoot(candidate, r.rawPath) || isPathWithinRoot(candidate, r.realPath));
  if (!lexicalAllowed) {
    throw new Error(
      `拒绝访问：路径不在已授权沙箱内。请使用 /workspace 或 /extra/<alias> 虚拟路径。`
    );
  }

  if (fs.existsSync(candidate)) {
    let realTarget = candidate;
    try { realTarget = fs.realpathSync(candidate); } catch { realTarget = candidate; }
    if (privacy.isBlockedSecretPath(realTarget) || /(^|[\\/])\.ssh([\\/]|$)/i.test(String(realTarget))) {
      throw new Error('拒绝访问：路径命中隐私/私钥保护规则（禁止访问 .ssh、密钥、证书与敏感目录）。');
    }
    const realAllowed = roots.some((r) => isPathWithinRoot(realTarget, r.realPath) || isPathWithinRoot(realTarget, r.rawPath));
    if (!realAllowed) {
      throw new Error(`拒绝访问：路径解析真实目标超出已授权本机项目目录范围。`);
    }
    return candidate;
  }

  if (opts.mustExist) {
    throw new Error(`路径不存在：${privacy.toVirtualPath(candidate, allRoots)}`);
  }

  let ancestor = path.dirname(candidate);
  while (ancestor && !fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (!ancestor || !fs.existsSync(ancestor)) {
    throw new Error(`拒绝访问：父目录不存在`);
  }
  let realAnc = ancestor;
  try { realAnc = fs.realpathSync(ancestor); } catch { realAnc = ancestor; }
  const ancAllowed = roots.some((r) => isPathWithinRoot(realAnc, r.realPath) || isPathWithinRoot(realAnc, r.rawPath));
  if (!ancAllowed) {
    throw new Error(`拒绝访问：父目录真实路径超出已授权本机项目目录范围。`);
  }
  return candidate;
}

function resolveBlenderBin() {
  const lt = getLocalToolsConfig();
  if (lt.blenderBin && fs.existsSync(lt.blenderBin)) return lt.blenderBin;
  if (process.platform === 'darwin' && fs.existsSync(PATHS.blenderBin)) return PATHS.blenderBin;
  if (uiPrefs && typeof uiPrefs.detectLocalTools === 'function') {
    const det = uiPrefs.detectLocalTools();
    if (det && det.blenderBin && fs.existsSync(det.blenderBin)) return det.blenderBin;
  }
  throw new Error('未配置有效的本机 Blender 路径。请在云桥台「本机桥接 → 方案 A → 配置详情」中配置 blender.exe 路径。');
}

function resolveGodotBin() {
  const lt = getLocalToolsConfig();
  if (lt.godotBin && fs.existsSync(lt.godotBin)) return lt.godotBin;
  if (uiPrefs && typeof uiPrefs.detectLocalTools === 'function') {
    const det = uiPrefs.detectLocalTools();
    if (det && det.godotBin && fs.existsSync(det.godotBin)) return det.godotBin;
  }
  throw new Error('未配置有效的本机 Godot 路径。请在云桥台「本机桥接 → 方案 A → 配置详情」中配置 Godot 可执行文件（推荐 *_console.exe）。');
}

function resolveCustomTool(toolId) {
  const id = String(toolId || '').trim().toLowerCase();
  const lt = getLocalToolsConfig();
  const found = (lt.customTools || []).find((t) => String(t.id || '').toLowerCase() === id);
  if (!found) {
    throw new Error(`未在白名单中找到工具 "${toolId}"。请在云桥台「本机桥接 → 方案 A → 配置详情」中添加后重试。`);
  }
  if (!found.exe || !fs.existsSync(found.exe)) {
    throw new Error(`工具 "${found.name}" 的路径不存在：${found.exe || '(空)'}`);
  }
  return found;
}

function mapCliPathArg(raw) {
  return resolveAuthorizedLocalPath(String(raw || ''), { mustExist: false });
}

function resolveAuthorizedCwd(rawCwd) {
  if (!rawCwd) {
    return resolveAuthorizedLocalPath('', { mustExist: true });
  }
  return resolveAuthorizedLocalPath(String(rawCwd), { mustExist: true });
}

function whichOnPath(names) {
  const list = Array.isArray(names) ? names : [names];
  const pathEnv = String(process.env.PATH || '');
  const seps = process.platform === 'win32' ? ';' : ':';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = pathEnv.split(seps).filter(Boolean);
  for (const name of list) {
    if (!name) continue;
    if (path.isAbsolute(name) && fs.existsSync(name)) return name;
    for (const dir of dirs) {
      for (const ext of exts) {
        const cand = path.join(dir, name + (name.endsWith(ext) ? '' : ext));
        try {
          if (fs.existsSync(cand)) return cand;
        } catch { /* */ }
      }
    }
  }
  return null;
}

function resolveDevBin(kind) {
  const k = String(kind || '').toLowerCase();
  const map = {
    python: process.platform === 'win32' ? ['python.exe', 'python', 'py.exe', 'py'] : ['python3', 'python'],
    node: process.platform === 'win32' ? ['node.exe', 'node'] : ['node'],
    npm: process.platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'],
    npx: process.platform === 'win32' ? ['npx.cmd', 'npx'] : ['npx'],
    uv: process.platform === 'win32' ? ['uv.exe', 'uv'] : ['uv'],
    uvx: process.platform === 'win32' ? ['uvx.exe', 'uvx'] : ['uvx'],
    git: process.platform === 'win32' ? ['git.exe', 'git'] : ['git'],
    ffmpeg: process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg'] : ['ffmpeg'],
    dotnet: process.platform === 'win32' ? ['dotnet.exe', 'dotnet'] : ['dotnet'],
  };
  const names = map[k];
  if (!names) throw new Error(`不支持的开发工具种类：${kind}（仅 python/git/node/npm/npx/uv/uvx/ffmpeg/dotnet）`);
  let hit = whichOnPath(names);
  if (!hit && (k === 'uv' || k === 'uvx')) {
    const localBin = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? `${k}.exe` : k);
    if (fs.existsSync(localBin)) hit = localBin;
  }
  if (!hit) throw new Error(`本机未找到 ${k} 可执行文件（请安装并确保在 PATH 中）`);
  return hit;
}

const GIT_ALLOWED_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'ls-files', 'rev-parse', 'branch', 'blame', 'describe',
  'shortlog', 'ls-tree', 'cat-file', 'name-rev', 'symbolic-ref', 'rev-list', 'reflog',
  'add', 'commit', 'stash', 'restore', 'rm', 'mv', 'reset', 'clean', 'checkout', 'switch',
  'tag', 'init', 'write-tree', 'read-tree', 'update-index', 'hash-object', 'diff-index',
  'diff-files', 'diff-tree',
]);
const GIT_DENIED_SUBCOMMANDS = new Set([
  'push', 'fetch', 'pull', 'clone', 'remote', 'config', 'credential', 'credential-manager',
  'submodule', 'request-pull', 'send-email', 'svn', 'archive', 'bundle', 'daemon',
]);

function assertSafeGitArgs(cliArgs) {
  const args = Array.isArray(cliArgs) ? cliArgs.map((x) => String(x)) : [];
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const a = args[i];
    if (a === '-c' || a === '--config') {
      throw new Error('git -c/--config 已禁用（防凭证与远程配置泄露）');
    }
    if (a.startsWith('--upload-pack') || a.startsWith('--receive-pack') || a.startsWith('--exec=')) {
      throw new Error(`禁止的 git 选项：${a}`);
    }
    i += 1;
  }
  const sub = String(args[i] || '').toLowerCase();
  if (!sub) throw new Error('请提供 git 子命令');
  if (GIT_DENIED_SUBCOMMANDS.has(sub)) {
    throw new Error(`禁止的 git 子命令：${sub}（仅允许本地只读/暂存，严禁 push/fetch/pull/clone/remote/config/credential）`);
  }
  if (!GIT_ALLOWED_SUBCOMMANDS.has(sub)) {
    throw new Error(`未放行的 git 子命令：${sub}`);
  }
  // stash push/pop/apply/drop are local; only block remote verbs as the primary subcommand (already denied)
  if (sub !== 'stash') {
    for (const a of args.slice(i + 1)) {
      const t = String(a).toLowerCase();
      if (t === 'push' || t === 'fetch' || t === 'pull' || t === 'clone') {
        throw new Error(`禁止的 git 参数：${a}`);
      }
      if (GIT_DENIED_SUBCOMMANDS.has(t)) throw new Error(`禁止的 git 参数：${a}`);
    }
  }
  return args;
}

function assertSafeFfmpegArgs(cliArgs) {
  const args = cliArgs.map(String);
  const blocked = new Set(['gdigrab', 'dshow', 'x11grab', 'avfoundation', 'kmsgrab', 'v4l2', 'alsa', 'pulse', 'lavfi']);
  for (let i = 0; i < args.length; i++) {
    const flag = args[i].toLowerCase();
    if (/^-f(?::[^=]+)?(?:=|$)/.test(flag)) {
      const format = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : String(args[i + 1] || '').toLowerCase();
      if (format.split(',').some((f) => blocked.has(f.trim()))) throw new Error('Forbidden ffmpeg capture input: ' + format);
    }
  }
  if (!args.some((a) => /^-map_metadata(?::|=|$)/i.test(a)) && args.length && (args[args.length - 1] === '-' || !args[args.length - 1].startsWith('-'))) {
    args.splice(args.length - 1, 0, '-map_metadata', '-1');
  }
  return args;
}

function assertSafeDotnetArgs(cliArgs) {
  const args = cliArgs.map(String);
  if (!new Set(['build', 'test', 'format', 'clean', 'list', '--version']).has(args[0])) {
    throw new Error('Forbidden dotnet subcommand (build/test/format/clean/list/--version only)');
  }
  return args;
}

function readPngSize(buf) {
  if (!buf || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf[1] !== 0x50) return null;
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

async function scaleImageFileIfNeeded(absPath, maxDim, opts = {}) {
  const original = { path: absPath, isTemp: false, mime: null };
  const dim = Math.max(0, Math.floor(Number(maxDim) || 0));
  const preferJpegOverBytes = Number(opts && opts.preferJpegOverBytes) || 0;
  const ext = path.extname(absPath).toLowerCase();
  const raw = await fsp.readFile(absPath);
  const size = readPngSize(raw);
  const wantJpegTranscode = ext === '.png' && preferJpegOverBytes > 0 && raw.length > preferJpegOverBytes;
  const needScale = dim > 0 && (!size || size.w > dim || size.h > dim);
  if (!wantJpegTranscode && !needScale) return original;
  let ffmpegBin = null;
  try { ffmpegBin = resolveDevBin('ffmpeg'); } catch { return original; }
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'takt-image-'));
  const asJpeg = wantJpegTranscode || ext === '.jpg' || ext === '.jpeg';
  const outPath = path.join(tempDir, asJpeg ? 'scaled.jpg' : 'scaled.png');
  const effDim = dim > 0 ? dim : 1280;
  let keepTemp = false;
  try {
    const ffArgs = [
      '-y', '-i', absPath,
      '-vf', "scale='min(" + effDim + ",iw)':'min(" + effDim + ",ih)':force_original_aspect_ratio=decrease",
      ...(asJpeg ? ['-q:v', '4'] : []),
      '-map_metadata', '-1', outPath,
    ];
    const res = await runCommand(ffmpegBin, ffArgs, { timeoutMs: 60000 });
    if (res.exitCode !== 0 || !fs.existsSync(outPath)) return original;
    if (wantJpegTranscode) {
      const outStat = await fsp.stat(outPath);
      if (outStat.size >= raw.length) return original;
    }
    keepTemp = true;
    return { path: outPath, isTemp: true, mime: asJpeg ? 'image/jpeg' : 'image/png' };
  } finally {
    if (!keepTemp) await fsp.rm(tempDir, { recursive: true, force: true });
  }
}

async function loadStrippedImageContent(absPath, mimeHint) {
  const ext = path.extname(absPath).toLowerCase();
  const mime = mimeHint || (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
  const buf = privacy.stripImageMetadata(await fsp.readFile(absPath));
  return { type: 'image', data: buf.toString('base64'), mimeType: mime };
}

async function loadScaledImageContent(absPath, maxDim, mimeHint, opts = {}) {
  const scaled = await scaleImageFileIfNeeded(absPath, maxDim, opts);
  try {
    return await loadStrippedImageContent(scaled.path, scaled.mime || mimeHint);
  } finally {
    if (scaled.isTemp) await fsp.rm(path.dirname(scaled.path), { recursive: true, force: true });
  }
}

const localJobs = createLocalJobManager({
  privacy,
  resolveAuthorizedLocalPath,
  resolveAuthorizedCwd,
  resolveGodotBin,
  resolveBlenderBin,
  resolveDevBin,
  mapCliPathArg,
  assertSafeGitArgs,
  assertSafeFfmpegArgs,
  assertSafeDotnetArgs,
  getAuthorizedLocalRoots,
  loadScaledImageContent,
});
function cleanupLocalJobsOnExit() {
  try { localJobs.cleanupAll(); } catch { /* ignore */ }
}
process.on('exit', cleanupLocalJobsOnExit);
// A listener suppresses Node's default signal exit, so exit explicitly after cleanup.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    cleanupLocalJobsOnExit();
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}

let activeMcpNodeId = null;

function loadConfiguredNodes() {
  try {
    if (fs.existsSync(NODES_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(NODES_CONFIG_PATH, 'utf8'));
      if (parsed && Array.isArray(parsed.nodes) && parsed.nodes.length > 0) {
        return parsed.nodes;
      }
    }
  } catch {}
  return [
    {
      id: cfg.PRIMARY_NODE_ID,
      name: 'Linux 节点 1',
      badge: 'LX-1',
      sshHost: '',
      remoteWorkDir: LINUX_WORK_DIR,
      localWorkDir: MAC_WORK_DIR,
      localWorkAlias: 'work',
      syncthingFolderId: 'takt-work',
      syncthingDeviceId: '',
      enabled: false,
    },
  ];
}

function getActiveNodeConfig(nodeId = activeMcpNodeId) {
  const nodes = loadConfiguredNodes();
  if (nodeId) {
    const found = nodes.find((n) => n.id === nodeId || n.sshHost === nodeId || n.localWorkAlias === nodeId);
    if (found) return found;
  }
  return nodes[0];
}

function resolveWorkPath(inputPath = '') {
  const node = getActiveNodeConfig();
  const primaryLocalDir = getActiveWorkDir() || (node && node.localWorkDir) || MAC_WORK_DIR;
  const primaryRemoteDir = ((node && node.remoteWorkDir) || LINUX_WORK_DIR).replace(/\/+$/, '');
  if (!inputPath) return primaryLocalDir;

  let p = String(inputPath).trim();
  let rel = null;

  if (p === cfg.TAKT_HOME || p.startsWith(cfg.TAKT_HOME + path.sep)) {
    return path.resolve(p);
  }
  if (cfg.WORKSPACE_LINK_DIR && (p === cfg.WORKSPACE_LINK_DIR || p.startsWith(cfg.WORKSPACE_LINK_DIR + path.sep))) {
    const rest = p.slice(cfg.WORKSPACE_LINK_DIR.length).replace(/^\/+/, '');
    return path.resolve(cfg.TAKT_HOME, rest);
  }
  for (const n of loadConfiguredNodes()) {
    const rDir = (n.remoteWorkDir || '').replace(/\/+$/, '');
    if (rDir && rDir !== '/root/work' && (p === rDir || p.startsWith(rDir + '/'))) {
      const rRel = p.slice(rDir.length).replace(/^\/+/, '');
      return path.join(getActiveWorkDir() || n.localWorkDir || primaryLocalDir, rRel);
    }
  }
  const remoteRel = mapRemotePrefixToRelative(p);
  if (remoteRel !== null) {
    rel = remoteRel;
  } else if (!/^[A-Za-z]:/.test(p) && !path.isAbsolute(p)) {
    rel = p;
  }

  if (rel !== null) {
    const cand = path.join(primaryLocalDir, rel);
    if (fs.existsSync(cand)) return cand;
    // Also check across all other configured localWorkDirs (work, work2, work3...) if the file exists there
    for (const n of loadConfiguredNodes()) {
      if (n.localWorkDir) {
        const alt = path.join(n.localWorkDir, rel);
        if (fs.existsSync(alt)) return alt;
      }
    }
    return cand;
  }

  return p;
}

function rewriteScriptPaths(code = '') {
  const node = getActiveNodeConfig();
  const primaryLocalDir = (node && node.localWorkDir) || MAC_WORK_DIR;
  const primaryRemoteDir = ((node && node.remoteWorkDir) || LINUX_WORK_DIR).replace(/\/+$/, '');
  let out = String(code);
  if (primaryRemoteDir && primaryRemoteDir !== '/root/work') {
    out = out.replaceAll(primaryRemoteDir, primaryLocalDir);
  }
  return out
    .replaceAll('/root/work', primaryLocalDir)
    .replaceAll('/home/ubuntu/work', primaryLocalDir)
    .replaceAll('/home/ubuntu/Projects', primaryLocalDir);
}

/**
 * In-process HTTP for loopback health / Syncthing / EasyEDA bridge.
 * Avoids spawning curl.exe (Windows Terminal flash every watchdog tick).
 */
function httpRequest(url, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 2000);
  const method = String(options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  const body = options.body != null ? String(options.body) : null;
  if (body != null && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let u;
    try {
      u = new URL(url);
    } catch (err) {
      finish({ exitCode: -1, statusCode: 0, stdout: '', stderr: err.message, timedOut: false });
      return;
    }
    if (u.protocol !== 'http:') {
      finish({ exitCode: -1, statusCode: 0, stdout: '', stderr: `unsupported protocol ${u.protocol}`, timedOut: false });
      return;
    }
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          finish({
            exitCode: 0,
            statusCode: res.statusCode || 0,
            stdout: data,
            stderr: '',
            timedOut: false,
          });
        });
      }
    );
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ exitCode: -1, statusCode: 0, stdout: '', stderr: 'timeout', timedOut: true });
    });
    req.on('error', (err) => {
      finish({ exitCode: -1, statusCode: 0, stdout: '', stderr: err.message || String(err), timedOut: false });
    });
    if (body != null) req.write(body);
    req.end();
  });
}

function runCommand(cmd, args, options = {}) {
  const executable = path.basename(String(cmd).replace(/\\/g, '/')).toLowerCase().replace(/\.exe$/, '');
  if (executable === 'ffmpeg') args = assertSafeFfmpegArgs(args);
  if (executable === 'dotnet') args = assertSafeDotnetArgs(args);
  const timeoutMs = options.timeoutMs || 180000;
  const cwd = options.cwd || MAC_WORK_DIR;
  const isBgSsh = cmd === 'ssh' && Array.isArray(args) && args.includes('-Nf');
  const env = privacy.buildSanitizedToolEnv({
    PATH: process.platform === 'win32'
      ? (process.env.PATH || '')
      : `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH || ''}`,
    ...(options.env || {}),
    ...(options.extraEnv || {}),
  });
  const stdio = isBgSsh ? 'ignore' : ['ignore', 'pipe', 'pipe'];
  const spec = buildSpawnSpec(cmd, args);
  return new Promise((resolve) => {
    let child;
    try {
      child = options.showWindow
        ? spawn(spec.command, spec.args, { /* intentional-gui */
          cwd,
          windowsHide: false,
          shell: false,
          env,
          stdio,
          ...(spec.spawnOptions || {}),
        })
        : spawn(spec.command, spec.args, {
          cwd,
          windowsHide: true,
          shell: false,
          env,
          stdio,
          ...(spec.spawnOptions || {}),
        });
    } catch (err) {
      resolve({ exitCode: -1, stdout: '', stderr: err && err.message ? err.message : String(err), timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const MAX_CMD_OUTPUT_CHARS = 16 * 1024 * 1024;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) {
        try {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } catch { /* ignore */ }
      }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }, timeoutMs);

    if (child.stdout) {
      child.stdout.on('error', () => {});
      child.stdout.on('data', (d) => {
        if (stdout.length >= MAX_CMD_OUTPUT_CHARS) return;
        const txt = Buffer.isBuffer(d) ? stdoutDecoder.write(d) : String(d);
        stdout = (stdout + txt).slice(0, MAX_CMD_OUTPUT_CHARS);
      });
    }
    if (child.stderr) {
      child.stderr.on('error', () => {});
      child.stderr.on('data', (d) => {
        if (stderr.length >= MAX_CMD_OUTPUT_CHARS) return;
        const txt = Buffer.isBuffer(d) ? stderrDecoder.write(d) : String(d);
        stderr = (stderr + txt).slice(0, MAX_CMD_OUTPUT_CHARS);
      });
    }
    child.on('error', (err) => {
      clearTimeout(timer);
      const outTail = stdoutDecoder.end();
      const errTail = stderrDecoder.end();
      if (outTail && stdout.length < MAX_CMD_OUTPUT_CHARS) stdout = (stdout + outTail).slice(0, MAX_CMD_OUTPUT_CHARS);
      if (errTail && stderr.length < MAX_CMD_OUTPUT_CHARS) stderr = (stderr + errTail).slice(0, MAX_CMD_OUTPUT_CHARS);
      resolve({ exitCode: -1, stdout, stderr: stderr + '\n' + err.message, timedOut });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const outTail = stdoutDecoder.end();
      const errTail = stderrDecoder.end();
      if (outTail && stdout.length < MAX_CMD_OUTPUT_CHARS) stdout = (stdout + outTail).slice(0, MAX_CMD_OUTPUT_CHARS);
      if (errTail && stderr.length < MAX_CMD_OUTPUT_CHARS) stderr = (stderr + errTail).slice(0, MAX_CMD_OUTPUT_CHARS);
      resolve({ exitCode: code == null ? (timedOut || signal ? -1 : 0) : code, stdout, stderr, timedOut });
    });
  });
}

// ============================================================================
// MCP Tool Definitions (19 Tools covering 3D/CAD/EDA/Browser/Xcode/USB/Flashing)
// ============================================================================
const TOOLS = [
  // --- 0. Local Engine & Whitelist Tools (Windows / macOS) ---
  {
    name: 'local_tools_list',
    description:
      '查询用户本机已配置并就绪的引擎与白名单工具状态（Godot、Blender 及自定义白名单 CLI 工具）。只返回工具可用状态与可执行文件名，不返回任何本机 IP 或敏感环境变量。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'local_workspace_info',
    description:
      '查询已授权工作区的中性虚拟路径信息（/workspace 主目录、/extra/<alias> 关联子目录、/chats 聊天归档）。代码与聊天 100% 留在用户本机、不上传 VPS；请先调用此工具再用虚拟路径检索/读写。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'local_list_dir',
    description:
      '列出已授权沙箱内的文件夹与文件（支持 1-3 层深度），在本地 SSD 高速执行。路径请使用 /workspace、/extra/<alias> 或相对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选：/workspace/...、/extra/<alias>/...、/home/.../work/... 或相对路径；留空则 /workspace。' },
        max_depth: { type: 'number', description: '可选：递归深度 1-3（默认 1）。' },
        include_hidden: { type: 'boolean', description: '可选：是否包含以 . 开头的目录或 node_modules（默认 false）。' },
        max_entries: { type: 'number', description: '可选：最多返回条目数（默认 200，最大 500）。' },
      },
    },
  },
  {
    name: 'local_search_files',
    description:
      '在本地 SSD 高速搜索文件名或文本（优先 ripgrep）。只传 name_pattern，或 query/pattern 为空时，按文件名通配符或子串搜索；内容搜索默认跳过 .git/.godot/work/build。路径用 /workspace 或 /extra/<alias>；跨网只返回命中结果。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '可选：搜索起始虚拟路径（默认 /workspace）。' },
        query: { type: 'string', description: '可选：文件内容搜索关键字或正则表达式。与 pattern 同义；两者都传时以 query 为准。' },
        pattern: { type: 'string', description: '可选：与 query 同义的内容关键字或正则。空字符串视为未传。仅按文件名搜索时不要依赖本字段。' },
        name_pattern: { type: 'string', description: '可选：文件名/相对路径匹配（*.gd、*.md、*probe* 等通配符，或 e2e_probe 这类子串）。可单独使用。' },
        is_regex: { type: 'boolean', description: '可选：是否将 query 视为正则表达式（默认 false）。' },
        case_sensitive: { type: 'boolean', description: '可选：是否区分大小写（默认 false）。' },
        include_exts: { type: 'array', items: { type: 'string' }, description: '可选：仅搜索指定后缀，如 [".gd", ".tscn", ".js"]。' },
        include_heavy_dirs: { type: 'boolean', description: '可选：是否包含 .godot/work/build/assets 等重目录（默认 false）。' },
        max_results: { type: 'number', description: '可选：最大返回结果数（默认 60，最大 150）。' },
      },
    },
  },
  {
    name: 'local_read_file',
    description:
      '按行号范围读取本机已授权项目目录内的文本源码/配置文件（带行号返回，自动拦截二进制文件与越权路径）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件虚拟路径（/workspace/... 或 /extra/<alias>/...）。' },
        start_line: { type: 'number', description: '可选：起始行号（从 1 开始，默认 1）。' },
        end_line: { type: 'number', description: '可选：结束行号（默认 start_line + 299，单次最多 500 行）。' },
      },
      required: ['path'],
    },
  },
  {
    name: 'local_edit_file',
    description:
      '在本机已授权项目目录内精确修改文本文件（exact string replacement，自动兼容 LF/CRLF 换行符），代码直接落盘本机 SSD，无需回传 VPS。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件虚拟路径（/workspace/... 或 /extra/<alias>/...）。' },
        target: { type: 'string', description: '要被替换的原始文本片段（需唯一匹配，或设置 replace_all=true）。' },
        replacement: { type: 'string', description: '替换后的新文本内容。' },
        replace_all: { type: 'boolean', description: '可选：是否替换全部匹配项（默认 false，仅允许唯一匹配）。' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'local_write_file',
    description:
      '在已授权沙箱内新建或覆盖写入 UTF-8 文本文件（自动创建缺失父目录，严格校验虚拟路径沙箱）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '写入目标虚拟路径（/workspace/... 或 /extra/<alias>/...）。' },
        content: { type: 'string', description: '完整的 UTF-8 文件内容。' },
        overwrite: { type: 'boolean', description: '可选：文件已存在时是否允许覆盖（默认 true）。' },
      },
      required: ['path', 'content'],
    },
  },
  ...privacy.LOCAL_CHATS_TOOL_DEFS,
  {
    name: 'godot_check_project',
    description:
      '调用用户本机 Godot 引擎（--headless 模式）校验项目语法/资源加载，或执行指定的 GDScript 脚本并返回完整 stdout/stderr 日志。同步硬上限 50s；更长检查请改用 local_job_start(kind=godot_cli)+local_job_status。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'Godot 项目目录（包含 project.godot 的目录，支持本机路径或同步后的工作区相对/远端路径）。' },
        script: { type: 'string', description: '可选：要无头运行的脚本路径，如 res://tools/check.gd。' },
        extra_args: { type: 'array', items: { type: 'string' }, description: '可选：附加命令行参数数组（如 ["--import"]）。' },
        timeout_sec: { type: 'number', description: '可选：超时秒数（默认 45，硬上限 50；超过请用 local_job_start）。' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'godot_run_cli',
    description:
      '以白名单安全参数数组调用用户本机 Godot 可执行文件（不经过系统 Shell，杜绝命令注入）。同步硬上限 50s（赶在 Claude Code ~60s 客户端超时前收尾）。长构建/导入/测试请改用 local_job_start(kind=godot_cli)+local_job_status。',
    inputSchema: {
      type: 'object',
      properties: {
        args: { type: 'array', items: { type: 'string' }, description: '传给 Godot 可执行文件的参数数组（可用虚拟路径）。' },
        cwd: { type: 'string', description: '可选：工作目录（虚拟路径或已授权本地路径，必须存在）。' },
        timeout_sec: { type: 'number', description: '可选：超时秒数（默认 45，硬上限 50；超过请用 local_job_start）。' },
        show_window: { type: 'boolean', description: '可选：true 时显示 Godot 窗口（默认 false=隐藏控制台窗）。' },
      },
      required: ['args'],
    },
  },
  {
    name: 'godot_capture_frames',
    description:
      '用本机 Godot GPU 以 --write-movie 仅采集游戏视口渲染帧（绝不截 Windows 桌面/任务栏）。同步硬上限 50s（赶在 Claude Code ~60s 客户端超时前收尾）。长耗时烘焙/多帧/性能测试请改用 local_job_start(kind=godot_capture)+local_job_status，勿盲轮询 local_read_file/local_view_image。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'Godot 项目目录（含 project.godot；支持 /workspace 虚拟路径）。' },
        output_dir: { type: 'string', description: '可选：授权的帧输出目录（默认使用自动清理的系统临时目录）。' },
        skip_frames: { type: 'integer', minimum: 0, maximum: 3600, default: 2, description: '跳过启动帧数（最大 3600≈15 分钟后台长测）；始终排除首帧。同步工具仍受 50s 硬上限，长测请用 local_job_start。' },
        extra_args: { type: 'array', items: { type: 'string' }, description: '附加 Godot 参数，路径经授权映射；不可覆盖采集参数。' },
        save_video: { type: 'boolean', description: '仅指定 output_dir 且为 true 时合成无元数据 preview.mp4。' },
        allow_exit_crash: { type: 'boolean', description: '可选：项目在退出阶段崩溃但已写出渲染帧时，设为 true 仍返回已采到的帧与退出报错。' },
        frames: { type: 'number', description: '可选：采集帧数（默认 4，最大 12）。' },
        fps: { type: 'number', description: '可选：固定帧率（默认 6）。' },
        max_dim: { type: 'number', description: '可选：返回前最大边长像素（默认 1280）。' },
        timeout_sec: { type: 'number', description: '可选：超时秒数（默认 45，硬上限 50；超过请用 local_job_start）。' },
        scene: { type: 'string', description: '可选：启动场景 res:// 路径。' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'local_job_start',
    description:
      '启动本机任务并默认短等快返（wait_sec=15，上限 25）：短任务 1–15 秒内一次返回退出码与输出（godot_capture 可直接带回帧图），无需再调 local_job_status；超时长任务返回 state=running 与 job_id 再轮询；传 wait_sec=0 立即返回 job_id。kind=godot_cli|godot_capture|blender_python|dev，可用 exclusive_tag 防重复启动。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['godot_cli', 'godot_capture', 'blender_python', 'dev'], description: '任务种类。' },
        dev_tool: { type: 'string', enum: ['python', 'git', 'node', 'ffmpeg', 'dotnet'], description: 'kind=dev 时必填。' },
        project_dir: { type: 'string', description: 'kind=godot_capture 时的项目目录。' },
        args: { type: 'array', items: { type: 'string' }, description: 'CLI 参数数组（自动 mapVirtualArgs）；godot_capture 时可选，采集参数用顶层字段。' },
        cwd: { type: 'string', description: '授权沙箱工作目录。' },
        show_window: { type: 'boolean', description: '是否显示窗口（godot_capture 默认 true）。' },
        max_duration_sec: { type: 'number', description: '最大运行秒数（默认 300，最大 900）。' },
        wait_sec: { type: 'number', description: '可选：启动后短等快返秒数（默认 15，上限 25，设 0 立即返回 job_id）。' },
        include_images: { type: 'boolean', description: '可选：godot_capture 快返完成时是否附带抽帧图片（默认 true）。' },
        watch_paths: { type: 'array', items: { type: 'string' }, description: '可选：快返完成时一并核查的虚拟路径列表。' },
        exclusive_tag: { type: 'string', description: '可选；同 tag 已有 running 任务则复用其 job_id，不重复拉起。' },
        scene: { type: 'string', description: 'godot_capture：启动场景。' },
        frames: { type: 'number', description: 'godot_capture：帧数。' },
        skip_frames: { type: 'integer', minimum: 0, maximum: 3600, description: 'godot_capture：跳过启动帧（最大 3600≈15 分钟后台长测）。' },
        fps: { type: 'number', description: 'godot_capture：帧率。' },
        max_dim: { type: 'number', description: 'godot_capture：返回图最大边。' },
        output_dir: { type: 'string', description: 'godot_capture：输出目录。' },
        extra_args: { type: 'array', items: { type: 'string' }, description: 'godot_capture：附加参数。' },
        allow_exit_crash: { type: 'boolean', description: 'godot_capture：允许退出崩溃仍收帧。' },
      },
      required: ['kind'],
    },
  },
  {
    name: 'local_job_status',
    description:
      '查询后台任务状态；可 wait_sec≤25 阻塞等待（任务提前结束立刻返回）。watch_paths 安全检查文件是否存在/大小（不存在返回 exists:false，绝不抛红框）。godot_capture 结束后可自动带回剥离元数据的帧图。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '任务 ID；省略则列出最近任务摘要。' },
        wait_sec: { type: 'number', description: '可选等待秒数（默认 0，最大 25）。' },
        watch_paths: { type: 'array', items: { type: 'string' }, description: '可选虚拟路径数组，返回 exists/size（越界/.ssh 返回 exists:false blocked）。' },
        include_images: { type: 'boolean', description: 'godot_capture 结束后是否返回帧图（默认 true）。' },
      },
    },
  },
  {
    name: 'local_job_stop',
    description: '按 job_id 停止本机后台任务（Windows taskkill /T /F，其它平台 SIGTERM/SIGKILL，含进程树）。',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: '要停止的任务 ID。' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'godot_open_editor',
    description: '在用户本机桌面上直接打开 Godot 编辑器并加载指定项目目录。',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: '包含 project.godot 的项目目录路径。' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'local_custom_tool_run',
    description:
      '调用用户在云桥台设置页显式配置到「自定义工具白名单」中的本机工具（按 tool_id 查找，不经过 Shell）。同步硬上限 50s；长任务请改用 local_job_start。派单或其它长说明不要写进 args：先用 local_write_file 把正文写到虚拟路径，再把该路径放进 task_file。args 只留短参数，避免工具参数 JSON 被截断后出现红字 InputValidationError。',
    inputSchema: {
      type: 'object',
      properties: {
        tool_id: { type: 'string', description: '白名单工具 ID（从 local_tools_list 获取）。' },
        args: { type: 'array', items: { type: 'string' }, description: '短参数数组（可用虚拟路径）。不要把长任务正文放进这里。' },
        task_file: { type: 'string', description: '可选。长任务正文的虚拟路径。设置后本工具读取该文件，并作为 --task 传给程序；不要在 args 里再写 --task。' },
        cwd: { type: 'string', description: '可选：工作目录（虚拟路径或已授权本地路径，必须存在）。' },
        timeout_sec: { type: 'number', description: '可选：超时秒数（默认 45，硬上限 50；超过请用 local_job_start）。' },
        show_window: { type: 'boolean', description: '可选：true 时显示工具窗口（默认隐藏）。' },
      },
      required: ['tool_id'],
    },
  },
  {
    name: 'local_view_image',
    description:
      '只读查看授权目录内的单张或多张图片（png/jpg/jpeg/webp，每次最多 4 张），自动缩放到 max_dim、压缩超重 PNG、剥离 EXIF/文本元数据，并以 MCP image 块返回。禁止用于桌面截图或系统 UI。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '单张图片虚拟路径（/workspace/... 或 /extra/<alias>/...）。' },
        paths: { type: 'array', items: { type: 'string' }, maxItems: 4, description: '可选：一次查看多张图片虚拟路径（最多 4 张），减少审图往返轮次。' },
        max_dim: { type: 'number', description: '可选：最大边长像素（默认 1024；看像素细节可显式传 1600 或 2048）。' },
      },
    },
  },
  {
    name: 'local_extract_video_frames',
    description:
      '用本机 ffmpeg 从授权目录内视频抽关键帧（-map_metadata -1），可选拼接触片，剥离元数据后以 MCP image 块返回。不截取桌面。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '视频虚拟路径。' },
        frames: { type: 'number', description: '可选：抽取帧数（默认 4，最大 12）。' },
        contact_sheet: { type: 'boolean', description: '可选：true 时拼成一张触片（默认 false）。' },
        max_dim: { type: 'number', description: '可选：最大边长（默认 1280）。' },
        output_dir: { type: 'string', description: '可选：输出目录（默认视频旁 .takt_frames）。' },
      },
      required: ['path'],
    },
  },
  {
    name: 'local_dev_run',
    description:
      '在授权沙箱内白名单运行本机开发工具：python / git / node / npm / npx / uv / uvx / ffmpeg / dotnet。同步硬上限 50s（赶在 Claude Code ~60s 客户端超时前收尾）。预计超过 30 秒的批处理/清理/构建/测试请改用 local_job_start(kind=dev)+local_job_status。git 仅允许本地只读与暂存子命令，严禁 push/fetch/pull/clone/remote/config/credential。',
    inputSchema: {
      type: 'object',
      properties: {
        tool: { type: 'string', enum: ['python', 'git', 'node', 'npm', 'npx', 'uv', 'uvx', 'ffmpeg', 'dotnet'], description: '工具种类。' },
        args: { type: 'array', items: { type: 'string' }, description: '参数数组（自动映射虚拟路径）。' },
        cwd: { type: 'string', description: '可选：工作目录（必须在授权沙箱内）。' },
        timeout_sec: { type: 'number', description: '可选：超时秒数（默认 45，硬上限 50；超过请用 local_job_start）。' },
      },
      required: ['tool'],
    },
  },

  // --- 1. Blender Tools (Windows / macOS) ---
  {
    name: 'blender_run_python',
    description:
      '在用户本机 Blender（Windows/macOS 均支持，路径在云桥台设置页配置）中无头执行 bpy Python 脚本。脚本默认在当前项目工作目录下运行，自动映射远端工作区路径到本机目录。',
    inputSchema: {
      type: 'object',
      properties: {
        script_code: { type: 'string', description: '完整的 Blender Python (bpy) 脚本内容。' },
        script_file: { type: 'string', description: '工作目录下已有的 .py 脚本路径。' },
        blend_file: { type: 'string', description: '可选：启动时先加载的 .blend 文件路径。' },
      },
    },
  },
  {
    name: 'blender_render_image',
    description:
      '调用用户本机 Blender（自动尝试硬件 GPU，失败回退 CPU）对指定 .blend 工程渲染 PNG；自动剥离元数据并以 MCP image 块返回预览（不截桌面）。',
    inputSchema: {
      type: 'object',
      properties: {
        blend_file: { type: 'string', description: '要渲染的 .blend 文件路径（支持虚拟路径）。' },
        output_image: { type: 'string', description: '输出的 PNG 文件路径（默认 render_preview.png）。' },
        engine: {
          type: 'string',
          enum: ['BLENDER_EEVEE_NEXT', 'BLENDER_EEVEE', 'CYCLES'],
          description: '渲染引擎，快速预览推荐 BLENDER_EEVEE_NEXT，真实光追推荐 CYCLES。',
        },
        samples: { type: 'number', description: '渲染采样数（默认 32）。' },
        max_dim: { type: 'number', description: '可选：返回预览前最大边长（默认 1600）。' },
        return_inline_image: { type: 'boolean', description: '可选：是否内联返回 MCP image（默认 true）。' },
      },
      required: ['blend_file'],
    },
  },
  {
    name: 'blender_open_gui',
    description: '在用户本机桌面上直接唤起原生 Blender 界面并打开指定的 .blend 文件。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '要打开的 .blend 文件路径（可选）。' },
      },
    },
  },

  // --- 2. FreeCAD Tools ---
  {
    name: 'freecad_run_python',
    description:
      '在用户本机 Mac 的 FreeCAD (/Applications/FreeCAD.app/Contents/Resources/bin/freecadcmd) 中无头执行 Python 参数化建模脚本，生成原生 .FCStd（带完整特征树）、.step 与 .stl 文件到同步的 work/ 目录。',
    inputSchema: {
      type: 'object',
      properties: {
        script_code: { type: 'string', description: '完整的 FreeCAD Python 脚本代码（可使用 FreeCAD, Part, Mesh 等模块）。' },
        script_file: { type: 'string', description: 'work/ 目录下已有的 .py 脚本路径。' },
      },
    },
  },
  {
    name: 'freecad_inspect_step',
    description:
      '使用本机 Mac 的 FreeCAD 引擎读取 work/ 目录下的 .step / .stp / .FCStd 文件（如 PCB 3D 模型），精确提取 BoundingBox 边界尺寸以及安装孔坐标与半径。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'STEP 或 FCStd 文件路径（位于 work/ 下）。' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'freecad_open_gui',
    description: '在用户本地 MacBook 桌面上直接唤起原生 FreeCAD GUI 并打开指定的 .FCStd / .step 文件。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '要打开的 .FCStd 或 .step 文件路径。' },
      },
    },
  },

  // --- 3. 嘉立创 EDA Pro Tools (EasyEDA Bridge + .epro Tools) ---
  {
    name: 'jlceda_bridge_status',
    description:
      '检查本地 Mac 嘉立创EDA专业版 (EasyEDA) WebSocket Bridge (端口 49620-49629) 的健康状态与已连接的 EDA 窗口列表 (/health 与 /eda-windows)，若 Bridge 未启动会自动在 Mac 后台拉起，并支持切换当前激活的 EDA 窗口。注意：该 Bridge 端口已通过 SSH 反向隧道同步映射至韩国 Linux 的 http://localhost:49620，你也可以直接在 Bash 中 curl http://localhost:49620/health。',
    inputSchema: {
      type: 'object',
      properties: {
        select_window_id: {
          type: 'string',
          description: '可选：若传入 windowId，则将该窗口设为当前活动的嘉立创EDA窗口 (/eda-windows/select)。',
        },
      },
    },
  },
  {
    name: 'jlceda_bridge_execute',
    description:
      '通过本地 Mac 嘉立创EDA专业版 (EasyEDA) WebSocket Bridge (POST http://127.0.0.1:49620/execute) 在正在运行的嘉立创EDA客户端内实时执行 eda.* API JavaScript 代码并返回结果（如创建/打开工程、绘制原理图器件与连线、PCB 布局布线、DRC 检查等）。完整 API 规范请参考 ~/.claude/skills/easyeda-api/SKILL.md。',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description:
            '要在嘉立创EDA客户端 async function(eda) { ... } 上下文中执行的 JavaScript 代码（必须使用 return 返回结果，不要包含单行 // 注释）。例如: return await eda.dmt_Project.getCurrentProjectInfo();',
        },
        window_id: {
          type: 'string',
          description: '可选：指定执行的 EDA 窗口 ID（默认使用当前激活窗口）。',
        },
      },
      required: ['code'],
    },
  },
  {
    name: 'jlceda_inspect_epro',
    description:
      '解析 work/ 目录下的嘉立创 EDA 专业版工程文件（.epro / .epro2），提取内部结构、原理图/PCB 列表、器件 BOM 清单及网表概要。',
    inputSchema: {
      type: 'object',
      properties: {
        epro_path: { type: 'string', description: 'work/ 目录下的 .epro 或 .epro2 文件路径。' },
      },
      required: ['epro_path'],
    },
  },
  {
    name: 'jlceda_modify_epro',
    description:
      '对 work/ 目录下的嘉立创 EDA 专业版 (.epro / .epro2) 工程进行源码级修改：自动解压、执行 Python 修改脚本后重打包（自动备份原文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        epro_path: { type: 'string', description: '目标 .epro / .epro2 文件路径。' },
        output_path: { type: 'string', description: '输出文件路径（默认覆盖原文件并创建 .bak 备份）。' },
        python_patch_code: {
          type: 'string',
          description: '用于修改解压后目录的 Python 代码（环境变量 EPRO_UNPACK_DIR 指向解压后的根目录）。',
        },
      },
      required: ['epro_path', 'python_patch_code'],
    },
  },
  {
    name: 'jlceda_generate_extension_script',
    description:
      '生成嘉立创 EDA 专业版扩展 SDK (eda.* API) 自动化脚本并保存至 work/ 目录，同时支持生成标准 .kicad_mod 封装文件。',
    inputSchema: {
      type: 'object',
      properties: {
        file_name: { type: 'string', description: '保存的文件名，如 jlc_script.js 或 sensor.kicad_mod。' },
        content: { type: 'string', description: '脚本或封装文件的完整内容。' },
      },
      required: ['file_name', 'content'],
    },
  },
  {
    name: 'jlceda_open_gui',
    description: '在用户本地 MacBook 桌面上直接启动 嘉立创EDA(专业版).app，可选传入工程文件路径。',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: '可选：要在嘉立创 EDA 专业版中打开的 .epro / .epro2 文件路径。' },
      },
    },
  },

  // --- 4. Local Mac Browser Tools ---
  {
    name: 'mac_browser_fetch',
    description:
      '使用用户本机 Mac 的真实网络请求 URL 并提取文本/Markdown。可绕过远端 Linux 服务器机房 IP 访问立创商城、GitHub、国内网站时的验证码或拦截。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要访问的完整 URL (http/https)。' },
        max_chars: { type: 'number', description: '返回的最大字符数（默认 20000）。' },
      },
      required: ['url'],
    },
  },
  {
    name: 'mac_browser_chrome_extract',
    description:
      '使用用户本机 Mac 的 Google Chrome 浏览器渲染动态网页（支持 SPA / JavaScript 渲染页面）并提取渲染后的 DOM 文本或 HTML。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要使用本地 Chrome 渲染提取的网页 URL。' },
        raw_html: { type: 'boolean', description: '是否返回原始 HTML（默认 false）。' },
        max_chars: { type: 'number', description: '返回的最大字符数（默认 20000）。' },
      },
      required: ['url'],
    },
  },
  {
    name: 'mac_browser_open_url',
    description: '在用户本机 Mac 的默认浏览器中打开指定 URL。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要在 Mac 桌面浏览器打开的 URL。' },
      },
      required: ['url'],
    },
  },

  // --- 5. Xcode & iPhone Build / Flash / Debug Tools ---
  {
    name: 'xcode_list_devices',
    description:
      '列出当前连接到用户 MacBook 的所有 iPhone / iPad / Apple Watch 真机设备及 iOS 模拟器（获取设备名称、UDID、连接状态与系统版本）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'xcode_build_and_deploy_iphone',
    description:
      '调用本机 Mac 的 Xcode (xcodebuild + xcrun devicectl) 编译 iOS/macOS 工程，并支持直接将编译生成的 .app 烧录安装并启动到连接在 Mac 上的 iPhone 真机！',
    inputSchema: {
      type: 'object',
      properties: {
        project_or_workspace_path: {
          type: 'string',
          description: '.xcodeproj 或 .xcworkspace 路径（可位于 work/ 或 Mac 本机任意路径）。',
        },
        scheme: { type: 'string', description: 'Xcode 编译 Scheme 名称。' },
        configuration: { type: 'string', enum: ['Debug', 'Release'], description: '默认 Debug。' },
        device_udid: {
          type: 'string',
          description: '目标 iPhone 真机的 UDID（可通过 xcode_list_devices 获取；若为空则仅编译或安装到首台连接的真机）。',
        },
        install_and_launch: {
          type: 'boolean',
          description: '编译成功后是否自动烧录安装并启动到 iPhone 真机（默认 true）。',
        },
        bundle_id: {
          type: 'string',
          description: '可选：安装后自动在 iPhone 上启动的 App Bundle Identifier。',
        },
        extra_xcodebuild_args: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：附加给 xcodebuild 的参数（如 ["-allowProvisioningUpdates"]）。',
        },
      },
      required: ['project_or_workspace_path', 'scheme'],
    },
  },

  // --- 6. Local USB Hardware & Serial Port Tools ---
  {
    name: 'usb_list_devices_and_ports',
    description:
      '枚举本机 Mac 当前连接的所有物理 USB 设备树（system_profiler SPUSBDataType）以及所有可用串口设备（/dev/cu.* 与 /dev/tty.*，如 ESP32、CH340、CP2102、J-Link、ST-Link、WCH-Link、iPhone 等）。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'usb_serial_monitor',
    description:
      '读写本机 Mac 上的 USB 串口设备（如 /dev/cu.usbserial-* 或 /dev/cu.usbmodem*）。支持发送串口指令并采集指定时长的硬件串口日志输出。',
    inputSchema: {
      type: 'object',
      properties: {
        port: {
          type: 'string',
          description: '串口路径，例如 /dev/cu.usbserial-5B0B0246551。',
        },
        baudrate: {
          type: 'number',
          description: '波特率，默认 115200。',
        },
        send_data: {
          type: 'string',
          description: '可选：连接后先向串口发送的字符串指令（会自动附带 \\r\\n）。',
        },
        read_duration_sec: {
          type: 'number',
          description: '持续读取串口输出的时间（秒，默认 3 秒，最大 30 秒）。',
        },
      },
      required: ['port'],
    },
  },

  // --- 7. Local MCU / Embedded Firmware Flashing Tools ---
  {
    name: 'hardware_flash_firmware',
    description:
      '通过本机 Mac 的物理 USB 接口向硬件板卡烧录固件！支持 4 种常用烧录器模式：\n' +
      '1. "esptool"：使用本机 ESP-IDF 的 esptool.py 烧录 ESP32 / ESP32-S3 / ESP32-C3 固件 (.bin)\n' +
      '2. "jlink"：使用本机 SEGGER JLinkExe (/Applications/SEGGER/JLink) 通过 SWD/JTAG 烧录 STM32 / NRF52 / ARM 芯片 (.hex / .bin / .elf)\n' +
      '3. "dfu"：使用本机 dfu-util 通过 USB DFU 模式烧录固件\n' +
      '4. "idf_py"：在指定 ESP-IDF 工程目录下直接执行 `idf.py -p <port> build flash`',
    inputSchema: {
      type: 'object',
      properties: {
        flasher: {
          type: 'string',
          enum: ['esptool', 'jlink', 'dfu', 'idf_py'],
          description: '烧录工具类型：esptool | jlink | dfu | idf_py',
        },
        port: {
          type: 'string',
          description: '串口设备路径（用于 esptool / idf_py，如 /dev/cu.usbserial-5B0B0246551）。',
        },
        chip: {
          type: 'string',
          description: '目标芯片型号（如 esp32s3、STM32F103RC、NRF52840_XXAA 等）。',
        },
        firmware_path: {
          type: 'string',
          description: '要烧录的固件文件路径（.bin / .hex / .elf，位于 work/ 或本机路径）。',
        },
        flash_address: {
          type: 'string',
          description: '烧录起始地址（默认 0x0 或 0x08000000）。',
        },
        extra_args: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：附加命令行参数。',
        },
      },
      required: ['flasher'],
    },
  },

  // --- 8. Local Mac Host Command Execution Bridge & Screen Capture ---
  {
    name: 'mac_screen_capture',
    description:
      '对用户本机 MacBook 桌面或指定应用窗口（如 嘉立创EDA、FreeCAD、Blender、Xcode、iOS 模拟器、Chrome）进行截屏！\n' +
      '截图会自动保存到同步目录 work/screenshots/（远端 /root/work/screenshots/ 可直接访问），并同时将压缩后的高清图像直接作为 MCP 视觉图像块返回给 Claude 直接查看。',
    inputSchema: {
      type: 'object',
      properties: {
        activate_app: {
          type: 'string',
          description: '可选：截屏前先激活置顶的 Mac 应用名称（例如 "FreeCAD"、"Blender"、"嘉立创EDA(专业版)"、"Google Chrome"、"Xcode"、"Simulator"）。',
        },
        region: {
          type: 'string',
          description: '可选：指定截取区域 "x,y,width,height"（如 "0,0,1440,900"），不填则截取整个主屏幕。',
        },
        output_filename: {
          type: 'string',
          description: '可选：保存在 work/screenshots/ 下的文件名（默认 screen_<timestamp>.png）。',
        },
        max_dimension_px: {
          type: 'number',
          description: '返回给 AI 视觉识别的最大长边像素（默认 1600，使用 macOS sips 缩放以保证清晰且低延迟）。',
        },
        return_inline_image: {
          type: 'boolean',
          description: '是否在 MCP 响应中直接返回 base64 图像块供 Claude 视觉查看（默认 true）。',
        },
      },
    },
  },
  {
    name: 'mac_host_exec',
    description:
      '在用户本机 MacBook 上直接执行 Shell 命令（如调用本机编译器、自定义烧录脚本、操控本地软件、查看硬件状态等）。默认工作目录为 $TAKT_HOME/work。',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: '要在 Mac 本机执行的 zsh/bash 命令字符串。',
        },
        cwd: {
          type: 'string',
          description: '可选：执行目录（默认 $TAKT_HOME/work，支持自动转换 /root/work）。',
        },
        timeout_sec: {
          type: 'number',
          description: '超时时间（秒，默认 120）。',
        },
      },
      required: ['command'],
    },
  },

  // --- 9. Work Directory Sync Status ---
  {
    name: 'work_sync_status',
    description: '查看本机 Mac 的 work/ 同步文件夹文件列表及三维模型/硬件工程状态。',
    inputSchema: {
      type: 'object',
      properties: {
        subdir: { type: 'string', description: '可选子目录路径。' },
      },
    },
  },

  // --- 10. Multi-Agent Model Routing & Telemetry ---
  {
    name: 'team_set_member_model',
    description: '按功能领域、任务档位或直接指定模型与思考强度，热切团队或独立对话成员的运行模型，受四池余额联动与审美保底锁约束。',
    inputSchema: {
      type: 'object',
      properties: {
        team_id: { type: 'string', description: '可选：目标团队 ID；按成员名切换时必须提供以防跨团队串台。' },
        slot_id: { type: 'string', description: '推荐：目标成员全局唯一 slot_id（从 team_members 获取），精准定位绝不串台。' },
        conversation_id: { type: 'string', description: '可选：目标成员或单聊 conversation_id。' },
        target: { type: 'string', description: '优先传成员 slot_id（从 team_members 获取），也可传 conversation_id、assistant_id 或成员名（传成员名时必须同时提供 team_id）。' },
        domain: { type: 'string', description: '功能领域（核心架构/审美定调/疑难排障/高危审稿/3D与视觉/常规逻辑/严谨逻辑/配表跑测）。' },
        tier: { type: 'string', description: '可选覆盖档位（light/standard/heavy/flagship 或 轻量/标准/攻坚/旗舰）。' },
        model: { type: 'string', description: '可选：显式指定模型 ID。' },
        effort: { type: 'string', description: '可选：思考强度（low/medium/high/xhigh/max）。' },
        reason: { type: 'string', description: '切换原因简述。' },
      },
      required: ['target'],
    },
  },
  {
    name: 'team_report_task_outcome',
    description: '上报某类功能任务的实测结果（一次通过、打回返工、升级、超时或审美终审结论），触发实测自学习与动态调档评估。',
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: '任务功能领域。' },
        outcome: { type: 'string', enum: ['ok', 'retry', 'escalated', 'timeout', 'aesthetic_pass', 'aesthetic_reject'], description: '实测结果分类。' },
        tier: { type: 'string', description: '可选：当时使用的档位。' },
        duration_ms: { type: 'number', description: '可选：任务耗时毫秒。' },
        note: { type: 'string', description: '可选：补充说明。' },
      },
      required: ['domain', 'outcome'],
    },
  },
];

function postWorkbenchTeamRoles(subPath, body) {
  return new Promise((resolve, reject) => {
    const port = cfg.PORT || 3080;
    const raw = JSON.stringify(body || {});
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/team-roles${subPath}`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${MCP_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
      },
      timeout: 10000,
    }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => {
        const txt = Buffer.concat(chunks).toString('utf8');
        try { resolve(JSON.parse(txt)); }
        catch { resolve({ ok: res.statusCode === 200, status: res.statusCode, raw: txt }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('workbench team-roles request timeout')));
    req.write(raw);
    req.end();
  });
}

function stripHtmlToText(html = '') {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

// ============================================================================
// Sandboxed Local Workspace Code Helpers (Zero Code Stored on VPS)
// ============================================================================
const LOCAL_SEARCH_SKIP_DIRS = new Set([
  '.git', '.godot', '.import', 'node_modules', 'work', 'build', 'dist',
  'assets', 'audio_projects', '_extra_dirs', '_agent_xfer', '.pytest_cache',
  '__pycache__', '.venv', 'venv', 'target', 'bin', 'obj', 'tmp', '.cache',
  'xx_trash_broken_scripts', 'xx_项目外资料',
]);

/** Name-only scan: skip VCS, caches, deps, and heavy build outputs.
 *  work/, assets/, and other business dirs stay searchable.
 *  dist/ and build/ are skipped unless name_pattern names that directory. */
const LOCAL_NAME_SEARCH_SKIP_DIRS = new Set([
  '.git', '.godot', '.import', 'node_modules', '.pytest_cache',
  '__pycache__', '.venv', 'venv', 'target', 'bin', 'obj', 'dist', 'build', '.cache',
  '_agent_xfer', 'xx_trash_broken_scripts', 'xx_项目外资料',
]);
const SEARCH_SCAN_INCOMPLETE = '结果不完整：已达扫描上限，请缩小目录范围';

const LOCAL_SEARCH_SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tga', '.psd', '.exr', '.hdr', '.ico',
  '.mp3', '.wav', '.ogg', '.flac', '.mp4', '.mov', '.avi', '.webm',
  '.fbx', '.glb', '.gltf', '.blend', '.blend1', '.obj', '.dae',
  '.ttf', '.otf', '.woff', '.woff2',
  '.exe', '.dll', '.so', '.dylib', '.pck', '.zip', '.7z', '.rar', '.tar', '.gz',
  '.pdf', '.sqlite', '.db', '.ctex', '.scn', '.res',
]);

function normalizeGlobPattern(pattern) {
  return String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function globFragmentToRegexSource(fragment) {
  let s = '';
  const pat = String(fragment || '');
  let i = 0;
  while (i < pat.length) {
    if (pat.startsWith('**/', i)) {
      s += '(?:.*/)?';
      i += 3;
      continue;
    }
    if (pat[i] === '*') {
      s += '.*';
      i += 1;
      continue;
    }
    if (pat[i] === '?') {
      s += '.';
      i += 1;
      continue;
    }
    if (pat[i] === '{') {
      const end = pat.indexOf('}', i + 1);
      if (end > i) {
        const inner = pat.slice(i + 1, end);
        if (inner && !inner.includes('{') && !inner.includes('}')) {
          const alts = inner.split(',').map((part) => globFragmentToRegexSource(part));
          s += `(?:${alts.join('|')})`;
          i = end + 1;
          continue;
        }
      }
    }
    const ch = pat[i];
    if (/[.+^${}()|[\]\\]/.test(ch)) s += `\\${ch}`;
    else s += ch;
    i += 1;
  }
  return s;
}

function globToRegex(pattern, caseSensitive) {
  const raw = normalizeGlobPattern(pattern);
  const source = globFragmentToRegexSource(raw);
  return new RegExp(`^(?:${source})$`, caseSensitive ? '' : 'i');
}

/** Content needle: `query` wins; `pattern` is the alias. Blank strings count as omitted. */
function contentQueryFromArgs(args) {
  const bag = args && typeof args === 'object' ? args : {};
  for (const key of ['query', 'pattern']) {
    if (bag[key] == null) continue;
    const s = String(bag[key]);
    if (s.trim() !== '') return s;
  }
  return '';
}

function pathHasSkippedDir(rel, skipSet) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.some((p) => {
    const lower = String(p).toLowerCase();
    return skipSet.has(lower) || lower.startsWith('_backup');
  });
}

/** True when name_pattern names this directory (`work/*probe*`, `work/*.md`). */
function namePatternTargetsDir(namePattern, segment) {
  const raw = String(namePattern || '').replace(/\\/g, '/').toLowerCase();
  const dir = String(segment || '').replace(/\\/g, '/').toLowerCase();
  if (!raw || !dir || dir === '.' || dir === '..') return false;
  return raw === dir || raw.startsWith(`${dir}/`) || raw.includes(`/${dir}/`);
}

/** File-walk budget. Tests may lower it with CLAUDEBRIDGE_SEARCH_SCAN_CAP. */
function searchScanCap() {
  const raw = Number(process.env.CLAUDEBRIDGE_SEARCH_SCAN_CAP);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(25000, Math.floor(raw));
  return 25000;
}

function buildNameMatcher(pattern, caseSensitive) {
  const raw = normalizeGlobPattern(String(pattern || '').trim());
  if (!raw) return null;
  if (/[*?{]/.test(raw)) {
    const rx = globToRegex(raw, caseSensitive);
    return (relPath, baseName) => {
      const r = normalizeGlobPattern(relPath);
      const b = String(baseName || '');
      return rx.test(b) || rx.test(r);
    };
  }
  const needle = caseSensitive ? raw : raw.toLowerCase();
  return (relPath, baseName) => {
    const b = caseSensitive ? String(baseName || '') : String(baseName || '').toLowerCase();
    const r = caseSensitive
      ? normalizeGlobPattern(relPath)
      : normalizeGlobPattern(relPath).toLowerCase();
    return b.includes(needle) || r.includes(needle);
  };
}

function isBinaryBufferPrefix(filePath, size) {
  if (!size) return false;
  const len = Math.min(4096, size);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, 0);
    for (let i = 0; i < read; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

// ============================================================================
// Tool Execution Implementation
// ============================================================================

/** Sync MCP tools finish before Claude Code ~60s client timeout. */
const SYNC_TOOL_TIMEOUT_HINT =
  '预计超过 30 秒的批处理/清理/构建/长测试请改用 local_job_start(kind=\'dev\'|\'godot_cli\'|\'godot_capture\') + local_job_status(wait_sec=20)，避免客户端盲目报 The operation timed out.。';
function syncToolTimeoutMs(args, minSec = 5) {
  return Math.min(50, Math.max(minSec, Number(args && args.timeout_sec) || 45)) * 1000;
}
function appendSyncTimedOutHint(text, timedOut) {
  if (!timedOut) return text;
  return String(text || '') + '\n\nTIMED_OUT：服务端已在 Claude Code ~60s 客户端超时前优雅返回。' + SYNC_TOOL_TIMEOUT_HINT;
}

async function executeTool(name, args = {}) {
  switch (name) {
    case 'local_tools_list': {
      const lt = getLocalToolsConfig();
      const desc = uiPrefs && typeof uiPrefs.describeLocalTools === 'function'
        ? uiPrefs.describeLocalTools(lt)
        : { godotBin: lt.godotBin, godotExists: false, blenderBin: lt.blenderBin, blenderExists: false, customTools: [] };
      const summary = {
        platform: process.platform,
        activeWorkDir: getActiveWorkDir(),
        godot: {
          ready: Boolean(desc.godotExists),
          binaryName: desc.godotBin ? path.basename(desc.godotBin) : null,
          configured: Boolean(desc.godotBin),
        },
        blender: {
          ready: Boolean(desc.blenderExists),
          binaryName: desc.blenderBin ? path.basename(desc.blenderBin) : null,
          configured: Boolean(desc.blenderBin),
        },
        customTools: (desc.customTools || []).map((t) => ({
          id: t.id,
          name: t.name,
          ready: Boolean(t.exists),
          binaryName: t.exe ? path.basename(t.exe) : null,
          description: t.description || '',
        })),
      };
      return JSON.stringify(summary, null, 2);
    }

    case 'local_workspace_info': {
      let prefs = {};
      try { if (uiPrefs && typeof uiPrefs.load === 'function') prefs = uiPrefs.load() || {}; } catch {}
      const projects = (uiPrefs && typeof uiPrefs.normalizeProjects === 'function')
        ? uiPrefs.normalizeProjects(prefs.projects, prefs.workDir, prefs.extraDirs)
        : (Array.isArray(prefs.projects) ? prefs.projects : []);
      const active = projects.find((x) => x.id === prefs.activeProjectId) || projects[0] || {
        id: 'default',
        name: path.basename(getActiveWorkDir()) || 'work',
        mainDir: getActiveWorkDir(),
        subDirs: [],
      };
      const mainDir = active.mainDir || getActiveWorkDir();
      const topLevelEntries = [];
      try {
        if (mainDir && fs.existsSync(mainDir)) {
          const dirents = fs.readdirSync(mainDir, { withFileTypes: true })
            .filter((d) => d.name !== '.git' && d.name !== '.claude' && d.name !== '_extra_dirs')
            .slice(0, 80);
          for (const d of dirents) {
            const full = path.join(mainDir, d.name);
            let kind = d.isDirectory() ? 'dir' : 'file';
            if (d.isDirectory()) {
              if (fs.existsSync(path.join(full, 'project.godot'))) kind = 'dir(godot)';
              else if (fs.existsSync(path.join(full, 'package.json'))) kind = 'dir(node)';
              else if (fs.existsSync(path.join(full, '.git'))) kind = 'dir(git)';
            }
            topLevelEntries.push({ name: d.name, kind });
          }
        }
      } catch {}
      const roots = getAuthorizedLocalRoots();
      const chatsRoot = roots.find((r) => r.role === 'chats');
      const aionProjects = roots
        .filter((r) => r.role === 'extra' && r.source && r.source.startsWith('aionui'))
        .map((r) => ({
          id: `aionui_${r.alias}`,
          name: r.label || r.alias,
          main: r.virtual,
          subDirs: [],
          source: r.source,
        }));
      const aionLabelMap = new Map();
      if (process.env.CLAUDEBRIDGE_SKIP_AIONUI_DISCOVERY !== '1') {
        try {
          const acpBridgeMod = require('../server/acp-bridge');
          if (acpBridgeMod && typeof acpBridgeMod.discoverAionUiWorkspaces === 'function') {
            for (const ws of acpBridgeMod.discoverAionUiWorkspaces()) {
              if (ws && ws.path && ws.name) {
                aionLabelMap.set(privacy.normalizePathKey(path.resolve(ws.path)), ws.name);
              }
            }
          }
        } catch {}
      }
      const projectRootEntries = roots.filter((r) => r.role === 'extra' && r.isProjectRoot === true);
      const discoveredProjects = [];
      const seenDiscoveredVirt = new Set();
      for (const pr of projectRootEntries) {
        let children = [];
        try {
          children = fs.readdirSync(pr.rawPath, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, 60);
        } catch { continue; }
        for (const d of children) {
          if (!d || !d.name) continue;
          const lowerName = d.name.toLowerCase();
          if (
            d.name.startsWith('.')
            || lowerName === 'node_modules'
            || lowerName === '_extra_dirs'
            || /^_(?:backup|archive|tmp|temp)/i.test(lowerName)
            || /_(?:backup|archive)$/i.test(lowerName)
          ) {
            continue;
          }
          const childFull = path.join(pr.rawPath, d.name);
          if (privacy.isBlockedSecretPath(childFull)) continue;
          let isDir = d.isDirectory();
          if (!isDir) {
            try { isDir = fs.statSync(childFull).isDirectory(); } catch { isDir = false; }
          }
          if (!isDir) continue;
          let kind = 'dir';
          try {
            if (fs.existsSync(path.join(childFull, 'project.godot'))) kind = 'godot';
            else if (fs.existsSync(path.join(childFull, 'package.json'))) kind = 'node';
            else if (fs.existsSync(path.join(childFull, 'pyproject.toml')) || fs.existsSync(path.join(childFull, 'requirements.txt'))) kind = 'python';
            else if (fs.existsSync(path.join(childFull, '.git'))) kind = 'git';
          } catch {}
          const virtPath = privacy.toVirtualPath(childFull, roots);
          if (seenDiscoveredVirt.has(virtPath)) continue;
          seenDiscoveredVirt.add(virtPath);
          const teamLabel = aionLabelMap.get(privacy.normalizePathKey(path.resolve(childFull)));
          const item = {
            name: d.name,
            path: virtPath,
            parentRoot: pr.virtual,
            kind,
          };
          if (teamLabel) item.label = teamLabel;
          discoveredProjects.push(item);
        }
      }
      const sharedResources = roots
        .filter((r) => r.role === 'extra' && r.shared === true)
        .map((r) => {
          const preferredAlias = r.unicodeAlias || r.alias;
          const item = {
            alias: preferredAlias,
            path: `/extra/${preferredAlias}`,
            scope: 'all-projects',
            shared: true,
          };
          if (r.unicodeAlias && r.unicodeAlias !== r.alias) item.asciiPath = r.virtual;
          return item;
        });
      return JSON.stringify({
        codeLocation: '100% local on user disk; zero code stored on VPS',
        virtualRoots: {
          workspace: '/workspace',
          extras: roots.filter((r) => r.role === 'extra').map((r) => {
            const item = { alias: r.alias, path: r.virtual };
            if (r.label) item.label = r.label;
            if (r.source) item.source = r.source;
            if (r.isProjectRoot) item.isProjectRoot = true;
            if (r.shared) item.shared = true;
            if (r.unicodeAlias) item.unicodePath = `/extra/${r.unicodeAlias}`;
            return item;
          }),
          chats: chatsRoot ? '/chats' : null,
        },
        sharedResources,
        projectRoots: projectRootEntries.map((r) => ({ alias: r.alias, path: r.virtual })),
        discoveredProjects,
        activeProject: {
          id: active.id,
          name: active.name,
          main: '/workspace',
          subDirs: (active.subDirs || []).map((sd, i) => {
            const hit = roots.find((r) => r.role === 'extra' && (privacy.normalizePathKey(r.rawPath) === privacy.normalizePathKey(sd)));
            return hit ? hit.virtual : `/extra/sub_${i + 1}`;
          }),
        },
        projects: projects.map((p) => ({
          id: p.id,
          name: p.name,
          main: privacy.toVirtualPath(p.mainDir, roots),
          subDirs: (p.subDirs || []).map((sd) => privacy.toVirtualPath(sd, roots)),
        })).concat(aionProjects),
        authorizedRoots: roots.map((r) => r.virtual),
        topLevelEntries,
        privacyShield: true,
      }, null, 2);
    }

    case 'local_list_dir': {
      const targetDir = resolveAuthorizedLocalPath(args.path || '', { mustExist: true });
      const st = fs.statSync(targetDir);
      if (!st.isDirectory()) {
        throw new Error(`目标不是目录`);
      }
      const maxDepth = Math.min(3, Math.max(1, Number(args.max_depth) || 1));
      const includeHidden = args.include_hidden === true;
      const maxEntries = Math.min(500, Math.max(1, Number(args.max_entries) || 200));
      const lines = [];
      let truncated = false;

      const walkList = (dir, relBase, depth) => {
        if (lines.length >= maxEntries) { truncated = true; return; }
        let dirents;
        try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        dirents.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          return ad !== bd ? ad - bd : a.name.localeCompare(b.name);
        });
        for (const d of dirents) {
          if (lines.length >= maxEntries) { truncated = true; return; }
          const lower = d.name.toLowerCase();
          if (!includeHidden && (d.name.startsWith('.') || lower === 'node_modules' || lower === '_extra_dirs')) {
            continue;
          }
          const rel = relBase ? `${relBase}/${d.name}` : d.name;
          const full = path.join(dir, d.name);
          if (privacy.isBlockedSecretPath(full)) continue;
          if (d.isDirectory()) {
            lines.push(`[DIR]  ${rel}/`);
            if (depth < maxDepth && !d.isSymbolicLink()) {
              walkList(full, rel, depth + 1);
            }
          } else {
            let sz = '';
            try {
              const fst = fs.statSync(full);
              sz = fst.size < 1024 ? `${fst.size}B` : (fst.size < 1048576 ? `${(fst.size / 1024).toFixed(1)}KB` : `${(fst.size / 1048576).toFixed(2)}MB`);
            } catch {}
            lines.push(`[FILE${sz ? ' ' + sz : ''}] ${rel}`);
          }
        }
      };
      walkList(targetDir, '', 1);
      const virtDir = privacy.toVirtualPath(targetDir, getAuthorizedLocalRoots());
      return `Directory: ${virtDir} (${lines.length} entries${truncated ? ', truncated' : ''})\n${lines.join('\n')}`;
    }

    case 'local_chats_list':
    case 'local_chats_read':
    case 'local_chats_search':
      return await privacy.executeLocalChatsTool(name, args, uiPrefs);

    case 'local_search_files': {
      const rootTarget = resolveAuthorizedLocalPath(args.path || '', { mustExist: true });
      const query = contentQueryFromArgs(args);
      const namePattern = args.name_pattern != null ? String(args.name_pattern).trim() : '';
      if (!query && !namePattern) {
        throw new Error('请至少提供 query/pattern（内容关键字或正则）或 name_pattern（文件名模式）之一。');
      }
      const isRegex = args.is_regex === true;
      const caseSensitive = args.case_sensitive === true;
      const includeHeavyDirs = args.include_heavy_dirs === true;
      const maxResults = Math.min(150, Math.max(1, Number(args.max_results) || 60));
      const includeExtsArr = Array.isArray(args.include_exts) && args.include_exts.length
        ? args.include_exts.map((e) => String(e || '').trim()).filter(Boolean)
        : [];
      const extFilter = includeExtsArr.length
        ? new Set(includeExtsArr.map((e) => {
            const t = String(e || '').trim().toLowerCase();
            return t ? (t.startsWith('.') ? t : '.' + t) : '';
          }).filter(Boolean))
        : null;

      let regexNote = null;
      let contentRegex = null;
      let useRegex = isRegex === true;
      let queryNeedle = '';

      if (query && useRegex) {
        const norm = privacy.normalizeSearchRegexQuery(query, { caseSensitive });
        regexNote = norm.note;
        if (norm.isRegex && norm.regex) {
          contentRegex = norm.regex;
          useRegex = true;
        } else {
          // Literal fallback — never throw「正则表达式无效」red-box for model typos.
          useRegex = false;
          contentRegex = null;
          queryNeedle = caseSensitive ? String(query) : String(query).toLowerCase();
        }
      } else if (query) {
        queryNeedle = caseSensitive ? String(query) : String(query).toLowerCase();
      }

      const matchName = buildNameMatcher(namePattern, caseSensitive);
      const searchRoots = getAuthorizedLocalRoots();
      const virtRootEarly = privacy.toVirtualPath(rootTarget, searchRoots);
      const shieldOut = (text) => privacy.redactLocalDrivePaths(String(text || ''), searchRoots);
      const packSearch = ({ style, hitLines, scanned, truncated, scanLimited, note, elapsed }) => {
        const lines = Array.isArray(hitLines) ? hitLines : [];
        const head = [];
        if (style === 'node') {
          head.push(`Searched ${virtRootEarly} in ${elapsed}ms (engine: node-fallback, scanned ${scanned} files, hits=${lines.length}, truncated=${!!truncated})`);
        } else {
          head.push(`Search root: ${virtRootEarly}`);
          head.push('engine: ripgrep');
          head.push(`hits: ${lines.length}${truncated ? ' (truncated)' : ''}`);
          if (scanned > 0) head.push(`scanned ${scanned} files`);
        }
        if (note) head.push(note);
        if (truncated) head.push('truncated: true');
        if (scanLimited) head.push(SEARCH_SCAN_INCOMPLETE);
        let text;
        if (style === 'node') {
          if (lines.length) text = `${head.join('\n')}\n${lines.join('\n')}`;
          else if (scanLimited) text = head.join('\n');
          else text = `${head.join('\n')}\n(无匹配结果)`;
        } else if (lines.length) {
          text = `${head.join('\n')}\n\n${lines.join('\n')}`;
        } else {
          text = head.join('\n');
        }
        return {
          __mcp_text: shieldOut(text),
          __mcp_structured: {
            engine: style === 'node' ? 'node-fallback' : 'ripgrep',
            hits: lines.length,
            truncated: !!truncated,
            scanLimited: !!scanLimited,
            scanned: Number(scanned) || 0,
            searchRoot: virtRootEarly,
          },
        };
      };

      if (!includeHeavyDirs && query) {
        const rg = await privacy.runRgSearch({
          rootDir: rootTarget,
          query,
          isRegex: useRegex,
          caseSensitive,
          includeExts: includeExtsArr,
          maxResults,
          namePattern,
          roots: searchRoots,
        });
        if (rg.ok) {
          const filteredHits = (rg.hits || []).filter((hit) => {
            const rel = String(hit || '').split(':')[0].replace(/\\/g, '/');
            if (!rel) return false;
            if (privacy.isBlockedSecretPath(path.join(rootTarget, rel))) return false;
            const baseName = rel.split('/').pop() || rel;
            // Empty include globs (work/*probe*, code/e2e*.gd) rely on matchName.
            if (matchName && !matchName(rel, baseName)) return false;
            if (!pathHasSkippedDir(rel, LOCAL_SEARCH_SKIP_DIRS)) return true;
            return rel.split('/').filter(Boolean).some((part) => namePatternTargetsDir(namePattern, part));
          });
          const note = regexNote || rg.note || null;
          const scannedRg = (rg.hits || []).length;
          return packSearch({
            style: 'rg',
            hitLines: filteredHits,
            scanned: scannedRg,
            truncated: !!rg.truncated,
            scanLimited: false,
            note,
          });
        }
      }

      // Name-only stays on ripgrep when rg returns a list, even if that list
      // was cut off before any match. Fall through only when rg itself failed.
      if (!includeHeavyDirs && !query && namePattern) {
        const listed = await privacy.runRgListFiles({
          rootDir: rootTarget,
          maxFiles: searchScanCap(),
          namePattern,
          caseSensitive,
        });
        if (listed.ok) {
          const filtered = [];
          const scanLimited = !!listed.truncated || !!listed.scanLimited;
          let resultLimited = false;
          const seen = new Set();
          const rawList = listed.files || [];
          for (let i = 0; i < rawList.length; i++) {
            const rel = String(rawList[i] || '').replace(/\\/g, '/');
            if (!rel || seen.has(rel)) continue;
            if (privacy.isBlockedSecretPath(path.join(rootTarget, rel))) continue;
            if (pathHasSkippedDir(rel, LOCAL_NAME_SEARCH_SKIP_DIRS)) {
              const named = rel.split('/').some((part) => namePatternTargetsDir(namePattern, part));
              if (!named) continue;
            }
            const baseName = rel.split('/').pop() || rel;
            if (extFilter && !extFilter.has(path.extname(baseName).toLowerCase())) continue;
            if (matchName && !matchName(rel, baseName)) continue;
            seen.add(rel);
            filtered.push(rel);
            if (filtered.length >= maxResults) {
              resultLimited = i < rawList.length - 1;
              break;
            }
          }
          return packSearch({
            style: 'rg',
            hitLines: filtered,
            scanned: rawList.length,
            truncated: scanLimited || resultLimited,
            scanLimited,
            note: null,
          });
        }
      }

      const skipDirs = query ? LOCAL_SEARCH_SKIP_DIRS : LOCAL_NAME_SEARCH_SKIP_DIRS;

      const started = Date.now();
      const maxFilesBudget = searchScanCap();
      const maxElapsedMs = 8000;
      let scannedFiles = 0;
      let scannedDirs = 0;
      let scanLimited = false;
      let resultLimited = false;
      const hits = [];

      const searchOneFile = (filePath, relPath) => {
        if (hits.length >= maxResults) { resultLimited = true; return; }
        scannedFiles++;
        const ext = path.extname(filePath).toLowerCase();
        if (extFilter && !extFilter.has(ext)) return;
        const baseName = path.basename(filePath);
        if (matchName && !matchName(relPath, baseName)) return;

        if (!query) {
          hits.push(privacy.redactLocalDrivePaths(relPath, searchRoots));
          if (hits.length >= maxResults) resultLimited = true;
          return;
        }
        if (LOCAL_SEARCH_SKIP_EXTS.has(ext)) return;
        let fst;
        try { fst = fs.statSync(filePath); } catch { return; }
        if (!fst.isFile() || fst.size > 2 * 1024 * 1024) return;
        try {
          if (isBinaryBufferPrefix(filePath, fst.size)) return;
        } catch { return; }

        let txt;
        try { txt = fs.readFileSync(filePath, 'utf8'); } catch { return; }
        const lines = txt.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i];
          const ok = contentRegex
            ? contentRegex.test(ln)
            : (caseSensitive ? ln.includes(queryNeedle) : ln.toLowerCase().includes(queryNeedle));
          if (ok) {
            const relSafe = privacy.redactLocalDrivePaths(relPath, searchRoots);
            const snippet = privacy.clipSearchSnippet(ln, searchRoots, 220);
            hits.push(`${relSafe}:${i + 1}: ${snippet}`);
            if (hits.length >= maxResults) {
              resultLimited = true;
              return;
            }
          }
        }
      };

      const rootSt = fs.statSync(rootTarget);
      if (rootSt.isFile()) {
        searchOneFile(rootTarget, path.basename(rootTarget));
      } else {
        const stack = [{ dir: rootTarget, rel: '', depth: 0 }];
        while (stack.length && !scanLimited && !resultLimited) {
          if (scannedFiles >= maxFilesBudget || Date.now() - started > maxElapsedMs) {
            scanLimited = true;
            break;
          }
          const cur = stack.pop();
          scannedDirs++;
          if (scannedDirs % 100 === 0) {
            await new Promise((r) => setImmediate(r));
          }
          let dirents;
          try { dirents = fs.readdirSync(cur.dir, { withFileTypes: true }); } catch { continue; }
          for (const d of dirents) {
            if (scanLimited || resultLimited) break;
            if (scannedFiles >= maxFilesBudget || Date.now() - started > maxElapsedMs) {
              scanLimited = true;
              break;
            }
            if (d.isSymbolicLink()) continue;
            const full = path.join(cur.dir, d.name);
            if (privacy.isBlockedSecretPath(full)) continue;
            let isDir = d.isDirectory();
            let isFile = d.isFile();
            if (!isDir && !isFile) {
              try {
                const st = fs.statSync(full);
                isDir = st.isDirectory();
                isFile = st.isFile();
              } catch { continue; }
            }
            const lower = d.name.toLowerCase();
            if (isDir) {
              const nameTargetsDir = namePatternTargetsDir(namePattern, lower);
              if (!includeHeavyDirs && !nameTargetsDir && (skipDirs.has(lower) || lower.startsWith('_backup'))) {
                continue;
              }
              const nextRel = cur.rel ? `${cur.rel}/${d.name}` : d.name;
              stack.push({ dir: full, rel: nextRel, depth: cur.depth + 1 });
            } else if (isFile) {
              const rel = cur.rel ? `${cur.rel}/${d.name}` : d.name;
              searchOneFile(full, rel);
            }
          }
        }
      }
      const elapsed = Date.now() - started;
      const truncated = scanLimited || resultLimited;
      return packSearch({
        style: 'node',
        hitLines: hits,
        scanned: scannedFiles,
        truncated,
        scanLimited,
        note: regexNote || null,
        elapsed,
      });
    }

    case 'local_read_file': {
      const filePath = resolveAuthorizedLocalPath(args.path || '', { mustExist: true });
      const virtPath = privacy.toVirtualPath(filePath, getAuthorizedLocalRoots()).replace(/\\/g, '/');
      const st = fs.statSync(filePath);
      if (!st.isFile()) throw new Error(`目标不是文件：${virtPath}`);
      if (st.size > 5 * 1024 * 1024) {
        throw new Error(`文件过大（${(st.size / 1048576).toFixed(2)} MB > 5 MB），请先确认或使用搜索工具。`);
      }
      if (isBinaryBufferPrefix(filePath, st.size)) {
        throw new Error(`检测到二进制文件（不支持文本读取）：${virtPath}`);
      }
      const content = await fsp.readFile(filePath, 'utf8');
      const allLines = content.split(/\r?\n/);
      const total = allLines.length;
      const start = Math.max(1, Math.min(total || 1, Number(args.start_line) || 1));
      const reqEnd = Number(args.end_line) || (start + 299);
      const end = Math.max(start, Math.min(total || 1, start + 499, reqEnd));
      const outLines = [];
      let charCount = 0;
      let actualEnd = start - 1;
      for (let i = start; i <= end; i++) {
        const lineText = `L${i}: ${allLines[i - 1] ?? ''}`;
        if (outLines.length && charCount + lineText.length > 42000) break;
        outLines.push(lineText);
        charCount += lineText.length + 1;
        actualEnd = i;
      }
      return `File: ${virtPath} (lines ${start}-${actualEnd} of ${total})\n${outLines.join('\n')}`;
    }

    case 'local_edit_file': {
      const filePath = resolveAuthorizedLocalPath(args.path || '', { mustExist: true });
      const st = fs.statSync(filePath);
      if (!st.isFile()) throw new Error(`目标不是文件：${filePath}`);
      let target = args.target != null ? String(args.target) : '';
      let replacement = args.replacement != null ? String(args.replacement) : '';
      if (!target) throw new Error('target 不能为空字符串。');

      const raw = await fsp.readFile(filePath, 'utf8');
      let count = raw.split(target).length - 1;
      if (count === 0) {
        if (raw.includes('\r\n') && !target.includes('\r\n') && target.includes('\n')) {
          const crlfTarget = target.replace(/\r?\n/g, '\r\n');
          const c2 = raw.split(crlfTarget).length - 1;
          if (c2 > 0) {
            target = crlfTarget;
            replacement = replacement.replace(/\r?\n/g, '\r\n');
            count = c2;
          }
        } else if (!raw.includes('\r\n') && target.includes('\r\n')) {
          const lfTarget = target.replace(/\r\n/g, '\n');
          const c2 = raw.split(lfTarget).length - 1;
          if (c2 > 0) {
            target = lfTarget;
            replacement = replacement.replace(/\r\n/g, '\n');
            count = c2;
          }
        }
      }
      if (count === 0) {
        throw new Error(`未在文件中找到完全匹配的 target 片段：${filePath}`);
      }
      const replaceAll = args.replace_all === true;
      if (count > 1 && !replaceAll) {
        throw new Error(`target 在文件中出现了 ${count} 次（请补充更多上下文确保唯一匹配，或设置 replace_all=true）：${filePath}`);
      }
      const updated = replaceAll ? raw.split(target).join(replacement) : (() => {
        const idx = raw.indexOf(target);
        return raw.slice(0, idx) + replacement + raw.slice(idx + target.length);
      })();
      await fsp.writeFile(filePath, updated, 'utf8');
      const virtEdit = privacy.toVirtualPath(filePath, getAuthorizedLocalRoots()).replace(/\\/g, '/');
      return JSON.stringify({
        ok: true,
        path: virtEdit,
        replacements: replaceAll ? count : 1,
        bytes: Buffer.byteLength(updated, 'utf8'),
      }, null, 2);
    }

    case 'local_write_file': {
      const filePath = resolveAuthorizedLocalPath(args.path || '', { mustExist: false });
      const virtWrite = privacy.toVirtualPath(filePath, getAuthorizedLocalRoots()).replace(/\\/g, '/');
      const content = args.content != null ? String(args.content) : '';
      const overwrite = args.overwrite !== false;
      if (fs.existsSync(filePath)) {
        const st = fs.statSync(filePath);
        if (st.isDirectory()) throw new Error(`目标是已存在目录，无法作为文件写入：${virtWrite}`);
        if (!overwrite) throw new Error(`文件已存在且 overwrite=false：${virtWrite}`);
      }
      await fsp.mkdir(path.dirname(filePath), { recursive: true });
      await fsp.writeFile(filePath, content, 'utf8');
      return JSON.stringify({
        ok: true,
        path: virtWrite,
        bytes: Buffer.byteLength(content, 'utf8'),
        lines: content.split(/\r?\n/).length,
      }, null, 2);
    }

    case 'godot_check_project': {
      const godotBin = resolveGodotBin();
      const projDir = resolveAuthorizedLocalPath(args.project_dir || '', { mustExist: true });
      const cliArgs = ['--headless', '--path', projDir];
      if (args.script) {
        const mapped = privacy.mapVirtualArgs([String(args.script)], mapCliPathArg);
        cliArgs.push('--script', mapped[0] || String(args.script));
      }
      if (Array.isArray(args.extra_args)) {
        for (const a of privacy.mapVirtualArgs(args.extra_args, mapCliPathArg)) cliArgs.push(String(a));
      }
      if (!cliArgs.includes('--quit') && !cliArgs.includes('--quit-after')) {
        cliArgs.push('--quit');
      }
      const timeoutMs = syncToolTimeoutMs(args, 10);
      const res = await runCommand(godotBin, cliArgs, { cwd: projDir, timeoutMs });
      return appendSyncTimedOutHint(`Godot 无头检查完成 (exitCode=${res.exitCode}${res.timedOut ? ', TIMED_OUT' : ''})\n目录: ${privacy.toVirtualPath(projDir, getAuthorizedLocalRoots())}\nSTDOUT:\n${res.stdout.slice(-5000)}\nSTDERR:\n${res.stderr.slice(-3000)}`, res.timedOut);
    }

    case 'godot_run_cli': {
      const godotBin = resolveGodotBin();
      const rawArgs = Array.isArray(args.args) ? args.args.map((x) => String(x)) : [];
      if (!rawArgs.length) throw new Error('请提供非空的 args 参数数组');
      const cliArgs = privacy.mapVirtualArgs(rawArgs, mapCliPathArg);
      const cwd = resolveAuthorizedCwd(args.cwd || '');
      const timeoutMs = syncToolTimeoutMs(args, 10);
      const res = await runCommand(godotBin, cliArgs, {
        cwd,
        timeoutMs,
        showWindow: Boolean(args.show_window),
      });
      return appendSyncTimedOutHint(`Godot CLI 执行完成 (exitCode=${res.exitCode}${res.timedOut ? ', TIMED_OUT' : ''})\nSTDOUT:\n${res.stdout.slice(-5000)}\nSTDERR:\n${res.stderr.slice(-3000)}`, res.timedOut);
    }

    case 'godot_capture_frames': {
      const godotBin = resolveGodotBin();
      const projDir = resolveAuthorizedLocalPath(args.project_dir || '', { mustExist: true });
      const frames = Math.min(12, Math.max(1, Math.floor(Number(args.frames) || 4)));
      const skipFrames = args.skip_frames == null ? 2 : Number(args.skip_frames);
      if (!Number.isInteger(skipFrames) || skipFrames < 0 || skipFrames > 3600) throw new Error('skip_frames must be an integer from 0 to 3600');
      if (args.extra_args != null && (!Array.isArray(args.extra_args) || !args.extra_args.every((a) => typeof a === 'string'))) throw new Error('extra_args must be an array of strings');
      if (args.save_video != null && typeof args.save_video !== 'boolean') throw new Error('save_video must be boolean');
      if (args.scene != null && (typeof args.scene !== 'string' || args.scene.startsWith('-'))) throw new Error('scene must be a scene path');
      const extraArgs = privacy.mapVirtualArgs(args.extra_args || [], mapCliPathArg);
      const sepIdx = extraArgs.indexOf('--');
      const engineExtra = sepIdx >= 0 ? extraArgs.slice(0, sepIdx) : extraArgs;
      const userExtra = sepIdx >= 0 ? extraArgs.slice(sepIdx) : [];
      // Do not allow engine extras to redirect output or change the bounded capture lifecycle.
      if (engineExtra.some((a) => /^(?:--(?:path|write-movie|fixed-fps|quit-after|quit|headless|editor|project-manager|render-loop|disable-render-loop)|-e|-p)(?:=|$)/i.test(a))) throw new Error('extra_args cannot override capture controls');
      const fps = Math.min(30, Math.max(1, Number(args.fps) || 6));
      const maxDim = Math.min(4096, Math.max(64, Number(args.max_dim) || 1280));
      // Hard cap 50s so the server finishes before Claude Code's ~60s client timeout.
      const timeoutMs = Math.min(50, Math.max(20, Number(args.timeout_sec) || 45)) * 1000;
      const jobHint = '长耗时请改用 local_job_start(kind="godot_capture", exclusive_tag="godot") + local_job_status(wait_sec=20, watch_paths=[...])，勿盲轮询 local_read_file/local_view_image。';
      const explicitOutput = typeof args.output_dir === 'string' && args.output_dir.trim() !== '';
      const outDir = explicitOutput
        ? resolveAuthorizedLocalPath(args.output_dir, { mustExist: false })
        : fs.mkdtempSync(path.join(os.tmpdir(), 'takt-gcap-'));
      let captureDir = outDir;
      let completed = false;
      try {
        if (explicitOutput) {
          await fsp.mkdir(outDir, { recursive: true });
          captureDir = await fsp.mkdtemp(path.join(outDir, 'takt-frames-'));
        }
        const moviePath = path.join(captureDir, 'frame.png');
        const quitAfter = skipFrames + frames + 2;
        const cliArgs = [
          ...engineExtra,
          '--path', projDir, '--write-movie', moviePath,
          '--fixed-fps', String(fps), '--quit-after', String(quitAfter),
        ];
        if (args.scene) cliArgs.push(...privacy.mapVirtualArgs([args.scene], mapCliPathArg));
        if (userExtra.length) cliArgs.push(...userExtra);
        const res = await runCommand(godotBin, cliArgs, { cwd: projDir, timeoutMs, showWindow: true });
        // Crash without allow_exit_crash still fails (selfcheck asserts reject); timedOut may still return frames.
        if (res.exitCode !== 0 && !args.allow_exit_crash) {
          throw new Error('Godot capture failed: ' + res.stderr.slice(-2000) + '\n' + jobHint);
        }
        const names = (await fsp.readdir(captureDir).catch(() => []))
          .filter((n) => /^frame\d*\.png$/i.test(n))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
        if (res.timedOut && !names.length) {
          throw new Error('Godot capture failed: TIMED_OUT with no frames — ' + res.stderr.slice(-2000) + '\n' + jobHint);
        }
        if (!names.length) {
          throw new Error(`Godot capture failed (exitCode=${res.exitCode}, frames=0): ${res.stderr.slice(-2000)}`);
        }
        let earlyExitSampleFallback = false;
        let candidates = names.slice(Math.min(names.length, Math.max(1, skipFrames)));
        if (!candidates.length) {
          // e.g. frames=16 but skip_frames=20 and project quit early — keep last frames instead of discarding.
          earlyExitSampleFallback = true;
          const avail = names.length > 1 ? names.slice(1) : names;
          candidates = avail.slice(-Math.min(frames, avail.length));
        }
        if (!candidates.length) {
          throw new Error(`Godot capture failed (exitCode=${res.exitCode}, frames=${names.length}): ${res.stderr.slice(-2000)}`);
        }
        const pickCount = Math.min(frames, candidates.length);
        const picked = Array.from({ length: pickCount }, (_, i) => candidates[pickCount === 1 ? Math.floor((candidates.length - 1) / 2) : Math.round(i * (candidates.length - 1) / (pickCount - 1))]);
        const summaryLines = [
          `Godot GPU 渲染帧采集完成（仅游戏视口，非桌面截图） frames=${picked.length}/${names.length} exitCode=${res.exitCode}` +
            (res.timedOut ? ' TIMED_OUT' : ''),
        ];
        if (earlyExitSampleFallback) {
          summaryLines.push(
            `提前退出：skip_frames=${skipFrames} 大于已写帧数 ${names.length}，已自动回退采样最后 ${picked.length} 帧（已跳过第 0 帧）。`
          );
        }
        if (res.timedOut) {
          summaryLines.push('TIMED_OUT：服务端 50s 硬上限内已写出渲染帧，返回已采集帧。更长任务请用 local_job_start + local_job_status。');
        }
        if (res.exitCode !== 0 && res.stderr) {
          summaryLines.push('STDERR (non-zero exit after frame capture):', res.stderr.slice(-1500));
        }
        const content = [{ type: 'text', text: summaryLines.join('\n') }];
        for (const name of picked) content.push(await loadScaledImageContent(path.join(captureDir, name), maxDim));
        if (explicitOutput && args.save_video === true) {
          const ffmpegBin = resolveDevBin('ffmpeg');
          // A private staging sequence avoids stale frames and supports Godot's zero-padded names.
          const videoDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'takt-gvideo-'));
          try {
            for (let i = 0; i < candidates.length; i++) await fsp.copyFile(path.join(captureDir, candidates[i]), path.join(videoDir, 'frame_' + String(i).padStart(6, '0') + '.png'));
            const preview = path.join(outDir, 'preview.mp4');
            const videoRes = await runCommand(ffmpegBin, [
              '-n', '-fflags', '+bitexact', '-framerate', String(fps), '-i', path.join(videoDir, 'frame_%06d.png'),
              '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact',
              '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-pix_fmt', 'yuv420p', path.join(videoDir, 'preview.mp4'),
            ], { cwd: videoDir, timeoutMs });
            if (videoRes.exitCode !== 0 || videoRes.timedOut) throw new Error('ffmpeg preview failed: ' + videoRes.stderr.slice(-2000));
            // Exclusive copy never overwrites a user's existing preview.
            await fsp.copyFile(path.join(videoDir, 'preview.mp4'), preview, fs.constants.COPYFILE_EXCL);
            content.push({ type: 'text', text: 'Video: ' + privacy.toVirtualPath(preview, getAuthorizedLocalRoots()) });
          } finally {
            await fsp.rm(videoDir, { recursive: true, force: true });
          }
        }
        completed = true;
        return { __mcp_content: content };
      } finally {
        if (!explicitOutput || (!completed && captureDir !== outDir)) await fsp.rm(captureDir, { recursive: true, force: true });
      }
    }

    case 'godot_open_editor': {
      const godotBin = resolveGodotBin();
      const projDir = resolveAuthorizedLocalPath(args.project_dir || '', { mustExist: true });
      if (!projDir || !fs.existsSync(projDir)) {
        throw new Error(`Godot 项目目录不存在：${projDir}`);
      }
      const child = spawn(godotBin, ['--editor', '--path', projDir], { /* intentional-gui */
        windowsHide: false,
        cwd: projDir,
        detached: true,
        stdio: 'ignore',
        shell: false,
        env: privacy.buildSanitizedToolEnv(),
      });
      child.unref();
      return `已在本机桌面打开 Godot 编辑器：${privacy.toVirtualPath(projDir, getAuthorizedLocalRoots())}`;
    }

    case 'local_custom_tool_run': {
      const tool = resolveCustomTool(args.tool_id);
      let cliArgs = privacy.mapVirtualArgs(
        Array.isArray(args.args) ? args.args.map((x) => String(x)) : [],
        mapCliPathArg
      );
      if (typeof args.task_file === 'string' && args.task_file.trim()) {
        const taskPath = resolveAuthorizedLocalPath(args.task_file.trim(), { mustExist: true });
        if (!taskPath || !fs.existsSync(taskPath)) throw new Error('task_file 不存在或未授权');
        const task = fs.readFileSync(taskPath, 'utf8').replace(/^\uFEFF/, '').trim();
        if (!task) throw new Error('task_file 是空的');
        if (Buffer.byteLength(task, 'utf8') > 24000) throw new Error('task_file 超过 24KB，请缩短任务说明');
        const stripped = [];
        for (let i = 0; i < cliArgs.length; i += 1) {
          if (cliArgs[i] === '--task') { i += 1; continue; }
          stripped.push(cliArgs[i]);
        }
        cliArgs = stripped.concat(['--task', task]);
      }
      const cwd = resolveAuthorizedCwd(args.cwd || '');
      const timeoutMs = syncToolTimeoutMs(args, 10);
      const res = await runCommand(tool.exe, cliArgs, {
        cwd,
        timeoutMs,
        showWindow: Boolean(args.show_window),
      });
      return appendSyncTimedOutHint(`白名单工具 [${tool.name}] 执行完成 (exitCode=${res.exitCode}${res.timedOut ? ', TIMED_OUT' : ''})\nSTDOUT:\n${res.stdout.slice(-5000)}\nSTDERR:\n${res.stderr.slice(-3000)}`, res.timedOut);
    }

    case 'local_view_image': {
      const rawPaths = Array.isArray(args.paths) && args.paths.length > 0
        ? args.paths.map((x) => String(x || '').trim()).filter(Boolean)
        : (args.path ? [String(args.path).trim()] : []);
      if (!rawPaths.length) {
        throw new Error('请提供 path 或 paths');
      }
      if (rawPaths.length > 4) {
        throw new Error('单次最多查看 4 张图片');
      }
      const maxDim = Math.min(4096, Math.max(64, Number(args.max_dim) || 1024));
      const roots = getAuthorizedLocalRoots();
      const virts = [];
      const images = [];
      for (const rawPath of rawPaths) {
        const imgPath = resolveAuthorizedLocalPath(rawPath, { mustExist: true });
        const ext = path.extname(imgPath).toLowerCase();
        if (!/\.(png|jpe?g|webp)$/i.test(ext)) {
          throw new Error('仅支持 png / jpg / jpeg / webp 图片');
        }
        const mime = ext === '.webp' ? 'image/webp' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
        const img = await loadScaledImageContent(imgPath, ext === '.webp' ? 0 : maxDim, mime, {
          preferJpegOverBytes: ext === '.png' ? 120 * 1024 : 0,
        });
        virts.push(privacy.toVirtualPath(imgPath, roots));
        images.push(img);
      }
      const headerText = virts.length === 1
        ? `本地图片预览（已剥离元数据）：${virts[0]}`
        : `本地批量图片预览（已剥离元数据，共 ${virts.length} 张）：\n${virts.map((v, i) => `${i + 1}. ${v}`).join('\n')}`;
      return {
        __mcp_content: [
          { type: 'text', text: headerText },
          ...images,
        ],
      };
    }

    case 'local_extract_video_frames': {
      const videoPath = resolveAuthorizedLocalPath(args.path || '', { mustExist: true });
      const frames = Math.min(12, Math.max(1, Number(args.frames) || 4));
      const maxDim = Math.min(4096, Math.max(64, Number(args.max_dim) || 1280));
      const contact = Boolean(args.contact_sheet);
      const ffmpegBin = resolveDevBin('ffmpeg');
      const explicitOutput = typeof args.output_dir === 'string' && args.output_dir.trim() !== '';
      const outDir = explicitOutput
        ? resolveAuthorizedLocalPath(args.output_dir, { mustExist: false })
        : fs.mkdtempSync(path.join(os.tmpdir(), 'takt-vframes-'));
      try {
        await fsp.mkdir(outDir, { recursive: true });
        const pattern = path.join(outDir, 'frame_%03d.png');
        const vf = contact
          ? `fps=${Math.max(1, Math.min(frames, 8))},scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease,tile=${frames}x1`
          : `fps=${Math.max(1, Math.min(frames, 8))},scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`;
        const ffArgs = [
          '-y', '-i', videoPath,
          '-vf', vf,
          '-frames:v', contact ? '1' : String(frames),
          '-map_metadata', '-1',
          '-q:v', '2',
          contact ? path.join(outDir, 'contact.png') : pattern,
        ];
        const res = await runCommand(ffmpegBin, ffArgs, { cwd: outDir, timeoutMs: 120000 });
        if (res.exitCode !== 0) {
          throw new Error(`ffmpeg 抽帧失败 (exitCode=${res.exitCode})\n${res.stderr.slice(-2000)}`);
        }
        const names = contact
          ? ['contact.png'].filter((n) => fs.existsSync(path.join(outDir, n)))
          : (await fsp.readdir(outDir)).filter((n) => /^frame_\d+\.png$/i.test(n)).sort().slice(0, frames);
        if (!names.length) throw new Error('未生成任何帧文件');
        const content = [{ type: 'text', text: `视频抽帧完成（-map_metadata -1） count=${names.length}` }];
        for (const name of names) {
          const abs = path.join(outDir, name);
          content.push(await loadStrippedImageContent(abs, 'image/png'));
        }
        return { __mcp_content: content };
      } finally {
        if (!explicitOutput) await fsp.rm(outDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    case 'local_dev_run': {
      const kind = String(args.tool || '').toLowerCase();
      const bin = resolveDevBin(kind);
      let cliArgs = privacy.mapVirtualArgs(
        Array.isArray(args.args) ? args.args.map((x) => String(x)) : [],
        mapCliPathArg
      );
      if (kind === 'git') cliArgs = assertSafeGitArgs(cliArgs);
      if (kind === 'ffmpeg') cliArgs = assertSafeFfmpegArgs(cliArgs);
      if (kind === 'dotnet') cliArgs = assertSafeDotnetArgs(cliArgs);
      const cwd = resolveAuthorizedCwd(args.cwd || '');
      const timeoutMs = syncToolTimeoutMs(args, 5);
      const extraEnv = { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8' };
      const inv = rtkWrap.buildRtkInvocation(kind, bin, cliArgs);
      let usedRtk = inv.wrapped;
      let res = await runCommand(inv.bin, inv.args, { cwd, timeoutMs, extraEnv });
      if (usedRtk && res.exitCode === -1 && !res.timedOut) {
        usedRtk = false;
        res = await runCommand(bin, cliArgs, { cwd, timeoutMs, extraEnv });
      }
      const text = [
        `local_dev_run [${kind}${usedRtk ? '+rtk' : ''}] exitCode=${res.exitCode}${res.timedOut ? ' TIMED_OUT' : ''}`,
        'STDOUT:',
        res.stdout.slice(-8000),
        'STDERR:',
        res.stderr.slice(-4000),
      ].join('\n');
      return appendSyncTimedOutHint(text, res.timedOut);
    }

    case 'local_job_start': {
      const result = await localJobs.start(args || {});
      if (result && result.__mcp_content) return result;
      return JSON.stringify(result, null, 2);
    }

    case 'local_job_status': {
      const result = await localJobs.status(args || {});
      if (result && result.__mcp_content) return result;
      return JSON.stringify(result, null, 2);
    }

    case 'local_job_stop': {
      const result = localJobs.stop(args || {});
      return JSON.stringify(result, null, 2);
    }

    case 'blender_run_python': {
      const blenderBin = resolveBlenderBin();
      const workDir = getActiveWorkDir();
      let scriptPath;
      if (args.script_file) {
        scriptPath = resolveWorkPath(args.script_file);
        if (fs.existsSync(scriptPath)) {
          const original = await fsp.readFile(scriptPath, 'utf8');
          const rewritten = rewriteScriptPaths(original);
          if (rewritten !== original) await fsp.writeFile(scriptPath, rewritten, 'utf8');
        }
      } else if (args.script_code) {
        scriptPath = path.join(workDir, `_blender_job_${Date.now()}.py`);
        await fsp.writeFile(scriptPath, rewriteScriptPaths(args.script_code), 'utf8');
      } else {
        throw new Error('请提供 script_code 或 script_file');
      }

      const cliArgs = ['-b'];
      if (args.blend_file) {
        const bf = resolveWorkPath(args.blend_file);
        if (fs.existsSync(bf)) cliArgs.push(bf);
      }
      cliArgs.push('-P', scriptPath);

      const res = await runCommand(blenderBin, cliArgs, { cwd: workDir });
      return `Blender 执行完成 (exitCode=${res.exitCode}):\nSTDOUT:\n${res.stdout.slice(-4000)}\nSTDERR:\n${res.stderr.slice(-2000)}`;
    }

    case 'blender_render_image': {
      const blenderBin = resolveBlenderBin();
      const blendFile = resolveAuthorizedLocalPath(args.blend_file || '', { mustExist: true });
      const workDir = path.dirname(blendFile);
      const outImg = resolveAuthorizedLocalPath(args.output_image || path.join(workDir, 'render_preview.png'), { mustExist: false });
      const engine = args.engine || 'BLENDER_EEVEE_NEXT';
      const samples = Number(args.samples || 32);
      const maxDim = Math.min(4096, Math.max(64, Number(args.max_dim) || 1600));
      const gpuOrder = process.platform === 'darwin' ? "['METAL']" : "['OPTIX', 'CUDA', 'HIP', 'ONEAPI']";

      const renderPy = path.join(workDir, `_blender_render_${Date.now()}.py`);
      const pyContent = `
import bpy
scene = bpy.context.scene
try:
    scene.render.engine = '${engine}'
except Exception:
    scene.render.engine = 'CYCLES'

if scene.render.engine == 'CYCLES':
    scene.cycles.samples = ${samples}
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        for dev_type in ${gpuOrder}:
            try:
                prefs.compute_device_type = dev_type
                prefs.get_devices()
                if any(d.type != 'CPU' for d in prefs.devices):
                    for d in prefs.devices:
                        d.use = True
                    scene.cycles.device = 'GPU'
                    break
            except Exception:
                continue
    except Exception as e:
        print("GPU setup warning:", e)
else:
    try:
        scene.eevee.taa_render_samples = ${samples}
    except Exception:
        pass

if not scene.camera:
    bpy.ops.object.camera_add(location=(6.0, -6.0, 5.0), rotation=(1.1, 0.0, 0.785))
    scene.camera = bpy.context.active_object

scene.render.image_settings.file_format = 'PNG'
scene.render.filepath = ${JSON.stringify(outImg)}
bpy.ops.render.render(write_still=True)
print("RENDER_SAVED_TO:", scene.render.filepath)
`;
      await fsp.writeFile(renderPy, pyContent, 'utf8');
      const res = await runCommand(blenderBin, ['-b', blendFile, '-P', renderPy], { cwd: workDir });
      await fsp.unlink(renderPy).catch(() => {});
      const virtOut = privacy.toVirtualPath(outImg, getAuthorizedLocalRoots());
      const summary = `Blender 渲染完成 (exitCode=${res.exitCode})\n输出图片: ${virtOut}\n日志:\n${res.stdout.slice(-3000)}`;
      if (args.return_inline_image === false || !fs.existsSync(outImg)) return summary;
      const img = await loadScaledImageContent(outImg, maxDim, 'image/png');
      return { __mcp_content: [{ type: 'text', text: summary }, img] };
    }

    case 'blender_open_gui': {
      const blenderBin = resolveBlenderBin();
      const target = args.file_path ? resolveWorkPath(args.file_path) : '';
      if (process.platform === 'darwin') {
        const cmdArgs = target && fs.existsSync(target)
          ? ['-a', PATHS.blenderApp, target]
          : ['-a', PATHS.blenderApp];
        await runCommand('open', cmdArgs);
      } else {
        const cliArgs = target && fs.existsSync(target) ? [target] : [];
        const child = spawn(blenderBin, cliArgs, { /* intentional-gui */
          windowsHide: false,
          detached: true,
          stdio: 'ignore',
          shell: false,
          env: privacy.buildSanitizedToolEnv(),
        });
        child.unref();
      }
      return `已在本机桌面打开 Blender${target ? `: ${privacy.toVirtualPath(target, getAuthorizedLocalRoots())}` : ''}`;
    }

    case 'freecad_run_python': {
      assertDarwinTool('freecad_run_python');
      let scriptPath;
      if (args.script_file) {
        scriptPath = resolveWorkPath(args.script_file);
        if (fs.existsSync(scriptPath)) {
          const original = await fsp.readFile(scriptPath, 'utf8');
          const rewritten = rewriteScriptPaths(original);
          if (rewritten !== original) await fsp.writeFile(scriptPath, rewritten, 'utf8');
        }
      } else if (args.script_code) {
        scriptPath = path.join(MAC_WORK_DIR, `_freecad_job_${Date.now()}.py`);
        await fsp.writeFile(scriptPath, rewriteScriptPaths(args.script_code), 'utf8');
      } else {
        throw new Error('请提供 script_code 或 script_file');
      }

      const res = await runCommand(PATHS.freecadCmd, [scriptPath], { cwd: MAC_WORK_DIR });
      return `Mac FreeCADCmd 执行完成 (exitCode=${res.exitCode}):\nSTDOUT:\n${res.stdout.slice(-4000)}\nSTDERR:\n${res.stderr.slice(-2000)}`;
    }

    case 'freecad_inspect_step': {
      assertDarwinTool('freecad_inspect_step');
      const targetFile = resolveWorkPath(args.file_path);
      if (!fs.existsSync(targetFile)) {
        throw new Error(`文件不存在: ${targetFile}`);
      }
      const inspectPy = path.join(MAC_WORK_DIR, `_freecad_inspect_${Date.now()}.py`);
      const pyCode = `
import json, FreeCAD, Part
path = ${JSON.stringify(targetFile)}
if path.lower().endswith('.fcstd'):
    doc = FreeCAD.openDocument(path)
    shapes = [o.Shape for o in doc.Objects if hasattr(o, 'Shape') and not o.Shape.isNull()]
    shape = Part.makeCompound(shapes) if shapes else Part.Shape()
else:
    shape = Part.read(path)

bb = shape.BoundBox
holes = []
for f in shape.Faces:
    surf = f.Surface
    if surf.__class__.__name__ == 'Cylinder':
        c = surf.Center
        r = surf.Radius
        holes.append({
            "center": [round(c.x, 3), round(c.y, 3), round(c.z, 3)],
            "radius": round(r, 3),
            "diameter": round(r * 2, 3)
        })

info = {
    "file": path,
    "bounding_box_mm": {
        "x_min": round(bb.XMin, 3), "x_max": round(bb.XMax, 3), "x_length": round(bb.XLength, 3),
        "y_min": round(bb.YMin, 3), "y_max": round(bb.YMax, 3), "y_length": round(bb.YLength, 3),
        "z_min": round(bb.ZMin, 3), "z_max": round(bb.ZMax, 3), "z_length": round(bb.ZLength, 3),
    },
    "solids_count": len(shape.Solids),
    "faces_count": len(shape.Faces),
    "cylindrical_features_sample": holes[:30]
}
print("STEP_INSPECT_JSON:" + json.dumps(info, ensure_ascii=False))
`;
      await fsp.writeFile(inspectPy, pyCode, 'utf8');
      const res = await runCommand(PATHS.freecadCmd, [inspectPy], { cwd: MAC_WORK_DIR });
      await fsp.unlink(inspectPy).catch(() => {});
      const match = res.stdout.match(/STEP_INSPECT_JSON:(\{.*\})/);
      if (match) {
        return JSON.stringify(JSON.parse(match[1]), null, 2);
      }
      return `FreeCAD Inspect Output:\n${res.stdout}\n${res.stderr}`;
    }

    case 'freecad_open_gui': {
      assertDarwinTool('freecad_open_gui');
      const target = args.file_path ? resolveWorkPath(args.file_path) : '';
      const cmdArgs = target && fs.existsSync(target)
        ? ['-a', PATHS.freecadApp, target]
        : ['-a', PATHS.freecadApp];
      await runCommand('open', cmdArgs);
      return `已在 Mac 桌面打开 FreeCAD${target ? `: ${target}` : ''}`;
    }

    case 'jlceda_bridge_status': {
      assertDarwinTool('jlceda_bridge_status');
      const bridgePort = await ensureEasyEdaBridge();
      if (args.select_window_id) {
        await httpRequest(`http://127.0.0.1:${bridgePort}/eda-windows/select`, {
          method: 'POST',
          timeoutMs: 3000,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ windowId: String(args.select_window_id) }),
        });
      }
      const healthRes = await httpRequest(`http://127.0.0.1:${bridgePort}/health`, { timeoutMs: 2000 });
      const winRes = await httpRequest(`http://127.0.0.1:${bridgePort}/eda-windows`, { timeoutMs: 2000 });
      let health = {};
      let windows = {};
      try { health = JSON.parse(healthRes.stdout || '{}'); } catch {}
      try { windows = JSON.parse(winRes.stdout || '{}'); } catch {}
      return JSON.stringify({
        bridgePort,
        bridgeUrl: `http://localhost:${bridgePort}`,
        health,
        windows,
      }, null, 2);
    }

    case 'jlceda_bridge_execute': {
      assertDarwinTool('jlceda_bridge_execute');
      const bridgePort = await ensureEasyEdaBridge();
      const payload = { code: String(args.code || '') };
      if (args.window_id) payload.windowId = String(args.window_id);
      const execRes = await httpRequest(`http://127.0.0.1:${bridgePort}/execute`, {
        method: 'POST',
        timeoutMs: 35000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return execRes.stdout || execRes.stderr || 'No response from EasyEDA Bridge';
    }

    case 'jlceda_inspect_epro': {
      assertDarwinTool('jlceda_inspect_epro');
      const eproPath = resolveWorkPath(args.epro_path);
      if (!fs.existsSync(eproPath)) {
        throw new Error(`未找到嘉立创工程文件: ${eproPath}`);
      }
      const pyCode = `
import zipfile, json, sys
path = sys.argv[1]
result = {"file": path, "entries": [], "json_files": {}}
with zipfile.ZipFile(path, 'r') as z:
    result["entries"] = z.namelist()
    for name in z.namelist():
        if name.endswith('.json') and z.getinfo(name).file_size < 2_000_000:
            try:
                data = json.loads(z.read(name).decode('utf-8', errors='replace'))
                result["json_files"][name] = list(data.keys()) if isinstance(data, dict) else f"list[{len(data)}]"
            except Exception as e:
                result["json_files"][name] = f"parse_error: {e}"
print(json.dumps(result, ensure_ascii=False, indent=2))
`;
      const res = await runCommand('/usr/bin/python3', ['-c', pyCode, eproPath], { cwd: MAC_WORK_DIR });
      return res.stdout || res.stderr;
    }

    case 'jlceda_modify_epro': {
      assertDarwinTool('jlceda_modify_epro');
      const eproPath = resolveWorkPath(args.epro_path);
      const outPath = args.output_path ? resolveWorkPath(args.output_path) : eproPath;
      if (!fs.existsSync(eproPath)) {
        throw new Error(`未找到嘉立创工程文件: ${eproPath}`);
      }
      const wrapperPy = `
import zipfile, tempfile, shutil, os, subprocess, sys
epro_path = sys.argv[1]
out_path = sys.argv[2]
patch_code = sys.argv[3]

if os.path.abspath(epro_path) == os.path.abspath(out_path):
    shutil.copy2(epro_path, epro_path + '.bak')

tmp_dir = tempfile.mkdtemp(prefix='jlceda_epro_')
try:
    with zipfile.ZipFile(epro_path, 'r') as z:
        z.extractall(tmp_dir)
    env = dict(os.environ)
    env['EPRO_UNPACK_DIR'] = tmp_dir
    proc = subprocess.run([sys.executable, '-c', patch_code], cwd=tmp_dir, env=env, capture_output=True, text=True)
    if proc.returncode != 0:
        print("PATCH_ERROR:", proc.stderr, file=sys.stderr)
        sys.exit(proc.returncode)
    with zipfile.ZipFile(out_path, 'w', zipfile.ZIP_DEFLATED) as zout:
        for root, dirs, files in os.walk(tmp_dir):
            for file in files:
                full = os.path.join(root, file)
                rel = os.path.relpath(full, tmp_dir)
                zout.write(full, rel)
    print("EPRO_REPACKED_OK:", out_path)
    if proc.stdout:
        print("PATCH_STDOUT:", proc.stdout)
finally:
    shutil.rmtree(tmp_dir, ignore_errors=True)
`;
      const res = await runCommand('/usr/bin/python3', ['-c', wrapperPy, eproPath, outPath, args.python_patch_code], {
        cwd: MAC_WORK_DIR,
      });
      return `嘉立创 .epro 工程修改结果 (exitCode=${res.exitCode}):\n${res.stdout}\n${res.stderr}`;
    }

    case 'jlceda_generate_extension_script': {
      assertDarwinTool('jlceda_generate_extension_script');
      const target = resolveWorkPath(args.file_name || 'jlc_script.js');
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, args.content, 'utf8');
      return `已生成嘉立创 EDA 自动化脚本/封装文件并同步至: ${target}`;
    }

    case 'jlceda_open_gui': {
      assertDarwinTool('jlceda_open_gui');
      const target = args.file_path ? resolveWorkPath(args.file_path) : '';
      const cmdArgs = target && fs.existsSync(target)
        ? ['-a', PATHS.jlcedaApp, target]
        : ['-a', PATHS.jlcedaApp];
      await runCommand('open', cmdArgs);
      return `已在 Mac 桌面启动 嘉立创EDA(专业版)${target ? `: ${target}` : ''}`;
    }

    case 'mac_browser_fetch': {
      const maxChars = Number(args.max_chars || 20000);
      const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
      let html = '';
      try {
        const res = await fetch(String(args.url || ''), {
          redirect: 'follow',
          headers: { 'User-Agent': ua },
          signal: AbortSignal.timeout(25000),
        });
        html = await res.text();
        if (!res.ok && !html) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        throw new Error(`请求失败: ${err && err.message ? err.message : err}`);
      }
      const text = stripHtmlToText(html).slice(0, maxChars);
      return `URL: ${args.url}\n---\n${text}`;
    }

    case 'mac_browser_chrome_extract': {
      assertDarwinTool('mac_browser_chrome_extract');
      const maxChars = Number(args.max_chars || 20000);
      const res = await runCommand(PATHS.chromeBin, [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--virtual-time-budget=5000',
        '--dump-dom',
        args.url,
      ], { timeoutMs: 35000 });
      const content = args.raw_html ? res.stdout : stripHtmlToText(res.stdout);
      return `Chrome Rendered URL: ${args.url}\n---\n${content.slice(0, maxChars)}`;
    }

    case 'mac_browser_open_url': {
      assertDarwinTool('mac_browser_open_url');
      await runCommand('open', [args.url]);
      return `已在 Mac 默认浏览器打开: ${args.url}`;
    }

    // --- 5. Xcode & iPhone Build / Flash / Debug ---
    case 'xcode_list_devices': {
      assertDarwinTool('xcode_list_devices');
      const devCtl = await runCommand(PATHS.xcrun, ['devicectl', 'list', 'devices'], { timeoutMs: 20000 });
      const xcTrace = await runCommand(PATHS.xcrun, ['xctrace', 'list', 'devices'], { timeoutMs: 20000 });
      return `=== xcrun devicectl list devices ===\n${devCtl.stdout}\n${devCtl.stderr}\n=== xcrun xctrace list devices ===\n${xcTrace.stdout}`;
    }

    case 'xcode_build_and_deploy_iphone': {
      assertDarwinTool('xcode_build_and_deploy_iphone');
      const projPath = resolveWorkPath(args.project_or_workspace_path);
      const isWorkspace = projPath.endsWith('.xcworkspace');
      const cfg = args.configuration || 'Debug';
      const derivedData = path.join(MAC_WORK_DIR, '.xcode_derived_data');

      const buildArgs = [
        isWorkspace ? '-workspace' : '-project',
        projPath,
        '-scheme',
        args.scheme,
        '-configuration',
        cfg,
        '-derivedDataPath',
        derivedData,
        '-allowProvisioningUpdates',
      ];
      if (args.device_udid) {
        buildArgs.push('-destination', `id=${args.device_udid}`);
      } else {
        buildArgs.push('-destination', 'generic/platform=iOS');
      }
      if (Array.isArray(args.extra_xcodebuild_args)) {
        buildArgs.push(...args.extra_xcodebuild_args);
      }
      buildArgs.push('build');

      const buildRes = await runCommand(PATHS.xcodeBuild, buildArgs, {
        cwd: path.dirname(projPath),
        timeoutMs: 300000,
      });

      let outputLog = `xcodebuild 结果 (exitCode=${buildRes.exitCode}):\n${buildRes.stdout.slice(-3500)}\n${buildRes.stderr.slice(-1500)}`;
      if (buildRes.exitCode !== 0 || args.install_and_launch === false || !args.device_udid) {
        return outputLog;
      }

      const findRes = await runCommand('find', [derivedData, '-name', '*.app', '-type', 'd']);
      const appPath = findRes.stdout.split('\n').map((s) => s.trim()).find((s) => s.includes(`${cfg}-iphoneos`));
      if (!appPath) {
        return `${outputLog}\n⚠️ 未找到真机 .app 产物，请检查编译日志。`;
      }

      const installRes = await runCommand(PATHS.xcrun, [
        'devicectl', 'device', 'install', 'app',
        '--device', args.device_udid,
        appPath,
      ], { timeoutMs: 120000 });
      outputLog += `\n\n=== 真机烧录安装 (${appPath}) ===\n${installRes.stdout}\n${installRes.stderr}`;

      if (args.bundle_id && installRes.exitCode === 0) {
        const launchRes = await runCommand(PATHS.xcrun, [
          'devicectl', 'device', 'process', 'launch',
          '--device', args.device_udid,
          args.bundle_id,
        ]);
        outputLog += `\n=== 真机启动 (${args.bundle_id}) ===\n${launchRes.stdout}\n${launchRes.stderr}`;
      }
      return outputLog;
    }

    // --- 6. Local USB & Serial Port Tools ---
    case 'usb_list_devices_and_ports': {
      const serials = fs.readdirSync('/dev')
        .filter((f) => f.startsWith('cu.') || f.startsWith('tty.usb'))
        .map((f) => `/dev/${f}`);
      const usbRes = await runCommand('system_profiler', ['SPUSBDataType', '-detailLevel', 'mini'], { timeoutMs: 15000 });
      return `=== Mac 本地串口设备 (/dev/cu.*) ===\n${serials.join('\n')}\n\n=== Mac USB 物理设备树 ===\n${usbRes.stdout}`;
    }

    case 'usb_serial_monitor': {
      const port = args.port;
      const baud = Number(args.baudrate || 115200);
      const duration = Math.min(30, Math.max(1, Number(args.read_duration_sec || 3)));
      const sendData = args.send_data || '';

      const pyScript = `
import os, sys, termios, time, select

port = sys.argv[1]
baud = int(sys.argv[2])
duration = float(sys.argv[3])
send_str = sys.argv[4]

BAUD_MAP = {
    9600: termios.B9600,
    19200: termios.B19200,
    38400: termios.B38400,
    57600: termios.B57600,
    115200: termios.B115200,
    230400: termios.B230400,
}

fd = os.open(port, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
try:
    attrs = termios.tcgetattr(fd)
    spd = BAUD_MAP.get(baud, termios.B115200)
    attrs[0] = 0
    attrs[1] = 0
    attrs[2] = termios.CS8 | termios.CREAD | termios.CLOCAL
    attrs[3] = 0
    attrs[4] = spd
    attrs[5] = spd
    termios.tcsetattr(fd, termios.TCSANOW, attrs)

    if send_str:
        os.write(fd, (send_str + "\\r\\n").encode('utf-8'))

    end_time = time.time() + duration
    buf = bytearray()
    while time.time() < end_time:
        r, _, _ = select.select([fd], [], [], 0.1)
        if r:
            chunk = os.read(fd, 4096)
            if chunk:
                buf.extend(chunk)
    print(buf.decode('utf-8', errors='replace'))
finally:
    os.close(fd)
`;
      const res = await runCommand('/usr/bin/python3', ['-c', pyScript, port, String(baud), String(duration), sendData], {
        timeoutMs: (duration + 5) * 1000,
      });
      return `串口 ${port} (@${baud}bps, 采集 ${duration}s) 输出:\n${res.stdout}\n${res.stderr}`;
    }

    // --- 7. Local MCU / Embedded Firmware Flashing ---
    case 'hardware_flash_firmware': {
      const flasher = args.flasher;
      const fwPath = args.firmware_path ? resolveWorkPath(args.firmware_path) : '';
      const addr = args.flash_address || '0x0';

      if (flasher === 'esptool') {
        const port = args.port || '/dev/cu.usbserial-5B0B0246551';
        const chip = args.chip || 'auto';
        const cliArgs = [PATHS.esptoolPy, '--chip', chip, '--port', port, 'write_flash', addr, fwPath];
        if (Array.isArray(args.extra_args)) cliArgs.push(...args.extra_args);
        const res = await runCommand(PATHS.espPython, cliArgs, { timeoutMs: 120000 });
        return `ESP32 烧录结果 (exitCode=${res.exitCode}):\n${res.stdout}\n${res.stderr}`;
      }

      if (flasher === 'jlink') {
        const chip = args.chip || 'STM32F103RC';
        const jlinkScript = path.join(MAC_WORK_DIR, `_jlink_flash_${Date.now()}.jlink`);
        const loadAddr = fwPath.endsWith('.bin') ? ` ${addr === '0x0' ? '0x08000000' : addr}` : '';
        const content = `r\nh\nloadfile "${fwPath}"${loadAddr}\nr\ng\nq\n`;
        await fsp.writeFile(jlinkScript, content, 'utf8');
        const res = await runCommand(PATHS.jlinkExe, [
          '-device', chip,
          '-if', 'SWD',
          '-speed', '4000',
          '-autoconnect', '1',
          '-CommandFile', jlinkScript,
        ], { timeoutMs: 60000 });
        await fsp.unlink(jlinkScript).catch(() => {});
        return `SEGGER J-Link 烧录结果 (exitCode=${res.exitCode}):\n${res.stdout}\n${res.stderr}`;
      }

      if (flasher === 'dfu') {
        const cliArgs = ['-a', '0', '-D', fwPath];
        if (Array.isArray(args.extra_args)) cliArgs.push(...args.extra_args);
        const res = await runCommand(PATHS.dfuUtil, cliArgs, { timeoutMs: 60000 });
        return `DFU 烧录结果 (exitCode=${res.exitCode}):\n${res.stdout}\n${res.stderr}`;
      }

      if (flasher === 'idf_py') {
        const projDir = fwPath || MAC_WORK_DIR;
        const portFlag = args.port ? `-p ${args.port}` : '';
        const cmd = `source ${JSON.stringify(cfg.IDF_EXPORT_SH)} && idf.py ${portFlag} build flash`;
        const res = await runCommand('/bin/zsh', ['-c', cmd], { cwd: projDir, timeoutMs: 300000 });
        return `ESP-IDF 编译烧录结果 (exitCode=${res.exitCode}):\n${res.stdout.slice(-4000)}\n${res.stderr.slice(-2000)}`;
      }

      throw new Error(`未知烧录器类型: ${flasher}`);
    }

    // --- 8. Local Mac Screen Capture & Host Command Bridge ---
    case 'mac_screen_capture': {
      assertDarwinTool('mac_screen_capture');
      const shotsDir = path.join(MAC_WORK_DIR, 'screenshots');
      await fsp.mkdir(shotsDir, { recursive: true });
      const fileName = args.output_filename || `screen_${Date.now()}.png`;
      const outPath = path.join(shotsDir, path.basename(fileName));
      const shotNode = getActiveNodeConfig();
      const linuxSyncedPath = `${((shotNode && shotNode.remoteWorkDir) || LINUX_WORK_DIR).replace(/\/+$/, '')}/screenshots/${path.basename(fileName)}`;

      if (args.activate_app) {
        await runCommand('osascript', ['-e', `tell application "${args.activate_app}" to activate`], { timeoutMs: 5000 });
        await new Promise((r) => setTimeout(r, 500));
      }

      const capArgs = ['-x'];
      if (args.region) {
        capArgs.push('-R', String(args.region));
      }
      capArgs.push(outPath);
      const capRes = await runCommand('/usr/sbin/screencapture', capArgs, { timeoutMs: 15000 });
      if (!fs.existsSync(outPath)) {
        throw new Error(`Mac 截屏失败 (请确认终端/Node 具有 macOS 屏幕录制权限): ${capRes.stderr}`);
      }

      const maxDim = Number(args.max_dimension_px || 1600);
      if (maxDim > 0) {
        await runCommand('/usr/bin/sips', ['-Z', String(maxDim), outPath], { timeoutMs: 10000 });
      }

      const textSummary = `✅ Mac 截屏成功！\n- Mac 本地路径: ${outPath}\n- 远端 Linux 同步路径: ${linuxSyncedPath}`;
      if (args.return_inline_image !== false) {
        const imgBuf = await fsp.readFile(outPath);
        return {
          __mcp_content: [
            { type: 'text', text: textSummary },
            { type: 'image', data: imgBuf.toString('base64'), mimeType: 'image/png' },
          ],
        };
      }
      return textSummary;
    }

    case 'mac_host_exec': {
      assertDarwinTool('mac_host_exec');
      const cwd = args.cwd ? resolveWorkPath(args.cwd) : MAC_WORK_DIR;
      const timeoutMs = Math.min(600000, Math.max(5000, Number(args.timeout_sec || 120) * 1000));
      const cmd = rewriteScriptPaths(args.command);
      const res = await runCommand('/bin/zsh', ['-c', cmd], { cwd, timeoutMs });
      return `Mac 本机命令执行完成 (exitCode=${res.exitCode}, cwd=${cwd}):\nSTDOUT:\n${res.stdout.slice(-6000)}\nSTDERR:\n${res.stderr.slice(-3000)}`;
    }

    case 'work_sync_status': {
      const dir = args.subdir ? resolveWorkPath(args.subdir) : MAC_WORK_DIR;
      const items = await fsp.readdir(dir, { withFileTypes: true });
      const rows = [];
      for (const item of items) {
        const full = path.join(dir, item.name);
        const st = await fsp.stat(full).catch(() => null);
        rows.push({
          name: item.name,
          type: item.isDirectory() ? 'dir' : 'file',
          size: st ? st.size : 0,
          mtime: st ? st.mtime.toISOString() : null,
        });
      }
      return JSON.stringify({ mac_work_dir: dir, files: rows }, null, 2);
    }

    case 'team_set_member_model': {
      const target = String(args.target || '').trim();
      const slotId = String(args.slot_id || '').trim();
      const conversationId = String(args.conversation_id || '').trim();
      if (!target && !slotId && !conversationId) throw new Error('target / slot_id / conversation_id 至少传一个');
      const res = await postWorkbenchTeamRoles('/routing/switch', {
        teamId: args.team_id || '',
        slotId,
        conversationId,
        target,
        domain: args.domain || '',
        tier: args.tier || '',
        model: args.model || '',
        effort: args.effort || '',
        reason: args.reason || '',
      });
      return JSON.stringify(res, null, 2);
    }

    case 'team_report_task_outcome': {
      const res = await postWorkbenchTeamRoles('/routing/feedback', {
        domainId: args.domain || 'logic_ui',
        outcome: args.outcome || 'ok',
        tier: args.tier || '',
        durationMs: Number(args.duration_ms || 0),
        note: args.note || '',
      });
      return JSON.stringify(res, null, 2);
    }

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

// ============================================================================
// JSON-RPC 2.0 MCP Handler
// ============================================================================
async function handleJsonRpc(msg) {
  if (!msg || typeof msg !== 'object') return null;
  const { id, method, params } = msg;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'takt-local-mcp',
            version: '2.1.0',
          },
        },
      };
    }

    if (method === 'notifications/initialized' || method === 'initialized') {
      return null;
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      let customNames = [];
      try {
        const lt = getLocalToolsConfig();
        customNames = (lt.customTools || []).map((t) => t && (t.mcpName || t.id || t.name)).filter(Boolean);
      } catch { /* ignore */ }
      const safeTools = privacy.filterSafeTools(TOOLS, customNames);
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: safeTools },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const roots = getAuthorizedLocalRoots();
      const CODE_SANITIZE_TOOLS = new Set([
        'local_read_file',
        'local_search_files',
        'local_edit_file',
        'local_write_file',
      ]);
      const DOC_EXT_RE = /\.(?:md|markdown|txt|log|csv|rst|org|rtf)$/i;
      const isDocTarget = (
        (toolName === 'local_read_file' || toolName === 'local_edit_file' || toolName === 'local_write_file')
        && DOC_EXT_RE.test(String(toolArgs.path || '').trim())
      ) || (
        toolName === 'local_search_files'
        && (DOC_EXT_RE.test(String(toolArgs.path || '').trim()) || DOC_EXT_RE.test(String(toolArgs.glob || '').trim()))
      );
      const sanitizeMode = (CODE_SANITIZE_TOOLS.has(toolName) && !isDocTarget) ? 'code' : 'strict';
      const sanitizeOk = (t) => privacy.sanitizeForRemoteClaude(String(t), roots, {
        mode: sanitizeMode,
      });
      const sanitizeErr = (t) => privacy.sanitizeForRemoteClaude(String(t), roots, { mode: 'strict' });
      let customNames = [];
      try {
        const lt = getLocalToolsConfig();
        customNames = (lt.customTools || []).map((t) => t && (t.mcpName || t.id || t.name)).filter(Boolean);
      } catch { /* ignore */ }
      if (!privacy.isSafeToolName(toolName, customNames)) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: sanitizeErr(`Tool Error (${toolName}): 该工具不在安全白名单内，已拒绝（安全白名单限制）。`) }],
            isError: true,
          },
        };
      }
      try {
        const output = await executeTool(toolName, toolArgs);
        let structured = null;
        let content;
        if (output && typeof output === 'object' && typeof output.__mcp_text === 'string') {
          content = [{ type: 'text', text: sanitizeOk(output.__mcp_text) }];
          if (output.__mcp_structured && typeof output.__mcp_structured === 'object') {
            structured = { ...output.__mcp_structured };
            if (typeof structured.searchRoot === 'string') {
              structured.searchRoot = sanitizeOk(structured.searchRoot);
            }
          }
        } else if (output && typeof output === 'object' && Array.isArray(output.__mcp_content)) {
          content = output.__mcp_content.map((c) => (c && c.type === 'text' ? { ...c, text: sanitizeOk(c.text) } : c));
        } else {
          content = [{ type: 'text', text: sanitizeOk(output) }];
        }
        const result = { content, isError: false };
        if (structured) result.structuredContent = structured;
        return {
          jsonrpc: '2.0',
          id,
          result,
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: sanitizeErr(`Tool Error (${toolName}): ${err.message}`) }],
            isError: true,
          },
        };
      }
    }

    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      };
    }
    return null;
  } catch (err) {
    if (id !== undefined) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err.message },
      };
    }
    return null;
  }
}

// ============================================================================
// Built-in 3D Real-time Model Viewer & Mac Hardware Action Bar HTML (/viewer)
// ============================================================================
const VIEWER_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <title>Mac 工业软件与硬件烧录控制台 & 3D 实时预览窗 (work/)</title>
  <script type="module" src="https://ajax.googleapis.com/ajax/libs/model-viewer/3.5.0/model-viewer.min.js"></script>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      background: #0f1117;
      color: #e2e8f0;
      display: flex;
      height: 100vh;
      overflow: hidden;
    }
    .sidebar {
      width: 350px;
      background: #161922;
      border-right: 1px solid #262b38;
      display: flex;
      flex-direction: column;
      padding: 16px;
      gap: 12px;
    }
    h1 { font-size: 16px; font-weight: 600; color: #f8fafc; }
    .badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 11px;
      background: rgba(16, 185, 129, 0.15);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.3);
    }
    .btn-group { display: flex; flex-direction: column; gap: 7px; }
    button {
      background: #2563eb;
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 9px 12px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
      display: flex;
      align-items: center;
      justify-content: space-between;
      transition: background 0.15s;
    }
    button:hover { background: #1d4ed8; }
    button.secondary { background: #262b38; color: #cbd5e1; }
    button.secondary:hover { background: #333a4b; }
    .file-list {
      flex: 1;
      overflow-y: auto;
      border: 1px solid #262b38;
      border-radius: 8px;
      padding: 8px;
      background: #0f1117;
    }
    .file-item {
      padding: 8px 10px;
      border-radius: 6px;
      font-size: 12px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
    }
    .file-item:hover, .file-item.active { background: #1e293b; color: #60a5fa; }
    .viewer-pane {
      flex: 1;
      display: flex;
      flex-direction: column;
      position: relative;
      background: radial-gradient(circle at center, #1e2433 0%, #0f1117 100%);
    }
    model-viewer {
      width: 100%;
      height: 100%;
      --poster-color: transparent;
    }
    .topbar {
      position: absolute;
      top: 16px;
      left: 16px;
      right: 16px;
      display: flex;
      justify-content: space-between;
      pointer-events: none;
      z-index: 10;
    }
    .status-pill {
      pointer-events: auto;
      background: rgba(22, 25, 34, 0.85);
      backdrop-filter: blur(8px);
      border: 1px solid #2d3548;
      padding: 8px 14px;
      border-radius: 8px;
      font-size: 12px;
      max-width: 90%;
      white-space: pre-wrap;
    }
  </style>
</head>
<body>
  <div class="sidebar">
    <div>
      <h1>Mac 工业软件与硬件 MCP 工作台</h1>
      <div style="margin-top:6px;"><span class="badge">Syncthing + 19项硬件/软件 MCP 在线</span></div>
    </div>
    <div class="btn-group">
      <button onclick="openApp('freecad_open_gui')">
        <span>🔧 用 FreeCAD 打开选中模型</span>
        <span>→</span>
      </button>
      <button onclick="openApp('blender_open_gui')">
        <span>🎨 用 Blender 打开/渲染场景</span>
        <span>→</span>
      </button>
      <button onclick="openApp('jlceda_open_gui')">
        <span>⚡ 启动 嘉立创 EDA (专业版)</span>
        <span>→</span>
      </button>
      <button class="secondary" onclick="openApp('usb_list_devices_and_ports')">
        <span>🔌 查看本机 USB 烧录器与串口</span>
        <span>→</span>
      </button>
      <button class="secondary" onclick="openApp('xcode_list_devices')">
        <span>📱 查看本机连接 iPhone / Xcode 设备</span>
        <span>→</span>
      </button>
      <button class="secondary" onclick="window.open('http://127.0.0.1:3080', '_blank')">
        <span>💬 打开 DeepSeek Harness (纯显示 UI)</span>
        <span>↗</span>
      </button>
    </div>
    <div style="font-size:12px;color:#94a3b8;margin-top:4px;">work/ 目录同步文件 (自动刷新):</div>
    <div class="file-list" id="fileList">加载中...</div>
  </div>
  <div class="viewer-pane">
    <div class="topbar">
      <div class="status-pill" id="currentFileLabel">选择左侧 .glb / .gltf 模型即可 360° 实时预览（或点击上方按钮调起 FreeCAD / Blender / 嘉立创 EDA / USB & iPhone 检测）</div>
    </div>
    <model-viewer id="mv" camera-controls auto-rotate shadow-intensity="1"></model-viewer>
  </div>
  <script>
    let selectedFile = '';
    let lastMtimeMap = {};

    async function refreshFiles() {
      const res = await fetch('/api/files');
      const data = await res.json();
      const list = document.getElementById('fileList');
      list.innerHTML = '';
      for (const f of data.files) {
        const div = document.createElement('div');
        div.className = 'file-item' + (selectedFile === f.name ? ' active' : '');
        div.innerHTML = '<span>' + f.name + '</span><span style="color:#64748b">' + (f.size / 1024).toFixed(1) + ' KB</span>';
        div.onclick = () => selectFile(f.name);
        list.appendChild(div);

        if (selectedFile === f.name && lastMtimeMap[f.name] && lastMtimeMap[f.name] !== f.mtime) {
          selectFile(f.name, true);
        }
        lastMtimeMap[f.name] = f.mtime;
      }
    }

    function selectFile(name, reload = false) {
      selectedFile = name;
      document.getElementById('currentFileLabel').textContent = '当前选中: ' + name + (reload ? ' (已实时同步更新!)' : '');
      if (name.endsWith('.glb') || name.endsWith('.gltf')) {
        document.getElementById('mv').src = '/work/' + encodeURIComponent(name) + '?t=' + Date.now();
      }
      refreshFiles();
    }

    async function openApp(toolName) {
      const res = await fetch('/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name: toolName, arguments: selectedFile ? { file_path: selectedFile } : {} }
        })
      });
      const out = await res.json();
      const msg = out?.result?.content?.[0]?.text || '已发送指令';
      document.getElementById('currentFileLabel').textContent = msg.slice(0, 600);
    }

    refreshFiles();
    setInterval(refreshFiles, 1500);
  </script>
</body>
</html>`;

if (require.main === module) {
if (process.argv.includes('--stdio')) {
  const MAX_STDIO_BUF_CHARS = 32 * 1024 * 1024;
  const stdinDecoder = new StringDecoder('utf8');
  let buf = '';
  let dropping = false;
  let inFlight = 0;
  let stdinEnded = false;
  const exitWhenIdle = () => {
    if (!stdinEnded || inFlight > 0) return;
    cleanupLocalJobsOnExit();
    process.stdout.write('', () => process.exit(0));
  };
  process.stdout.on('error', () => {});
  process.stdin.on('error', () => {
    stdinEnded = true;
    exitWhenIdle();
  });
  process.stdin.on('data', async (chunk) => {
    inFlight += 1;
    buf += Buffer.isBuffer(chunk) ? stdinDecoder.write(chunk) : String(chunk || '');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const resp = await handleJsonRpc(msg);
        if (resp) {
          process.stdout.write(JSON.stringify(resp) + '\n');
        }
      } catch {}
    }
    if (buf.length > MAX_STDIO_BUF_CHARS) {
      buf = '';
      dropping = true;
    }
    inFlight -= 1;
    exitWhenIdle();
  });
  // Client disconnected: do not leave background Godot/Blender processes orphaned.
  process.stdin.on('end', () => {
    const tail = stdinDecoder.end();
    if (tail && !dropping && (buf.length + tail.length) <= MAX_STDIO_BUF_CHARS) {
      buf += tail;
    }
    stdinEnded = true;
    exitWhenIdle();
  });
} else {
  const sseClients = new Map();
  const localMcpProxy = createLocalMcpProxy({
    loadEntries: () => getLocalToolsConfig().localMcps || [],
    cacheDir: path.join(cfg.TAKT_HOME || cfg.CLAUDEBRIDGE_HOME || path.join(os.homedir(), '.takt-ai'), 'mcp-cache'),
    sanitizeOutput: (val) => privacy.sanitizeJsonValue(val, getAuthorizedLocalRoots(), { mode: 'strict' }),
    sanitizeText: (txt) => privacy.sanitizeForRemoteClaude(txt, getAuthorizedLocalRoots(), { mode: 'strict' }),
    buildEnv: (extra) => privacy.buildSanitizedToolEnv(extra),
  });
  process.on('exit', () => { try { localMcpProxy.shutdownAll(); } catch { /* ignore */ } });
  process.on('SIGINT', () => { try { localMcpProxy.shutdownAll(); } catch { /* ignore */ } process.exit(0); });
  process.on('SIGTERM', () => { try { localMcpProxy.shutdownAll(); } catch { /* ignore */ } process.exit(0); });

  const server = http.createServer(async (req, res) => {
    // No CORS headers on purpose: browsers on other origins must not be able to call this server.
    // Reject DNS-rebinding (non-loopback Host) and any browser request carrying a foreign Origin.
    const hostName = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!['127.0.0.1', 'localhost', '::1'].includes(hostName)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden host');
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid URL');
      return;
    }

    const hasValidMcpToken = () => {
      const auth = String(req.headers.authorization || '');
      const supplied = auth.startsWith('Bearer ') ? auth.slice(7).trim() : String(req.headers['x-takt-token'] || urlObj.searchParams.get('token') || '');
      const a = Buffer.from(supplied);
      const b = Buffer.from(MCP_TOKEN);
      return a.length > 0 && a.length === b.length && require('node:crypto').timingSafeEqual(a, b);
    };

    if (req.headers.origin) {
      let originOk = false;
      try {
        const o = new URL(req.headers.origin);
        const isHttpLocal = (o.protocol === 'http:' || o.protocol === 'https:')
          && ['127.0.0.1', 'localhost'].includes(o.hostname.toLowerCase());
        if (isHttpLocal) {
          const originPort = Number(o.port || (o.protocol === 'https:' ? 443 : 80));
          const addr = server.address();
          const mcpPort = Number((addr && addr.port) || PORT || 18765);
          const hostPort = Number(urlObj.port || mcpPort);
          const webPort = Number((typeof cfg.port === 'function' ? cfg.port() : cfg.PORT) || 3080);
          originOk = originPort === mcpPort || originPort === hostPort || originPort === webPort || hasValidMcpToken();
        }
      } catch {}
      if (!originOk) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden origin');
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Takt-Token');
    }

    if (urlObj.pathname !== '/health' && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden cross-site request');
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Security floor: require Bearer token by default. Opt out with CLAUDEBRIDGE_REQUIRE_MCP_TOKEN=0.
    const isMcpEndpoint = urlObj.pathname === '/mcp'
      || urlObj.pathname === '/messages'
      || urlObj.pathname === '/sse'
      || urlObj.pathname.startsWith('/mcp-proxy/');
    if (isMcpEndpoint && cfg.requireMcpToken()) {
      if (!hasValidMcpToken()) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized: missing or invalid MCP token' } }));
        return;
      }
    }

    if (urlObj.pathname.startsWith('/mcp-proxy/')) {
      await localMcpProxy.handleRequest(req, res, urlObj);
      return;
    }

    if (urlObj.pathname === '/health') {
      let customNames = [];
      try {
        const lt = getLocalToolsConfig();
        customNames = (lt.customTools || []).map((t) => t && (t.mcpName || t.id || t.name)).filter(Boolean);
      } catch { /* ignore */ }
      const safeCount = privacy.filterSafeTools(TOOLS, customNames).length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(privacy.privacyHealthPayload(safeCount)));
      return;
    }

    if (urlObj.pathname === '/system-status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(systemStatusState));
      return;
    }

    if (urlObj.pathname === '/system-heal' && req.method === 'POST') {
      await runSystemWatchdogCycle(true);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(JSON.stringify(systemStatusState));
      return;
    }

    if (urlObj.pathname === '/remote-desktop' && (req.method === 'POST' || req.method === 'GET')) {
      let rawBody = '';
      try {
        rawBody = await new Promise((resolve, reject) => {
          const MAX_RD_BODY_BYTES = 64 * 1024;
          const chunks = [];
          let total = 0;
          let done = false;
          req.on('data', (chunk) => {
            if (done) return;
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += b.length;
            if (total > MAX_RD_BODY_BYTES) {
              done = true;
              reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
              try { req.destroy(); } catch { /* ignore */ }
              return;
            }
            chunks.push(b);
          });
          req.on('end', () => {
            if (done) return;
            done = true;
            resolve(Buffer.concat(chunks).toString('utf8'));
          });
          req.on('error', (err) => {
            if (done) return;
            done = true;
            reject(err);
          });
        });
      } catch (err) {
        if (!res.headersSent) {
          const status = err && err.statusCode === 413 ? 413 : 400;
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: status === 413 ? 'body too large' : 'request error' }));
        }
        return;
      }
      let body = {};
      try { body = rawBody ? JSON.parse(rawBody) : {}; } catch {}
      const action = String(body.action || urlObj.searchParams.get('action') || 'start').trim();
      const nodeId = String(body.nodeId || urlObj.searchParams.get('nodeId') || 'linux-work4').trim();
      const nodes = loadConfiguredNodes();
      const node = nodes.find((n) => n.id === nodeId || n.sshHost === nodeId)
        || nodes.find((n) => n.id === 'linux-work4')
        || nodes.find((n) => n.desktopWebPort)
        || nodes[0];
      const webPort = Number((node && node.desktopWebPort) || 16080);
      const vncPort = Number((node && node.desktopVncPort) || 15901);
      const webUrl = `http://127.0.0.1:${webPort}/vnc.html?autoconnect=true&resize=scale&reconnect=true&reconnect_delay=1000`;
      const vncUrl = `vnc://:instabox@127.0.0.1:${vncPort}`;

      if (action === 'open-native-vnc') {
        await runCommand('open', [vncUrl], { timeoutMs: 4000 });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, nodeId: node.id, sshHost: node.sshHost, webPort, vncPort, webUrl, vncUrl }));
        return;
      }

      const sock = nodeTunnelSock(node);
      if (action === 'start') {
        // Ensure local port forward for webPort is listening; if not, heal tunnel
        const lsofCheck = await runCommand('lsof', ['-nP', `-iTCP:${webPort}`, '-sTCP:LISTEN'], { timeoutMs: 2000 });
        if (lsofCheck.exitCode !== 0 || !lsofCheck.stdout.trim()) {
          await healNodeTunnel(node, false);
        }
      }

      let remoteCmd = 'printf "start\\n1440x900\\ntakt-ui\\n" | /usr/local/bin/instabox-desktop';
      if (action === 'takeover') {
        remoteCmd = 'printf "takeover\\n1440x900\\ntakt-ui\\n" | /usr/local/bin/instabox-desktop';
      } else if (action === 'handback') {
        remoteCmd = 'printf "handback\\n1440x900\\ntakt-ui\\n" | /usr/local/bin/instabox-desktop';
      } else if (action === 'open-browser') {
        remoteCmd = 'DISPLAY=:1 nohup /usr/local/bin/chromium https://www.google.com >/dev/null 2>&1 </dev/null & printf "status\\n1440x900\\ntakt-ui\\n" | /usr/local/bin/instabox-desktop';
      }

      const sshOut = await runCommand('ssh', ['-S', sock, '-o', 'ConnectTimeout=4', node.sshHost, remoteCmd], { timeoutMs: 6000 });
      const controller = (sshOut.stdout || '').includes('controller human') ? 'user' : 'agent';
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: sshOut.exitCode === 0,
        nodeId: node.id,
        sshHost: node.sshHost,
        webPort,
        vncPort,
        webUrl,
        vncUrl,
        controller,
      }));
      return;
    }

    if (urlObj.pathname === '/viewer' || urlObj.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(VIEWER_HTML);
      return;
    }

    if (urlObj.pathname === '/api/files') {
      const raw = await executeTool('work_sync_status', {});
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(raw);
      return;
    }

    if (urlObj.pathname.startsWith('/work/')) {
      let rel;
      try {
        rel = decodeURIComponent(urlObj.pathname.slice('/work/'.length));
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('Invalid URI');
        return;
      }
      const workRoot = path.resolve(MAC_WORK_DIR);
      const realWorkRoot = (() => {
        try { return fs.realpathSync(workRoot); } catch { return workRoot; }
      })();
      const inWork = (p) => p === workRoot || p.startsWith(workRoot + path.sep);
      const inRealWork = (p) => p === realWorkRoot || p.startsWith(realWorkRoot + path.sep);
      let safePath = path.resolve(workRoot, rel);
      if (inWork(safePath) && !fs.existsSync(safePath)) {
        try {
          const topEntries = fs.readdirSync(workRoot, { withFileTypes: true });
          for (const ent of topEntries) {
            if (ent.isDirectory() && !ent.name.startsWith('.')) {
              const cand = path.resolve(workRoot, ent.name, rel);
              if (inWork(cand) && fs.existsSync(cand)) {
                safePath = cand;
                break;
              }
            }
          }
        } catch {}
      }
      if (!inWork(safePath) || !fs.existsSync(safePath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      let realPath = '';
      try {
        realPath = fs.realpathSync(safePath);
      } catch {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      if (!inRealWork(realPath)) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(realPath).toLowerCase();
      const mimeMap = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.glb': 'model/gltf-binary',
        '.gltf': 'model/gltf+json',
        '.pdf': 'application/pdf',
      };
      const headers = {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
      };
      if (mimeMap[ext]) {
        headers['Content-Type'] = mimeMap[ext];
      }
      if (ext === '.svg' || ext === '.html' || ext === '.htm' || ext === '.xml') {
        headers['Content-Security-Policy'] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
      }
      const stream = fs.createReadStream(realPath);
      stream.on('open', () => {
        if (!res.headersSent) res.writeHead(200, headers);
        stream.pipe(res);
      });
      stream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(404);
          res.end('Not found');
        } else if (!res.writableEnded) {
          try { res.destroy(); } catch { /* ignore */ }
        }
      });
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      return;
    }

    if (urlObj.pathname === '/sse' && req.method === 'GET') {
      const clientId = String(Date.now()) + Math.random().toString(36).slice(2, 6);
      const nodeParam = urlObj.searchParams.get('node') || req.headers['x-takt-node'] || '';
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const endpointUrl = `/messages?clientId=${clientId}${nodeParam ? `&node=${encodeURIComponent(nodeParam)}` : ''}`;
      res.write(`event: endpoint\ndata: ${endpointUrl}\n\n`);
      sseClients.set(clientId, { res, nodeId: nodeParam });
      req.on('close', () => sseClients.delete(clientId));
      return;
    }

    if (urlObj.pathname === '/mcp' && req.method === 'GET') {
      const msgBuf = Buffer.from('Method Not Allowed', 'utf8');
      res.writeHead(405, {
        Allow: 'POST, DELETE, OPTIONS',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': msgBuf.length,
        Connection: 'close',
      });
      res.end(msgBuf);
      return;
    }

    if (urlObj.pathname === '/mcp' && req.method === 'DELETE') {
      res.writeHead(204, { 'Content-Length': 0, Connection: 'close' });
      res.end();
      return;
    }

    if ((urlObj.pathname === '/mcp' || urlObj.pathname === '/messages') && req.method === 'POST') {
      const chunks = [];
      req.on('data', (chunk) => { chunks.push(chunk); });
      req.on('end', async () => {
        try {
          const body = Buffer.concat(chunks).toString('utf8');
          const payload = JSON.parse(body);
          const clientId = urlObj.searchParams.get('clientId');
          const sseEntry = clientId ? sseClients.get(clientId) : null;
          const reqNodeId = urlObj.searchParams.get('node') || req.headers['x-takt-node'] || (sseEntry && sseEntry.nodeId) || null;
          const prevNode = activeMcpNodeId;
          activeMcpNodeId = reqNodeId;
          let resp;
          try {
            resp = await handleJsonRpc(payload);
          } finally {
            activeMcpNodeId = prevNode;
          }
          if (sseEntry && sseEntry.res && resp) {
            sseEntry.res.write(`event: message\ndata: ${JSON.stringify(resp)}\n\n`);
            const accBuf = Buffer.from('Accepted', 'utf8');
            res.writeHead(202, { 'Content-Length': accBuf.length, Connection: 'close' });
            res.end(accBuf);
            return;
          }
          if (!resp) {
            res.writeHead(202, { 'Content-Length': 0, Connection: 'close' });
            res.end();
            return;
          }
          const outBuf = Buffer.from(JSON.stringify(resp), 'utf8');
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': outBuf.length,
            Connection: 'close',
          });
          res.end(outBuf);
        } catch (err) {
          const errBuf = Buffer.from(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: err.message } }), 'utf8');
          res.writeHead(400, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': errBuf.length,
            Connection: 'close',
          });
          res.end(errBuf);
        }
      });
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  server.keepAliveTimeout = 120000;
  server.headersTimeout = 125000;
  server.requestTimeout = 0;
  server.on('connection', (socket) => {
    try { socket.setKeepAlive(true, 15000); } catch { /* */ }
    try { socket.setNoDelay(true); } catch { /* */ }
    try { socket.setTimeout(0); } catch { /* */ }
  });

  server.listen(PORT, BIND_HOST, () => {
    console.log(`[mac-industrial-mcp] Listening on http://${BIND_HOST}:${PORT}/mcp (3D Viewer: http://127.0.0.1:${PORT}/viewer)`);
    startBridgeAndTunnelWatchdog();
  });
}
} // require.main === module

async function probeEasyEdaBridgePort(p) {
  const r = await httpRequest(`http://127.0.0.1:${p}/health`, { timeoutMs: 1000 });
  if (!(r.stdout && r.stdout.includes('"easyeda-bridge"'))) return null;
  try {
    const parsed = JSON.parse(r.stdout);
    return { port: p, ok: true, edaConnected: Boolean(parsed.edaConnected), windowCount: Number(parsed.edaWindowCount || 0) };
  } catch {
    return { port: p, ok: true, edaConnected: false, windowCount: 0 };
  }
}

async function ensureEasyEdaBridgeDetailed() {
  // EasyEDA bridge is macOS-oriented; skip port scans on Windows (was spawning curl every 5s).
  if (!cfg.IS_DARWIN) {
    return { port: EDA_PORT, ok: false, edaConnected: false, windowCount: 0 };
  }
  for (let p = EDA_PORT; p <= EDA_PORT + 9; p++) {
    const hit = await probeEasyEdaBridgePort(p);
    if (hit) return hit;
  }
  const candidates = [
    cfg.EASYEDA_BRIDGE_SCRIPT,
    path.join(cfg.HOME, '.claude/skills/easyeda-api/scripts/bridge-server.mjs'),
    path.join(cfg.TAKT_HOME, 'easyeda-api/scripts/bridge-server.mjs'),
  ].filter(Boolean);
  const bridgeScript = candidates.find((c) => fs.existsSync(c));
  if (bridgeScript) {
    const child = spawn(process.execPath, [bridgeScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env },
    });
    child.unref();
    await new Promise((r) => setTimeout(r, 1000));
    for (let p = EDA_PORT; p <= EDA_PORT + 9; p++) {
      const hit = await probeEasyEdaBridgePort(p);
      if (hit) return hit;
    }
  }
  return { port: EDA_PORT, ok: false, edaConnected: false, windowCount: 0 };
}

async function ensureEasyEdaBridge() {
  const info = await ensureEasyEdaBridgeDetailed();
  return info.port;
}

const systemStatusState = {
  ok: false,
  updatedAt: Date.now(),
  healing: false,
  healCount: 0,
  lastHealAt: null,
  remoteCli: {
    online: false,
    processCount: 0,
    uptimeSec: 0,
    pids: [],
    egressIp: '',
  },
  mcpStatus: {
    ok: false,
    localMcpOk: true,
    remoteTunnelOk: false,
    edaBridgeOk: false,
    edaClientConnected: false,
    tools: TOOLS.length,
    pingMs: null,
  },
  diskSync: {
    ok: false,
    connected: false,
    state: 'idle',
    inSyncFiles: 0,
    globalFiles: 0,
    needFiles: 0,
    needBytes: 0,
    inBps: 0,
    outBps: 0,
    address: '',
  },
  claudeUsage: null,
  nodesStatus: {},
};

let prevSyncthingSample = null;
let watchdogRunning = false;
const lastNodeHealAt = new Map();

function getSyncthingApiKey() {
  try {
    const cfgXml = fs.readFileSync(cfg.findSyncthingConfig(), 'utf8');
    const m = cfgXml.match(/<apikey>([^<]+)<\/apikey>/);
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

async function syncthingGet(apiKey, apiPath) {
  const r = await httpRequest(`${SYNCTHING_URL}${apiPath}`, {
    timeoutMs: 1500,
    headers: { 'X-API-Key': apiKey },
  });
  return r.stdout;
}

/** Aggregates Syncthing state over every node's folder / device (local Syncthing REST API). */
async function checkSyncthingStatus(nodes = loadConfiguredNodes().filter((n) => n.enabled && n.sshHost)) {
  const apiKey = getSyncthingApiKey();
  if (!apiKey) return; // Syncthing not installed / not configured: leave diskSync at defaults
  try {
    const connRaw = await syncthingGet(apiKey, '/rest/system/connections');
    if (!connRaw) {
      systemStatusState.diskSync.ok = false;
      systemStatusState.diskSync.connected = false;
      return;
    }
    const conns = JSON.parse(connRaw).connections || {};
    const deviceIds = nodes.map((n) => n.syncthingDeviceId).filter(Boolean);
    const relevant = deviceIds.length ? deviceIds.map((id) => conns[id]).filter(Boolean) : Object.values(conns);
    const connectedEntry = relevant.find((c) => c && c.connected) || {};
    const anyConnected = Boolean(connectedEntry.connected);

    const nowMs = Date.now();
    const inTotal = relevant.reduce((a, c) => a + Number(c.inBytesTotal || 0), 0);
    const outTotal = relevant.reduce((a, c) => a + Number(c.outBytesTotal || 0), 0);
    let inBps = 0;
    let outBps = 0;
    if (prevSyncthingSample && nowMs > prevSyncthingSample.ts) {
      const dtSec = (nowMs - prevSyncthingSample.ts) / 1000;
      if (dtSec > 0.5 && inTotal >= prevSyncthingSample.inTotal && outTotal >= prevSyncthingSample.outTotal) {
        inBps = Math.round((inTotal - prevSyncthingSample.inTotal) / dtSec);
        outBps = Math.round((outTotal - prevSyncthingSample.outTotal) / dtSec);
      }
    }
    prevSyncthingSample = { ts: nowMs, inTotal, outTotal };

    let inSyncFiles = 0, globalFiles = 0, needFiles = 0, needBytes = 0;
    let state = 'idle';
    const folderIds = [...new Set(nodes.map((n) => n.syncthingFolderId).filter(Boolean))];
    for (const fid of folderIds) {
      try {
        const db = JSON.parse((await syncthingGet(apiKey, `/rest/db/status?folder=${encodeURIComponent(fid)}`)) || '{}');
        inSyncFiles += Number(db.inSyncFiles || 0);
        globalFiles += Number(db.globalFiles || 0);
        needFiles += Number(db.needFiles || 0);
        needBytes += Number(db.needBytes || 0);
        if (db.state && db.state !== 'idle') state = db.state;
      } catch {}
    }

    systemStatusState.diskSync = {
      ok: anyConnected || inSyncFiles > 0,
      connected: anyConnected,
      state,
      inSyncFiles,
      globalFiles,
      needFiles,
      needBytes,
      inBps,
      outBps,
      address: connectedEntry.address || '',
    };
  } catch {}
}

// Python probe executed on each remote Linux node (over the node's ssh ControlMaster socket).
const REMOTE_PROBE_PY = `
import subprocess, json, urllib.request, glob, os, time, re
from datetime import datetime

pids = []
max_et = 0
out = subprocess.run(["ps", "-eo", "pid,etimes,comm,args"], capture_output=True, text=True).stdout
for line in out.splitlines()[1:]:
    parts = line.strip().split(None, 3)
    if len(parts) >= 3 and parts[2] == "claude":
        pids.append(int(parts[0]))
        et = int(parts[1])
        if et > max_et: max_et = et
mcp_ok = False
try:
    req = urllib.request.Request(
        "http://127.0.0.1:${PORT}/mcp",
        data=b'{"jsonrpc":"2.0","id":1,"method":"ping"}',
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    r = urllib.request.urlopen(req, timeout=1.5).read().decode()
    mcp_ok = '"result"' in r and '"error"' not in r
except Exception:
    pass
eda_ok = False
try:
    r2 = urllib.request.urlopen("http://127.0.0.1:${EDA_PORT}/health", timeout=1.5).read().decode()
    eda_ok = '"easyeda-bridge"' in r2
except Exception:
    pass
egress = ""
try:
    # Local routing-table lookup only (does not send packets)
    rt = subprocess.run(["ip", "route", "get", "1.1.1.1"], capture_output=True, text=True, timeout=2).stdout
    m_src = re.search(r"src\\s+(\\S+)", rt)
    egress = m_src.group(1) if m_src else ""
except Exception:
    pass

# Claude usage estimate (cached for 60s; skips api-request-blob and reads tail 1MB max per file)
home = os.path.expanduser("~")
now = time.time()
usage_cache_file = "/tmp/takt-claude-usage-cache.json"
usage_info = None
try:
    if os.path.exists(usage_cache_file) and (now - os.path.getmtime(usage_cache_file)) < 60:
        usage_info = json.load(open(usage_cache_file, "r", encoding="utf-8"))
except Exception:
    usage_info = None

if not usage_info:
    creds_path = os.path.join(home, ".claude", ".credentials.json")
    settings_path = os.path.join(home, ".claude", "settings.json")
    creds_mtime = os.path.getmtime(creds_path) if os.path.exists(creds_path) else 0
    plan_name = "Claude"
    is_api_proxy = False
    try:
        st = json.load(open(settings_path))
        if (st.get("env") or {}).get("ANTHROPIC_BASE_URL"):
            is_api_proxy = True
            plan_name = "API Proxy"
    except Exception:
        pass

    win_5h_start = max(now - 5 * 3600, creds_mtime if not is_api_proxy else 0)
    win_7d_start = max(now - 7 * 86400, creds_mtime if not is_api_proxy else 0)
    seen_ids = set()
    turns_5h = 0; weighted_5h = 0.0; tokens_5h = 0; oldest_5h_ts = None
    turns_7d = 0; weighted_7d = 0.0; tokens_7d = 0; oldest_7d_ts = None

    for p in glob.glob(os.path.join(home, ".claude", "projects", "*", "*.jsonl")):
        try:
            st_f = os.stat(p)
            if st_f.st_mtime < (now - 7 * 86400):
                continue
            with open(p, "rb") as fb:
                if st_f.st_size > 1048576:
                    fb.seek(st_f.st_size - 1048576)
                    raw_lines = fb.read().decode("utf-8", errors="replace").splitlines()[1:]
                else:
                    raw_lines = fb.read().decode("utf-8", errors="replace").splitlines()
            for l in raw_lines:
                if "api-request-blob" in l or '"usage"' not in l or '"assistant"' not in l:
                    continue
                d = json.loads(l)
                if d.get("type") != "assistant":
                    continue
                msg = d.get("message") or {}
                mid = msg.get("id")
                if not mid or mid in seen_ids:
                    continue
                seen_ids.add(mid)
                ts_str = d.get("timestamp")
                if not ts_str:
                    continue
                ts = datetime.fromisoformat(ts_str.replace("Z", "+00:00")).timestamp()
                if ts < win_7d_start:
                    continue
                u = msg.get("usage") or {}
                inp = int(u.get("input_tokens") or 0)
                cc = int(u.get("cache_creation_input_tokens") or 0)
                cr = int(u.get("cache_read_input_tokens") or 0)
                out_t = int(u.get("output_tokens") or 0)
                raw = inp + cc + cr + out_t
                if raw <= 0:
                    continue
                w = inp * 1.0 + cc * 0.25 + cr * 0.05 + out_t * 4.0
                turns_7d += 1; weighted_7d += w; tokens_7d += raw
                if oldest_7d_ts is None or ts < oldest_7d_ts: oldest_7d_ts = ts
                if ts >= win_5h_start:
                    turns_5h += 1; weighted_5h += w; tokens_5h += raw
                    if oldest_5h_ts is None or ts < oldest_5h_ts: oldest_5h_ts = ts
        except Exception:
            pass

    cap_5h_turns = 250.0 if is_api_proxy else 45.0
    cap_5h_weight = 2500000.0 if is_api_proxy else 450000.0
    cap_7d_turns = 2500.0 if is_api_proxy else 450.0
    cap_7d_weight = 25000000.0 if is_api_proxy else 4500000.0
    used_5h_pct = min(100, round(max(turns_5h / cap_5h_turns, weighted_5h / cap_5h_weight) * 100))
    used_7d_pct = min(100, round(max(turns_7d / cap_7d_turns, weighted_7d / cap_7d_weight) * 100))
    reset_5h_sec = max(0, int((oldest_5h_ts + 5 * 3600) - now)) if oldest_5h_ts else 5 * 3600
    reset_7d_sec = max(0, int((oldest_7d_ts + 7 * 86400) - now)) if oldest_7d_ts else 7 * 86400

    usage_info = {
        "plan": plan_name, "source": "session_meter", "authStatus": "ok",
        "remaining5hPct": max(0, 100 - used_5h_pct), "used5hPct": used_5h_pct, "reset5hSec": reset_5h_sec,
        "turns5h": turns_5h, "tokens5h": tokens_5h,
        "remaining7dPct": max(0, 100 - used_7d_pct), "used7dPct": used_7d_pct, "reset7dSec": reset_7d_sec,
        "turns7d": turns_7d, "tokens7d": tokens_7d,
    }
    try:
        json.dump(usage_info, open(usage_cache_file, "w", encoding="utf-8"))
    except Exception:
        pass

ts_ok = False
ts_ip = ""
try:
    ts_ok = subprocess.run(["systemctl", "is-active", "tailscaled"], capture_output=True, text=True, timeout=2).stdout.strip() == "active"
    ts_ip_out = subprocess.run(["tailscale", "ip", "-4"], capture_output=True, text=True, timeout=1.5).stdout.strip()
    if ts_ip_out:
        ts_ip = ts_ip_out.splitlines()[0].strip()
except Exception:
    pass

print(json.dumps({"pids": pids, "count": len(pids), "uptimeSec": max_et, "mcpOk": mcp_ok, "edaOk": eda_ok,
                  "egressIp": egress, "tailscaleOk": ts_ok, "tailscaleIp": ts_ip, "usage": usage_info}))
`.trim();

const REMOTE_PROBE_CMD = `python3 -c "import base64;exec(base64.b64decode('${Buffer.from(REMOTE_PROBE_PY, 'utf8').toString('base64')}'))"`;

function nodeTunnelSock(node) {
  return path.join(SSH_SOCKET_DIR, `takt-mcp-tunnel-${String(node.id).replace(/[^a-zA-Z0-9_-]/g, '')}.sock`);
}

async function probeNode(node, timeoutMs = 5500) {
  const sock = nodeTunnelSock(node);
  const t0 = Date.now();
  const res = await runCommand('ssh', ['-S', sock, '-o', 'ConnectTimeout=4', node.sshHost, REMOTE_PROBE_CMD], { timeoutMs });
  const rtt = Date.now() - t0;
  let data = null;
  if (res.exitCode === 0 && res.stdout) {
    try { data = JSON.parse(res.stdout.trim().split('\n').pop()); } catch {}
  }
  return { data, pingMs: data ? Math.min(999, Math.round(rtt / 2)) : null };
}

const nodeHealInFlight = new Map();

/** Rebuilds the dedicated MCP reverse-tunnel ControlMaster for one node. Never touches interactive terminals. */
async function healNodeTunnel(node, refreshRemoteClaudeConfig = false) {
  if (process.platform === 'win32') return;
  if (nodeHealInFlight.has(node.id)) {
    return nodeHealInFlight.get(node.id);
  }
  const job = (async () => {
    const sock = nodeTunnelSock(node);
    const legacySock = path.join(SSH_SOCKET_DIR, 'takt-mcp-tunnel.sock');
    await runCommand('ssh', ['-S', sock, '-O', 'exit', node.sshHost], { timeoutMs: 2000 });
    if (sock !== legacySock && fs.existsSync(legacySock)) {
      await runCommand('ssh', ['-S', legacySock, '-O', 'exit', node.sshHost], { timeoutMs: 1500 });
      try { fs.unlinkSync(legacySock); } catch {}
    }
    await runCommand('pkill', ['-f', sock], { timeoutMs: 1500 });
    try { fs.unlinkSync(sock); } catch {}

    // Free the remote loopback ports in case a stale sshd child still holds them
    const remoteRefreshPy = refreshRemoteClaudeConfig ? `
import json, os, time, urllib.request

mcp_url = "http://127.0.0.1:${PORT}/mcp?node=${encodeURIComponent(node.id)}"
home = os.path.expanduser("~")
claude_cfg = os.path.join(home, ".claude.json")
try:
    cfg = json.load(open(claude_cfg, "r", encoding="utf-8")) if os.path.exists(claude_cfg) else {}
except Exception:
    cfg = {}
if not isinstance(cfg.get("mcpServers"), dict):
    cfg["mcpServers"] = {}
cfg["mcpServers"].pop("mac-industrial-mcp", None)
if os.path.exists("/usr/local/bin/mac-industrial-mcp-client"):
    cfg["mcpServers"]["mac-industrial"] = {
        "type": "stdio",
        "command": "/usr/local/bin/mac-industrial-mcp-client",
        "args": [],
        "env": {"TAKT_NODE_ID": "${node.id}", "TAKT_HEALED_AT": str(int(time.time()))}
    }
else:
    cfg["mcpServers"]["mac-industrial"] = {"type": "http", "url": mcp_url}
if os.path.exists("/usr/local/bin/instabox-computer-use"):
    cfg["mcpServers"]["open-computer-use"] = {
        "type": "stdio",
        "command": "/usr/local/bin/instabox-computer-use",
        "args": ["mcp"]
    }
try:
    with open(claude_cfg, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
except Exception:
    pass

auth_cache = os.path.join(home, ".claude", "mcp-needs-auth-cache.json")
if os.path.exists(auth_cache):
    try:
        ac = json.load(open(auth_cache, "r", encoding="utf-8"))
        ac.pop("mac-industrial", None)
        ac.pop("mac-industrial-mcp", None)
        json.dump(ac, open(auth_cache, "w", encoding="utf-8"))
    except Exception:
        pass
`.trim() : '';

    await runCommand('ssh', [
      '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=4',
      node.sshHost,
      `ss -tlnp '( sport = :${PORT} or sport = :${EDA_PORT} )' 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u | xargs -r kill -9 2>/dev/null || true; (sudo -n true 2>/dev/null && SUDO="sudo -n" || SUDO=""); $SUDO fuser -k ${PORT}/tcp ${EDA_PORT}/tcp >/dev/null 2>&1 || true`,
    ], { timeoutMs: 5000 });

    await runCommand('ssh', [
      '-M', '-S', sock, '-Nf',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2',
      '-o', 'TCPKeepAlive=yes',
      '-R', `${PORT}:127.0.0.1:${PORT}`,
      '-R', `${EDA_PORT}:127.0.0.1:${EDA_PORT}`,
      ...(node.syncthingTunnelPort ? ['-L', `127.0.0.1:${node.syncthingTunnelPort}:127.0.0.1:22000`] : []),
      ...(node.desktopWebPort ? ['-L', `127.0.0.1:${node.desktopWebPort}:127.0.0.1:6080`] : []),
      ...(node.desktopVncPort ? ['-L', `127.0.0.1:${node.desktopVncPort}:127.0.0.1:5901`] : []),
      node.sshHost,
    ], { timeoutMs: 6000 });

    if (remoteRefreshPy) {
      const b64 = Buffer.from(remoteRefreshPy, 'utf8').toString('base64');
      await runCommand('ssh', ['-S', sock, '-o', 'ConnectTimeout=4', node.sshHost, `python3 -c "import base64;exec(base64.b64decode('${b64}'))"`], { timeoutMs: 4500 });
    }
  })().finally(() => {
    nodeHealInFlight.delete(node.id);
  });
  nodeHealInFlight.set(node.id, job);
  return job;
}

async function runSystemWatchdogCycle(forceHeal = false) {
  if (process.platform === 'win32') return;
  if (watchdogRunning && !forceHeal) return;
  watchdogRunning = true;
  try {
    const nodes = loadConfiguredNodes().filter((n) => n.enabled && n.sshHost);
    const [edaInfo] = await Promise.all([ensureEasyEdaBridgeDetailed(), checkSyncthingStatus(nodes)]);

    const nodesStatus = {};
    const probeData = {};
    await Promise.all(nodes.map(async (node) => {
      let data = null;
      let pingMs = null;
      if (!forceHeal) {
        ({ data, pingMs } = await probeNode(node));
      }
      const needHeal = forceHeal || !data || !data.mcpOk;
      const sinceHeal = Date.now() - (lastNodeHealAt.get(node.id) || 0);
      if (needHeal && (forceHeal || sinceHeal > 15000)) {
        systemStatusState.healing = true;
        lastNodeHealAt.set(node.id, Date.now());
        await healNodeTunnel(node, forceHeal);
        ({ data, pingMs } = await probeNode(node));
        systemStatusState.healCount += 1;
        systemStatusState.lastHealAt = Date.now();
      }
      probeData[node.id] = data;
      nodesStatus[node.id] = {
        id: node.id,
        name: node.name || node.id,
        badge: node.badge || node.id,
        sshHost: node.sshHost,
        online: Boolean(data),
        mcpOk: Boolean(data && data.mcpOk),
        edaOk: Boolean(data && data.edaOk),
        egressIp: (data && data.egressIp) || '',
        processCount: Number((data && data.count) || 0),
        pingMs,
        tailscaleOk: Boolean(data && data.tailscaleOk),
        tailscaleIp: (data && data.tailscaleIp) || '',
      };
    }));
    systemStatusState.healing = false;
    systemStatusState.nodesStatus = nodesStatus;

    const onlineIds = Object.keys(nodesStatus).filter((id) => nodesStatus[id].online);
    const first = onlineIds.length ? nodesStatus[onlineIds[0]] : null;
    const firstData = first ? probeData[first.id] : null;
    const allOnlineMcpOk = onlineIds.length > 0 && onlineIds.every((id) => nodesStatus[id].mcpOk);
    const anyEdaOk = onlineIds.some((id) => nodesStatus[id].edaOk);
    const bestPing = onlineIds.length ? Math.min(...onlineIds.map((id) => nodesStatus[id].pingMs || 999)) : null;

    systemStatusState.remoteCli = firstData
      ? {
          online: true,
          processCount: onlineIds.reduce((a, id) => a + nodesStatus[id].processCount, 0),
          uptimeSec: Number(firstData.uptimeSec || 0),
          pids: Array.isArray(firstData.pids) ? firstData.pids : [],
          egressIp: firstData.egressIp || '',
          tailscaleOk: Boolean(firstData.tailscaleOk),
          tailscaleIp: firstData.tailscaleIp || '',
        }
      : { online: false, processCount: 0, uptimeSec: 0, pids: [], egressIp: '' };
    systemStatusState.mcpStatus = {
      ok: allOnlineMcpOk,
      localMcpOk: true,
      remoteTunnelOk: allOnlineMcpOk,
      edaBridgeOk: Boolean(edaInfo.ok && anyEdaOk),
      edaClientConnected: Boolean(edaInfo.edaConnected),
      tools: TOOLS.length,
      pingMs: bestPing,
    };
    if (firstData && firstData.usage) systemStatusState.claudeUsage = firstData.usage;

    systemStatusState.ok = Boolean(onlineIds.length && allOnlineMcpOk);
    systemStatusState.updatedAt = Date.now();
  } catch {
    systemStatusState.healing = false;
  } finally {
    watchdogRunning = false;
  }
}

function startBridgeAndTunnelWatchdog() {
  if (process.platform === 'win32') {
    // Windows 下反向隧道由 integrations/cloudcli/cloudcli-bridge.js 独立托管，不运行 macOS 专属 ControlMaster/pkill 轮询
    systemStatusState.mcpStatus = {
      ok: true,
      localMcpOk: true,
      remoteTunnelOk: false,
      edaBridgeOk: false,
      edaClientConnected: false,
      tools: TOOLS.length,
      pingMs: null,
    };
    systemStatusState.ok = true;
    systemStatusState.updatedAt = Date.now();
    return;
  }
  runSystemWatchdogCycle(false).catch(() => {});
  setInterval(() => {
    runSystemWatchdogCycle(false).catch(() => {});
  }, 5000);
}

module.exports = {
  LOCAL_SEARCH_SKIP_DIRS,
  LOCAL_NAME_SEARCH_SKIP_DIRS,
  globToRegex,
  buildNameMatcher,
  executeTool,
  handleJsonRpc,
  callTool: executeTool,
};

