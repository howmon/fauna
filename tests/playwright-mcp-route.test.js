import http from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerPlaywrightMcpRoutes } from '../server/routes/playwright-mcp.js';

let server;
let baseUrl;
let handles;
let clients;

async function post(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  clients = new Map();
  const app = express();
  handles = registerPlaywrightMcpRoutes(app, {
    express,
    require: { resolve: vi.fn(() => '/unused') },
    createClient: vi.fn(async identity => {
      const client = {
        identity,
        callTool: vi.fn(async (tool, args) => ({ content: [{ type: 'text', text: `${identity.sessionId}:${tool}:${JSON.stringify(args)}` }] })),
        close: vi.fn(async () => {}),
      };
      clients.set(identity.sessionId, client);
      return client;
    }),
  });
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await handles.cleanup();
  await new Promise(resolve => server.close(resolve));
});

describe('Playwright MCP routes', () => {
  it('prewarms the default scoped browser session for eager desktop startup', async () => {
    const result = await handles.prewarm();
    expect(result._fauna.sessionId).toBe('desktop-default');
    expect(clients.get('desktop-default').callTool).toHaveBeenCalledWith('browser_snapshot', {});
  });

  it('isolates calls and metadata by conversation session', async () => {
    const first = await post('/api/playwright-mcp/call', {
      sessionId: 'conversation-a', projectId: 'project-a', runId: 'run-a',
      tool: 'browser_snapshot', args: {},
    });
    const second = await post('/api/playwright-mcp/call', {
      sessionId: 'conversation-b', tool: 'browser_snapshot', args: {},
    });
    expect(first).toMatchObject({ status: 200, body: { _fauna: { sessionId: 'conversation-a' } } });
    expect(second).toMatchObject({ status: 200, body: { _fauna: { sessionId: 'conversation-b' } } });
    expect(clients.get('conversation-a').identity).toMatchObject({ projectId: 'project-a', runId: 'run-a' });
    expect(clients.size).toBe(2);
  });

  it('rejects unknown, unsafe, and unapproved sensitive calls at the route boundary', async () => {
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_unknown', args: {},
    })).status).toBe(400);
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_navigate', args: { url: 'javascript:alert(1)' },
    })).status).toBe(400);
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_evaluate', args: { function: '() => 1' },
    })).status).toBe(403);
    expect(clients.get('a').callTool).not.toHaveBeenCalled();
  });

  it('requires a one-time upload grant from the same session', async () => {
    const uploadPath = '/tmp/fauna-route-upload.txt';
    expect((await post('/api/playwright-mcp/uploads/approve', { sessionId: 'a', paths: [uploadPath] })).status).toBe(200);
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'b', tool: 'browser_file_upload', args: { paths: [uploadPath] },
    })).status).toBe(403);
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_file_upload', args: { paths: [uploadPath] },
    })).status).toBe(200);
    expect((await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_file_upload', args: { paths: [uploadPath] },
    })).status).toBe(403);
  });

  it('resumes deferred results only in the owning session', async () => {
    await post('/api/playwright-mcp/call', { sessionId: 'a', tool: 'browser_snapshot', args: {} });
    let resolveCall;
    clients.get('a').callTool.mockReturnValueOnce(new Promise(resolve => { resolveCall = resolve; }));
    const deferred = await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_snapshot', args: {}, deferMs: 0,
    });
    expect(deferred).toMatchObject({ status: 202, body: { deferred: true, sessionId: 'a' } });
    expect((await post('/api/playwright-mcp/wait', {
      sessionId: 'b', resultId: deferred.body.resultId, waitMs: 0,
    })).status).toBe(404);
    resolveCall({ content: [{ type: 'text', text: 'ready' }] });
    const completed = await post('/api/playwright-mcp/wait', {
      sessionId: 'a', resultId: deferred.body.resultId,
    });
    expect(completed).toMatchObject({ status: 200, body: { _fauna: { sessionId: 'a' } } });
  });

  it('cancels pending work and disposes owned clients', async () => {
    await post('/api/playwright-mcp/call', { sessionId: 'a', tool: 'browser_snapshot', args: {} });
    clients.get('a').callTool.mockImplementationOnce(() => new Promise(() => {}));
    const deferred = await post('/api/playwright-mcp/call', {
      sessionId: 'a', tool: 'browser_snapshot', args: {}, deferMs: 0,
    });
    const cancelled = await post('/api/playwright-mcp/cancel', {
      sessionId: 'a', resultId: deferred.body.resultId,
    });
    expect(cancelled).toMatchObject({ status: 200, body: { cancelled: true } });
    expect(clients.get('a').close).toHaveBeenCalled();
  });
});