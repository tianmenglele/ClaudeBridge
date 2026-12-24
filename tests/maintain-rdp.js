#!/usr/bin/env node
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const envSafecode = require(path.join(root, 'server', 'env-safecode'));

// 1. buildSshLaunchHint backward compatibility & identityFile quoting
const plain = envSafecode.buildSshLaunchHint({ user: 'dev', host: '1.2.3.4', port: 55555 });
assert.strictEqual(plain.sshCmd, 'ssh -p 55555 dev@1.2.3.4');
assert.strictEqual(plain.rdpForward, 'ssh -N -L 127.0.0.1:13389:127.0.0.1:3389 -p 55555 dev@1.2.3.4');

const withKey = envSafecode.buildSshLaunchHint({
  user: 'dev',
  host: '1.2.3.4',
  port: 55555,
  identityFile: 'C:\\Keys With Space\\id_ed25519',
});
assert.match(withKey.sshCmd, /-p 55555 -i "C:\\Keys With Space\\id_ed25519" -o IdentitiesOnly=yes dev@1\.2\.3\.4$/);
assert.match(withKey.rdpForward, /-L 127\.0\.0\.1:13389:127\.0\.0\.1:3389 -p 55555 -i "C:\\Keys With Space\\id_ed25519" -o IdentitiesOnly=yes dev@1\.2\.3\.4$/);
assert.match(withKey.cloudForward, /-i "C:\\Keys With Space\\id_ed25519" -o IdentitiesOnly=yes/);

// 2. server.js RDP endpoints & credential-redline checks
const serverSrc = fs.readFileSync(path.join(root, 'server', 'server.js'), 'utf8');
assert.match(serverSrc, /\/api\/maintain\/open-rdp/);
assert.match(serverSrc, /\/api\/maintain\/rdp-status/);
assert.match(serverSrc, /\/api\/maintain\/stop-rdp-tunnel/);
assert.match(serverSrc, /function resolveVpsSshEndpoint\(/);
assert.match(serverSrc, /function findMatchingLocalRdpFile\(/);
assert.doesNotMatch(serverSrc, /password\s*51/i, 'must never parse or read RDP password 51 blobs');

// 3. home.html & maintain.html UI controls
const homeHtml = fs.readFileSync(path.join(root, 'server', 'public', 'home.html'), 'utf8');
for (const id of ['btnOpenRdp', 'btnReauthClaudeRdp', 'btnRefreshClaudeAuth', 'is-reauth']) {
  assert.ok(homeHtml.includes(id), `home.html missing ${id}`);
}

const maintainHtml = fs.readFileSync(path.join(root, 'server', 'public', 'maintain.html'), 'utf8');
for (const id of ['rdpPanel', 'rdpStatusTag', 'btnRdpAuto', 'btnRdpOpen', 'btnRdpStop', 'btnRdpFwd']) {
  assert.ok(maintainHtml.includes(id), `maintain.html missing ${id}`);
}

// 4. Scheme A auto-restore operational gate & honest bridge status pill
assert.match(serverSrc, /function isVpsReadyForOps\(/);
assert.match(serverSrc, /async function ensureSavedSchemeAAutoAsync[\s\S]*?isVpsReadyForOps\(/);
assert.match(serverSrc, /async function buildUnifiedBridgeStatus[\s\S]*?vpsConfigured/);
assert.ok(homeHtml.includes('btnReconnectMcpHome'), 'home.html missing btnReconnectMcpHome');
assert.ok(homeHtml.includes('隧道断开'), 'home.html missing 隧道断开');

console.log(JSON.stringify({ ok: true }));
