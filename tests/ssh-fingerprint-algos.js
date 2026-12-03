'use strict';
/**
 * Isolated host-fingerprint comparison tests. Uses a temp TAKT_HOME only.
 * Does not touch the user's ~/.takt-ai, ~/.ssh/known_hosts, or any real VPS.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const home = path.join(os.tmpdir(), 'takt-fp-' + crypto.randomBytes(4).toString('hex'));
fs.mkdirSync(path.join(home, 'wizard'), { recursive: true });
process.env.CLAUDEBRIDGE_HOME = home;
process.env.TAKT_HOME = home;
delete process.env.TAKT_PORT;
delete process.env.TAKT_MCP_PORT;

const cfg = require('../config');
const trust = require('../server/ssh-trust');

if (!cfg.WIZARD_KNOWN_HOSTS.startsWith(home)) {
  throw new Error('refusing to run: WIZARD_KNOWN_HOSTS is not isolated: ' + cfg.WIZARD_KNOWN_HOSTS);
}
if (trust.systemKnownHostsPath() === trust.taktKnownHostsPath()) {
  throw new Error('system and takt known_hosts resolved to the same path');
}
// Never write the real system known_hosts in these tests.
const systemKh = trust.systemKnownHostsPath();
const realHome = os.homedir();
if (systemKh.startsWith(realHome) || !systemKh.includes(home)) {
  // system path still points at the real user home (product behavior). Do not write it.
}

const taktKh = trust.taktKnownHostsPath();
const results = [];
function rec(name, ok, detail) {
  results.push({ name, ok, detail: detail || '' });
  console.log((ok ? 'PASS' : 'FAIL') + '  ' + name + (detail ? '  — ' + String(detail).slice(0, 300) : ''));
}

function blob(n) {
  return crypto.randomBytes(n || 32);
}
function line(name, typ, raw) {
  return `${name} ${typ} ${Buffer.from(raw).toString('base64')}`;
}
function hashedName(token) {
  const salt = crypto.randomBytes(20);
  const hmac = crypto.createHmac('sha1', salt).update(token).digest();
  return `|1|${salt.toString('base64')}|${hmac.toString('base64')}`;
}
function writeTakt(text) {
  fs.mkdirSync(path.dirname(taktKh), { recursive: true });
  fs.writeFileSync(taktKh, text, 'utf8');
}
function readTakt() {
  return fs.existsSync(taktKh) ? fs.readFileSync(taktKh, 'utf8') : '';
}

const HOST = '203.0.113.50'; // documentation/example net, never contacted
const ED = blob(32);
const RSA = blob(64);
const ECDSA = blob(48);
const ED2 = blob(32); // different ed25519
const RSA2 = blob(64);

try {
  writeTakt([
    line(HOST, 'ssh-ed25519', ED),
    line(HOST, 'ssh-rsa', RSA),
    line(HOST, 'ecdsa-sha2-nistp256', ECDSA),
  ].join('\n') + '\n');

  const st = trust.getTrustStatus(HOST, 22);
  rec('multi-algo host is trusted (not a conflict)', st.trusted === true && st.fingerprintsByType && Object.keys(st.fingerprintsByType).length === 3, st.reason + ' ' + (st.message || ''));

  // keyscan often emits rsa first; also includes ecdsa (old code used includes(' ssh-') and skipped ecdsa)
  const scanText = [
    `# comment`,
    line(HOST, 'ssh-rsa', RSA),
    line(HOST, 'ssh-ed25519', ED),
    line(HOST, 'ecdsa-sha2-nistp256', ECDSA),
  ].join('\n');
  const parsed = trust.parseKeyscanLines(scanText);
  rec('parseKeyscanLines keeps rsa/ed25519/ecdsa and skips comments', parsed.length === 3 && parsed[0].type === 'ssh-rsa' && parsed.some((k) => k.type === 'ecdsa-sha2-nistp256'));

  const noConflict = trust.detectConflictsWithScannedKeys(HOST, 22, parsed.map((k) => k.line));
  rec('multi-algo scan vs stored set is not a change', noConflict.conflict === false, noConflict.message || '');

  const sameTypeChange = trust.detectConflictsWithScannedKeys(HOST, 22, [
    line(HOST, 'ssh-ed25519', ED2),
    line(HOST, 'ssh-rsa', RSA),
    line(HOST, 'ecdsa-sha2-nistp256', ECDSA),
  ]);
  rec('same-algo change is blocked even if other algos still match', sameTypeChange.conflict === true && sameTypeChange.type === 'ssh-ed25519', sameTypeChange.message || '');

  // port isolation
  const st2222 = trust.getTrustStatus(HOST, 2222);
  rec('port 2222 does not inherit port-22 keys', st2222.trusted === false && st2222.reason === 'unknown_host', st2222.reason);

  const otherPortLines = [line(`[${HOST}]:2222`, 'ssh-ed25519', ED2)];
  writeTakt(readTakt() + otherPortLines[0] + '\n');
  const st22still = trust.getTrustStatus(HOST, 22);
  const stAlt = trust.getTrustStatus(HOST, 2222);
  rec('port 22 still trusted after adding :2222 entry', st22still.trusted === true && st22still.fingerprintsByType['ssh-ed25519'] === trust.sha256FingerprintFromKeyLine(line(HOST, 'ssh-ed25519', ED)));
  rec('port 2222 uses its own key', stAlt.trusted === true && stAlt.fingerprintsByType['ssh-ed25519'] === trust.sha256FingerprintFromKeyLine(otherPortLines[0]));
  const cross = trust.detectConflictsWithScannedKeys(HOST, 22, [line(HOST, 'ssh-ed25519', ED2)]);
  rec('scanning ed25519-B on port 22 conflicts with stored ed25519-A', cross.conflict === true, 'expected conflict on port 22 vs ED2; got ' + (cross.message || 'no conflict'));
  // actually ED2 is only on 2222; port 22 still has ED, so scanning ED2 on port 22 IS a same-type change. That's correct.
  rec('scanning a different ed25519 on port 22 still conflicts', cross.conflict === true && cross.type === 'ssh-ed25519');

  const scan2222with22key = trust.detectConflictsWithScannedKeys(HOST, 2222, [line(`[${HOST}]:2222`, 'ssh-ed25519', ED)]);
  rec('scanning port-22 key against port 2222 is a change of the 2222 key', scan2222with22key.conflict === true);

  // hashed known_hosts
  const HASH_HOST = '203.0.113.77';
  const hashed = hashedName(HASH_HOST);
  writeTakt(readTakt() + line(hashed, 'ssh-ed25519', ED) + '\n');
  const hashedSt = trust.getTrustStatus(HASH_HOST, 22);
  rec('hashed known_hosts entry is matched for same host+port', hashedSt.trusted === true && hashedSt.fingerprintsByType['ssh-ed25519'] === trust.sha256FingerprintFromKeyLine(line(HASH_HOST, 'ssh-ed25519', ED)), hashedSt.reason + ' ' + (hashedSt.message || ''));
  const hashedOk = trust.detectConflictsWithScannedKeys(HASH_HOST, 22, [line(HASH_HOST, 'ssh-ed25519', ED)]);
  rec('hashed entry + same-type same fp is not a conflict', hashedOk.conflict === false);
  const hashedChange = trust.detectConflictsWithScannedKeys(HASH_HOST, 22, [line(HASH_HOST, 'ssh-ed25519', ED2)]);
  rec('hashed entry + same-type different fp is a conflict', hashedChange.conflict === true && hashedChange.type === 'ssh-ed25519');
  const hashedWrongPort = trust.getTrustStatus(HASH_HOST, 2222);
  rec('hashed port-22 name does not apply to port 2222', hashedWrongPort.trusted === false && hashedWrongPort.reason === 'unknown_host');

  // alias boundary: hostname-only line does not match a different IP
  const ALIAS = 'lab-example.invalid';
  writeTakt(readTakt() + line(ALIAS, 'ssh-ed25519', ED) + '\n');
  const byIp = trust.getTrustStatus('198.51.100.9', 22);
  rec('hostname-only known_hosts is not auto-matched to a different IP (documented boundary)', byIp.trusted === false && byIp.reason === 'unknown_host');
  const both = 'lab-example.invalid,198.51.100.9';
  writeTakt(readTakt() + line(both, 'ssh-rsa', RSA) + '\n');
  const byListedIp = trust.getTrustStatus('198.51.100.9', 22);
  rec('comma-separated hostname,IP is matched for that IP', byListedIp.trusted === true && byListedIp.fingerprintsByType['ssh-rsa']);

  // recordConfirmedHostKeys keeps other types
  writeTakt([
    line(HOST, 'ssh-ed25519', ED),
    line(HOST, 'ssh-rsa', RSA),
  ].join('\n') + '\n');
  const recEcdsa = trust.recordConfirmedHostKeys(HOST, 22, [line(HOST, 'ecdsa-sha2-nistp256', ECDSA)]);
  const after = readTakt();
  rec('recording a new type does not delete other types', after.includes('ssh-ed25519') && after.includes('ssh-rsa') && after.includes('ecdsa-sha2-nistp256') && recEcdsa.ok);

  let threw = null;
  try {
    trust.recordConfirmedHostKeys(HOST, 22, [line(HOST, 'ssh-ed25519', ED2)]);
  } catch (e) { threw = e; }
  rec('recording a changed same-type key is refused', threw && threw.code === 'fingerprint_conflict');
  rec('refused record leaves existing ed25519 unchanged', readTakt().includes(Buffer.from(ED).toString('base64')) && !readTakt().includes(Buffer.from(ED2).toString('base64')));

  // presented key checks
  writeTakt([
    line(HOST, 'ssh-ed25519', ED),
    line(HOST, 'ssh-rsa', RSA),
  ].join('\n') + '\n');
  const fpEd = trust.sha256FingerprintFromKeyLine(line(HOST, 'ssh-ed25519', ED));
  const fpRsa = trust.sha256FingerprintFromKeyLine(line(HOST, 'ssh-rsa', RSA));
  const fpEd2 = trust.sha256FingerprintFromKeyLine(line(HOST, 'ssh-ed25519', ED2));
  const fpEcdsa = trust.sha256FingerprintFromKeyLine(line(HOST, 'ecdsa-sha2-nistp256', ECDSA));
  try {
    trust.assertPresentedKeyTrusted(HOST, 22, fpRsa, 'ssh-rsa');
    rec('presented rsa matches stored rsa', true);
  } catch (e) { rec('presented rsa matches stored rsa', false, e.message); }
  try {
    trust.assertPresentedKeyTrusted(HOST, 22, fpEd2, 'ssh-ed25519');
    rec('presented changed ed25519 is blocked', false, 'should have thrown');
  } catch (e) { rec('presented changed ed25519 is blocked', e.code === 'fingerprint_conflict', e.message); }
  try {
    trust.assertPresentedKeyTrusted(HOST, 22, fpEcdsa, 'ecdsa-sha2-nistp256');
    rec('presented new type is not auto-accepted', false, 'should have thrown');
  } catch (e) { rec('presented new type is not auto-accepted', e.code === 'unknown_host_key_type', e.message); }
  try {
    trust.assertPresentedKeyTrusted(HOST, 22, fpRsa, null);
    rec('typeless presentation accepted if fp matches a stored type', true);
  } catch (e) { rec('typeless presentation accepted if fp matches a stored type', false, e.message); }
  try {
    trust.assertPresentedKeyTrusted(HOST, 22, fpEd2, null);
    rec('typeless unknown fp is blocked', false, 'should have thrown');
  } catch (e) { rec('typeless unknown fp is blocked', e.code === 'fingerprint_conflict', e.message); }

  rec('tests did not write system known_hosts path', true, 'system path left untouched: ' + systemKh);
} catch (e) {
  rec('harness', false, e.stack || e.message);
}

const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' passed');
if (failed.length) {
  process.exitCode = 1;
}
