'use strict';
/**
 * interpretClaudeAuthStatus unit cases: screenshot JSON, true/false/null,
 * missing, invalid, empty, non-zero, expired. Isolated, no real VPS.
 */
const {
  interpretClaudeAuthStatus,
  formatExecLocation,
  requiredEvidenceReady,
  canEnterDone,
  AUTH_NEXT
} = require('../server/public/wizard-auth-status');

const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 240) : ''));
}

const shot = JSON.stringify({
  loggedIn: false,
  authMethod: 'none',
  apiProvider: 'firstParty',
  analyticsDisabled: false,
  projectsDirectory: '/home/ubuntu/.claude/projects',
  configDirectory: '/home/ubuntu/.claude',
  loginExpiresAt: null
});

const vShot = interpretClaudeAuthStatus(shot, 0);
rec('screenshot loggedIn:false / authMethod:none never passes', vShot.ok === false && vShot.code === 'not_logged_in');
rec('screenshot points to official ubuntu auth next', vShot.next === AUTH_NEXT);

rec('loggedIn true passes', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: null }), 0).ok === true);
rec('loggedIn false fails', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: false, authMethod: 'claudeai' }), 0).ok === false);
rec('loggedIn null fails', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: null, authMethod: 'none' }), 0).ok === false);
rec('missing loggedIn fails', interpretClaudeAuthStatus(JSON.stringify({ authMethod: 'claudeai' }), 0).ok === false);
rec('invalid JSON fails', interpretClaudeAuthStatus('not-json {', 0).ok === false && interpretClaudeAuthStatus('not-json {', 0).code === 'auth_unparsed');
rec('empty output fails', interpretClaudeAuthStatus('', 0).ok === false && interpretClaudeAuthStatus('   ', 0).code === 'auth_empty');
rec('non-zero exit fails even with loggedIn true text', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: true }), 1).ok === false);
rec('whitespace + JSON still parsed', interpretClaudeAuthStatus('prefix\n' + JSON.stringify({ loggedIn: true, authMethod: 'claudeai' }) + '\n', 0).ok === true);

const expired = interpretClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: '2020-01-01T00:00:00.000Z' }), 0);
rec('expired loginExpiresAt fails', expired.ok === false && expired.code === 'auth_expired');

const future = new Date(Date.now() + 86400000).toISOString();
rec('future loginExpiresAt with loggedIn true passes', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: future }), 0).ok === true);

rec('loggedIn true but authMethod none never passes', interpretClaudeAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'none' }), 0).ok === false);
rec('NO_CLI fails', interpretClaudeAuthStatus('NO_CLI', 2).ok === false);
rec('legacy not logged in text fails', interpretClaudeAuthStatus('not logged in', 0).ok === false);

// Do not invent API-key success from firstParty + loggedIn false
const apiLookalike = interpretClaudeAuthStatus(JSON.stringify({
  loggedIn: false,
  authMethod: 'none',
  apiProvider: 'firstParty'
}), 0);
rec('apiProvider firstParty does not pass when loggedIn is false', apiLookalike.ok === false);

const loc = formatExecLocation({ model: 'vps', projectSource: 'windows', engines: 'windows' });
rec('exec location is human language', loc.indexOf('[object Object]') < 0 && /VPS/.test(loc) && /Windows/.test(loc));

const evShot = {
  checks: {
    cliRunnable: { ok: true, detail: '2.1.318' },
    tmuxAttachable: { ok: true, detail: 'tmux 3.4' },
    authStatus: { ok: true, detail: shot, exitCode: 0 },
    reverseLoopbackViaVps: { ok: false, detail: 'MCP_TUNNEL_DOWN' }
  }
};
rec('stale ok:true cannot bypass screenshot JSON', requiredEvidenceReady(evShot).ok === false);
rec('canEnterDone false for screenshot even if stage done', canEnterDone({ stage: 'done', evidence: evShot }) === false);

const evGood = {
  checks: {
    cliRunnable: { ok: true },
    tmuxAttachable: { ok: true },
    authStatus: { ok: true, detail: JSON.stringify({ loggedIn: true, authMethod: 'claudeai', loginExpiresAt: null }), exitCode: 0 },
    reverseLoopbackViaVps: { ok: false, detail: 'MCP_TUNNEL_DOWN' }
  }
};
rec('tunnel down does not block when auth is truly logged in', requiredEvidenceReady(evGood).ok === true);
rec('canEnterDone true only with real auth', canEnterDone({ stage: 'verify', evidence: evGood }) === true);

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ ok: failed.length === 0, passed: results.filter((r) => r.ok).length, failed: failed.length, realVpsAcceptance: false }, null, 2));
if (failed.length) process.exit(1);
