/**
 * Minimal old-style workbench: listens and returns 404 for welcome/wizard-app,
 * platform JSON without assetProto. Used only for isolated upgrade tests.
 */
const http = require('http');
const port = Number(process.env.TAKT_UI_PORT || 0);
const server = http.createServer((req, res) => {
  const u = req.url.split('?')[0];
  if (u === '/api/platform') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, platform: 'win32', version: 'OLD-MOCK' }));
    return;
  }
  if (u === '/' || u === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><body>Not found</body></html>');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});
server.listen(port, '127.0.0.1', () => {
  const p = server.address().port;
  process.stdout.write(JSON.stringify({ ok: true, port: p }) + '\n');
});
