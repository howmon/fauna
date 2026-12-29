import { EventEmitter } from 'events';
import { createHash } from 'node:crypto';
import { describe, it, expect, beforeEach, vi } from 'vitest';

globalThis.__memFs = globalThis.__memFs || new Map();
vi.mock('fs', async () => {
  const actual = await vi.importActual('fs');
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const memFs = globalThis.__memFs;
  const api = {
    readFileSync: vi.fn((p) => { if (memFs.has(p)) return memFs.get(p); throw enoent(); }),
    writeFileSync: vi.fn((p, d) => { memFs.set(p, d); }),
    mkdirSync: vi.fn(),
    renameSync: vi.fn((from, to) => { if (!memFs.has(from)) throw enoent(); memFs.set(to, memFs.get(from)); memFs.delete(from); }),
    chmodSync: vi.fn(),
    existsSync: vi.fn((p) => memFs.has(p)),
    unlinkSync: vi.fn((p) => { memFs.delete(p); }),
  };
  return { ...actual, default: { ...actual, ...api }, ...api };
});

const { _resetCache: resetFacts, remember, projectContainerTag } = await import('../memory-store.js');
const { _resetCache: resetCtx, ingestDocument } = await import('../server/lib/context-store.js');
const { _resetCache: resetEmbed } = await import('../server/lib/embeddings.js');
const { invalidateStaticCache } = await import('../server/lib/profile.js');
const { handleMcpRequest, _internals } = await import('../server/routes/mcp.js');
const { createCustomMcpBridge } = await import('../server/bridges/custom-mcp.js');
const { _resetCache: resetCreds, resolveCredential } = await import('../credentials-store.js');

const VOCAB = ['postgres', 'react', 'typescript'];
const stubEmbed = (texts) => texts.map(t => VOCAB.map(v => String(t).toLowerCase().includes(v) ? 1 : 0));

beforeEach(() => {
  globalThis.__memFs.clear();
  resetFacts();
  resetCtx();
  resetEmbed();
  resetCreds();
  invalidateStaticCache();
  vi.clearAllMocks();
});

function rpc(method, params, id = 1) {
  return handleMcpRequest({ jsonrpc: '2.0', id, method, params });
}

describe('MCP server', () => {
  it('initialize returns protocol version + capabilities', async () => {
    const r = await rpc('initialize');
    expect(r.result.protocolVersion).toBe('2024-11-05');
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.serverInfo.name).toBe('fauna');
  });

  it('tools/list returns the curated tool catalog', async () => {
    const r = await rpc('tools/list');
    const names = r.result.tools.map(t => t.name);
    expect(names).toContain('fauna_remember');
    expect(names).toContain('fauna_recall');
    expect(names).toContain('fauna_context_search');
    expect(names).toContain('fauna_profile');
    expect(names).toContain('fauna_sync_github');
  });

  it('ping returns empty result', async () => {
    const r = await rpc('ping');
    expect(r.result).toEqual({});
  });

  it('returns method-not-found for unknown methods', async () => {
    const r = await rpc('totally/madeup');
    expect(r.error.code).toBe(-32601);
  });

  it('tools/call rejects missing name', async () => {
    const r = await rpc('tools/call', {});
    expect(r.error.code).toBe(-32602);
  });

  it('tools/call -> fauna_remember persists a fact', async () => {
    const r = await rpc('tools/call', {
      name: 'fauna_remember',
      arguments: { text: 'user prefers TypeScript', projectId: 'p1' },
    });
    expect(r.result.isError).toBe(false);
    const parsed = JSON.parse(r.result.content[0].text);
    expect(parsed.ok).toBe(true);
    expect(parsed.id).toMatch(/^fact-/);
  });

  it('tools/call -> fauna_recall returns matching facts', async () => {
    remember('user uses Postgres', { containerTag: projectContainerTag('p2') });
    remember('weather is sunny', { containerTag: projectContainerTag('p2') });
    const r = await rpc('tools/call', {
      name: 'fauna_recall',
      arguments: { keywords: 'postgres', projectId: 'p2' },
    });
    const parsed = JSON.parse(r.result.content[0].text);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].text).toMatch(/Postgres/);
  });

  it('tools/call -> fauna_context_search returns chunks', async () => {
    await ingestDocument({
      text: 'Postgres tuning and pooling tips.',
      sourceId: 'd1', containerTag: 'global',
    }, { embedder: stubEmbed });
    const r = await rpc('tools/call', {
      name: 'fauna_context_search',
      arguments: { query: 'postgres', scope: 'global' },
    });
    const hits = JSON.parse(r.result.content[0].text);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].sourceType).toBe('note');
  });

  it('tools/call -> unknown tool reports isError=true', async () => {
    const r = await rpc('tools/call', { name: 'fauna_does_not_exist', arguments: {} });
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/unknown tool/);
  });

  it('tools/call -> fauna_profile returns three buckets', async () => {
    remember('static thing', { containerTag: projectContainerTag('p3'), kind: 'static' });
    remember('dynamic thing', { containerTag: projectContainerTag('p3'), kind: 'dynamic' });
    const r = await rpc('tools/call', {
      name: 'fauna_profile',
      arguments: { projectId: 'p3' },
    });
    const profile = JSON.parse(r.result.content[0].text);
    expect(profile.containerTag).toBe('project:p3');
    expect(profile.static.length).toBeGreaterThan(0);
    expect(profile.dynamic.length).toBeGreaterThan(0);
  });

  it('resources/list enumerates ingested docs as fauna:// URIs', async () => {
    await ingestDocument({
      text: 'doc body', sourceId: 'src-1', sourcePath: '/notes/a.md',
      title: 'Note A', containerTag: 'global',
    }, { embedder: stubEmbed });
    const r = await rpc('resources/list');
    expect(r.result.resources.length).toBe(1);
    expect(r.result.resources[0].uri).toMatch(/^fauna:\/\/doc\//);
    expect(r.result.resources[0].name).toBe('Note A');
  });

  it('resources/read reassembles chunks in order', async () => {
    // Long enough to split into multiple chunks.
    const para = 'Postgres '.repeat(300);
    const ing = await ingestDocument({
      text: para, sourceId: 'big', containerTag: 'global',
    }, { embedder: stubEmbed });
    const r = await rpc('resources/read', { uri: `fauna://doc/${ing.docId}` });
    expect(r.result.contents.length).toBeGreaterThan(0);
    expect(r.result.contents[0].text).toMatch(/Postgres/);
  });

  it('resources/read rejects bad URIs', async () => {
    const r = await rpc('resources/read', { uri: 'http://nope' });
    expect(r.error.code).toBe(-32602);
  });

  it('resources/read returns error for unknown docId', async () => {
    const r = await rpc('resources/read', { uri: 'fauna://doc/nonexistent' });
    expect(r.error.code).toBe(-32602);
  });

  it('_resolveContainerTag picks global vs project scope', () => {
    expect(_internals._resolveContainerTag({ scope: 'global' })).toBe('global');
    expect(_internals._resolveContainerTag({ projectId: 'x' })).toBe('project:x');
    expect(_internals._resolveContainerTag({})).toBe('global');
  });
});

describe('custom MCP bridge', () => {
  it('summarizes MCP lifecycle diagnostics without exposing credentials', async () => {
    const configDir = '/tmp/fauna-test';
    const configPath = configDir + '/custom-mcp-servers.json';
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'hits',
      name: 'HITS',
      transport: 'http',
      url: 'https://mcp.hits-uat.microsoft.com',
      enabled: true,
      running: false,
      authHeader: 'Authorization: Bearer secret-token',
      auth: { requiresAuth: true, authorized: false, credentialId: 'cred-secret' },
      lifecycle: {
        state: 'needs_auth',
        lastError: '401 unauthorized ' + 'x'.repeat(1200),
        lastErrorAt: '2026-06-25T00:00:00.000Z',
        authDiscovery: {
          deviceAuthorizationEndpoint: 'https://login.example/devicecode',
          scopesSupported: ['scope-a', 'scope-b'],
        },
      },
    }]));

    const bridge = createCustomMcpBridge({
      faunaConfigDir: configDir,
      extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
    });
    const diagnostics = await bridge.getDiagnostics();

    expect(diagnostics.schemaVersion).toBe(1);
    expect(diagnostics.counts.needsAuth).toBe(1);
    expect(diagnostics.servers[0]).toMatchObject({
      id: 'hits',
      state: 'needs_auth',
      auth: { requiresAuth: true, authorized: false, hasCredential: false, hasDiscovery: true, deviceAuthAvailable: true },
    });
    expect(diagnostics.servers[0].lastError).toHaveLength(1000);
    expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
    expect(JSON.stringify(diagnostics)).not.toContain('cred-secret');
  });

  it('uses a network-free cache and contacts only the explicitly selected enabled MCP', async () => {
    const configDir = '/tmp/fauna-test-lazy';
    globalThis.__memFs.set(configDir + '/custom-mcp-servers.json', JSON.stringify([
      { id: 'music', name: 'Music', transport: 'http', url: 'https://music.example.test/mcp', enabled: true, running: true },
      { id: 'figma', name: 'Figma', transport: 'http', url: 'https://figma.example.test/mcp', enabled: true },
      { id: 'disabled', name: 'Disabled', transport: 'http', url: 'https://disabled.example.test/mcp', enabled: false },
    ]));
    const actualFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url, opts) => {
      expect(url).toBe('https://figma.example.test/mcp');
      const { id, method } = JSON.parse(opts.body);
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: {
        tools: ['design_lookup', 'design.lookup', 'design/lookup', 'x'.repeat(100)].map(name => ({ name })),
      } });
      if (method === 'tools/call') return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'design' }] } });
      throw new Error('Unexpected request: ' + method);
    });
    globalThis.fetch = fetchMock;
    const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: { broadcastStatus: vi.fn() } });
    try {
      const onProgress = vi.fn();
      expect(await bridge.getTools({ cachedOnly: true, onProgress })).toEqual([]);
      expect((await bridge.getStatus({ includeTools: true, cachedOnly: true })).toolCount).toBe(0);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(onProgress).not.toHaveBeenCalled();
      for (const id of ['missing', 'disabled']) {
        await expect(bridge.getTools({ serverIds: [id], autoStartEnabled: true })).rejects.toThrow('not found');
      }
      expect(fetchMock).not.toHaveBeenCalled();
      const tools = await bridge.getTools({ serverIds: ['figma'], autoStartEnabled: true, throwOnError: true });
      const names = tools.map(t => t.function.name);
      expect(names[0]).toBe('design_lookup');
      expect(new Set(names).size).toBe(4);
      for (const [index, original] of ['design_lookup', 'design.lookup', 'design/lookup', 'x'.repeat(100)].entries()) {
        expect(names[index]).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(await bridge.callTool(names[index], {}, { serverId: 'figma' })).toBe('design');
        expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body).params.name).toBe(original);
      }
      const calls = fetchMock.mock.calls.length;
      expect(await bridge.getTools({ cachedOnly: true, onProgress })).toEqual(tools);
      expect((await bridge.getStatus({ includeTools: true, cachedOnly: true })).servers.find(s => s.id === 'figma').tools).toEqual(names);
      await expect(bridge.callTool('unknown', {})).rejects.toThrow('not found');
      await expect(bridge.callTool('design_lookup', {}, { serverId: 'music' })).rejects.toThrow('not found');
      expect(fetchMock).toHaveBeenCalledTimes(calls);
      expect(onProgress).not.toHaveBeenCalled();
    } finally {
      bridge.cleanup();
      globalThis.fetch = actualFetch;
    }
  });

  it('preserves a rejected token, reports auth required, and reconnects only its owner after replacement', async () => {
    const configDir = '/tmp/fauna-test-expired';
    const configPath = configDir + '/custom-mcp-servers.json';
    process.env.FAUNA_CREDENTIALS_FILE = configDir + '/credentials.json';
    globalThis.__memFs.set(configPath, JSON.stringify(['music', 'healthy'].map(id => ({
      id, name: id, transport: 'http', url: 'https://' + id + '.example.test/mcp', enabled: true,
    }))));
    const actualFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url, opts) => {
      const { id, method } = JSON.parse(opts.body);
      const music = url.includes('music.');
      if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id, result: { tools: [{ name: music ? 'music_lookup' : 'healthy_lookup' }] } });
      if (method === 'tools/call') {
        if (music && opts.headers.Authorization === 'Bearer old-fixture-token') {
          return new Response('Unauthorized', { status: 401 });
        }
        return Response.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } });
      }
      throw new Error('Unexpected method: ' + method);
    });
    globalThis.fetch = fetchMock;
    const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: { broadcastStatus: vi.fn() } });
    try {
      const posts = new Map();
      bridge.register({ get() {}, post: (path, fn) => posts.set(path, fn), put() {}, delete() {} });
      const res = { json: vi.fn(), status() { return this; } };
      const saveToken = token => {
        posts.get('/api/custom-mcp-servers/:id/oauth/token')({ params: { id: 'music' }, body: { accessToken: token } }, res);
        expect(res.json).toHaveBeenLastCalledWith({ ok: true, authorized: true });
      };
      saveToken('old-fixture-token');
      await bridge.getTools({ serverIds: ['music', 'healthy'], autoStartEnabled: true, throwOnError: true });
      const callsBefore = fetchMock.mock.calls.length;
      await expect(bridge.callTool('music_lookup', {})).rejects.toMatchObject({
        status: 401, authRequired: true, serverId: 'music', serverName: 'music',
      });
      expect(fetchMock).toHaveBeenCalledTimes(callsBefore + 1);
      const status = await bridge.getStatus({ includeTools: true, cachedOnly: true });
      expect(status.servers.find(s => s.id === 'music')).toMatchObject({
        running: false, auth: { authorized: false, hasCredential: true }, lifecycle: { state: 'needs_auth' }, tools: [],
      });
      expect((await bridge.getTools({ cachedOnly: true })).map(t => t.function.name)).toEqual(['healthy_lookup']);
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(resolveCredential(saved.find(s => s.id === 'music').auth.credentialId).data.accessToken).toBe('old-fixture-token');
      saveToken('new-fixture-token');
      expect((await bridge.getTools({ serverIds: ['music'], autoStartEnabled: true, throwOnError: true })).map(t => t.function.name)).toEqual(['music_lookup']);
      expect(await bridge.callTool('music_lookup', {})).toBe('ok');
      const initCalls = fetchMock.mock.calls.filter(([, opts]) => JSON.parse(opts.body).method === 'initialize');
      expect(initCalls.filter(([url]) => url.includes('healthy.'))).toHaveLength(1);
      expect(initCalls.filter(([url]) => url.includes('music.')).map(([, opts]) => opts.headers.Authorization))
        .toEqual(['Bearer old-fixture-token', 'Bearer new-fixture-token']);
      expect((await bridge.getStatus()).servers.find(s => s.id === 'music').auth.authorized).toBe(true);
    } finally {
      bridge.cleanup();
      globalThis.fetch = actualFetch;
      delete process.env.FAUNA_CREDENTIALS_FILE;
      resetCreds();
    }
  });

  it('connects enabled HTTP servers during explicit tool discovery', async () => {
    const configDir = '/tmp/fauna-test';
    const configPath = configDir + '/custom-mcp-servers.json';
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'mcp-figma-dev-mode',
      name: 'Figma dev mode',
      transport: 'http',
      url: 'http://127.0.0.1:3845/mcp',
      enabled: true,
      running: false,
      auth: { authorized: true },
    }]));

    const sse = (payload, headers = {}) => new Response(
      'event: message\n' + 'data: ' + JSON.stringify(payload) + '\n\n',
      { status: 200, headers },
    );
    const fetchMock = vi.fn(async (_url, options = {}) => {
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'initialize') {
        return sse({ jsonrpc: '2.0', id: body.id, result: {} }, { 'mcp-session-id': 'session-1' });
      }
      if (body.method === 'tools/list') {
        return sse({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [{
              name: 'get_design_context',
              description: 'Read selected Figma design context',
              inputSchema: { type: 'object', properties: {} },
            }],
          },
        });
      }
      throw new Error('unexpected method ' + body.method);
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const bridge = createCustomMcpBridge({
        faunaConfigDir: configDir,
        extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
      });
      const tools = await bridge.getTools({ autoStartEnabled: true });
      expect(tools.map(t => t.function.name)).toEqual(['get_design_context']);
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0].running).toBe(true);

      const status = await bridge.getStatus({ includeTools: true });
      expect(status.runningCount).toBe(1);
      expect(status.servers[0].tools).toEqual(['get_design_context']);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('records HTTP auth challenge metadata when startup gets 401', async () => {
    const configDir = '/tmp/fauna-test-auth';
    const configPath = configDir + '/custom-mcp-servers.json';
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'mcp-hits',
      name: 'HITS',
      transport: 'http',
      url: 'https://hits.example.test/mcp',
      enabled: true,
      running: false,
      auth: { authorized: false },
    }]));

    const fetchMock = vi.fn(async (url, options = {}) => {
      if (String(url).includes('/.well-known/oauth-authorization-server')) {
        return new Response(JSON.stringify({
          issuer: 'https://hits.example.test',
          authorization_endpoint: 'https://hits.example.test/oauth/authorize',
          token_endpoint: 'https://hits.example.test/oauth/token',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url).includes('/.well-known/')) {
        return new Response('not found', { status: 404 });
      }
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'initialize') {
        return new Response('missing token', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://hits.example.test/.well-known/oauth-authorization-server"' },
        });
      }
      throw new Error('unexpected request ' + url);
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const bridge = createCustomMcpBridge({
        faunaConfigDir: configDir,
        extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
      });
      await expect(bridge.getTools({ autoStartEnabled: true })).resolves.toEqual([]);

      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0].running).toBe(false);
      expect(saved[0].lifecycle.state).toBe('needs_auth');
      expect(saved[0].lifecycle.wwwAuthenticate).toMatch(/resource_metadata/);
      expect(saved[0].lifecycle.authDiscovery.authorizationEndpoint).toBe('https://hits.example.test/oauth/authorize');

      const status = await bridge.getStatus({ includeTools: true });
      expect(status.servers[0].lifecycle.state).toBe('needs_auth');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('uses the matching SSE reply without waiting for a persistent connection to close', async () => {
    const configDir = '/tmp/fauna-test-streaming-mcp';
    globalThis.__memFs.set(configDir + '/custom-mcp-servers.json', JSON.stringify([{
      id: 'streaming', name: 'Streaming', transport: 'http',
      url: 'https://streaming.example.test/mcp', enabled: true,
    }]));
    const cancel = vi.fn();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body);
      if (request.method === 'initialize') return Response.json({ id: request.id, result: {} });
      const text = ': keepalive\r\n\r\n' +
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\n' +
        'data: {"jsonrpc":"2.0","id":"other","result":{"tools":[]}}\r\n\r\n' +
        `data: {"jsonrpc":"2.0","id":${request.id},\r\n` +
        'data: "result":{"tools":[{"name":"lookup","description":"Caf\u00e9"}]}}\r\n\r\n';
      const bytes = new TextEncoder().encode(text);
      const cuts = [0, text.indexOf('\r') + 1, bytes.indexOf(0xc3) + 1, bytes.length];
      return new Response(new ReadableStream({
        start(controller) {
          for (let i = 1; i < cuts.length; i++) controller.enqueue(bytes.slice(cuts[i - 1], cuts[i]));
        },
        cancel,
      }), { headers: { 'content-type': 'text/event-stream' } });
    });
    try {
      const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: {} });
      const tools = await bridge.getTools({ autoStartEnabled: true });
      expect(tools.map(tool => tool.function)).toEqual([
        expect.objectContaining({ name: 'lookup', description: 'Caf\u00e9' }),
      ]);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it.each([
    { method: 'initialize', phase: 'headers' },
    { method: 'initialize', phase: 'json-body' },
    { method: 'tools/list', phase: 'sse-body' },
  ])('bounds stalled MCP $method $phase and retains healthy tools', async ({ method, phase }) => {
    const configDir = '/tmp/fauna-test-stalled-mcp';
    const configPath = configDir + '/custom-mcp-servers.json';
    globalThis.__memFs.set(configPath, JSON.stringify(['stalled', 'healthy'].map(id => ({
      id, name: id, transport: 'http', url: `https://${id}.example.test/mcp`, enabled: true, running: true,
    }))));
    const previousFetch = globalThis.fetch;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onProgress = vi.fn();
    let stalledSignal;
    vi.useFakeTimers();
    globalThis.fetch = vi.fn(async (url, options) => {
      const request = JSON.parse(options.body);
      if (url.includes('stalled.') && request.method === method) {
        stalledSignal = options.signal;
        if (phase === 'headers') {
          return new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
          });
        }
        return new Response(new ReadableStream({
          start(controller) {
            options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
          },
        }), { headers: { 'content-type': phase === 'json-body' ? 'application/json' : 'text/event-stream' } });
      }
      return Response.json({
        id: request.id, result: request.method === 'initialize' ? {} : { tools: [{ name: 'healthy_lookup' }] },
      });
    });
    try {
      const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: {} });
      const pending = bridge.getTools({ autoStartEnabled: true, onProgress });
      await vi.waitFor(() => expect(stalledSignal).toBeDefined());
      await vi.advanceTimersByTimeAsync(15000);
      expect((await pending).map(tool => tool.function.name)).toEqual(['healthy_lookup']);
      expect(stalledSignal.aborted).toBe(true);
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0]).toMatchObject({
        running: false, lifecycle: { state: 'error', lastError: expect.stringContaining('timed out') },
      });
      expect(saved[1].running).toBe(true);
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
        serverId: 'stalled', state: 'error', error: expect.stringContaining('timed out'),
      }));
      expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
        serverId: 'healthy', state: 'ready', toolCount: 1,
      }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      globalThis.fetch = previousFetch;
      vi.useRealTimers();
      errors.mockRestore();
    }
  });

  it('cancels MCP discovery with its chat request without marking the server broken', async () => {
    const configDir = '/tmp/fauna-test-cancelled-mcp';
    const configPath = configDir + '/custom-mcp-servers.json';
    const original = JSON.stringify([{
      id: 'cancelled', name: 'Cancelled', transport: 'http',
      url: 'https://cancelled.example.test/mcp', enabled: true, running: true,
      lifecycle: { state: 'running', configuredAt: '2026-12-01T00:00:00.000Z' },
      auth: { authorized: true },
    }], null, 2);
    globalThis.__memFs.set(configPath, original);
    const previousFetch = globalThis.fetch;
    let requestSignal;
    globalThis.fetch = vi.fn((_url, options) => {
      requestSignal = options.signal;
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    });
    try {
      const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: {} });
      const controller = new AbortController();
      const pending = bridge.getTools({ autoStartEnabled: true, signal: controller.signal });
      const rejected = expect(pending).rejects.toThrow('Stopped by user');
      controller.abort(new Error('Stopped by user'));
      await rejected;
      expect(requestSignal.aborted).toBe(true);
      expect(globalThis.__memFs.get(configPath)).toBe(original);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('follows Microsoft issuer-style authorization server metadata', async () => {
    const configDir = '/tmp/fauna-test-ms-auth';
    const configPath = configDir + '/custom-mcp-servers.json';
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'mcp-hits',
      name: 'HITS',
      transport: 'http',
      url: 'https://mcp.hits-uat.microsoft.com',
      enabled: true,
      running: false,
      auth: { authorized: false },
    }]));

    const fetchMock = vi.fn(async (url, options = {}) => {
      const requestUrl = String(url);
      if (requestUrl === 'https://mcp.hits-uat.microsoft.com/.well-known/oauth-protected-resource/') {
        return new Response(JSON.stringify({
          resource: 'https://mcp.hits-uat.microsoft.com/',
          authorization_servers: ['https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0'],
          scopes_supported: ['api://7c79089e-8804-4043-b16c-4672754e66cb/.default'],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (requestUrl === 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0/.well-known/openid-configuration') {
        return new Response(JSON.stringify({
          issuer: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
          authorization_endpoint: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/authorize',
          token_endpoint: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/token',
          device_authorization_endpoint: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/devicecode',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (requestUrl.includes('/.well-known/')) {
        return new Response('not found', { status: 404 });
      }
      const body = JSON.parse(options.body || '{}');
      if (body.method === 'initialize') {
        return new Response('', {
          status: 401,
          headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.hits-uat.microsoft.com/.well-known/oauth-protected-resource/"' },
        });
      }
      throw new Error('unexpected request ' + requestUrl);
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const bridge = createCustomMcpBridge({
        faunaConfigDir: configDir,
        extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
      });
      await expect(bridge.getTools({ autoStartEnabled: true })).resolves.toEqual([]);

      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0].lifecycle.state).toBe('needs_auth');
      expect(saved[0].lifecycle.authDiscovery.authorizationEndpoint).toBe('https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/authorize');
      expect(saved[0].lifecycle.authDiscovery.tokenEndpoint).toBe('https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/token');
      expect(saved[0].lifecycle.authDiscovery.scopesSupported).toEqual(['api://7c79089e-8804-4043-b16c-4672754e66cb/.default']);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('auth-stream completes Microsoft device-code auth and stores the token', async () => {
    const configDir = '/tmp/fauna-test-device-auth';
    const configPath = configDir + '/custom-mcp-servers.json';
    process.env.FAUNA_CREDENTIALS_FILE = configDir + '/credentials.json';
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'mcp-hits',
      name: 'HITS',
      transport: 'http',
      url: 'https://mcp.hits-uat.microsoft.com',
      enabled: true,
      running: false,
      auth: { authorized: false },
      lifecycle: {
        state: 'needs_auth',
        authDiscovery: {
          deviceAuthorizationEndpoint: 'https://login.example.test/devicecode',
          tokenEndpoint: 'https://login.example.test/token',
          scopesSupported: ['api://hits/.default'],
        },
      },
    }]));

    const fetchMock = vi.fn(async (url) => {
      if (String(url) === 'https://login.example.test/devicecode') {
        return new Response(JSON.stringify({
          device_code: 'device-123',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://microsoft.com/devicelogin',
          interval: 1,
          expires_in: 60,
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(url) === 'https://login.example.test/token') {
        return new Response(JSON.stringify({ access_token: 'hits-access-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      throw new Error('unexpected request ' + url);
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = fetchMock;
    try {
      const routes = { get: new Map(), post: new Map() };
      const app = {
        get: (path, handler) => routes.get.set(path, handler),
        post: (path, handler) => routes.post.set(path, handler),
        put: vi.fn(),
        delete: vi.fn(),
      };
      const bridge = createCustomMcpBridge({
        faunaConfigDir: configDir,
        extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
      });
      bridge.register(app);

      const chunks = [];
      const req = Object.assign(new EventEmitter(), { params: { id: 'mcp-hits' } });
      const res = {
        writeHead: vi.fn(),
        write: vi.fn(chunk => chunks.push(chunk)),
        end: vi.fn(),
      };
      await routes.get.get('/api/custom-mcp-servers/:id/auth-stream')(req, res);

      expect(chunks.join('')).toContain('deviceCode');
      expect(chunks.join('')).toContain('ABCD-EFGH');
      expect(chunks.join('')).toContain('"exit","data":0');
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0].auth.authorized).toBe(true);
      expect(saved[0].lifecycle.state).toBe('authorized');
    } finally {
      globalThis.fetch = previousFetch;
      delete process.env.FAUNA_CREDENTIALS_FILE;
      resetCreds();
    }
  });

  function browserOAuthFixture() {
    const configDir = '/tmp/fauna-test-browser-auth';
    const configPath = configDir + '/custom-mcp-servers.json';
    const resource = 'https://music.example.test/mcp';
    const issuer = 'https://login.example.test/external/oauth';
    const discovery = {
      authorization_endpoint: issuer + '/authorize/',
      token_endpoint: issuer + '/token/',
      registration_endpoint: issuer + '/register/',
    };
    globalThis.__memFs.set(configPath, JSON.stringify([{
      id: 'music', name: 'Music', transport: 'http', url: resource, enabled: true,
      lifecycle: { state: 'needs_auth', authDiscovery: { authorizationEndpoint: discovery.authorization_endpoint } },
    }]));
    const actualFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (url, options = {}) => {
      const requestUrl = String(url);
      if (requestUrl === 'https://music.example.test/.well-known/oauth-protected-resource/mcp') {
        return Response.json({
          resource, authorization_servers: [issuer], scopes_supported: ['library:read', 'profile:read'],
        });
      }
      if (requestUrl === issuer + '/.well-known/openid-configuration') {
        return new Response('', { status: 200 });
      }
      if (requestUrl === 'https://login.example.test/.well-known/oauth-authorization-server/external/oauth') {
        return Response.json(discovery);
      }
      if (requestUrl === discovery.registration_endpoint) {
        return Response.json({ client_id: 'fauna-client', token_endpoint_auth_method: 'none' }, { status: 201 });
      }
      if (requestUrl === discovery.token_endpoint) {
        return Response.json({ access_token: 'music-token', refresh_token: 'music-refresh' });
      }
      throw new Error('Unexpected request: ' + requestUrl + ' ' + options.method);
    });
    const routes = new Map();
    const bridge = createCustomMcpBridge({
      faunaConfigDir: configDir,
      extBridge: { broadcastStatus: vi.fn(), setRelayBrowsers: vi.fn() },
    });
    bridge.register({ get: (url, handler) => routes.set(url, handler), post: vi.fn(), put: vi.fn(), delete: vi.fn() });
    const req = Object.assign(new EventEmitter(), { params: { id: 'music' } });
    const res = Object.assign(new EventEmitter(), {
      writeHead: vi.fn(), write: vi.fn(), end: vi.fn(),
    });
    const messages = [];
    res.write.mockImplementation(chunk => messages.push(JSON.parse(chunk.slice(6).trim())));
    return {
      configPath, resource, discovery, fetchMock, actualFetch, req, res, messages, bridge,
      run: () => routes.get('/api/custom-mcp-servers/:id/auth-stream')(req, res),
    };
  }

  it('completes Suno-style discovery, registration and PKCE callback without opening a bare endpoint', async () => {
    const fixture = browserOAuthFixture();
    const { fetchMock, actualFetch, configPath, discovery, resource, req, res, messages, bridge } = fixture;
    process.env.FAUNA_CREDENTIALS_FILE = '/tmp/fauna-test-browser-auth/credentials.json';
    globalThis.fetch = fetchMock;
    let callbackUrl;
    try {
      const running = fixture.run();
      await vi.waitFor(() => expect(messages.some(m => m.type === 'authorizationUrl')).toBe(true));
      const url = new URL(messages.find(m => m.type === 'authorizationUrl').data.url);
      expect(url.origin + url.pathname).toBe(discovery.authorization_endpoint);
      expect(url.searchParams.get('client_id')).toBe('fauna-client');
      expect(url.searchParams.get('response_type')).toBe('code');
      expect(url.searchParams.get('scope')).toBe('library:read profile:read');
      expect(url.searchParams.get('resource')).toBe(resource);
      expect(url.searchParams.get('code_challenge_method')).toBe('S256');
      callbackUrl = new URL(url.searchParams.get('redirect_uri'));
      expect(callbackUrl.hostname).toBe('127.0.0.1');
      const registration = JSON.parse(fetchMock.mock.calls.find(([target]) => target === discovery.registration_endpoint)[1].body);
      expect(registration).toMatchObject({
        client_name: 'Fauna', redirect_uris: [callbackUrl.toString()], token_endpoint_auth_method: 'none',
      });

      callbackUrl.searchParams.set('code', 'returned-code');
      callbackUrl.searchParams.set('state', 'wrong-state');
      expect((await actualFetch(callbackUrl)).status).toBe(400);
      expect(fetchMock.mock.calls.some(([target]) => target === discovery.token_endpoint)).toBe(false);
      callbackUrl.searchParams.set('state', url.searchParams.get('state'));
      // Other configuration edits made while consent is pending must survive.
      const edited = JSON.parse(globalThis.__memFs.get(configPath));
      edited[0].name = 'Renamed music';
      globalThis.__memFs.set(configPath, JSON.stringify(edited));
      expect((await actualFetch(callbackUrl)).status).toBe(200);
      await running;

      const exchange = new URLSearchParams(fetchMock.mock.calls.find(([target]) => target === discovery.token_endpoint)[1].body);
      expect(exchange.get('grant_type')).toBe('authorization_code');
      expect(exchange.get('code')).toBe('returned-code');
      expect(exchange.get('redirect_uri')).toBe(url.searchParams.get('redirect_uri'));
      expect(exchange.get('client_id')).toBe('fauna-client');
      expect(exchange.get('resource')).toBe(resource);
      expect(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'))
        .toBe(url.searchParams.get('code_challenge'));
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved[0]).toMatchObject({ name: 'Renamed music', auth: { authorized: true }, lifecycle: { state: 'authorized' } });
      expect(resolveCredential(saved[0].auth.credentialId).data).toMatchObject({
        accessToken: 'music-token', refreshToken: 'music-refresh', clientId: 'fauna-client',
        tokenUrl: discovery.token_endpoint,
      });
      expect(JSON.stringify(saved)).not.toContain('music-token');
      expect(messages).toContainEqual({ type: 'exit', data: 0 });
      expect(messages).not.toContainEqual(expect.objectContaining({ type: 'error' }));
      await expect(actualFetch(callbackUrl)).rejects.toThrow();
    } finally {
      res.emit('close');
      bridge.cleanup();
      globalThis.fetch = actualFetch;
      delete process.env.FAUNA_CREDENTIALS_FILE;
      resetCreds();
    }
  });

  it.each(['denied', 'exchange-failed', 'canceled', 'server-deleted'])('cleans up browser OAuth when %s without saving a token', async (failure) => {
    const fixture = browserOAuthFixture();
    const { actualFetch, fetchMock, discovery, configPath, res, messages, bridge } = fixture;
    const respond = fetchMock.getMockImplementation();
    if (failure === 'exchange-failed') {
      fetchMock.mockImplementation((url, options) => url === discovery.token_endpoint
        ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : respond(url, options));
    }
    globalThis.fetch = fetchMock;
    try {
      const running = fixture.run();
      await vi.waitFor(() => expect(messages.some(m => m.type === 'authorizationUrl')).toBe(true));
      const url = new URL(messages.find(m => m.type === 'authorizationUrl').data.url);
      const callbackUrl = new URL(url.searchParams.get('redirect_uri'));
      if (failure === 'canceled') {
        res.emit('close');
      } else {
        callbackUrl.searchParams.set('state', url.searchParams.get('state'));
        callbackUrl.searchParams.set(failure === 'denied' ? 'error' : 'code', failure === 'denied' ? 'access_denied' : 'code');
        if (failure === 'server-deleted') globalThis.__memFs.set(configPath, '[]');
        await actualFetch(callbackUrl);
      }
      await running;
      expect(messages).toContainEqual({ type: 'exit', data: 1 });
      expect(messages.find(m => m.type === 'error').data).toMatch(
        failure === 'denied' ? /access_denied/ : failure === 'exchange-failed' ? /invalid_grant/ : failure === 'canceled' ? /canceled/ : /configuration changed/,
      );
      const saved = JSON.parse(globalThis.__memFs.get(configPath));
      expect(saved.some(s => s.auth?.authorized)).toBe(false);
      await expect(actualFetch(callbackUrl)).rejects.toThrow();
    } finally {
      res.emit('close');
      bridge.cleanup();
      globalThis.fetch = actualFetch;
    }
  });

  it.each(['registration-failed', 'private-client', 'no-registration'])('reports incompatible OAuth registration: %s', async (failure) => {
    const fixture = browserOAuthFixture();
    const { actualFetch, fetchMock, discovery, messages, bridge, res } = fixture;
    const respond = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((url, options) => {
      if (url === discovery.registration_endpoint) {
        return failure === 'private-client'
          ? Response.json({ client_id: 'private', token_endpoint_auth_method: 'client_secret_basic' })
          : Response.json({ error: 'invalid_client_metadata' }, { status: 400 });
      }
      if (failure === 'no-registration' && String(url).includes('/.well-known/oauth-authorization-server')) {
        return Response.json({ ...discovery, registration_endpoint: undefined });
      }
      return respond(url, options);
    });
    globalThis.fetch = fetchMock;
    try {
      await fixture.run();
      expect(messages.find(m => m.type === 'error').data).toMatch(
        failure === 'private-client' ? /public client/ : failure === 'no-registration' ? /dynamic client registration/ : /invalid_client_metadata/,
      );
      expect(messages.some(m => m.type === 'authorizationUrl')).toBe(false);
      expect(messages).toContainEqual({ type: 'exit', data: 1 });
    } finally {
      res.emit('close');
      bridge.cleanup();
      globalThis.fetch = actualFetch;
    }
  });

  it.each([false, true])('supports stateless HTTP MCP JSON responses with a manual auth header: %s', async (manualHeader) => {
    const configDir = '/tmp/fauna-test-stateless';
    globalThis.__memFs.set(configDir + '/custom-mcp-servers.json', JSON.stringify([{
      id: 'stateless', name: 'Stateless', transport: 'http', url: 'https://music.example.test/mcp', enabled: true,
      ...(manualHeader ? {
        authHeader: 'Authorization: Bearer supplied-token',
        lifecycle: { state: 'needs_auth', authDiscovery: { authorizationEndpoint: 'https://login.example.test/authorize' } },
      } : {}),
    }]));
    const actualFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (_url, options) => {
      const request = JSON.parse(options.body);
      if (request.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: request.id, result: {} });
      if (request.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: request.id, result: { tools: [{ name: 'music_profile' }] } });
      if (request.method === 'tools/call') return Response.json({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: 'profile' }] } });
      throw new Error('Unexpected method: ' + request.method);
    });
    globalThis.fetch = fetchMock;
    try {
      const bridge = createCustomMcpBridge({ faunaConfigDir: configDir, extBridge: { broadcastStatus: vi.fn() } });
      expect((await bridge.getTools({ autoStartEnabled: true })).map(t => t.function.name)).toEqual(['music_profile']);
      expect(await bridge.callTool('music_profile', {})).toBe('profile');
      expect(fetchMock.mock.calls.filter(([, options]) => JSON.parse(options.body).method === 'initialize')).toHaveLength(1);
      if (manualHeader) {
        expect(fetchMock.mock.calls.every(([, options]) => options.headers.Authorization === 'Bearer supplied-token')).toBe(true);
        expect((await bridge.getDiagnostics()).servers[0].auth.authorized).toBe(true);
      }
    } finally {
      globalThis.fetch = actualFetch;
    }
  });
});
