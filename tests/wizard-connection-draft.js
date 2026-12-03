'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'takt-draft-'));
process.env.CLAUDEBRIDGE_HOME = tmp;
process.env.TAKT_HOME = tmp;
delete require.cache[require.resolve('../config')];
delete require.cache[require.resolve('../server/ssh-credentials')];
delete require.cache[require.resolve('../server/vps-wizard')];

const wizard = require('../server/vps-wizard');
const creds = require('../server/ssh-credentials');

wizard.setRoute({ route: 'vps', choices: { skipInstall: true }, soft: true });
wizard.saveConnectionDraft({
  host: '203.0.113.9',
  user: 'ubuntu',
  port: 22,
  authMethod: 'password',
  password: 's3cret-test',
  savePasswordToDisk: true,
});

let st = wizard.loadState();
assert.equal(st.connection.host, '203.0.113.9');
assert.equal(st.connection.user, 'ubuntu');
assert.equal(st.connection.savePasswordToDisk, true);
assert.ok(creds.hasUsableSecret(st.connection));

wizard.resetWizardSoft();
st = wizard.loadState();
assert.equal(st.connection.host, '203.0.113.9', 'soft reset must keep host');
assert.equal(st.connection.user, 'ubuntu');
assert.ok(creds.hasUsableSecret(st.connection), 'disk password must survive soft reset');

// Uncheck disk: memory only
wizard.saveConnectionDraft({
  host: '203.0.113.9',
  user: 'ubuntu',
  port: 22,
  authMethod: 'password',
  password: 'temp-only',
  savePasswordToDisk: false,
});
st = wizard.loadState();
assert.equal(st.connection.savePasswordToDisk, false);
assert.ok(creds.hasUsableSecret(st.connection));

const pub = wizard.publicState(st);
assert.equal(pub.connection.host, '203.0.113.9');
assert.equal(pub.connection.hasPassword, true);

console.log('ok wizard-connection-draft');
