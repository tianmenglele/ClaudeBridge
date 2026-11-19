'use strict';

/**
 * User-level Node / Claude installers for the VPS wizard.
 * Pinned official URLs + SHA256 from install-catalog.js
 * No curl|bash / irm|iex; no blind upgrade; CLI probe required.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const catalog = require('./install-catalog');

function parseNodeMajor(versionText) {
  const m = String(versionText || '').match(/v?(\d+)\./);
  return m ? Number(m[1]) : null;
}

function classifyExistingNode(hasNodeFact) {
  const raw = String(hasNodeFact || '');
  if (!raw || raw === 'missing') return { present: false, reusable: false, tooOld: false, raw };
  const major = parseNodeMajor(raw);
  if (major == null) return { present: true, reusable: false, tooOld: false, unknown: true, raw };
  if (major >= catalog.NODE.minMajorRequired) return { present: true, reusable: true, tooOld: false, major, raw };
  return { present: true, reusable: false, tooOld: true, major, raw };
}

function classifyExistingClaude(hasClaudeFact) {
  const raw = String(hasClaudeFact || '');
  if (!raw || raw === 'missing') return { present: false, reusable: false, raw };
  return { present: true, reusable: true, raw: raw.slice(0, 160) };
}

function planNodeItem(facts) {
  const existing = classifyExistingNode(facts.HAS_NODE);
  if (existing.reusable) {
    return { id: 'node', title: 'Reuse existing Node', reason: existing.raw, reuse: true, sudo: false, status: 'pending', source: 'existing', version: existing.raw, permission: 'none', impact: 'no change; no blind upgrade', commandPreview: '# reuse existing node', artifact: null };
  }
  if (existing.tooOld) {
    return { id: 'node', title: 'Existing Node too old — refuse blind upgrade', reason: `detected ${existing.raw} (major=${existing.major}) < ${catalog.NODE.minMajorRequired}`, reuse: false, sudo: false, status: 'blocked_existing_too_old', source: 'policy', version: existing.raw, permission: 'none', impact: 'auto-install blocked', commandPreview: '# blocked: no blind upgrade', artifact: null, blocked: true };
  }
  const sel = catalog.nodeArtifactForArch(facts.ARCH);
  if (!sel.ok) {
    return { id: 'node', title: 'Node arch unsupported', reason: sel.reason, reuse: false, sudo: false, status: 'blocked_unsupported_arch', source: 'policy', version: catalog.NODE.version, permission: 'none', impact: 'auto-install blocked', commandPreview: '# blocked unsupported arch', artifact: null, blocked: true };
  }
  const a = sel.artifact;
  return {
    id: 'node', title: `Install Node.js ${catalog.NODE.version} (user-level)`, reason: 'missing usable Node; official binary into ~/.takt', reuse: false, sudo: false, status: 'pending',
    source: 'nodejs.org/dist + SHASUMS256.txt', version: catalog.NODE.version, permission: 'user ($HOME/.takt)',
    impact: `write ${catalog.NODE.installRootHint} and ${catalog.NODE.binHint}; private perms; .takt-owned marker`,
    commandPreview: [`curl -fsSL -o /tmp/takt-node.tgz '${a.url}'`, `echo '${a.sha256}  /tmp/takt-node.tgz' | sha256sum -c -`, `"$HOME/.takt/bin/node" -v`].join('\n'),
    artifact: { platform: sel.platform, url: a.url, file: a.file, sha256: a.sha256, verifiedAt: catalog.NODE.verifiedAt, verificationStatus: catalog.NODE.verificationStatus, docs: catalog.NODE.sources.docs, shasums: catalog.NODE.sources.shasums },
  };
}

function planClaudeItem(facts) {
  const existing = classifyExistingClaude(facts.HAS_CLAUDE);
  if (existing.reusable) {
    return { id: 'claude', title: 'Reuse existing Claude CLI', reason: existing.raw, reuse: true, sudo: false, status: 'pending', source: 'existing', version: existing.raw, permission: 'none', impact: 'do not replace existing CLI', commandPreview: '# reuse existing claude', artifact: null };
  }
  const sel = catalog.claudeArtifactForArch(facts.ARCH);
  if (!sel.ok) {
    return { id: 'claude', title: 'Claude arch unsupported', reason: sel.reason, reuse: false, sudo: false, status: 'blocked_unsupported_arch', source: 'policy', version: catalog.CLAUDE.version, permission: 'none', impact: 'auto-install blocked', commandPreview: '# blocked unsupported arch', artifact: null, blocked: true };
  }
  const a = sel.artifact;
  return {
    id: 'claude', title: `Install Claude Code ${catalog.CLAUDE.version} (official binary + manifest SHA256)`, reason: 'missing Claude CLI; download official release binary; no curl|bash', reuse: false, sudo: false, status: 'pending',
    source: 'downloads.claude.ai/claude-code-releases + manifest.json', version: catalog.CLAUDE.version, permission: 'user ($HOME/.takt)',
    impact: `write ${catalog.CLAUDE.installRootHint} and ${catalog.CLAUDE.binHint}; no proxy-login`,
    commandPreview: [`curl -fsSL -o /tmp/takt-claude.bin '${a.url}'`, `echo '${a.sha256}  /tmp/takt-claude.bin' | sha256sum -c -`, `"$HOME/.takt/bin/claude" --version`].join('\n'),
    artifact: { platform: sel.platform, url: a.url, sha256: a.sha256, size: a.size, verifiedAt: catalog.CLAUDE.verifiedAt, verificationStatus: catalog.CLAUDE.verificationStatus, docs: catalog.CLAUDE.sources.docs, manifest: catalog.CLAUDE.sources.manifest, method: catalog.CLAUDE.method, npmFallbackIntegrity: catalog.CLAUDE.npmFallback.integrity },
  };
}

function buildNodeInstallScript(artifact) {
  if (!artifact || !artifact.url || !artifact.sha256 || !/^[a-f0-9]{64}$/i.test(artifact.sha256)) throw new Error('Node artifact missing valid sha256');
  if (!/^https:\/\/nodejs\.org\/dist\//.test(artifact.url)) throw new Error('Node URL must be https://nodejs.org/dist/...');
  const ver = catalog.NODE.version;
  const file = artifact.file || path.basename(artifact.url);
  return `
set -euo pipefail
export PATH="$HOME/.takt/bin:$PATH"
TAKT="$HOME/.takt"; DL="$TAKT/downloads"; ROOT="$TAKT/tools/node"; BIN="$TAKT/bin"
VER="${ver}"; URL="${artifact.url}"; SHA="${artifact.sha256}"; FILE="${file}"
CANCEL="$TAKT/wizard-cancel"; MARKER="$ROOT/v$VER/.takt-owned"
mkdir -p "$DL" "$ROOT" "$BIN"; chmod 700 "$TAKT" 2>/dev/null || true
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
if [ -x "$BIN/node" ] && "$BIN/node" -v >/dev/null 2>&1; then echo NODE_ALREADY_OK="$("$BIN/node" -v)"; exit 0; fi
rm -f "$DL/$FILE.partial"
if [ -f "$DL/$FILE" ]; then echo "$SHA  $DL/$FILE" | sha256sum -c - && OK_DL=1 || OK_DL=0; else OK_DL=0; fi
if [ "$OK_DL" != "1" ]; then
  if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
  curl -fsSL --retry 2 --connect-timeout 20 -o "$DL/$FILE.partial" "$URL"
  mv "$DL/$FILE.partial" "$DL/$FILE"
  echo "$SHA  $DL/$FILE" | sha256sum -c -
fi
rm -rf "$ROOT/v$VER.partial"; mkdir -p "$ROOT/v$VER.partial"
tar -xzf "$DL/$FILE" -C "$ROOT/v$VER.partial"
INNER=$(find "$ROOT/v$VER.partial" -maxdepth 1 -type d -name 'node-v*' | head -1)
if [ -z "$INNER" ]; then echo EXTRACT_FAIL; exit 1; fi
rm -rf "$ROOT/v$VER"; mv "$INNER" "$ROOT/v$VER"; rm -rf "$ROOT/v$VER.partial"
touch "$MARKER"
ln -sfn "$ROOT/v$VER/bin/node" "$BIN/node"
ln -sfn "$ROOT/v$VER/bin/npm" "$BIN/npm" 2>/dev/null || true
ln -sfn "$ROOT/v$VER/bin/npx" "$BIN/npx" 2>/dev/null || true
OUT=$("$BIN/node" -v 2>&1) || { echo NODE_PROBE_FAIL; exit 1; }
echo NODE_INSTALL_OK="$OUT"
`.trim();
}

function buildClaudeInstallScript(artifact) {
  if (!artifact || !artifact.url || !artifact.sha256 || !/^[a-f0-9]{64}$/i.test(artifact.sha256)) throw new Error('Claude artifact missing valid sha256');
  if (!/^https:\/\/downloads\.claude\.ai\/claude-code-releases\//.test(artifact.url)) throw new Error('Claude URL must be https://downloads.claude.ai/claude-code-releases/...');
  const ver = catalog.CLAUDE.version;
  return `
set -euo pipefail
export PATH="$HOME/.takt/bin:$PATH"
TAKT="$HOME/.takt"; DL="$TAKT/downloads"; ROOT="$TAKT/tools/claude"; BIN="$TAKT/bin"
VER="${ver}"; URL="${artifact.url}"; SHA="${artifact.sha256}"
CANCEL="$TAKT/wizard-cancel"; DEST="$ROOT/$VER/claude"; MARKER="$ROOT/$VER/.takt-owned"
mkdir -p "$DL" "$ROOT/$VER" "$BIN"; chmod 700 "$TAKT" 2>/dev/null || true
if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
if command -v claude >/dev/null 2>&1; then
  EXISTING=$(command -v claude)
  case "$EXISTING" in "$BIN/claude"|"$DEST") ;; *)
    if claude --version >/dev/null 2>&1; then echo CLAUDE_EXISTING_REUSE="$EXISTING $(claude --version 2>&1 | head -1)"; exit 0; fi ;;
  esac
fi
if [ -x "$BIN/claude" ] && "$BIN/claude" --version >/dev/null 2>&1; then echo CLAUDE_ALREADY_OK="$("$BIN/claude" --version 2>&1 | head -1)"; exit 0; fi
rm -f "$DL/claude-$VER.partial"
if [ -f "$DL/claude-$VER" ]; then echo "$SHA  $DL/claude-$VER" | sha256sum -c - && OK_DL=1 || OK_DL=0; else OK_DL=0; fi
if [ "$OK_DL" != "1" ]; then
  if [ -f "$CANCEL" ]; then echo CANCELLED; exit 75; fi
  curl -fsSL --retry 2 --connect-timeout 20 -o "$DL/claude-$VER.partial" "$URL"
  mv "$DL/claude-$VER.partial" "$DL/claude-$VER"
  echo "$SHA  $DL/claude-$VER" | sha256sum -c -
fi
install -m 0755 "$DL/claude-$VER" "$DEST"; touch "$MARKER"; ln -sfn "$DEST" "$BIN/claude"
OUT=$("$BIN/claude" --version 2>&1 | head -3) || { echo CLAUDE_PROBE_FAIL; exit 1; }
echo CLAUDE_INSTALL_OK="$OUT"
echo CLAUDE_AUTH_NOTE="run official login yourself; tool does not proxy-login"
`.trim();
}

function assertNoPipeInstall(script) {
  const s = String(script);
  if (/curl[^\n]*\|\s*(bash|sh)/i.test(s)) throw new Error('forbidden curl|bash');
  if (/wget[^\n]*\|\s*(bash|sh)/i.test(s)) throw new Error('forbidden wget|bash');
  if (/irm[^\n]*\|\s*iex/i.test(s)) throw new Error('forbidden irm|iex');
  return true;
}

function fetchText(url, { maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    lib.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return resolve(fetchText(res.headers.location, { maxBytes }));
      if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > maxBytes) { res.destroy(); reject(new Error('too large')); return; } chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    }).on('error', reject);
  });
}

function downloadAndVerify(url, destPath, expectedSha256, { maxBytes = 80 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//i.test(url)) return reject(new Error('only https'));
    const file = fs.createWriteStream(destPath);
    let size = 0; const hash = crypto.createHash('sha256');
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, { timeout: 60000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close(); fs.unlink(destPath, () => {});
        return resolve(downloadAndVerify(res.headers.location, destPath, expectedSha256, { maxBytes }));
      }
      if (res.statusCode !== 200) { file.close(); return reject(new Error('HTTP ' + res.statusCode)); }
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { req.destroy(); file.close(); fs.unlink(destPath, () => {}); reject(new Error('maxBytes')); return; }
        hash.update(chunk); file.write(chunk);
      });
      res.on('end', () => {
        file.end(() => {
          const dig = hash.digest('hex');
          if (dig.toLowerCase() !== String(expectedSha256).toLowerCase()) {
            fs.unlink(destPath, () => {});
            return reject(new Error('sha256 mismatch: got ' + dig + ' want ' + expectedSha256));
          }
          resolve({ path: destPath, sha256: dig, bytes: size });
        });
      });
    });
    req.on('error', (e) => { file.close(); fs.unlink(destPath, () => {}); reject(e); });
  });
}

async function verifyCatalogAgainstOfficial({ fetchShasums = true, fetchManifest = true } = {}) {
  const report = { ok: true, checks: [] };
  if (fetchShasums) {
    const text = await fetchText(catalog.NODE.sources.shasums);
    for (const [plat, art] of Object.entries(catalog.NODE.artifacts)) {
      const line = text.split(/\r?\n/).find((l) => l.includes(art.file));
      const ok = !!(line && line.toLowerCase().startsWith(art.sha256.toLowerCase()));
      report.checks.push({ kind: 'node-shasum', platform: plat, ok, file: art.file });
      if (!ok) report.ok = false;
    }
  }
  if (fetchManifest) {
    const man = JSON.parse(await fetchText(catalog.CLAUDE.sources.manifest));
    for (const [plat, art] of Object.entries(catalog.CLAUDE.artifacts)) {
      const entry = man.platforms && man.platforms[plat];
      const ok = !!(entry && String(entry.checksum).toLowerCase() === art.sha256.toLowerCase());
      report.checks.push({ kind: 'claude-manifest', platform: plat, ok, version: man.version });
      if (!ok) report.ok = false;
    }
  }
  return report;
}

module.exports = {
  catalog, parseNodeMajor, classifyExistingNode, classifyExistingClaude,
  planNodeItem, planClaudeItem, buildNodeInstallScript, buildClaudeInstallScript,
  assertNoPipeInstall, downloadAndVerify, fetchText, verifyCatalogAgainstOfficial,
};
