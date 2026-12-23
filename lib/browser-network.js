// Electron supports one listener per webRequest event per session. Route
// only attached guests, never the host window or other session traffic.
export function browserRoute(url) {
  // Other segments may be private identifiers, not route names.
  return url.pathname.split('/').slice(0, 9).map(segment =>
    /^(?:|api|v[0-9]|invoices?|service[-_]charges?|charges?|units?|properties|login|create|store|index|edit|show|list|search|update|new|validate|submit|orders?|items?|products?|reports?)$/i.test(segment)
      ? segment : ':segment').join('/');
}

export function createBrowserNetwork({ tracing = false } = {}) {
  const sessions = new WeakSet();
  const guests = new Map();
  const traces = new Map();
  function clearTrace(guest) {
    if (!guest?.trace) return;
    clearTimeout(guest.trace.timer);
    traces.delete(guest.trace.owner);
    delete guest.trace;
  }
  function stop(owner) {
    clearTrace(traces.get(owner));
  }
  function trace(owner, wc, action, cursor = 0) {
    const guest = guests.get(wc.id);
    if (!tracing || guest?.wc !== wc) return { ok: false, code: 'target_unavailable' };
    if (action === 'trace-start') {
      if (guest.trace || traces.has(owner)) return { ok: false, code: 'trace_busy' };
      const timer = setTimeout(() => clearTrace(guest), 30000);
      timer.unref();
      guest.trace = { owner, timer, starts: new Map(), entries: [], sequence: 0, dropped: 0,
        origin: new URL(wc.getURL()).origin, expires: Date.now() + 30000 };
      traces.set(owner, guest);
      return { ok: true, data: { expires: guest.trace.expires } };
    }
    const t = guest.trace;
    if (!t || t.owner !== owner || t.expires <= Date.now()) return { ok: false, code: 'trace_unavailable' };
    if (cursor > t.sequence) return { ok: false, code: 'invalid_cursor' };
    const events = t.entries.filter(e => e.sequence > cursor).slice(0, 12);
    const nextCursor = events.at(-1)?.sequence ?? cursor;
    if (action === 'trace-stop') clearTrace(guest);
    return { ok: true, data: { events, dropped: t.dropped, pending: t.starts.size,
      correlation: events.length > 1 ? 'ambiguous' : events.length ? 'candidate' : 'not_observed' },
      nextCursor, truncated: t.dropped > 0 || nextCursor < t.sequence };
  }
  function started(details) {
    const t = guests.get(details.webContentsId)?.trace;
    if (!t || !['xhr', 'fetch', 'mainFrame'].includes(details.resourceType)) return;
    if (t.starts.size >= 100) { t.dropped++; return; }
    t.starts.set(details.id, { at: Date.now(), actionId: t.actionId });
  }
  function record(details, failed = false) {
    const guest = guests.get(details.webContentsId);
    const t = guest?.trace;
    const start = t?.starts.get(details.id);
    if (start) {
      const { at, actionId } = start;
      t.starts.delete(details.id);
      const url = new URL(details.url);
      const route = url.origin !== t.origin ? '[external]' : browserRoute(url);
      t.entries.push({ sequence: ++t.sequence, requestId: details.id, actionId, at, elapsedMs: Math.max(0, Date.now() - at),
        method: /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(details.method) ? details.method : 'other',
        route, type: details.resourceType, status: details.statusCode > 0 ? details.statusCode : null,
        failed, redirected: !!details.redirectURL, cached: !!details.fromCache });
      if (t.entries.length > 100) { t.entries.shift(); t.dropped++; }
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
    if (tracing) session.webRequest.onSendHeaders(filter, started);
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
  return { attach, read, trace, stop, markAction, ownedGuest, epoch: wc => guests.get(wc.id)?.epoch };
}
