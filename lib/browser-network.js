import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createTraceStore, hasTraceSpace } from './browser-trace-store.js';

const INACTIVE_CAPTURE_MS = 24 * 60 * 60 * 1000;

export function browserRoute(url) {
  // Other segments may be private identifiers, not route names.
  return url.pathname.split('/').slice(0, 9).map(segment =>
    /^(?:|api|v[0-9]|invoices?|service[-_]charges?|charges?|units?|properties|login|create|store|index|edit|show|list|search|update|new|validate|submit|orders?|items?|products?|reports?)$/i.test(segment)
      ? segment : ':segment').join('/');
}

function responseType(headers) {
  const key = Object.keys(headers || {}).find(name => name.toLowerCase() === 'content-type');
  const type = headers?.[key]?.[0]?.split(';', 1)[0].trim().toLowerCase();
  return ['application/json', 'application/problem+json', 'text/plain', 'text/html', 'application/xml'].includes(type)
    ? type : '';
}

function harEntry(event) {
  const external = event.route === '[external]';
  const wait = Math.min(event.elapsedMs, event.waitMs ?? event.elapsedMs);
  return {
    startedDateTime: new Date(event.at).toISOString(), time: event.elapsedMs,
    request: {
      method: event.method, url: external ? 'https://external.invalid/' : 'https://app.invalid' + event.route,
      httpVersion: '', cookies: [], headers: [], queryString: [], headersSize: -1, bodySize: -1,
    },
    response: {
      status: event.status ?? 0, statusText: '', httpVersion: '', cookies: [], headers: [],
      content: { size: -1, mimeType: event.mimeType }, redirectURL: '', headersSize: -1, bodySize: -1,
    },
    cache: {}, timings: { send: 0, wait, receive: event.elapsedMs - wait },
    _sequence: event.sequence, _route: event.route, _type: event.type, _failed: event.failed, _redirected: event.redirected,
    _cached: event.cached, _action: event.actionId, _timingEstimated: event.waitMs == null,
  };
}

function archive(t, events) {
  return { log: {
    version: '1.2', creator: { name: 'Fauna', version: '1' },
    comment: 'Redacted metadata only. Synthetic origins. Timing begins at send headers.',
    _dropped: t.dropped, _pending: t.starts.size, _stopped: t.stopped, entries: events.map(harEntry),
  } };
}

async function* streamHar(t, directory) {
  const metadata = archive(t, []).log;
  delete metadata.entries;
  yield `{"log":{${JSON.stringify(metadata).slice(1, -1)},"entries":[`;
  let cursor = 0;
  while (cursor < t.sequence) {
    if (!hasTraceSpace(directory)) throw Object.assign(new Error('Low disk space'), { code: 'ENOSPC' });
    const events = t.store.read(cursor, 128);
    if (!events.length) throw new Error('Incomplete trace');
    yield (cursor ? ',' : '') + events.map(event => JSON.stringify(harEntry(event))).join(',');
    cursor = events.at(-1).sequence;
  }
  yield ']}}';
}

export async function handleBrowserHar(network, win, dialog, event, id, action) {
  if (!win || event.senderFrame !== event.sender.mainFrame) return { ok: false, code: 'target_unavailable' };
  const result = network.manual(event.sender, id, action);
  if (!result.ok || action !== 'save') return result;
  const t = result.capture;
  let temporary;
  let retry = false;
  try {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Save redacted network capture', defaultPath: 'fauna-network.har',
      filters: [{ name: 'HTTP Archive', extensions: ['har'] }],
    });
    if (canceled) return { ok: false, code: 'cancelled' };
    const directory = path.dirname(filePath);
    temporary = path.join(directory, `.fauna-${randomUUID()}.tmp`);
    await pipeline(streamHar(t, directory), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    await rename(temporary, filePath);
    temporary = null;
    return { ok: true, count: t.sequence, dropped: t.dropped, pending: t.starts.size, stopped: t.stopped };
  } catch (error) {
    console.warn('[browser-har] Save failed:', error.code || error.name);
    retry = result.canRetry();
    return { ok: false, retry, code: error.code === 'ENOSPC' ? 'low_disk_space' : 'save_failed' };
  } finally {
    result.finish(retry);
    if (temporary) await rm(temporary, { force: true }).catch(error => {
      console.warn('[browser-har] Temporary file cleanup failed:', error.code);
    });
  }
}

// Electron supports one listener per webRequest event per session. Route
// only attached guests, never the host window or other session traffic.
export function createBrowserNetwork({ tracing = false, hasSpace = hasTraceSpace } = {}) {
  const sessions = new WeakSet();
  const guests = new Map();
  const traces = new Map();
  function clearTrace(guest) {
    if (!guest?.trace) return;
    const t = guest.trace;
    clearTimeout(t.cleanupTimer);
    traces.delete(t.owner);
    delete guest.trace;
    t.store.close();
  }
  function purgeExpired() {
    const now = Date.now();
    for (const guest of traces.values()) {
      const t = guest.trace;
      if (t.saving || !t.cleanupAt || now < t.cleanupAt) continue;
      clearTrace(guest);
      if (t.owner === guest.wc && !guest.owner.isDestroyed?.()) {
        guest.owner.send?.('fauna:browser-har-stopped', guest.wc.id, 'expired');
      }
    }
  }
  function retainForRetry(t) {
    clearTimeout(t.cleanupTimer);
    t.cleanupAt = Date.now() + INACTIVE_CAPTURE_MS;
    t.cleanupTimer = setTimeout(purgeExpired, INACTIVE_CAPTURE_MS);
    t.cleanupTimer.unref();
  }
  function stop(owner) {
    clearTrace(traces.get(owner));
  }
  function trace(owner, wc, action, cursor = 0, filter) {
    purgeExpired();
    const guest = guests.get(wc.id);
    if (!tracing || guest?.wc !== wc || wc.isDestroyed()) return { ok: false, code: 'target_unavailable' };
    if (!/^https?:\/\//i.test(wc.getURL())) return { ok: false, code: 'unsupported_target' };
    if (action === 'preflight') {
      return { ok: true, data: { route: browserRoute(new URL(wc.getURL())),
        trace: guest.trace ? (guest.trace.owner === owner ? guest.trace.stopped || 'active' : 'busy') : 'available',
        storage: 'temporary', har: 'redacted', bodies: false } };
    }
    if (action === 'trace-start') {
      if (guest.trace || traces.has(owner)) return { ok: false, code: 'trace_busy' };
      try {
        if (!hasSpace()) return { ok: false, code: 'low_disk_space' };
        guest.trace = { owner, starts: new Map(), sequence: 0, dropped: 0,
          origin: new URL(wc.getURL()).origin, store: createTraceStore() };
      } catch (error) {
        console.warn('[browser-trace] Storage unavailable:', error.code || error.name);
        return { ok: false, code: 'storage_unavailable' };
      }
      traces.set(owner, guest);
      return { ok: true, data: { storage: 'temporary' } };
    }
    const t = guest.trace;
    if (!t || t.owner !== owner) return { ok: false, code: 'trace_unavailable' };
    if (new URL(wc.getURL()).origin !== t.origin) {
      clearTrace(guest);
      return { ok: false, code: 'target_changed' };
    }
    if (cursor > t.sequence) return { ok: false, code: 'invalid_cursor' };
    if (action === 'trace-har') {
      const entries = t.store.read(cursor, 7, filter);
      const nextCursor = entries.length > 6 ? entries[5].sequence : t.sequence;
      return { ok: true, data: archive(t, entries.slice(0, 6)), nextCursor, truncated: t.dropped > 0 || entries.length > 6 };
    }
    if (action === 'trace-summary') {
      if (!cursor) t.summaryEnd = t.sequence;
      const groups = t.store.groups(t.summaryEnd, cursor, filter);
      return { ok: true, data: { candidates: groups.slice(0, 16), pending: t.starts.size, dropped: t.dropped, stopped: t.stopped },
        nextCursor: groups.length > 16 ? cursor + 16 : null, truncated: t.dropped > 0 || groups.length > 16 };
    }
    if (action !== 'trace-read' && action !== 'trace-stop') return { ok: false, code: 'invalid_browser_action' };
    const rows = t.store.read(cursor, 13, filter);
    const events = rows.slice(0, 12);
    const nextCursor = rows.length > 12 ? events.at(-1).sequence : t.sequence;
    if (action === 'trace-stop') clearTrace(guest);
    return { ok: true, data: { events, dropped: t.dropped, pending: t.starts.size, stopped: t.stopped,
      correlation: events.length > 1 ? 'ambiguous' : events.length ? 'candidate' : 'not_observed' },
      nextCursor, truncated: t.dropped > 0 || rows.length > 12 };
  }
  // A toolbar recording belongs to its WebContents, never to an agent run.
  function manual(owner, id, action) {
    const wc = ownedGuest(owner, id);
    if (!wc) return { ok: false, code: 'target_unavailable' };
    if (action === 'start') return trace(wc, wc, 'trace-start');
    if (action !== 'save') return { ok: false, code: 'invalid_browser_action' };
    purgeExpired();
    const guest = guests.get(id);
    const t = guest.trace;
    if (!t || t.owner !== wc || t.saving) return { ok: false, code: 'trace_unavailable' };
    if (wc.isDestroyed() || !URL.canParse(wc.getURL()) || new URL(wc.getURL()).origin !== t.origin) {
      clearTrace(guest);
      return { ok: false, code: 'target_changed' };
    }
    t.frozen = true;
    t.saving = true;
    clearTimeout(t.cleanupTimer);
    return {
      ok: true, capture: t,
      canRetry: () => guest.trace === t,
      finish(retry) {
        t.saving = false;
        if (guest.trace !== t) return;
        if (retry) retainForRetry(t);
        else clearTrace(guest);
      },
    };
  }
  function started(details) {
    const t = guests.get(details.webContentsId)?.trace;
    if (!t || t.stopped || t.frozen || !['xhr', 'fetch', 'mainFrame'].includes(details.resourceType)) return;
    t.starts.set(details.id, { at: Date.now(), actionId: t.actionId });
  }
  function record(details, failed = false) {
    const guest = guests.get(details.webContentsId);
    const t = guest?.trace;
    const start = t?.starts.get(details.id);
    if (start && !t.frozen) {
      const { at, actionId, waitMs } = start;
      t.starts.delete(details.id);
      const url = new URL(details.url);
      const route = url.origin !== t.origin ? '[external]' : browserRoute(url);
      const event = { sequence: t.sequence + 1, requestId: details.id, actionId, at, waitMs, elapsedMs: Math.max(0, Date.now() - at),
        method: /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(details.method) ? details.method : 'other',
        route, type: details.resourceType, mimeType: responseType(details.responseHeaders),
        status: details.statusCode > 0 ? details.statusCode : null,
        failed, redirected: !!details.redirectURL, cached: !!details.fromCache };
      try {
        if (t.sequence % 128 === 0 && !hasSpace()) t.stopped = 'low_disk_space';
        else {
          t.store.append(event);
          t.sequence++;
        }
      } catch (error) {
        t.stopped = 'storage_error';
        console.warn('[browser-trace] Recording stopped:', error.code || error.name);
      }
      if (t.stopped) {
        t.dropped += 1 + t.starts.size;
        t.starts.clear();
        retainForRetry(t);
        if (t.owner === guest.wc) guest.owner.send?.('fauna:browser-har-stopped', guest.wc.id);
      }
    }
    // Electron can supply a nonempty error string even on successful completions.
    if (!guest || (!failed && !(details.statusCode >= 300 && details.statusCode !== 304))) return;
    const url = new URL(details.url);
    const entry = {
      at: Date.now(), method: details.method, type: details.resourceType,
      url: (url.origin + url.pathname).slice(0, 280),
      status: details.statusCode > 0 ? details.statusCode : null,
    };
    if (failed) entry.error = /^net::ERR_[A-Z_]+$/.test(details.error) ? details.error : 'network_error';
    if (details.redirectURL) entry.signIn = /\/(?:login|sign-?in)(?:[/?#]|$)/i.test(details.redirectURL);
    guest.requests.push(entry);
    if (guest.requests.length > 50) guest.requests.shift();
  }
  function attach(owner, wc) {
    const { id, session } = wc;
    const guest = { owner, wc, requests: [], epoch: 0 };
    guests.set(id, guest);
    wc.once('destroyed', () => { clearTrace(guest); guests.delete(id); });
    if (tracing) {
      wc.on('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
        if (mainFrame !== false) guest.epoch++;
      });
      wc.on('did-navigate-in-page', (_event, _url, mainFrame) => {
        if (mainFrame !== false) guest.epoch++;
      });
      wc.on('did-navigate', (_, url) => {
        guest.epoch++;
        if (guest.trace && (!URL.canParse(url) || new URL(url).origin !== guest.trace.origin)) clearTrace(guest);
      });
      wc.on('render-process-gone', () => clearTrace(guest));
    }
    if (sessions.has(session)) return;
    sessions.add(session);
    const filter = { urls: ['http://*/*', 'https://*/*'] };
    if (tracing) {
      session.webRequest.onSendHeaders(filter, started);
      session.webRequest.onResponseStarted(filter, details => {
        const start = guests.get(details.webContentsId)?.trace?.starts.get(details.id);
        if (start) start.waitMs = Math.max(0, Date.now() - start.at);
      });
    }
    session.webRequest.onBeforeRedirect(filter, record);
    session.webRequest.onCompleted(filter, record);
    session.webRequest.onErrorOccurred(filter, details => record(details, true));
  }
  function read(owner, id) {
    const guest = guests.get(id);
    if (!guest || guest.owner !== owner) return { ok: false, code: 'target_unavailable', error: 'Browser tab unavailable' };
    return { ok: true, requests: guest.requests.slice(-15), truncated: guest.requests.length > 15 };
  }
  function ownedGuest(owner, id) {
    const guest = guests.get(id);
    return guest && guest.owner === owner ? guest.wc : null;
  }
  function markAction(scope, actionId) {
    const t = traces.get(scope)?.trace;
    if (t) t.actionId = actionId;
  }
  function close() {
    for (const guest of traces.values()) clearTrace(guest);
  }
  return { attach, read, trace, manual, stop, close, purgeExpired, markAction, ownedGuest, epoch: wc => guests.get(wc.id)?.epoch };
}
