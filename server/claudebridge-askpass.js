'use strict';
/**
 * OpenSSH ASKPASS helper. Reads a one-time ticket from env and prints the
 * secret from the local workbench askpass server. Never reads TAKT password
 * env vars (there are none).
 */
const http = require('node:http');

const url = process.env.TAKT_ASKPASS_URL;
const ticket = process.env.TAKT_ASKPASS_TICKET;
if (!url || !ticket) process.exit(1);

const target = `${url}?ticket=${encodeURIComponent(ticket)}`;
const req = http.get(target, { timeout: 4000 }, (res) => {
  let body = '';
  res.on('data', (d) => { body += d; });
  res.on('end', () => {
    if (res.statusCode !== 200 || !body) process.exit(1);
    process.stdout.write(body);
    process.exit(0);
  });
});
req.on('error', () => process.exit(1));
req.on('timeout', () => { try { req.destroy(); } catch {} process.exit(1); });