import http from 'http';
import crypto from 'crypto';

export async function createMobileGateway({ port, host = '127.0.0.1', getToken }) {
  const gateway = http.createServer((req, res) => {
    let token;
    try { token = getToken(); }
    catch {
      res.writeHead(503).end('Pairing token unavailable');
      return;
    }
    const provided = req.headers['x-fauna-token'];
    if (typeof provided !== 'string' || typeof token !== 'string' || !token
      || Buffer.byteLength(provided) !== Buffer.byteLength(token)
      || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(token))) {
      res.writeHead(401).end('Invalid or missing pairing token');
      return;
    }
    let url;
    try { url = new URL(req.url, 'http://localhost'); }
    catch { res.writeHead(400).end('Invalid URL'); return; }
    const p = url.pathname;
    const allowed = req.method === 'GET'
      ? /^\/api\/tasks(?:\/(?:stream|[\w-]+)(?:\/(?:stream|live))?)?$/.test(p)
        || ['/api/system', '/api/models', '/api/agents', '/api/projects'].includes(p)
      : req.method === 'POST'
        ? p === '/api/tasks' || /^\/api\/tasks\/[\w-]+\/(?:run|stop|pause|resume|steer)$/.test(p)
        : ['PUT', 'DELETE'].includes(req.method) && /^\/api\/tasks\/[\w-]+$/.test(p);
    if (!allowed) {
      res.writeHead(403).end('Remote access is limited to tasks and task setup data');
      return;
    }
    const headers = { 'x-fauna-token': provided };
    for (const key of ['content-type', 'accept']) {
      if (typeof req.headers[key] === 'string') headers[key] = req.headers[key];
    }
    const upstream = http.request({ hostname: host, port, path: p + url.search, method: req.method, headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end('Fauna desktop is unavailable');
      else res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  await new Promise((resolve, reject) => {
    gateway.once('error', reject);
    gateway.listen(0, '127.0.0.1', resolve);
  });
  return gateway;
}
