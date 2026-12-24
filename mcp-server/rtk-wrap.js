'use strict';
/**
 * Safe opt-in wrapper around the `rtk` CLI for token-compressed output in `local_dev_run`.
 * Zero dependencies. Fail-open is handled by the caller only on spawn error (exitCode === -1).
 */
const fs = require('node:fs');
const path = require('node:path');

const CACHE_TTL_MS = 60_000;

const ALLOWED_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'branch']);
const REJECTED_GIT_FLAGS = new Set([
  '--porcelain',
  '-z',
  '--raw',
  '--name-only',
  '--name-status',
  '--numstat',
  '--stat',
  '--shortstat',
  '--format',
  '--pretty',
  '--oneline',
  '-s',
  '--short',
  '--no-index',
  '--exit-code',
]);
const ALLOWED_NPX_TOOLS = new Set([
  'tsc',
  'eslint',
  'vitest',
  'jest',
  'playwright',
  'prettier',
]);

let _cache = null; // { value: string | null, expiresAt: number }

function isExistingFile(filePath) {
  if (!filePath) return false;
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function clearRtkCache() {
  _cache = null;
}

function resolveRtkBin(env = process.env) {
  const e = env || process.env;
  if (e.CLAUDEBRIDGE_DISABLE_RTK === '1') return null;

  const useCache = e === process.env;
  const now = Date.now();
  if (useCache && _cache && _cache.expiresAt > now) {
    return _cache.value;
  }

  let resolved = null;
  const explicit = String(e.CLAUDEBRIDGE_RTK_PATH || '').trim();
  if (explicit && isExistingFile(explicit)) {
    resolved = path.resolve(explicit);
  }

  const names = process.platform === 'win32' ? ['rtk.exe', 'rtk'] : ['rtk'];

  if (!resolved) {
    const rawPath = String(e.PATH || e.Path || '');
    const dirs = rawPath.split(path.delimiter);
    for (const rawDir of dirs) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (isExistingFile(candidate)) {
          resolved = path.resolve(candidate);
          break;
        }
      }
      if (resolved) break;
    }
  }

  if (!resolved && process.platform === 'win32') {
    const fallbacks = [];
    const localAppData = String(e.LOCALAPPDATA || '').trim();
    if (localAppData) {
      fallbacks.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'rtk.exe'));
    }
    const userProfile = String(e.USERPROFILE || '').trim();
    if (userProfile) {
      fallbacks.push(path.join(userProfile, '.cargo', 'bin', 'rtk.exe'));
    }
    for (const candidate of fallbacks) {
      if (isExistingFile(candidate)) {
        resolved = path.resolve(candidate);
        break;
      }
    }
  }

  if (useCache) {
    _cache = { value: resolved, expiresAt: now + CACHE_TTL_MS };
  }
  return resolved;
}

function shouldWrapWithRtk(kind, cliArgs) {
  const k = String(kind || '').toLowerCase();
  const args = Array.isArray(cliArgs) ? cliArgs.map(String) : [];

  if (k === 'git') {
    let subcmd = '';
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i];
      if (tok === '--') break;
      if (
        tok === '-C' ||
        tok === '--git-dir' ||
        tok === '--work-tree' ||
        tok === '--namespace' ||
        tok === '--exec-path' ||
        tok === '--super-prefix'
      ) {
        i += 1;
        continue;
      }
      if (tok.startsWith('-')) continue;
      subcmd = tok;
      break;
    }
    if (!ALLOWED_GIT_SUBCOMMANDS.has(subcmd)) return false;
    for (const arg of args) {
      if (REJECTED_GIT_FLAGS.has(arg)) return false;
      if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(arg)) return false;
      if (
        arg.startsWith('--format=') ||
        arg.startsWith('--pretty=') ||
        arg.startsWith('--porcelain=')
      ) {
        return false;
      }
    }
    return true;
  }

  if (k === 'dotnet') {
    return args[0] === 'build' || args[0] === 'test';
  }

  if (k === 'npm') {
    if (args.includes('--json')) return false;
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx];
      if (tok === '--') return false;
      if (tok === '--prefix' || tok === '-C' || tok === '--cwd' || tok === '--userconfig' || tok === '--loglevel') {
        idx += 2;
        continue;
      }
      if (tok.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
    const cmd = args[idx];
    if (cmd === 'test') return true;
    if (
      cmd === 'run' &&
      /^(?:test|lint|build|check|typecheck|type-check)(?:$|[:\-_])/i.test(String(args[idx + 1] || ''))
    ) {
      return true;
    }
    return false;
  }

  if (k === 'npx') {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      const lower = arg.toLowerCase();
      if (lower === '--json' || lower === '--format=json' || lower === '--reporter=json') return false;
      if (
        (arg === '-f' || lower === '--format' || lower === '--reporter') &&
        String(args[i + 1] || '').toLowerCase() === 'json'
      ) {
        return false;
      }
    }
    let idx = 0;
    while (idx < args.length) {
      const lower = args[idx].toLowerCase();
      if (
        lower === '-y' ||
        lower === '--yes' ||
        lower === '--no' ||
        lower === '--no-install' ||
        lower === '-q' ||
        lower === '--quiet'
      ) {
        idx += 1;
        continue;
      }
      break;
    }
    return ALLOWED_NPX_TOOLS.has(String(args[idx] || '').toLowerCase());
  }

  return false;
}

function buildRtkInvocation(kind, bin, cliArgs, opts = {}) {
  const safeArgs = Array.isArray(cliArgs) ? cliArgs : [];
  if (!shouldWrapWithRtk(kind, safeArgs)) {
    return { bin, args: cliArgs, wrapped: false };
  }
  const rtkBin = opts.rtkBin !== undefined ? opts.rtkBin : resolveRtkBin(opts.env);
  if (!rtkBin) {
    return { bin, args: cliArgs, wrapped: false };
  }
  return {
    bin: rtkBin,
    args: [String(kind).toLowerCase(), ...safeArgs],
    wrapped: true,
  };
}

module.exports = {
  resolveRtkBin,
  shouldWrapWithRtk,
  buildRtkInvocation,
  clearRtkCache,
};
