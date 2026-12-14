import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMobileGateway } from '../server/lib/mobile-gateway.js';
import { registerMobileRoutes } from '../server/routes/mobile.js';
import { registerTaskRoutes } from '../server/routes/tasks.js';
import localtunnel from 'localtunnel';
import { EventEmitter } from 'events';

vi.mock('localtunnel', () => ({ default: vi.fn() }));
const servers = [], dirs = [], streams = [];
async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}
afterEach(async () => {
  streams.forEach(stop => stop()); streams.length = 0;
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => {
    server.closeAllConnections(); server.close(resolve);
  })));
  dirs.splice(0).forEach(dir => fs.rmSync(dir, { recursive: true, force: true }));
});
describe('mobile remote task transport', () => {
  it('creates a protected gateway for tunnels and includes the tunnel in the pairing QR', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-tunnel-')); dirs.push(dir);
    const tunnel = new EventEmitter(); tunnel.url = 'https://test.invalid';
    tunnel.close = () => tunnel.emit('close');
    localtunnel.mockResolvedValue(tunnel);
    const app = express(); app.use(express.json());
    const mobile = registerMobileRoutes(app, { faunaConfigDir: dir, port: 3030, bindHost: '127.0.0.1' });
    streams.push(() => mobile.stop());
    const url = await listen(http.createServer(app));
    const started = await fetch(url + '/api/tunnel/start', { method: 'POST' });
    expect(started.status).toBe(200);
    const options = localtunnel.mock.calls.at(-1)[0];
    expect(options.port).not.toBe(3030);
    expect((await fetch(`http://127.0.0.1:${options.port}/api/tasks`)).status).toBe(401);
    const data = await (await fetch(url + '/api/mobile/pair')).json();
    expect(new URL(data.primaryQr).searchParams.get('tunnel')).toBe('https://test.invalid');
    expect(data.qrImage).toMatch(/^data:image\/png/);
    await fetch(url + '/api/tunnel/stop', { method: 'POST' });
    expect((await (await fetch(url + '/api/tunnel/status')).json()).active).toBe(false);
  });
  it('authenticates every gateway request, denies desktop/config endpoints, and strips UI authority', async () => {
    let received;
    const upstream = http.createServer((req, res) => {
      received = req.headers;
      res.setHeader('content-type', 'application/json'); res.end('{"ok":true}');
    });
    await listen(upstream);
    let token = 'paired';
    const gateway = await createMobileGateway({ port: upstream.address().port, getToken: () => token });
    servers.push(gateway);
    const url = `http://127.0.0.1:${gateway.address().port}`;
    expect((await fetch(url + '/api/tasks')).status).toBe(401);
    const headers = { 'x-fauna-token': 'paired', 'x-fauna-ui': 'must-not-forward' };
    for (const p of ['/api/credentials', '/api/mobile/pair', '/api/tunnel/start', '/api/telegram', '/api/shell-exec', '/api/chat', '/']) {
      expect((await fetch(url + p, { headers })).status).toBe(403);
    }
    expect((await fetch(url + '/api/tasks/task-1/stop', { method: 'POST', headers })).status).toBe(200);
    expect(received['x-fauna-ui']).toBeUndefined();
    token = 'rotated';
    expect((await fetch(url + '/api/tasks', { headers })).status).toBe(401);
  });
  it('does not advertise unreachable LAN pairing when bound to loopback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-pair-')); dirs.push(dir);
    const app = express();
    registerMobileRoutes(app, { faunaConfigDir: dir, port: 3030, bindHost: '127.0.0.1' });
    const url = await listen(http.createServer(app));
    const data = await (await fetch(url + '/api/mobile/pair')).json();
    expect(data).toMatchObject({ primaryQr: null, lanAvailable: false, qrImage: null });
  });
  it.each(['0.0.0.0', '192.0.2.4'])('advertises a LAN address only for an explicit listener on %s', async bindHost => {
    const network = vi.spyOn(os, 'networkInterfaces').mockReturnValue({
      en0: [{ address: '192.0.2.4', family: 'IPv4', internal: false }],
    });
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-lan-')); dirs.push(dir);
      const app = express();
      registerMobileRoutes(app, { faunaConfigDir: dir, port: 3030, bindHost });
      const url = await listen(http.createServer(app));
      const data = await (await fetch(url + '/api/mobile/pair')).json();
      expect(data.lanAvailable).toBe(true);
      expect(new URL(data.primaryQr).searchParams.get('host')).toBe('192.0.2.4');
    } finally { network.mockRestore(); }
  });
  it('provides task-specific ready/events and unsubscribes on disconnect', async () => {
    const app = express();
    let publish;
    const unsubscribe = vi.fn();
    const subscribe = vi.fn((id, callback) => { publish = callback; return unsubscribe; });
    registerTaskRoutes(app, { getTask: id => id === 't' ? { id } : null, subscribe });
    const url = await listen(http.createServer(app));
    expect((await fetch(url + '/api/tasks/missing/stream')).status).toBe(404);
    const ac = new AbortController(); streams.push(() => ac.abort());
    const response = await fetch(url + '/api/tasks/t/stream', { signal: ac.signal });
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"event":"ready"');
    publish({ event: 'completed', taskId: 't' });
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('"event":"completed"');
    expect(subscribe).toHaveBeenCalledWith('t', expect.any(Function));
    ac.abort();
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
  });
  it('sends a 15-second heartbeat and clears its timer when the client disconnects', () => {
    vi.useFakeTimers();
    try {
      const routes = new Map(), req = new EventEmitter();
      req.headers = {};
      registerTaskRoutes({
        get: (route, handler) => routes.set(route, handler), post() {}, put() {}, delete() {},
      }, { subscribe: () => () => {} });
      const res = { setHeader() {}, flushHeaders() {}, write: vi.fn() };
      routes.get('/api/tasks/stream')(req, res);
      vi.advanceTimersByTime(14999);
      expect(res.write).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(res.write).toHaveBeenLastCalledWith(': heartbeat\n\n');
      req.emit('close');
      vi.advanceTimersByTime(30000);
      expect(res.write).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});
