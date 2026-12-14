import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const store = new Map();
const events = [];
const settleRoutingOutcomes = vi.fn();

vi.mock('../task-manager.js', () => ({
  getTask: vi.fn((id) => store.get(id) || null),
  updateTask: vi.fn((id, patch) => {
    const task = store.get(id);
    if (task) store.set(id, { ...task, ...patch });
    return store.get(id) || null;
  }),
  completeTask: vi.fn((id, result) => {
    const task = store.get(id);
    if (task) store.set(id, { ...task, status: 'completed', result });
    return store.get(id) || null;
  }),
  failTask: vi.fn((id, error) => {
    const task = store.get(id);
    if (task) store.set(id, { ...task, status: 'failed', error });
    return store.get(id) || null;
  }),
}));

vi.mock('../lib/routing-evidence.js', () => ({
  recordRoutingOutcomesForRun: settleRoutingOutcomes,
}));

const runner = await import('../task-runner.js');
const runStore = {
  create: vi.fn(() => ({ id: 'run-parent' })),
  append: vi.fn(),
  setStatus: vi.fn(),
  takeControls: vi.fn(() => []),
};

function sse(eventsList) {
  return eventsList.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join('');
}

let originalFetch;

beforeEach(() => {
  store.clear();
  events.length = 0;
  settleRoutingOutcomes.mockClear();
  originalFetch = globalThis.fetch;
  runner.setRunStore(runStore);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  runner.setRunStore(null);
  vi.restoreAllMocks();
});

describe('task-runner chat parity', () => {
  it('passes project autonomous context into loopback chat calls and accepts DONE', async () => {
    let body = null;
    store.set('t1', {
      id: 't1', title: 'Card work', kind: 'cron', projectId: 'proj-1',
      permissions: { shell: { cwd: '/tmp/proj' } }, maxSteps: 3, timeout: 30000,
    });
    globalThis.fetch = vi.fn(async (_url, opts) => {
      body = JSON.parse(opts.body);
      return new Response(sse([
        { type: 'content', content: 'DONE: shipped and verified' },
        { type: 'task_result', status: 'DONE', content: 'DONE: shipped and verified',
          verification: { ok: true, command: 'node --test fixture.test.js', exitCode: 0 } },
        { type: 'done', finish_reason: 'stop' },
      ]));
    });

    await runner.runTask('t1');

    expect(body).toMatchObject({
      projectId: 'proj-1',
      runId: 't1',
      autonomousMode: true,
      headlessTask: true,
    });
    expect(settleRoutingOutcomes).toHaveBeenCalledWith('t1', expect.objectContaining({
      projectId: 'proj-1',
      verified: true,
      verifier: 'autonomous-task-completion',
    }));
    expect(body.parentRunId).toBe('run-parent');
    expect(store.get('t1').status).toBe('completed');
    expect(store.get('t1').result.summary).toBe('shipped and verified');
    expect(store.get('t1').result.verification).toMatchObject({ ok: true, exitCode: 0 });
  });

  it('does not fold tool_output into assistant completion text', async () => {
    store.set('t2', {
      id: 't2', title: 'Card work', kind: 'cron', projectId: 'proj-1',
      permissions: { shell: true }, maxSteps: 3, timeout: 30000,
    });
    globalThis.fetch = vi.fn(async () => new Response(sse([
      { type: 'tool_output', output: 'stdout that should stay observational\n' },
      { type: 'content', content: 'DONE: final summary only' },
      { type: 'task_result', status: 'DONE', content: 'DONE: final summary only' },
    ])));

    await runner.runTask('t2');

    expect(store.get('t2').status).toBe('completed');
    expect(store.get('t2').result.summary).toBe('final summary only');
  });

  it('settles routed decisions as failed when the autonomous task fails', async () => {
    store.set('t3', {
      id: 't3', title: 'Failing work', kind: 'cron', projectId: 'proj-2',
      permissions: { shell: true }, maxSteps: 3, timeout: 30000,
    });
    globalThis.fetch = vi.fn(async () => new Response(sse([
      { type: 'content', content: 'TASK_FAILED: verifier rejected the result' },
    ])));

    await runner.runTask('t3');

    expect(store.get('t3').status).toBe('failed');
    expect(settleRoutingOutcomes).toHaveBeenCalledWith('t3', expect.objectContaining({
      projectId: 'proj-2',
      verified: false,
      verifier: 'autonomous-task-failure',
    }));
  });

  it('uses the host final decision instead of a rejected streamed DONE', async () => {
    store.set('t4', {
      id: 't4', title: 'Fix code', kind: 'cron', permissions: { shell: { cwd: '/tmp/proj' } },
      qa: { command: 'npm test' }, maxSteps: 3, timeout: 30000,
    });
    globalThis.fetch = vi.fn(async (_url, opts) => {
      expect(JSON.parse(opts.body)).toMatchObject({
        taskCwd: '/tmp/proj', shellEnabled: true, qa: { command: 'npm test' },
      });
      return new Response(sse([
        { type: 'content', content: 'DONE: implemented' },
        { type: 'content', content: '\nDONE: repaired' },
        { type: 'task_result', status: 'BLOCKED', content: 'Tests failed with exit code 1' },
      ]));
    });
    await runner.runTask('t4');
    expect(store.get('t4')).toMatchObject({ status: 'failed', error: 'Tests failed with exit code 1' });
  });

  it.each([true, false])('blocks stale DONE for UI work with buffered=%s', async buffered => {
    store.set('ui', { id: 'ui', title: 'Fix sidebar UI', kind: 'cron',
      permissions: { shell: true, browser: false }, kanban: { cardId: 'card-ui' },
      maxSteps: 1, timeout: 30000 });
    globalThis.fetch = vi.fn(async (_url, opts) => {
      expect(JSON.parse(opts.body)).toMatchObject({ browserEnabled: false, workItemId: 'card-ui' });
      const text = sse([
        { type: 'content', content: 'DONE: fixed UI' },
        { type: 'task_result', status: 'BLOCKED', content: 'DONE: stale claim, browser unavailable',
          verification: { ok: false, browser: { ok: false } } },
        { type: 'content', content: 'DONE: another stale completion' },
      ]);
      return buffered ? { ok: true, text: async () => text } : new Response(text);
    });
    await runner.runTask('ui');
    expect(store.get('ui').status).toBe('failed');
    expect(store.get('ui').verification.browser.ok).toBe(false);
  });

  it.each([true, false])('rejects completion without a host task result, buffered=%s', async buffered => {
    store.set('unconfirmed', { id: 'unconfirmed', title: 'Fix code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 30000 });
    globalThis.fetch = vi.fn(async () => {
      const text = sse([{ type: 'content', content: 'DONE: tests passed' }, { type: 'done', finish_reason: 'stop' }]);
      return buffered ? { ok: true, text: async () => text } : new Response(text);
    });
    await runner.runTask('unconfirmed');
    expect(store.get('unconfirmed')).toMatchObject({ status: 'failed', error: expect.stringContaining('authoritative task result') });
  });

  it('does not accept a legacy colon-free completion marker without a host result', async () => {
    store.set('legacy', { id: 'legacy', title: 'Inspect code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 30000 });
    globalThis.fetch = vi.fn(async () => new Response(sse([
      { type: 'content', content: 'TASK_COMPLETE claimed completion' },
      { type: 'done', finish_reason: 'stop' },
    ])));
    await runner.runTask('legacy');
    expect(store.get('legacy')).toMatchObject({ status: 'failed', error: expect.stringContaining('authoritative task result') });
  });

  it.each([
    { terminalEvents: [{ type: 'error', error: 'Provider connection lost' }, { type: 'done', finish_reason: 'stop' }] },
    { terminalEvents: [{ type: 'task_result', status: 'DONE', content: 'DONE: claimed success' }, { type: 'done', finish_reason: 'tool_limit' }] },
  ])('does not accept stale completion after a failed execution: %j', async ({ terminalEvents }) => {
    store.set('failed-stream', { id: 'failed-stream', title: 'Fix code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 30000 });
    globalThis.fetch = vi.fn(async () => new Response(sse([
      { type: 'content', content: 'DONE: stale success' }, ...terminalEvents,
    ])));
    await runner.runTask('failed-stream');
    expect(store.get('failed-stream').status).toBe('failed');
    expect(store.get('failed-stream').error).toMatch(/Provider connection lost|tool_limit/);
  });

  it.each([null, { ok: false, command: 'npm test' }, { ok: true, command: 'unrelated check', exitCode: 0 },
    { ok: true, command: 'npm test', exitCode: 1 }, { ok: true, command: 'npm test', exitCode: 0, timedOut: true }])(
    'rejects a configured QA gate without matching successful evidence: %j', async verification => {
      store.set('qa', { id: 'qa', title: 'Fix code', kind: 'cron', permissions: { shell: true },
        qa: { command: 'npm test' }, maxSteps: 1, timeout: 30000 });
      globalThis.fetch = vi.fn(async () => new Response(sse([
        { type: 'task_result', status: 'DONE', content: 'DONE: claimed success', verification },
        { type: 'done', finish_reason: 'stop' },
      ])));
      await runner.runTask('qa');
      expect(store.get('qa')).toMatchObject({ status: 'failed', error: expect.stringContaining('configured QA command') });
    },
  );

  it('retains matching successful host QA evidence', async () => {
    store.set('passed-qa', { id: 'passed-qa', title: 'Inspect code', kind: 'cron', permissions: { shell: true },
      qa: { command: 'npm test' }, maxSteps: 1, timeout: 30000 });
    const verification = { ok: true, command: 'npm test', exitCode: 0, cwd: '/tmp/fixture' };
    globalThis.fetch = vi.fn(async () => new Response(sse([
      { type: 'task_result', status: 'DONE', content: 'DONE: inspected and tested', verification },
      { type: 'done', finish_reason: 'stop' },
    ])));
    await runner.runTask('passed-qa');
    expect(store.get('passed-qa')).toMatchObject({ status: 'completed', result: { verification } });
    expect(globalThis.fetch).toHaveBeenCalledOnce();
  });

  it('rejects malformed stream evidence even when a later result claims success', async () => {
    store.set('malformed', { id: 'malformed', title: 'Inspect code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 30000 });
    globalThis.fetch = vi.fn(async () => new Response('data: {broken}\n\n' + sse([
      { type: 'task_result', status: 'DONE', content: 'DONE: claimed success', verification: { ok: true } },
    ])));
    await runner.runTask('malformed');
    expect(store.get('malformed')).toMatchObject({ status: 'failed', error: expect.stringContaining('Invalid chat stream event') });
  });

  it('finishes at the SSE terminal event rather than waiting for the connection to close', async () => {
    store.set('open-stream', { id: 'open-stream', title: 'Inspect code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 1000 });
    const cancel = vi.fn();
    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse([
          { type: 'task_result', status: 'DONE', content: 'DONE: inspected fixture',
            verification: { ok: true, command: 'fixture inspection' } },
          { type: 'done', finish_reason: 'stop' },
        ])));
      },
      cancel,
    })));
    await runner.runTask('open-stream');
    expect(store.get('open-stream').status).toBe('completed');
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('enforces the whole-task deadline during a stalled chat stream', async () => {
    store.set('deadline', { id: 'deadline', title: 'Inspect code', kind: 'cron',
      permissions: { shell: true }, maxSteps: 1, timeout: 1000 });
    const cancel = vi.fn();
    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      start() {},
      cancel,
    })));
    await runner.runTask('deadline');
    expect(store.get('deadline')).toMatchObject({ status: 'failed', error: expect.stringContaining('deadline exceeded') });
    expect(cancel).toHaveBeenCalledOnce();
  });
});
