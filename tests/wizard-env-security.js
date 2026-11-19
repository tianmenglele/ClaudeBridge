'use strict';
/**
 * Security probe unit tests — read-only; does not change AV settings.
 */
const assert = require('node:assert/strict');
const sec = require('../server/env-security');

function main() {
  const st = sec.decodeProductState(397568);
  assert.equal(typeof st.enabled, 'boolean');
  assert.equal(typeof st.upToDate, 'boolean');

  const assessment = sec.assessSecurity({
    supported: true,
    error: null,
    antivirus: [
      { displayName: 'Windows Defender', productState: 397568, state: sec.decodeProductState(397568) },
      { displayName: 'Other AV', productState: 397568, state: sec.decodeProductState(397568) },
    ],
    thirdPartyBindings: ['Wintun User-mode Tunnel', 'Npcap Packet Driver'],
    vpn: [{ name: 'CorpVPN', connected: true, kind: 'IKEv2' }],
  });
  assert.equal(assessment.level, 'warn');
  assert.ok(assessment.issues.some((i) => i.id === 'multi_av'));
  assert.ok(assessment.issues.some((i) => i.id === 'third_party_bindings'));
  assert.ok(assessment.solutions.some((s) => s.forIssue === 'multi_av' && /排除/.test((s.steps || []).join(''))));

  const live = sec.inspectSecurity();
  assert.ok(live && live.assessment && live.assessment.level);
  assert.ok(Array.isArray(live.assessment.issues));
  assert.ok(live.antivirus && Array.isArray(live.antivirus.products));
  console.log(
    'wizard-env-security: ok level=' +
      live.assessment.level +
      ' issues=' +
      live.assessment.issues.length +
      ' av=' +
      live.antivirus.products.map((p) => p.displayName).join('|'),
  );
}

main();
