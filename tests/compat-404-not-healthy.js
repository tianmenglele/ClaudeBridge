const assert = require('assert');
const http = require('http');
// Document: asset presence must be HTTP 200, not merely <500
function statusOf(code){ return code === 200; }
assert.equal(statusOf(404), false);
assert.equal(statusOf(200), true);
assert.equal(statusOf(401), false);
console.log(JSON.stringify({ ok:true, note:'404 must not count as asset healthy' }));
