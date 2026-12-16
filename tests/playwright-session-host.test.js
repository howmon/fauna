import { describe, expect, it, vi } from 'vitest';
import { createPlaywrightSessionHost } from '../server/lib/playwright-session-host.js';

function harness(options = {}) {
  const clients = new Map();
  const createClient = vi.fn(async identity => {
    const client = {
      identity,
      callTool: vi.fn(async (tool, args) => ({ content: [{ type: 'text', text: `${tool}:${JSON.stringify(args)}` }] })),
      close: vi.fn(async () => {}),
    };
    clients.set(identity.sessionId, client);
    return client;
  });
  return { clients, createClient, host: createPlaywrightSessionHost({ createClient, deferMs: 20, waitMs: 20, ...options }) };
}

describe('Playwright session host', () => {
  it('coalesces concurrent creation of the same session', async () => {
    const { host, createClient } = harness();
    await Promise.all([
      host.call({ sessionId: 'shared' }, 'browser_snapshot', {}),
      host.call({ sessionId: 'shared' }, 'browser_snapshot', {}),
    ]);
    expect(createClient).toHaveBeenCalledTimes(1);
    await host.disposeAll();
  });

  it('isolates clients, snapshot state, and lifecycle by conversation', async () => {
    const { host, clients, createClient } = harness();
    const first = await host.call({ sessionId: 'conversation-a' }, 'browser_snapshot', {});
    const second = await host.call({ sessionId: 'conversation-b' }, 'browser_snapshot', {});
    const repeated = await host.call({ sessionId: 'conversation-a' }, 'browser_snapshot', {});

    expect(createClient).toHaveBeenCalledTimes(2);
    expect(first.result._fauna).toMatchObject({ sessionId: 'conversation-a', unchanged: false });
    expect(second.result._fauna).toMatchObject({ sessionId: 'conversation-b', unchanged: false });
    expect(repeated.result._fauna.unchanged).toBe(true);
    await host.dispose({ sessionId: 'conversation-a' });
    expect(clients.get('conversation-a').close).toHaveBeenCalled();
    expect(host.status().activeSessions).toBe(1);
    await host.disposeAll();
  });

  it('projects bounded page metadata and stable snapshot references', async () => {
    const { host, clients } = harness();
    await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    clients.get('a').callTool.mockResolvedValueOnce({
      content: [{ type: 'text', text: '- Page URL: https://example.test/page\n- Page Title: Example\n- button "Save" [ref=e12]' }],
    });
    const result = await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    expect(result.result._fauna).toMatchObject({
      references: ['e12'],
      page: { url: 'https://example.test/page', title: 'Example' },
    });
    await host.disposeAll();
  });

  it('rejects unknown tools, unsafe URLs, credentials, and unapproved sensitive calls', async () => {
    const { host, createClient } = harness({ policy: { deniedHosts: ['blocked.test'] } });
    await expect(host.call({ sessionId: 'a' }, 'browser_secret_tool', {})).rejects.toThrow('Unsupported browser tool');
    await expect(host.call({ sessionId: 'a' }, 'browser_navigate', { url: 'file:///etc/passwd' })).rejects.toThrow('scheme');
    await expect(host.call({ sessionId: 'a' }, 'browser_navigate', { url: 'https://user:pass@example.test' })).rejects.toThrow('Credentials');
    await expect(host.call({ sessionId: 'a' }, 'browser_navigate', { url: 'https://blocked.test' })).rejects.toThrow('denied');
    await expect(host.call({ sessionId: 'a' }, 'browser_evaluate', { function: '() => 1' })).rejects.toThrow('approval');
    expect(createClient).toHaveBeenCalledTimes(1);
    await host.disposeAll();
  });

  it('uses one-time upload grants scoped to the owning session', async () => {
    const { host } = harness();
    const uploadPath = '/tmp/fauna-upload.txt';
    await host.approveUploads({ sessionId: 'a' }, [uploadPath]);
    await expect(host.call({ sessionId: 'b' }, 'browser_file_upload', { paths: [uploadPath] })).rejects.toThrow('not approved');
    await expect(host.call({ sessionId: 'a' }, 'browser_file_upload', { paths: [uploadPath] })).resolves.toMatchObject({ deferred: false });
    await expect(host.call({ sessionId: 'a' }, 'browser_file_upload', { paths: [uploadPath] })).rejects.toThrow('not approved');
    await host.disposeAll();
  });

  it('returns resumable deferred results and rejects cross-session waits', async () => {
    let resolveCall;
    const pending = new Promise(resolve => { resolveCall = resolve; });
    const { host, clients } = harness({ deferMs: 0 });
    await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    clients.get('a').callTool.mockReturnValueOnce(pending);
    const deferred = await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    expect(deferred).toMatchObject({ deferred: true, sessionId: 'a' });
    await expect(host.wait({ sessionId: 'b' }, deferred.resultId)).rejects.toThrow('not found');
    resolveCall({ content: [{ type: 'text', text: 'ready' }] });
    await expect(host.wait({ sessionId: 'a' }, deferred.resultId)).resolves.toMatchObject({
      deferred: false,
      result: { _fauna: { sessionId: 'a' } },
    });
    await host.disposeAll();
  });

  it('evicts the oldest session at capacity and tears down on cancellation', async () => {
    const { host, clients } = harness({ maxSessions: 1, deferMs: 0 });
    await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    await host.call({ sessionId: 'b' }, 'browser_snapshot', {});
    expect(clients.get('a').close).toHaveBeenCalledWith('capacity');

    clients.get('b').callTool.mockImplementationOnce(() => new Promise(() => {}));
    const deferred = await host.call({ sessionId: 'b' }, 'browser_snapshot', {});
    expect(await host.cancel({ sessionId: 'b' }, deferred.resultId)).toBe(true);
    expect(clients.get('b').close).toHaveBeenCalledWith('cancelled');
    expect(host.status().activeSessions).toBe(0);
    await host.disposeAll();
  });

  it('tears down a session when its owning request is aborted', async () => {
    const { host, clients } = harness({ deferMs: 10_000 });
    await host.call({ sessionId: 'a' }, 'browser_snapshot', {});
    let markStarted;
    const started = new Promise(resolve => { markStarted = resolve; });
    clients.get('a').callTool.mockImplementationOnce(() => {
      markStarted();
      return new Promise(() => {});
    });
    const controller = new AbortController();
    const call = host.call({ sessionId: 'a' }, 'browser_snapshot', {}, { signal: controller.signal, deferMs: 10_000 });
    await started;
    controller.abort();
    await expect(call).rejects.toThrow('cancelled');
    expect(clients.get('a').close).toHaveBeenCalledWith('cancelled');
    expect(host.status().activeSessions).toBe(0);
    await host.disposeAll();
  });
});