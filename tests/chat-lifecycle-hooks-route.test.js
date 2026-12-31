import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStatusProcessContext, isStatusOnlyTurn, registerChatRoute, isInlineMediaRequest } from '../server/routes/chat.js';
import { endsWithPhpUnit } from '../lib/verification-command.js';
import { createRunStore } from '../server/lib/run-store.js';
import { chatWake } from '../server/lib/chat-wake.js';
import { browserApi } from '../lib/browser-api.js';
import { SessionActionLimiter } from '../server/lib/session-action-limiter.js';
import { createConversationStore } from '../server/lib/conversation-store.js';
import * as shellRunner from '../server/lib/shell-runner.js';
import * as projectManager from '../project-manager.js';
import * as memoryStore from '../memory-store.js';
import * as selfTools from '../self-tools.js';
import * as outputCache from '../server/lib/tool-output-cache.js';
import { startEvaluationRuntime } from '../scripts/agent-quality-runtime.mjs';
import { FAUNA_CORE_GUIDELINES, FAUNA_FRONTEND_QUALITY } from '../server/prompts/core-guidelines.js';
import { buildTaskRequirements } from '../server/lib/task-requirements.js';

const llm = vi.hoisted(() => ({ create: vi.fn(), supportsTools: false, providerId: 'test' }));

describe('status-only truth grounding', () => {
  it('recognizes persisted intent and plain status questions', () => {
    expect(isStatusOnlyTurn([{ role: 'user', content: 'continue', turnIntent: 'status' }])).toBe(true);
    expect(isStatusOnlyTurn([{ role: 'user', content: 'where are we?\n\n[Current date and time: Tuesday]' }])).toBe(true);
    expect(isStatusOnlyTurn([{ role: 'user', content: 'continue', turnIntent: 'continue' }])).toBe(false);
    expect(isStatusOnlyTurn([{ role: 'user', content: 'whats pending?' }])).toBe(true);
    expect(isStatusOnlyTurn([{ role: 'user', content: 'where are we in the plan? Continue implementation.' }])).toBe(false);
  });

  it('distinguishes pending work from a verified active command', () => {
    const idle = buildStatusProcessContext({ items: [] }, { conversationId: 'conv-1' });
    expect(idle).toContain('No host-tracked command or test is currently running');
    expect(idle).toContain('pending, incomplete, or unverified work is NOT in progress');

    const active = buildStatusProcessContext({ items: [{
      conversationId: 'conv-1', projectId: 'project-1', status: 'running', command: 'bun test',
    }] }, { conversationId: 'conv-1' });
    expect(active).toContain('running: bun test');
    expect(active).not.toContain('NOT in progress');
  });
});

vi.mock('../server/llm/registry.js', () => ({
  getLLMClient: vi.fn(() => ({
    client: { chat: { completions: { create: llm.create } } },
    providerId: llm.providerId,
    supports: { tools: llm.supportsTools, vision: !!llm.vision, streaming: true, usageEvents: false },
  })),
}));

function makeTmpDir() {
  return fs.mkdtempSync(path.join(process.cwd(), '.fauna-chat-hooks-'));
}

function write(filePath, body) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body, 'utf8');
}

function makeFakeApp() {
  const routes = new Map();
  return {
    get(pathName, ...handlers) { routes.set('GET ' + pathName, handlers); },
    post(pathName, ...handlers) { routes.set('POST ' + pathName, handlers); },
    async invoke(method, pathName, req = {}) {
      const handlers = routes.get(method.toUpperCase() + ' ' + pathName);
      if (!handlers) throw new Error('No route ' + method + ' ' + pathName);
      const res = makeFakeSseRes(req.onEvent);
      const list = Array.isArray(handlers) ? handlers : [handlers];
      let index = 0;
      const next = async () => {
        const handler = list[index++];
        if (handler) await handler({ query: {}, body: {}, ...req }, res, next);
      };
      await next();
      return res;
    },
  };
}

function makeFakeSseRes(onEvent) {
  const emitter = new EventEmitter();
  return {
    statusCode: 200,
    headers: null,
    chunks: [],
    writableEnded: false,
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    disconnect() { emitter.emit('close'); },
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this; },
    write(chunk) {
      this.chunks.push(String(chunk));
      if (onEvent) for (const event of parseSse([String(chunk)])) onEvent(event, this);
      return true;
    },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    end() { this.writableEnded = true; emitter.emit('finish'); },
  };
}

function makeDeps(workspaceRoot) {
  return {
    figma: {
      listFiles: vi.fn(() => []),
      getMcpTools: vi.fn(async () => []),
      executeToolDef: { type: 'function', function: { name: 'figma_execute' } },
      log: vi.fn(),
    },
    customMcp: null,
    agentsDir: path.join(workspaceRoot, '.agents'),
    workspaceRoot,
    userConfigDir: path.join(workspaceRoot, '.user-config'),
    userHome: workspaceRoot,
    callPlaywrightMcpTool: vi.fn(),
    setActiveModel: vi.fn(),
    shellBin: '/bin/zsh',
    augmentedPath: process.env.PATH,
  };
}

function parseSse(chunks) {
  return chunks.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
}

function mockTextStream(text = 'ok') {
  llm.create.mockResolvedValue((async function* () {
    yield { choices: [{ delta: { content: text }, finish_reason: null }] };
    yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
  })());
}

function mockToolCallStream(name, args, callId = 'call_read_1') {
  return (async function* () {
    yield { choices: [{ delta: { tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] };
    yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
  })();
}

function mockNarratedToolCallStream(text, name, args) {
  return (async function* () {
    yield { choices: [{ delta: { content: text }, finish_reason: null }] };
    yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_narrated_1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] };
    yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
  })();
}

function mockStopStream(text) {
  return (async function* () {
    yield { choices: [{ delta: { content: text }, finish_reason: null }] };
    yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
  })();
}

describe('POST /api/chat lifecycle hooks', () => {
  let workspaceRoot;
  let app;

  beforeEach(() => {
    workspaceRoot = makeTmpDir();
    app = makeFakeApp();
    llm.create.mockReset();
    llm.supportsTools = false;
    llm.providerId = 'test';
    registerChatRoute(app, makeDeps(workspaceRoot));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
  });

  const summaryOnly = '```reasoning-summary\n- Resume the interrupted tenant upload verification\n```';

  it.each([[undefined, true], ['0', false], ['1', true]])('gates live browser reads and never journals dispatch tickets (flag %s)', async (flag, enabled) => {
    vi.stubEnv('FAUNA_BROWSER_API', flag);
    onTestFinished(() => vi.unstubAllEnvs());
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'describe', target: 'internal' }))
      .mockImplementation(() => mockStopStream('No verified application outcome.'));
    const owner = { runId: 'read-run', turnId: 'turn-1', conversationId: 'origin', projectId: null };
    const res = await app.invoke('POST', '/api/chat', {
      body: { ...owner, browserApiVersion: 1, usePlaywrightMCP: true,
        messages: [{ role: 'user', content: 'Inspect the current browser controls.' }] },
      onEvent(event) {
        if (event.type === 'browser_read_pending') void browserApi.receive({}, { ownedGuest: () => null },
          { ...owner, ...event.ticket, phase: 'cancel' });
      },
    });
    const events = parseSse(res.chunks);
    expect(events.filter(e => e.type === 'browser_read_pending')).toHaveLength(Number(enabled));
    expect(events.some(e => e.type === 'client_tool_pending')).toBe(false);
    expect(JSON.stringify(llm.create.mock.calls[0][0].tools).includes('Native v1')).toBe(enabled);
    expect(JSON.stringify(runStore.events(owner.runId))).not.toContain('browser_read_pending');
    expect(JSON.stringify(llm.create.mock.calls[1][0].messages)).toContain(enabled ? 'target_changed' : 'permission_denied');
  });

  it.each(['allow', 'deny', 'cancel'])('settles a durable browser permission once on %s', async decision => {
    vi.stubEnv('FAUNA_PROMPT_PERMISSION', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.supportsTools = true;
    const execute = vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue('{"ok":true}');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'evaluate', script: 'document.title' }))
      .mockImplementation(() => mockStopStream('Browser request ended.'));
    let pause;
    const result = await app.invoke('POST', '/api/chat', {
      body: { runId: 'browser-approval', conversationId: 'origin', messages: [{ role: 'user', content: 'Read the browser page title.' }] },
      onEvent(event) {
        if (event.type !== 'tool_permission_request') return;
        pause = runStore.get('browser-approval').pause;
        if (decision === 'cancel') runStore.enqueueControl('browser-approval', 'cancel');
        else runStore.resolvePause('browser-approval', event.callId, { decision });
      },
    });
    expect(pause).toMatchObject({ type: 'approval', payload: { toolName: 'fauna_browser' } });
    expect(execute).toHaveBeenCalledTimes(decision === 'allow' ? 1 : 0);
    expect(parseSse(result.chunks).filter(event => event.type === 'tool_permission_resolved')).toHaveLength(1);
    expect(runStore.resolvePause('browser-approval', pause.id, { decision: 'allow' })).toBeNull();
  });

  it.each([true, false])('coordinates file writes across conversations (shared workspace: %s)', async shared => {
    llm.supportsTools = true;
    const otherRoot = path.join(workspaceRoot, 'other');
    fs.mkdirSync(otherRoot);
    let active = 0;
    let peak = 0;
    const overlap = Promise.withResolvers();
    const execute = vi.spyOn(selfTools, 'executeSelfTool').mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      if (active === 2) overlap.resolve();
      if (shared) await new Promise(resolve => setTimeout(resolve, 50));
      else await overlap.promise;
      active--;
      return '{"ok":true}';
    });
    llm.create.mockImplementation(({ messages }) => messages.some(m => m.role === 'tool')
      ? mockStopStream('BLOCKED: The requested check is unavailable in the fixture.')
      : mockToolCallStream('fauna_write_file', { path: 'same.txt', content: 'value' }));
    await Promise.all(['first', 'second'].map(conversationId => app.invoke('POST', '/api/chat', { body: {
      conversationId, taskCwd: shared || conversationId === 'first' ? workspaceRoot : otherRoot,
      messages: [{ role: 'user', content: 'Write same.txt' }],
    } })));
    expect(execute).toHaveBeenCalledTimes(2);
    expect(peak).toBe(shared ? 1 : 2);
  });

  it('keeps one foreground owner through disconnect while other conversations can run', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    const psRelease = vi.fn();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, psRelease });
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    llm.create.mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      return mockStopStream('First answer');
    }).mockImplementation(() => mockStopStream('Another answer'));
    const submit = (runId, conversationId = 'shared') => app.invoke('POST', '/api/chat', {
      onEvent(event, res) { if (runId === 'first' && event.type === 'run_started') res.disconnect(); },
      body: {
      runId, conversationId, messages: [{ role: 'user', content: 'Summarize the report' }],
    } });
    const first = submit('first');
    await started.promise;
    try {
      expect(psRelease).not.toHaveBeenCalled();
      const conflict = await submit('overlap');
      expect(conflict.statusCode).toBe(409);
      expect(parseSse(conflict.chunks)).toContainEqual(expect.objectContaining({ code: 'conversation_busy' }));
      expect(runStore.get('overlap')).toBeNull();
      expect((await submit('independent', 'other')).statusCode).toBe(200);
    } finally {
      finish.resolve();
      await first;
    }
    expect((await submit('next')).statusCode).toBe(200);
    expect(psRelease).toHaveBeenCalledTimes(3);
    expect(llm.create).toHaveBeenCalledTimes(3);
  });

  it('recovers a graceful shutdown at a model boundary once, without inserting a new user turn', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const store = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore: store });
    const body = { conversationId: 'resume', turnId: 't1', runId: 'working', recoveryMode: 'restart',
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Summarize the report' }] };
    llm.create.mockImplementationOnce(() => {
      store.prepareShutdown(true);
      return mockStopStream('Do not publish this interrupted draft.');
    });
    await app.invoke('POST', '/api/chat', { body });
    expect(store.get('working').shutdown).toMatchObject({ generation: 1, restart: true });
    store.update('working', { runnerPid: 99999999 });
    const next = createRunStore({ configDir: workspaceRoot });
    next.recoverInterruptedChats();
    expect(next.get('working').status).toBe('interrupted');
    const restarted = makeFakeApp();
    registerChatRoute(restarted, { ...makeDeps(workspaceRoot), runStore: next });
    const resume = changes => restarted.invoke('POST', '/api/chat', { body: { ...body, resumeGeneration: 1, ...changes } });
    expect((await resume({ model: 'different' })).statusCode).toBe(409);
    llm.create.mockImplementation(() => mockStopStream('The report is ready.'));
    const resumed = await resume();
    expect(parseSse(resumed.chunks)).toContainEqual(expect.objectContaining({ type: 'content', content: 'The report is ready.' }));
    expect(next.get('working')).toMatchObject({ generation: 2, status: 'completed', turnId: 't1' });
    expect((await resume()).statusCode).toBe(409);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(next.list()).toHaveLength(1);
  });

  it('holds new model work during sleep and honors Stop before repeated wake notifications', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const waiting = vi.spyOn(chatWake, 'whenAwake');
    chatWake.suspend();
    chatWake.suspend();
    try {
      const run = app.invoke('POST', '/api/chat', { body: { conversationId: 'sleep', turnId: 't', runId: 'sleeping',
        messages: [{ role: 'user', content: 'Summarize this report.' }] } });
      await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
      runStore.enqueueControl('sleeping', 'cancel');
      await run;
      chatWake.resume();
      chatWake.resume();
      expect(llm.create).not.toHaveBeenCalled();
      expect(runStore.get('sleeping').status).toBe('cancelled');
    } finally {
      chatWake.resume();
      waiting.mockRestore();
    }
  });

  it('retries a provider abort before headers without a turn ID and preserves the request', async () => {
    llm.create.mockRejectedValueOnce(new DOMException('The operation was aborted', 'AbortError'))
      .mockImplementation(() => mockStopStream('Reconnected.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the missing receipt descriptions.' }],
    } });
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(llm.create.mock.calls[1][0].messages).toContainEqual(expect.objectContaining({
      role: 'user', content: 'Explain the missing receipt descriptions.',
    }));
    const events = parseSse(res.chunks);
    expect(events.filter(e => e.type === 'notice' && e.message.includes('Reconnecting'))).toHaveLength(1);
    expect(events.some(e => e.type === 'content' && e.content.includes('Reconnected.'))).toBe(true);
  });

  it('stops after two provider abort retries and reports the interruption', async () => {
    llm.create.mockRejectedValue(new Error('The operation was aborted'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the receipt.' }],
    } });
    expect(llm.create).toHaveBeenCalledTimes(3);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({
      type: 'error', error: expect.stringContaining('Provider request interrupted after two retries'),
    }));
  }, 10000);

  it('does not retry an abort after streaming visible text', async () => {
    llm.create.mockImplementation(() => (async function* () {
      yield { choices: [{ delta: { content: 'Partial answer' } }] };
      throw new Error('The operation was aborted');
    })());
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the receipt.' }], noTools: true,
    } });
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'content', content: 'Partial answer' }));
    expect(llm.create).toHaveBeenCalledOnce();
  });

  it.each(['ECONNRESET', 'AbortError'])('discards partial tool arguments on a lost provider connection before dispatch: %s', async code => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce((async function* () {
      yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'partial', function: { name: 'fauna_write_file', arguments: '{"path":' } }] } }] };
      if (code === 'AbortError') throw new Error('Connection error', { cause: new DOMException('Interrupted', 'AbortError') });
      throw Object.assign(new Error('socket closed'), { code });
    })()).mockImplementation(() => mockStopStream('Connected again.'));
    const res = await app.invoke('POST', '/api/chat', { body: { conversationId: 'network', turnId: 'n',
      runId: 'lost', messages: [{ role: 'user', content: 'Summarize this report.' }] } });
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(parseSse(res.chunks).filter(e => e.type === 'tool_call')).toEqual([]);
    expect(runStore.get('lost').status).toBe('completed');
  });

  it('does not blindly continue an interrupted mutation or bury its warning on repeated retries', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    runStore.create({ id: 'interrupted', conversationId: 'invoice', status: 'failed' });
    runStore.update('interrupted', { interruption: { unsettled: [
      { toolName: 'fauna_browser', intendedEffect: 'ui_interaction' },
    ] } });
    for (const text of ['Continue', 'Continue']) {
      const res = await app.invoke('POST', '/api/chat', { body: { conversationId: 'invoice',
        messages: [{ role: 'user', content: 'Submit invoice' }, { role: 'user', content: text }] } });
      expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ code: 'action_outcome_unknown' }));
    }
    expect(llm.create).not.toHaveBeenCalled();
    expect(runStore.list()).toHaveLength(1);
  });

  it('permits headless task iterations only for their original owner', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.create.mockImplementation(() => mockStopStream('Task summary'));
    const body = { runId: 'task-1', headlessTask: true, conversationId: 'owner', noTools: true,
      messages: [{ role: 'user', content: 'Summarize task status' }] };
    for (const conversationId of ['owner', 'owner', 'other']) {
      const res = await app.invoke('POST', '/api/chat', { body: { ...body, conversationId } });
      expect(res.statusCode).toBe(conversationId === 'owner' ? 200 : 409);
    }
    expect(llm.create).toHaveBeenCalledTimes(2);
  });

  it('does not start untracked work if durable run creation fails', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    vi.spyOn(runStore, 'create').mockImplementation(() => { throw new Error('Storage unavailable'); });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const res = await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'owner', messages: [{ role: 'user', content: 'Save this report' }],
    } });
    expect(res.statusCode).toBe(500);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ code: 'run_creation_failed' }));
    expect(llm.create).not.toHaveBeenCalled();
  });

  it.each(['running', 'completed', 'failed'])('refuses to re-execute a %s chat run after reconnect', async status => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    const run = runStore.create({ id: 'existing', conversationId: 'source', status });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.create.mockResolvedValue(mockStopStream('Duplicate response'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'source', runId: run.id, messages: [{ role: 'user', content: 'Send the report' }],
    } });
    expect(res.statusCode).toBe(409);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'error', code: 'duplicate_run' }));
    expect(llm.create).not.toHaveBeenCalled();
    expect(runStore.get(run.id)).toEqual(run);
  });

  it('applies steering received during the last model response exactly once before completing', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.supportsTools = true;
    llm.create.mockImplementationOnce(() => {
      runStore.enqueueControl('live-chat', 'steer', { text: 'Focus on totals', clientId: 'queued-1' });
      return mockStopStream('Outdated answer');
    }).mockResolvedValueOnce(mockStopStream('Updated totals'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'chat', runId: 'live-chat', messages: [{ role: 'user', content: 'Describe the report' }],
    } })).chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(llm.create.mock.calls[1][0].messages.filter(m => m.content === '[Run steer] Focus on totals')).toHaveLength(1);
    expect(events.filter(e => e.type === 'steer_applied').map(e => e.clientId)).toEqual(['queued-1']);
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual(['Updated totals']);
  });

  it('resumes the paused checklist after session approval even when the first reply is only a summary', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    const actionLimiter = new SessionActionLimiter({ maxActions: 1 });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, actionLimiter });
    const body = { conversationId: 'tenant', taskCwd: workspaceRoot, isolatedContext: true };
    const goal = 'Check the tenant upload result in upload.log';
    const file = path.join(workspaceRoot, 'upload.log');
    write(file, 'Tenant document stored.');
    const item = { id: 1, title: 'Verify the tenant upload', status: 'in-progress' };
    actionLimiter.reserve('tenant').reservation.record();
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [item] }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'paused-read'))
      .mockResolvedValueOnce(mockStopStream('Waiting for approval.'));
    const paused = await app.invoke('POST', '/api/chat', { body: { ...body, runId: 'pause-upload',
      messages: [{ role: 'user', content: goal }] } });
    const action = parseSse(paused.chunks).find(event => event.type === 'requires_user_action').action;
    const response = action.options.find(option => option.id === 'allow-session').response;
    runStore.resolvePause('pause-upload', action.pauseId, { decision: 'responded', response });
    runStore.setStatus('pause-upload', 'completed', { resumedBy: 'user' });
    llm.create.mockClear();
    llm.create.mockResolvedValueOnce(mockStopStream(summaryOnly))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'real-read'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ ...item, status: 'completed' }] }, 'finish'))
      .mockResolvedValueOnce(mockStopStream('The log confirms the document was stored.'));
    const resumed = await app.invoke('POST', '/api/chat', { body: { ...body, runId: 'resume-upload',
      messages: [{ role: 'user', content: response + '\n\n[Remaining todos from the active plan:\n1. Verify the tenant upload\nContinue working through these unless the user asks for something different.]\n\n[Current date and time: Monday]' }] } });
    const events = parseSse(resumed.chunks);
    expect(events.some(event => event.type === 'tool_activity_result' && event.callId === 'real-read')).toBe(true);
    expect(llm.create.mock.calls[1][0].tool_choice).toMatchObject({ function: { name: 'fauna_read_file' } });
    expect(runStore.get('resume-upload').taskContext).toMatchObject({ continuation: true, goal, requirements: [goal] });
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).toContain(item.title);
    expect(events.filter(event => event.type === 'content').map(event => event.content).join('')).toBe('The log confirms the document was stored.');
    expect(runStore.get('resume-upload').status).toBe('completed');
  });

  it('drafts an illustrated letter in packaged chat without a destination and retains the image on retry', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    llm.vision = true;
    onTestFinished(() => { vi.unstubAllEnvs(); llm.vision = false; });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), workspaceRoot: path.join(workspaceRoot, 'app.asar') });
    const request = 'Create an end of contract letter for Alex, ending Dec 30, 2026. Please include a thank you for their service';
    const answer = 'Dear Alex, your contract ends December 30, 2026. Thank you for your service.';
    llm.create.mockResolvedValueOnce(mockStopStream('')).mockImplementation(() => mockStopStream(answer));
    const res = await app.invoke('POST', '/api/chat', { body: { conversationId: 'letter',
      messages: [{ role: 'user', turnIntent: 'execute', content: request, images: [{ mime: 'image/png', base64: 'aGk=' }] }] } });
    expect(res.statusCode).toBe(200);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'content', content: answer }));
    expect(llm.create).toHaveBeenCalledTimes(2);
    for (const [params] of llm.create.mock.calls) {
      expect(JSON.stringify(params.messages)).toContain('data:image/png;base64,aGk=');
    }
  });

  it('lets the model choose a managed deliverable without granting a packaged chat workspace writes', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    registerChatRoute(app, { ...makeDeps(workspaceRoot), workspaceRoot: path.join(workspaceRoot, 'app.asar') });
    const outside = path.join(workspaceRoot, 'unrequested.js');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { query: 'preserve this draft', projectIntent: 'deliver', format: 'md' }, 'select'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: outside, content: 'no' }, 'denied'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_document', { filename: 'letter.md', content: 'Dear Alex' }, 'document'))
      .mockImplementation(() => mockStopStream('Your letter is ready.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Write a letter and save it to letter.md' }] } })).chunks);
    const output = path.join(workspaceRoot, 'Documents/Fauna/letter.md');
    expect(fs.existsSync(outside)).toBe(false);
    expect(fs.readFileSync(output, 'utf8')).toBe('Dear Alex');
    expect(events).toContainEqual(expect.objectContaining({ type: 'artifact_created', path: output }));
    expect(events.some(e => e.type === 'error')).toBe(false);
  });

  it('recovers a rejected export without a fake code change and verifies the requested document on disk', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, workspaceRoot: path.join(workspaceRoot, 'app.asar') });
    const imagePath = path.join(workspaceRoot, 'logo.png');
    const { default: sharp } = await import('sharp');
    await sharp({ create: { width: 40, height: 12, channels: 3, background: '#008070' } }).png().toFile(imagePath);
    const filename = 'Letter.pdf';
    const output = path.join(workspaceRoot, 'Documents/Fauna', filename);
    const content = 'Dear Alex, thank you for your service.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_offloaded', { hash: 'draft', path: output }, 'bad-export'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { projectIntent: 'deliver', format: 'pdf', query: 'letterhead' }, 'discover'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_document', { filename, content, imagePath }, 'render'))
      .mockImplementation(() => mockStopStream('Your letter is ready.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'contract', runId: 'contract-pdf', messages: [
        { role: 'assistant', content }, { role: 'user', content: 'make it PDF' },
        { role: 'user', content: `Use this logo ${imagePath} at the top.` },
      ] } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'bad-export')?.status).toBe('failed');
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'render')).toMatchObject({ status: 'completed' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'artifact_created', path: output, artType: 'pdf' }));
    expect(runStore.get('contract-pdf')).toMatchObject({ status: 'completed', documentReceipt: { path: output, image: true } });
    expect(runStore.events('contract-pdf').filter(e => e.type === 'tool.effect').map(e => e.data.observedEffect.effect))
      .toEqual(['none', 'none', 'document_created']);
    expect(llm.create).toHaveBeenCalledTimes(4);
  });

  it('does not accept a missing or substituted deliverable after discovery', async () => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { query: 'deliver', projectIntent: 'deliver', format: 'pdf' }, 'select'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_document', { filename: 'other.txt', content: 'other' }, 'wrong'))
      .mockImplementation(() => mockStopStream('The requested file is ready.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Use the same format as before.' }] } })).chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'document_unverified' }));
    expect(events.some(e => e.type === 'artifact_created')).toBe(false);
    expect(events.some(e => e.type === 'content' && e.content.includes('file is ready'))).toBe(false);
  });

  it('accepts direct delivery but rejects a stale receipt before announcing success', async () => {
    llm.supportsTools = true;
    const output = path.join(workspaceRoot, 'Documents/Fauna/note.txt');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_document', { filename: 'note.txt', content: 'Draft' }, 'save'))
      .mockImplementationOnce(() => {
        expect(fs.readFileSync(output, 'utf8')).toBe('Draft');
        fs.writeFileSync(output, 'Other');
        return mockStopStream('Saved.');
      })
      .mockImplementation(() => mockStopStream('Saved.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Keep that as a text document.' }] } })).chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'document_unverified' }));
    expect(events.some(e => e.type === 'artifact_created')).toBe(false);
  });

  it('fails visibly instead of saving a blank success after repeated metadata-only replies', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.create.mockImplementation(() => mockStopStream(summaryOnly + '\n```suggestions\n["Resume"]\n```'));
    const res = await app.invoke('POST', '/api/chat', { body: { runId: 'blank', conversationId: 'blank',
      messages: [{ role: 'user', content: 'Check my mail' }] } });
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(runStore.get('blank').status).toBe('failed');
  });

  it.each(['logged in', 'Continue the unfinished task.'])('restores a sign-in pause and checks the tab after %s', async response => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const url = 'http://127.0.0.1:43127/invoice';
    const report = 'created an invoice of 150k but it shows 0 in the amount ' + url;
    const submit = (runId, content, result) => app.invoke('POST', '/api/chat', {
      body: { runId, conversationId: 'invoice-login', taskCwd: workspaceRoot, messages: [{ role: 'user', content }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result },
        });
      },
    });
    const items = [{ id: 1, title: 'Reproduce invoice mismatch', status: 'in-progress' }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'navigate', url }, 'open'))
      .mockImplementation(() => mockStopStream('Waiting for sign in.'));
    await submit('login', report, { ok: false, code: 'authentication_required' });
    const paused = runStore.get('login');
    expect(paused.status).toBe('paused');
    runStore.resolvePause('login', paused.pause.id, { decision: 'responded', response });
    runStore.setStatus('login', 'completed', { resumedBy: 'user' });
    llm.create.mockReset().mockResolvedValueOnce(mockStopStream('The invoice page still is not reachable. I am reloading it.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'inspect'))
      .mockImplementation(() => mockStopStream('BLOCKED: The invoice row is missing.'));
    const events = parseSse((await submit('after-login', response, { ok: true, matched: 12, url })).chunks);
    expect(runStore.get('after-login')).toMatchObject({ taskContext: { continuation: true, goal: report, displayTarget: url },
      taskPlan: { items: [expect.objectContaining({ title: items[0].title })] } });
    expect(llm.create.mock.calls[0][0].tool_choice?.function.name).toBe('fauna_browser');
    expect(events.some(e => e.browserResult?.matched === 12)).toBe(true);
    expect(events.some(e => e.content?.includes('reloading it'))).toBe(false);
  });

  it('restores form editing after sign-in and never dispatches a second submission after a redirect', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const url = 'http://localhost:4000/invoice';
    const actions = [];
    const run = (runId, content) => app.invoke('POST', '/api/chat', {
      body: { runId, conversationId: 'draft-login', taskCwd: workspaceRoot, messages: [{ role: 'user', content }] },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        actions.push(event.args);
        const result = event.args.action === 'snapshot' ? { ok: true, matched: 1, url }
          : event.args.action === 'type' ? { ok: true, edited: true }
            : { ok: false, code: 'authentication_required' };
        void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId, result } });
      },
    });
    const resume = id => {
      runStore.resolvePause(id, runStore.get(id).pause.id, { decision: 'responded', response: 'Continue' });
      runStore.setStatus(id, 'completed', { resumedBy: 'user' });
    };
    const call = (action, selector) => mockToolCallStream('fauna_browser', { action, selector, ...(action === 'navigate' ? { url } : {}) }, action);
    llm.create.mockResolvedValueOnce(call('navigate')).mockImplementation(() => mockStopStream('Waiting for sign in.'));
    await run('before', `Created an invoice of 150k but it shows 0 in the amount ${url}. Deleted the invoice, recreate it and verify the errors`);
    resume('before');
    llm.create.mockReset().mockResolvedValueOnce(call('snapshot')).mockResolvedValueOnce(call('type', '#amount'))
      .mockResolvedValueOnce(call('submit', '#save')).mockImplementation(() => mockStopStream('Waiting for sign in.'));
    await run('during', 'Continue the unfinished task.');
    expect(runStore.get('during').unfinished.formDraft).toMatchObject({ edited: true, submissionAttempted: true });
    resume('during');
    llm.create.mockReset().mockResolvedValueOnce(call('snapshot')).mockResolvedValueOnce(call('submit', '#save'))
      .mockImplementation(() => mockStopStream('The outcome is uncertain.'));
    await run('after', 'Continue the unfinished task.');
    expect(actions.map(a => a.action)).toEqual(['navigate', 'snapshot', 'type', 'submit', 'snapshot']);
    expect(actions[2].__faunaDraft.id).toBe(runStore.get('before').unfinished.formDraft.id);
  });

  it.each(['logged in manually, proceed', 'Retry the invoice workflow'])('does not publish actionless workflow progress for %s', async content => {
    llm.supportsTools = true;
    llm.create.mockImplementation(() => mockStopStream('The session is available. I’m re-running the invoice workflow.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'logged in manually, proceed' }, { role: 'assistant', content: 'Proceeding.' }, { role: 'user', content },
    ] } });
    const events = parseSse(res.chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(events.some(e => e.content?.includes('session is available'))).toBe(false);
    expect(events.at(-1).finish_reason).toBe('browser_recheck_missing');
  });

  it('recovers a failed evaluation with one snapshot instead of accepting a premature blocker', async () => {
    llm.supportsTools = true;
    const results = [{ ok: false, code: 'evaluation_exception', exception: 'TypeError', error: 'No element' },
      { ok: true, matched: 1, elements: [{ selector: '#calendar', x: 100, y: 20 }] }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'evaluate', js: 'document.querySelector(".old").offsetLeft' }, 'eval'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: Cannot measure the entry point.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'inspect'))
      .mockImplementation(() => mockStopStream('The calendar starts at x=100.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Where is the calendar on this page?' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: results.shift() },
        });
      },
    })).chunks);
    expect(llm.create.mock.calls[2][0].tool_choice.function.name).toBe('fauna_browser');
    expect(events.filter(e => e.type === 'client_tool_pending')).toHaveLength(2);
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toBe('The calendar starts at x=100.');
  });

  it('checks network and project evidence before accepting a DOM blocker after an undefined evaluation', async () => {
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'InvoiceController.php');
    write(file, 'service_charge_id is required');
    const blocked = 'BLOCKED: The form DOM is unavailable. I need the 422 payload.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot', selector: '#invoice_form' }, 'form'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'evaluate', js: 'document.title' }, 'eval'))
      .mockResolvedValueOnce(mockStopStream(blocked))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'requests'))
      .mockResolvedValueOnce(mockStopStream(blocked))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'source'))
      .mockImplementation(() => mockStopStream('The request returned 422. The failing field is still unknown.'));
    const results = [{ ok: true, matched: 1 }, { ok: true, result: '(undefined)' },
      { ok: true, requests: [{ status: 422 }] }];
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'here is the new error' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: results.shift() },
        });
      },
    });
    const events = parseSse(res.chunks);
    expect(events.some(e => e.browserResult?.statuses?.includes(422))).toBe(true);
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toBe('The request returned 422. The failing field is still unknown.');
    expect(llm.create.mock.calls[3][0].tool_choice.function.name).toBe('fauna_browser');
    expect(llm.create.mock.calls[5][0].tool_choice.function.name).toBe('fauna_read_file');
    expect(JSON.stringify(llm.create.mock.calls[6][0].messages)).toContain('service_charge_id is required');
  });

  it.each(['authentication_required', 'permission_denied', 'undefined'])('bounds browser fallback and respects %s', async code => {
    llm.supportsTools = true;
    const denied = code !== 'undefined';
    const results = [{ ok: true, matched: 73 }, denied ? { ok: false, code, error: code } : { ok: true, result: '(undefined)' }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'snap'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'evaluate', js: 'document.title' }, 'eval'))
      .mockImplementation(() => mockStopStream('BLOCKED: Browser DOM is gone.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'here is the new error' }] },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        const result = results.shift();
        void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId, result } });
      },
    });
    expect(llm.create).toHaveBeenCalledTimes(denied ? 3 : 5);
    if (!denied) {
      const events = parseSse(res.chunks);
      expect(events.find(e => e.type === 'done').finish_reason).toBe('browser_diagnostics_incomplete');
      expect(events.find(e => e.type === 'content').content).toContain('earlier snapshot found elements');
    }
  });

  it('rejects a submit and a write even when the model ignores both diagnostic pins', async () => {
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'unchanged.php');
    write(file, 'original');
    const blocked = 'BLOCKED: The browser form is inaccessible.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'evaluate', js: 'document.title' }, 'eval'))
      .mockResolvedValueOnce(mockStopStream(blocked))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'click', selector: '#submit' }, 'submit'))
      .mockResolvedValueOnce(mockStopStream(blocked))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: file, content: 'changed' }, 'write'))
      .mockImplementation(() => mockStopStream(blocked));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'here is the new error' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: true, result: '(undefined)' } },
        });
      },
    });
    const events = parseSse(res.chunks);
    expect(events.filter(e => e.type === 'client_tool_pending')).toHaveLength(1);
    expect(events.find(e => e.type === 'done').finish_reason).toBe('browser_diagnostics_incomplete');
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  });

  it('continues a matched 422 through bounded and unlimited grants without replaying the browser', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    const actionLimiter = new SessionActionLimiter({ maxActions: 1 });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, actionLimiter });
    const url = 'http://localhost:4000/invoice';
    const actions = [];
    const report = 'Click create: 422 Unprocessable Entity';
    let messages = [`Created an invoice of 150k but it shows 0 in the amount ${url}. Deleted the invoice, recreate it and verify the errors`,
      'recreate the invoice', "You can't even navigate the page again?", 'Continue recreating the invoice', 'Continue the unfinished task.', report];
    const files = ['InvoiceController.php', 'InvoiceRequest.php', 'InvoiceTest.php'].map(name => path.join(workspaceRoot, name));
    files.forEach(file => write(file, '<?php // validation'));
    for (const [index, grant] of ['allow-more', 'allow-session', null].entries()) {
      const runId = 'validation-' + index;
      llm.create.mockReset();
      if (!index) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'network'));
      for (const file of files.slice(Math.max(0, index - 1), index + 1)) {
        llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, path.basename(file)));
      }
      llm.create.mockImplementation(() => mockStopStream('The POST returned 422. The field remains unconfirmed.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { runId, conversationId: 'validation', taskCwd: workspaceRoot, messages: messages.map(content => ({ role: 'user', content })) },
        onEvent(event) {
          if (event.type !== 'client_tool_pending') return;
          actions.push(event.args.action);
          void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId,
            result: { ok: true, requests: [{ method: 'POST', status: 422, url, at: Date.now() }] } } });
        },
      });
      expect(runStore.get(runId).taskContext).toMatchObject({ goal: report, submissionTarget: url });
      const events = parseSse(res.chunks);
      if (grant) {
        expect(runStore.get(runId).unfinished).toMatchObject({ failedMethod: 'POST' });
        const action = events.find(e => e.type === 'requires_user_action').action;
        const response = action.options.find(o => o.id === grant).response;
        runStore.resolvePause(runId, action.pauseId, { decision: 'responded', response });
        runStore.setStatus(runId, 'completed', { resumedBy: 'user' });
        messages = [response];
      } else {
        expect(events.filter(e => e.type === 'tool_activity_result').map(e => e.callId)).toEqual(['InvoiceRequest.php', 'InvoiceTest.php']);
      }
    }
    expect(actions).toEqual(['network']);
  });

  it('inspects a failed submission before navigating and does not infer the cause from a GET 422', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const report = 'when i click create, i get "Oops! An Error Occurred\\nThe server returned a 422 Unprocessable Content".';
    const file = path.join(workspaceRoot, 'InvoiceController.php');
    write(file, '<?php // check required fields');
    const answer = 'The GET did not identify the failed submission. The required field remains unconfirmed.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'inspect'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'read'))
      .mockResolvedValueOnce(mockStopStream('The 422 was caused by the unit.'))
      .mockImplementation(() => mockStopStream(answer));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [
        { role: 'user', content: 'Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice. Deleted the invoice, recreate it and verify the errors' },
        { role: 'user', content: report },
      ] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: true, requests: [{ method: 'GET', status: 422, url: 'http://localhost:4000/other' }] } },
        });
      },
    });
    const first = llm.create.mock.calls[0][0];
    expect(first.tool_choice?.function.name).toBe('fauna_browser');
    expect(first.tools.find(t => t.function.name === 'fauna_browser').function.parameters.properties.action.enum).toEqual(['network']);
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
  });

  it('investigates a clarified invoice 404 despite cancelled steps and an ordinary prose refusal', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'invoice.php'), 'Unable to load service charge: /charges');
    const items = [{ id: 1, title: 'Identify failure path', status: 'completed' },
      { id: 2, title: 'Patch routes', status: 'cancelled' }, { id: 3, title: 'Verify flow', status: 'cancelled' }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'network'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, explanation: 'No filesystem tools.' }, 'cancel'))
      .mockResolvedValueOnce(mockStopStream('I could not safely identify the exact endpoint. Continue with full code tools enabled.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_grep', { query: 'Unable to load service charge', include: '*.php' }, 'find'))
      .mockImplementation(() => mockStopStream('The source references /charges. The failing request is still unconfirmed.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [
        { role: 'user', content: 'why do i see unable to load service charge. And when i force creation it goes into 404 not found' },
        { role: 'user', content: 'from invoice page i mean' },
      ] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: true, requests: [{ status: 200, url: '/invoice' }] } },
        });
      },
    });
    expect(llm.create.mock.calls[3]?.[0].tool_choice?.function.name).toBe('fauna_grep');
    expect(JSON.stringify(llm.create.mock.calls[4][0].messages)).toContain('Unable to load service charge: /charges');
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual([
      'The source references /charges. The failing request is still unconfirmed.',
    ]);
  });

  it('pins a permitted network inspection after a text-only 404 approval and retains only statuses in activity', async () => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockStopStream('Everything is verified.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'network'))
      .mockImplementation(() => mockStopStream('GET /invoice returned 404. The cause is not established.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [
        { role: 'user', content: 'check the storage log and see why i got the 404 i have now' },
        { role: 'user', content: '[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.' },
      ] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: true, requests: [{ status: 404, url: '/invoice?PRIVATE' }] } },
        });
      },
    });
    expect(llm.create.mock.calls[1][0].tool_choice).toMatchObject({ function: { name: 'fauna_browser' } });
    expect(llm.create.mock.calls[1][0].tools.find(tool => tool.function.name === 'fauna_browser')
      .function.parameters.properties.action.enum).toEqual(['network']);
    const events = parseSse(res.chunks);
    expect(events.find(e => e.type === 'tool_activity_result')).toMatchObject({ browserResult: { statuses: [404] } });
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE|Everything is verified/);
  });

  it('does not infer an invoice 404 from a login redirect or missing favicon after reading the storage log', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'storage/logs/laravel.log');
    write(file, 'GET /invoice HTTP/1.1 302\nGET /login HTTP/1.1 200');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'log'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'network' }, 'recent'))
      .mockResolvedValueOnce(mockStopStream('The 404 was caused by the login route.'))
      .mockImplementation(() => mockStopStream('Only a redirect was observed. Please provide the failing URL.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check the storage log and see why I got the 404.' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: true, requests: [
            { status: 302, signIn: true }, { status: 404, type: 'image', url: 'http://localhost/favicon.ico' },
          ] } },
        });
      },
    });
    expect(llm.create.mock.calls[1][0].tool_choice).toMatchObject({ function: { name: 'fauna_browser' } });
    const text = parseSse(res.chunks).filter(event => event.type === 'content').map(event => event.content).join('');
    expect(text).not.toContain('caused by');
    expect(text).toContain('Only a redirect');
  });

  it('answers questions about prior delays without triggering autonomous QA or demanding tools', async () => {
    llm.supportsTools = true;
    const answer = 'The first check used a missing input. The next attempt corrected the path.';
    llm.create.mockImplementation(() => mockStopStream(answer));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: workspaceRoot, qa: { command: 'npm test' },
      messages: [{ role: 'user', content: 'Inspect the update' },
        { role: 'assistant', content: 'The first check had a missing input. The path was corrected.' },
        { role: 'user', content: 'why did it take 3 turns to do?' }],
    } })).chunks);
    expect(llm.create.mock.calls[0][0].tools).toBeUndefined();
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toBe(answer);
    expect(events.some(e => e.type === 'tool_call' || e.status === 'BLOCKED')).toBe(false);
  });

  it('takes a current snapshot when navigation alone returned no DOM', async () => {
    llm.supportsTools = true;
    const actions = [];
    const url = 'http://localhost:4000/';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'navigate', url }, 'open'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The returned page state did not include DOM controls.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'dom'))
      .mockImplementation(() => mockStopStream('The page shows a search field.'));
    await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'run it in the in app browser' }] },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        actions.push(event.args.action);
        void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId, result: { ok: true, url, matched: 1 } } });
      },
    });
    expect(actions).toEqual(['navigate', 'snapshot']);
    expect(llm.create.mock.calls[2][0].tool_choice.function.name).toBe('fauna_browser');
  });

  it('distinguishes checked batch results from file edits and uses a fresh readback on retry', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    const project = path.join(workspaceRoot, 'app');
    fs.mkdirSync(project);
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async ({ command }) => ({
      ok: true, exitCode: 0, cwd: workspaceRoot, stderr: '',
      stdout: (command.includes('->update(') ? '"updated" => 2\n' : '') + '"verified" => true\n"total" => 2\n',
    }));
    onTestFinished(() => execute.mockRestore());
    const change = "php artisan tinker --execute='fixture()->update([]); fixture()->every();'";
    const read = "php artisan tinker --execute='fixture()->every();'";
    for (const [index, content] of ['Update all records to active', 'Retry record update'].entries()) {
      llm.create.mockReset().mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: change }, 'write'));
      if (index) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: read }, 'read'));
      llm.create.mockImplementation(() => mockStopStream('DONE: The application reports two active records.'));
      const runId = 'batch-' + index;
      const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
        runId, conversationId: 'batch', taskCwd: project, autonomousMode: true, messages: [{ role: 'user', content }],
      } })).chunks);
      expect(runStore.get(runId).batchReceipt?.source).toBe(index ? 'application-readback' : 'application-output');
      const outcome = events.find(e => e.type === 'task_result');
      expect(outcome?.status, outcome?.content).toBe('DONE');
    }
    expect(execute.mock.calls.map(([args]) => args.command)).toEqual([change, read]);
  });

  it('repairs a failed seed readback without replaying the seed or demanding a file edit', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const seed = 'php artisan db:seed --class=GroupSeeder';
    const combined = seed + ` && php artisan tinker --execute='dump(DB::table("groups")->get(["slug"])); dump(DB::table("roles")->get());'`;
    const check = `php artisan tinker --execute='echo DB::table("groups")->whereIn("name", ["North","South"])->count().PHP_EOL; echo DB::table("roles")->count().PHP_EOL;'`;
    const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async ({ command }) => ({
      ok: true, exitCode: 0, cwd: workspaceRoot, stderr: '',
      stdout: command === combined ? "INFO Seeding database.\nIlluminate\\Database\\QueryException SQLSTATE[42S22]: Unknown column 'slug'" : '2\n4\n',
    }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: combined }, 'seed'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The verification failed because there is no slug column.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: seed }, 'duplicate'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: check }, 'readback'))
      .mockImplementation(() => mockStopStream('DONE: Both groups exist. Four roles are present; preservation was not independently verified.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'seed new groups without overwriting existing demo users or roles' }],
    } })).chunks);
    expect(execute.mock.calls.map(([args]) => args.command)).toEqual([combined, check]);
    expect(events.find(e => e.callId === 'seed' && e.type === 'tool_activity_result')).toMatchObject({
      status: 'failed', summary: expect.stringContaining('Unknown column'),
    });
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE' });
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).not.toContain('BLOCKED');
  });

  it('reports a Tinker model lookup failure even when PHP exits successfully', async () => {
    llm.supportsTools = true;
    const execute = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      ok: true, exitCode: 0, stdout: '  Error  Class "App\\Models\\Unit" not found.', stderr: '', cwd: workspaceRoot,
    });
    onTestFinished(() => execute.mockRestore());
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'php artisan tinker --execute="dump(1)"' }, 'lookup'))
      .mockImplementation(() => mockStopStream('The model lookup failed.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check the model in this repository.' }] } });
    expect(parseSse(res.chunks).find(e => e.callId === 'lookup' && e.type === 'tool_activity_result')).toMatchObject({
      status: 'failed', summary: expect.stringContaining('controller imports'),
    });
  });

  it.each([['rg --files | head', 'fauna_file_search'], ['rg calendar app | head', 'fauna_grep']])(
    'selects native search without launching a missing binary: %s', async (command, tool) => {
      llm.supportsTools = true;
      registerChatRoute(app, { ...makeDeps(workspaceRoot), augmentedPath: workspaceRoot, userHome: workspaceRoot });
      const shell = vi.spyOn(shellRunner, 'runShell');
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command }, 'search'))
        .mockImplementation(() => mockStopStream('No search results yet.'));
      await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
        messages: [{ role: 'user', content: 'Where is the calendar in this project?' }],
      } });
      expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).toContain('rg is not on the managed PATH');
      expect(shell).not.toHaveBeenCalled();
      expect(llm.create.mock.calls[1][0].tool_choice.function.name).toBe(tool);
    });

  it.each([
    ['rg 404 app.log | tail', 'rg missing app.log', 'zsh:1: command not found: rg', 'fauna_grep'],
    ['php artisan route:list --columns=uri', 'php artisan route:list --columns=name', 'The "--columns" option does not exist.', null],
  ])('does not repeat an unsupported command even when a pipeline masks the failure: %s', async (first, second, stderr, fallback) => {
    llm.supportsTools = true;
    if (fallback) {
      const bin = path.join(workspaceRoot, 'bin');
      write(path.join(bin, 'rg'), '#!/bin/sh\nexit 1\n');
      fs.chmodSync(path.join(bin, 'rg'), 0o755);
      registerChatRoute(app, { ...makeDeps(workspaceRoot), augmentedPath: bin });
    }
    const execute = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      ok: true, exitCode: 0, stdout: '', stderr, cwd: workspaceRoot,
    });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: first }, 'missing'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: second }, 'retry'))
      .mockImplementation(() => mockStopStream('BLOCKED: unsupported command.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Search app.log for missing requests.' }],
    } });
    expect(execute).toHaveBeenCalledTimes(1);
    if (fallback) expect(llm.create.mock.calls[1][0].tool_choice).toMatchObject({ function: { name: fallback } });
    expect(parseSse(res.chunks).find(e => e.callId === 'missing' && e.type === 'tool_activity_result').status).toBe('failed');
  });

  it('rejects a text-only success claim after a bounded action grant', async () => {
    llm.supportsTools = true;
    llm.create.mockImplementation(() => mockStopStream('Everything is verified.'));
    const res = await app.invoke('POST', '/api/chat', { body: { messages: [
      { role: 'user', content: 'Check the tenant upload log' },
      { role: 'user', content: '[Fauna orchestration approval: more] Continue the unfinished task with another bounded action tranche.' },
    ] } });
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(JSON.stringify(events)).not.toContain('Everything is verified.');
  });

  it('keeps the browser obligation across an action pause even after a successful resumed read', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    const actionLimiter = new SessionActionLimiter({ maxActions: 1 });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, actionLimiter });
    const file = path.join(workspaceRoot, 'tenant.log');
    write(file, 'Saved');
    const body = { conversationId: 'browser-grant', taskCwd: workspaceRoot };
    actionLimiter.reserve(body.conversationId).reservation.record();
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }))
      .mockResolvedValueOnce(mockStopStream('Waiting for approval.'));
    const paused = await app.invoke('POST', '/api/chat', { body: { ...body, requireBrowserVerification: true,
      messages: [{ role: 'user', content: 'Check the tenant form' }] } });
    const action = parseSse(paused.chunks).find(event => event.type === 'requires_user_action').action;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'resumed-read'))
      .mockImplementation(() => mockStopStream('Everything passed.'));
    const resumed = await app.invoke('POST', '/api/chat', { body: { ...body, browserEnabled: false,
      messages: [{ role: 'user', content: action.options.find(option => option.id === 'allow-more').response }] } });
    const events = parseSse(resumed.chunks);
    expect(events.some(event => event.type === 'tool_activity_result' && event.callId === 'resumed-read')).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'browser_verification_failed' }));
    expect(events.some(event => event.type === 'content' && event.content.includes('Everything passed'))).toBe(false);
  });

  it('does not accept a hidden summary as the final answer after a tool result', async () => {
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'tenant.log');
    write(file, 'Saved');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }))
      .mockImplementation(() => mockStopStream(summaryOnly));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Check tenant.log' }] } });
    expect(llm.create).toHaveBeenCalledTimes(3);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
  });

  it('reports an incomplete mail check after two reasoning-only responses', async () => {
    llm.create.mockImplementation(async () => (async function* () {
      yield { choices: [{ delta: { reasoning_content: 'Check Microsoft 365 authentication, then look for recent mail.' } }] };
      yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
    })());

    const res = await app.invoke('POST', '/api/chat', {
      body: { model: 'avocet', messages: [{ role: 'user', content: 'check my mail' }], clientContext: 'test' },
    });
    const events = parseSse(res.chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(events.some(event => event.type === 'reasoning' && event.summary)).toBe(true);
    expect(events.some(event => event.type === 'tool_call')).toBe(false);
    expect(events.filter(event => event.type === 'content').map(event => event.content).join(''))
      .toContain('no answer and took no action');
    expect(events.filter(event => event.type === 'done')).toEqual([
      expect.objectContaining({ finish_reason: 'empty_response' }),
    ]);
  });

  it.each(['where are we in the implementation plan', 'where are we in the security fixes'])('grounds status answers in host state and disables execution tools: %s', async content => {
    llm.supportsTools = true;
    mockTextStream('No command is running. Browser verification remains pending and has not started.');

    const response = await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'status-truth-conversation',
      projectId: 'status-truth-project',
      requireBrowserVerification: true,
      autonomousMode: true, qa: { command: 'npm test' },
      messages: [{ role: 'user', content: 'fix all issues' }, { role: 'assistant', content: 'Execution stopped.' },
        { role: 'user', content }],
    } });

    const events = parseSse(response.chunks);
    expect(events.filter(event => event.type === 'content').map(event => event.content).join(''))
      .toContain('Browser verification remains pending');
    expect(events.some(event => event.type === 'error' || event.status === 'BLOCKED')).toBe(false);
    const request = llm.create.mock.calls[0][0];
    expect(request.tools).toBeUndefined();
    expect(request.tool_choice).toBeUndefined();
    expect(JSON.stringify(request.messages)).toContain('No host-tracked command or test is currently running');
    expect(llm.create).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(request.messages)).toContain('pending, incomplete, or unverified work is NOT in progress');
  });

  it('completes news research through native tools in three rounds without shell or browser verification', async () => {
    const previousFlag = process.env.FAUNA_SMART_AGENT_V2;
    process.env.FAUNA_SMART_AGENT_V2 = '1';
    try {
      const configDir = path.join(workspaceRoot, 'smart-run-state');
      const runStore = createRunStore({ configDir });
      const researchService = {
        search: vi.fn(async () => ({ status: 'ok', sources: [
          { sourceId: 'source-1', title: 'Alpha', url: 'https://example.com/a', publisher: 'Example', publishedAt: '2026-12-16' },
          { sourceId: 'source-2', title: 'Beta', url: 'https://example.org/b', publisher: 'Example Org', publishedAt: '2026-12-16' },
        ] })),
        fetchWeb: vi.fn(async () => ({ status: 'ok', results: [
          { sourceId: 'source-1', url: 'https://example.com/a', title: 'Alpha', chunks: [{ index: 0, score: 2, text: 'Alpha happened today.' }] },
          { sourceId: 'source-2', url: 'https://example.org/b', title: 'Beta', chunks: [{ index: 0, score: 2, text: 'Beta happened today.' }] },
        ] })),
        getSources: vi.fn(() => []),
      };
      registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, researchService });
      llm.supportsTools = true;
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_web_search', { query: 'global news', freshness: 'today', limit: 8 }, 'call-search'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_fetch_web', { urls: ['https://example.com/a', 'https://example.org/b'], query: 'global news' }, 'call-fetch'))
        .mockResolvedValueOnce(mockStopStream('Alpha happened [source-1]. Beta happened [source-2].'));

      const res = await app.invoke('POST', '/api/chat', { body: {
        conversationId: 'smart-news-conversation',
        runId: 'smart-news-run',
        messages: [{ role: 'user', content: 'Check the latest global news for me and cite sources.' }],
      } });

      expect(llm.create).toHaveBeenCalledTimes(3);
      expect(researchService.search).toHaveBeenCalledTimes(1);
      expect(researchService.fetchWeb).toHaveBeenCalledTimes(1);
      for (const call of llm.create.mock.calls) {
        const names = (call[0].tools || []).map(tool => tool.function?.name || tool.name);
        expect(names).toContain('fauna_web_search');
        expect(names).toContain('fauna_fetch_web');
        expect(names).not.toContain('fauna_shell_exec');
        expect(names).not.toContain('fauna_browser');
      }
      const events = parseSse(res.chunks);
      expect(events.some(event => event.finish_reason === 'browser_verification_failed')).toBe(false);
      expect(events.filter(event => event.type === 'tool_call')).toHaveLength(2);
      expect(events.filter(event => event.type === 'content').map(event => event.content).join('')).toContain('[source-1]');
      const summary = runStore.summary('smart-news-run');
      expect(summary).toMatchObject({ modelRounds: 3, actionEvents: 6, effectEvents: 2 });
      expect(summary.run.requestProfile).toMatchObject({ taskKind: 'research', freshness: 'today', mode: 'read_only' });
    } finally {
      if (previousFlag == null) delete process.env.FAUNA_SMART_AGENT_V2;
      else process.env.FAUNA_SMART_AGENT_V2 = previousFlag;
    }
  });

  it('persists tool observations without a plan and restores the checkpoint only for the matching task after restart', async () => {
    const configDir = path.join(workspaceRoot, 'state');
    const runStore = createRunStore({ configDir });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const goal = 'Inspect the saved log without publishing.';
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue(JSON.stringify({ ok: false, error: 'fixture unavailable' }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'missing.log') }))
      .mockResolvedValueOnce(mockStopStream('The log is unavailable; inspection remains blocked.'));
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'checkpoint-conversation',
      messages: [{ role: 'user', content: goal }] } });
    const previous = runStore.list({ conversationId: 'checkpoint-conversation' })[0];
    expect(previous.checkpoint.observations).toContainEqual(expect.objectContaining({
      source: 'host-tool-result', status: 'failed', summary: 'fixture unavailable',
    }));
    expect(previous.taskPlan).toBeUndefined();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore: createRunStore({ configDir }) });
    llm.create.mockClear();
    mockTextStream('Inspection is still blocked on the missing fixture.');
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'checkpoint-conversation', noTools: true,
      messages: [{ role: 'user', content: goal }, { role: 'user', content: 'continue' }] } });
    const prompt = JSON.stringify(llm.create.mock.calls[0][0].messages);
    expect(prompt).toContain('Prior run checkpoint');
    expect(prompt).toContain('fixture unavailable');
    expect(prompt).toContain(previous.id);
    llm.create.mockClear();
    mockTextStream('DNS resolves names.');
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'checkpoint-conversation', noTools: true,
      messages: [{ role: 'user', content: goal }, { role: 'user', content: 'Explain DNS.' }] } });
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).not.toContain('Prior run checkpoint');
  });

  it('restores selected browser capability after restart only with matching scope, schema and permission', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const configDir = path.join(workspaceRoot, 'state');
    const store = createRunStore({ configDir });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore: store });
    const goal = { role: 'user', content: 'Inspect the submitted totals.' };
    const body = { conversationId: 'selection', messages: [goal] };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { query: 'browser', limit: 1 }))
      .mockImplementation(() => mockStopStream('The result needs further inspection.'));
    await app.invoke('POST', '/api/chat', { body: { ...body, runId: 'choose' } });
    const selected = store.get('choose').selectedTools;
    expect(selected).toEqual([{ name: 'fauna_browser', schemaVersion: expect.any(String) }]);
    const resume = async (runId, options = {}) => {
      registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore: createRunStore({ configDir }) });
      llm.create.mockClear();
      await app.invoke('POST', '/api/chat', { body: {
        ...body, runId, messages: [goal, { role: 'user', content: 'continue' }], ...options,
      } });
      return llm.create.mock.calls[0][0].tools?.some(tool => tool.function.name === 'fauna_browser') || false;
    };
    expect(await resume('restore')).toBe(true);
    expect(await resume('disabled', { browserEnabled: false })).toBe(false);
    store.update('disabled', { selectedTools: [{ ...selected[0], schemaVersion: 'old' }] });
    expect(await resume('stale')).toBe(false);
    expect(store.events('stale').find(event => event.type === 'capabilities.restore').data.decisions)
      .toContainEqual({ name: 'fauna_browser', reason: 'schema_changed' });
    store.update('stale', { selectedTools: selected });
    expect(await resume('denied', { toolPolicy: { source: 'user', tools: ['fauna_read_file'] } })).toBe(false);
    expect(store.events('denied').find(event => event.type === 'capabilities.restore').data.decisions)
      .toContainEqual({ name: 'fauna_browser', reason: 'denied' });
    store.update('denied', { selectedTools: [{ ...selected[0], stepId: 2 }] });
    expect(await resume('other-step')).toBe(false);
    expect(store.events('other-step').find(event => event.type === 'capabilities.restore').data.decisions)
      .toContainEqual({ name: 'fauna_browser', stepId: 2, reason: 'different_step' });
    expect(await resume('another', { conversationId: 'other' })).toBe(false);
  });

  it('bounds large curated code intelligence in the real chat result path', async () => {
    llm.supportsTools = true;
    const result = JSON.stringify({ references: [{ code: 'export const original = true;\n'.repeat(2000) }] });
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue(result);
    const stash = vi.spyOn(outputCache, 'stashOutput');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_references', { symbol: 'original', path: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Read the references.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Find references for the original symbol.' }] } });
    const tool = llm.create.mock.calls.at(-1)[0].messages.find(message => message.role === 'tool');
    const hash = tool.content.match(/fauna_retrieve_output hash="([a-f0-9]+)"/)?.[1];
    expect(hash).toBeTruthy();
    expect(tool.content).toContain('export const original = true;');
    expect(tool.content.length).toBeLessThan(result.length);
    expect(stash).toHaveBeenCalledWith(result, expect.objectContaining({ callId: tool.tool_call_id }));
    const { scope } = stash.mock.calls[0][1];
    expect(await outputCache.retrieveOutput(hash, { scope })).toBe(result);
  });

  it('pauses on the original user-action contract even when its large structured result is offloaded', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue(JSON.stringify({
      ok: true, paused: true, code: 'AWAITING_USER_DECISION', data: 'x'.repeat(150000),
      action: { id: 'large-contract-decision', kind: 'agent-decision', title: 'Choose a destination',
        prompt: 'Choose before continuing.', options: [
          { id: 'a', label: 'Destination A', response: 'Use A' },
          { id: 'b', label: 'Destination B', response: 'Use B' },
        ] },
    }));
    vi.spyOn(outputCache, 'stashOutput').mockResolvedValue('123456abcdef');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'decision.json') }))
      .mockResolvedValueOnce(mockStopStream('Paused for your destination choice.'));
    const res = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read decision.json.' }] } });
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({
      type: 'requires_user_action', action: expect.objectContaining({ id: 'large-contract-decision' }),
    }));
    expect(JSON.stringify(llm.create.mock.calls)).toContain('no sampled structure');
  });

  it('passes exact paginated output through the chat loop without recompressing it', async () => {
    llm.supportsTools = true;
    const page = {
      hash: 'deadbeefcafe', content: '\0'.repeat(4096), offset: 0, endOffset: 4096,
      totalBytes: 90000, complete: false, hasMore: true, nextOffset: 4096,
    };
    const retrieve = vi.spyOn(outputCache, 'retrieveOutputPage').mockResolvedValue(page);
    const stash = vi.spyOn(outputCache, 'stashOutput');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_retrieve_output', { hash: page.hash }))
      .mockResolvedValueOnce(mockStopStream('Read the first page; more bytes remain.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read offloaded output deadbeefcafe.' }] } });
    expect(retrieve).toHaveBeenCalledWith(page.hash, expect.objectContaining({
      offset: undefined, limit: undefined, scope: expect.objectContaining({ conversationId: null }),
    }));
    const results = llm.create.mock.calls.at(-1)[0].messages.filter(message => message.role === 'tool');
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe(JSON.stringify({ ok: true, ...page }));
    expect(results[0].content.length).toBeLessThan(40000);
    expect(stash).not.toHaveBeenCalled();
  });

  it('awaits original-output persistence before advertising the retrieval hash', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue('full log line\n'.repeat(9000));
    let persisted = false;
    vi.spyOn(outputCache, 'stashOutput').mockImplementation(async () => {
      await new Promise(resolve => setImmediate(resolve));
      persisted = true;
      return '123456abcdef';
    });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'large.log') }))
      .mockImplementationOnce(() => {
        expect(persisted).toBe(true);
        return mockStopStream('The original is available for paginated inspection.');
      });
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read large.log.' }] } });
    const tool = llm.create.mock.calls.at(-1)[0].messages.find(message => message.role === 'tool');
    expect(tool.content).toContain('offloaded as hash "123456abcdef"');
    expect(tool.content).toContain('"offset":0');
    expect(tool.content).toContain('Follow nextOffset while hasMore is true');
  });

  it('explicitly reports unavailable originals on persistence failure without fabricating a retrieval pointer', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue('original tool output\n'.repeat(9000));
    vi.spyOn(outputCache, 'stashOutput').mockRejectedValue(new Error('disk full'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'large.log') }))
      .mockResolvedValueOnce(mockStopStream('Only the compressed sample is available because storage failed.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read large.log.' }] } });
    const tool = llm.create.mock.calls.at(-1)[0].messages.find(message => message.role === 'tool');
    expect(tool.content).toContain('OUTPUT TRUNCATED. Full output could not be saved: disk full');
    expect(tool.content).toContain('missing content cannot be retrieved');
    expect(tool.content).not.toContain('offloaded as hash');
    expect(tool.content).not.toContain('fauna_retrieve_output(');
    expect(warn).toHaveBeenCalledWith('[chat] Full tool output could not be saved:', 'disk full');
  });

  it('recovers the scoped durable plan after a new host instance and does not import it into a new topic', async () => {
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    const goal = 'Implement the review fixes without publishing.';
    const messages = [{ role: 'user', content: goal }, { role: 'user', content: 'continue' }];
    const taskPlan = { source: 'assistant-plan', goal, items: [
      { id: 1, title: 'Address active feedback', status: 'completed' },
      { id: 2, title: 'Verify remaining type errors', status: 'in-progress' },
    ] };
    const previous = runStore.create({ conversationId: 'durable-review' });
    runStore.update(previous.id, { taskContext: buildTaskRequirements(messages).state, taskPlan });
    runStore.setStatus(previous.id, 'completed');
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    mockTextStream('BLOCKED: fixture awaits the type checker.');
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'durable-review', messages, noTools: true } });
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).toContain('[~] Verify remaining type errors');
    expect(runStore.list({ conversationId: 'durable-review' })[0].taskPlan).toEqual(taskPlan);
    llm.create.mockClear();
    mockTextStream('DNS maps names to addresses.');
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'durable-review', noTools: true,
      messages: [...messages, { role: 'user', content: 'Explain how DNS works.' }] } });
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).not.toContain('Active Plan');
  });

  it('keeps the last valid graph and blocks completion after rejecting a dependency bypass', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const items = [{ id: 1, title: 'Inspect input', status: 'in-progress' },
      { id: 2, title: 'Verify result', status: 'not-started', dependsOn: [1] }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }, 'valid'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [
        items[0], { ...items[1], status: 'completed' },
      ] }, 'invalid'))
      .mockImplementation(() => mockStopStream('DONE: All steps completed.'));
    const response = await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'dep', runId: 'graph', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check the input and result.' }],
    } });
    const events = parseSse(response.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED',
      content: expect.stringContaining('prerequisite') }));
    expect(events.some(event => event.type === 'content' && event.content.includes('All steps completed'))).toBe(false);
    expect(runStore.get('graph').taskPlan.items).toEqual(items);
  });

  it('replans after a failed check, retains current evidence and drops it when a registered input changes', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const input = path.join(workspaceRoot, 'value.cjs');
    write(input, 'module.exports = true;');
    write(path.join(workspaceRoot, 'value.test.cjs'), "require('node:assert').ok(require('./value.cjs'));");
    write(path.join(workspaceRoot, 'other.test.cjs'), "throw Error('Other behavior failed');");
    const items = [{ id: 1, title: 'Inspect values', status: 'in-progress' },
      { id: 2, title: 'Verify both behaviors', dependsOn: [1], status: 'not-started' }];
    const requirement = { id: 'value', title: 'Value is true', files: ['value.cjs', 'value.test.cjs'], status: 'pending' };
    const check = { command: 'node --test value.test.cjs' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [requirement] }, 'register'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', check, 'green'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
        { ...requirement, status: 'verified', evidenceIds: ['green'] },
      ] }, 'verified'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test other.test.cjs' }, 'red'))
      .mockImplementationOnce(() => {
        write(input, 'module.exports = false;');
        return mockToolCallStream('fauna_shell_exec', check, 'recheck');
      })
      .mockImplementation(() => mockStopStream('BLOCKED: Both behavior tests failed in this workspace.'));
    const response = await app.invoke('POST', '/api/chat', { body: {
      conversationId: 'replan', runId: 'checks', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check both behaviors using the existing tests.' }],
    } });
    const plans = parseSse(response.chunks).filter(event => event.type === 'plan_recovery');
    expect(plans[0]).toMatchObject({ ready: [1], blocked: [{ id: 2, waitingFor: [1] }],
      failedChecks: [{ kind: 'shell', callId: 'red', next: 'diagnose' }], reusable: [{ id: 'value', evidenceIds: ['green'] }] });
    expect(plans.at(-1)).toMatchObject({ reusable: [], pendingRequirements: ['value'],
      failedChecks: [{ callId: 'red' }, { callId: 'recheck' }] });
    expect(JSON.stringify(llm.create.mock.calls[4][0].messages)).toContain('[Host recovery plan');
    expect(runStore.get('checks').taskPlan.items).toEqual(items);
  });

  it('switches from diagnosis to rechecking after a repair and clears recovery only on successful replay', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'answer.cjs'), 'module.exports = 1;');
    write(path.join(workspaceRoot, 'answer.test.cjs'), "require('node:assert').equal(require('./answer.cjs'), 2);");
    const items = [{ id: 1, title: 'Verify answer', status: 'in-progress' }];
    const check = { command: 'node --test answer.test.cjs' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', check, 'failing'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: 'answer.cjs', content: 'module.exports = 2;' }, 'repair'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The historical check ID expired.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', check, 'passing'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ ...items[0], status: 'completed' }] }, 'finish'))
      .mockImplementation(() => mockStopStream('DONE: The existing test passed.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Update answer.cjs to return two and check the result.' }],
    } });
    const events = parseSse(res.chunks);
    expect(events.filter(e => e.type === 'plan_recovery')).toMatchObject([
      { failedChecks: [{ callId: 'failing', next: 'diagnose' }] },
      { failedChecks: [{ callId: 'failing', next: 'recheck', command: check.command, cwd: workspaceRoot }] },
      { failedChecks: [], resolved: true },
    ]);
    expect(events.filter(e => e.type === 'tool_call' && e.name === 'fauna_write_file')).toHaveLength(1);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
  });

  it('persists normalized plan items in the run store rather than only the renderer or process map', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const items = [{ id: 1, title: 'Address feedback', status: 'in-progress' },
      { id: 2, title: 'Verify changes', status: 'not-started' }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }))
      .mockResolvedValueOnce(mockStopStream('NEEDS-INPUT: Which review branch should I use?'));
    await app.invoke('POST', '/api/chat', { body: { conversationId: 'persisted-plan',
      messages: [{ role: 'user', content: 'Implement the review fixes.' }], isolatedContext: true } });
    expect(runStore.list({ conversationId: 'persisted-plan' })[0].taskPlan).toMatchObject({
      source: 'assistant-plan', goal: 'Implement the review fixes.', items,
    });
  });

  it('executes a failed read again instead of replaying its cached error after an authorized recovery', async () => {
    llm.supportsTools = true;
    const execute = vi.spyOn(selfTools, 'executeSelfTool')
      .mockResolvedValueOnce(JSON.stringify({ ok: false, error: 'ERR_MODULE_NOT_FOUND: fixture unavailable' }))
      .mockResolvedValueOnce(JSON.stringify({ ok: true, content: 'recovered module' }));
    const args = { path: path.join(workspaceRoot, 'fixture.mjs') };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', args))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', args))
      .mockResolvedValueOnce(mockStopStream('The recovered module is available.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read the fixture module.' }] } });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(llm.create.mock.calls)).toContain('Check the working directory');
    expect(JSON.stringify(llm.create.mock.calls.at(-1)[0].messages)).toContain('recovered module');
  });

  it('projects task cwd into file-tool arguments before execution rather than searching the server checkout', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'unique-task-fixture.txt'), 'owned checkout');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_file_search', { pattern: 'unique-task-fixture.txt' }))
      .mockResolvedValueOnce(mockStopStream('Located the file in the task checkout.'));
    const execute = vi.spyOn(selfTools, 'executeSelfTool');
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Locate unique-task-fixture.txt.' }] } });
    expect(execute).toHaveBeenCalledWith('fauna_file_search', expect.objectContaining({ cwd: workspaceRoot }), expect.anything());
    const results = llm.create.mock.calls.at(-1)[0].messages.filter(message => message.role === 'tool');
    expect(results.some(message => message.content.includes('"files":["unique-task-fixture.txt"]'))).toBe(true);
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).toContain('host-selected working directory for this turn is');
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).toContain(workspaceRoot);
  });

  it('pauses for a scoped plain-text clarification on an ambiguous continuation', async () => {
    llm.create.mockResolvedValueOnce(mockStopStream('Do you mean fix the remaining local error or resolve the remote review threads?'));
    const result = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Fix the review feedback without publishing.' },
        { role: 'assistant', content: 'Local fixes are ready; compatibility and remote review threads remain.' },
        { role: 'user', content: 'Resolve' }] } });
    const events = parseSse(result.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'requires_user_action',
      action: expect.objectContaining({ kind: 'model-input', prompt: expect.stringContaining('local error') }) }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'awaiting_user_action' }));
  });

  it('preserves review requirements from distinct shell results after later inspections', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockImplementation(async (_name, args) =>
      JSON.stringify({ ok: true, exitCode: 0, stdout: args.command.includes('feedback')
        ? 'REVIEW: fragments use children; preserve the original description. ' + 'detail '.repeat(60)
        : 'inspection '.repeat(40) }));
    for (const [index, command] of ['git show review:feedback.json', 'git status --short', 'git log -1'].entries()) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command }, 'inspection-' + index));
    }
    llm.create.mockResolvedValueOnce(mockStopStream('Review requirements and Git state inspected without editing.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Read the review feedback and inspect Git state without editing.' }] } });
    const results = llm.create.mock.calls.at(-1)[0].messages.filter(message => message.role === 'tool');
    expect(results.find(message => message.tool_call_id === 'inspection-0').content).toContain('REVIEW: fragments use children');
  });

  it('still shrinks superseded results of identical validation calls', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue(
      JSON.stringify({ ok: true, exitCode: 0, stdout: 'validation output '.repeat(30) }));
    for (let index = 0; index < 3; index++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm test' }, 'validation-' + index));
    }
    llm.create.mockResolvedValueOnce(mockStopStream('All three validation commands passed.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true,
      messages: [{ role: 'user', content: 'Run the existing tests three times and report the results.' }] } });
    const results = llm.create.mock.calls.at(-1)[0].messages.filter(message => message.role === 'tool');
    expect(results.find(message => message.tool_call_id === 'validation-0').content).toMatch(/^\[stale: /);
    expect(results.find(message => message.tool_call_id === 'validation-2').content).toContain('validation output');
  });

  it('accepts freshly verified existing behavior without forcing an unrelated edit', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'value.cjs'), 'module.exports = 42;');
    write(path.join(workspaceRoot, 'value.test.cjs'), "require('node:assert').equal(require('./value.cjs'), 42);");
    const items = [{ id: 1, title: 'Verify value', status: 'completed' }];
    const item = { id: 'answer', kind: 'already-resolved', reason: 'Existing export', title: 'Returns 42',
      files: ['value.cjs', 'value.test.cjs'], status: 'pending' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [item] }, 'register'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command: 'node --test value.test.cjs' }, 'proof'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
        { id: item.id, status: 'verified', evidenceIds: ['proof'] },
      ] }, 'verify'))
      .mockImplementation(() => mockStopStream('DONE: Existing behavior verified. No change needed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Implement the value 42 export in value.cjs' }],
    } })).chunks);
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE', checkStatus: 'coverage' });
    expect(JSON.stringify(llm.create.mock.calls)).not.toContain('"retry":"NO_MUTATION"');
    expect(fs.readFileSync(path.join(workspaceRoot, 'value.cjs'), 'utf8')).toBe('module.exports = 42;');
  });

  it.each(['0', '1'])('exposes project tools before classification-dependent discovery (smart agent %s)', async flag => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', flag);
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'value.cjs');
    write(target, 'module.exports = 1;\n');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
      patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-module.exports = 1;\n+module.exports = 2;\n*** End Patch`,
    }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check value.cjs', cwd: workspaceRoot }, 'check'))
      .mockImplementation(() => mockStopStream('The value is now two.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Two instead of one please.' }],
    } })).chunks);
    expect(llm.create.mock.calls[0][0].tools.map(t => t.function.name)).toEqual(expect.arrayContaining([
      'fauna_read_file', 'fauna_apply_patch', 'fauna_write_file', 'fauna_shell_exec', 'fauna_test_results',
    ]));
    expect(fs.readFileSync(target, 'utf8')).toBe('module.exports = 2;\n');
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'check')?.status).toBe('completed');
  });

  it('keeps the project baseline within the allowed tool policy without keyword matches', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { query: 'situational awareness', projectIntent: 'inspect' }, 'discover'))
      .mockImplementation(() => mockStopStream('Inspection available.'));
    await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Where is the amount calculated?' }],
      toolPolicy: { source: 'user', tools: ['fauna_tool_search', 'fauna_read_file', 'fauna_grep'] },
    } });
    const schemas = llm.create.mock.calls.map(([params]) => params.tools.map(t => t.function.name));
    for (const names of schemas) expect(names.sort()).toEqual(['fauna_grep', 'fauna_read_file', 'fauna_tool_search']);
  });

  it('keeps inferred conversation intent from downgrading project discovery while respecting disabled shell access', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_tool_search', { query: 'available actions', projectIntent: 'implement' }, 'discover'))
      .mockImplementation(() => mockStopStream('The available options are listed.'));
    await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, shellEnabled: false,
      messages: [{ role: 'user', content: 'What are my options?' }],
    } });
    const [first, second] = llm.create.mock.calls;
    const receipt = JSON.parse(second[0].messages.find(m => m.tool_call_id === 'discover').content);
    for (const tools of [first[0].tools.map(t => t.function), receipt.tools]) {
      expect(tools.map(t => t.name)).toContain('fauna_apply_patch');
      expect(tools.map(t => t.name)).not.toContain('fauna_shell_exec');
    }
  });

  it('repairs a migration registry across turns and completes todos with fresh tests and no artificial edits', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const placeholder = 'database/migrations/create_memberships.php';
    const actual = 'database/migrations/2026_12_24_190000_create_memberships.php';
    const test = 'membership.test.cjs';
    write(path.join(workspaceRoot, test), `require('node:assert').equal(require('node:fs').readFileSync('${actual}', 'utf8'), '<?php');`);
    const run = async (runId, content) => parseSse((await app.invoke('POST', '/api/chat', { body: {
      runId, taskCwd: workspaceRoot, conversationId: 'membership', autonomousMode: true, messages: [{ role: 'user', content }],
    } })).chunks);
    const items = [{ id: 1, title: 'Verify membership', status: 'completed' }];
    const id = 'membership-model';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
      { id, title: 'Membership migration', status: 'pending', files: [placeholder, test] },
    ] }, 'register')).mockImplementation(() => mockStopStream('BLOCKED: The migration file is missing from the application.'));
    await run('initial', 'Implement organisation membership model');
    write(path.join(workspaceRoot, actual), '<?php');
    for (const [index, request] of ['Fix the validation registry', 'complete your todos'].entries()) {
      const check = `check-${index}`;
      llm.create.mockReset().mockResolvedValueOnce(mockStopStream('NEEDS-INPUT: The validation registry is host-managed.'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command: `node --test ${test}` }, check))
        .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
          { id, status: 'verified', evidenceIds: [check] },
        ] }, 'verify'))
        .mockImplementation(() => mockStopStream('DONE: Membership migration verified.'));
      const events = await run(`resume-${index}`, request);
      expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE', checkStatus: 'coverage' });
      expect(runStore.get(`resume-${index}`).taskCoverage.items[0]).toMatchObject({ files: [actual, test], evidenceIds: [check] });
      expect(events.some(e => e.type === 'requires_user_action')).toBe(false);
    }
  });

  it.each([['0', 'required', 'fauna_shell_exec'], ['1', 'required', 'fauna_shell_exec'],
    ['1', 'already-resolved', 'fauna_shell_exec'], ['1', 'required', 'fauna_test_results']])('links real tests without reviving prior-run proof (smart agent %s, %s, %s)', async (flag, kind, runner) => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', flag);
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    write(path.join(workspaceRoot, 'feature.mjs'), 'export const value = 2;\n');
    write(path.join(workspaceRoot, 'feature.test.mjs'), [
      "import assert from 'node:assert/strict';",
      "import {value} from './feature.mjs';",
      'assert.equal(value, 2);',
    ].join('\n'));
    const items = [{ id: 1, title: 'Verify feature behavior', status: 'completed' }];
    const requirement = { id: 'value', title: 'Feature returns two', files: ['feature.mjs', 'feature.test.mjs'], status: 'pending',
      kind, reason: 'Review feedback on existing feature' };
    const goal = 'Check the review fix using the existing tests.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [requirement] }, 'register'));
    if (kind === 'already-resolved') llm.create.mockResolvedValueOnce(mockStopStream('DONE: Already resolved.'));
    llm.create.mockResolvedValueOnce(mockToolCallStream(runner, { command: 'node --test feature.test.mjs' }, 'behavior-test'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
        { ...requirement, status: 'verified', evidenceIds: ['behavior-test'] },
      ] }, 'verify'))
      .mockImplementation(() => mockStopStream('DONE: Feature behavior verified with node --test feature.test.mjs.'));
    const res = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      conversationId: 'coverage-roundtrip', runId: 'coverage-first', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: goal }] } });
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE', checkStatus: 'coverage',
      verification: expect.objectContaining({ coverage: expect.objectContaining({ complete: true,
        items: [expect.objectContaining({ id: 'value', checksCurrent: true })] }) }) }));
    expect(runStore.get('coverage-first').taskCoverage.items[0].status).toBe('verified');
    const log = runStore.events('coverage-first');
    const coverage = log.find(event => event.type === 'task_result').data.verification.coverage;
    expect(coverage).toEqual(events.find(event => event.type === 'task_result').verification.coverage);
    if (flag === '1') {
      expect(coverage.shadowAssessment).toMatchObject({ supported: true, differsFromCoverage: false,
        outcomes: [{ id: 'value', status: 'satisfied', evidenceIds: ['behavior-test'] }] });
    } else expect(coverage).not.toHaveProperty('shadowAssessment');
    const prompts = log.filter(event => event.type === 'prompt.projection');
    expect(prompts).toHaveLength(llm.create.mock.calls.length);
    const { efficiency } = log.find(event => event.type === 'run.completed').data;
    expect(efficiency.modelRounds).toBe(prompts.length);
    expect(efficiency.estimatedPrompt.input).toBe(prompts.reduce((sum, event) => sum + event.data.input, 0));
    expect(efficiency.providerUsage.iterations).toBe(0);
    const receipt = llm.create.mock.calls.at(-1)[0].messages.find(message => message.tool_call_id === 'verify');
    expect(JSON.parse(receipt.content).coverage.pending).toEqual([]);
    expect(JSON.stringify(llm.create.mock.calls)).toContain('[Host work-item evidence]');
    expect(llm.create.mock.calls[0][0].tools.some(tool => tool.function?.name === 'fauna_plan')).toBe(true);

    const resumed = makeFakeApp();
    registerChatRoute(resumed, { ...makeDeps(workspaceRoot), runStore });
    llm.create.mockReset().mockImplementation(() => mockStopStream('DONE: The earlier checks still pass.'));
    const retry = await resumed.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      conversationId: 'coverage-roundtrip', runId: 'coverage-second', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: goal }, { role: 'assistant', content: 'Verified in the previous run.' },
        { role: 'user', content: 'Continue' }] } });
    expect(parseSse(retry.chunks)).toContainEqual(expect.objectContaining({
      type: 'error', code: 'task_coverage_incomplete' }));
    expect(runStore.get('coverage-second').taskCoverage.items[0].status).toBe('implemented');
  });

  it('pauses an unavailable agent model before MCP discovery or inference, without substitution', async () => {
    llm.providerId = 'copilot';
    const runStore = createRunStore({ configDir: workspaceRoot });
    const customMcp = { getTools: vi.fn() };
    const deps = makeDeps(workspaceRoot);
    registerChatRoute(app, { ...deps, customMcp, runStore,
      getAvailableModels: vi.fn(async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]),
    });
    const res = await app.invoke('POST', '/api/chat', { body: {
      model: 'claude-sonnet-4.6', agentName: 'sfe-component-expert',
      messages: [{ role: 'user', content: 'Check the component and PR status.' }],
    } });
    const events = parseSse(res.chunks);
    const action = events.find(event => event.type === 'requires_user_action').action;
    expect(action).toMatchObject({
      kind: 'model-selection', allowCustom: false,
      prompt: expect.stringContaining('claude-sonnet-4.6'),
      options: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon',
        response: expect.stringContaining('previous request'),
        modelPolicy: { source: 'user', model: 'gemini-4-neon', models: ['gemini-4-neon'] } }],
    });
    const run = runStore.list()[0];
    expect(run.status).toBe('paused');
    expect(run.pause.id).toBe(action.pauseId);
    expect(events.at(-1)).toMatchObject({ type: 'done', finish_reason: 'awaiting_user_action' });
    expect(res.writableEnded).toBe(true);
    expect(llm.create).not.toHaveBeenCalled();
    expect(customMcp.getTools).not.toHaveBeenCalled();
    expect(deps.setActiveModel).not.toHaveBeenCalled();
  });

  it('uses the explicitly chosen available model without restoring the agent default', async () => {
    llm.providerId = 'copilot';
    mockTextStream('The component status requires checking its repository.');
    const deps = makeDeps(workspaceRoot);
    registerChatRoute(app, { ...deps,
      getAvailableModels: vi.fn(async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }]),
    });
    const res = await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, model: 'gemini-4-neon', agentName: 'sfe-component-expert',
      modelPolicy: { source: 'user', model: 'gemini-4-neon' },
      messages: [{ role: 'user', content: 'Explain what a component PR status means.' }],
    } });
    expect(llm.create).toHaveBeenCalled();
    expect(llm.create.mock.calls[0][0].model).toBe('gemini-4-neon');
    expect(deps.setActiveModel).toHaveBeenCalledWith('gemini-4-neon');
    expect(parseSse(res.chunks).some(event => event.type === 'requires_user_action')).toBe(false);
  });

  it.each(['failed', 'empty'])('blocks %s live model discovery instead of guessing an offline model', async outcome => {
    llm.providerId = 'copilot';
    const getAvailableModels = outcome === 'failed'
      ? vi.fn().mockRejectedValue(new Error('models endpoint 503'))
      : vi.fn().mockResolvedValue([]);
    registerChatRoute(app, { ...makeDeps(workspaceRoot), getAvailableModels });
    const res = await app.invoke('POST', '/api/chat', { body: {
      model: 'claude-sonnet-4.6', messages: [{ role: 'user', content: 'Explain this component.' }],
    } });
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error',
      error: expect.stringMatching(/models endpoint 503|No chat models are available/) }));
    expect(events.some(event => event.type === 'requires_user_action')).toBe(false);
    expect(llm.create).not.toHaveBeenCalled();
    expect(res.writableEnded).toBe(true);
  });

  it('does not validate another provider against the Copilot model catalog', async () => {
    llm.providerId = 'local';
    mockTextStream('A local response.');
    const getAvailableModels = vi.fn();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), getAvailableModels });
    await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, model: 'local-model',
      messages: [{ role: 'user', content: 'Explain this component.' }],
    } });
    expect(getAvailableModels).not.toHaveBeenCalled();
    expect(llm.create.mock.calls[0][0].model).toBe('local-model');
  });

  it('does not contact or warn about unrelated MCP servers during chat preparation', async () => {
    llm.supportsTools = true;
    const tool = { type: 'function', function: {
      name: 'healthy_lookup', description: 'Read current status', parameters: { type: 'object', properties: {} },
    } };
    const customMcp = {
      getTools: vi.fn(async ({ signal, cachedOnly }) => {
        expect(signal.aborted).toBe(false);
        if (!cachedOnly) throw new Error('Unrelated MCP connection attempted');
        return [tool];
      }),
      getStatus: vi.fn(async () => ({ servers: [
        { id: 'suno', name: 'Suno', enabled: true, transport: 'http', lifecycle: { lastError: '401 Unauthorized' } },
        { id: 'figma', name: 'Figma', enabled: true, transport: 'http' },
      ] })),
    };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    mockTextStream('Current component status is available.');
    const res = await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, model: 'test-model',
      messages: [{ role: 'user', content: 'Check the current component and PR status.' }],
    } });
    const events = parseSse(res.chunks);
    expect(customMcp.getTools).toHaveBeenCalledExactlyOnceWith({ cachedOnly: true, signal: expect.any(AbortSignal) });
    expect(customMcp.getStatus).toHaveBeenCalledExactlyOnceWith({ includeTools: true, cachedOnly: true });
    expect(events.some(event => event.callId?.startsWith('mcp-discovery-') || event.type === 'notice')).toBe(false);
    expect(events.some(event => event.type === 'content' && event.content.includes('Current component status'))).toBe(true);
    expect(llm.create.mock.calls[0][0].tools).toContainEqual(tool);
    expect(llm.create.mock.calls[0][0].tools.some(t => t.function?.name === 'fauna_connect_mcp')).toBe(true);
    expect(llm.create.mock.calls[0][0].messages[0].content).toContain('Never connect to unrelated servers');
  });

  it('loads only the requested MCP and exposes only policy-allowed tools on the next model round', async () => {
    llm.supportsTools = true;
    const defs = ['music_lookup', 'music_delete', 'fauna_shell_exec', 'fauna_connect_mcp'].map(name => ({
      type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } },
    }));
    const customMcp = {
      getStatus: vi.fn(async () => ({ servers: [
        { id: 'music', name: 'Music', enabled: true, transport: 'http' },
        { id: 'figma', name: 'Figma', enabled: true, transport: 'http' },
      ] })),
      getTools: vi.fn(async opts => {
        if (opts.cachedOnly) return [];
        expect(opts.serverIds).toEqual(['music']);
        opts.onProgress({ serverId: 'music', serverName: 'Music', state: 'connecting' });
        opts.onProgress({ serverId: 'music', serverName: 'Music', state: 'ready', toolCount: defs.length });
        return defs;
      }),
      callTool: vi.fn(async () => JSON.stringify({ title: 'Fixture song' })),
    };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_connect_mcp', { serverId: 'music', reason: 'Find the requested music' }))
      .mockResolvedValueOnce(mockToolCallStream('music_lookup', {}))
      .mockResolvedValueOnce(mockStopStream('Found Fixture song.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, messages: [{ role: 'user', content: 'Find my music.' }],
      toolPolicy: { source: 'user', tools: ['music_lookup'] },
    } });
    expect(customMcp.getTools).toHaveBeenCalledTimes(2);
    expect(customMcp.getTools.mock.calls[1][0]).toMatchObject({
      serverIds: ['music'], autoStartEnabled: true, throwOnError: true, signal: expect.any(AbortSignal),
    });
    expect(llm.create.mock.calls[0][0].tools.map(t => t.function.name)).toEqual(['fauna_connect_mcp']);
    expect(llm.create.mock.calls[1][0].tools.map(t => t.function.name)).toEqual(['fauna_connect_mcp', 'music_lookup']);
    expect(customMcp.callTool).toHaveBeenCalledExactlyOnceWith('music_lookup', {}, { serverId: 'music' });
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({
      type: 'tool_activity_result', callId: 'mcp-discovery-music', status: 'completed',
    }));
  });

  it.each(['missing', 'disabled', 'stdio'])('rejects connecting to an unavailable MCP: %s', async serverId => {
    llm.supportsTools = true;
    const customMcp = {
      getTools: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ servers: [
        { id: 'music', name: 'Music', enabled: true, transport: 'http' },
        { id: 'disabled', name: 'Disabled', enabled: false, transport: 'http' },
        { id: 'stdio', name: 'Stdio', enabled: true, transport: 'stdio' },
      ] })),
    };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_connect_mcp', { serverId, reason: 'Read required data' }))
      .mockResolvedValueOnce(mockStopStream('This MCP is unavailable.'));
    await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, messages: [{ role: 'user', content: 'Read music.' }] } });
    expect(customMcp.getTools).toHaveBeenCalledExactlyOnceWith({ cachedOnly: true, signal: expect.any(AbortSignal) });
    const results = llm.create.mock.calls[1][0].messages.filter(message => message.role === 'tool');
    expect(JSON.stringify(results)).toContain('enabled HTTP MCP server was not found');
  });

  it.each([[], ['read']])('does not expose or execute lazy MCP discovery when the policy permits no external tools: %j', async tools => {
    llm.supportsTools = true;
    const customMcp = {
      getTools: vi.fn(async () => []),
      getStatus: vi.fn(async () => ({ servers: [{ id: 'music', name: 'Music', enabled: true, transport: 'http' }] })),
    };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_connect_mcp', { serverId: 'music', reason: 'Read required music' }))
      .mockResolvedValueOnce(mockStopStream('External tools are not permitted.'));
    await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, toolPolicy: { source: 'user', tools }, messages: [{ role: 'user', content: 'Explain the music.' }],
    } });
    expect(llm.create.mock.calls[0][0].tools?.some(t => t.function?.name === 'fauna_connect_mcp')).toBeFalsy();
    expect(customMcp.getTools).toHaveBeenCalledExactlyOnceWith({ cachedOnly: true, signal: expect.any(AbortSignal) });
  });

  it('refuses to execute cached MCP tools excluded by the current policy', async () => {
    llm.supportsTools = true;
    const customMcp = {
      getTools: vi.fn(async () => ['music_lookup', 'music_delete'].map(name => ({
        type: 'function', function: { name, parameters: { type: 'object', properties: {} } },
      }))),
      getStatus: vi.fn(async () => ({ servers: [
        { id: 'music', name: 'Music', enabled: true, transport: 'http', tools: ['music_lookup', 'music_delete'] },
      ] })),
      callTool: vi.fn(),
    };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create.mockResolvedValueOnce(mockToolCallStream('music_delete', {}))
      .mockResolvedValueOnce(mockStopStream('Deletion is not permitted.'));
    await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, toolPolicy: { source: 'user', tools: ['music_lookup'] },
      messages: [{ role: 'user', content: 'Find my music.' }],
    } });
    expect(customMcp.callTool).not.toHaveBeenCalled();
    expect(JSON.stringify(llm.create.mock.calls[1][0].messages)).toContain('MCP tool is not allowed');
  });

  it.each(['connect', 'call'])('pauses with a runtime sign-in action when required MCP authentication fails during %s', async phase => {
    llm.supportsTools = true;
    const authError = Object.assign(new Error('401 Unauthorized'), { authRequired: true, serverId: 'music', serverName: 'Music' });
    const tool = { type: 'function', function: { name: 'music_lookup', parameters: { type: 'object', properties: {} } } };
    const customMcp = {
      getTools: vi.fn(async opts => {
        if (opts.cachedOnly) return phase === 'call' ? [tool] : [];
        opts.onProgress({ serverId: 'music', serverName: 'Music', state: 'connecting' });
        opts.onProgress({ serverId: 'music', serverName: 'Music', state: 'error', error: authError.message, authRequired: true });
        throw authError;
      }),
      getStatus: vi.fn(async () => ({ servers: [
        { id: 'music', name: 'Music', enabled: true, transport: 'http', tools: phase === 'call' ? ['music_lookup'] : [] },
      ] })),
      callTool: vi.fn(async () => { throw authError; }),
    };
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp, runStore });
    llm.create.mockResolvedValueOnce(mockToolCallStream(phase === 'call' ? 'music_lookup' : 'fauna_connect_mcp',
      phase === 'call' ? {} : { serverId: 'music', reason: 'Find requested music' }))
      .mockResolvedValueOnce(mockStopStream('Sign in to Music to continue.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      isolatedContext: true, messages: [{ role: 'user', content: 'Find my music.' }],
    } });
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'notice', action: { kind: 'mcp-sign-in', serverId: 'music' } }));
    const action = events.find(event => event.type === 'requires_user_action')?.action;
    expect(action).toMatchObject({ kind: 'mcp-auth', serverId: 'music', options: expect.any(Array) });
    expect(action.options.map(option => option.id)).toEqual(['retry', 'skip']);
    expect(runStore.get(events.find(event => event.type === 'run_started').runId).status).toBe('paused');
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'awaiting_user_action' }));
  });

  it.each(['0', '1'])('checks already-resolved claims before accepting completion (smart agent %s)', async flag => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', flag);
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'feature.mjs'), 'export const value = 2;\n');
    const items = [{ id: 1, title: 'Verify existing behavior', status: 'completed' }];
    const workItems = [{ id: 'value', title: 'Feature returns two', kind: 'already-resolved',
      files: ['feature.mjs'], status: 'implemented', reason: 'The change was already made.' }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems }, 'register'))
      .mockImplementation(() => mockStopStream('DONE: The issue was already resolved.'));
    const res = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Check the review fix using existing tests.' }] } });
    const events = parseSse(res.chunks);
    const results = events.filter(event => event.type === 'task_result');
    expect(results.map(result => result.status)).toEqual([flag === '1' ? 'BLOCKED' : 'DONE']);
    if (flag === '1') {
      expect(results[0].verification.coverage).toMatchObject({ complete: false, unresolved: ['value'],
        shadowAssessment: { supported: false, differsFromCoverage: true } });
      expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'task_coverage_incomplete' }));
      expect(JSON.stringify(llm.create.mock.calls.at(-1)[0].messages)).toContain('already-resolved');
    }
  });

  it('captures user-excluded files before tools can edit and then register them as deferred', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'feature.mjs'), 'export const value = 1;\n');
    const items = [{ id: 1, title: 'Review feedback', status: 'completed' }];
    const requirement = { id: 'value', title: 'Future feature fix', files: ['feature.mjs'], status: 'pending' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
      path: path.join(workspaceRoot, 'feature.mjs'), content: 'export const value = 2;\n',
    }, 'excluded-edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check feature.mjs' }, 'check'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [requirement] }, 'register'))
      .mockImplementation(() => mockStopStream('DONE: Current stage is complete.'));
    const res = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Implement review fixes. Leave feature.mjs unchanged for now.' }] } });
    expect(fs.readFileSync(path.join(workspaceRoot, 'feature.mjs'), 'utf8')).toContain('value = 2');
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'task_coverage_incomplete' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_coverage',
      coverage: expect.objectContaining({ complete: false, constraintViolations: [
        expect.objectContaining({ id: 'value' }),
      ] }) }));
  });

  it('withholds rejected verification claims and restores the failed task on short follow-ups', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: path.join(workspaceRoot, 'state') });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    write(path.join(workspaceRoot, 'upload.js'), 'export const ready = false;');
    const items = [{ id: 1, title: 'Check upload', status: 'completed' }];
    const item = { id: 'upload', title: 'PDF drops without an error', files: ['upload.js'] };
    const goal = 'Check the PDF upload error.';
    const body = { conversationId: 'pdf', runId: 'pdf-first', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: goal }] };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [{ ...item, status: 'pending' }] }, 'register'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
        { ...item, status: 'verified', evidenceIds: ['missing'] },
      ] }, 'reject'))
      .mockImplementation(() => mockStopStream('PDF drag fixed.\n```gen-ui\n{"type":"Badge","props":{"label":"Verified","variant":"success"}}\n```'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body })).chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'task_coverage_incomplete' }));
    expect(events.some(event => event.type === 'content' || event.checkStatus)).toBe(false);
    expect(runStore.get('pdf-first').status).toBe('failed');
    expect(runStore.events('pdf-first').some(event => event.type === 'content')).toBe(false);

    llm.create.mockReset().mockResolvedValueOnce(mockStopStream('I’m patching that handler and checking the running page.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The test environment is offline.'));
    const retry = await app.invoke('POST', '/api/chat', { body: { ...body, runId: 'pdf-retry',
      messages: [{ role: 'user', content: 'bro\n\n[Current date and time: Monday, December 21, 2026 at 16:49]' }] } });
    expect(runStore.get('pdf-retry').taskContext).toMatchObject({ goal, retry: true });
    expect(runStore.get('pdf-retry').taskCoverage.items[0].id).toBe('upload');
    expect(parseSse(retry.chunks).filter(e => e.type === 'content').map(e => e.content))
      .toEqual(['BLOCKED: The test environment is offline.']);
  });

  it('does not publish an actionless answer after the user returns to an older defect, and keeps separate page checks pending', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    const runStore = createRunStore({ configDir: workspaceRoot });
    const url = 'http://127.0.0.1:43127/invoice';
    const user = content => ({ role: 'user', content });
    const history = [user('Created an invoice of 150k but it shows 0 in the amount ' + url),
      user('check the storage log and see why i got the 404 i have now'), user(url + ' its a 404')];
    const conversationStore = createConversationStore({ configDir: workspaceRoot });
    await conversationStore.put('invoices', { id: 'invoices', messages: history });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, conversationStore });
    llm.supportsTools = true;
    const submit = (runId, text) => app.invoke('POST', '/api/chat', {
      body: { conversationId: 'invoices', runId, taskCwd: workspaceRoot, messages: [user(text)] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: { ok: false, code: 'invalid_display_assertion', error: 'Invalid display assertion' } },
        });
      },
    });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'verify', url, mode: 'display',
      steps: [{ action: 'assert', selector: '#table', property: 'visible', expected: true }] }))
      .mockImplementation(() => mockStopStream('The invoice route is working. Only the PDF had a 404.'));
    await submit('route', url + ' its a 404');
    expect(runStore.get('route')).toMatchObject({ status: 'failed', pageIssue: { symptom: '404', verified: false } });
    llm.create.mockClear();
    const status = parseSse((await submit('status', 'where are we?')).chunks).find(e => e.type === 'content');
    expect(status.content).toContain('/invoice (404): unverified');
    expect(status.content).toContain('display assertion was invalid');
    expect(llm.create).not.toHaveBeenCalled();
    const report = 'if i put an invoice on a service charge for a unit, the amount shows on invoice page is 0 naira';
    llm.create.mockResolvedValueOnce(mockStopStream(summaryOnly + 'I’m tracing the stored invoice amount and the `/invoice` rendering path now.'))
      .mockImplementation(() => mockStopStream('The next step is a careful examination of the records.'));
    const events = parseSse((await submit('amount', report)).chunks);
    expect(events.find(event => event.type === 'task_context')).toMatchObject({ turnIntent: 'execute', taskContext: { displayTarget: url } });
    expect(llm.create.mock.calls[1][0].tool_choice).toMatchObject({ function: { name: 'fauna_browser' } });
    expect(llm.create.mock.calls[1][0].tools.find(t => t.function.name === 'fauna_browser').function.parameters.properties.action.enum).toEqual(['snapshot']);
    expect(events.some(event => event.type === 'content')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(runStore.get('amount')).toMatchObject({ status: 'failed', taskScope: { writable: true },
      requestProfile: { turnIntent: 'execute' }, taskContext: { goal: report }, pageIssue: { symptom: 'amount', target: url } });
    const pending = parseSse((await submit('status-again', 'where are we?')).chunks).find(e => e.type === 'content').content;
    expect(pending).toContain('/invoice (404): unverified');
    expect(pending).toContain('/invoice (amount): unverified');
  });

  it.skipIf(process.platform === 'win32')('runs an isolated experiment through chat and returns fresh history without modifying HEAD', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    registerChatRoute(app, makeDeps(workspaceRoot));
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot });
    git('init', '-q');
    const file = path.join(workspaceRoot, 'bench.js');
    fs.writeFileSync(file, 'console.log(0)\n');
    git('add', 'bench.js');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'baseline');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_experiment', { action: 'list' }, 'prior'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_experiment', {
        action: 'run', hypothesis: 'Expect 150000', command: 'node bench.js',
        patch: '--- a/bench.js\n+++ b/bench.js\n@@ -1 +1 @@\n-console.log(0)\n+console.log(150000)\n',
      }, 'compare'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_experiment', { action: 'list' }, 'after'))
      .mockImplementation(() => mockStopStream('The isolated candidate produced 150000.'));
    await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Run an experiment comparing two amounts with node bench.js' },
    ] } });
    const messages = llm.create.mock.calls[3][0].messages;
    const result = id => JSON.parse(messages.find(m => m.tool_call_id === id).content);
    expect(result('prior').items).toEqual([]);
    expect(result('compare')).toMatchObject({ ok: true, experiment: { candidate: { stdout: '150000\n' } } });
    expect(result('after').items[0].id).toBe(result('compare').experiment.id);
    expect(fs.readFileSync(file, 'utf8')).toBe('console.log(0)\n');
  });

  it('lets a novel engineering task consult papers without replacing local implementation and verification', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const researchService = { search: vi.fn(async () => ({ status: 'unavailable', reason: 'rate limit', sources: [] })) };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), researchService });
    const file = path.join(workspaceRoot, 'cache.js');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_web_search', { query: 'cache eviction' }, 'papers'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: file, content: 'export const capacity = 10;' }, 'write'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check cache.js', cwd: workspaceRoot }, 'validate'))
      .mockImplementation(() => mockStopStream('The local prototype passes syntax validation. Literature was unavailable.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Implement a novel cache prototype using research papers.' },
    ] } });
    const first = llm.create.mock.calls[0][0];
    expect(first.tools.map(t => t.function.name)).toEqual(expect.arrayContaining(['fauna_web_search', 'fauna_fetch_web', 'fauna_shell_exec', 'fauna_experiment']));
    expect(first.messages.some(m => m.role === 'system' && m.content.includes('Exploratory tasks'))).toBe(true);
    expect(researchService.search).toHaveBeenCalledWith(expect.objectContaining({ kind: 'papers' }));
    expect(fs.readFileSync(file, 'utf8')).toContain('capacity');
    expect(parseSse(res.chunks).some(event => event.type === 'task_result' && event.status === 'DONE')).toBe(true);
  });

  it('switches repeated unsupported diagnostic commands to scoped discovery and keeps the source hypothesis', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'go.mod'), 'module billing');
    write(path.join(workspaceRoot, 'invoice.go'), 'package billing\nconst Amount = 0');
    write(path.join(workspaceRoot, 'invoice_test.go'), 'package billing');
    const shell = vi.spyOn(shellRunner, 'runShell');
    const answer = 'invoice.go sets Amount to zero. This is a hypothesis; the test has not run.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'go test ./...' }, 'all'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'go test -v ./...' }, 'again'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_grep', { query: 'Amount' }, 'search'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'invoice.go') }, 'read'))
      .mockImplementation(() => mockStopStream(answer));
    const result = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Diagnose the invoice calculation regression in Go' },
    ] } });
    expect(shell).not.toHaveBeenCalled();
    expect(llm.create.mock.calls[0][0].messages.some(m => m.role === 'system'
      && m.content.includes('invoice_test.go') && m.content.includes('invoice.go'))).toBe(true);
    expect(llm.create.mock.calls[2][0].tool_choice?.function?.name).toBe('fauna_grep');
    expect(parseSse(result.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
  });

  it('saves a corrected file path as project context rather than global guidance', async () => {
    llm.supportsTools = true;
    const projectId = 'billing';
    vi.spyOn(projectManager, 'getProject').mockReturnValue({ id: projectId, rootPath: workspaceRoot, permissions: {} });
    const remember = vi.spyOn(memoryStore, 'remember').mockReturnValue({ ok: true });
    write(path.join(workspaceRoot, 'src/amount.py'), 'amount = 150000');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'amount.py') }, 'wrong'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'src/amount.py') }, 'right'))
      .mockImplementation(() => mockStopStream('The amount is 150000.'));
    await app.invoke('POST', '/api/chat', { body: { projectId, taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Read amount.py' },
    ] } });
    expect(remember).toHaveBeenCalledWith(expect.stringContaining('src/amount.py'), expect.objectContaining({
      category: 'context', kind: 'dynamic', containerTag: 'project:billing',
    }));
  });

  it('recovers an actionless similar-invoice blocker through source and a real isolated failing check', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const source = path.join(workspaceRoot, 'invoice.cjs');
    write(source, 'module.exports = (entered, outstanding) => outstanding;');
    write(path.join(workspaceRoot, 'invoice.test.cjs'), "require('node:assert').strictEqual(require('./invoice.cjs')(150000, 0), 150000);");
    const answer = 'The isolated invoice.test.cjs reproduced 0 instead of 150000. invoice.cjs uses the outstanding balance. The original row remains unverified.';
    llm.create.mockResolvedValueOnce(mockStopStream('BLOCKED: The unit has no tenant.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_grep', { query: 'outstanding', include: '*.cjs' }, 'search'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: No data available in table.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: source }, 'read'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The original row is absent.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test invoice.test.cjs', cwd: workspaceRoot }, 'recreate'))
      .mockImplementation(() => mockStopStream(answer));
    const result = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'created an invoice of 150k but it shows 0 in the amount http://127.0.0.1:43127/invoice for plot 18 property for 1 br. Can you check why the amount is not displaying correctly' },
      { role: 'assistant', content: 'BLOCKED: original invoice missing.' },
      { role: 'user', content: 'recreate similar invoice' },
    ] } });
    const events = parseSse(result.chunks);
    expect(llm.create.mock.calls[1]?.[0].tool_choice?.function?.name).toBe('fauna_grep');
    expect(llm.create.mock.calls[3]?.[0].tool_choice?.function?.name).toBe('fauna_read_file');
    expect(JSON.stringify(llm.create.mock.calls[6]?.[0].messages)).toContain('ERR_ASSERTION');
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
    expect(events.some(e => e.type === 'client_tool_pending' || e.status === 'BLOCKED' || e.checkStatus === 'browser')).toBe(false);
  });

  it('recovers a premature browser refusal, fills and dispatches once without a redundant approval, then inspects the outcome', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const url = 'http://localhost:4000/invoice';
    const browser = (args, id) => mockToolCallStream('fauna_browser', args, id);
    const cell = { action: 'assert', selector: '#row18 .amount', property: 'text', expected: '150,000' };
    llm.create.mockResolvedValueOnce(mockStopStream('Browser automation was disallowed.'))
      .mockResolvedValueOnce(browser({ action: 'snapshot' }, 'before'))
      .mockResolvedValueOnce(browser({ action: 'type', selector: '#amount', text: '150000' }, 'amount'))
      .mockResolvedValueOnce(browser({ action: 'submit', selector: '#save' }, 'submit'))
      .mockResolvedValueOnce(mockStopStream('I submitted the invoice.'))
      .mockResolvedValueOnce(browser({ action: 'snapshot', selector: '#row18' }, 'inspect'))
      .mockResolvedValueOnce(browser({ action: 'submit', selector: '#save' }, 'duplicate'))
      .mockResolvedValueOnce(browser({ action: 'verify', mode: 'display', url, steps: [cell] }, 'verify'))
      .mockImplementation(() => mockStopStream('I recreated the invoice. Row 18 shows 150,000.'));
    const calls = [];
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [
        { role: 'user', content: `Created an invoice of 150k but it shows 0 in the amount ${url}. Deleted the invoice, recreate it and verify the errors` },
        { role: 'user', content: 'recreate the invoice' },
      ] },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        calls.push(event.args);
        const result = event.args.action === 'verify' ? {
          ...browserEvidence, url, startUrl: url, mode: 'display', tabId: 'invoice', ok: true,
          steps: [{ action: 'assert', ok: true }], checks: [{ ...cell, actual: cell.expected, matched: 1, visible: true, ok: true }],
        } : event.args.action === 'type' ? { ok: true, edited: true }
          : event.args.action === 'submit' ? { ok: true, submitted: true } : { ok: true, matched: 1, text: '150,000' };
        void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId, result } });
      },
    });
    expect(calls.map(c => c.action)).toEqual(['snapshot', 'type', 'submit', 'snapshot', 'verify']);
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual(['I recreated the invoice. Row 18 shows 150,000.']);
    expect(calls[1].__faunaDraft).toEqual(calls[2].__faunaDraft);
    expect(calls[2].__faunaDraft.origin).toBe('http://localhost:4000');
    expect(parseSse(res.chunks).some(e => ['tool_permission_request', 'requires_user_action'].includes(e.type))).toBe(false);
  });

  it('replaces rejected PHP probes with scoped setup facts and a runnable test, not a completed reproduction', async () => {
    llm.supportsTools = true;
    const test = 'tests/Feature/InvoiceServiceChargeTest.php';
    const command = `php vendor/bin/phpunit ${test}`;
    const bin = path.join(workspaceRoot, 'bin');
    write(path.join(workspaceRoot, test), '<?php // isolated fixture');
    write(path.join(workspaceRoot, 'vendor/bin/phpunit'), 'fixture');
    write(path.join(workspaceRoot, 'phpunit.xml'), '<phpunit/>');
    write(path.join(bin, 'php'), '#!/bin/sh\necho "OK (1 test, 1 assertion)"\n');
    fs.chmodSync(path.join(bin, 'php'), 0o755);
    registerChatRoute(app, { ...makeDeps(workspaceRoot), augmentedPath: bin });
    const execute = vi.spyOn(shellRunner, 'runShell');
    onTestFinished(() => execute.mockRestore());
    const answer = 'The controller test passed. The browser handler could overwrite the amount; that remains unverified.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, test) }, 'read'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command: 'vendor/bin/phpunit --filter total' }, 'unsupported'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'test -x vendor/bin/phpunit && echo phpunit-present; php -v | head -1' }, 'probe'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ title: 'Run isolated reproduction safely', status: 'completed' }] }, 'premature'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command }, 'check'))
      .mockResolvedValueOnce(mockStopStream('The first divergence occurs in the create-invoice form. The backend therefore receives zero.'))
      .mockImplementation(() => mockStopStream(answer));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice. Deleted the invoice, recreate it and verify the errors' },
      { role: 'user', content: 'recreate the invoice' },
    ] } });
    const messages = llm.create.mock.calls[4][0].messages;
    const output = id => messages.find(m => m.tool_call_id === id).content;
    expect(output('read')).toContain(command);
    expect(output('probe')).toContain(command);
    expect(output('premature')).toContain('No test outcome');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].command).toBe(command);
    expect(llm.create.mock.calls[5][0].messages.find(m => m.tool_call_id === 'check').content).toContain('scenario: passed');
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
  });

  it.each([true, false])('recovers inline recreation of a deleted invoice without a repair checklist (Laravel assertion: %s)', async assertion => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const report = 'created an invoice of 150k but it shows 0 in the amount http://127.0.0.1:43127/invoice for plot 18 property for 1 br. Can you check why the amount is not displaying correctly. Deleted the invoice, recreate it and verify the errors';
    const messages = [{ role: 'user', content: 'Create a tenant' }, { role: 'user', content: report }];
    const task = buildTaskRequirements(messages);
    expect(task.state.requirements).toEqual([report]);
    expect(task.investigation?.recreate).toBe(true);
    expect(buildTaskRequirements([{ role: 'user', content: 'continue' }], null, task.state).investigation).toEqual(task.investigation);
    const file = 'tests/Feature/InvoiceServiceChargeTest.php';
    const command = `php artisan test ${file} --filter=manual_service_charge_amount_is_saved_and_displayed`;
    write(path.join(workspaceRoot, file), '<?php // isolated regression fixture');
    const source = path.join(workspaceRoot, 'InvoiceController.php');
    write(source, '<?php $amount = $balance;');
    const execute = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      cwd: workspaceRoot, command, ok: false, exitCode: 1, stderr: 'PHP Deprecated: legacy API',
      stdout: assertion ? 'Failed asserting that 0 is identical to 150000.' : 'PHP Fatal error: missing extension',
    });
    onTestFinished(() => execute.mockRestore());
    const claim = 'The isolated test reproduced 0 instead of 150000. InvoiceController.php uses the balance. The deleted row is not verified.';
    const answer = assertion ? claim : 'The test failed before assertions due to a missing PHP extension. InvoiceController.php uses the balance, which could explain zero.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { workItems: [{ id: 'invoice-zero-display', verification: 'browser' }] }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: source }, 'read'))
      .mockResolvedValueOnce(mockStopStream('The original row is gone.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: command + ' && echo done', cwd: workspaceRoot }, 'compound'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command, cwd: workspaceRoot }, 'test'))
      .mockResolvedValueOnce(mockStopStream(claim))
      .mockImplementation(() => mockStopStream(answer));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0].command).toBe(command);
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
  });

  it('answers a display question from inspected source without submitting, editing or claiming a live fix', async () => {
    llm.supportsTools = true;
    const source = path.join(workspaceRoot, 'invoice.cjs');
    write(source, 'module.exports = (entered, outstanding) => outstanding;');
    const answer = 'invoice.cjs uses outstanding rather than entered. That could explain zero; the original invoice is unverified.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'click', selector: '#submit' }, 'submit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: source, content: 'changed' }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: source }, 'read'))
      .mockResolvedValueOnce(mockStopStream('The invoice is fixed.'))
      .mockImplementation(() => mockStopStream(answer));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice. Can you check why the amount is not displaying correctly?' },
    ] } });
    const events = parseSse(res.chunks);
    expect(events.some(e => e.type === 'client_tool_pending')).toBe(false);
    expect(fs.readFileSync(source, 'utf8')).toContain('=> outstanding');
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual([answer]);
  });

  it('rejects a local display defect ending with skill lookup, investigation or unsupported success', async () => {
    llm.supportsTools = true;
    const report = 'created an invoice of 150k but it shows 0 in the amount http://127.0.0.1:43127/invoice';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_get_skill', { name: 'test' }))
      .mockResolvedValueOnce(mockStopStream('I’m continuing the active fix now.'))
      .mockResolvedValueOnce(mockStopStream('I’m preserving the tenant-defined expected total.'))
      .mockImplementation(() => mockStopStream('The amount is correct now.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: report }],
    } })).chunks);
    expect(events.filter(event => event.type === 'content')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(llm.create.mock.calls.length).toBeLessThanOrEqual(5);
    expect(JSON.stringify(llm.create.mock.calls[2][0].messages)).toContain('Reproduce');
  });

  it('does not let cached reads and skill lookups reset discovery progress', async () => {
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'invoice.js');
    write(file, 'export const amount = 0;');
    async function* batch(round) {
      const tool_calls = Array.from({ length: 8 }, (_, index) => ({
        index, id: `mixed-${round}-${index}`, type: 'function',
        function: index % 2 ? { name: 'fauna_read_file', arguments: JSON.stringify({ path: file }) }
          : { name: 'fauna_list_skills', arguments: '{}' },
      }));
      yield { choices: [{ delta: { tool_calls }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
    }
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'source'))
      .mockResolvedValueOnce(batch(1)).mockResolvedValueOnce(batch(2))
      .mockImplementation(() => mockStopStream('Done.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Invoice shows 0 instead of 150000 http://localhost:43127/invoice' }],
    } })).chunks);
    expect(JSON.stringify(llm.create.mock.calls[2][0].messages)).toContain('Stop broad searches');
    expect(llm.create.mock.calls[3][0].tools).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED',
      content: expect.stringContaining('No new source') }));
  });

  it('redirects batches of searches and stops a repeated search loop without forcing a blind edit', async () => {
    llm.supportsTools = true;
    async function* batch(round) {
      const tool_calls = Array.from({ length: 8 }, (_, index) => ({
        index, id: `search-${round}-${index}`, type: 'function',
        function: { name: 'fauna_grep', arguments: JSON.stringify({ query: `invoice${round}${index}`, include: '*.php' }) },
      }));
      yield { choices: [{ delta: { tool_calls }, finish_reason: null }] };
      yield { choices: [{ delta: {}, finish_reason: 'tool_calls' }] };
    }
    llm.create.mockResolvedValueOnce(batch(1)).mockResolvedValueOnce(batch(2))
      .mockResolvedValueOnce(mockStopStream('I’m continuing the active fix now.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Invoice shows 0 instead of 150000 http://localhost:43127/invoice' }],
    } })).chunks);
    expect(JSON.stringify(llm.create.mock.calls[1][0].messages)).toContain('Stop broad searches');
    expect(llm.create.mock.calls[2][0].tools).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED', content: expect.stringContaining('Repeated searches') }));
  });

  it('does not finish a diagnostic turn with only a progress update', async () => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockStopStream('I’m continuing the active fix now.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: No diagnostic logs were available.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Inspect the invoice logs.' }],
    } })).chunks);
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual(['BLOCKED: No diagnostic logs were available.']);
  });

  it('blocks oversized inline attachments before provider submission rather than answering without them', async () => {
    llm.vision = true;
    try {
      const response = await app.invoke('POST', '/api/chat', { body: { messages: [
        { role: 'user', content: 'Describe this image.', images: [{ mime: 'image/png', base64: 'A'.repeat(16 * 1024 * 1024) }] },
      ] } });
      expect(llm.create).not.toHaveBeenCalled();
      expect(parseSse(response.chunks)).toContainEqual(expect.objectContaining({ type: 'task_result',
        status: 'BLOCKED', content: expect.stringContaining('Reattach fewer or smaller images') }));
    } finally { llm.vision = false; }
  });

  it('omits invalid screenshot data without losing valid images or resending historical bytes', async () => {
    llm.vision = true;
    try {
      mockTextStream('Read the remaining screenshot.');
      const image = url => ({ type: 'image_url', image_url: { url } });
      const valid = image('data:image/png;base64,iVBORw0KGgo=');
      const events = parseSse((await app.invoke('POST', '/api/chat', { body: { messages: [
        { role: 'user', content: [valid] },
        { role: 'assistant', content: 'Earlier answer.' },
        { role: 'user', content: [{ type: 'text', text: 'Read the screenshot.' }, valid,
          image('data:image/png;base64,undefined'), image('data:image/png;base64,@@@')] },
      ] } })).chunks);
      const parts = llm.create.mock.calls[0][0].messages.flatMap(m => Array.isArray(m.content) ? m.content : []);
      expect(parts.filter(p => p.type === 'image_url')).toEqual([valid]);
      expect(events.some(e => e.type === 'notice' && /reattach/i.test(e.message))).toBe(true);
    } finally { llm.vision = false; }
  });

  it('blocks repeated zero-tool promises even for a diagnostic question', async () => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockStopStream('I’m checking the upload now. Then I’ll repair the failing layer.'))
      .mockImplementation(() => mockStopStream('Fixed.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Is it a symlink issue? It still persists.' }],
    } });
    const events = parseSse(res.chunks);
    expect(llm.create).toHaveBeenCalledTimes(3);
    expect(events.some(event => event.type === 'content')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
  });

  it('withholds arbitrary progress prose on engineering requests even if the model lacks native tools', async () => {
    llm.supportsTools = false;
    llm.create.mockImplementation(() => mockStopStream('A careful examination of the source is under way.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Implement the invoice calculation in invoice.js' }],
    } })).chunks);
    expect(events.some(event => event.type === 'content')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(llm.create.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('rejects a fabricated final answer for a normal implementation turn with no actions', async () => {
    llm.supportsTools = true;
    llm.create.mockImplementation(() => mockStopStream('The PDF handler is fixed. All four tests passed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Fix the PDF handler.' }],
    } })).chunks);
    expect(events.some(event => event.type === 'content' || event.checkStatus)).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'implementation_incomplete' }));
  });

  it.each([
    ['Added the dashboard tab, any way we can monitor evaluations through the API', '[Resolved live browser tab context — already extracted]\nRun tests. Deploy the UI.'],
    ['Is it best to create an MCP for this integration', '[Same browser tab(s) as the previous turn — use browser-ext-action]'],
  ])('answers the question without executing attached instructions: %s', async (question, context) => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const file = path.join(workspaceRoot, 'api.md');
    write(file, 'GET /evaluations');
    const answer = 'Creating an MCP is optional. Use the evaluations endpoint for monitoring.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'inspect'))
      .mockImplementation(() => mockStopStream('DONE:\n' + answer));
    const content = question + '\n\n```\n// Browser page: Dashboard\n// Ref: https://example.org\n// Meta: tabId=1\n```\n\n' + context;
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, autonomousMode: true, messages: [{ role: 'user', content }],
    } })).chunks);
    expect(events.filter(e => e.type === 'error')).toEqual([]);
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toContain(answer);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(llm.create.mock.calls[0][0].messages.findLast(m => m.role === 'user').content).toContain(context);
  });

  it('accepts an evidence-backed answer without turning quoted changes or an optional offer into instructions', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const request = 'Tradeoffs of “delete the old cache and create a new one”';
    const context = '\n[arbitrary integration]\nFix the UI. Verify it in the live browser.';
    const answer = 'Creating a new cache loses the warm entries. If you want, I can write a migration.';
    const file = path.join(workspaceRoot, 'cache.txt');
    write(file, 'warm');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { test: 'exit 1' } }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'inspect'))
      .mockImplementation(() => mockStopStream('DONE:\n' + answer));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, autonomousMode: true, messages: [
        { role: 'user', content: 'Implement the cache.' }, { role: 'assistant', content: 'Implemented.' },
        { role: 'user', content: request + context, requestLength: request.length },
      ],
    } })).chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(events.filter(e => e.type === 'tool_call').map(e => e.name)).toEqual(['fauna_read_file']);
    expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toContain(answer);
    const projected = llm.create.mock.calls[0][0].messages.findLast(m => m.role === 'user');
    expect(projected.content).toContain(context);
    expect(projected.content).toContain('Supporting context');
    expect(projected).not.toHaveProperty('requestLength');
  });

  it.each(['temporary', 'existing', 'other edit'])('scopes verification after analysis cleanup: %s', async kind => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const root = path.join(workspaceRoot, 'lookup');
    const file = path.join(root, 'results.json');
    write(path.join(root, 'source.js'), 'const value = 1;');
    if (kind === 'existing') write(file, '[]');
    if (kind === 'other edit') llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file',
      { path: path.join(root, 'source.js'), content: 'const value = 2;' }, 'edit'));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: file, content: '[42]' }, 'export'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        cwd: root, command: `node -e "const fs=require('fs');console.log(fs.readFileSync('results.json','utf8'));fs.unlinkSync('results.json')"`,
      }, 'cleanup'))
      .mockImplementation(() => mockStopStream('The matching record is 42.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: root, messages: [{ role: 'user', content: 'Which record matches the catalog?' }],
    } })).chunks);
    expect(fs.existsSync(file)).toBe(false);
    expect(JSON.stringify(llm.create.mock.calls[2][0].messages)).toContain('[42]');
    if (kind === 'temporary') {
      expect(llm.create).toHaveBeenCalledTimes(3);
      expect(events.some(e => e.type === 'content' && e.content.includes('matching record'))).toBe(true);
    } else expect(events.some(e => e.finish_reason === 'verification_missing')).toBe(true);
  });

  it('only offers file cards for outputs that still exist at completion', async () => {
    llm.supportsTools = true;
    const draft = path.join(workspaceRoot, 'draft.md');
    const final = path.join(workspaceRoot, 'final.md');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: draft, content: 'Draft' }, 'draft'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: final, content: 'Final' }, 'final'))
      .mockImplementation(() => {
        fs.rmSync(draft, { force: true });
        return mockStopStream('Here is the report.');
      });
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Save the report.' }],
    } })).chunks);
    expect(events.filter(e => e.type === 'artifact_created').map(e => e.path)).toEqual([final]);
  });

  it.each(['direct', 'approved', 'legacy pause', 'explicit test', 'code edit', 'no evidence', 'false pass'])('scopes failed checks to the requested assessment: %s', async kind => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const project = path.join(workspaceRoot, 'project');
    const file = path.join(project, 'resolver.py');
    write(file, 'def resolve(): return "custom grader"');
    const runStore = createRunStore({ configDir: workspaceRoot });
    const actionLimiter = new SessionActionLimiter({ maxActions: 2 });
    const approved = kind === 'approved' || kind === 'legacy pause';
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore, ...(approved ? { actionLimiter } : {}) });
    const question = 'Is the platform able to evaluate agent output against presentation packs?';
    const messages = [{ role: 'user', content: 'Does scoring work like the other platform?' },
      { role: 'user', content: kind === 'explicit test' ? question + ' Run the Python tests.' : question }];
    if (approved) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'read'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: path.join(project, 'assessment.md'), content: '# Assessment\n' }, 'report'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(project, 'assessment.md') }, 'review'))
        .mockResolvedValueOnce(mockStopStream('Waiting for approval.'));
      const paused = await app.invoke('POST', '/api/chat', { body: {
        taskCwd: project, conversationId: 'assessment', runId: 'first', messages,
      } });
      const action = parseSse(paused.chunks).find(e => e.type === 'requires_user_action').action;
      const first = runStore.get('first');
      expect(first.unfinished.changed).toBe(false);
      if (kind === 'legacy pause') {
        runStore.update('first', { unfinished: { ...first.unfinished, changed: true },
          taskContext: { ...first.taskContext, goal: messages[0].content, requirements: messages.map(m => m.content) } });
      }
      messages.splice(0, messages.length, { role: 'user', content: action.options.find(o => o.id === 'allow-more').response });
      llm.create.mockReset();
    }
    if (kind !== 'no evidence') llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'source'));
    if (kind === 'direct' || kind === 'code edit') llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
      path: kind === 'direct' ? path.join(project, 'assessment.md') : file, content: '# Assessment\n',
    }, 'report'));
    const execute = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      ok: false, exitCode: 5, stdout: '', stderr: 'Ran 0 tests\nNO TESTS RAN', cwd: workspaceRoot,
    });
    const answer = kind === 'false pass' ? 'DONE: All tests passed.' : 'DONE: The resolver selects a custom grader. No built-in integration was found.';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      command: 'python3 -m unittest discover -s tests -p test_grading_resolver.py',
    }, 'probe')).mockImplementation(() => mockStopStream(answer));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: project, conversationId: 'assessment', runId: 'assessment', messages,
    } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'probe')).toMatchObject({ status: 'failed' });
    const optional = kind === 'direct' || approved;
    expect(events.find(e => e.type === 'task_result')?.status).toBe(optional ? 'DONE' : 'BLOCKED');
    const content = events.filter(e => e.type === 'content').map(e => e.content).join('');
    if (optional) {
      expect(content).toContain(answer);
      expect(content).toContain('optional check failed');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(llm.create).toHaveBeenCalledTimes(kind === 'direct' ? 4 : 3);
    } else expect(content).not.toContain(answer);
  });

  it('does not renew required validation retries for unrelated successful inspections', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    vi.spyOn(shellRunner, 'runShell').mockResolvedValue({ ok: false, exitCode: 1, stdout: '', stderr: 'failed', cwd: workspaceRoot });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'python3 -m pytest' }, 'suite'));
    for (let i = 0; i < 3; i++) {
      const file = path.join(workspaceRoot, `note-${i}.txt`);
      write(file, `Unrelated note ${i}`);
      llm.create.mockResolvedValueOnce(mockStopStream('All tests passed.'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: file }, 'note-' + i));
    }
    llm.create.mockImplementation(() => mockStopStream('All tests passed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Run the Python tests.' }],
    } })).chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
    expect(llm.create).toHaveBeenCalledTimes(6);
  });

  it.each(['search', 'query', 'failed only'])('keeps independent inspection evidence after a failed probe: %s', async strategy => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'Invoice.php'), '<?php // organization_id');
    const execute = vi.spyOn(shellRunner, 'runShell').mockResolvedValueOnce({
      ok: true, exitCode: 0, stdout: '   Error  Call to undefined method SchemaBuilder::getTables().', stderr: '', cwd: workspaceRoot,
    });
    onTestFinished(() => execute.mockRestore());
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      command: 'php artisan tinker --execute="dump(1)"',
    }, 'unsupported'));
    if (strategy === 'search') {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_grep', { query: 'organization_id', include: '*.php' }, 'search'));
    } else if (strategy === 'query') {
      execute.mockResolvedValueOnce({ ok: true, exitCode: 0, stdout: 'organization_id', stderr: '', cwd: workspaceRoot });
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'php artisan tinker --execute="dump(2)"' }, 'schema'));
    }
    const answer = 'DONE: I found organization_id, but that alone does not establish isolation.';
    llm.create.mockImplementation(() => mockStopStream(answer));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Does the app currently support multiple organisations?' }],
    } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'unsupported')).toMatchObject({ status: 'failed' });
    expect(events.find(e => e.type === 'task_result')?.status).toBe(strategy === 'failed only' ? 'BLOCKED' : 'DONE');
    if (strategy !== 'failed only') expect(events.filter(e => e.type === 'content').map(e => e.content).join('')).toContain('organization_id');
  });

  it('does not accept evidence invented in an autonomous DONE marker', async () => {
    llm.supportsTools = true;
    llm.create.mockImplementation(() => mockStopStream('DONE: I ran the tests, all checks passed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      autonomousMode: true, taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check the upload handler.' }],
    } })).chunks);
    expect(events.filter(event => event.type === 'content').map(event => event.content))
      .toEqual([expect.stringMatching(/^BLOCKED:/)]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
  });

  it('does not accept parsed test output as execution or clear a failed structured test with it', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'invoice.test.cjs'), "throw Error('wrong total');");
    const command = 'node --test invoice.test.cjs';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command }, 'failed'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_test_results', { command, output: 'Tests: 58 passed' }, 'pasted'))
      .mockImplementation(() => mockStopStream('All tests passed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Check the invoice tests.' }],
    } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'failed')?.status).toBe('failed');
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED',
      content: expect.stringContaining(command) }));
  });

  it.each([true, false])('only reconciles a missing checksum preflight after the corrected chain runs (corrected: %s)', async corrected => {
    llm.supportsTools = true;
    const cwd = path.join(workspaceRoot, 'server');
    write(path.join(cwd, 'aiService.js'), 'module.exports = 1;');
    write(path.join(cwd, 'routes/superAdmin.js'), 'module.exports = 2;');
    write(path.join(cwd, 'package.json'), JSON.stringify({ scripts: { test: 'node --test feature.test.cjs' } }));
    write(path.join(cwd, 'feature.test.cjs'), "require('node:assert').equal(require('./aiService'), 1);");
    const failed = 'sha256sum server/aiService.js server/routes/superAdmin.js && npm test -- --runInBand';
    const retry = corrected ? 'sha256sum aiService.js routes/superAdmin.js && npm test' : 'npm test';
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd, command: failed }, 'bad-path'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd, command: retry }, 'retry'))
      .mockImplementation(() => mockStopStream('DONE: Checked the package.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, autonomousMode: true,
      messages: [{ role: 'user', content: 'Check the deployment.' }],
    } })).chunks);
    expect(events.filter(e => e.type === 'tool_activity_result').map(e => e.status)).toEqual(['failed', 'completed']);
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: corrected ? 'DONE' : 'BLOCKED' });
  });

  it('repairs a rejected deployment plan with a current wrapper check without re-registering dependencies', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: {
      'verify:deployment': 'node --check server/aiService.js && npm test', test: 'npm --prefix server test',
    } }));
    write(path.join(workspaceRoot, 'server/package.json'), JSON.stringify({ scripts: { test: 'node --test tests/*.test.js' } }));
    write(path.join(workspaceRoot, 'server/aiService.js'), 'module.exports = 1;');
    write(path.join(workspaceRoot, 'server/tests/aiService.test.js'), "require('node:assert').equal(require('../aiService'), 1);");
    const id = 'deployment-validation';
    const files = ['server/aiService.js', 'server/tests/aiService.test.js'];
    const items = [{ id: 1, title: 'Check deployment', status: 'completed' }];
    const plan = (callId, update) => mockToolCallStream('fauna_plan', { items, workItems: [{ id, ...update }] }, callId);
    llm.create.mockResolvedValueOnce(plan('register', { title: 'Check local behavior', status: 'pending', files }))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run verify:deployment' }, 'suite'))
      .mockResolvedValueOnce(plan('rejected', { status: 'verified', files: [], evidenceIds: ['suite'] }))
      .mockResolvedValueOnce(plan('repair', { status: 'verified', evidenceIds: ['suite'] }))
      .mockImplementation(() => mockStopStream('DONE: Local deployment tests passed.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, autonomousMode: true,
      messages: [{ role: 'user', content: 'Check the deployment tests.' }],
    } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'rejected')?.status).toBe('failed');
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE', checkStatus: 'coverage',
      verification: { coverage: { items: [{ id, files, evidenceIds: ['suite'] }] } } });
  });

  it('does not clear a failed behavioral check with a different successful command', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'upload.test.cjs'), "throw Error('Drop failed');");
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      command: 'node --test upload.test.cjs', cwd: workspaceRoot,
    }, 'behavior'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: 'node --check upload.test.cjs', cwd: workspaceRoot,
      }, 'syntax'))
      .mockImplementation(() => mockStopStream('The upload is verified.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Check the upload.' }], taskCwd: workspaceRoot,
    } })).chunks);
    expect(events.some(event => event.type === 'content' || event.checkStatus)).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED',
      content: expect.stringContaining('node --test upload.test.cjs') }));
  });

  it.each([false, true])('requires the original failing regression test after an edit (weakened: %s)', async weakened => {
    llm.supportsTools = true;
    const source = path.join(workspaceRoot, 'upload.cjs');
    const test = path.join(workspaceRoot, 'upload.test.cjs');
    write(source, 'module.exports = false;');
    write(test, "require('node:assert').equal(require('./upload.cjs'), true, 'Upload error');");
    const args = { command: 'node --test upload.test.cjs', cwd: workspaceRoot };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', args, 'red'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: source, content: 'module.exports = true;' }, 'fix'));
    if (weakened) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
      path: test, content: "require('node:assert').ok(true);",
    }, 'weaken'));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', args, 'green'))
      .mockImplementation(() => mockStopStream('Fixed the upload error.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Fix the "Upload error" bug.' }] } });
    const events = parseSse(res.chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'red')?.status).toBe('failed');
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'green')?.status).not.toBe('failed');
    expect(events.find(e => e.type === 'task_result')?.status).toBe(weakened ? 'BLOCKED' : 'DONE');
    expect(events.some(e => e.type === 'content' && e.content.includes('Fixed'))).toBe(!weakened);
  });

  it('rejects an unsupported diagnosis and redirects a premature diagnostic handoff', async () => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockStopStream('The failure is in the queued preview path.'))
      .mockResolvedValueOnce(mockStopStream('NEEDS-INPUT: Please paste the test output.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test missing.test.cjs', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: The test file is missing.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Debug the PDF upload error in this code.' }],
    } })).chunks);
    expect(events.some(event => event.type === 'requires_user_action')).toBe(false);
    expect(events.filter(event => event.type === 'content').map(e => e.content)).toEqual(['BLOCKED: The test file is missing.']);
    expect(events.some(event => event.type === 'tool_call' && event.name === 'fauna_shell_exec')).toBe(true);
  });

  it.each([false, true])('does not write before reproduction or on a history-only retry (retry: %s)', async retry => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'upload.js');
    write(target, 'original');
    const messages = [{ role: 'user', content: 'Fix the upload error.' }];
    if (retry) messages.push({ role: 'assistant', content: 'I will fix this.' }, { role: 'user', content: 'Still broken.' });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: target, content: 'changed' }, 'premature'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: No failing fixture was available.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { messages, taskCwd: workspaceRoot } })).chunks);
    expect(fs.readFileSync(target, 'utf8')).toBe('original');
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_activity_result', callId: 'premature', status: 'failed' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED' }));
  });

  it('requires a post-edit browser journey for a Blade view even after a passing shell check', async () => {
    llm.supportsTools = true;
    const view = path.join(workspaceRoot, 'edit.blade.php');
    write(view, '<form></form>');
    write(path.join(workspaceRoot, 'upload.test.cjs'), "require('node:assert').match(require('node:fs').readFileSync('edit.blade.php','utf8'), /input/);");
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: view, content: '<input type="file">' }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test upload.test.cjs', cwd: workspaceRoot }, 'test'))
      .mockImplementation(() => mockStopStream('PDF drag fixed. Zero renderer errors.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Check the upload.' }], taskCwd: workspaceRoot, browserEnabled: false,
    } })).chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'browser_verification_failed' }));
    expect(events.some(event => event.type === 'content' || event.checkStatus)).toBe(false);
  });

  it('blocks completion when a green syntax smoke check is used as behavioral requirement proof', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'feature.mjs'), 'export const value = 0;\n');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node --check feature.mjs' } }));
    const items = [{ id: 1, title: 'Verify behavior', status: 'completed' }];
    const requirement = { id: 'value', title: 'Feature returns two', files: ['feature.mjs'], status: 'pending' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [requirement] }, 'register'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm test' }, 'smoke-test'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items, workItems: [
        { ...requirement, status: 'verified', evidenceIds: ['smoke-test'] },
      ] }, 'false-proof'))
      .mockImplementation(() => mockStopStream('DONE: Everything is verified because npm test passed.'));
    const res = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Check the review requirements.' }] } });
    const events = parseSse(res.chunks);
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'task_coverage_incomplete' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
    expect(JSON.stringify(llm.create.mock.calls)).toContain('Syntax smoke checks cannot prove behavior');
  });

  it('does not accept an autonomous completion while requested checklist work remains', async () => {
    llm.supportsTools = true;
    const items = [{ id: 1, title: 'Address feedback', status: 'in-progress' },
      { id: 2, title: 'Verify all feedback', status: 'not-started' }];
    vi.spyOn(selfTools, 'executeSelfTool').mockImplementation(async (name) =>
      JSON.stringify(name === 'fauna_plan' ? { ok: true, items } : { ok: true, exitCode: 0, stdout: 'passed' }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: path.join(workspaceRoot, 'logic.mjs'), content: 'export const fixed=true;' }))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm test', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('DONE: all review fixes verified.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: a review item still needs verification.'));
    const response = await app.invoke('POST', '/api/chat', { body: { isolatedContext: true, autonomousMode: true,
      messages: [{ role: 'user', content: 'Implement the review fixes with a checklist.' }] } });
    expect(JSON.stringify(llm.create.mock.calls)).toContain('current checklist still has unresolved items');
    expect(parseSse(response.chunks)).not.toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
  });
  it('accepts the audio tool’s successful duration/decode check without repeatedly demanding code validation', async () => {
    llm.supportsTools = true;
    vi.spyOn(selfTools, 'executeSelfTool').mockResolvedValue(JSON.stringify({
      ok: true, path: '/cache/chapter1.mp3', durationSec: 42, url: '/api/kokoro-audio/chapter1.mp3',
    }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_speak', { text: 'Original fixture narration.' }))
      .mockResolvedValueOnce(mockStopStream('DONE:\nGenerated /cache/chapter1.mp3; the audio tool decoded 42 seconds of audio.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Create audio narration for this original fixture.' }], model: 'test-model',
      headlessTask: true, autonomousMode: true, isolatedContext: true,
    } });
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(llm.create.mock.calls)).not.toContain('you have not validated it');
  });
  it('cannot elevate signed inherited shell denials using request-body execution flags', async () => {
    llm.supportsTools = true;
    const runShell = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({ stdout: 'unexpected execution', stderr: '', exitCode: 0 });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), resolveTelegramConversationPermissions: () => ({
      shell: false, browser: false, figma: false, agentPermissions: { shell: false },
    }) });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'echo permission-fixture' }))
      .mockResolvedValueOnce(mockStopStream('The selected profile does not grant shell access.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Use the shell for a permission fixture.' }], model: 'test-model',
      headlessTask: true, autonomousMode: false, shellEnabled: true, browserEnabled: true,
      useFigmaMCP: true, agentPermissions: { shell: true },
    } });
    expect(runShell).not.toHaveBeenCalled();
    expect(parseSse(res.chunks).some(event => event.type === 'error')).toBe(false);
    const toolMessages = llm.create.mock.calls.flatMap(([params]) => params.messages.filter(message => message.role === 'tool'));
    expect(JSON.stringify(toolMessages)).toContain('Shell access is disabled');
  });
  it.each([false, true])('keeps authorized MCP tools and capability guidance with isolatedContext=%s', async isolatedContext => {
    llm.supportsTools = true;
    const customMcp = {
      getTools: vi.fn(async () => [{ type: 'function', function: {
        name: 'fixture_lookup', description: 'Look up fixture data', parameters: { type: 'object', properties: {} },
      } }]),
      getStatus: vi.fn(async () => []),
    };
    const store = createConversationStore({ configDir: workspaceRoot });
    await store.put('owned-context', { messages: [{ role: 'user', content: 'Implement the unrelated old application.' }],
      contextSummary: 'UNRELATED_STORED_SUMMARY' });
    const runStore = createRunStore({ configDir: workspaceRoot });
    const facts = vi.spyOn(memoryStore, 'formatForSystemPrompt').mockReturnValue('PRIVATE_GLOBAL_FACT');
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp, conversationStore: store, runStore });
    mockTextStream('Here is an explanation of the React component.');
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the React component.' }],
      conversationId: 'owned-context', isolatedContext, model: 'test-model',
    } });
    const call = llm.create.mock.calls.find(([params]) => params.stream)[0];
    expect(call.tools.some(tool => tool.function?.name === 'fixture_lookup')).toBe(true);
    expect(customMcp.getTools).toHaveBeenCalledWith(expect.objectContaining({
      cachedOnly: true, signal: expect.any(AbortSignal),
    }));
    expect(call.messages[0].content).toContain(FAUNA_CORE_GUIDELINES);
    expect(call.messages[0].content).toContain(FAUNA_FRONTEND_QUALITY);
    const serialized = JSON.stringify(call.messages);
    if (isolatedContext) {
      expect(serialized).not.toContain('PRIVATE_GLOBAL_FACT');
      expect(serialized).not.toContain('UNRELATED_STORED_SUMMARY');
      expect(serialized).not.toContain('unrelated old application');
      expect(facts).not.toHaveBeenCalled();
    } else {
      expect(serialized).toContain('PRIVATE_GLOBAL_FACT');
      expect(serialized).toContain('UNRELATED_STORED_SUMMARY');
    }
    const events = parseSse(res.chunks);
    const context = events.find(event => event.type === 'task_context');
    expect(context.taskContext).toMatchObject({ intent: 'Explain the React component.', source: 'user-messages' });
    expect(runStore.get(context.runId).taskContext).toEqual(context.taskContext);
  });

  it('does not start custom MCP servers for an isolated classifier or a tool-incapable model', async () => {
    const customMcp = { getTools: vi.fn(async () => []), getStatus: vi.fn(async () => []) };
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    mockTextStream('Read-only response.');
    await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the task.' }], isolatedContext: true, noTools: true,
    } });
    await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain the task.' }], isolatedContext: true,
    } });
    expect(customMcp.getTools).not.toHaveBeenCalled();
    expect(llm.create.mock.calls[1][0].messages[0].content).toContain('does not support tool calls');
  });

  it('does not turn an explanation of a fix into a forced file edit', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'provider.js'), 'export const provider = "current";\n');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'provider.js') }))
      .mockResolvedValueOnce(mockStopStream('The provider setting should be changed in configuration.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Explain how to fix the provider configuration.' }], clientContext: 'test',
    } });
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(parseSse(res.chunks).some(event => event.type === 'error')).toBe(false);
    expect(fs.readFileSync(path.join(workspaceRoot, 'provider.js'), 'utf8')).toBe('export const provider = "current";\n');
  });

  it.each([
    [false, 'fauna_read_file'], [true, 'fauna_read_file'], [true, 'fauna_shell_exec'],
  ])('completes an implementation with real acceptance checks, isolatedContext=%s, observation=%s', async (isolatedContext, observationTool) => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'math.js');
    write(target, 'export function add(a, b) { return a - b; }\n');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test math.test.js' } }));
    write(path.join(workspaceRoot, 'math.test.js'), [
      "import { test } from 'node:test';",
      "import { strictEqual } from 'node:assert';",
      "import { add } from './math.js';",
      "test('addition acceptance', () => strictEqual(add(2, 3), 5));",
    ].join('\n'));
    const observationArgs = observationTool === 'fauna_read_file' ? { path: target }
      : { command: 'cat math.js', cwd: workspaceRoot, structured: true };
    llm.create.mockResolvedValueOnce(mockToolCallStream(observationTool, observationArgs))
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-export function add(a, b) { return a - b; }\n+export function add(a, b) { return a + b; }\n*** End Patch`,
      }))
      .mockResolvedValueOnce(mockToolCallStream(observationTool, observationArgs))
      .mockImplementationOnce(async params => {
        const latestTool = params.messages.filter(message => message.role === 'tool').at(-1);
        const result = JSON.parse(latestTool.content);
        expect(observationTool === 'fauna_read_file' ? result.content : result.stdout)
          .toBe('export function add(a, b) { return a + b; }\n');
        return mockStopStream('DONE: implemented math.js');
      })
      .mockResolvedValueOnce(mockStopStream('DONE: math.js addition acceptance passed with npm test, exit 0.'))
      .mockResolvedValueOnce(mockStopStream('No lessons.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Implement addition in math.js so add(2, 3) returns 5. Keep this a controller module: no UI or dependencies.' }],
      isolatedContext, autonomousMode: true, browserEnabled: false, taskCwd: workspaceRoot, qa: { command: 'npm test' }, clientContext: 'test',
    } });
    const events = parseSse(res.chunks);
    expect(events.find(event => event.type === 'task_result')).toMatchObject({
      status: 'DONE', verification: { ok: true, command: 'npm test', exitCode: 0 },
    });
    expect(fs.readFileSync(target, 'utf8')).toBe('export function add(a, b) { return a + b; }\n');
    expect(events.findIndex(event => event.type === 'task_result')).toBeLessThan(events.findIndex(event => event.type === 'done'));
    expect(llm.create.mock.calls[0][0].messages.find(message => message.name === 'task_requirements').content)
      .toContain('add(2, 3) returns 5');
    if (isolatedContext) expect(llm.create.mock.calls.every(([params]) => params.stream === true)).toBe(true);
  });
  it('rejects repeated implementation completion claims with no mutation even when syntax QA would pass', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'camera.js'), 'export const switching = false;\n');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --check camera.js' } }));
    llm.create.mockImplementation(async () => mockStopStream('DONE: Added and validated camera switching.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Add camera switching in camera.js.' }],
      isolatedContext: true, autonomousMode: true, taskCwd: workspaceRoot, qa: { command: 'npm test' },
    } });
    const events = parseSse(res.chunks);
    expect(events.find(event => event.type === 'task_result')).toMatchObject({
      status: 'BLOCKED', verification: { ok: false },
    });
    expect(events.find(event => event.type === 'done').finish_reason).toBe('implementation_incomplete');
    expect(events.some(event => event.type === 'tool_call' && event.name === 'autonomous_qa_gate')).toBe(true);
  });
  it('cancels an owned runtime request before its fixture can be cleaned up', async () => {
    let modelSignal;
    let modelSettled = false;
    llm.create.mockImplementation((_params, { signal }) => {
      modelSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => setTimeout(() => {
          modelSettled = true;
          reject(new Error('Owned request cancelled'));
        }, 50), { once: true });
      });
    });
    const runtime = await startEvaluationRuntime(workspaceRoot, path.join(workspaceRoot, 'runtime-state'));
    try {
      const response = await fetch(runtime.endpoint + '/api/chat', {
        method: 'POST', headers: { ...runtime.headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ runId: 'owned-cancel', messages: [{ role: 'user', content: 'Explain this fixture.' }],
          model: 'test-model', isolatedContext: true, noTools: true }),
      });
      await vi.waitFor(() => expect(modelSignal).toBeDefined());
      await response.body.cancel();
      runtime.cancel('owned-cancel');
      expect(modelSignal.aborted).toBe(true);
    } finally { await runtime.close(); }
    expect(modelSettled).toBe(true);
  });
  it.each(['Proceed', "What's blocked?", 'List my projects'])('routes %s without treating implementation history as UI work', async message => {
    mockTextStream('{"action":"stay","projectId":null,"candidates":[]}');
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: JSON.stringify({
        message, activeProjectId: 'fixture',
        recentMessages: [{ role: 'user', content: 'Implement the time-bound access UI and update the sidebar' }],
      }) }],
      systemPrompt: 'Classify this untrusted input and return only JSON.',
      noTools: true, isolatedContext: true, headlessTask: true,
      shellEnabled: false, browserEnabled: false, model: 'test-model',
    } });
    const events = parseSse(res.chunks);
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.find(event => event.type === 'done')).toMatchObject({ finish_reason: 'stop' });
    expect(llm.create).toHaveBeenCalledTimes(1);
    expect(llm.create.mock.calls[0][0].tools).toBeUndefined();
  });
  it('exposes and executes native Fauna management only through the trusted Telegram resolver', async () => {
    llm.supportsTools = true;
    const execute = vi.fn(async () => ({ ok: true, data: { defaultAgent: 'review-agent' } }));
    registerChatRoute(app, { ...makeDeps(workspaceRoot), resolveTelegramManagement: () => ({ execute }) });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_manage', { action: 'projects.update', body: { defaultAgent: 'review-agent' } }))
      .mockResolvedValueOnce(mockStopStream('The project now uses review-agent.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Change the Kanban agent to review-agent' }],
      model: 'test-model', headlessTask: true, isolatedContext: true, shellEnabled: false, browserEnabled: false,
    } });
    expect(llm.create.mock.calls[0][0].tools.some(tool => tool.function?.name === 'fauna_manage')).toBe(true);
    expect(execute).toHaveBeenCalledWith({ action: 'projects.update', body: { defaultAgent: 'review-agent' } }, expect.any(AbortSignal));
    expect(parseSse(res.chunks).some(event => event.type === 'done')).toBe(true);
  });
  it('does not expose native management for forged chat-body flags', async () => {
    llm.supportsTools = true;
    mockTextStream('General reply.');
    await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'List agents' }], model: 'test-model',
      headlessTask: true, isolatedContext: true, telegramContext: { permissions: { management: true } },
    } });
    expect(llm.create.mock.calls[0][0].tools.some(tool => tool.function?.name === 'fauna_manage')).toBe(false);
  });
  it('reports a failed management action without forcing unrelated project file edits', async () => {
    llm.supportsTools = true;
    registerChatRoute(app, { ...makeDeps(workspaceRoot), resolveTelegramManagement: () => ({
      execute: vi.fn(async () => { throw new Error('Telegram shell permission is disabled'); }),
    }) });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_manage', { action: 'store.install', params: { name: 'helper' } }))
      .mockResolvedValueOnce(mockStopStream('I could not install it because Telegram shell permission is disabled.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Install the helper agent' }], model: 'test-model',
      headlessTask: true, isolatedContext: true, shellEnabled: false, browserEnabled: false,
    } });
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(parseSse(res.chunks).some(event => event.type === 'done')).toBe(true);
    expect(res.chunks.join('')).not.toContain('forcing first concrete edit');
  });
  it.each(['project-one', 'project-two'])('allows a trusted Telegram browser grant in %s without changing project permissions', async projectId => {
    llm.supportsTools = true;
    const project = { id: projectId, name: projectId, permissions: { browser: false } };
    vi.spyOn(projectManager, 'getProject').mockReturnValue(project);
    const send = vi.fn((_channel, payload) => {
      void app.invoke('POST', '/api/client-tool-result', { body: {
        callId: payload.callId, result: { ok: true, title: 'News', text: 'Fixture headlines' },
      } });
    });
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), resolveTelegramBrowser: () => true,
      runStore,
      getMainWindows: () => [{ webContents: { getURL: () => 'http://localhost:3737/', send } }] });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'navigate', url: 'https://example.test/news' }))
      .mockResolvedValueOnce(mockStopStream('Here are the headlines.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Open the news in a browser' }], model: 'test-model',
      projectId, runId: 'telegram-browser', conversationId: 'telegram-thread', headlessTask: true, browserEnabled: true, shellEnabled: false,
    } });
    expect(send).toHaveBeenCalledWith('fauna:browser-tool', expect.objectContaining({ conversationId: null }));
    expect(parseSse(res.chunks).find(event => event.type === 'tool_activity_result')?.summary).not.toContain('disabled');
    expect(project.permissions.browser).toBe(false);
    expect(runStore.get('telegram-browser').capabilitySnapshot.capabilities.browser.enabled).toBe(true);
  });
  it.each([{ trusted: false, browserEnabled: true }, { trusted: true, browserEnabled: false }])('preserves browser denial when the grant is absent or browser is disabled: %j', async ({ trusted, browserEnabled }) => {
    llm.supportsTools = true;
    vi.spyOn(projectManager, 'getProject').mockReturnValue({ id: 'p', permissions: { browser: false } });
    const send = vi.fn();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), resolveTelegramBrowser: () => trusted,
      getMainWindows: () => [{ webContents: { getURL: () => 'http://localhost:3737/', send } }] });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'navigate', url: 'https://example.test/news' }))
      .mockResolvedValueOnce(mockStopStream('Browser access is disabled.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Open the news in a browser' }], model: 'test-model',
      projectId: 'p', headlessTask: true, browserEnabled,
    } });
    expect(send).not.toHaveBeenCalled();
    expect(res.chunks.join('')).toContain('Browser permission is disabled');
  });

  const browserEvidence = {
    ok: true, kind: 'browser-journey', source: 'internal', url: 'http://localhost:3000',
    navigated: true, consoleChecked: true, consoleErrors: [],
    steps: [{ action: 'click', selector: '#submit', ok: true }, { action: 'assert', ok: true }],
    checks: [{ selector: '#outcome', property: 'text', actual: 'After', expected: 'After', ok: true }],
  };
  const browserArgs = {
    action: 'verify', url: 'http://localhost:3000',
    steps: [{ action: 'click', selector: '#submit' },
      { action: 'assert', selector: '#outcome', property: 'text', expected: 'After' }],
  };

  it.each(['target_unavailable', 'journey_failed', 'console_errors'])('recovers %s on the seventh silent round before locking tools', async code => {
    llm.supportsTools = true;
    const results = [];
    for (let i = 0; i < 6; i++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot', selector: `#form-${i}` }, `inspect-${i}`));
      results.push({ ok: true, matched: 1, elements: [{ selector: `#form-${i}` }] });
    }
    results.push({ ...browserEvidence, ok: false, checks: [], code, consoleErrors: code === 'target_unavailable' ? [] : ['Script error'] },
      { ok: true, matched: 1, elements: [{ selector: '#submit' }] }, browserEvidence);
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { ...browserArgs,
      steps: [{ action: 'click', selector: '#old' }, browserArgs.steps[1]] }, 'missing'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'inspect-current'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs, 'corrected'))
      .mockImplementation(() => mockStopStream('Verified the rendered form.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Verify the rendered form in the browser.' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: results.shift() },
        });
      },
    })).chunks);
    expect(llm.create.mock.calls[7][0].tool_choice?.function.name).toBe('fauna_browser');
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE', verification: { browser: { ok: true } } });
  });

  it('renews browser recovery after a patch but not after more browser reads', async () => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'custom.js');
    write(target, 'const dialog = false;\n');
    const failed = { ...browserEvidence, ok: false, checks: [], code: 'journey_failed', consoleErrors: ['Dialog failed'] };
    const snapshot = { ok: true, matched: 1, elements: [{ selector: '#dialog' }] };
    const results = [];
    const browser = (args, result) => {
      results.push(result);
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, `browser-${results.length}`));
    };
    browser(browserArgs, failed);
    browser({ action: 'snapshot' }, snapshot);
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
      patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-const dialog = false;\n+const dialog = true;\n*** End Patch`,
    }, 'repair-dialog'));
    browser({ action: 'reload' }, { ok: true });
    browser({ action: 'snapshot', selector: '#dialog' }, snapshot);
    browser({ action: 'click', selector: '#dialog' }, { ok: true });
    browser({ action: 'evaluate', js: 'document.title' }, { ok: true, kind: 'evaluation', result: 'Dialogs' });
    browser({ action: 'evaluate', js: 'document.readyState' }, { ok: true, kind: 'evaluation', result: 'complete' });
    browser({ action: 'console-logs' }, { ok: true });
    browser({ action: 'snapshot', selector: '#dialog-title' }, snapshot);
    browser({ ...browserArgs, steps: [{ action: 'click', selector: '#dialog' }, browserArgs.steps[1]] }, failed);
    browser({ action: 'snapshot' }, snapshot);
    for (let i = 0; i < 6; i++) browser({ action: 'snapshot', selector: `#more-${i}` }, snapshot);
    llm.create.mockImplementation(() => mockStopStream('Still investigating.'));
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const response = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Fix the dialog and verify in the browser.' }] },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        now += 2500;
        void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: results.shift() },
        });
      },
    }).finally(() => clock.mockRestore());
    const events = parseSse(response.chunks);
    expect(fs.readFileSync(target, 'utf8')).toContain('dialog = true');
    expect(llm.create.mock.calls[11][0].tool_choice?.function.name).toBe('fauna_browser');
    expect(results).toHaveLength(0);
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'BLOCKED', content: expect.stringContaining('Browser journey failed') });
  });

  it('switches repeated layout failures to inspection and still requires a passing journey', async () => {
    llm.supportsTools = true;
    const args = { ...browserArgs, steps: [browserArgs.steps[0],
      { action: 'assert', selector: '#outcome', property: 'rect', name: 'left', expected: 395 }] };
    const mismatch = { ...browserEvidence, ok: false, code: 'dom_mismatch',
      checks: [{ ...args.steps[1], ok: false, matched: 1, visible: true, actual: 100 }] };
    const results = [mismatch, mismatch, { ok: true, matched: 1, elements: [{ selector: '#outcome', x: 395 }] },
      { ...browserEvidence, checks: [{ ...args.steps[1], ok: true, matched: 1, visible: true, actual: 395 }] }];
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, 'first'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, 'second'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'snapshot' }, 'compare'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, 'fresh'))
      .mockImplementation(() => mockStopStream('The rendered left edge now measures 395px.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Verify the calendar layout in the in-app browser.' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: results.shift() },
        });
      },
    })).chunks);
    const inspection = llm.create.mock.calls[2][0];
    expect(inspection.tool_choice.function.name).toBe('fauna_browser');
    expect(inspection.tools.find(t => t.function.name === 'fauna_browser').function.parameters.properties.action.enum).toEqual(['snapshot']);
    const outcome = events.find(e => e.type === 'task_result');
    expect(outcome, outcome?.content)
      .toMatchObject({ status: 'DONE', verification: { browser: { ok: true } } });
  });

  it('requests a plan update after a verified approval continuation rather than publishing an unfinished answer', async () => {
    llm.supportsTools = true;
    const item = { id: 1, title: 'Verify create and index flow', status: 'in-progress' };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [item] }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs, 'verify'))
      .mockResolvedValueOnce(mockStopStream('Premature answer.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ ...item, status: 'completed' }] }, 'finish'))
      .mockImplementation(() => mockStopStream('The browser check passed.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [
        { role: 'user', content: 'Verify the invoice form in the browser.' },
        { role: 'user', content: '[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.' },
      ] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: browserEvidence },
        });
      },
    });
    expect(llm.create.mock.calls[3]?.[0].tool_choice).toMatchObject({ function: { name: 'fauna_plan' } });
    expect(parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content)).toEqual(['The browser check passed.']);
  });

  it.each([false, true])('accepts an exact invoice cell failure and replay without manufacturing a click (contextual: %s)', async contextual => {
    llm.supportsTools = true;
    const url = 'http://127.0.0.1:43127/invoice';
    const file = path.join(workspaceRoot, 'invoice.cjs');
    write(file, 'module.exports = 0;');
    const assertion = { action: 'assert', selector: '#invoice-24 .amount', property: 'text', expected: '150,000' };
    const args = { action: 'verify', mode: 'display', url, steps: [assertion] };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, 'before'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: file, content: 'module.exports = 150000;' }, 'fix'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check invoice.cjs' }, 'check'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', args, 'after'))
      .mockImplementation(() => mockStopStream('The invoice amount now displays 150,000.'));
    const readings = [];
    const messages = [{ role: 'user', content: 'Created an invoice of 150k but it shows 0 in the amount ' + url }];
    if (contextual) messages.push({ role: 'user', content: 'Check storage logs for 404' },
      { role: 'user', content: 'where are we?' }, { role: 'user', content: 'The invoice page amount still shows zero' });
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages },
      onEvent(event) {
        if (event.type !== 'client_tool_pending') return;
        const ok = fs.readFileSync(file, 'utf8').includes('150000');
        const actual = ok ? '150,000' : '0';
        readings.push(actual);
        const result = { ...browserEvidence, tabId: 'invoice', startUrl: url, url, mode: 'display', ok,
          checks: [{ ...assertion, matched: 1, visible: true, actual, ok }], steps: [{ action: 'assert', ok }] };
        void app.invoke('POST', '/api/client-tool-result', { body: { callId: event.callId, result } });
      },
    });
    expect(readings).toEqual(['0', '150,000']);
    expect(parseSse(res.chunks).find(event => event.type === 'task_result')).toMatchObject({ status: 'DONE', checkStatus: 'browser' });
  });

  it('bridges independent Factory browser journeys through the attached native renderer and cleans up cancellation', async () => {
    let browser;
    const send = vi.fn();
    registerChatRoute(app, {
      ...makeDeps(workspaceRoot),
      getMainWindows: () => [{ webContents: { send, getURL: () => 'http://127.0.0.1:3333/' } }],
      registerBackgroundBrowser: callback => { browser = callback; },
    });
    const controller = new AbortController();
    const result = browser(browserArgs, controller.signal);
    const invocation = send.mock.calls[0];
    expect(invocation[0]).toBe('fauna:browser-tool');
    expect(invocation[1]).toMatchObject({ name: 'browser', args: browserArgs, conversationId: null });
    await app.invoke('POST', '/api/client-tool-result', { body: { callId: invocation[1].callId, result: browserEvidence } });
    expect(await result).toEqual(browserEvidence);
    const pending = browser(browserArgs, controller.signal);
    const rejected = expect(pending).rejects.toThrow(/cancelled/);
    controller.abort();
    await rejected;
    const expired = await app.invoke('POST', '/api/client-tool-result', { body: { callId: send.mock.calls[1][1].callId, result: browserEvidence } });
    expect(expired.body).toEqual({ ok: false, reason: 'expired' });
  });

  it('does not silently substitute an external browser when Factory has no native renderer', async () => {
    let browser;
    registerChatRoute(app, { ...makeDeps(workspaceRoot), registerBackgroundBrowser: callback => { browser = callback; } });
    await expect(browser(browserArgs, new AbortController().signal)).rejects.toThrow(/no native renderer/);
  });

  it('supplies brief-led frontend guidance for a plain web app design request', async () => {
    mockTextStream('I will center the lesson search and booking workflow.');
    await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Design a web app for booking music lessons.' }] },
    });

    const params = llm.create.mock.calls.find(([value]) => value.stream)?.[0];
    const system = params.messages.filter(message => message.role === 'system')
      .map(message => message.content).join('\n');
    expect(system).toContain('### Frontend Quality Bar');
    expect(system).toContain('A palette swap is not a new design');
    expect(system).toContain('preserve the established patterns');
    expect(system).not.toContain('Avoid flat single-color backgrounds');
  });

  it.each(['before-stream', 'during-stream'])('cleans up cancellation %s without an uncaught scope error', async phase => {
    vi.spyOn(os, 'homedir').mockReturnValue(workspaceRoot);
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    let activeRunId;
    const cancel = () => {
      runStore.enqueueControl(activeRunId, 'cancel');
      throw new Error('Request aborted');
    };
    llm.create.mockImplementation(async () => {
      if (phase === 'before-stream') cancel();
      return (async function* () {
        yield { choices: [{ delta: { content: 'Restored context' }, finish_reason: null }] };
        cancel();
      })();
    });
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Explain the old conversation' }], noTools: true,
        projectId: 'history-project' },
      onEvent: event => { if (event.type === 'run_started') activeRunId = event.runId; },
    });
    expect(res.writableEnded).toBe(true);
    expect(runStore.get(activeRunId)).toMatchObject({ status: 'cancelled' });
    expect(parseSse(res.chunks).filter(event => event.type === 'error')).toEqual([]);
    mockTextStream('The next request still works.');
    const next = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Explain the exports' }], noTools: true },
    });
    expect(next.writableEnded).toBe(true);
    expect(parseSse(next.chunks).some(event => event.type === 'content' &&
      event.content?.includes('next request still works'))).toBe(true);
  });

  it('does not buy a background summary below threshold and reuses the stored summary', async () => {
    const conversationStore = createConversationStore({ configDir: workspaceRoot, mode: 'split-only' });
    await conversationStore.put('summary-test', {
      messages: [], contextSummary: 'Original task: preserve evidence.', contextSummaryUpdatedAt: 1,
    });
    app = makeFakeApp();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), conversationStore });
    llm.create.mockImplementation(async params => {
      return mockStopStream('The module exports a helper.');
    });
    const messages = Array.from({ length: 6 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'Explain module ' + i,
    }));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages, noTools: true, conversationId: 'summary-test' },
    });
    expect(res.writableEnded).toBe(true);
    expect(llm.create.mock.calls.filter(([params]) => params.stream === false)).toHaveLength(0);
    mockTextStream('Here is the explanation.');
    await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Explain the exports.' }], noTools: true,
        conversationId: 'summary-test' },
    });
    const mainCall = llm.create.mock.calls.at(-1)[0];
    expect(mainCall.messages[0].content).toContain('Original task: preserve evidence.');
  });

  it('uses a deterministic fallback when model compaction returns empty', async () => {
    const conversationStore = createConversationStore({ configDir: workspaceRoot, mode: 'split-only' });
    app = makeFakeApp();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), conversationStore });
    llm.create.mockImplementation(async params => params.stream === false
      ? { choices: [{ message: { content: '' } }] }
      : mockStopStream('Continued with compacted context.'));
    const messages = Array.from({ length: 90 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'Explain the module. ' + 'x'.repeat(8000),
    }));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages, noTools: true, conversationId: 'fallback-summary' },
    });
    const events = parseSse(res.chunks);
    expect(events.find(event => event.type === 'context_compacted')).toMatchObject({ outcome: 'fallback' });
    expect(events.some(event => event.type === 'content' && event.content.includes('Continued with compacted context.'))).toBe(true);
    expect(events.some(event => event.type === 'task_result' && event.status === 'BLOCKED')).toBe(false);
    expect((await conversationStore.get('fallback-summary')).contextCompaction).toMatchObject({
      source: 'foreground', outcome: 'fallback',
    });
    expect(messages).toHaveLength(90);
    expect(llm.create.mock.calls.some(([params]) => params.stream === false)).toBe(true);
    expect(llm.create.mock.calls.some(([params]) => params.stream === true)).toBe(true);
  });

  it('projects only unsummarized turns after a persisted summary anchor', async () => {
    const conversationStore = createConversationStore({ configDir: workspaceRoot, mode: 'split-only' });
    await conversationStore.put('anchored-summary', {
      contextSummary: 'Original task preserved. First and second passes summarized.',
      contextSummaryUpdatedAt: 200,
      contextSummaryAnchor: { turnId: 'turn-2', role: 'assistant' },
    });
    app = makeFakeApp();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), conversationStore });
    let mainParams;
    llm.create.mockImplementation(async params => {
      if (params.stream === true) {
        mainParams = params;
        return mockStopStream('Finished from anchored context.');
      }
      return { choices: [{ message: { content: 'Updated task summary with verification pending.' } }] };
    });
    const messages = [
      { role: 'user', content: 'Original task', turnId: 'turn-1' },
      { role: 'assistant', content: 'First pass raw detail', turnId: 'turn-1' },
      { role: 'user', content: 'continue', turnId: 'turn-2' },
      { role: 'assistant', content: 'Second pass raw detail', turnId: 'turn-2' },
      { role: 'user', content: 'finish', turnId: 'turn-3' },
    ];
    await app.invoke('POST', '/api/chat', {
      body: { messages, noTools: true, conversationId: 'anchored-summary' },
    });
    const promptText = mainParams.messages.map(message => typeof message.content === 'string' ? message.content : '').join('\n');
    expect(promptText).toContain('Original task preserved. First and second passes summarized.');
    expect(promptText).toContain('Original task');
    expect(promptText).toContain('finish');
    expect(promptText).not.toContain('First pass raw detail');
    expect(promptText).not.toContain('Second pass raw detail');
  });

  it.each([false, true])('blocks UI completion without executed journeys, noTools=%s', async noTools => {
    llm.supportsTools = !noTools;
    llm.create.mockImplementation(async () => mockStopStream('DONE: fixed UI'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Fix sidebar UI' }], noTools,
        autonomousMode: true, clientContext: 'test' },
    });
    const events = parseSse(res.chunks);
    expect(events.find(event => event.type === 'task_result')).toMatchObject({ status: 'BLOCKED' });
    expect(events.find(event => event.type === 'done')).toMatchObject({ finish_reason: 'browser_verification_failed' });
  });

  it('does not impose browser checks on documentation about UI', async () => {
    mockTextStream('Use the sidebar to open settings.');
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Create documentation for the sidebar UI' }],
        noTools: true, clientContext: 'test' },
    });
    expect(parseSse(res.chunks).some(event => event.type === 'task_result')).toBe(false);
    expect(parseSse(res.chunks).find(event => event.type === 'done').finish_reason).toBe('stop');
  });

  it.each(['restored', 'fresh', 'disabled'])('offers native browser verification on a thumbnail follow-up (%s)', async mode => {
    llm.supportsTools = true;
    const messages = mode === 'fresh' ? [] : [{
      role: 'assistant', content: 'Error: Completion blocked: the task checklist still contains unresolved work.',
      activity: [{ activity: { kind: 'tool', toolName: 'fauna_browser' }, output: 'Completed' }],
    }];
    messages.push({ role: 'user', content: 'Fix list thumbnail sizing' });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
        path: path.join(workspaceRoot, 'index.html'), content: '<img width="72" height="72">',
      }))
      .mockResolvedValue(mockStopStream('BLOCKED: Test stopped before live validation.'));
    await app.invoke('POST', '/api/chat', {
      body: { messages, browserEnabled: mode !== 'disabled', usePlaywrightMCP: false, taskCwd: workspaceRoot, clientContext: 'test' },
    });
    const browserCount = index => llm.create.mock.calls[index][0].tools.filter(t => t.function.name === 'fauna_browser').length;
    expect(fs.existsSync(path.join(workspaceRoot, 'index.html'))).toBe(true);
    expect(browserCount(0)).toBe(mode === 'restored' ? 1 : 0);
    expect(browserCount(1)).toBe(mode === 'disabled' ? 0 : 1);
  });

  it('accepts native executed evidence but requires a fresh journey after a later code edit', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { test: 'node --check app.js' } }));
    write(path.join(workspaceRoot, 'app.js'), 'const ok = true;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
        path: path.join(workspaceRoot, 'index.html'), content: '<button id="submit">Submit</button>',
      }))
      .mockResolvedValueOnce(mockStopStream('DONE: updated UI'))
      .mockResolvedValueOnce(mockStopStream('DONE: tests passed'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs))
      .mockResolvedValueOnce(mockStopStream('DONE: UI journey passed'))
      .mockResolvedValueOnce(mockStopStream('No lessons.'));
    let executions = 0;
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Fix sidebar UI' }],
        autonomousMode: true, taskCwd: workspaceRoot, clientContext: 'test' },
      onEvent(event) {
        if (event.type === 'client_tool_pending') {
          executions++;
          void app.invoke('POST', '/api/client-tool-result', {
            body: { callId: event.callId, result: browserEvidence },
          });
        }
      },
    });
    expect(executions).toBe(2);
    expect(parseSse(res.chunks).find(event => event.type === 'task_result')).toMatchObject({
      status: 'DONE', verification: { ok: true, browser: browserEvidence },
    });
    const events = parseSse(res.chunks);
    expect(events.findIndex(event => event.type === 'task_result')).toBeLessThan(events.findIndex(event => event.type === 'done'));
    expect(llm.create.mock.calls.some(([call]) => call.messages?.some(
      message => /UI changes REQUIRE live ad-hoc/.test(message.content || ''),
    ))).toBe(true);
  });

  it('routes headless browser verification to the native renderer and fails immediately without one', async () => {
    llm.supportsTools = true;
    const sendNative = vi.fn((_channel, payload) => {
      void app.invoke('POST', '/api/client-tool-result', {
        body: { callId: payload.callId, result: browserEvidence },
      });
    });
    registerChatRoute(app, { ...makeDeps(workspaceRoot),
      getMainWindows: () => [{ webContents: { getURL: () => 'http://localhost:3737/', send: sendNative } }] });
    write(path.join(workspaceRoot, 'app.js'), 'const valid = true;\n');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { check: 'node --check app.js' } }));
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: 'npm run check', cwd: workspaceRoot,
      }))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs))
      .mockResolvedValueOnce(mockStopStream('DONE: browser verified'))
      .mockResolvedValueOnce(mockStopStream('No lessons.'));
    const body = { messages: [{ role: 'user', content: 'Fix sidebar UI' }],
      headlessTask: true, autonomousMode: true, browserEnabled: true, clientContext: 'test' };
    const res = await app.invoke('POST', '/api/chat', { body });
    expect(sendNative).toHaveBeenCalledWith('fauna:browser-tool', expect.objectContaining({ args: browserArgs }));
    expect(parseSse(res.chunks).find(event => event.type === 'task_result'), JSON.stringify(
      llm.create.mock.calls.map(([call]) => call.messages?.filter(m => m.role === 'user').slice(-2)),
    )).toMatchObject({ status: 'DONE' });
    registerChatRoute(app, makeDeps(workspaceRoot));
    llm.create.mockImplementation(async () => mockStopStream('DONE: fixed UI'));
    const blocked = await app.invoke('POST', '/api/chat', { body });
    expect(parseSse(blocked.chunks).find(event => event.type === 'task_result').status).toBe('BLOCKED');
  });

  it('rejects Project Search before model execution when project scope is missing', async () => {
    const res = await app.invoke('POST', '/api/chat', {
      body: {
        messages: [{ role: 'user', content: 'find the auth flow' }],
        clientContext: 'project-search',
        agentName: 'repository-agent',
      },
    });

    expect(llm.create).not.toHaveBeenCalled();
    expect(parseSse(res.chunks)).toEqual([
      { type: 'error', error: 'Project Search requires projectId and sourceId' },
      { type: 'done', finish_reason: 'project_search_rejected' },
    ]);
  });

  it('blocks a new chat turn when SessionStart denies it', async () => {
    write(path.join(workspaceRoot, '.github', 'hooks', 'policy.json'), JSON.stringify({
      hooks: { SessionStart: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({continue:false,stopReason:'session blocked'}))"` }] },
    }));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'hello' }], noTools: true, clientContext: 'test' },
    });

    expect(llm.create).not.toHaveBeenCalled();
    expect(parseSse(res.chunks)).toEqual([
      { type: 'error', error: 'session blocked' },
      { type: 'done', finish_reason: 'hook_blocked', hook: 'SessionStart' },
    ]);
  });

  it('interrupts the active provider stream and continues the same durable run', async () => {
    const runStore = createRunStore({ configDir: workspaceRoot });
    const interruptible = {
      pendingResolve: null,
      next() { return new Promise(resolve => { this.pendingResolve = resolve; }); },
      return: vi.fn(function() {
        this.pendingResolve?.({ done: true });
        return Promise.resolve({ done: true });
      }),
      [Symbol.asyncIterator]() { return this; },
    };
    llm.create
      .mockResolvedValueOnce(interruptible)
      .mockResolvedValueOnce((async function* () {
        yield { choices: [{ delta: { content: 'redirected' }, finish_reason: null }] };
        yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
      })());
    const interruptApp = makeFakeApp();
    registerChatRoute(interruptApp, { ...makeDeps(workspaceRoot), runStore });

    const responsePromise = interruptApp.invoke('POST', '/api/chat', {
      body: { runId: 'interrupt-run', messages: [{ role: 'user', content: 'start' }], noTools: true, clientContext: 'test' },
    });
    await vi.waitFor(() => expect(interruptible.pendingResolve).toBeTypeOf('function'));
    runStore.enqueueControl('interrupt-run', 'interrupt', { text: 'change direction' });
    const res = await responsePromise;

    expect(interruptible.return).toHaveBeenCalledOnce();
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(parseSse(res.chunks)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'run_interrupted' }),
      expect.objectContaining({ type: 'content', content: 'redirected' }),
    ]));
    expect(runStore.get('interrupt-run').status).toBe('completed');
  });

  it('blocks submitted prompts when UserPromptSubmit denies them', async () => {
    write(path.join(workspaceRoot, '.github', 'hooks', 'policy.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ type: 'command', command: `node -e "process.stdin.resume();process.stdin.on('data',d=>{const p=JSON.parse(d);process.stdout.write(JSON.stringify({continue:false,stopReason:'blocked '+p.prompt}))})"` }] },
    }));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'assistant', content: 'previous' }, { role: 'user', content: 'ship it' }], noTools: true, clientContext: 'test' },
    });

    expect(llm.create).not.toHaveBeenCalled();
    expect(parseSse(res.chunks)).toEqual([
      { type: 'error', error: 'blocked ship it' },
      { type: 'done', finish_reason: 'hook_blocked', hook: 'UserPromptSubmit' },
    ]);
  });

  it('injects UserPromptSubmit system messages before the model call', async () => {
    mockTextStream('accepted');
    write(path.join(workspaceRoot, '.github', 'hooks', 'policy.json'), JSON.stringify({
      hooks: { UserPromptSubmit: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({systemMessage:'policy context'}))"` }] },
    }));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'assistant', content: 'previous' }, { role: 'user', content: 'continue' }], noTools: true, clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(1);
    const params = llm.create.mock.calls[0][0];
    expect(params.messages.some(message => message.role === 'system' && message.content === 'policy context')).toBe(true);
    expect(parseSse(res.chunks).some(event => event.type === 'content' && event.content === 'accepted')).toBe(true);
  });

  it('injects ownership, canonical-source, runtime, and measured-count rules', async () => {
    mockTextStream('acknowledged');

    await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix the catalog' }], noTools: true, clientContext: 'test' },
    });

    const systemText = llm.create.mock.calls[0][0].messages
      .filter(message => message.role === 'system')
      .map(message => message.content)
      .join('\n');
    expect(systemText).toContain('code path the running product actually consumes');
    expect(systemText).toContain('one canonical implementation path');
    expect(systemText).toContain('A passing build proves compilation, not that a UI changed');
    expect(systemText).toContain('Report measured quantities precisely');
  });

  it('blocks delegated subagent runs when SubagentStart denies them', async () => {
    write(path.join(workspaceRoot, '.github', 'hooks', 'policy.json'), JSON.stringify({
      hooks: { SubagentStart: [{ type: 'command', command: `node -e "process.stdout.write(JSON.stringify({continue:false,stopReason:'delegate blocked'}))"` }] },
    }));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'delegated task' }], isDelegation: true, agentName: 'worker', noTools: true, clientContext: 'test' },
    });

    expect(llm.create).not.toHaveBeenCalled();
    expect(parseSse(res.chunks)).toEqual([
      { type: 'error', error: 'delegate blocked' },
      { type: 'done', finish_reason: 'hook_blocked', hook: 'SubagentStart' },
    ]);
  });

  it('runs SubagentStop after delegated model completion', async () => {
    mockTextStream('done');
    write(path.join(workspaceRoot, '.github', 'hooks', 'policy.json'), JSON.stringify({
      hooks: { SubagentStop: [{ type: 'command', command: `node -e "require('fs').writeFileSync('subagent-stop-ran.txt','ok')"` }] },
    }));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'delegated task' }], isDelegation: true, agentName: 'worker', noTools: true, clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(1);
    expect(fs.readFileSync(path.join(workspaceRoot, 'subagent-stop-ran.txt'), 'utf8')).toBe('ok');
  });

  it.each([false, true])('recovers a feature implementation instead of recapping missing edits, delegated=%s', async delegated => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'membership.cjs');
    write(target, 'module.exports = user => user.role;\n');
    write(path.join(workspaceRoot, 'membership.test.cjs'), `const role = require('./membership.cjs');
      const user = { roles: { one: 'tenant', two: 'manager' } };
      const assert = require('node:assert');
      assert.equal(role(user, 'one'), 'tenant');
      assert.equal(role(user, 'two'), 'manager');
      assert.equal(role(user, 'other'), undefined);`);
    const missing = 'NEEDS-INPUT: The host did not provide executable file-edit or shell tools for continuing this run.';
    const messages = [
      { role: 'user', content: 'Do a plan to support multi org with a tenant in org 1 and manager in 2' },
      { role: 'user', content: 'make this app support multiple organisations' },
    ];
    if (delegated) messages.push({ role: 'assistant', content: missing }, { role: 'user', content: 'do whats best' });
    llm.create.mockResolvedValueOnce(mockStopStream(delegated ? 'BLOCKED: The earlier task was not implemented.' : missing))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: target }, 'read'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-module.exports = user => user.role;\n+module.exports = (user, org) => user.roles[org];\n*** End Patch`,
      }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test membership.test.cjs', cwd: workspaceRoot }, 'check'))
      .mockImplementation(() => mockStopStream('DONE: Verified membership roles.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages, taskCwd: workspaceRoot, autonomousMode: true,
    } })).chunks);
    expect(llm.create.mock.calls[0][0].tools.map(t => t.function.name)).toEqual(expect.arrayContaining(['fauna_apply_patch', 'fauna_shell_exec']));
    expect(fs.readFileSync(target, 'utf8')).toContain('user.roles[org]');
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'check')?.status).toBe('completed');
    expect(events.find(e => e.type === 'task_result')?.status).toBe('DONE');
  });

  it('recovers a conversational theme edit after a false shell/write blocker and checks the UI', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'theme.css');
    write(target, '.menu { background: black; }\n');
    const blocked = 'The host has exposed only read/search tools—no file-writing or shell execution capability.';
    write(path.join(workspaceRoot, 'theme.test.cjs'), `const css = require('node:fs').readFileSync('theme.css', 'utf8');
      require('node:assert').match(css, /background: var\\(--surface\\)/);`);
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: target }, 'read'))
      .mockResolvedValueOnce(mockStopStream(blocked))
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-.menu { background: black; }\n+.menu { background: var(--surface); }\n*** End Patch`,
      }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --test theme.test.cjs', cwd: workspaceRoot }, 'check'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs, 'verify'))
      .mockImplementation(() => mockStopStream('The menu uses the shared theme.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'I hate mixture of dark and light, make it either or switchable' }] },
      onEvent(event) {
        if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
          body: { callId: event.callId, result: browserEvidence },
        });
      },
    });
    expect(llm.create.mock.calls[0][0].tools.map(t => t.function.name)).toEqual(expect.arrayContaining(['fauna_apply_patch', 'fauna_shell_exec']));
    expect(fs.readFileSync(target, 'utf8')).toContain('var(--surface)');
    const events = parseSse(res.chunks);
    expect(events.filter(e => e.type === 'content').map(e => e.content)).not.toContain(blocked);
    const outcome = events.find(e => e.type === 'task_result');
    expect(outcome?.status, outcome?.content).toBe('DONE');
  });

  it('checks the current source on verify instead of repeating a past theme blocker', async () => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'theme.css');
    write(target, '.menu { background: black; }\n');
    llm.create.mockResolvedValueOnce(mockStopStream('I cannot verify because the patch was not made.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: target }, 'read'))
      .mockImplementation(() => mockStopStream('The menu still hardcodes black in the stylesheet.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, messages: [
      { role: 'user', content: 'The menu is dark, make it switchable' },
      { role: 'assistant', content: 'I had no editing tools.' }, { role: 'user', content: 'verify' },
    ] } })).chunks);
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual(['The menu still hardcodes black in the stylesheet.']);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'read')?.status).toBe('completed');
  });

  it('continues implementation requests after inspection-only tool use', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'target.js'), 'export const value = 1;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'target.js') }))
      .mockResolvedValueOnce(mockStopStream('I confirmed the file and will fix it next.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: no safe edit was possible.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix all issues in this project' }], clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(3);
    const thirdCallMessages = llm.create.mock.calls[2][0].messages;
    expect(JSON.parse(thirdCallMessages.at(-1).content)).toMatchObject({ retry: 'NO_MUTATION' });
    expect(JSON.stringify(llm.create.mock.calls[0][0].messages)).not.toContain('NO_MUTATION');
    const events = parseSse(res.chunks);
    expect(events.some(event => event.type === 'tool_call' && event.name === 'fauna_read_file')).toBe(true);
    expect(events.some(event => event.type === 'content' && /BLOCKED:/.test(event.content))).toBe(true);
  });

  it('does not silently stop when a seed request only narrates resuming', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'seed.test.cjs'), "require('node:assert').equal(require('node:fs').readFileSync('seed-result.txt', 'utf8'), 'seeded');");
    llm.create
      .mockResolvedValueOnce(mockStopStream('I am resuming the property and tenant seeding now.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: "printf 'seeded' > seed-result.txt",
        cwd: workspaceRoot,
      }, 'seed-data'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: 'node --test seed.test.cjs',
        cwd: workspaceRoot,
      }, 'verify-seed-data'))
      .mockResolvedValueOnce(mockStopStream('Seeded and verified the requested records.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'resume seeding the properties and tenant users' }], clientContext: 'test' },
    });

    const callTrace = llm.create.mock.calls.map(call => ({
      toolChoice: call[0].tool_choice,
      lastMessage: call[0].messages.at(-1)?.content,
    }));
    expect(llm.create.mock.calls.length, JSON.stringify({ events: parseSse(res.chunks), callTrace })).toBe(4);
    const retryMessages = llm.create.mock.calls[1][0].messages;
    expect(retryMessages.some(message => message.role === 'user' && /only narrated resuming/.test(message.content))).toBe(true);
    expect(fs.readFileSync(path.join(workspaceRoot, 'seed-result.txt'), 'utf8')).toBe('seeded');
    expect(parseSse(res.chunks).some(event => event.type === 'content' && /Seeded and verified/.test(event.content))).toBe(true);
  });

  it.each([
    'render the Bo Sheyn Gbon Gbon into our audio player here',
    'show my Suno songs in a playlist here',
    'play Fix You in the audio player here',
  ])('does not turn inline media playback into a file-edit request: %s', async (request) => {
    llm.supportsTools = true;
    const callTool = vi.fn(async () => JSON.stringify({
      id: 'track-id', audio_url: 'https://media.example.test/track.mp3',
    }));
    registerChatRoute(app, {
      ...makeDeps(workspaceRoot),
      customMcp: {
        getTools: vi.fn(async () => [{
          type: 'function',
          function: { name: 'audio-retrieve', description: 'Retrieve audio', parameters: { type: 'object', properties: { id: { type: 'string' } } } },
        }]),
        callTool,
      },
    });
    const player = 'I will render the selected track here.\n\n```gen-ui\n' + JSON.stringify({
      root: 'player',
      elements: { player: { type: 'MediaPlayer', props: { type: 'audio', src: 'https://media.example.test/track.mp3' }, children: [] } },
    }) + '\n```';
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('audio-retrieve', { id: 'track-id' }))
      .mockResolvedValueOnce(mockStopStream(player));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: request }], enableDynamicWidgets: true, clientContext: 'test' },
    });
    expect(callTool).toHaveBeenCalledWith('audio-retrieve', { id: 'track-id' });
    expect(llm.create).toHaveBeenCalledTimes(2);
    const content = parseSse(res.chunks).filter(event => event.type === 'content').map(event => event.content).join('');
    expect(content).toContain('https://media.example.test/track.mp3');
    expect(content).not.toContain('BLOCKED:');
  });

  it('continues an unfinished playback promise without requiring a source-code mutation', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'track.json'), '{"audio_url":"https://media.example.test/track.mp3"}');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'track.json') }))
      .mockResolvedValueOnce(mockStopStream('I will render the audio now.'))
      .mockResolvedValueOnce(mockStopStream('```gen-ui\n' + JSON.stringify({
        root: 'player', elements: { player: { type: 'MediaPlayer', props: { type: 'audio', src: 'https://media.example.test/track.mp3' }, children: [] } },
      }) + '\n```'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'render this track in our audio player here' }], enableDynamicWidgets: true, clientContext: 'test' },
    });
    expect(llm.create).toHaveBeenCalledTimes(3);
    const messages = llm.create.mock.calls[2][0].messages;
    expect(messages.some(m => typeof m.content === 'string' && m.content.includes('Do that step NOW'))).toBe(true);
    expect(messages.some(m => typeof m.content === 'string' && m.content.includes('smallest safe edit NOW'))).toBe(false);
    const content = parseSse(res.chunks).filter(e => e.type === 'content').map(e => e.content).join('');
    expect(content).not.toContain('BLOCKED:');
    expect(content).not.toContain('I will render the audio now.');
    expect(content).toContain('```gen-ui');
  });

  it.each([
    'fix the audio player here',
    'please implement the audio player component',
    'render the player component in the repository',
    'update the audio player implementation',
  ])('preserves implementation intent for player code changes: %s', request => {
    expect(isInlineMediaRequest(request)).toBe(false);
  });

  it('recovers implementation intent and architecture choices on a compacted continuation', async () => {
    llm.supportsTools = true;
    const conversationStore = createConversationStore({ configDir: workspaceRoot });
    const goal = 'Implement scenario generation without requiring Span.';
    const choice = 'Use GitHub Copilot CLI authentication, including a native companion if needed.';
    await conversationStore.put('compacted-task', {
      archivedMessages: [{ role: 'user', content: goal }, { role: 'user', content: choice }],
      messages: [{ role: 'assistant', content: 'I will implement a Span bridge instead.' }],
      contextSummary: 'The assistant proposed using Span.',
    });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), conversationStore });
    write(path.join(workspaceRoot, 'target.js'), 'export const value = 1;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'target.js') }))
      .mockResolvedValueOnce(mockStopStream('I inspected the file and will implement the bridge later.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: no safe edit is available.'))
      .mockResolvedValueOnce({ choices: [] });
    await app.invoke('POST', '/api/chat', {
      body: { conversationId: 'compacted-task', messages: [{ role: 'user', content: 'continue' }], clientContext: 'test' },
    });
    const modelCalls = llm.create.mock.calls.filter(([params]) => params.stream);
    expect(modelCalls).toHaveLength(3);
    expect(modelCalls[0][0].tools.some(tool => tool.function?.name === 'fauna_write_file')).toBe(true);
    for (const [params] of modelCalls) {
      const requirements = params.messages.find(message => message.name === 'task_requirements');
      expect(requirements.role).toBe('user');
      expect(requirements.content).toContain(goal);
      expect(requirements.content).toContain(choice);
      expect(requirements.content).not.toContain('implement a Span bridge instead');
    }
    expect(JSON.parse(modelCalls[2][0].messages.at(-1).content).retry).toBe('NO_MUTATION');
  });

  it('keeps an earlier authentication choice outside the trimmed body without changing a read-only request', async () => {
    const choice = 'Use GitHub Copilot CLI authentication without requiring Span.';
    mockTextStream('Here is the provider code.');
    await app.invoke('POST', '/api/chat', {
      body: {
        messages: [
          { role: 'user', content: 'Implement the extension.' },
          { role: 'assistant', content: 'Choose an authentication method.' },
          { role: 'user', content: choice },
          { role: 'assistant', content: 'I inspected the files.' },
          { role: 'user', content: 'continue' },
          { role: 'assistant', content: 'I proposed a Span bridge.' },
          { role: 'user', content: 'Show the provider code' },
        ],
        maxContextTurns: 2, noTools: true, clientContext: 'test',
      },
    });
    expect(llm.create).toHaveBeenCalledTimes(1);
    const sent = llm.create.mock.calls[0][0].messages;
    expect(sent.find(message => message.name === 'task_requirements').content).toContain(choice);
    expect(sent.some(message => message.role === 'user' && message.content === choice)).toBe(false);
    expect(sent.some(message => message.role === 'user' && message.content === 'Show the provider code')).toBe(true);
  });
  it('treats a remove request as implementation instead of accepting a proposal', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'sidebar.css'), '.sidebar { display: block; }\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'sidebar.css') }))
      .mockResolvedValueOnce(mockStopStream('Want me to hide the sidebar now?'))
      .mockResolvedValueOnce(mockStopStream('The proper next step is to add an override.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: no safe edit was possible.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'remove the sidebar that is taking up space' }], clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(4);
    expect(llm.create.mock.calls[2][0].messages.some(message =>
      message.role === 'user' && /Make the smallest safe edit NOW/.test(message.content)
    )).toBe(true);
    expect(llm.create.mock.calls[3][0].messages.filter(message =>
      message.role === 'user' && /Make the smallest safe edit NOW/.test(message.content)
    )).toHaveLength(1);
    expect(JSON.parse(llm.create.mock.calls[3][0].messages.at(-1).content)).toMatchObject({
      retry: 'NO_MUTATION', repeat: expect.stringContaining('Change approach'),
    });
    expect(JSON.stringify(llm.create.mock.calls[3][0].messages)).not.toContain('Want me to hide the sidebar now?');
  });

  it('continues extraction requests after a discovery-only summary', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'builder.tsx'), 'export function Builder() { return null; }\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, 'builder.tsx') }))
      .mockResolvedValueOnce(mockStopStream('No files were modified. Next concrete step: locate the live builder page source module.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: the builder source is not present in the selected workspace.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: {
        messages: [{
          role: 'user',
          content: 'Extract the inspector panel, CSS, images, and subcomponents and bring them to the builder page',
        }],
        clientContext: 'test',
      },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(3);
    expect(llm.create.mock.calls[2][0].messages.some(message =>
      message.role === 'user' && /Make the smallest safe edit NOW/.test(message.content)
    )).toBe(true);
    expect(parseSse(res.chunks).some(event => event.type === 'content' && /BLOCKED:/.test(event.content))).toBe(true);
  });

  it('recovers a tool availability report without making its findings into decisions', async () => {
    llm.supportsTools = true;
    const report = 'NEEDS-INPUT: The available toolset can inspect files but cannot edit them.\n\n- Problem confirmed: excessive rows.\n- Exact change identified: paginate.';
    llm.create.mockResolvedValueOnce(mockStopStream(report))
      .mockImplementation(() => mockStopStream('The list needs pagination.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'This list is not scalable' }],
    } })).chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(llm.create.mock.calls[1][0].messages.at(-1))).toContain('fauna_apply_patch');
    expect(events.some(e => e.type === 'requires_user_action')).toBe(false);
    expect(events.filter(e => e.type === 'content').map(e => e.content)).toEqual(['The list needs pagination.']);
  });

  it('does not pause for a repeated tool report but preserves a genuine follow-up question', async () => {
    llm.supportsTools = true;
    const report = 'NEEDS-INPUT:\nThe requested file-edit and shell tools are not exposed in this session.';
    for (const question of ['', '\nWhich workspace should I use?']) {
      llm.create.mockReset().mockImplementation(() => mockStopStream(report + question));
      const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
        taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'This list is too long.' }],
      } })).chunks);
      expect(events.some(e => e.type === 'requires_user_action')).toBe(Boolean(question));
      if (!question) expect(events.find(e => e.type === 'task_result')?.status).toBe('BLOCKED');
    }
  });

  it('routes explicit model input requests through the Decision Prompt', async () => {
    mockTextStream('NEEDS-INPUT: Which builder page should receive the inspector?');

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'continue the integration' }], noTools: true, clientContext: 'test' },
    });

    const event = parseSse(res.chunks).find(item => item.type === 'requires_user_action');
    expect(event?.action).toMatchObject({
      kind: 'model-input',
      title: 'Fauna needs your input',
      prompt: 'Which builder page should receive the inspector?',
      allowCustom: true,
    });
    expect(event.action.options).toBeUndefined();
  });

  it.each([true, false])('recovers a hidden shell schema only when enabled, shellEnabled=%s', async shellEnabled => {
    llm.supportsTools = true;
    llm.create.mockResolvedValueOnce(mockStopStream('BLOCKED: No shell tool is exposed. fauna_shell_exec is unavailable.'));
    if (shellEnabled) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'pwd', cwd: workspaceRoot }));
      llm.create.mockResolvedValueOnce(mockStopStream('I confirmed the working directory.'));
    }

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Tell me where I am' }], shellEnabled, clientContext: 'test' },
    });
    const shellWasExposed = ([params]) => params.tools?.some(tool => tool.function?.name === 'fauna_shell_exec');
    expect(shellWasExposed(llm.create.mock.calls[0])).toBeFalsy();
    expect(llm.create.mock.calls.slice(1).some(shellWasExposed)).toBe(shellEnabled);
    const events = parseSse(res.chunks);
    const shellResult = events.find(event => event.type === 'tool_activity_result' && event.name === 'fauna_shell_exec');
    expect(Boolean(shellResult)).toBe(shellEnabled);
    expect(shellResult?.status).not.toBe('failed');
    expect(events.filter(event => event.type === 'error')).toEqual([]);
  });

  it('rejects an evidence-free autonomous BLOCKED marker once without learning global lessons from it', async () => {
    llm.create
      .mockResolvedValueOnce(mockStopStream('BLOCKED: I am stuck.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: `npm test` failed with exit code 1 and stderr reported a missing module.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: {
        messages: [{ role: 'user', content: 'finish the task' }],
        autonomousMode: true,
        noTools: true,
        clientContext: 'test',
      },
    });

    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(llm.create.mock.calls[1][0].messages.some(message =>
      message.role === 'user' && /without concrete blocker evidence/.test(message.content)
    )).toBe(true);
    expect(parseSse(res.chunks).some(event => event.type === 'task_result' && event.status === 'BLOCKED')).toBe(true);
  });

  it('separates narrated tool rounds from the next model response', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'target.js'), 'export const value = 1;\n');
    llm.create
      .mockResolvedValueOnce(mockNarratedToolCallStream('I am checking the target.', 'fauna_read_file', { path: path.join(workspaceRoot, 'target.js') }))
      .mockResolvedValueOnce(mockStopStream('The target is valid.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: no mutation was requested.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'analyze this project' }], clientContext: 'test' },
    });

    const content = parseSse(res.chunks).filter(event => event.type === 'content').map(event => event.content).join('');
    expect(content).toContain('I am checking the target.\n\nThe target is valid.');
  });

  it('redirects recursive shell discovery to indexed search without running it', async () => {
    llm.supportsTools = true;
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: 'grep -r "sfe-shell" . --include="*.tsx"',
        cwd: workspaceRoot,
      }))
      .mockResolvedValueOnce(mockStopStream('The recursive scan was skipped; I will use indexed search.'));

    const startedAt = Date.now();
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'find the sidebar implementation' }], clientContext: 'test' },
    });

    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(llm.create).toHaveBeenCalledTimes(2);
    const secondCallMessages = llm.create.mock.calls[1][0].messages;
    expect(
      secondCallMessages.some(message => message.role === 'tool' && /USE_INDEXED_SEARCH/.test(message.content)),
      JSON.stringify(secondCallMessages),
    ).toBe(true);
    expect(parseSse(res.chunks).some(event => event.type === 'content' && /indexed search/.test(event.content))).toBe(true);
  });

  it('does not open the internal browser for a shared extension-tab turn', async () => {
    llm.supportsTools = true;
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { action: 'extract' }))
      .mockResolvedValueOnce(mockStopStream('The request is routed through the shared browser extension.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: the shared extension action was unavailable in this test.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: {
        messages: [{
          role: 'user',
          content: '[Resolved live browser tab context — already extracted from the user shared browser tab via the extension.] remove the sidebar',
        }],
        clientContext: 'test',
      },
    });

    expect(llm.create).toHaveBeenCalledTimes(3);
    const secondCallMessages = llm.create.mock.calls[1][0].messages;
    expect(secondCallMessages.some(message => message.role === 'tool' && /USE_BROWSER_EXTENSION/.test(message.content))).toBe(true);
    expect(llm.create.mock.calls[2][0].messages.some(message =>
      message.role === 'user' && /Make the smallest safe edit NOW/.test(message.content)
    )).toBe(true);
  });

  it('lets a silent fetch, merge and build plan reach its final artifact check and finish', async () => {
    llm.supportsTools = true;
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot });
    git('init', '-q');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'electron-builder', test: 'vitest run' } }));
    git('add', 'package.json');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'baseline');
    const shell = vi.spyOn(shellRunner, 'runShell').mockImplementation(async ({ command }) => {
      if (command.startsWith('git fetch')) git('fetch', '-q', '.', 'HEAD:refs/remotes/origin/feature/ArchV2');
      if (command === 'SKIP_NOTARIZE=1 npm run build') {
        const contents = path.join(workspaceRoot, 'dist/mac-arm64/Fauna.app/Contents');
        write(path.join(contents, 'Resources/app.asar'), 'archive');
        write(path.join(contents, 'MacOS/Fauna'), 'binary');
        fs.chmodSync(path.join(contents, 'MacOS/Fauna'), 0o755);
      }
      return { ok: true, exitCode: 0, stdout: 'ok', stderr: '', cwd: workspaceRoot };
    });
    const steps = [
      ['Fetch branch', 'git fetch origin feature/ArchV2'],
      ['Merge branch', 'git merge --no-edit origin/feature/ArchV2'],
      ['Build app', 'SKIP_NOTARIZE=1 npm run build'],
      ['Verify app', 'test -d dist/mac-arm64/Fauna.app && git status --short'],
    ];
    for (let i = 0; i <= steps.length; i++) {
      const items = steps.map(([title], index) => ({
        id: index + 1, title, ...(index ? { dependsOn: [index] } : {}),
        status: index < i ? 'completed' : index === i ? 'in-progress' : 'not-started',
      }));
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items }, `plan-${i}`));
      if (i < steps.length) {
        llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_substep', { stepId: i + 1, message: steps[i][0] }, `step-${i}`))
          .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: steps[i][1] }, `command-${i}`));
      }
    }
    llm.create.mockImplementation(() => mockStopStream('The app was built and checked.'));
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'pull in the most recent from feature/ArchV2 branch and build .app' }],
    } });
    const events = parseSse(res.chunks);
    expect(shell).toHaveBeenCalledTimes(4);
    expect(events.findLast(e => e.type === 'plan_update').items.map(i => i.status)).toEqual(steps.map(() => 'completed'));
    expect(events.find(e => e.type === 'task_result')?.verification?.appBuild).toMatchObject({
      branch: 'feature/ArchV2', commit: git('rev-parse', 'HEAD').toString().trim(),
    });
    expect(events.filter(e => e.finish_reason === 'loop_stopped' || e.status === 'BLOCKED')).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'content', content: 'The app was built and checked.' }));
  });

  it.each(['stale', 'wrong-branch', 'current', 'configured-qa'])('checks a local pull and packaging command against actual output: %s', async state => {
    llm.supportsTools = true;
    const git = (...args) => execFileSync('git', args, { cwd: workspaceRoot });
    git('init', '-q');
    git('remote', 'add', 'origin', '.');
    const contents = path.join(workspaceRoot, 'dist/mac-arm64/Test.app/Contents');
    write(path.join(contents, 'Resources/app.asar'), 'previous');
    write(path.join(contents, 'MacOS/Test'), 'binary');
    fs.chmodSync(path.join(contents, 'MacOS/Test'), 0o755);
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({
      devDependencies: { 'electron-builder': '*' }, scripts: { test: 'exit 1', build: 'node package.cjs' },
    }));
    write(path.join(workspaceRoot, 'package.cjs'), state === 'stale' ? 'process.exit(0)' :
      `require('fs').writeFileSync('dist/mac-arm64/Test.app/Contents/Resources/app.asar', 'fresh bundle')`);
    git('add', 'package.json', 'package.cjs');
    const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'fixture');
    commit();
    git('branch', 'fature/ArchV3');
    if (state === 'wrong-branch') commit();
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      command: 'set -e\ngit fetch origin fature/ArchV3\nSKIP_NOTARIZE=1 npm run build',
    }, 'package')).mockImplementation(() => mockStopStream('DONE: Built the app.'));
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const goal = 'pull in the most recent from fature/ArchV3 branch and build .app';
    const res = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot, conversationId: 'app-build', runId: 'build',
      qa: state === 'configured-qa' ? { command: 'node --check package.cjs' } : undefined,
      messages: [{ role: 'user', content: goal }],
    } });
    const events = parseSse(res.chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'package')).toMatchObject({ status: 'completed' });
    const outcome = events.find(e => e.type === 'task_result');
    if (state === 'current' || state === 'configured-qa') {
      expect(outcome).toMatchObject({ status: 'DONE', verification: { appBuild: { branch: 'fature/ArchV3' } } });
      expect(events.some(e => e.name === 'autonomous_qa_gate')).toBe(state === 'configured-qa');
      if (state === 'current') {
        runStore.update('build', { status: 'failed', interruption: { reason: 'runner_exited', unsettled: [] } });
        llm.create.mockReset().mockImplementation(() => mockStopStream('DONE: The previously built app was rechecked.'));
        const resumed = await app.invoke('POST', '/api/chat', { body: {
          taskCwd: workspaceRoot, conversationId: 'app-build', runId: 'resume-build',
          messages: [{ role: 'user', content: goal }, { role: 'user', content: 'continue' }],
        } });
        expect(llm.create).toHaveBeenCalledOnce();
        expect(parseSse(resumed.chunks).find(e => e.type === 'task_result')).toMatchObject({
          status: 'DONE', verification: { appBuild: outcome.verification.appBuild },
        });
      }
    } else {
      expect(outcome).toMatchObject({ status: 'BLOCKED' });
    }
  });

  it('distinguishes empty inspection searches from failed assertions and missing files', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'labels.txt'), 'present\n');
    for (const [id, command] of Object.entries({
      batch: "cat labels.txt; grep -n 'missing' labels.txt", assertion: 'grep -q missing labels.txt',
      broken: 'grep missing nonexistent.txt', partial: 'false && grep missing labels.txt',
    })) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command }, id));
    llm.create.mockImplementation(() => mockStopStream('No matching label.'));
    const response = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Inspect the available labels.' }] } });
    const results = parseSse(response.chunks).filter(event => event.type === 'tool_activity_result');
    expect(results.map(e => e.status)).toEqual(['completed', 'failed', 'failed', 'failed']);
    expect(results[0].summary).toContain('Final search: no matches');
    expect(results[2].output).toContain('nonexistent.txt');
  });

  it('identifies the stale target and leaves earlier files unchanged on a multi-file patch mismatch', async () => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'controller.js');
    const other = path.join(workspaceRoot, 'other.js');
    write(target, '  const current = true;\n');
    write(other, 'before\n');
    const read = id => mockToolCallStream('fauna_read_file', { path: target }, id);
    llm.create.mockResolvedValueOnce(read('initial')).mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
      patch: `*** Begin Patch\n*** Update File: ${other}\n@@\n-before\n+after\n*** Update File: ${target}\n@@\n-    const current = true;\n+    const current = false;\n*** End Patch`,
    }, 'stale')).mockResolvedValueOnce(read('fresh')).mockImplementation(() => mockStopStream('BLOCKED: Context changed.'));
    const response = await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Update both controller files.' }] } });
    const results = parseSse(response.chunks).filter(e => e.type === 'tool_activity_result');
    expect(results.map(e => e.callId)).toEqual(['initial', 'stale', 'fresh']);
    const failure = results[1];
    expect(failure.summary).toContain('controller.js near line 1');
    expect(fs.readFileSync(other, 'utf8')).toBe('before\n');
  });

  it('does not reuse a local build for a subsequent default build', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: {
      build: `node -e "require('fs').appendFileSync('builds.txt', (process.env.SKIP_NOTARIZE || 'default') + '\\\\n')"`,
    } }));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'SKIP_NOTARIZE=1 npm run build' }, 'local'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build' }, 'release'))
      .mockImplementation(() => mockStopStream('Both build commands completed.'));
    await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Run the local and default builds.' }],
    } });
    expect(fs.readFileSync(path.join(workspaceRoot, 'builds.txt'), 'utf8')).toBe(`1\n${process.env.SKIP_NOTARIZE || 'default'}\n`);
  });

  it('accepts quoted PHPUnit alternatives without accepting pipelines or printed commands', () => {
    const check = `DB_CONNECTION=sqlite DB_DATABASE=:memory: vendor/bin/phpunit --testdox --filter='first|second' tests/Feature/CalendarTest.php`;
    expect(endsWithPhpUnit(`git diff --check && php -l calendar.php && ${check}`)).toBe(true);
    expect(endsWithPhpUnit("php -l resources/views/user/staff.blade.php && vendor/bin/phpunit --filter 'Staff|PropertyApiTest'")).toBe(true);
    for (const command of [`echo ${check}`, `${check} | head`, `${check} || true`, `${check}; true`, `echo '&& ${check}'`,
      'vendor/bin/phpunit --filter Staff|PropertyApiTest', "phpunit --filter ''", "phpunit --filter 'Staff' || true"]) {
      expect(endsWithPhpUnit(command)).toBe(false);
    }
  });

  it('restores partial work and redirects stalled reads to a PHPUnit failure masked by a later command', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    const goal = 'Resume universal GenUI implementation';
    const conversationId = 'resume-forms';
    runStore.create({ id: 'partial', conversationId, status: 'failed' });
    runStore.update('partial', {
      taskContext: { goal, requirements: [goal], intent: goal, currentRequest: goal },
      taskPlan: { items: [{ id: 1, title: 'Connect schema forms and chat', status: 'in-progress' }] },
      unfinished: { root: workspaceRoot, changed: true },
    });
    const suite = 'vendor/bin/phpunit --filter AssistantTest';
    vi.spyOn(shellRunner, 'runShell').mockResolvedValueOnce({
      ok: true, exitCode: 0, stdout: 'FAILURES!\nTests: 17, Assertions: 373, Failures: 1.\n', stderr: '', cwd: workspaceRoot,
    }).mockResolvedValue({ ok: true, exitCode: 0, stdout: 'source', stderr: '', cwd: workspaceRoot });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      command: `git status --short; ${suite} | tail -20; head -84 forms.php`,
    }, 'masked'));
    for (let i = 1; i <= 5; i++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: `head -${i} forms.php` }, `read-${i}`));
    }
    llm.create.mockImplementation(() => mockStopStream('BLOCKED: The suite still fails.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      conversationId, runId: 'resumed', taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'ignore the failed tool calls and proceed' }],
    } })).chunks);
    expect(events.find(e => e.type === 'tool_activity_result' && e.callId === 'masked')).toMatchObject({ status: 'failed' });
    expect(llm.create.mock.calls[6][0].messages.some(m => m.content?.includes('Address the failed check now'))).toBe(true);
    expect(events.some(e => e.type === 'task_result' && e.status === 'DONE')).toBe(false);
  });

  it.each([false, true])('bounds recovery after a partial edit, a failed probe and seven reads (stalls: %s)', async stalls => {
    llm.supportsTools = true;
    const step = { id: 1, title: 'Implement shared request forms', status: 'in-progress' };
    const target = path.join(workspaceRoot, 'forms.cjs');
    write(target, 'module.exports = 0;\n');
    const patch = value => mockToolCallStream('fauna_apply_patch', {
      patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-module.exports = ${value - 1};\n+module.exports = ${value};\n*** End Patch`,
    }, `edit-${value}`);
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [step] }, 'plan'))
      .mockResolvedValueOnce(patch(1))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: `printf 'Attempt to read property "type" on null\\n' >&2; exit 255`,
      }, 'probe'));
    for (let i = 1; i <= (stalls ? 11 : 7); i++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: `head -${i} forms.cjs` }, `read-${i}`));
    }
    if (stalls) llm.create.mockImplementation(() => mockStopStream('DONE: Everything works.'));
    else llm.create.mockResolvedValueOnce(patch(2))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check forms.cjs' }, 'check'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ ...step, status: 'completed' }] }, 'finish'))
      .mockImplementation(() => mockStopStream('DONE: Implemented shared forms and checked syntax.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'implement' }],
    } })).chunks);
    const messages = llm.create.mock.calls.at(-1)[0].messages;
    expect(messages.filter(m => m.content?.includes('Partial edit: the active step'))).toHaveLength(1);
    expect(messages.find(m => m.tool_call_id === 'probe').content).toContain('authenticated user context');
    if (stalls) {
      expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'BLOCKED',
        content: expect.stringContaining('remaining work and verification are incomplete') }));
      return;
    }
    expect(fs.readFileSync(target, 'utf8')).toBe('module.exports = 2;\n');
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
  });

  it.each([true, false])('distinguishes new connector results from metadata churn without a plan (fresh: %s)', async fresh => {
    llm.supportsTools = true;
    const callTool = vi.fn(async (_, { page }) => JSON.stringify({
      requestId: `request-${page}`, rows: [{ value: fresh ? page : 0 }],
    }));
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp: {
      getTools: async () => [{ type: 'function', function: {
        name: 'catalog_page', description: 'Read records', parameters: { type: 'object', properties: { page: { type: 'number' } } },
      } }],
      callTool,
    } });
    for (let page = 1; page <= 12; page++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('catalog_page', { page }, `page-${page}`));
    }
    llm.create.mockImplementation(() => mockStopStream('The highest value was 12.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Which catalog value is highest?' }],
    } })).chunks);
    if (fresh) {
      expect(callTool).toHaveBeenCalledTimes(12);
      expect(events.some(e => e.type === 'content' && e.content.includes('highest value'))).toBe(true);
    } else {
      expect(callTool.mock.calls.length).toBeGreaterThan(1);
      expect(callTool.mock.calls.length).toBeLessThan(12);
      expect(llm.create.mock.calls.at(-1)[0].tools).toBeUndefined();
    }
  });

  it('keeps tools available while a partially implemented plan gathers distinct source evidence', async () => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const step = { id: 1, title: 'Connect the handlers', status: 'in-progress' };
    const target = path.join(workspaceRoot, 'handlers.js');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [step] }, 'plan'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: target, content: 'const handlers = [];' }, 'first'));
    for (let i = 0; i < 13; i++) {
      write(path.join(workspaceRoot, `source${i}.js`), `exports.id = ${i};`);
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: `head -1 source${i}.js`, cwd: workspaceRoot,
      }, `read-${i}`));
    }
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: target, content: 'const handlers = [12];' }, 'second'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check handlers.js', cwd: workspaceRoot }, 'check'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_plan', { items: [{ ...step, status: 'completed' }] }, 'finish'))
      .mockImplementation(() => mockStopStream('DONE: Connected the handlers and checked syntax.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: workspaceRoot, messages: [{ role: 'user', content: 'Implement the handlers' }],
    } })).chunks);
    const results = llm.create.mock.calls.at(-1)[0].messages.filter(m => m.role === 'tool');
    expect(results.find(m => m.tool_call_id === 'read-12')?.content).toContain('exports.id = 12');
    expect(fs.readFileSync(target, 'utf8')).toContain('[12]');
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
  });

  it.each(['cleanup', 'source edit', 'explicit verification', 'round trip', 'retained output'])('handles temporary browser preview: %s', async kind => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const root = path.join(workspaceRoot, 'preview');
    const temporaryOutput = kind === 'round trip' || kind === 'retained output';
    const url = temporaryOutput ? 'http://localhost:3000/page.html' : 'http://localhost:3000/preview.html';
    write(path.join(root, 'page.html'), '<button>Before</button>');
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', {
      path: path.join(root, 'page.html'), content: '<button>After</button>',
    }, 'edit'));
    if (!temporaryOutput) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: root, command: 'ln -s page.html preview.html' }, 'link'));
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_browser', { ...browserArgs, url }, 'journey'));
    if (temporaryOutput) llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
      cwd: root, command: 'echo a > scratch.json && echo b > second.js',
    }, 'temporary'));
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        cwd: root, command: temporaryOutput
          ? 'unlink scratch.json' + (kind === 'round trip' ? ' && unlink second.js' : '')
          : 'unlink preview.html' + (kind === 'source edit' ? ' && echo changed >> page.html' : ''),
      }, 'cleanup'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: root, command: 'node --check check.js' }, 'check'))
      .mockImplementation(() => mockStopStream('DONE: Updated the button and verified the preview.'));
    write(path.join(root, 'check.js'), 'void 0;');
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      taskCwd: root, messages: [{ role: 'user', content: 'Update the button in page.html'
        + (kind === 'explicit verification' ? ' and verify it in the live browser.' : '') }],
    }, onEvent(event) {
      if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
        body: { callId: event.callId, result: { ...browserEvidence, startUrl: url, url } },
      });
    } })).chunks);
    expect(fs.existsSync(path.join(root, 'preview.html'))).toBe(false);
    const passes = kind === 'cleanup' || kind === 'round trip';
    expect(events.some(e => e.code === 'browser_verification_failed')).toBe(!passes);
    if (passes) expect(events.some(e => e.type === 'content' && e.content.includes('verified the preview'))).toBe(true);
  });

  it('ends a planless verification loop when only the wait changes after a passing journey', async () => {
    llm.supportsTools = true;
    vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      ok: true, exitCode: 0, stdout: 'OK (30 tests, 456 assertions)', stderr: '', cwd: workspaceRoot,
    });
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: 'staff.css', content: '.staff { display: grid; }' }, 'write'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: "vendor/bin/phpunit --filter 'Staff|PropertyApiTest'" }, 'tests'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', browserArgs, 'first'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_browser', { ...browserArgs,
        steps: [{ action: 'wait', selector: '#submit' }, ...browserArgs.steps] }, 'repeat'))
      .mockImplementation(() => mockStopStream('DONE: Updated the staff layout and verified it.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Update the staff layout in staff.css.' }],
    }, onEvent(event) {
      if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
        body: { callId: event.callId, result: browserEvidence },
      });
    } })).chunks);
    expect(llm.create.mock.calls[4][0].tools).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
  });

  it('delivers the verified answer after repeated checks of a completed plan', async () => {
    llm.supportsTools = true;
    const shell = vi.spyOn(shellRunner, 'runShell').mockResolvedValue({
      ok: true, exitCode: 0, stdout: 'OK (2 tests, 12 assertions)', stderr: '', cwd: workspaceRoot,
    });
    const check = { command: `git diff --check && DB_DATABASE=:memory: vendor/bin/phpunit --filter='first|second' tests/CalendarTest.php` };
    const plan = { items: [{ id: 1, title: 'Update calendar logic', status: 'completed' }] };
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: 'calendar.css', content: '.calendar { display: grid; }' }, 'write'));
    let round = 0;
    llm.create.mockImplementation(({ tools }) => {
      if (!tools) return mockStopStream('DONE: Updated calendar logic. Both tests passed.');
      if (++round > 10) throw new Error('Repeated completed checks');
      if (round % 3 === 1) return mockToolCallStream('fauna_shell_exec', { ...check, reason: `Check ${round}` }, `checked-${round}`);
      if (round % 3 === 2) return mockToolCallStream('fauna_browser', browserArgs, `verify-${round}`);
      return mockToolCallStream('fauna_plan', plan, `plan-${round}`);
    });
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: [{ role: 'user', content: 'Update the calendar layout in calendar.css.' }],
    }, onEvent(event) {
      if (event.type === 'client_tool_pending') void app.invoke('POST', '/api/client-tool-result', {
        body: { callId: event.callId, result: browserEvidence },
      });
    } })).chunks);
    expect(shell).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(llm.create.mock.calls.at(-1)[0].messages)).toContain('The checklist is complete and current checks passed');
    expect(events).toContainEqual(expect.objectContaining({ type: 'task_result', status: 'DONE' }));
    expect(events.some(e => e.type === 'content' && e.content.includes('Both tests passed'))).toBe(true);
  });

  it('still stops silent plan bookkeeping without any actual task progress', async () => {
    llm.supportsTools = true;
    for (let i = 0; i < 8; i++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_substep', { stepId: 1, message: `Checking ${i}` }, `note-${i}`));
    }
    llm.create.mockImplementation(() => mockStopStream('Finished.'));
    const res = await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Inspect the repository.' }],
    } });
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({ type: 'done', finish_reason: 'loop_stopped' }));
  });

  it('removes tools from the final response after repeated narration trips the hard stop', async () => {
    llm.supportsTools = true;
    for (let index = 0; index < 5; index++) {
      write(path.join(workspaceRoot, `target-${index}.js`), `export const value = ${index};\n`);
      llm.create.mockResolvedValueOnce(mockNarratedToolCallStream(
        'I have confirmed the same investigation details and I am checking the next target now.',
        'fauna_read_file',
        { path: path.join(workspaceRoot, `target-${index}.js`) },
      ));
    }
    llm.create.mockResolvedValueOnce(mockStopStream('I stopped the repeated investigation.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'inspect these files' }], clientContext: 'test' },
    });

    expect(parseSse(res.chunks).some(event => event.type === 'content' && /stopped the repeated/.test(event.content))).toBe(true);
    expect(llm.create.mock.calls.at(-1)[0].tools).toBeUndefined();
  });

  it('ends a locked implementation turn once without asking for unavailable edits or browser checks', async () => {
    llm.supportsTools = true;
    for (let index = 0; index < 14; index++) {
      write(path.join(workspaceRoot, `target-${index}.js`), `export const value = ${index};\n`);
    }
    let reads = 0;
    llm.create.mockImplementation(async params => params.tools
      ? mockToolCallStream('fauna_read_file', { path: path.join(workspaceRoot, `target-${reads++}.js`) })
      : mockStopStream('I could not finish the dropdown patch.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Apply the dropdown patch' }], clientContext: 'test' },
    });
    const finalCalls = llm.create.mock.calls.filter(([params]) => params.stream && !params.tools);
    expect(finalCalls).toHaveLength(1);
    const events = parseSse(res.chunks);
    expect(events.filter(event => event.type === 'task_result')).toEqual([
      expect.objectContaining({ status: 'BLOCKED', verification: expect.objectContaining({ ok: false }) }),
    ]);
    expect(events.find(event => event.type === 'done')).toMatchObject({ finish_reason: 'loop_stopped' });
  });

  it.each([false, true])('recovers a guessed source path, preserving partial output and continuing the API change (masked exit: %s)', async masked => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'service.cjs');
    write(target, 'module.exports = 1;\n');
    const command = `cat service.cjs; head -60 MissingController.php${masked ? '; true' : ''}`;
    llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command }, 'wrong'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_file_search', { pattern: '**/*.cjs' }, 'locate'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'cat service.cjs' }, 'read'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'head -1 service.cjs' }, 'again'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-module.exports = 1;\n+module.exports = 2;\n*** End Patch`,
      }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check service.cjs' }, 'check'))
      .mockImplementation(() => mockStopStream('DONE: Service updated and checked.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: { taskCwd: workspaceRoot,
      messages: ['are all services on this app backed by api?', 'make it all API backed', 'proceed, ignore the failed tool calls']
        .map(content => ({ role: 'user', content })),
    } })).chunks);
    const failure = events.find(e => e.type === 'tool_activity_result' && e.callId === 'wrong');
    expect(failure).toMatchObject({ status: 'failed', summary: expect.stringContaining('MissingController.php') });
    const discovery = llm.create.mock.calls[1][0];
    expect(discovery.tool_choice?.function.name).toBe('fauna_file_search');
    expect(discovery.messages.find(m => m.tool_call_id === 'wrong').content).toContain('module.exports = 1');
    expect(llm.create.mock.calls[4][0].tool_choice?.function.name).toBe('fauna_apply_patch');
    expect(fs.readFileSync(target, 'utf8')).toContain('module.exports = 2');
    expect(events.find(e => e.type === 'task_result')).toMatchObject({ status: 'DONE' });
  });

  it.each([
    ['Apply the code patch', false],
    ['Finish the implementation', false],
    ['Why is the value still one? Make it two.', true],
    ['Resume universal GenUI implementation', true],
  ])('recovers a read-only implementation loop and executes a patch: %s', async (prompt, scoped) => {
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'changed.js');
    write(target, 'const value = 1;\n');
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { check: 'node --check changed.js' } }));
    for (let index = 0; index < 4; index++) {
      llm.create.mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: target, startLine: index + 1 }));
    }
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-const value = 1;\n+const value = 2;\n*** End Patch`,
      }))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run check', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Patched and checked the file.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: prompt }], clientContext: 'test', taskCwd: scoped ? workspaceRoot : undefined },
    });
    expect(llm.create.mock.calls[4][0].tool_choice).toEqual({ type: 'function', function: { name: 'fauna_apply_patch' } });
    expect(fs.readFileSync(target, 'utf8')).toBe('const value = 2;\n');
    expect(parseSse(res.chunks).some(event => event.type === 'task_result' && event.status === 'BLOCKED')).toBe(false);
  });

  it.each([false, true, 'request'])('uses extension checks without inventing live browser evidence, explicitBrowser=%s', async explicitBrowser => {
    llm.supportsTools = true;
    const extension = path.join(workspaceRoot, 'extensions', 'grader');
    const html = path.join(extension, 'sidepanel.html');
    write(path.join(extension, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Grader', version: '1.0', side_panel: { default_path: 'sidepanel.html' },
    }));
    write(path.join(extension, 'package.json'), JSON.stringify({ scripts: { test: 'node --test check.test.cjs' } }));
    write(path.join(extension, 'check.test.cjs'), [
      "const fs = require('node:fs');",
      "require('node:test')('grader dropdown', () => {",
      "  require('node:assert/strict').match(fs.readFileSync('sidepanel.html', 'utf8'), /<select/);",
      "  fs.writeFileSync('tests-ran.txt', 'passed');",
      '});',
    ].join('\n'));
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: html, content: '<select id="grade-model"></select>' }))
      .mockResolvedValueOnce(mockStopStream('Implemented the dropdown.'))
      .mockImplementation(async () => mockStopStream('Implemented; extension tests passed. Live extension E2E was not verified.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Apply the grader dropdown patch' +
          (explicitBrowser === 'request' ? ' and verify the UI end-to-end' : '') }],
        taskCwd: workspaceRoot, requireBrowserVerification: explicitBrowser === true, clientContext: 'test' },
    });
    expect(fs.readFileSync(path.join(extension, 'tests-ran.txt'), 'utf8')).toBe('passed');
    const events = parseSse(res.chunks);
    const result = events.find(event => event.type === 'task_result');
    if (explicitBrowser) {
      expect(result.status).toBe('BLOCKED');
      expect(result.content).toContain('cannot run in the in-app webview');
      expect(events.find(event => event.type === 'done').finish_reason).toBe('browser_verification_failed');
      expect(llm.create.mock.calls).toHaveLength(3);
    } else {
      expect(result).toMatchObject({
        status: 'DONE', verification: { ok: true, runtime: { kind: 'browser-extension', verified: false } },
      });
      expect(result.verification.browser).toBeUndefined();
      expect(llm.create.mock.calls).toHaveLength(3);
      expect(llm.create.mock.calls[2][0].messages.some(message =>
        /Live extension E2E remains unverified/.test(message.content || '')
      )).toBe(true);
    }
  });

  it.each(['tool', 'text', 'structured'])('continues routine local work without a %s confirmation', async kind => {
    vi.stubEnv('FAUNA_SMART_AGENT_V2', '1');
    onTestFinished(() => vi.unstubAllEnvs());
    llm.supportsTools = true;
    const target = path.join(workspaceRoot, 'value.cjs');
    write(target, 'module.exports = 1;\n');
    const prompt = 'Should I edit the file and run the local tests?';
    llm.create.mockResolvedValueOnce(kind === 'text' ? mockStopStream('NEEDS-INPUT: ' + prompt)
      : mockToolCallStream('fauna_ask_user_decision', {
        title: 'Confirm implementation', prompt, ...(kind === 'structured'
          ? { reason: 'routine_confirmation', prompt: 'Ready to validate locally?' } : {}), options: [
          { id: 'yes', label: 'Yes', response: 'Continue' }, { id: 'no', label: 'No', response: 'Stop' },
        ],
      }, 'courtesy'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_read_file', { path: target }, 'read'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
        patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-module.exports = 1;\n+module.exports = 2;\n*** End Patch`,
      }, 'edit'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'node --check value.cjs', cwd: workspaceRoot }, 'check'))
      .mockImplementation(() => mockStopStream('DONE: Updated and checked the value.'));
    const events = parseSse((await app.invoke('POST', '/api/chat', { body: {
      messages: [{ role: 'user', content: 'Inspect the value and fix it to return 2' }], taskCwd: workspaceRoot, autonomousMode: true,
    } })).chunks);
    expect(events.some(e => e.type === 'requires_user_action')).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toContain('= 2');
    expect(events.find(e => e.type === 'task_result')?.status).toBe('DONE');
  });

  it('ends a user-decision pause without running validation or restarting execution', async () => {
    llm.supportsTools = true;
    const runStore = createRunStore({ configDir: workspaceRoot });
    registerChatRoute(app, { ...makeDeps(workspaceRoot), runStore });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_ask_user_decision', {
        title: 'Choose a target', prompt: 'Which file should be changed?',
        options: [
          { id: 'one', label: 'First file', response: 'Use the first file' },
          { id: 'two', label: 'Second file', response: 'Use the second file' },
        ],
      }))
      .mockResolvedValueOnce(mockStopStream('NEEDS-INPUT: Choose the file to change.'));
    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'Apply the dropdown patch' }], clientContext: 'test' },
    });
    const events = parseSse(res.chunks);
    expect(llm.create).toHaveBeenCalledTimes(2);
    expect(llm.create.mock.calls[1][0].tools).toBeUndefined();
    expect(events.find(event => event.type === 'task_result')).toMatchObject({ status: 'NEEDS-INPUT' });
    expect(events.find(event => event.type === 'done')).toMatchObject({ finish_reason: 'awaiting_user_action' });
    const runId = events.find(event => event.type === 'run_started').runId;
    expect(runStore.get(runId).status).toBe('paused');
  });

  it('continues implementation requests after mutation without validation', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'node --check changed.js' } }));
    write(path.join(workspaceRoot, 'changed.js'), 'const changed = true;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch changed.js', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Done after validation.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'implement all fixes' }], clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(4);
    const thirdCallMessages = llm.create.mock.calls[2][0].messages;
    expect(thirdCallMessages.some(message => message.role === 'user' && /made a concrete change, but you have not validated it/.test(message.content))).toBe(true);
    const events = parseSse(res.chunks);
    expect(events.filter(event => event.type === 'tool_call' && event.name === 'fauna_shell_exec').length).toBe(2);
    expect(events.some(event => event.type === 'content' && event.content === 'Done after validation.')).toBe(true);
  });

  describe('test-backed completion', () => {
    function seedCompletionTests(initial = 'fixed') {
      write(path.join(workspaceRoot, 'package.json'), JSON.stringify({
        scripts: { test: 'node --test checks.test.cjs' },
      }));
      write(path.join(workspaceRoot, 'changed.js'), initial);
      write(path.join(workspaceRoot, 'checks.test.cjs'), [
        "const fs = require('node:fs');",
        "const assert = require('node:assert/strict');",
        "require('node:test')('changed behavior', () => {",
        "  fs.appendFileSync('verification-runs.txt', process.env.CI + '\\n');",
        "  assert.equal(fs.readFileSync('changed.js', 'utf8'), 'fixed');",
        '});',
      ].join('\n'));
    }

    it.each([
      'command -v copilot || command -v gh || true; (copilot --version 2>/dev/null || gh copilot --version 2>/dev/null || true)',
      "printf '%s\\n' '--- bridge listener ---'; lsof -nP -iTCP:3767 -sTCP:LISTEN || true; curl -sS -D /tmp/copilot-headers.txt -H 'Origin: chrome-extension://span-eval-test' http://127.0.0.1:3767/models -o /tmp/copilot-models.json; cat /tmp/copilot-headers.txt 2>/dev/null || true; cat /tmp/copilot-models.json 2>/dev/null || true",
      'copilot --help 2>&1',
    ])('does not launch project tests after the diagnostic command %s', async command => {
      llm.supportsTools = true;
      seedCompletionTests();
      const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async options => ({
        ok: true, exitCode: 0, stdout: 'Model discovery returned 20 models.', stderr: '',
        command: options.command, cwd: options.cwd, killed: false, timedOut: false,
      }));
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command, cwd: workspaceRoot }))
        .mockResolvedValueOnce(mockStopStream('Model discovery returned 20 models.'))
        .mockResolvedValue(mockStopStream('BLOCKED: unexpected project verification.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'Test Copilot model discovery' }], clientContext: 'test' },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(llm.create).toHaveBeenCalledTimes(2);
      expect(parseSse(res.chunks).some(event => event.type === 'tool_call' && event.name === 'autonomous_qa_gate')).toBe(false);
      expect(parseSse(res.chunks).some(event => event.type === 'error')).toBe(false);
    });

    it('still verifies a project file write when diagnostic output is discarded', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
          command: 'printf fixed > changed.js 2>/dev/null', cwd: workspaceRoot,
        }))
        .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
        .mockResolvedValueOnce(mockStopStream('Completed after the tests passed.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });
      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('1\n');
      expect(parseSse(res.chunks).find(event => event.type === 'tool_result' && event.name === 'autonomous_qa_gate')).toBeDefined();
    });

    it('keeps a changed subpackage scoped and reuses its successful post-edit tests', async () => {
      llm.supportsTools = true;
      const nested = path.join(workspaceRoot, 'extensions', 'eval');
      write(path.join(workspaceRoot, 'package.json'), JSON.stringify({
        packageManager: 'bun@1.3.10', scripts: { 'test:unit': 'bun unrelated-tests.ts' },
      }));
      write(path.join(nested, 'package.json'), JSON.stringify({ scripts: { test: 'node --test checks.test.cjs' } }));
      write(path.join(nested, 'changed.js'), 'broken\n');
      write(path.join(nested, 'checks.test.cjs'), [
        "const fs = require('node:fs');",
        "require('node:test')('scoped change', () => {",
        "  require('node:assert/strict').equal(fs.readFileSync('changed.js', 'utf8'), 'fixed\\n');",
        "  fs.appendFileSync('checks-ran.txt', 'pass\\n');",
        '});',
      ].join('\n'));
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_apply_patch', {
          cwd: workspaceRoot,
          patch: '*** Begin Patch\n*** Update File: extensions/eval/changed.js\n@@\n-broken\n+fixed\n*** End Patch',
        }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: nested, command: 'npm test' }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'pwd 2>/dev/null' }))
        .mockResolvedValueOnce(mockStopStream('Implemented the package change.'))
        .mockResolvedValueOnce(mockStopStream('Completed after the package tests passed.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'implement the package fix' }], clientContext: 'test' },
      });
      const gate = parseSse(res.chunks).find(event => event.type === 'tool_call' && event.name === 'autonomous_qa_gate');
      expect(gate.args).toEqual({ command: 'npm run test', cwd: nested });
      expect(gate.label).toBe('Reuse passed completion check');
      expect(fs.readFileSync(path.join(nested, 'checks-ran.txt'), 'utf8')).toBe('pass\n');
      expect(parseSse(res.chunks).some(event => event.type === 'error')).toBe(false);
    });

    it('blocks a timed-out suite retry even if PATH setup and version probes differ', async () => {
      llm.supportsTools = true;
      const realRunShell = shellRunner.runShell;
      const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async options => (
        options.command.includes('test:unit')
          ? { ok: false, timedOut: true, exitCode: 130, stdout: '', stderr: 'Timed out', cwd: options.cwd, command: options.command }
          : realRunShell(options)
      ));
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
          cwd: workspaceRoot, command: 'export PATH="$HOME/.bun/bin:$PATH" && bun --version && bun run test:unit',
        }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
          cwd: workspaceRoot, command: 'export PATH="$HOME/.bun/bin:$PATH" && bun run test:unit',
        }))
        .mockResolvedValueOnce(mockStopStream('BLOCKED: the unchanged test suite timed out.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'run the test suite' }], clientContext: 'test' },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      expect(llm.create.mock.calls.at(-1)[0].messages.some(message =>
        message.role === 'tool' && message.content.includes('VALIDATION_TIMEOUT_RETRY_BLOCKED')
      )).toBe(true);
      expect(parseSse(res.chunks).some(event =>
        event.type === 'tool_activity_result' && event.status === 'failed'
      )).toBe(true);
    });

    it('allows the same timed-out check after a real edit', async () => {
      llm.supportsTools = true;
      const realRunShell = shellRunner.runShell;
      const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async options => (
        options.command.includes('test:unit')
          ? { ok: false, timedOut: true, exitCode: 130, stdout: '', stderr: 'Timed out', cwd: options.cwd, command: options.command }
          : realRunShell(options)
      ));
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'bun run test:unit' }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: path.join(workspaceRoot, 'fix.js'), content: 'const fixed = true;\n' }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'bun run test:unit' }))
        .mockResolvedValueOnce(mockStopStream('BLOCKED: the suite still times out after the fix.'));
      await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'run the test suite' }], clientContext: 'test' },
      });
      expect(execute.mock.calls.filter(([options]) => options.command === 'bun run test:unit')).toHaveLength(2);
    });

    it('blocks a timed-out automatic gate immediately instead of running it three times', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      const realRunShell = shellRunner.runShell;
      const execute = vi.spyOn(shellRunner, 'runShell').mockImplementation(async options => (
        options.command === 'npm run test'
          ? { ok: false, timedOut: true, exitCode: 130, stdout: '', stderr: 'Timed out', cwd: options.cwd, command: options.command }
          : realRunShell(options)
      ));
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'touch changed.js' }))
        .mockResolvedValueOnce(mockStopStream('Implemented the change.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });
      expect(execute.mock.calls.filter(([options]) => options.command === 'npm run test')).toHaveLength(1);
      expect(llm.create).toHaveBeenCalledTimes(2);
      const events = parseSse(res.chunks);
      expect(events.find(event => event.type === 'error')).toEqual({
        type: 'error',
        code: 'verification_failed',
        error: 'I could not finish checking the result because `npm run test` timed out. The work is saved; details are in the activity log.',
      });
      expect(events.find(event => event.type === 'error').error).not.toContain('Timed out');
      expect(events.at(-1)).toMatchObject({ type: 'done', finish_reason: 'verification_failed' });
    });

    it('does not reuse a printed test command or a command whose failure is masked', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'touch changed.js' }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'echo "npm run test"' }))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { cwd: workspaceRoot, command: 'npm run test || true' }))
        .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
        .mockResolvedValueOnce(mockStopStream('Completed with real verification.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });
      const gate = parseSse(res.chunks).find(event => event.type === 'tool_call' && event.name === 'autonomous_qa_gate');
      expect(gate.label).toBe('Run completion checks');
      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('undefined\n1\n');
    });

    it('actually runs detected tests before completing a normal coding turn', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch changed.js', cwd: workspaceRoot }))
        .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
        .mockResolvedValueOnce(mockStopStream('Completed; npm run test passed.'));

      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });

      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('1\n');
      const result = parseSse(res.chunks).find(event => event.type === 'tool_result' && event.name === 'autonomous_qa_gate');
      expect(JSON.parse(result.result)).toMatchObject({ ok: true, exitCode: 0 });
      expect(llm.create.mock.calls.at(-1)[0].messages.some(message =>
        message.role === 'user' && /Completion verification PASSED/.test(message.content)
      )).toBe(true);
    });

    it('rechecks after failed QA is repaired instead of trusting a second DONE', async () => {
      llm.supportsTools = true;
      seedCompletionTests('broken');
      llm.create
        .mockResolvedValueOnce(mockStopStream('DONE: implemented'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: "printf fixed > changed.js", cwd: workspaceRoot }))
        .mockResolvedValueOnce(mockStopStream('DONE: repaired'))
        .mockResolvedValueOnce(mockStopStream('DONE: npm run test passed after repair'));

      const res = await app.invoke('POST', '/api/chat', {
        body: {
          messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test',
          autonomousMode: true, taskCwd: workspaceRoot, qa: { command: 'npm run test' },
        },
      });

      const results = parseSse(res.chunks).filter(event => event.type === 'tool_result' && event.name === 'autonomous_qa_gate');
      expect(results.map(event => JSON.parse(event.result).ok)).toEqual([false, true]);
      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('1\n1\n');
      expect(parseSse(res.chunks).find(event => event.type === 'task_result')).toMatchObject({
        status: 'DONE', content: 'DONE: npm run test passed after repair', verification: { ok: true },
      });
    });

    it('invalidates a passing check when the agent edits again', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch changed.js', cwd: workspaceRoot }))
        .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch another.js', cwd: workspaceRoot }))
        .mockResolvedValueOnce(mockStopStream('Implemented the follow-up.'))
        .mockResolvedValueOnce(mockStopStream('Completed after tests passed again.'));

      await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });

      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('1\n1\n');
      expect(llm.create).toHaveBeenCalledTimes(5);
    });

    it('blocks repeated failing checks even when the agent keeps claiming DONE', async () => {
      seedCompletionTests('broken');
      llm.create.mockImplementation(async () => mockStopStream('DONE: implemented'));
      const res = await app.invoke('POST', '/api/chat', {
        body: {
          messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test',
          autonomousMode: true, taskCwd: workspaceRoot, qa: { command: 'npm run test' },
        },
      });

      expect(llm.create).toHaveBeenCalledTimes(3);
      expect(fs.readFileSync(path.join(workspaceRoot, 'verification-runs.txt'), 'utf8')).toBe('1\n1\n1\n');
      expect(parseSse(res.chunks).find(event => event.type === 'task_result').status).toBe('BLOCKED');
      expect(parseSse(res.chunks).at(-1)).toMatchObject({ type: 'done', finish_reason: 'verification_failed' });
    });

    it('does not run checks during a conversational turn or bypass disabled shell access', async () => {
      seedCompletionTests();
      llm.create.mockImplementation(async () => mockStopStream('Hello.'));
      await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'hello' }], clientContext: 'test' },
      });
      expect(fs.existsSync(path.join(workspaceRoot, 'verification-runs.txt'))).toBe(false);

      llm.create.mockImplementation(async () => mockStopStream('DONE: implemented'));
      const res = await app.invoke('POST', '/api/chat', {
        body: {
          messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test',
          autonomousMode: true, taskCwd: workspaceRoot, shellEnabled: false,
        },
      });
      expect(fs.existsSync(path.join(workspaceRoot, 'verification-runs.txt'))).toBe(false);
      expect(parseSse(res.chunks).find(event => event.type === 'task_result')).toMatchObject({
        status: 'BLOCKED', content: expect.stringContaining('Shell access is disabled'),
      });
    });

    it('blocks completion when code changes have no successful validation', async () => {
      llm.supportsTools = true;
      write(path.join(workspaceRoot, 'changed.js'), 'const changed = true;\n');
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch changed.js', cwd: workspaceRoot }))
        .mockImplementation(async () => mockStopStream('Implemented the change.'));
      const res = await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'fix the code' }], clientContext: 'test' },
      });
      expect(llm.create).toHaveBeenCalledTimes(4);
      expect(parseSse(res.chunks).find(event => event.type === 'task_result').status).toBe('BLOCKED');
      expect(parseSse(res.chunks).at(-1)).toMatchObject({ type: 'done', finish_reason: 'verification_missing' });
    });

    it('does not auto-run project tests for a documentation-only file edit', async () => {
      llm.supportsTools = true;
      seedCompletionTests();
      llm.create
        .mockResolvedValueOnce(mockToolCallStream('fauna_write_file', { path: path.join(workspaceRoot, 'README.md'), content: '# Docs\n' }))
        .mockResolvedValueOnce(mockStopStream('Documentation saved.'));
      await app.invoke('POST', '/api/chat', {
        body: { messages: [{ role: 'user', content: 'save this documentation' }], clientContext: 'test' },
      });
      expect(fs.readFileSync(path.join(workspaceRoot, 'README.md'), 'utf8')).toBe('# Docs\n');
      expect(fs.existsSync(path.join(workspaceRoot, 'verification-runs.txt'))).toBe(false);
    });

  });

  it('does not count a failed mutation command as an actual fix', async () => {
    llm.supportsTools = true;
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'touch /missing-fauna-parent/changed.txt', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Implemented the change.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: the mutation command failed.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix the sidebar' }], clientContext: 'test' },
    });

    expect(llm.create).toHaveBeenCalledTimes(3);
    const thirdCallMessages = llm.create.mock.calls[2][0].messages;
    expect(thirdCallMessages.some(message =>
      message.role === 'user' && /Make the smallest safe edit NOW/.test(message.content)
    )).toBe(true);
    expect(thirdCallMessages.some(message =>
      message.role === 'user' && /you have not validated it/.test(message.content)
    )).toBe(false);
    expect(parseSse(res.chunks).some(event =>
      event.type === 'tool_activity_result' && event.name === 'fauna_shell_exec' && event.status === 'failed'
    )).toBe(true);
  });

  it('requires validation after a heredoc script may have rewritten files', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'node --check changed.js' } }));
    write(path.join(workspaceRoot, 'changed.js'), 'const changed = true;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', {
        command: "python3 - <<'EOF'\nprint('rewrite')\nEOF",
        cwd: workspaceRoot,
      }))
      .mockResolvedValueOnce(mockStopStream('The patch landed.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Done after validation.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'apply the proper fix' }], clientContext: 'test' },
    });

    expect(llm.create.mock.calls.length, JSON.stringify(parseSse(res.chunks))).toBe(4);
    expect(llm.create.mock.calls[2][0].messages.some(message =>
      message.role === 'user' && /made a concrete change, but you have not validated it/.test(message.content)
    )).toBe(true);
  });

  it('rejects visible UI success claims without post-edit browser evidence', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'node --check catalog.js' } }));
    write(path.join(workspaceRoot, 'catalog.js'), 'export const count = 9;\n');
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: "printf 'export const count = 52;\\n' > catalog.js", cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('The catalog update is implemented.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('Storybook is live. HMR should now show 52 components. Open http://127.0.0.1:6006 to confirm.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: browser runtime verification is unavailable in this test.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix the incomplete Storybook component catalog' }], clientContext: 'test' },
    });

    expect(llm.create).toHaveBeenCalledTimes(5);
    const finalCallMessages = llm.create.mock.calls[4][0].messages;
    expect(finalCallMessages.some(message =>
      message.role === 'user' && /UI changes REQUIRE live ad-hoc/.test(message.content)
    )).toBe(true);
    expect(parseSse(res.chunks).some(event =>
      event.type === 'content' && /BLOCKED: browser runtime verification/.test(event.content)
    )).toBe(true);
  });

  it('does not count a failed browser inspection as runtime evidence', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'node --check catalog.js' } }));
    write(path.join(workspaceRoot, 'catalog.js'), 'export const count = 9;\n');
    const customMcp = {
      getTools: vi.fn(async () => [{
        type: 'function',
        function: { name: 'browser_snapshot', description: 'Inspect the browser', parameters: { type: 'object', properties: {} } },
      }]),
      getStatus: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ ok: false, error: 'No matching browser tab' })),
    };
    app = makeFakeApp();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: "printf 'export const count = 52;\\n' > catalog.js", cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('The catalog update is implemented.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockToolCallStream('browser_snapshot', {}))
      .mockResolvedValueOnce(mockStopStream('The catalog now shows 52 components.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: the browser tab could not be inspected.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix and verify the Storybook UI catalog in the browser' }], clientContext: 'test' },
    });

    expect(llm.create).toHaveBeenCalledTimes(6);
    expect(customMcp.callTool).toHaveBeenCalledWith('browser_snapshot', {});
    expect(parseSse(res.chunks).some(event =>
      event.type === 'tool_activity_result' && event.name === 'browser_snapshot' && event.status === 'failed'
    )).toBe(true);
    expect(llm.create.mock.calls[5][0].messages.some(message =>
      message.role === 'user' && /UI changes REQUIRE live ad-hoc/.test(message.content)
    )).toBe(true);
  });

  it('rejects a visible UI claim backed only by a successful external snapshot', async () => {
    llm.supportsTools = true;
    write(path.join(workspaceRoot, 'package.json'), JSON.stringify({ scripts: { build: 'node --check catalog.js' } }));
    write(path.join(workspaceRoot, 'catalog.js'), 'export const count = 9;\n');
    const customMcp = {
      getTools: vi.fn(async () => [{
        type: 'function',
        function: { name: 'browser_snapshot', description: 'Inspect the browser', parameters: { type: 'object', properties: {} } },
      }]),
      getStatus: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ ok: true, text: 'Catalog heading; 52 unique component cards' })),
    };
    app = makeFakeApp();
    registerChatRoute(app, { ...makeDeps(workspaceRoot), customMcp });
    llm.create
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: "printf 'export const count = 52;\\n' > catalog.js", cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockStopStream('The catalog update is implemented.'))
      .mockResolvedValueOnce(mockToolCallStream('fauna_shell_exec', { command: 'npm run build', cwd: workspaceRoot }))
      .mockResolvedValueOnce(mockToolCallStream('browser_snapshot', {}))
      .mockResolvedValueOnce(mockStopStream('The catalog now shows 52 unique component cards.'))
      .mockResolvedValueOnce(mockStopStream('BLOCKED: native browser verification is unavailable.'));

    const res = await app.invoke('POST', '/api/chat', {
      body: { messages: [{ role: 'user', content: 'fix and verify the Storybook UI catalog in the browser' }], clientContext: 'test' },
    });

    expect(llm.create).toHaveBeenCalledTimes(6);
    expect(parseSse(res.chunks).some(event =>
      event.type === 'content' && /52 unique component cards/.test(event.content)
    )).toBe(false);
    expect(parseSse(res.chunks)).toContainEqual(expect.objectContaining({
      type: 'content', content: 'BLOCKED: native browser verification is unavailable.',
    }));
    expect(llm.create.mock.calls.some(call => call[0].messages.some(message =>
      message.role === 'user' && /UI changes REQUIRE live ad-hoc/.test(message.content)
    ))).toBe(true);
  });
});