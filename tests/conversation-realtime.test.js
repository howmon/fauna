import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { createConversationStore } from '../server/lib/conversation-store.js';
import { registerConversationRoutes } from '../server/routes/conversations.js';

vi.mock('../server/lib/sync-engine.js', () => ({ enqueueChange: vi.fn() }));

describe('shared conversation realtime updates', () => {
  it('backfills active live runs on connection without persisting partial text', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-live-conversation-'));
    const req = new EventEmitter(), chunks = [];
    try {
      const store = createConversationStore({ configDir: dir });
      await store.put('telegram-live', { messages: [{ role: 'user', content: 'Implement' }] });
      store.publishRun('telegram-live', { runId: 'telegram-run', status: 'running', content: 'Working draft' });
      const routes = new Map(), app = {};
      for (const method of ['get', 'post', 'put', 'delete']) app[method] = (route, handler) => routes.set(`${method} ${route}`, handler);
      registerConversationRoutes(app, { fs, path, configDir: dir, conversationStore: store });
      req.headers = { origin: 'http://127.0.0.1:3737' };
      const headers = {};
      routes.get('get /api/conversations/stream')(req, { setHeader: (key, value) => { headers[key] = value; }, write: value => chunks.push(value) });
      const ready = JSON.parse(chunks[0].slice(6));
      expect(ready.activeRuns[0]).toMatchObject({ id: 'telegram-live', run: { status: 'running', content: 'Working draft' } });
      expect(headers['Access-Control-Allow-Origin']).toBe(req.headers.origin);
      expect((await store.get('telegram-live')).messages).toEqual([{ role: 'user', content: 'Implement' }]);
      store.publishRun('telegram-live', { runId: 'telegram-run', status: 'failed', error: 'Stopped' });
      expect(JSON.parse(chunks.at(-1).slice(6))).toMatchObject({ type: 'run', run: { status: 'failed', error: 'Stopped' } });
      expect(store.getActiveRuns()).toEqual([]);
    } finally {
      req.emit('close');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows parallel remote runs, keeps other chats independent, and restores final state and reconnects', async () => {
    const one = { id: 'one', messages: [{ role: 'user', content: 'Implement' }] };
    const two = { id: 'two', messages: [] };
    const state = { currentId: 'one', conversations: [one, two] };
    let source;
    class EventSource { constructor() { source = this; } }
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({
      id: 'one', updatedAt: 100, messages: [...one.messages, { role: 'assistant', content: 'Verified final reply' }],
    }) }));
    const context = vm.createContext({
      window: { EventSource }, EventSource, state, fetch,
      getConv: id => state.conversations.find(conv => conv.id === id),
      saveConversations: vi.fn(), renderConvList: vi.fn(), purgeConvDom: vi.fn(), loadConversation: vi.fn(),
      setBusy: vi.fn(), ensureStreamingPlaceholder: vi.fn(),
      document: { getElementById: () => ({}) }, setTimeout, clearTimeout,
    });
    const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
    vm.runInContext(app.slice(app.indexOf('function _convTranscriptSig'), app.indexOf('// When the OS suspends')), context);
    context._hydrateChangedServerConvs = vi.fn();
    context._startConversationRealtimeSync();
    const push = (id, revision, run) => source.onmessage({ data: JSON.stringify({ type: 'run', id, revision, run }) });
    push('one', 1, { runId: 'run-one', status: 'running', content: 'Live draft' });
    expect(one).toMatchObject({ _streaming: true, _activeRunId: 'run-one' });
    expect(one.messages).toHaveLength(1);
    expect(context.ensureStreamingPlaceholder).toHaveBeenCalledWith(one);
    expect(context.setBusy).toHaveBeenLastCalledWith(true);
    state.currentId = 'two';
    push('two', 2, { runId: 'run-two', status: 'running', content: 'Another project' });
    push('one', 3, { runId: 'run-one', status: 'completed' });
    await vi.waitFor(() => expect(one.messages.at(-1).content).toBe('Verified final reply'));
    expect(one._streaming).toBe(false);
    expect(two._streaming).toBe(true);
    expect(state.currentId).toBe('two');
    expect(context.setBusy).toHaveBeenLastCalledWith(true);
    push('one', 1, { runId: 'run-one', status: 'running', content: 'Stale replay' });
    expect(one._streaming).toBe(false);
    source.onmessage({ data: JSON.stringify({ type: 'ready', activeRuns: [] }) });
    expect(two._streaming).toBe(false);
    expect(two._activeRunId).toBeNull();
    expect(context.setBusy).toHaveBeenLastCalledWith(false);
  });

  it('sends remote cancellation without unlocking the conversation before the run terminates', async () => {
    const conv = { id: 'one', _streaming: true, _activeRunId: 'telegram-run', _remoteRun: { status: 'running' } };
    const fetch = vi.fn(async () => ({ ok: true }));
    const context = vm.createContext({
      state: { currentId: 'one' }, getConv: () => conv, fetch,
      ensureStreamingPlaceholder: vi.fn(), setBusy: vi.fn(), showToast: vi.fn(),
    });
    const chat = fs.readFileSync(new URL('../public/js/chat.js', import.meta.url), 'utf8');
    const start = chat.indexOf('function stopGeneration()');
    vm.runInContext(chat.slice(start, chat.indexOf('\n}', start) + 2), context);
    context.stopGeneration();
    expect(fetch.mock.calls[0][0]).toBe('/api/conversations/one/stop');
    expect(JSON.parse(fetch.mock.calls[0][1].body).runId).toBe('telegram-run');
    expect(conv._streaming).toBe(true);
    expect(conv._activeRunId).toBe('telegram-run');
    expect(context.setBusy).toHaveBeenLastCalledWith(true);
  });
  it('scopes desktop stop requests to the current run in the selected conversation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-remote-stop-'));
    try {
      const store = createConversationStore({ configDir: dir });
      const first = vi.fn(), second = vi.fn();
      store.publishRun('one', { runId: 'run-one', status: 'running' }, first);
      store.publishRun('two', { runId: 'run-two', status: 'running' }, second);
      const routes = new Map(), app = {};
      for (const method of ['get', 'post', 'put', 'delete']) app[method] = (route, handler) => routes.set(`${method} ${route}`, handler);
      registerConversationRoutes(app, { fs, path, configDir: dir, conversationStore: store });
      const res = { status: vi.fn(function() { return this; }), json: vi.fn() };
      const stop = routes.get('post /api/conversations/:id/stop');
      stop({ params: { id: 'one' }, body: { runId: 'run-two' } }, res);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
      stop({ params: { id: 'one' }, body: { runId: 'run-one' } }, res);
      expect(first).toHaveBeenCalledOnce();
      expect(second).not.toHaveBeenCalled();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('updates one live assistant placeholder instead of appending duplicates or persisting draft text', () => {
    const elements = [];
    const inner = {
      querySelectorAll: selector => selector.includes('data-streaming-live') ? elements : [],
      appendChild: element => elements.push(element),
    };
    const conv = { id: 'one', _streaming: true, messages: [],
      _remoteRun: { content: 'Draft', label: 'Running tests' } };
    const renderMarkdown = vi.fn(text => '<p>' + text + '</p>');
    const context = vm.createContext({
      getConvInner: () => inner, renderMarkdown, escHtml: text => text,
      createMessageEl: () => {
        const body = {};
        return { dataset: {}, body, querySelector: () => body };
      },
    });
    const source = fs.readFileSync(new URL('../public/js/conversations.js', import.meta.url), 'utf8');
    vm.runInContext(source.slice(source.indexOf('function ensureStreamingPlaceholder'),
      source.indexOf('var CONVERSATION_HISTORY_PAGE_SIZE')), context);
    context.ensureStreamingPlaceholder(conv);
    conv._remoteRun.content = 'Draft continued';
    context.ensureStreamingPlaceholder(conv);
    expect(elements).toHaveLength(1);
    expect(elements[0].body.innerHTML).toContain('<p>Draft continued</p>');
    expect(elements[0].body.innerHTML).toContain('Running tests');
    expect(conv.messages).toEqual([]);
  });
  it('does not overwrite a new desktop turn with a delayed remote completion refresh', async () => {
    const conv = { id: 'one', messages: [{ role: 'user', content: 'Earlier request' }] };
    const state = { currentId: 'one', conversations: [conv] };
    let finish;
    const context = vm.createContext({
      window: {}, state, getConv: () => conv,
      fetch: () => new Promise(resolve => { finish = resolve; }),
      saveConversations: vi.fn(), renderConvList: vi.fn(), purgeConvDom: vi.fn(), loadConversation: vi.fn(),
      setBusy: vi.fn(), ensureStreamingPlaceholder: vi.fn(),
      document: { getElementById: () => ({}) }, setTimeout, clearTimeout,
    });
    const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
    vm.runInContext(app.slice(app.indexOf('function _convTranscriptSig'), app.indexOf('// When the OS suspends')), context);
    context._applyRemoteConversationRun({ id: 'one', revision: 1, run: { status: 'completed', runId: 'old-run' } });
    conv._streaming = true;
    conv.messages.push({ role: 'user', content: 'New desktop request' });
    finish({ ok: true, json: async () => ({ id: 'one', updatedAt: 200, messages: [{ role: 'assistant', content: 'Old completion' }] }) });
    await new Promise(resolve => setImmediate(resolve));
    await context._hydrateServerConvs([{ id: 'one', updatedAt: 300, messages: [{ role: 'assistant', content: 'Old snapshot' }] }]);
    expect(conv.messages.at(-1).content).toBe('New desktop request');
    expect(conv._streaming).toBe(true);
    expect(context.purgeConvDom).not.toHaveBeenCalled();
  });

  it.each(['single', 'split-only'])('pushes persisted direct writes and HTTP saves once in %s mode', async mode => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-conversation-events-'));
    const req = new EventEmitter(), chunks = [];
    try {
      const store = createConversationStore({ configDir: dir, mode });
      const routes = new Map(), app = {};
      for (const method of ['get', 'post', 'put', 'delete']) app[method] = (route, handler) => routes.set(`${method} ${route}`, handler);
      registerConversationRoutes(app, { fs, path, configDir: dir, conversationStore: store });
      req.headers = {};
      routes.get('get /api/conversations/stream')(req, { setHeader() {}, write: value => chunks.push(value) });
      const conversation = await store.put('telegram-thread', {
        source: 'telegram', title: 'Telegram - Project', messages: [{ role: 'user', content: 'Status?' }],
      });
      expect(await store.get(conversation.id)).toMatchObject({ messages: conversation.messages });
      await routes.get('put /api/conversations/:id')({
        params: { id: conversation.id }, body: { messages: [...conversation.messages, { role: 'assistant', content: 'Complete.' }] },
      }, { json() {}, status() { return this; } });
      await expect(store.put(conversation.id, { messages: [{ content: 'x'.repeat(5 * 1024 * 1024 + 1) }] })).rejects.toThrow('exceeds');
      await store.del(conversation.id);
      const events = chunks.map(chunk => JSON.parse(chunk.slice(6)));
      expect(events.map(event => event.type)).toEqual(['ready', 'upsert', 'upsert', 'delete']);
      expect(events[2].conversation.messages.at(-1).content).toBe('Complete.');
    } finally {
      req.emit('close');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('retains updates for different Telegram threads and backfills on reconnect without switching desktop chat', async () => {
    vi.useFakeTimers();
    try {
      const desktop = { id: 'desktop', title: 'Desktop', messages: [{ role: 'user', content: 'My chat' }] };
      const state = { currentId: desktop.id, conversations: [desktop] };
      let source;
      class EventSource {
        constructor() { source = this; }
      }
      const context = vm.createContext({
        window: { EventSource }, EventSource, state,
        getConv: id => state.conversations.find(conversation => conversation.id === id),
        saveConversations: vi.fn(), renderConvList: vi.fn(),
        purgeConvDom: vi.fn(), loadConversation: vi.fn(),
        document: { getElementById: () => ({}) },
        setTimeout, clearTimeout,
      });
      const app = fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8');
      vm.runInContext(app.slice(app.indexOf('function _convTranscriptSig'), app.indexOf('// When the OS suspends')), context);
      context._hydrateChangedServerConvs = vi.fn();
      context._startConversationRealtimeSync();
      source.onmessage({ data: JSON.stringify({ type: 'ready' }) });
      expect(context._hydrateChangedServerConvs).toHaveBeenCalledTimes(1);
      const push = (id, content) => source.onmessage({ data: JSON.stringify({
        type: 'upsert', conversation: { id, title: 'Telegram - ' + id, updatedAt: 100, messages: [{ role: 'assistant', content }] },
      }) });
      push('one', 'Earlier');
      push('two', 'Other project');
      push('one', 'Finished');
      await vi.advanceTimersByTimeAsync(120);
      expect(state.conversations.find(conversation => conversation.id === 'one').messages[0].content).toBe('Finished');
      expect(state.conversations.find(conversation => conversation.id === 'two').messages[0].content).toBe('Other project');
      expect(state.currentId).toBe('desktop');
      expect(context.loadConversation).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
});
