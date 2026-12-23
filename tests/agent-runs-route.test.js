import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunStore } from '../server/lib/run-store.js';
import { registerAgentRunRoutes, runToTranscriptV2 } from '../server/routes/agent-runs.js';

const dirs = [];

function setup() {
  const routes = new Map();
  const app = {
    get(route, handler) { routes.set(`GET ${route}`, handler); },
    post(route, handler) { routes.set(`POST ${route}`, handler); },
  };
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-agent-routes-'));
  dirs.push(configDir);
  const runStore = createRunStore({ configDir });
  registerAgentRunRoutes(app, { runStore });
  return { routes, runStore };
}

function response() {
  return {
    statusCode: 200, body: null, output: '', headers: {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(name, value) { this.headers[name] = value; },
    flushHeaders() {},
    write(chunk) { this.output += chunk; },
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('agent run routes', () => {
  it('restores the final answer after 5000 events without dispatching client calls or leaking another turn', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'long', conversationId: 'c', projectId: 'p', turnId: 't' });
    runStore.append('long', 'client_tool_pending', { args: { text: 'PRIVATE' } });
    fs.appendFileSync(path.join(dirs.at(-1), 'runs/long.jsonl'), Array.from({ length: 5000 },
      (_, index) => JSON.stringify({ id: index + 3, runId: 'long', type: 'progress', data: {} }) + '\n').join(''));
    runStore.update('long', { nextEventId: 5003 });
    runStore.append('long', 'content', { content: 'Final answer' });
    runStore.setStatus('long', 'completed');
    const load = query => {
      const res = response();
      routes.get('GET /api/agent-runs/:id/chat-view')({ params: { id: 'long' },
        query: { conversationId: 'c', projectId: 'p', turnId: 't', ...query } }, res);
      return res;
    };
    const view = load().body;
    expect(view).toMatchObject({ content: 'Final answer', cursor: 5004, status: 'completed' });
    expect(JSON.stringify(view)).not.toContain('PRIVATE');
    expect(load({ after: view.cursor }).body).toEqual({ unchanged: true });
    expect(load({ projectId: 'other' }).statusCode).toBe(404);
    expect(load({ turnId: 'other' }).statusCode).toBe(404);
    const stream = response();
    let close;
    routes.get('GET /api/agent-runs/:id/stream')({ params: { id: 'long' }, query: { after: 2 },
      on(name, listener) { if (name === 'close') close = listener; } }, stream);
    try {
      runStore.append('long', 'notice', { message: 'live' });
      expect([...stream.output.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])))
        .toEqual(Array.from({ length: 5003 }, (_, i) => i + 3));
    } finally { close(); }
  });

  it('returns the applied receipt on retry and rejects a conflicting steering message', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'live' });
    const submit = text => {
      const res = response();
      routes.get('POST /api/agent-runs/:id/controls')({
        params: { id: 'live' }, body: { action: 'steer', payload: { text, clientId: 'client-1' } },
      }, res);
      return res;
    };
    const original = submit('Check the total');
    runStore.takeControls('live');
    expect(submit('Check the total').body.control).toMatchObject({ id: original.body.control.id, status: 'applied' });
    expect(submit('Different task').statusCode).toBe(409);
    expect(runStore.takeControls('live')).toEqual([]);
  });

  it('replays only events newer than the requested cursor', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'run-1' });
    runStore.append('run-1', 'content', { content: 'hello' });
    const req = { params: { id: 'run-1' }, query: { after: '1' }, headers: {}, on() {} };
    const res = response();
    routes.get('GET /api/agent-runs/:id/events')(req, res);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].data.content).toBe('hello');
  });

  it('queues controls and resolves persisted pauses', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'run-2' });
    const pause = runStore.pause('run-2', { prompt: 'Proceed?' });

    const controlRes = response();
    routes.get('POST /api/agent-runs/:id/controls')(
      { params: { id: 'run-2' }, body: { action: 'steer', payload: { text: 'Use tests' } } }, controlRes
    );
    expect(controlRes.statusCode).toBe(202);

    const pauseRes = response();
    routes.get('POST /api/agent-runs/:id/pauses/:pauseId/resolve')(
      { params: { id: 'run-2', pauseId: pause.id }, body: { decision: 'allow', finalize: true } }, pauseRes
    );
    expect(pauseRes.body.pause.resolution.decision).toBe('allow');
    expect(runStore.get('run-2').status).toBe('completed');
  });

  it('binds a tool decision to the pending approval and cannot finalize the run through it', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'approval' });
    const pause = runStore.pause('approval', { payload: { toolName: 'fauna_browser' }, expiresAt: Date.now() + 60000 });
    const decide = (pauseId, body) => {
      const res = response();
      routes.get('POST /api/agent-runs/:id/pauses/:pauseId/resolve')({ params: { id: 'approval', pauseId }, body }, res);
      return res.statusCode;
    };
    expect(decide('stale', { decision: 'allow' })).toBe(409);
    expect(decide(pause.id, { decision: 'allow', finalize: true })).toBe(409);
    expect(decide(pause.id, { decision: 'responded' })).toBe(409);
    expect(runStore.get('approval').status).toBe('paused');
    expect(decide(pause.id, { decision: 'deny' })).toBe(200);
    expect(decide(pause.id, { decision: 'allow' })).toBe(409);
    expect(runStore.get('approval').status).toBe('running');
  });

  it('aggregates run analytics', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'run-3', projectId: 'p1' });
    runStore.append('run-3', 'model.response', { promptTokens: 7, completionTokens: 3 });
    runStore.setStatus('run-3', 'completed');
    const res = response();
    routes.get('GET /api/agent-runs/analytics')({ query: { projectId: 'p1' } }, res);
    expect(res.body).toMatchObject({ runs: 1, completed: 1, promptTokens: 7, completionTokens: 3 });
  });

  it('exports a run as OTLP JSON', () => {
    const { routes, runStore } = setup();
    runStore.create({ id: 'run-export', kind: 'chat' });
    runStore.append('run-export', 'content', { content: 'hello' });
    runStore.setStatus('run-export', 'completed');
    const res = response();
    routes.get('GET /api/agent-runs/:id/export')({ params: { id: 'run-export' }, query: { format: 'otlp' } }, res);
    const span = res.body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.name).toBe('chat run');
    expect(span.events.map(event => event.name)).toContain('content');
    expect(res.headers['Content-Disposition']).toContain('run-export.otlp.json');
  });

  it('exports structured transcript v2 without embedding raw evidence', () => {
    const { runStore } = setup();
    runStore.create({ id: 'run-transcript', kind: 'chat' });
    runStore.append('run-transcript', 'model.response', { promptTokens: 10, completionTokens: 5 });
    runStore.append('run-transcript', 'evidence.stored', { hash: 'abc123', chars: 10000 });
    runStore.setStatus('run-transcript', 'completed');
    const transcript = runToTranscriptV2(runStore.summary('run-transcript'), runStore.events('run-transcript'));
    expect(transcript).toMatchObject({ formatVersion: 2, format: 'fauna.transcript.v2' });
    expect(transcript.summary).toMatchObject({ modelRounds: 1, usage: { promptTokens: 10, completionTokens: 5 } });
    expect(transcript.evidence).toEqual([{ hash: 'abc123', chars: 10000 }]);
    expect(JSON.stringify(transcript)).not.toContain('raw article body');
  });
});
