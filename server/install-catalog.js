'use strict';
/**
 * Pinned official install artifacts for VPS wizard.
 * Generated/verified from official sources (nodejs.org SHASUMS + Claude manifest).
 */
const NODE = {
  id: 'nodejs',
  version: '24.22.2',
  channel: 'LTS Krypton',
  minMajorRequired: 22,
  sources: {
    index: 'https://nodejs.org/dist/index.json',
    shasums: 'https://nodejs.org/dist/v24.22.2/SHASUMS256.txt',
    docs: 'https://nodejs.org/en/download',
  },
  verifiedAt: '2026-11-09T17:10:00+08:00',
  verificationStatus: 'official-shasums256-live-generated',
  artifacts: {
  "linux-x64": {
    "file": "node-v24.22.2-linux-x64.tar.gz",
    "url": "https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.gz",
    "sha256": "361718c444e49af2ca5a110c83ba6a8901143f23ab285ebbef0341f391f482a9"
  },
  "linux-arm64": {
    "file": "node-v24.22.2-linux-arm64.tar.gz",
    "url": "https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-arm64.tar.gz",
    "sha256": "95c264150aceb7f3437a29fd6984924f5f8d1511ea3cbd6c508b83f6c555dae2"
  }
},
  installRootHint: '$HOME/.takt/tools/node/v24.22.2',
  binHint: '$HOME/.takt/bin/node',
  notes: [
    'User-level isolated extract; does not apt-install or replace system Node',
    'If existing Node >=22 is already usable, plan reuses it',
    'If existing Node <22, auto-install is refused (no blind upgrade)',
  ],
};

const CLAUDE = {
  id: 'claude-code',
  version: '2.1.319',
  sources: {
    docs: 'https://code.claude.com/docs/en/setup',
    releasesBase: 'https://downloads.claude.ai/claude-code-releases',
    manifest: 'https://downloads.claude.ai/claude-code-releases/2.1.319/manifest.json',
    latestPointer: 'https://downloads.claude.ai/claude-code-releases/latest',
    npmPackage: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    npmPinned: 'https://registry.npmjs.org/@anthropic-ai/claude-code/2.1.319',
    signingKey: 'https://downloads.claude.ai/keys/claude-code.asc',
    fingerprintExpected: '31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE',
  },
  verifiedAt: '2026-11-09T17:10:00+08:00',
  verificationStatus: 'official-manifest-live-generated; no curl|bash used',
  method: 'official-native-binary+manifest-sha256',
  artifacts: {
  "linux-x64": {
    "url": "https://downloads.claude.ai/claude-code-releases/2.1.319/linux-x64/claude",
    "sha256": "dabafec82ca1319fa43d8be36a10fc61b1d11821cb98ad5df04ad95e199b8eed",
    "size": 340226576
  },
  "linux-arm64": {
    "url": "https://downloads.claude.ai/claude-code-releases/2.1.319/linux-arm64/claude",
    "sha256": "a7e687fd1cb054d651c7588223de3786c99d4c682365e3c3ae1e59ce7f3a591f",
    "size": 339797432
  }
},
  npmFallback: {
    package: '@anthropic-ai/claude-code',
    version: '2.1.319',
    integrity: "sha512-XoyAxGXBmNsb9ahz0xLAtyz/I6b1j+4lyLpucyTQIq4FcKUxrMDM2AzA2sHipHoN1DdMJINQQrLZxRZRq7FqBA==",
    platformPackages: {
  "linux-x64": {
    "package": "@anthropic-ai/claude-code-linux-x64",
    "integrity": "sha512-FO4Sd23BO1VCQPiJe5vG3bNnmV5+YiTau7o1lqK3Fr5VlE4TLdKiyYpwQRwEXO91kE2l12Ep2i7J19T8Md2oOQ==",
    "tarball": "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-x64/-/claude-code-linux-x64-2.1.319.tgz"
  },
  "linux-arm64": {
    "package": "@anthropic-ai/claude-code-linux-arm64",
    "integrity": "sha512-PlyxaZTAuU0VF3P/ERF4+deMRjT57cr90SHCrYms3HTebr3eItEWJozw6zq9cs88tc8XoF9ESAIghKXfq9HACg==",
    "tarball": "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64/-/claude-code-linux-arm64-2.1.319.tgz"
  }
},
    note: 'npm path deprecated by Anthropic but still published; primary path is native binary+manifest',
  },
  installRootHint: '$HOME/.takt/tools/claude/2.1.319',
  binHint: '$HOME/.takt/bin/claude',
  notes: [
    'Does NOT pipe curl/irm remote scripts into a shell',
    'Does NOT replace an existing claude on PATH',
    'Auth/login remains official interactive flow; tool never proxy-logs in',
    'Installer exit 0 alone is not success — must pass claude --version',
  ],
};

const SUPPORTED_REMOTE = {
  osIds: ['ubuntu', 'debian'],
  arches: ['x86_64', 'amd64', 'aarch64', 'arm64'],
  platforms: ['linux-x64', 'linux-arm64'],
  reject: ['windows-remote', 'darwin-remote', 'linux-ppc64le', 'linux-s390x', 'linux-armv7l', 'musl-auto'],
};

function mapArchToPlatform(archRaw) {
  const a = String(archRaw || '').toLowerCase();
  if (a === 'x86_64' || a === 'amd64') return 'linux-x64';
  if (a === 'aarch64' || a === 'arm64') return 'linux-arm64';
  return null;
}

function nodeArtifactForArch(archRaw) {
  const platform = mapArchToPlatform(archRaw);
  if (!platform || !NODE.artifacts[platform]) {
    return { ok: false, reason: `unsupported arch: ${archRaw} (need linux-x64 / linux-arm64)` };
  }
  return { ok: true, platform, artifact: NODE.artifacts[platform], meta: NODE };
}

function claudeArtifactForArch(archRaw) {
  const platform = mapArchToPlatform(archRaw);
  if (!platform || !CLAUDE.artifacts[platform]) {
    return { ok: false, reason: `unsupported arch: ${archRaw} (need linux-x64 / linux-arm64 glibc)` };
  }
  return { ok: true, platform, artifact: CLAUDE.artifacts[platform], meta: CLAUDE };
}

module.exports = {
  NODE, CLAUDE, SUPPORTED_REMOTE, mapArchToPlatform, nodeArtifactForArch, claudeArtifactForArch,
};
