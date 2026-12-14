// Mobile QR pairing + remote-access tunnel (localtunnel).
// The tunnel targets an authenticated task-only gateway, not the desktop API.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import QRCode from 'qrcode';
import localtunnel from 'localtunnel';
import { createMobileGateway } from '../lib/mobile-gateway.js';

function mobilePairUrl({ host, port, token, name, tunnelUrl }) {
  const params = new URLSearchParams({ host, port: String(port), token, name });
  if (tunnelUrl) params.set('tunnel', tunnelUrl);
  return `fauna://pair?${params.toString()}`;
}

export function registerMobileRoutes(app, { faunaConfigDir, port, bindHost = process.env.FAUNA_BIND_HOST || '127.0.0.1' }) {
  const MOBILE_TOKEN_FILE = path.join(faunaConfigDir, 'mobile-token.json');
  let _mobileTunnel = null;
  let _mobileTunnelUrl = null;
  let gateway = null;
  let starting = false;
  function closeGateway() {
    gateway?.closeAllConnections();
    gateway?.close();
    gateway = null;
  }

  function getMobilePairData() {
    let token;
    try { token = JSON.parse(fs.readFileSync(MOBILE_TOKEN_FILE, 'utf8')).token; } catch (_) {}
    if (!token) {
      token = crypto.randomBytes(32).toString('hex');
      fs.mkdirSync(faunaConfigDir, { recursive: true });
      fs.writeFileSync(MOBILE_TOKEN_FILE, JSON.stringify({ token }), { mode: 0o600 });
    }
    fs.chmodSync(MOBILE_TOKEN_FILE, 0o600);
    const ifaces = os.networkInterfaces();
    const ips = [];
    for (const iface of Object.values(ifaces)) {
      for (const addr of (iface || [])) {
        if (addr.family === 'IPv4' && !addr.internal) ips.push(addr.address);
      }
    }
    const lanAvailable = !/^127\./.test(bindHost) && !['::1', 'localhost'].includes(bindHost) && ips.length > 0;
    const primary = bindHost === '0.0.0.0' || bindHost === '::' ? ips[0] : bindHost;
    const hostname = os.hostname();
    const primaryQr = lanAvailable || _mobileTunnelUrl
      ? mobilePairUrl({ host: primary, port, token, name: hostname, tunnelUrl: _mobileTunnelUrl })
      : null;
    return { token, ips, port, hostname, primaryQr, qrImage: null, tunnelUrl: _mobileTunnelUrl, lanAvailable, bindHost };
  }

  app.get('/api/mobile/pair', async (_req, res) => {
    try {
      const data = getMobilePairData();
      if (data.primaryQr) data.qrImage = await QRCode.toDataURL(data.primaryQr, { width: 200, margin: 2 });
      res.json(data);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/mobile/pair/reset', (_req, res) => {
    try {
      const token = crypto.randomBytes(32).toString('hex');
      fs.mkdirSync(faunaConfigDir, { recursive: true });
      fs.writeFileSync(MOBILE_TOKEN_FILE, JSON.stringify({ token }), { mode: 0o600 });
      fs.chmodSync(MOBILE_TOKEN_FILE, 0o600);
      gateway?.closeAllConnections();
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Token-protected probe used by the mobile app's verifyConnection().
  app.get('/api/system', (req, res) => {
    let storedToken;
    try { storedToken = JSON.parse(fs.readFileSync(MOBILE_TOKEN_FILE, 'utf8')).token; } catch (_) {}
    const provided = (req.headers['x-fauna-token'] || '').trim();
    if (!storedToken || !provided || provided !== storedToken) {
      return res.status(401).json({ error: 'Invalid or missing token' });
    }
    res.json({ ok: true, hostname: os.hostname() });
  });

  app.get('/api/tunnel/status', (_req, res) => {
    res.json({ ok: true, active: !!_mobileTunnelUrl, url: _mobileTunnelUrl });
  });

  app.post('/api/tunnel/start', async (_req, res) => {
    if (starting) return res.status(409).json({ error: 'Remote access is starting. Try again shortly.' });
    starting = true;
    try {
      if (_mobileTunnelUrl) return res.json({ ok: true, url: _mobileTunnelUrl, active: true });

      getMobilePairData();
      gateway = await createMobileGateway({
        port,
        host: bindHost === '::' ? '::1' : ['0.0.0.0', 'localhost'].includes(bindHost) ? '127.0.0.1' : bindHost,
        getToken: () => JSON.parse(fs.readFileSync(MOBILE_TOKEN_FILE, 'utf8')).token,
      });
      const tunnelOptions = { port: gateway.address().port, local_host: '127.0.0.1' };
      const subdomain = process.env.FAUNA_MOBILE_TUNNEL_SUBDOMAIN || process.env.FAUNA_TUNNEL_SUBDOMAIN || '';
      if (subdomain) tunnelOptions.subdomain = subdomain;

      const tunnel = await localtunnel(tunnelOptions);
      _mobileTunnel = tunnel;
      _mobileTunnelUrl = tunnel.url;

      tunnel.on('close', () => {
        if (_mobileTunnel !== tunnel) return;
        _mobileTunnel = null;
        _mobileTunnelUrl = null;
        closeGateway();
      });
      tunnel.on('error', (err) => {
        console.warn('[mobile tunnel] error:', err.message);
      });

      res.json({ ok: true, url: _mobileTunnelUrl, active: true });
    } catch (e) {
      _mobileTunnel = null;
      _mobileTunnelUrl = null;
      closeGateway();
      res.status(500).json({ ok: false, error: e.message || 'Failed to start remote tunnel' });
    } finally { starting = false; }
  });

  app.post('/api/tunnel/stop', (_req, res) => {
    if (starting) return res.status(409).json({ error: 'Remote access is starting. Try again shortly.' });
    const tunnel = _mobileTunnel;
    _mobileTunnel = null;
    _mobileTunnelUrl = null;
    closeGateway();
    try { tunnel?.close(); }
    catch (error) { return res.status(500).json({ error: error.message }); }
    res.json({ ok: true, active: false, url: null });
  });
  return {
    stop() {
      const tunnel = _mobileTunnel;
      _mobileTunnel = null;
      _mobileTunnelUrl = null;
      closeGateway();
      tunnel?.close();
    },
  };
}
