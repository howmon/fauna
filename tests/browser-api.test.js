import { expect, it, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { createBrowserNetwork } from '../lib/browser-network.js';
import { createBrowserApi, traceSourceCandidates, validBrowserRead } from '../lib/browser-api.js';

afterEach(() => vi.useRealTimers());

function fixture() {
  const api = createBrowserApi();
  const network = createBrowserNetwork({ tracing: true });
  const hooks = {};
  const webRequest = {};
  for (const name of ['onSendHeaders', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']) {
    webRequest[name] = (_, handler) => { hooks[name] = handler; };
  }
  const wc = Object.assign(new EventEmitter(), { id: 8, session: { webRequest },
    isDestroyed: () => false, getURL: () => 'https://example.org/invoice' });
  const sender = {};
  network.attach(sender, wc);
  const owner = { projectId: 'p', conversationId: 'c', runId: 'r', turnId: 't' };
  const scope = { ...owner, allowed: () => true };
  const abort = new AbortController();
  function call(action, fields = {}) {
    let ticket;
    const result = api.request(scope, { action, target: 'internal', ...fields }, t => { ticket = t; }, abort.signal);
    const send = (phase, extra, from = sender) => api.receive(from, network, {
      ...owner, ...ticket, guestId: wc.id, tabId: 'tab', phase, ...extra,
    });
    return { result, send };
  }
  return { call, network, api, wc, scope, abort, hooks, sender };
}

it('rejects wrong owners, duplicate phases, stale documents and late responses', async () => {
  const { call, wc, abort } = fixture();
  const { send, result } = call('trace-start');
  for (const wrong of [{ version: 2 }, { runId: 'other' }, { turnId: 'other' }, { projectId: 'other' },
    { conversationId: 'other' }, { guestId: 9 }]) expect(await send('read', wrong)).toBe(false);
  expect(await send('read', {}, {})).toBe(false);
  expect(await send('read')).toBe(true);
  expect(await send('read')).toBe(false);
  wc.emit('did-navigate-in-page', {}, wc.getURL(), true);
  expect(await send('commit')).toBe(false);
  expect(await result).toMatchObject({ code: 'target_changed' });
  const next = call('trace-start');
  expect(await next.send('read')).toBe(true);
  expect(await next.send('commit', { tabId: 'different' })).toBe(false);
  expect(await next.send('commit', { result: { ok: true } })).toBe(false);
  expect(await next.send('commit')).toBe(true);
  expect(await next.send('commit')).toBe(false);
  const cancelled = call('trace-read');
  abort.abort();
  expect(await cancelled.send('read')).toBe(false);
  expect(await cancelled.result).toMatchObject({ code: 'cancelled' });
});

it('rechecks permission on commit and does not keep a denied trace alive', async () => {
  const { call, scope, network, wc } = fixture();
  const read = call('trace-start');
  expect(await read.send('read')).toBe(true);
  scope.allowed = () => false;
  expect(await read.send('commit')).toBe(false);
  expect(await read.result).toMatchObject({ ok: false, code: 'permission_denied' });
  expect(network.trace(scope, wc, 'trace-read').ok).toBe(false);
});

it('expires unsettled reads and caps trace data without evicting legacy errors', async () => {
  vi.useFakeTimers();
  const { call, hooks, scope, network, wc, sender } = fixture();
  const expired = call('describe');
  vi.advanceTimersByTime(15000);
  expect(await expired.result).toMatchObject({ code: 'browser_timeout' });
  expect(await expired.send('read')).toBe(false);
  expect(network.trace(scope, wc, 'trace-start').ok).toBe(true);
  for (let id = 0; id < 104; id++) {
    const event = { id, webContentsId: 8, resourceType: 'xhr', method: 'GET',
      url: 'https://example.org/invoice/CANARY?key=CANARY', statusCode: id ? 200 : 404 };
    hooks.onSendHeaders(event);
    hooks.onCompleted(event);
  }
  const trace = network.trace(scope, wc, 'trace-read');
  expect(trace.data.dropped).toBe(4);
  expect(trace.data.events).toHaveLength(12);
  expect(JSON.stringify(trace)).not.toContain('CANARY');
  expect(network.read(sender, 8).requests.map(e => e.status)).toEqual([404]);
  vi.advanceTimersByTime(30000);
  expect(network.trace(scope, wc, 'trace-read').ok).toBe(false);
});

it('rejects destination overrides and only links compatible source candidates', () => {
  for (const extra of [{ url: '/' }, { headers: {} }, { method: 'POST' }, { target: 'extension' }, { script: '1' }]) {
    expect(validBrowserRead({ action: 'describe', target: 'internal', ...extra })).toBe(false);
  }
  const events = [{ method: 'POST', route: '/invoice', status: 422, observationId: 'obs' }];
  const matches = ['app.get("/invoice")', 'app.post("/invoice")', 'app.post("/invoices")']
    .map((text, i) => ({ text, path: 'routes.js', line: i + 1 }));
  expect(traceSourceCandidates(events, matches)).toEqual([expect.objectContaining({ observationId: 'obs', line: 2 })]);
});
