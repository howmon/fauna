export function loadWindowWhenReady(win, url, { onDiagnostic, onFailure }) {
  const contents = win.webContents;
  const windowId = win.id;
  const started = Date.now();
  let shown = false;
  let failed = false;
  let completed = false;
  let attempt = 0;
  let retrying = false;
  let currentUrl = url;
  let fallbackUrl = null;
  try {
    const parsed = new URL(url);
    currentUrl = parsed.href;
    if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') {
      parsed.hostname = '127.0.0.1';
      fallbackUrl = parsed.href;
    }
  } catch {
    // Let loadURL report an invalid URL through the normal failure path.
  }
  const record = (event, details = {}) =>
    onDiagnostic(event, { windowId, elapsedMs: Date.now() - started, ...details });
  const onDomReady = () => record('window-dom-ready');
  const slowTimer = setTimeout(() => record('window-load-slow'), 15000);
  slowTimer.unref?.();

  const show = () => {
    if (shown || failed || retrying || win.isDestroyed()) return;
    shown = true;
    clearTimeout(slowTimer);
    record('window-shown');
    win.show();
    win.focus();
  };
  const cleanup = () => {
    clearTimeout(slowTimer);
    contents.off('did-fail-load', onLoadFailure);
    contents.off('dom-ready', onDomReady);
    win.off('ready-to-show', show);
    win.off('closed', cleanup);
  };
  const fail = (code, message, failedAttempt) => {
    if (failedAttempt !== attempt || completed || failed || win.isDestroyed()) return;
    if (code === -3 || code === 'ERR_ABORTED') {
      record('window-load-aborted');
      return;
    }
    const networkFailure = [-2, -102, -105, -109, -118,
      'ERR_FAILED', 'ERR_CONNECTION_REFUSED', 'ERR_NAME_NOT_RESOLVED',
      'ERR_ADDRESS_UNREACHABLE', 'ERR_CONNECTION_TIMED_OUT'].includes(code);
    if (attempt === 1 && fallbackUrl && networkFailure) {
      retrying = true;
      record('window-load-retry', { code, message, url: currentUrl, nextUrl: fallbackUrl });
      navigate(fallbackUrl);
      return;
    }
    failed = true;
    cleanup();
    record('window-load-failed', { code, message, url: currentUrl, attempt });
    onFailure({ code, message });
  };
  const onLoadFailure = (_event, code, message, failedUrl, isMainFrame) => {
    if (isMainFrame && (!failedUrl || failedUrl === currentUrl)) fail(code, message, attempt);
  };
  const navigate = targetUrl => {
    if (win.isDestroyed()) return;
    currentUrl = targetUrl;
    const loadAttempt = ++attempt;
    record('window-load-started', { url: currentUrl, attempt });
    try {
      Promise.resolve(win.loadURL(currentUrl)).then(() => {
        if (loadAttempt !== attempt || failed || win.isDestroyed()) return;
        completed = true;
        retrying = false;
        cleanup();
        record('window-load-finished', { url: currentUrl, attempt });
        // Some platforms delay ready-to-show; a successful navigation is also safe.
        show();
      }).catch(error => fail(error.errno ?? error.code, error.message, loadAttempt));
    } catch (error) {
      fail(error.errno ?? error.code, error.message, loadAttempt);
    }
  };

  win.once('ready-to-show', show);
  win.once('closed', cleanup);
  contents.once('dom-ready', onDomReady);
  contents.on('did-fail-load', onLoadFailure);
  navigate(currentUrl);
}

export function classifyWindowNavigation(url, port) {
  let target;
  try {
    target = new URL(url);
  } catch {
    return 'block';
  }
  if ([`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(target.origin)) {
    return ['/', '/index.html'].includes(target.pathname) ? 'allow' : 'block';
  }
  return ['http:', 'https:'].includes(target.protocol) ? 'external' : 'block';
}
