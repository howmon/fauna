import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTelegramBridge } from '../server/lib/telegram-bridge.js';
import * as nativeFetch from '../server/copilot/native-https-fetch.js';
import { TelegramConversationError } from '../server/lib/telegram-conversation.js';

describe('Telegram desktop task bridge', () => {
  let dir, bridge, tasks, records, batches, sent, fetchImpl, listener, sequence;
  const message = (id, text, user = 7, type = 'private') => ({
    update_id: id, message: { from: { id: user }, chat: { id: user, type }, text },
  });
  const tick = () => vi.advanceTimersByTimeAsync(100);
  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-telegram-'));
    records = new Map(); batches = []; sent = []; sequence = 0;
    tasks = {
      createTask: vi.fn(opts => {
        const task = { ...opts, id: `task-${++sequence}`, status: 'pending' };
        records.set(task.id, task); return task;
      }),
      getTask: vi.fn(id => records.get(id)),
      updateTask: vi.fn((id, patch) => Object.assign(records.get(id), patch)),
      isTaskRunning: vi.fn(id => records.get(id)?.status === 'running'),
      runTask: vi.fn(async id => { records.get(id).status = 'running'; }),
      stopTask: vi.fn(id => {
        records.get(id).status = 'failed';
        listener({ taskId: id, event: 'failed' });
      }),
      steerTask: vi.fn(() => true),
      subscribe: vi.fn((_id, callback) => { listener = callback; return vi.fn(); }),
    };
    fetchImpl = vi.fn(async (url, options) => {
      const method = url.split('/').at(-1);
      const body = JSON.parse(options.body);
      if (method === 'sendMessage') sent.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true, result: method === 'getMe'
        ? { id: 123, username: 'fauna_test', is_bot: true }
        : method === 'getUpdates' ? batches.shift() || [] : {} }) };
    });
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, getToken: () => '123:fake_test_token' });
  });
  afterEach(async () => {
    await bridge.stop();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  function enable(permissions) {
    bridge.configure({ enabled: true, allowedUserIds: ['7', '8'], permissions });
  }
  it('is off and deny-by-default until an explicit allowlist is configured', async () => {
    expect(bridge.status().enabled).toBe(false);
    await expect(bridge.start()).rejects.toThrow('Enable Telegram');
    expect(() => bridge.configure({ enabled: true, allowedUserIds: [] })).toThrow('At least one');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('stops on a competing-poller conflict instead of repeatedly fighting another instance', async () => {
    const secondDir = path.join(dir, 'second-instance');
    fs.mkdirSync(secondDir);
    const conflictFetch = vi.fn(async (url, options) => url.endsWith('/getUpdates')
      ? { ok: false, status: 409, json: async () => ({ ok: false, error_code: 409, description: 'Conflict: other getUpdates request' }) }
      : fetchImpl(url, options));
    const second = createTelegramBridge({ configDir: secondDir, tasks, fetchImpl: conflictFetch, getToken: () => '123:fake_test_token' });
    enable();
    second.configure({ enabled: true, allowedUserIds: ['7'] });
    try {
      await bridge.start();
      await second.start(); await tick();
      expect(second.status()).toMatchObject({ enabled: true, running: false, bot: null });
      expect(second.status().error).toContain('Another Fauna instance or a webhook');
      expect(bridge.status().running).toBe(true);
      await vi.advanceTimersByTimeAsync(30000);
      expect(conflictFetch.mock.calls.filter(([url]) => url.endsWith('/getUpdates'))).toHaveLength(1);
      expect(tasks.stopTask).not.toHaveBeenCalled();
      expect(JSON.parse(fs.readFileSync(path.join(secondDir, 'telegram.json'))).enabled).toBe(true);
    } finally { await second.stop(); }
  });
  it('lists the sender’s saved conversations and passes explicit resume selections to the conversation service', async () => {
    const conversations = { listConversations: vi.fn(async () => 'Saved: Planning'), reply: vi.fn(async () => 'Opened Planning') };
    bridge = createTelegramBridge({ configDir: dir, tasks, conversations, fetchImpl, getToken: () => '123:fake_test_token' });
    enable();
    batches.push([message(1, '/chats'), message(2, '/resume Planning')]);
    await bridge.start();
    await vi.waitFor(() => expect(conversations.reply).toHaveBeenCalled());
    expect(conversations.listConversations).toHaveBeenCalledOnce();
    expect(conversations.reply).toHaveBeenCalledWith(expect.objectContaining({ userId: '7', conversationName: 'Planning' }));
    expect(sent.some(item => item.text === 'Saved: Planning')).toBe(true);
  });
  it('renders paginated inline choices and rejects replayed, stale and foreign-user taps', async () => {
    const labels = Array.from({ length: 10 }, (_, i) => `Project ${i + 1}`);
    const conversations = {
      listProjects(session, save) { session.pending = { candidates: labels }; save(); return 'Choose a project:\n1. Project 1'; },
      selectionOptions: session => session.pending ? labels : [],
      reply: vi.fn(async ({ text, session, saveSession }) => { session.pending = null; saveSession(); return `Picked ${text}`; }),
    };
    bridge = createTelegramBridge({ configDir: dir, tasks, conversations, fetchImpl, getToken: () => '123:fake_test_token' });
    enable();
    batches.push([message(1, '/projects')]);
    await bridge.start(); await tick();
    const prompt = sent.find(item => item.reply_markup);
    expect(prompt.text).not.toContain('1. Project');
    expect(prompt.reply_markup.inline_keyboard[0][0].text).toBe('Project 1');
    const next = prompt.reply_markup.inline_keyboard.flat().find(button => button.text === 'Next');
    await bridge.stop();
    bridge = createTelegramBridge({ configDir: dir, tasks, conversations, fetchImpl, getToken: () => '123:fake_test_token' });
    await bridge.start();
    const tap = (id, data, user = 7) => ({ update_id: id, callback_query: {
      id: `callback-${id}`, from: { id: user }, data,
      message: { message_id: 40, chat: { id: user, type: 'private' } },
    } });
    batches.push([tap(2, next.callback_data)]);
    await tick();
    const edit = fetchImpl.mock.calls.find(([url]) => url.endsWith('/editMessageReplyMarkup'));
    const secondPage = JSON.parse(edit[1].body).reply_markup;
    expect(secondPage.inline_keyboard[0][0].text).toBe('Project 9');
    const pick = secondPage.inline_keyboard[0][0].callback_data;
    expect(Buffer.byteLength(pick)).toBeLessThanOrEqual(64);
    batches.push([tap(3, pick, 8), tap(4, pick), tap(5, pick)]);
    await tick(); await tick();
    expect(conversations.reply).toHaveBeenCalledOnce();
    expect(conversations.reply).toHaveBeenCalledWith(expect.objectContaining({ text: '9', userId: '7' }));
    expect(sent.filter(item => item.text.includes('expired'))).toHaveLength(2);
    const polls = fetchImpl.mock.calls.filter(([url]) => url.endsWith('/getUpdates'));
    expect(JSON.parse(polls[0][1].body).allowed_updates).toContain('callback_query');
  });
  it('cancels a choice without invoking AI or treating the button as a permission grant', async () => {
    const conversations = {
      listConversations: async (session, save) => { session.pending = { kind: 'conversation', candidates: ['one'] }; save(); return 'Saved chats'; },
      selectionOptions: session => session.pending ? ['Planning'] : [],
      reply: vi.fn(),
    };
    bridge = createTelegramBridge({ configDir: dir, tasks, conversations, fetchImpl, getToken: () => '123:fake_test_token' });
    enable();
    batches.push([message(1, '/chats')]);
    await bridge.start(); await tick();
    const cancel = sent.find(item => item.reply_markup).reply_markup.inline_keyboard.flat().find(button => button.text === 'Cancel choice');
    batches.push([{ update_id: 2, callback_query: { id: 'cancel', from: { id: 7 }, data: cancel.callback_data,
      message: { message_id: 30, chat: { id: 7, type: 'private' } } } }]);
    await tick();
    expect(conversations.reply).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram-state.json'))).sessions['7'].pending).toBeNull();
    expect(sent.some(item => item.text.includes('Choice cancelled'))).toBe(true);
    expect(bridge.status().permissions.files).toBe(false);
  });
  it('reports progress and drops queued follow-ups after a reply times out', async () => {
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    const conversations = { reply: vi.fn(({ signal, onProgress }) => {
      onProgress('Running the requested check');
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }) };
    bridge = createTelegramBridge({ configDir: dir, tasks, conversations, fetchImpl, getToken: () => '123:fake_test_token' });
    enable();
    batches.push([message(1, 'Run a check'), message(2, 'Why is it slow?')]);
    await bridge.start(); await tick();
    await vi.advanceTimersByTimeAsync(300100);
    expect(conversations.reply).toHaveBeenCalledOnce();
    expect(sent.some(item => item.text.includes('Still working: Running the requested check'))).toBe(true);
    expect(sent.some(item => item.text.includes('Queued follow-ups were cancelled'))).toBe(true);
  });
  it('uploads only explicitly requested files to the authorized private chat after a separate grant', async () => {
    const file = path.join(os.tmpdir(), path.basename(dir) + '-report.pdf');
    fs.writeFileSync(file, 'Fixture document');
    const uploads = [];
    const original = fetchImpl.getMockImplementation();
    fetchImpl.mockImplementation(async (url, options) => {
      if (url.endsWith('/sendDocument')) {
        uploads.push(options);
        return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
      }
      return original(url, options);
    });
    try {
      enable();
      batches.push([message(1, `/send ${file}`)]);
      await bridge.start(); await tick();
      expect(uploads).toHaveLength(0);
      expect(sent.some(item => item.text.includes('Allow requested file attachments'))).toBe(true);
      await bridge.stop();
      enable({ files: true });
      batches.push([message(2, `/send ${file}`), message(3, `/send ${file}`, 9)]);
      await bridge.start();
      await vi.waitFor(() => expect(uploads).toHaveLength(1));
      expect(Buffer.isBuffer(uploads[0].body)).toBe(true);
      expect(uploads[0].body.toString()).toContain('name="chat_id"\r\n\r\n7');
      expect(uploads[0].body.toString()).toContain('Fixture document');
    } finally { fs.unlinkSync(file); }
  });
  it('does not retry an upload whose delivery cannot be confirmed', async () => {
    const file = path.join(os.tmpdir(), path.basename(dir) + '-uncertain.pdf');
    fs.writeFileSync(file, 'Fixture document');
    const original = fetchImpl.getMockImplementation();
    let uploads = 0;
    fetchImpl.mockImplementation(async (url, options) => {
      if (url.endsWith('/sendDocument')) { uploads++; throw new Error('Fixture transport failure'); }
      return original(url, options);
    });
    try {
      enable({ files: true });
      batches.push([message(1, `/send ${file}`)]);
      await bridge.start();
      await vi.waitFor(() => expect(sent.some(item => item.text.includes('could not confirm file delivery'))).toBe(true));
      expect(uploads).toBe(1);
      expect(sent.every(item => !item.text.startsWith('Sent '))).toBe(true);
    } finally { fs.unlinkSync(file); }
  });
  it('ignores unauthorized users, groups, edits, bots and commands addressed to other bots', async () => {
    enable();
    batches.push([
      message(1, '/new forbidden', 9), message(2, '/new group', 7, 'group'),
      { update_id: 3, edited_message: message(0, '/new edit').message },
      { ...message(4, '/new bot'), message: { ...message(0, '/new bot').message, from: { id: 7, is_bot: true } } },
      message(5, '/new@other_bot no'),
    ]);
    await bridge.start(); await tick();
    expect(tasks.createTask).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it('starts a desktop-owned task once, with shell and browser off, and persists ownership/offsets', async () => {
    enable();
    batches.push([message(1, '/new research this'), message(1, '/new research this')]);
    await bridge.start(); await tick();
    expect(tasks.createTask).toHaveBeenCalledTimes(1);
    expect(tasks.createTask.mock.calls[0][0]).toMatchObject({
      permissions: { shell: false, browser: false, figma: false }, schedule: { type: 'manual' },
    });
    expect(tasks.runTask).toHaveBeenCalledWith('task-1', { trigger: 'telegram' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram-state.json')))).toMatchObject({
      offset: 2, bindings: { 'task-1': { userId: '7', chatId: '7' } },
    });
    await bridge.stop();
    expect(tasks.stopTask).not.toHaveBeenCalled();
    await bridge.start(); await tick();
    expect(tasks.createTask).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(bridge.status())).not.toContain('fake_test_token');
  });
  it('enforces ownership for status/stop/steer and limits each user to one running task', async () => {
    enable({ shell: true, browser: true });
    batches.push([message(1, '/new first'), message(2, '/new second'), message(3, '/stop task-1', 8),
      message(4, '/status task-1', 8), message(5, '/steer task-1 private', 8),
      message(6, '/steer task-1 focus'), message(7, '/stop task-1')]);
    await bridge.start(); await tick();
    expect(tasks.createTask).toHaveBeenCalledTimes(1);
    expect(tasks.createTask.mock.calls[0][0].permissions).toMatchObject({ shell: true, browser: true });
    expect(tasks.stopTask).toHaveBeenCalledTimes(1);
    expect(tasks.steerTask).toHaveBeenCalledWith('task-1', 'focus');
    expect(tasks.steerTask).toHaveBeenCalledTimes(1);
    expect(sent.filter(m => String(m.chat_id) === '8').every(m => m.text.includes('not found'))).toBe(true);
    expect(sent.some(m => m.text.includes('already have a running'))).toBe(true);
  });
  it('delivers bounded plain-text results and suppresses repeated terminal events', async () => {
    enable();
    batches.push([message(1, '/new summarize')]);
    await bridge.start(); await tick();
    Object.assign(records.get('task-1'), { status: 'completed', result: { summary: '<b>AI output</b>' + '😀'.repeat(11000) } });
    listener({ taskId: 'task-1', event: 'completed' });
    await tick();
    const count = sent.length;
    listener({ taskId: 'task-1', event: 'completed' }); await tick();
    expect(sent).toHaveLength(count);
    expect(sent.some(m => m.text.includes('AI task completed'))).toBe(true);
    expect(sent.some(m => m.text.includes('Truncated'))).toBe(true);
    expect(sent.every(m => m.text.length <= 3600 && !m.parse_mode)).toBe(true);
  });
  it('recovers pending completion notifications after a restart', async () => {
    enable();
    batches.push([message(1, '/new task')]);
    await bridge.start(); await tick(); await bridge.stop();
    Object.assign(records.get('task-1'), { status: 'completed', result: { summary: 'Finished while disconnected' } });
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, getToken: () => '123:fake_test_token' });
    await bridge.start(); await tick();
    expect(sent.some(m => m.text.includes('Finished while disconnected'))).toBe(true);
  });
  it('notifies for naturally started desktop tasks without stealing another Telegram user ownership', async () => {
    enable();
    records.set('desktop-task', { id: 'desktop-task', title: 'Natural task', status: 'running' });
    await bridge.start();
    expect(bridge.trackTask('desktop-task', '7')).toBe(true);
    expect(bridge.trackTask('desktop-task', '8')).toBe(false);
    expect(() => bridge.trackTask('desktop-task', '9')).toThrow('not authorized');
    Object.assign(records.get('desktop-task'), { status: 'completed', result: { summary: 'Verified result' } });
    listener({ taskId: 'desktop-task', event: 'completed' });
    await tick();
    expect(sent.some(message => message.chat_id === '7' && message.text.includes('AI task completed: Natural task'))).toBe(true);
    const count = sent.length;
    listener({ taskId: 'desktop-task', event: 'completed' }); await tick();
    expect(sent).toHaveLength(count);
  });
  it('notifies completion after a pause and again for a new run, but not duplicate events', async () => {
    enable();
    records.set('repeat', { id: 'repeat', title: 'Repeat', status: 'running' });
    await bridge.start();
    bridge.trackTask('repeat', '7');
    records.get('repeat').status = 'paused';
    listener({ taskId: 'repeat', event: 'paused' }); await tick();
    records.get('repeat').status = 'completed';
    listener({ taskId: 'repeat', event: 'completed' }); await tick();
    listener({ taskId: 'repeat', event: 'completed' }); await tick();
    expect(sent.filter(message => message.text.includes('AI task completed'))).toHaveLength(1);
    records.get('repeat').status = 'running';
    listener({ taskId: 'repeat', event: 'started' }); await tick();
    records.get('repeat').status = 'completed';
    listener({ taskId: 'repeat', event: 'completed' }); await tick();
    expect(sent.filter(message => message.text.includes('AI task completed'))).toHaveLength(2);
  });
  it('reports transport errors without leaking bot tokens and can stop/restart polling', async () => {
    enable();
    fetchImpl.mockRejectedValueOnce(new Error('secret URL https://api.telegram.org/bot123:fake_test_token/getMe'));
    await expect(bridge.start()).rejects.toThrow('Telegram network request failed');
    expect(JSON.stringify(bridge.status())).not.toContain('fake_test_token');
    await bridge.start(); await tick();
    const count = fetchImpl.mock.calls.length;
    await bridge.stop(); await vi.advanceTimersByTimeAsync(60000);
    expect(fetchImpl).toHaveBeenCalledTimes(count);
    await bridge.start(); await tick();
    expect(bridge.status().running).toBe(true);
  });
  it('uses the runtime-aware transport when safe mode disables WebAssembly after bridge creation', async () => {
    enable();
    const runtime = vi.spyOn(nativeFetch, 'runtimeFetch').mockImplementation(fetchImpl);
    const staleFetch = vi.fn(async () => { throw new Error('Cannot read properties of undefined (reading Module)'); });
    vi.stubGlobal('fetch', staleFetch);
    bridge = createTelegramBridge({ configDir: dir, tasks, getToken: () => '123:fake_test_token' });
    vi.stubGlobal('WebAssembly', undefined);
    await bridge.start(); await tick();
    expect(runtime).toHaveBeenCalled();
    expect(staleFetch).not.toHaveBeenCalled();
    expect(bridge.status().running).toBe(true);
  });
  it.each([
    ['ENOTFOUND', 'DNS settings'],
    ['UND_ERR_CONNECT_TIMEOUT', 'timed out'],
    ['ECONNREFUSED', 'Cannot connect'],
    ['CERT_HAS_EXPIRED', 'certificate could not be verified'],
  ])('reports actionable %s errors without leaking transport URLs', async (code, explanation) => {
    enable();
    const failure = new Error('Request failed: https://api.telegram.org/bot123:fake_test_token/getMe');
    failure.cause = { code, message: failure.message };
    fetchImpl.mockRejectedValueOnce(failure);
    await expect(bridge.start()).rejects.toThrow(explanation);
    expect(JSON.stringify(bridge.status())).not.toContain('fake_test_token');
  });
  it('explains rejected tokens without forwarding the Telegram response body', async () => {
    enable();
    fetchImpl.mockResolvedValueOnce({
      ok: false, status: 401, json: async () => ({ ok: false, description: 'secret fake_test_token' }),
    });
    await expect(bridge.start()).rejects.toThrow('Check the token from @BotFather');
    expect(JSON.stringify(bridge.status())).not.toContain('fake_test_token');
  });
  it('honors Telegram retry-after when a notification is rate limited', async () => {
    enable();
    const original = fetchImpl.getMockImplementation();
    let attempts = 0;
    fetchImpl.mockImplementation(async (url, options) => {
      if (url.endsWith('/sendMessage') && ++attempts === 1) {
        return { ok: false, status: 429, json: async () => ({ ok: false, parameters: { retry_after: 2 } }) };
      }
      return original(url, options);
    });
    batches.push([message(1, '/help')]);
    await bridge.start();
    await vi.advanceTimersByTimeAsync(1999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempts).toBe(2);
  });
  it('does not delay stop commands while a reply is waiting on Telegram', async () => {
    enable();
    const original = fetchImpl.getMockImplementation();
    fetchImpl.mockImplementation(async (url, options) => {
      if (url.endsWith('/sendMessage')) {
        return { ok: false, status: 429, json: async () => ({ ok: false, parameters: { retry_after: 60 } }) };
      }
      return original(url, options);
    });
    batches.push([message(1, '/new task'), message(2, '/stop task-1')]);
    await bridge.start(); await tick();
    expect(tasks.stopTask).toHaveBeenCalledWith('task-1');
    await bridge.stop();
    expect(bridge.status().running).toBe(false);
  });
  it('does not adopt old bot task bindings when a different bot is configured', async () => {
    enable(); batches.push([message(1, '/new first bot task')]);
    await bridge.start(); await tick(); await bridge.stop();
    const original = fetchImpl.getMockImplementation();
    fetchImpl.mockImplementation(async (url, options) => url.endsWith('/getMe')
      ? { ok: true, status: 200, json: async () => ({ ok: true, result: { id: 456, username: 'second_bot', is_bot: true } }) }
      : original(url, options));
    batches.push([message(2, '/stop task-1')]);
    await bridge.start(); await tick();
    expect(tasks.stopTask).not.toHaveBeenCalled();
    expect(sent.at(-1).text).toContain('not found');
  });
  it('aborts an in-flight long poll on stop instead of leaking a network request', async () => {
    enable();
    const original = fetchImpl.getMockImplementation();
    let aborted = false;
    fetchImpl.mockImplementation((url, options) => {
      if (!url.endsWith('/getUpdates')) return original(url, options);
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
      });
    });
    await bridge.start();
    await bridge.stop();
    expect(aborted).toBe(true);
    const count = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(fetchImpl).toHaveBeenCalledTimes(count);
  });
  it('serializes a user’s natural messages while other users can reply independently', async () => {
    let finish;
    const first = new Promise(resolve => { finish = resolve; });
    const conversations = {
      reply: vi.fn(async ({ text, session, saveSession }) => {
        if (text === 'First') await first;
        session.projectId ||= text === 'Other user' ? 'other' : 'alpha';
        saveSession();
        return text + ' reply';
      }),
    };
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    enable(); batches.push([message(1, 'First'), message(2, 'Follow-up'), message(3, 'Other user', 8)]);
    await bridge.start(); await tick();
    expect(conversations.reply.mock.calls.map(([params]) => params.text)).toEqual(['First', 'Other user']);
    expect(sent.some(item => item.text === 'Other user reply')).toBe(true);
    finish('done'); await tick();
    expect(conversations.reply.mock.calls.map(([params]) => params.text)).toEqual(['First', 'Other user', 'Follow-up']);
    expect(conversations.reply.mock.calls.at(-1)[0].session.projectId).toBe('alpha');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram-state.json'))).sessions).toMatchObject({
      7: { projectId: 'alpha' }, 8: { projectId: 'other' },
    });
    expect(tasks.createTask).not.toHaveBeenCalled();
  });
  it('cancels a natural reply and queued follow-ups without blocking stop or the next conversation', async () => {
    const conversations = {
      reply: vi.fn(({ text, signal }) => text === 'Long question'
        ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        : Promise.resolve('New reply')),
    };
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    enable(); batches.push([message(1, 'Long question'), message(2, 'Queued follow-up')]);
    await bridge.start(); await tick();
    expect(conversations.reply).toHaveBeenCalledTimes(1);
    batches.push([message(3, 'stop')]); await tick();
    expect(conversations.reply.mock.calls[0][0].signal.aborted).toBe(true);
    expect(sent.some(item => item.text.includes('Stop requested for your reply'))).toBe(true);
    expect(conversations.reply).toHaveBeenCalledTimes(1);
    batches.push([message(4, 'New question')]); await tick();
    expect(sent.some(item => item.text === 'New reply')).toBe(true);
  });
  it('restores bot-only project context after restart and inherits it for explicit tasks', async () => {
    const conversations = {
      reply: vi.fn(async ({ session, saveSession }) => { session.projectId = 'alpha'; saveSession(); return 'Alpha state'; }),
    };
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    enable(); batches.push([message(1, 'How is Alpha?'), message(2, '/new Fix login')]);
    await bridge.start(); await tick();
    expect(tasks.createTask.mock.calls[0][0].projectId).toBe('alpha');
    await bridge.stop();
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    batches.push([message(3, 'What is blocked?')]);
    await bridge.start(); await tick();
    expect(conversations.reply.mock.calls.at(-1)[0].session.projectId).toBe('alpha');
    expect(conversations.reply.mock.calls.at(-1)[0].ownedTasks[0].id).toBe('task-1');
  });
  it('does not send revoked, group, bot, or other-user messages to the conversational AI', async () => {
    const conversations = { reply: vi.fn(async () => 'reply') };
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    enable(); batches.push([message(1, 'Private question', 9), message(2, 'Group question', 7, 'group'),
      { ...message(3, 'Bot question'), message: { ...message(0, 'Bot question').message, from: { id: 7, is_bot: true } } }]);
    await bridge.start(); await tick();
    expect(conversations.reply).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
  it('keeps a failed turn’s error delivery ahead of the next reply', async () => {
    let deliver;
    const blocked = new Promise(resolve => { deliver = resolve; });
    const original = fetchImpl.getMockImplementation();
    fetchImpl.mockImplementation(async (url, options) => {
      if (url.endsWith('/sendMessage') && JSON.parse(options.body).text === 'Project choice failed') await blocked;
      return original(url, options);
    });
    const conversations = { reply: vi.fn(async ({ text }) => {
      if (text === 'First') throw new TelegramConversationError('Project choice failed');
      return 'Next reply';
    }) };
    bridge = createTelegramBridge({ configDir: dir, tasks, fetchImpl, conversations, getToken: () => '123:fake_test_token' });
    enable(); batches.push([message(1, 'First'), message(2, 'Next')]);
    await bridge.start(); await tick();
    expect(conversations.reply).toHaveBeenCalledTimes(1);
    deliver(); await tick();
    expect(sent.map(item => item.text)).toEqual(['Project choice failed', 'Next reply']);
  });
});
