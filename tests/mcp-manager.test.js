import fs from 'node:fs';
import vm from 'node:vm';
import { expect, it, vi } from 'vitest';

function runtimeManager(startError) {
  const lines = [];
  const elements = new Map([
    ['mcp-auth-log', { appendChild: line => lines.push(line), querySelector: () => null }],
  ]);
  const hint = { textContent: '' };
  const streams = [];
  const fetch = vi.fn(async url => {
    if (url === '/api/custom-mcp-servers') return Response.json([
      { id: 'music', name: 'Music', transport: 'http', url: 'https://music.example.test/mcp' },
      { id: 'other', name: 'Other', transport: 'http', url: 'https://other.example.test/mcp' },
    ]);
    if (url === '/api/custom-mcp-servers/music/stop') return Response.json({ ok: true });
    if (url === '/api/custom-mcp-servers/music/start') return startError
      ? Response.json({ error: startError }, { status: 500 }) : Response.json({ ok: true });
    if (url === '/api/custom-mcp-servers/music/oauth/status') return Response.json({ authorized: true, requiresAuth: true });
    if (url === '/api/open-url') return Response.json({ ok: true });
    throw new Error('Unexpected request: ' + url);
  });
  const context = {
    fetch, alert: vi.fn(), setTimeout: vi.fn(),
    document: {
      getElementById: id => elements.get(id),
      querySelector: () => hint,
      createElement: () => ({ innerHTML: '', remove() { elements.delete(this.id); } }),
      body: { appendChild: el => elements.set(el.id, el) },
    },
    EventSource: class {
      constructor(url) { this.url = url; this.close = vi.fn(); streams.push(this); }
    },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/mcp-manager.js', import.meta.url), 'utf8'), context);
  return { context, fetch, streams, lines, hint, elements };
}

it.each([null, 'Connection refused'])('signs in directly from chat without loading Settings, with reconnect error=%s', async error => {
  const { context, fetch, streams, lines, hint, elements } = runtimeManager(error);
  expect(streams).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalled();
  await context.mcpMgr.signIn('music');
  expect(streams).toHaveLength(1);
  expect(streams[0].url).toBe('/api/custom-mcp-servers/music/auth-stream');
  expect(fetch).toHaveBeenCalledTimes(1);
  const completeUrl = 'https://music.example.test/link-account?client_id=fixture&state=state&code_challenge=challenge';
  streams[0].onmessage({ data: JSON.stringify({ type: 'authorizationUrl', data: { url: completeUrl } }) });
  expect(JSON.parse(fetch.mock.calls.find(([url]) => url === '/api/open-url')[1].body)).toEqual({ url: completeUrl });
  streams[0].onmessage({ data: JSON.stringify({ type: 'exit', data: 0 }) });
  await vi.waitFor(() => expect(hint.textContent).toBe(error
    ? 'Reconnection failed. Your sign-in was saved.' : 'Sign-in and reconnection complete.'));
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/start') || url.endsWith('/stop')).map(([url]) => url))
    .toEqual(['/api/custom-mcp-servers/music/stop', '/api/custom-mcp-servers/music/start']);
  expect(fetch.mock.calls.some(([url]) => url.includes('/other/'))).toBe(false);
  expect(streams[0].close).toHaveBeenCalled();
  if (error) {
    expect(lines.some(line => line.innerHTML.includes('reconnection failed: ' + error))).toBe(true);
    expect(context.setTimeout).not.toHaveBeenCalled();
    expect(elements.has('mcp-auth-modal')).toBe(true);
  } else {
    expect(lines.some(line => line.innerHTML.includes('Connected.'))).toBe(true);
    expect(context.setTimeout).toHaveBeenCalledOnce();
    context.setTimeout.mock.calls[0][0]();
    expect(elements.has('mcp-auth-modal')).toBe(false);
  }
});

it('reports a missing runtime MCP without opening an auth stream', async () => {
  const { context, streams } = runtimeManager();
  await context.mcpMgr.signIn('missing');
  expect(streams).toHaveLength(0);
  expect(context.alert).toHaveBeenCalledWith(expect.stringContaining('HTTP MCP server was not found'));
});

it('routes discovered browser OAuth through auth-stream and opens only the complete authorization URL', async () => {
  const discovery = {
    authorizationEndpoint: 'https://login.example.test/authorize',
    tokenEndpoint: 'https://login.example.test/token',
    registrationEndpoint: 'https://login.example.test/register',
  };
  const elements = new Map([
    ['mcp-custom-list', { innerHTML: '' }],
    ['mcp-auth-log', { appendChild: vi.fn() }],
  ]);
  const hint = { textContent: '' };
  const streams = [];
  const document = {
    getElementById: id => elements.get(id),
    querySelector: () => hint,
    createElement: () => ({
      innerHTML: '',
      remove() { elements.delete(this.id); },
    }),
    body: { appendChild: element => elements.set(element.id, element) },
  };
  const fetch = vi.fn(async (url) => {
    if (url === '/api/custom-mcp-servers') {
      return Response.json([{ id: 'music', name: 'Music', transport: 'http', url: 'https://music.example.test/mcp' }]);
    }
    if (url.endsWith('/oauth/status')) return Response.json({ authorized: false, authDiscovery: discovery });
    if (url.endsWith('/start')) {
      return Response.json({ error: 'Unauthorized', authRequired: true, authDiscovery: discovery }, { status: 401 });
    }
    if (url === '/api/open-url') return Response.json({ ok: true });
    throw new Error('Unexpected request: ' + url);
  });
  const context = {
    document, fetch,
    EventSource: class {
      constructor(url) { this.url = url; this.close = vi.fn(); streams.push(this); }
    },
    window: { open: vi.fn() },
    prompt: vi.fn(),
    alert: vi.fn(),
    setTimeout: vi.fn(),
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/mcp-manager.js', import.meta.url), 'utf8'), context);
  await context.mcpMgr.load();
  await context.mcpMgr.start('music');
  expect(streams).toHaveLength(1);
  expect(streams[0].url).toBe('/api/custom-mcp-servers/music/auth-stream');
  expect(context.window.open).not.toHaveBeenCalled();
  expect(context.prompt).not.toHaveBeenCalled();
  expect(context.alert).not.toHaveBeenCalled();

  const completeUrl = 'https://login.example.test/authorize?client_id=fauna&state=random&code_challenge=challenge&redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Foauth%2Fcallback';
  streams[0].onmessage({ data: JSON.stringify({ type: 'authorizationUrl', data: { url: completeUrl } }) });
  const openCall = fetch.mock.calls.find(([url]) => url === '/api/open-url');
  expect(JSON.parse(openCall[1].body)).toEqual({ url: completeUrl });
  expect(hint.textContent).toContain('Complete sign-in in your browser');

  context.mcpMgr.oauthSignIn('music', discovery.authorizationEndpoint);
  expect(streams[0].close).toHaveBeenCalledOnce();
  expect(streams).toHaveLength(2);
  expect(context.window.open).not.toHaveBeenCalled();
  expect(context.prompt).not.toHaveBeenCalled();
  context.mcpMgr.closeAuthModal();
  expect(streams[1].close).toHaveBeenCalledOnce();
});
