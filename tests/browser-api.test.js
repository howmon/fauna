import { describe, expect, it, vi, afterEach, onTestFinished } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createBrowserNetwork, handleBrowserHar } from '../lib/browser-network.js';
import { createBrowserApi, traceSourceCandidates, validBrowserRead } from '../lib/browser-api.js';

afterEach(() => vi.useRealTimers());

describe('redacted HAR capture', () => {
  it('exports only redacted HAR metadata to the recording owner and distinguishes missing responses', async () => {
    vi.useFakeTimers();
    const { network, hooks, wc, sender, scope } = fixture();
    expect(network.manual({}, wc.id, 'start').ok).toBe(false);
    expect(network.manual(sender, wc.id, 'start').ok).toBe(true);
    expect(network.trace(scope, wc, 'preflight').data.trace).toBe('busy');
    expect(network.trace(scope, wc, 'trace-har').ok).toBe(false);
    const event = { webContentsId: wc.id, id: 1, method: 'POST', resourceType: 'xhr',
      url: 'https://example.org/invoice/CANARY?token=CANARY#CANARY', requestHeaders: { Cookie: 'CANARY' },
      uploadData: [{ bytes: 'CANARY' }], responseHeaders: { 'Set-Cookie': 'CANARY' }, statusLine: 'CANARY' };
    hooks.onSendHeaders(event);
    vi.advanceTimersByTime(42);
    hooks.onResponseStarted(event);
    vi.advanceTimersByTime(8);
    hooks.onCompleted({ ...event, statusCode: 422, responseHeaders: {
      ...event.responseHeaders, 'Content-Type': ['application/problem+json; private=CANARY'],
    } });
    const other = { ...event, id: 2, url: 'https://CANARY.example.org/private' };
    hooks.onSendHeaders(other);
    hooks.onErrorOccurred({ ...other, error: 'CANARY' });
    expect(network.manual({}, wc.id, 'save').ok).toBe(false);
    vi.advanceTimersByTime(600000);
    vi.useRealTimers();
    const data = await saveHar(network, wc, sender);
    expect(data.log.version).toBe('1.2');
    expect(data.log.entries).toHaveLength(2);
    expect(data.log.entries[0]).toMatchObject({ time: 50, timings: { send: 0, wait: 42, receive: 8 },
      request: { method: 'POST', url: 'https://app.invalid/invoice/:segment', headers: [], cookies: [], queryString: [] },
      response: { status: 422, headers: [], cookies: [], content: { mimeType: 'application/problem+json' } } });
    expect(data.log.entries[1]).toMatchObject({ request: { url: 'https://external.invalid/' }, response: { status: 0 }, _failed: true });
    expect(JSON.stringify(data)).not.toMatch(/CANARY|example\.org|postData/);
    expect(network.manual(sender, wc.id, 'save').ok).toBe(false);
  });

  it('pages bounded HARs independently of trace reads, groups outcomes and rejects old cursors', async () => {
    const { network, hooks, wc, sender, call } = fixture();
    async function read(action, args) {
      const { send, result } = call(action, args);
      if (await send('read')) await send('commit');
      return result;
    }
    expect(await read('preflight')).toMatchObject({ data: { trace: 'available', bodies: false } });
    expect((await read('trace-start')).ok).toBe(true);
    expect(network.manual(sender, wc.id, 'save').ok).toBe(false);
    for (let id = 1; id <= 9; id++) {
      const event = { id, webContentsId: wc.id, resourceType: 'xhr', method: 'GET',
        url: 'https://example.org/charges?secret=CANARY', statusCode: id === 1 ? 404 : 200 };
      hooks.onSendHeaders(event);
      hooks.onCompleted(event);
    }
    const first = await read('trace-har');
    expect(first.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(8000);
    expect(JSON.stringify(first)).not.toContain('CANARY');
    const events = await read('trace-read');
    expect(events.data.events).toHaveLength(9);
    expect(await read('trace-summary')).toMatchObject({ data: { candidates: [
      { method: 'GET', route: '/charges', status: 404, count: 1 }, { status: 200, count: 8 },
    ] } });
    const second = await read('trace-har', { cursor: first.nextCursor });
    expect([...first.data.log.entries, ...second.data.log.entries].map(e => e._sequence)).toEqual([1,2,3,4,5,6,7,8,9]);
    await read('trace-stop');
    await read('trace-start');
    expect(await read('trace-har', { cursor: second.nextCursor })).toMatchObject({ code: 'invalid_cursor' });
    await read('trace-stop');
  });
});

async function saveHar(network, wc, sender) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-har-test-'));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'capture.har');
  const result = await handleBrowserHar(network, {}, { showSaveDialog: async () => ({ filePath }) }, { sender }, wc.id, 'save');
  expect(result.ok).toBe(true);
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function fixture(hasSpace) {
  const api = createBrowserApi();
  const network = createBrowserNetwork({ tracing: true, hasSpace });
  onTestFinished(() => network.close());
  const hooks = {};
  const webRequest = {};
  for (const name of ['onSendHeaders', 'onResponseStarted', 'onBeforeRedirect', 'onCompleted', 'onErrorOccurred']) {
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

it('expires individual RPCs but keeps early events after 30 seconds and 100 requests', async () => {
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
  }
  vi.advanceTimersByTime(300000);
  for (let id = 0; id < 104; id++) {
    hooks.onCompleted({ id, webContentsId: 8, resourceType: 'xhr', method: 'GET',
      url: 'https://example.org/invoice/CANARY?key=CANARY', statusCode: id ? 200 : 404 });
  }
  const trace = network.trace(scope, wc, 'trace-read');
  expect(trace.data.dropped).toBe(0);
  expect(trace.data.events[0].status).toBe(404);
  expect(trace.data.events).toHaveLength(12);
  expect(JSON.stringify(trace)).not.toContain('CANARY');
  expect(network.read(sender, 8).requests.map(e => e.status)).toEqual([404]);
  expect(network.trace(scope, wc, 'trace-read', 100).data.events.at(-1).sequence).toBe(104);
  network.stop(scope);
  expect(network.trace(scope, wc, 'trace-read').ok).toBe(false);
});

it('searches across large captures and keeps filters bound to same-origin cursors until abort', async () => {
  const { call, wc, abort, hooks, scope, network } = fixture();
  async function read(action, fields) {
    const { send, result } = call(action, fields);
    if (await send('read')) await send('commit');
    return result;
  }
  await read('trace-start');
  for (let id = 0; id < 1200; id++) {
    const event = { id, webContentsId: 8, resourceType: 'xhr', method: id % 2 ? 'GET' : 'POST',
      url: 'https://example.org/' + (id % 3 ? 'charges' : 'invoice'), statusCode: id % 4 ? 200 : 422 };
    hooks.onSendHeaders(event);
    hooks.onCompleted(event);
  }
  const fields = { traceMethod: 'POST', traceRoute: 'invoice', traceStatus: 422 };
  const first = await read('trace-read', fields);
  expect(first.data.events.map(e => e.sequence)).toEqual(Array.from({ length: 12 }, (_, i) => 12 * i + 1));
  expect((await read('trace-read', { cursor: first.nextCursor, traceStatus: 200 })).code).toBe('invalid_cursor');
  wc.emit('did-navigate', {}, wc.getURL());
  expect((await read('trace-read', { cursor: first.nextCursor })).data.events[0].sequence).toBe(145);
  expect((await read('trace-summary', fields)).data.candidates).toMatchObject([{ count: 100 }]);
  expect((await read('trace-har', fields)).data.log.entries[1]._sequence).toBe(13);
  abort.abort();
  expect(network.trace(scope, wc, 'trace-read').code).toBe('trace_unavailable');
});

it('stops on low disk and streams all previously recorded entries into the HAR', async () => {
  let available = false;
  const { hooks, network, sender, wc } = fixture(() => available);
  expect(network.manual(sender, wc.id, 'start').code).toBe('low_disk_space');
  available = true;
  expect(network.manual(sender, wc.id, 'start').ok).toBe(true);
  for (let id = 0; id < 514; id++) {
    if (id === 512) available = false;
    const event = { id, webContentsId: 8, resourceType: 'xhr', method: 'GET',
      url: 'https://example.org/invoice', statusCode: 200 };
    hooks.onSendHeaders(event);
    hooks.onCompleted(event);
  }
  const saved = await saveHar(network, wc, sender);
  expect(saved.log._stopped).toBe('low_disk_space');
  expect(saved.log.entries).toHaveLength(512);
  expect(saved.log.entries.at(-1)._sequence).toBe(512);
});

it('keeps a failed export frozen for retry, and discards on cancellation', async () => {
  const { hooks, network, sender, wc } = fixture();
  const event = { id: 1, webContentsId: 8, resourceType: 'xhr', method: 'GET',
    url: 'https://example.org/charges', statusCode: 200 };
  network.manual(sender, wc.id, 'start');
  hooks.onSendHeaders(event);
  hooks.onCompleted(event);
  const dialog = { showSaveDialog: async () => { throw Object.assign(new Error('Full'), { code: 'ENOSPC' }); } };
  expect(await handleBrowserHar(network, {}, dialog, { sender }, wc.id, 'save'))
    .toMatchObject({ ok: false, code: 'low_disk_space', retry: true });
  hooks.onSendHeaders(event);
  hooks.onCompleted(event);
  expect((await saveHar(network, wc, sender)).log.entries).toHaveLength(1);
  expect(network.manual(sender, wc.id, 'start').ok).toBe(true);
  const cancel = { showSaveDialog: async () => ({ canceled: true }) };
  expect((await handleBrowserHar(network, {}, cancel, { sender }, wc.id, 'save')).code).toBe('cancelled');
  expect(network.manual(sender, wc.id, 'save').ok).toBe(false);
});

it('retains active recordings and saves, then expires a failed retry exactly 24 hours later', () => {
  vi.useFakeTimers();
  const day = 24 * 60 * 60 * 1000;
  const { network, sender, wc } = fixture();
  sender.send = vi.fn();
  network.manual(sender, wc.id, 'start');
  vi.advanceTimersByTime(2 * day);
  const first = network.manual(sender, wc.id, 'save');
  expect(first.ok).toBe(true);
  first.finish(true);
  vi.advanceTimersByTime(day - 1);
  const retry = network.manual(sender, wc.id, 'save');
  expect(retry.ok).toBe(true);
  vi.advanceTimersByTime(day);
  network.purgeExpired();
  expect(retry.canRetry()).toBe(true);
  retry.finish(true);
  vi.advanceTimersByTime(day - 1);
  expect(retry.canRetry()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(sender.send).toHaveBeenCalledWith('fauna:browser-har-stopped', wc.id, 'expired');
  expect(network.manual(sender, wc.id, 'save').code).toBe('trace_unavailable');
  expect(network.manual(sender, wc.id, 'start').ok).toBe(true);
});

it('purges storage-stopped captures after sleep without expiring a replacement recording', () => {
  vi.useFakeTimers();
  let available = true;
  const { network, wc, hooks, scope } = fixture(() => available);
  network.trace(scope, wc, 'trace-start');
  const event = { id: 1, webContentsId: wc.id, resourceType: 'xhr', method: 'GET',
    url: 'https://example.org/invoice', statusCode: 200 };
  available = false;
  hooks.onSendHeaders(event);
  hooks.onCompleted(event);
  expect(network.trace(scope, wc, 'trace-read').data.stopped).toBe('low_disk_space');
  vi.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
  network.purgeExpired();
  expect(network.trace(scope, wc, 'trace-read').code).toBe('trace_unavailable');
  available = true;
  expect(network.trace(scope, wc, 'trace-start').ok).toBe(true);
  vi.advanceTimersByTime(25 * 60 * 60 * 1000);
  expect(network.trace(scope, wc, 'trace-read').ok).toBe(true);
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
