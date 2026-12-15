import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyWindowNavigation, loadWindowWhenReady } from '../lib/window-startup.js';

describe('window startup readiness', () => {
  let win, resolveLoad, rejectLoad, onDiagnostic, onFailure;
  const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
  beforeEach(() => {
    vi.useFakeTimers();
    win = new EventEmitter();
    win.id = 1;
    win.webContents = new EventEmitter();
    win.isDestroyed = vi.fn(() => false);
    win.show = vi.fn();
    win.focus = vi.fn();
    win.loadURL = vi.fn(() => new Promise((resolve, reject) => {
      resolveLoad = resolve;
      rejectLoad = reject;
    }));
    onDiagnostic = vi.fn();
    onFailure = vi.fn();
  });
  afterEach(() => { vi.useRealTimers(); });
  const start = (url = 'http://127.0.0.1:3737/') =>
    loadWindowWhenReady(win, url, { onDiagnostic, onFailure });

  it('does not force-show an unpainted window after four seconds or a slow renderer launch', async () => {
    start();
    vi.advanceTimersByTime(20000);
    expect(win.show).not.toHaveBeenCalled();
    expect(onDiagnostic).toHaveBeenCalledWith('window-load-slow', expect.anything());
    win.emit('ready-to-show');
    expect(win.show).toHaveBeenCalledOnce();
    resolveLoad();
    await flush();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
  });

  it('shows successfully loaded content when ready-to-show is delayed', async () => {
    start();
    resolveLoad();
    await flush();
    expect(win.show).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('surfaces a main-frame failure once and never shows the failed page as ready', async () => {
    start();
    win.webContents.emit('did-fail-load', {}, -102, 'Connection refused', '', true);
    rejectLoad(Object.assign(new Error('Connection refused'), { errno: -102 }));
    await flush();
    win.emit('ready-to-show');
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ code: -102, message: 'Connection refused' });
    expect(win.show).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles a navigation rejection even without did-fail-load', async () => {
    start();
    rejectLoad(Object.assign(new Error('Renderer unavailable'), { code: 'ERR_FAILED' }));
    await flush();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ code: 'ERR_FAILED', message: 'Renderer unavailable' });
    expect(win.show).not.toHaveBeenCalled();
  });

  it('does not treat a subframe failure or an aborted navigation as a main-window failure', async () => {
    start();
    win.webContents.emit('did-fail-load', {}, -102, 'Subframe refused', '', false);
    win.webContents.emit('did-fail-load', {}, -3, 'Aborted', '', true);
    win.emit('ready-to-show');
    resolveLoad();
    await flush();
    expect(win.show).toHaveBeenCalledOnce();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('does not show a window closed while navigation was pending', async () => {
    start();
    win.isDestroyed.mockReturnValue(true);
    win.emit('closed');
    resolveLoad();
    await flush();
    expect(win.show).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['pending', 'loaded', 'failed'])('cleans up a %s window without accessing destroyed Electron getters', async phase => {
    start();
    const contents = win.webContents;
    if (phase === 'loaded') resolveLoad();
    if (phase === 'failed') rejectLoad(Object.assign(new Error('Load failed'), { code: 'ERR_FAILED' }));
    await flush();
    win.isDestroyed.mockReturnValue(true);
    for (const property of ['webContents', 'id']) {
      Object.defineProperty(win, property, { get() { throw new Error('Object has been destroyed'); } });
    }
    expect(() => win.emit('closed')).not.toThrow();
    contents.emit('dom-ready');
    contents.emit('did-fail-load', {}, -102, 'Late failure', '', true);
    if (phase === 'pending') resolveLoad();
    await flush();
    expect(vi.getTimerCount()).toBe(0);
    expect(contents.listenerCount('dom-ready')).toBe(0);
    expect(contents.listenerCount('did-fail-load')).toBe(0);
    expect(win.listenerCount('ready-to-show')).toBe(0);
    expect(win.listenerCount('closed')).toBe(0);
  });

  it('retries a failed localhost navigation through IPv4 with its restored window context', async () => {
    const url = 'http://localhost:3737?conv=conversation-1&project=project-1&restored=1';
    const canonical = 'http://localhost:3737/?conv=conversation-1&project=project-1&restored=1';
    const fallback = canonical.replace('localhost', '127.0.0.1');
    start(url);
    const rejectFirst = rejectLoad;
    win.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', canonical, true);
    expect(win.loadURL.mock.calls).toEqual([[canonical], [fallback]]);
    rejectFirst(Object.assign(new Error('Initial navigation failed'), { errno: -2 }));
    await flush();
    win.emit('ready-to-show');
    expect(win.show).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
    resolveLoad();
    await flush();
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.focus).toHaveBeenCalledOnce();
    expect(onDiagnostic).toHaveBeenCalledWith('window-load-retry', expect.objectContaining({ nextUrl: fallback }));
    expect(onFailure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('main-window navigation boundary', () => {
    it.each([
      'http://localhost:3737/',
      'http://127.0.0.1:3737/index.html?conv=1&project=2#messages',
    ])('allows the app document and its context: %s', url => {
      expect(classifyWindowNavigation(url, 3737)).toBe('allow');
    });

    it.each([
      'http://localhost:3737/Users/example/Life%20Insight/ROADMAP.md',
      'http://127.0.0.1:3737/api/read-file',
      'file:///Users/example/ROADMAP.md',
      'about:blank', 'javascript:alert(1)', 'not a URL',
    ])('never replaces the app with a file, endpoint or invalid document: %s', url => {
      expect(classifyWindowNavigation(url, 3737)).toBe('block');
    });

    it('still sends ordinary external links to the browser', () => {
      expect(classifyWindowNavigation('https://example.test/guide', 3737)).toBe('external');
      expect(classifyWindowNavigation('http://localhost:3000/', 3737)).toBe('external');
    });
  });

  it('reports a persistent startup failure once after the single IPv4 retry', async () => {
    start('http://localhost:3737/');
    rejectLoad(Object.assign(new Error('Localhost failed'), { errno: -2 }));
    await flush();
    const rejectFallback = rejectLoad;
    win.webContents.emit('did-fail-load', {}, -102, 'Connection refused', 'http://127.0.0.1:3737/', true);
    rejectFallback(Object.assign(new Error('Connection refused'), { errno: -102 }));
    await flush();
    expect(win.loadURL).toHaveBeenCalledTimes(2);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({ code: -102, message: 'Connection refused' });
    expect(win.show).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { url: 'http://localhost:3737/', code: -138 },
    { url: 'https://remote.example.test/', code: -2 },
  ])('does not retry security failures or remote navigations: $url ($code)', async ({ url, code }) => {
    start(url);
    rejectLoad(Object.assign(new Error('Navigation failed'), { errno: code }));
    await flush();
    expect(win.loadURL).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledOnce();
  });

  it('ignores a stale failed navigation and later page failures after startup succeeds', async () => {
    start('http://localhost:3737/');
    rejectLoad(Object.assign(new Error('Localhost failed'), { errno: -2 }));
    await flush();
    win.webContents.emit('did-fail-load', {}, -2, 'Old navigation failed', 'http://localhost:3737/', true);
    expect(onFailure).not.toHaveBeenCalled();
    resolveLoad();
    await flush();
    win.webContents.emit('did-fail-load', {}, -102, 'Unrelated later navigation failed', 'http://127.0.0.1:3737/', true);
    expect(onFailure).not.toHaveBeenCalled();
    expect(win.show).toHaveBeenCalledOnce();
  });
});
