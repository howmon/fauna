// Electron supports one listener per webRequest event per session. Route
// only attached guests, never the host window or other session traffic.
export function createBrowserNetwork() {
  const sessions = new WeakSet();
  const guests = new Map();
  function record(details, failed = false) {
    const guest = guests.get(details.webContentsId);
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
    guests.set(id, { owner, requests: [] });
    wc.once('destroyed', () => guests.delete(id));
    if (sessions.has(session)) return;
    sessions.add(session);
    const filter = { urls: ['http://*/*', 'https://*/*'] };
    session.webRequest.onBeforeRedirect(filter, record);
    session.webRequest.onCompleted(filter, record);
    session.webRequest.onErrorOccurred(filter, details => record(details, true));
  }
  function read(owner, id) {
    const guest = guests.get(id);
    if (!guest || guest.owner !== owner) return { ok: false, code: 'target_unavailable', error: 'Browser tab unavailable' };
    return { ok: true, requests: guest.requests.slice(-15), truncated: guest.requests.length > 15 };
  }
  return { attach, read };
}
