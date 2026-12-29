// Serialized by chrome.scripting into the top frame's isolated world.
export function paintActivity(duration) {
  const previous = window.__faunaActivity;
  if (previous) clearTimeout(previous.timer);
  if (!duration) {
    previous?.host.remove();
    delete window.__faunaActivity;
    return;
  }

  let host = previous?.host;
  if (!host?.isConnected) {
    host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = `all: initial !important; position: fixed !important; inset: 0 !important;
      pointer-events: none !important; z-index: 2147483647 !important; overflow: hidden !important;`;
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .frame {
        position: absolute; inset: 0; pointer-events: none;
        mask: linear-gradient(to bottom, #000 2px, #0004 3px, transparent 32px),
              linear-gradient(to top, #000 2px, #0004 3px, transparent 32px),
              linear-gradient(to left, #000 2px, #0004 3px, transparent 32px),
              linear-gradient(to right, #000 2px, #0004 3px, transparent 32px);
      }
      .frame::before {
        content: ''; position: absolute; inset: -50vmax;
        background: conic-gradient(oklch(0.53 0.16 155 / 90%), oklch(0.53 0.16 155 / 22%),
          #2ecc71, oklch(0.53 0.16 155 / 22%), oklch(0.53 0.16 155 / 90%));
      }
      @keyframes spin { to { transform: rotate(1turn); } }
      @media (prefers-reduced-motion: no-preference) {
        .frame::before { animation: spin 3.2s linear infinite; }
      }
      @media print { .frame { display: none; } }
    `;
    const frame = document.createElement('div');
    frame.className = 'frame';
    shadow.append(style, frame);
    document.documentElement.appendChild(host);
  }
  // Clean up even if the worker is suspended, reloaded or disconnected.
  const timer = setTimeout(() => {
    host.remove();
    delete window.__faunaActivity;
  }, duration);
  window.__faunaActivity = { host, timer };
}

export function createActivityOverlay(inject) {
  let current = null;
  const captures = new Map();

  function paint(tabId, duration) {
    return inject(tabId, paintActivity, [duration]).catch(error => {
      // Browser-owned pages and closing tabs cannot accept injection.
      console.debug('[Fauna] Activity overlay unavailable:', error.message);
    });
  }

  function clear() {
    if (current) void paint(current.tabId, 0);
    current = null;
  }

  function refresh(tabId) {
    if (current?.tabId !== tabId || captures.has(tabId)) return;
    const remaining = current.until - Date.now();
    if (remaining > 0) void paint(tabId, remaining);
    else current = null;
  }

  function show(tabId, duration) {
    if (tabId == null) return;
    if (current?.tabId !== tabId) clear();
    current = { tabId, until: Date.now() + duration };
    refresh(tabId);
    return current;
  }

  function start(tabId) {
    const work = show(tabId, 60000);
    return () => {
      if (current === work) show(tabId, 5000);
    };
  }

  async function capture(tabId, take) {
    if (tabId == null) return take();
    captures.set(tabId, (captures.get(tabId) || 0) + 1);
    try {
      await paint(tabId, 0);
      return await take();
    } finally {
      const count = captures.get(tabId) - 1;
      if (count) captures.set(tabId, count);
      else captures.delete(tabId);
      refresh(tabId);
    }
  }

  return { start, clear, refresh, capture, pulse: tabId => show(tabId, 5000) };
}
