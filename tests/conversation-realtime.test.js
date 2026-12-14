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
