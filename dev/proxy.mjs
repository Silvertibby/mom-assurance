// Dev only: serves ../app at /local/mom/ and forwards everything else to HA, so the app is same-origin like in production.
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path'; import httpProxy from 'http-proxy';
const HA = 'http://ha-bt.tail9a16fb.ts.net:8123', PORT = +process.env.PORT || 8133;
const root = path.resolve('../app');
const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.png':'image/png', '.webmanifest':'application/manifest+json' };
const proxy = httpProxy.createProxyServer({ target: HA, changeOrigin: true, ws: true });
proxy.on('error', (e, req, res) => { try { res.writeHead(502); res.end(); } catch {} });
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/local/mom/')) {
    let f = path.join(root, u.pathname.slice('/local/mom/'.length) || 'index.html'); if (f.endsWith('/')) f += 'index.html';
    if (f.startsWith(root) && fs.existsSync(f)) { res.writeHead(200, { 'Content-Type': types[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res); }
    res.writeHead(404); return res.end();
  }
  proxy.web(req, res);
});
srv.on('upgrade', (req, sock, head) => proxy.ws(req, sock, head));
srv.listen(PORT, '127.0.0.1', () => console.log('dev proxy on', PORT));
