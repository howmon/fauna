import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTelegramChatClient, createTelegramConversationService, formatTelegramText, resolveTelegramConversationPermissions } from '../server/lib/telegram-conversation.js';
import { createConversationStore } from '../server/lib/conversation-store.js';
import * as nativeFetch from '../server/copilot/native-https-fetch.js';
import { browserWebEvidence } from '../lib/web-evidence.js';

describe('Telegram conversation permission inheritance', () => {
  it.each([undefined, false, 'true'])('retains separate grants without literal opt-in: %s', inheritConversation => {
    const grants = { inheritConversation, shell: false, browser: true };
    expect(resolveTelegramConversationPermissions({ agentName: 'agent' }, [
      { name: 'agent', permissions: { shell: true, browser: false } },
    ], grants)).toEqual({ permissions: grants });
  });
  it('uses desktop chat defaults only with opt-in, and respects explicit conversation restrictions', () => {
    expect(resolveTelegramConversationPermissions({ config: { permissions: { browser: false } } }, [], {
      inheritConversation: true, shell: false, browser: true, management: false, files: false,
    })).toEqual({ permissions: { inheritConversation: true, shell: true, browser: false, figma: false, management: false, files: false } });
  });
  it('never expands an agent denial using conversation or separate Telegram grants', () => {
    expect(resolveTelegramConversationPermissions({ agentName: 'agent', config: { permissions: { shell: true, browser: false } } }, [
      { name: 'agent', permissions: { shell: false, browser: true, figma: false } },
      { name: 'other', permissions: { shell: true, browser: true, figma: true } },
    ], { inheritConversation: true, shell: true, browser: true })).toMatchObject({
      permissions: { shell: false, browser: false, figma: false },
    });
  });
  it('fails explicitly for missing agents or malformed permission profiles', () => {
    expect(() => resolveTelegramConversationPermissions({ agentName: 'missing' }, [], { inheritConversation: true })).toThrow('no longer installed');
    expect(() => resolveTelegramConversationPermissions({ agentName: 'bad' }, [
      { name: 'bad', permissions: [] },
    ], { inheritConversation: true })).toThrow('invalid permissions');
    expect(() => resolveTelegramConversationPermissions({ config: { permissions: false } }, [], { inheritConversation: true })).toThrow('invalid permissions');
  });
});

describe('Telegram project conversations', () => {
  let dir, store, chat, service, session, list, saveSession;
  const signal = () => new AbortController().signal;
  function reply(text, options = {}) {
    return service.reply({ text, session, saveSession, signal: signal(), permissions: { shell: false, browser: false }, ...options });
  }
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-telegram-chat-'));
    store = createConversationStore({ configDir: dir, mode: 'split-only' });
    list = [
      { id: 'a', name: 'Alpha', description: 'First project', rootPath: '/projects/alpha', backlog: [{ id: 'card-a', title: 'Fix login', status: 'blocked' }] },
      { id: 'b', name: 'Alpha Mobile', description: 'Second project', backlog: [] },
    ];
    session = { projectId: null, conversations: {} };
    saveSession = vi.fn();
    chat = vi.fn(async params => params.noTools ? JSON.stringify({ action: 'stay', projectId: null, candidates: [] }) : 'Here is the answer.');
    service = createTelegramConversationService({
      projects: { getAllProjects: () => list, getProject: id => list.find(project => project.id === id) },
      store, chat,
    });
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

  it('answers general questions without requiring a project or starting a task', async () => {
    expect(await reply('How are you?')).toBe('Here is the answer.');
    const params = chat.mock.calls.at(-1)[0];
    expect(params).toMatchObject({ projectId: null, shellEnabled: false, browserEnabled: false });
    expect(params.systemPrompt).toContain('No project is selected');
    expect(params).not.toHaveProperty('autonomousMode');
    expect((await store.get(session.conversations.general)).messages).toEqual([
      { role: 'user', content: 'How are you?' }, { role: 'assistant', content: 'Here is the answer.' },
    ]);
  });
  it('retains source observations across replies instead of mistaking an output folder for a source folder', async () => {
    session.conversations.general = 'book-thread';
    const observations = [
      { label: 'Searched for files', activity: { kind: 'search', toolName: 'fauna_file_search', scope: '/projects/book' },
        status: 'completed', paths: ['/projects/book/manuscript.md'], resultSummary: '1 files found' },
      { label: 'Read manuscript', activity: { kind: 'read', toolName: 'fauna_read_file', path: 'manuscript.md' },
        status: 'completed', paths: ['/projects/book/manuscript.md'], resultSummary: '120 lines' },
    ];
    await store.put('book-thread', { title: 'Book', messages: [
      { role: 'user', content: 'Create chapter audio from the manuscript.' },
      { role: 'assistant', content: 'Found the source.', activity: observations },
    ] });
    await reply('Use downloads folder');
    const request = chat.mock.calls.at(-1)[0];
    expect(request.autonomousMode).toBe(true);
    expect(request.messages[1].content).toContain('TOOL ACTIVITY OBSERVATIONS');
    expect(request.messages[1].content).toContain('/projects/book/manuscript.md');
    expect(JSON.parse(chat.mock.calls[0][0].messages[0].content).recentMessages[1].observations).toContain('/projects/book/manuscript.md');
    expect((await store.get('book-thread')).messages[1].content).toBe('Found the source.');
  });
  it('delivers every generated audio output by its observed path rather than returning local player links', async () => {
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}').mockImplementationOnce(async params => {
      for (const chapter of [1, 2]) {
        params.onActivity({ type: 'tool_call', callId: `audio-${chapter}`, name: 'fauna_speak' });
        params.onActivity({ type: 'tool_activity_result', callId: `audio-${chapter}`, name: 'fauna_speak', status: 'completed',
          summary: 'Audio generated', artifacts: [{ kind: 'audio', path: `/cache/chapter${chapter}.mp3` }] });
      }
      return 'Generated two chapters. /api/kokoro-audio/chapter1.mp3';
    });
    const deliverFile = vi.fn(async file => path.basename(file));
    const result = await reply('Create audio for both chapters and attach them here', { permissions: { files: true }, deliverFile });
    expect(deliverFile.mock.calls.map(([file]) => file)).toEqual(['/cache/chapter1.mp3', '/cache/chapter2.mp3']);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(result).toContain('Sent chapter2.mp3 as a Telegram attachment.');
    const saved = await store.get(session.activeConversationId);
    expect(saved.telegramPendingDelivery).toBeNull();
    expect(saved.messages.at(-1).activity.filter(entry => entry.label === 'Telegram attachment')).toHaveLength(2);
  });
  it('carries an explicit attachment request through missing-input and output-folder follow-ups, but not a new topic', async () => {
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}').mockImplementationOnce(async params => {
      params.onActivity({ type: 'requires_user_action', action: { kind: 'model-input', prompt: 'Which voice?' } });
      return 'Which voice?';
    });
    const deliverFile = vi.fn(async () => 'chapter1.mp3');
    expect(await reply('Create chapter audio and attach it here', { permissions: { files: true }, deliverFile })).toBe('Which voice?');
    expect(deliverFile).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce('{"action":"stay"}').mockImplementationOnce(async params => {
      params.onActivity({ type: 'tool_activity_result', callId: 'audio', name: 'fauna_speak', status: 'completed',
        artifacts: [{ kind: 'audio', path: '/cache/chapter1.mp3' }] });
      return 'Created Chapter 1.';
    });
    await reply('Use downloads folder', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledExactlyOnceWith('/cache/chapter1.mp3');
    expect(chat.mock.calls.at(-1)[0].autonomousMode).toBe(true);
    await store.put(session.activeConversationId, { telegramPendingDelivery: 'Create chapter audio and attach it here' });
    await reply('Explain how DNS works', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledTimes(1);
    expect((await store.get(session.activeConversationId)).telegramPendingDelivery).toBeNull();
  });
  it('uses only the selected agent profile and forwards its trusted context without widening separate grants', async () => {
    const profile = { shell: true, browser: true, figma: true, fileRead: ['/selected-project'], network: ['example.test'] };
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat,
      getAgents: async () => [
        { name: 'selected', permissions: profile },
        { name: 'other', permissions: { fileRead: ['/OTHER_PRIVATE_PROFILE'] } },
      ] });
    await reply('Hello');
    await store.put(session.activeConversationId, { agentName: 'selected', config: { permissions: { browser: false } } });
    chat.mockClear();
    await reply('Explain this component', { permissions: {
      inheritConversation: true, shell: false, browser: false, files: false, management: false,
    } });
    const request = chat.mock.calls.at(-1)[0];
    expect(request).toMatchObject({ agentName: 'selected', shellEnabled: true, browserEnabled: false, useFigmaMCP: true, agentPermissions: profile });
    expect(request.telegramContext).toMatchObject({ agentPermissions: profile, permissions: {
      inheritConversation: true, shell: true, browser: false, figma: true, files: false, management: false,
    } });
    expect(JSON.stringify(chat.mock.calls)).not.toContain('OTHER_PRIVATE_PROFILE');
    expect(request.agentPermissions).not.toBe(profile);
  });
  it('streams live work without persisting partial replies and keeps the run active through verification', async () => {
    let finish;
    const events = [];
    store.subscribe(event => { if (event.type === 'run') events.push(event); });
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onStream({ type: 'run_started', runId: params.runId });
      params.onStream({ type: 'content', content: 'Implementing the requested change.' });
      params.onActivity({ type: 'tool_call', callId: 'build', name: 'fauna_shell_exec', label: 'Running tests' });
      params.onStream({ type: 'done' });
      return await new Promise(resolve => { finish = resolve; });
    });
    const pending = reply('Implement the requested feature', { permissions: { shell: true, browser: false } });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const active = store.getActiveRuns()[0];
    expect(active.run).toMatchObject({ status: 'running', content: 'Implementing the requested change.', label: 'Running tests' });
    expect((await store.get(active.id)).messages).toEqual([{ role: 'user', content: 'Implement the requested feature' }]);
    expect(chat.mock.calls.at(-1)[0]).toMatchObject({ autonomousMode: true, shellEnabled: true, browserEnabled: false });
    finish('Implemented and verified.');
    await pending;
    expect(store.getActiveRuns()).toEqual([]);
    expect(events.at(-1).run.status).toBe('completed');
    expect((await store.get(active.id)).messages.at(-1).content).toBe('Implemented and verified.');
  });
  it('clears live state after errors and honors an explicit conversational autonomous opt-out', async () => {
    await reply('Hello');
    await store.put(session.activeConversationId, { config: { autonomousMode: false } });
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      expect(params.autonomousMode).toBe(false);
      throw new Error('Execution blocked');
    });
    const events = [];
    store.subscribe(event => { if (event.type === 'run') events.push(event); });
    await expect(reply('Implement the feature')).rejects.toThrow('Execution blocked');
    expect(store.getActiveRuns()).toEqual([]);
    expect(events.at(-1).run).toMatchObject({ status: 'failed', error: 'Execution blocked' });
  });
  it('can stop context preparation from the desktop before a native model run exists', async () => {
    await reply('Hello');
    await store.put(session.activeConversationId, { messages: Array.from({ length: 60 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'Earlier message ' + i,
    })) });
    let preparing = false;
    chat.mockImplementation(async (params, signal) => {
      const input = JSON.parse(params.messages[0].content);
      if (!Array.isArray(input.messages)) return '{"action":"stay"}';
      preparing = true;
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true });
      });
    });
    const events = [];
    store.subscribe(event => { if (event.type === 'run') events.push(event); });
    const result = reply('Implement the requested change').catch(error => error);
    await vi.waitFor(() => expect(preparing).toBe(true));
    const active = store.getActiveRuns()[0];
    expect(store.cancelRun(active.id, active.run.runId)).toBe(true);
    expect(await result).toBeInstanceOf(Error);
    expect(events.at(-1).run.status).toBe('cancelled');
    expect(store.getActiveRuns()).toEqual([]);
  });
  it('abandons a stale project clarification when the user asks an unrelated general question', async () => {
    session.pending = { text: 'Send the old picture', candidates: ['a', 'b'] };
    chat.mockResolvedValueOnce('{"action":"clarify","candidates":[]}');
    await reply('Check the weather in Kirkland using browser', { permissions: { browser: true } }).catch(error => {
      expect(error.message).toContain('Live web research could not be verified');
    });
    expect(session.pending).toBeNull();
    const routing = JSON.parse(chat.mock.calls[0][0].messages[0].content);
    expect(routing.pendingQuestion).toBeNull();
    expect(chat.mock.calls[1][0].messages.at(-1).content).toBe('Check the weather in Kirkland using browser');
    expect(session.projectId).toBeNull();
  });
  it('does not send an old attachment when the user changes to running a named project', async () => {
    session.pending = { kind: 'file', text: 'Send an old picture', candidates: [{ name: 'Old.jpg', path: '/tmp/Old.jpg' }] };
    chat.mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/Old.jpg"}')
      .mockResolvedValueOnce('The project ran. Output: /tmp/Alpha.md')
      .mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/Alpha.md"}');
    const deliverFile = vi.fn(async () => 'Alpha.md');
    await reply('Run the Alpha project and send an md file it printed', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledExactlyOnceWith('/tmp/Alpha.md');
    expect(chat.mock.calls[1][0].projectId).toBe('a');
    expect(session.pending).toBeNull();
  });
  it.each(['Skip attachment for now', 'Approved', 'I am making the request now'])('does not infer delivery from an old request for: %s', async text => {
    session.pending = { text: 'Send the old picture', candidates: ['a', 'b'] };
    chat.mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/Old.jpg"}');
    const deliverFile = vi.fn();
    await reply(text, { permissions: { files: true }, deliverFile });
    expect(deliverFile).not.toHaveBeenCalled();
    expect(chat.mock.calls.at(-1)[0].messages.at(-1).content).toBe(text);
  });
  it('actually selects the requested installed agent when opening a quick chat instead of just claiming success', async () => {
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat,
      getAgents: async () => [{ name: 'coworker', displayName: 'Coworker' }] });
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":null,"title":"Cowork"}');
    await reply('Can you enable the cowork agent in a quick chat');
    expect(chat.mock.calls.at(-1)[0].agentName).toBe('coworker');
    expect((await store.get(session.activeConversationId)).agentName).toBe('coworker');
  });
  it('exposes ordinary agent decisions as tappable choices and scopes the selected answer to the same conversation', async () => {
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onActivity({ type: 'requires_user_action', action: { kind: 'agent-decision', toolName: 'fauna_ask_user_decision',
        title: 'Choose a format', prompt: 'Which format do you prefer?', options: [
          { label: 'PDF', response: 'Use PDF for the report.' }, { label: 'Word', response: 'Use Word for the report.' },
        ] } });
      return 'Waiting for your choice.';
    });
    await reply('Prepare my report');
    expect(await service.selectionOptions(session)).toEqual(['PDF', 'Word']);
    const id = session.activeConversationId;
    chat.mockResolvedValueOnce('Word selected.');
    await reply('2');
    expect(chat.mock.calls.at(-1)[0].conversationId).toBe(id);
    expect(chat.mock.calls.at(-1)[0].messages.at(-1).content).toBe('Use Word for the report.');
    expect(session.pending).toBeNull();
  });
  it('does not expose authentication or desktop permission decisions as Telegram buttons', async () => {
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onActivity({ type: 'requires_user_action', action: { kind: 'device-code-auth', toolName: 'other',
        title: 'Sign in', prompt: 'Authenticate', options: [{ label: 'Grant', response: 'Grant all' }, { label: 'No', response: 'No' }] } });
      return 'Continue on the desktop.';
    });
    await reply('Check my mail');
    expect(await service.selectionOptions(session)).toEqual([]);
  });
  it('carries an explicit create-and-send request through an agent decision without sending an earlier attachment', async () => {
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}')
      .mockImplementationOnce(async params => {
        params.onActivity({ type: 'requires_user_action', action: { kind: 'agent-decision', toolName: 'fauna_ask_user_decision',
          title: 'Choose a format', prompt: 'Which format?', options: [
            { label: 'PDF', response: 'Create a PDF report.' }, { label: 'Word', response: 'Create a Word report.' },
          ] } });
        return 'Please choose.';
      });
    const deliverFile = vi.fn(async () => 'new-report.pdf');
    await reply('Create a report and send it here', { permissions: { files: true }, deliverFile });
    expect(deliverFile).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce('Created /tmp/new-report.pdf')
      .mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/new-report.pdf"}');
    await reply('1', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledExactlyOnceWith('/tmp/new-report.pdf');
  });
  it('refuses an older conversation attachment as the output of new work', async () => {
    await reply('Some earlier work');
    await store.put(session.activeConversationId, { messages: [
      { role: 'user', content: 'Send /tmp/old.pdf' }, { role: 'assistant', content: 'Sent /tmp/old.pdf' },
    ] });
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}').mockResolvedValueOnce('New work completed but no output path.')
      .mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/old.pdf"}');
    const deliverFile = vi.fn();
    await expect(reply('Create a new report and send it', { permissions: { files: true }, deliverFile })).rejects.toThrow('exact file path');
    expect(deliverFile).not.toHaveBeenCalled();
  });
  it('finds a requested Downloads picture without shell access and remembers its confirmed attachment path', async () => {
    const filePath = '/tmp/Zenith_Abey.jpg';
    const findFiles = vi.fn(async () => [{ name: 'Zenith_Abey.jpg', path: filePath }]);
    const deliverFile = vi.fn(async () => 'Zenith_Abey.jpg');
    chat.mockResolvedValueOnce('{"action":"find_file","fileFolder":"Downloads","fileQuery":"Zenith Abey"}');
    expect(await reply('I have a picture in the download folder about Zenith Abey. Send it here.', {
      permissions: { shell: false, files: true }, findFiles, deliverFile,
    })).toBe('Sent Zenith_Abey.jpg as a Telegram attachment.');
    expect(findFiles).toHaveBeenCalledWith({ folder: path.join(os.homedir(), 'Downloads'), query: 'zenith abey' });
    expect(deliverFile).toHaveBeenCalledWith(filePath);
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'send_file', filePath }));
    await reply('Send it again', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledTimes(2);
  });
  it('asks which matching file to send and preserves that choice across a session restart', async () => {
    const findFiles = vi.fn(async () => [
      { name: 'Zenith Abey.png', path: '/tmp/first.png' }, { name: 'Zenith Abey.jpg', path: '/tmp/second.jpg' },
    ]);
    const deliverFile = vi.fn(async () => 'Zenith Abey.jpg');
    chat.mockResolvedValueOnce('{"action":"find_file","fileFolder":"Downloads","fileQuery":"Zenith Abey"}');
    expect(await reply('Send the Zenith Abey picture in Downloads.', { permissions: { files: true }, findFiles, deliverFile })).toContain('Which file');
    expect(deliverFile).not.toHaveBeenCalled();
    session = JSON.parse(JSON.stringify(session));
    const calls = chat.mock.calls.length;
    await reply('2', { permissions: { files: true }, deliverFile });
    expect(deliverFile).toHaveBeenCalledWith('/tmp/second.jpg');
    expect(chat.mock.calls.length).toBe(calls);
    expect((await store.get(session.conversations.general)).messages[0].content).toBe('Send the Zenith Abey picture in Downloads.');
  });
  it('refuses invented folders or filename terms and does not search without the file grant', async () => {
    const findFiles = vi.fn(), deliverFile = vi.fn();
    chat.mockResolvedValueOnce('{"action":"find_file","fileFolder":"Downloads","fileQuery":"Zenith"}');
    await expect(reply('Send the Zenith picture in Downloads.', { findFiles, deliverFile })).rejects.toThrow('Allow requested file attachments');
    for (const decision of [
      { action: 'find_file', fileFolder: '/tmp/unrequested', fileQuery: 'Zenith' },
      { action: 'find_file', fileFolder: 'constructor', fileQuery: 'Zenith' },
      { action: 'find_file', fileFolder: 'Downloads', fileQuery: 'unrequested' },
    ]) {
      chat.mockResolvedValueOnce(JSON.stringify(decision));
      await expect(reply('Send the Zenith picture in Downloads.', { permissions: { files: true }, findFiles, deliverFile })).rejects.toThrow('will not guess');
    }
    expect(findFiles).not.toHaveBeenCalled();
    expect(deliverFile).not.toHaveBeenCalled();
  });
  it('reopens either quick-chat thread after a restart without mixing their histories', async () => {
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":null,"title":"Travel notes"}').mockResolvedValueOnce('Travel decision: train.');
    await reply('Start a quick chat called Travel notes');
    const travel = session.conversations.general;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":null,"title":"Book notes"}').mockResolvedValueOnce('Book decision: fiction.');
    await reply('Start a quick chat called Book notes');
    const books = session.conversations.general;
    session = JSON.parse(JSON.stringify(session));
    store = createConversationStore({ configDir: dir, mode: 'split-only' });
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat });
    expect(await service.listConversations(session, saveSession)).toContain('Travel notes — Quick chat');
    const number = session.pending.candidates.indexOf(travel) + 1;
    const before = chat.mock.calls.length;
    expect(await reply(String(number))).toContain('Opened Travel notes');
    expect(chat.mock.calls.length).toBe(before);
    await reply('What did we decide?');
    const request = chat.mock.calls.at(-1)[0];
    expect(request.conversationId).toBe(travel);
    expect(JSON.stringify(request.messages)).toContain('Travel decision: train.');
    expect(JSON.stringify(request.messages)).not.toContain('Book decision: fiction.');
    expect(session.threadIds).toEqual(expect.arrayContaining([travel, books]));
    expect((await store.get(books)).messages).toHaveLength(2);
  });
  it('naturally resumes a named project thread without replacing its sibling conversation', async () => {
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"a","title":"Design"}').mockResolvedValueOnce('Design choice: blue.');
    await reply('Start a Design chat in Alpha');
    const design = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"a","title":"Testing"}');
    await reply('Start a Testing chat in Alpha');
    const testing = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"b","title":"Mobile"}');
    await reply('Start a Mobile chat in Alpha Mobile');
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'resume', conversationId: design }));
    expect(await reply('Back to Alpha Design, what did we choose?')).toContain('Resumed Design — Alpha');
    const request = chat.mock.calls.at(-1)[0];
    expect(request).toMatchObject({ conversationId: design, projectId: 'a', isolatedContext: true });
    expect(JSON.stringify(request.messages)).toContain('Design choice: blue.');
    expect(JSON.stringify(request.messages)).not.toContain('Start a Testing chat');
    expect(session.threadIds).toContain(testing);
    expect((await store.get(testing)).title).toBe('Testing');
  });
  it('clarifies ambiguous conversation names and resumes the original question in the chosen thread', async () => {
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"a","title":"Planning"}');
    await reply('Start Planning in Alpha');
    const alpha = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"b","title":"Planning"}');
    await reply('Start Planning in Alpha Mobile');
    const mobile = session.conversations.b;
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'clarify_chats', candidates: [alpha, mobile] }));
    expect(await reply('Continue Planning and recap our choices')).toContain('Which saved conversation');
    const number = session.pending.candidates.indexOf(alpha) + 1;
    session = JSON.parse(JSON.stringify(session));
    await reply(String(number));
    const request = chat.mock.calls.at(-1)[0];
    expect(request.conversationId).toBe(alpha);
    expect(request.messages.at(-1).content).toBe('Continue Planning and recap our choices');
  });
  it('never exposes or adopts another user’s conversation through the routing catalog', async () => {
    await reply('My own context');
    const other = { projectId: null, conversations: {} };
    await reply('PRIVATE OTHER USER CONTEXT', { session: other });
    const foreign = other.conversations.general;
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'resume', conversationId: foreign }));
    await expect(reply('Resume that other conversation')).rejects.toThrow('your saved Telegram catalog');
    const input = chat.mock.calls.at(-1)[0].messages[0].content;
    expect(input).not.toContain('PRIVATE OTHER USER CONTEXT');
    expect(input).not.toContain(foreign);
    expect(session.threadIds).not.toContain(foreign);
  });
  it('keeps more than thirty recent messages instead of silently dropping the early decisions', async () => {
    const messages = Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: index ? `Turn ${index}` : 'Use vanilla JavaScript, never React.' }));
    session.conversations.general = 'long-chat';
    await store.put('long-chat', { title: 'Long chat', messages });
    await reply('What constraints did I give you?');
    const request = chat.mock.calls.at(-1)[0];
    expect(request.messages).toHaveLength(41);
    expect(request.messages[0].content).toBe('Use vanilla JavaScript, never React.');
    expect(request.maxContextTurns).toBe(80);
  });
  it('persists incremental context notes for long threads and reloads them for routing and replies', async () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: index ? `Turn ${index}` : 'Use vanilla JavaScript, never React.' }));
    session.conversations.general = 'long-chat';
    await store.put('long-chat', { title: 'Long chat', messages });
    let summaries = 0;
    chat.mockImplementation(async params => {
      if (!params.noTools) return 'Plan preserved.';
      const input = JSON.parse(params.messages[0].content);
      if (Array.isArray(input.messages)) { summaries++; return 'User chose vanilla JavaScript and forbade React. Plan remains unfinished.'; }
      return '{"action":"stay"}';
    });
    await reply('Recap our constraints');
    expect(summaries).toBeGreaterThan(0);
    const stored = await store.get('long-chat');
    expect(stored.messages).toHaveLength(62);
    expect(stored.telegramSummarizedMessages).toBeGreaterThan(0);
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain('forbade React');
    const count = summaries;
    session = JSON.parse(JSON.stringify(session));
    store = createConversationStore({ configDir: dir, mode: 'split-only' });
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat });
    await reply('What is next?');
    expect(summaries).toBe(count);
    expect(JSON.parse(chat.mock.calls.at(-2)[0].messages[0].content).conversationSummary).toContain('forbade React');
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain('forbade React');
    expect((await store.get('long-chat')).messages).toHaveLength(64);
  });
  it('surfaces a failed context update without deleting history or fabricating a reply', async () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `Turn ${index}` }));
    session.conversations.general = 'long-chat';
    await store.put('long-chat', { title: 'Long chat', messages });
    chat.mockImplementation(async params => {
      if (params.noTools && Array.isArray(JSON.parse(params.messages[0].content).messages)) throw new Error('Context update failed');
      return '{"action":"stay"}';
    });
    await expect(reply('Keep going')).rejects.toThrow('Context update failed');
    expect((await store.get('long-chat')).messages).toEqual([...messages, { role: 'user', content: 'Keep going' }]);
  });
  it('summarizes oversized earlier output even in a short thread while retaining the full original', async () => {
    const output = 'Original choice: vanilla JavaScript.\n' + 'x'.repeat(50000) + '\nFile: /tmp/report.pdf';
    session.conversations.general = 'large-output';
    await store.put('large-output', { title: 'Large output', messages: [
      { role: 'user', content: 'Use vanilla JavaScript only.' }, { role: 'assistant', content: output },
    ] });
    chat.mockImplementation(async params => {
      if (!params.noTools) return 'Choice recalled.';
      const input = JSON.parse(params.messages[0].content);
      if (Array.isArray(input.messages)) return 'User chose vanilla JavaScript. Output file: /tmp/report.pdf.';
      return '{"action":"stay"}';
    });
    await reply('What did we choose and where is the file?');
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain('/tmp/report.pdf');
    expect(chat.mock.calls.at(-1)[0].messages).toHaveLength(1);
    expect((await store.get('large-output')).messages[1].content).toBe(output);
  });
  it('selects an installed chat agent, persists it for follow-ups, and can disable it without changing project defaults', async () => {
    const getAgents = async () => [{ name: 'coworker', displayName: 'Coworker' }];
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat, getAgents });
    chat.mockResolvedValueOnce('{"action":"agent","agentName":"coworker"}');
    expect(await reply('Enable the Coworker skill here and check unread mail')).toContain('Using agent coworker');
    expect(chat.mock.calls.at(-1)[0].agentName).toBe('coworker');
    expect((await store.get(session.conversations.general)).agentName).toBe('coworker');
    service = createTelegramConversationService({ projects: { getAllProjects: () => list }, store, chat, getAgents });
    await reply('What did you find?');
    expect(chat.mock.calls.at(-1)[0].agentName).toBe('coworker');
    chat.mockResolvedValueOnce('{"action":"agent","agentName":null}');
    expect(await reply('Disable this chat agent')).toContain('Disabled the agent');
    expect(chat.mock.calls.at(-1)[0].agentName).toBeNull();
    expect(session.projectId).toBeNull();
  });
  it('rejects invented agent names rather than treating them as installed or guessing a CLI', async () => {
    chat.mockResolvedValueOnce('{"action":"agent","agentName":"missing"}');
    await expect(reply('Enable Missing')).rejects.toThrow('installed agent');
    expect(await store.list()).toEqual([]);
  });
  it('sends an explicitly requested contextual file and records confirmation only after delivery', async () => {
    const filePath = '/tmp/finished-report.pdf';
    session.conversations.general = 'own-thread';
    await store.put('own-thread', { title: 'Report', messages: [{ role: 'assistant', content: `Created ${filePath}` }] });
    const deliverFile = vi.fn(async () => 'finished-report.pdf');
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'send_file', filePath }));
    expect(await reply('Send me the document you just finished', { permissions: { files: true }, deliverFile })).toContain('Sent finished-report.pdf');
    expect(deliverFile).toHaveBeenCalledExactlyOnceWith(filePath);
    expect((await store.get('own-thread')).messages.at(-1).content).toContain('Telegram attachment');
  });
  it('does not let routing invent a file path or grant file access', async () => {
    const deliverFile = vi.fn();
    chat.mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/unmentioned.pdf"}');
    await expect(reply('Send me the file', { permissions: { files: true }, deliverFile })).rejects.toThrow('exact file path');
    expect(deliverFile).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/report.pdf"}');
    await expect(reply('Send me /tmp/report.pdf', { deliverFile })).rejects.toThrow('Allow requested file attachments');
    expect(deliverFile).not.toHaveBeenCalled();
  });
  it('finishes a document before delivering it and preserves the finished reply if delivery fails', async () => {
    const deliverFile = vi.fn().mockRejectedValue(new Error('Upload failed'));
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}')
      .mockResolvedValueOnce('Created /tmp/report.pdf')
      .mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/report.pdf"}');
    await expect(reply('Create a report and send it to me here', { permissions: { files: true }, deliverFile })).rejects.toThrow('Upload failed');
    expect(deliverFile).toHaveBeenCalledExactlyOnceWith('/tmp/report.pdf');
    expect((await store.get(session.conversations.general)).messages.at(-1).content).toBe('Created /tmp/report.pdf');
  });
  it('records a finished-document attachment only after the upload succeeds', async () => {
    const deliverFile = vi.fn(async () => 'report.pdf');
    chat.mockResolvedValueOnce('{"action":"stay","sendAfterReply":true}')
      .mockResolvedValueOnce('Created /tmp/report.pdf')
      .mockResolvedValueOnce('{"action":"send_file","filePath":"/tmp/report.pdf"}');
    expect(await reply('Create a report and send it here', { permissions: { files: true }, deliverFile })).toContain('Sent report.pdf as a Telegram attachment');
    expect((await store.get(session.conversations.general)).messages.at(-1).content).toContain('Sent report.pdf');
  });
  it('requires browser permission for current news rather than answering from memory', async () => {
    await expect(reply('Can you check the news on CNN today')).rejects.toThrow('Enable Telegram browser access');
    expect(chat).toHaveBeenCalledTimes(1);
    expect((await store.get(session.conversations.general)).messages).toEqual([
      { role: 'user', content: 'Can you check the news on CNN today' },
    ]);
  });
  it('blocks fabricated current headlines after one research retry without storing either draft', async () => {
    chat.mockImplementation(async params => params.noTools ? '{"action":"stay"}' : 'Old unsupported headlines.');
    await expect(reply('Check CNN news today', { permissions: { browser: true } })).rejects.toThrow('No readable live page from cnn.com');
    expect(chat).toHaveBeenCalledTimes(3);
    expect((await store.get(session.conversations.general)).messages).toHaveLength(1);
  });
  it('does not treat a warning against fictional or placeholder content as permission to skip live research', async () => {
    chat.mockImplementation(async params => params.noTools ? '{"action":"stay"}' : 'Unsupported headlines.');
    await expect(reply('Check CNN news today, no fictional headlines or placeholder links', {
      permissions: { browser: true },
    })).rejects.toThrow('No readable live page from cnn.com');
    expect((await store.get(session.conversations.general)).messages).toHaveLength(1);
  });
  it('retries an ungrounded draft and saves only a cited answer backed by actual page extraction', async () => {
    let attempts = 0;
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      if (++attempts === 1) return 'Unsupported old headlines.';
      params.onActivity({
        type: 'tool_activity_result', callId: 'read-cnn', name: 'fauna_browser', status: 'completed',
        summary: 'Read CNN', webEvidence: browserWebEvidence({ action: 'extract' }, {
          ok: true, url: 'https://www.cnn.com/', text: 'Current CNN coverage retrieved by the fixture.',
        }),
      });
      return 'Retrieved CNN coverage: https://www.cnn.com/';
    });
    expect(await reply('Check CNN news today', { permissions: { browser: true } })).toBe('Retrieved CNN coverage: https://www.cnn.com/');
    const messages = (await store.get(session.conversations.general)).messages;
    expect(messages).toHaveLength(2);
    expect(messages.at(-1).content).not.toContain('Unsupported');
    expect(messages.at(-1).activity[0].resultSummary).toBe('Read CNN');
  });
  it('does not accept an unrelated page that merely links to the requested CNN source', async () => {
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onActivity({
        type: 'tool_activity_result', name: 'fauna_browser', status: 'completed',
        webEvidence: browserWebEvidence({ action: 'extract' }, {
          ok: true, url: 'https://search.test/', text: 'Link to CNN: https://www.cnn.com/',
        }),
      });
      return 'CNN news: https://www.cnn.com/';
    });
    await expect(reply('Check CNN today for the latest news', { permissions: { browser: true } })).rejects.toThrow('No readable live page from cnn.com');
  });
  it('rejects placeholder movie links even after browsing and leaves explicitly fictional demos alone', async () => {
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onActivity({
        type: 'tool_activity_result', name: 'fauna_browser', status: 'completed',
        webEvidence: browserWebEvidence({ action: 'extract' }, {
          ok: true, url: 'https://films.test/2026', text: 'Movie listing https://www.youtube.com/watch?v=sample_palace_intrigue',
        }),
      });
      return 'Palace Intrigue (2026): https://www.youtube.com/watch?v=sample_palace_intrigue';
    });
    await expect(reply('Make it 2026 movies', { permissions: { browser: true } })).rejects.toThrow('sample or placeholder links');
    expect((await store.get(session.conversations.general)).messages).toHaveLength(1);
    chat.mockImplementation(async params => params.noTools ? '{"action":"stay"}' : 'Fictional demo.');
    expect(await reply('Make a fictional movie playlist demo')).toBe('Fictional demo.');
  });
  it('rejects invented URLs not present in retrieved page results', async () => {
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay","requiresWeb":true}';
      params.onActivity({
        type: 'tool_activity_result', name: 'fauna_browser', status: 'completed',
        webEvidence: browserWebEvidence({ action: 'extract' }, {
          ok: true, url: 'https://films.test/', text: 'Official release listing.',
        }),
      });
      return 'Watch https://www.youtube.com/watch?v=invented123';
    });
    await expect(reply('What is out this week?', { permissions: { browser: true } })).rejects.toThrow('URLs that were not observed');
  });
  it('creates a named quick chat from a project without reusing old history or deleting either thread', async () => {
    await reply('Previous general question');
    const general = session.conversations.general;
    await reply('Alpha', { projectName: 'Alpha' });
    await reply('Previous project question');
    const alpha = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":null,"title":"Nollywood playlist"}');
    chat.mockImplementationOnce(async params => {
      params.onActivity({
        type: 'tool_activity_result', name: 'fauna_browser', status: 'completed',
        webEvidence: browserWebEvidence({ action: 'extract' }, {
          ok: true, url: 'https://films.test/', text: 'Nollywood movie listing.',
        }),
      });
      return 'Nollywood playlist: https://films.test/';
    });
    expect(await reply('Create a new quick chat for a Nollywood playlist', { permissions: { browser: true } })).toContain('Created a quick chat: Nollywood playlist.');
    expect(session.projectId).toBeNull();
    expect(session.conversations.general).not.toBe(general);
    expect(session.conversations.a).toBe(alpha);
    const params = chat.mock.calls.at(-1)[0];
    expect(params.messages).toEqual([{ role: 'user', content: 'Create a new quick chat for a Nollywood playlist' }]);
    expect(params.systemPrompt).toContain('already created a new conversation');
    const created = await store.get(session.conversations.general);
    expect(created).toMatchObject({ title: 'Nollywood playlist', projectId: null, source: 'telegram' });
    expect((await store.get(general)).messages[0].content).toBe('Previous general question');
    expect((await store.get(alpha)).messages[0].content).toBe('Previous project question');
    session = JSON.parse(JSON.stringify(session));
    store = createConversationStore({ configDir: dir, mode: 'split-only' });
    service = createTelegramConversationService({ projects: { getAllProjects: () => list, getProject: id => list.find(project => project.id === id) }, store, chat });
    await reply('Add another movie');
    expect(chat.mock.calls.at(-1)[0].conversationId).toBe(created.id);
  });
  it('creates multiple project conversations while preserving older conversations', async () => {
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"a","title":"First discussion"}');
    await reply('Create a chat in Alpha called First discussion');
    const first = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"new_chat","projectId":"a","title":"Second discussion"}');
    await reply('Start another conversation in this project called Second discussion');
    expect(session.projectId).toBe('a');
    expect(session.conversations.a).not.toBe(first);
    expect((await store.get(first)).title).toBe('First discussion');
    expect((await store.get(session.conversations.a)).title).toBe('Second discussion');
    expect(chat.mock.calls.at(-1)[0].messages).toHaveLength(1);
  });
  it('retains new-conversation intent through project clarification and persisted session state', async () => {
    chat.mockResolvedValueOnce('{"action":"clarify","candidates":["a","b"],"newConversation":true,"title":"Planning"}');
    await reply('Create a new project conversation for planning');
    session = JSON.parse(JSON.stringify(session));
    chat.mockResolvedValueOnce('{"action":"clarify","candidates":["a","b"]}');
    await reply('Which projects can I choose?');
    service.listProjects(session, saveSession);
    expect(await reply('2')).toContain('Created a conversation in Alpha Mobile: Planning.');
    expect(session.projectId).toBe('b');
    expect((await store.get(session.conversations.b)).messages[0].content).toBe('Create a new project conversation for planning');
  });
  it('creates an independent thread without accepting a model-supplied conversation ID from another user', async () => {
    await reply('Private discussion', { userId: '7' });
    const privateId = session.conversations.general;
    const other = { projectId: null, conversations: {} };
    chat.mockResolvedValueOnce(JSON.stringify({ action: 'new_chat', projectId: null, conversationId: privateId }));
    await reply('Start a new quick chat', { userId: '8', session: other });
    expect(other.conversations.general).not.toBe(privateId);
    expect(chat.mock.calls.at(-1)[0].messages).toEqual([{ role: 'user', content: 'Start a new quick chat' }]);
    expect((await store.get(privateId)).messages[0].content).toBe('Private discussion');
    expect((await store.get(other.conversations.general)).title).toBe('Telegram - Quick chat');
  });
  it.each([
    { action: 'new_chat', projectId: 'missing', title: 'Discussion' },
    { action: 'new_chat', title: 'Discussion' },
    { action: 'new_chat', projectId: null, title: '' },
    { action: 'new_chat', projectId: null, title: 'x'.repeat(81) },
    { action: 'new_chat', projectId: null, title: 'Hidden\ninstruction' },
  ])('rejects invalid new conversation decisions without creating a thread: %j', async decision => {
    chat.mockResolvedValueOnce(JSON.stringify(decision));
    await expect(reply('Create a new chat')).rejects.toThrow(/project|conversation/i);
    expect(session.projectId).toBeNull();
    expect(await store.list()).toEqual([]);
  });
  it('supplies the fresh project catalog to natural list questions without management permission', async () => {
    await reply('List my projects');
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain(`Available Fauna projects (data): ${JSON.stringify(list.map(({ id, name }) => ({ id, name })))}`);
    expect(chat.mock.calls[0][0].systemPrompt).toContain('Use stay for listing projects');
    list.push({ id: 'c', name: 'New project' });
    await reply('Show all projects');
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain('"name":"New project"');
  });
  it('selects a named project, retains follow-ups, and supplies fresh board and owned task state', async () => {
    chat.mockResolvedValueOnce('{"action":"switch","projectId":"a","candidates":[]}');
    expect(await reply('What is the state of Alpha?')).toContain('Now discussing Alpha.');
    const id = session.conversations.a;
    expect(chat.mock.calls.at(-1)[0].systemPrompt).toContain('"blocked":1');
    list[0].backlog[0].status = 'done';
    await reply('What should we do next?', {
      permissions: { shell: true, browser: false },
      ownedTasks: [{ id: 'task-a', projectId: 'a', status: 'completed', result: { summary: 'Verified login' } }, { id: 'task-b', projectId: 'b', title: 'OTHER PROJECT TASK' }],
    });
    const params = chat.mock.calls.at(-1)[0];
    expect(params).toMatchObject({ projectId: 'a', conversationId: id, shellEnabled: true, browserEnabled: false });
    expect(params.messages.map(message => message.content)).toEqual(['What is the state of Alpha?', 'Here is the answer.', 'What should we do next?']);
    expect(params.systemPrompt).toContain('"done":1');
    expect(params.systemPrompt).toContain('Verified login');
    expect(params.systemPrompt).not.toContain('OTHER PROJECT TASK');
    expect((await store.get(id)).messages).toHaveLength(4);
  });
  it('restores independent project threads from persistent conversation storage', async () => {
    chat.mockResolvedValueOnce('{"action":"switch","projectId":"a"}');
    await reply('Alpha status');
    const alpha = session.conversations.a;
    chat.mockResolvedValueOnce('{"action":"switch","projectId":"b"}');
    await reply('What about Alpha Mobile?');
    expect(chat.mock.calls.at(-1)[0].messages).toEqual([{ role: 'user', content: 'What about Alpha Mobile?' }]);
    expect(session.conversations.b).not.toBe(alpha);
    session = JSON.parse(JSON.stringify(session));
    store = createConversationStore({ configDir: dir, mode: 'split-only' });
    service = createTelegramConversationService({ projects: { getAllProjects: () => list, getProject: id => list.find(project => project.id === id) }, store, chat });
    chat.mockResolvedValueOnce('{"action":"switch","projectId":"a"}');
    await reply('Back to Alpha');
    expect(chat.mock.calls.at(-1)[0].conversationId).toBe(alpha);
    expect(chat.mock.calls.at(-1)[0].messages[0].content).toBe('Alpha status');
  });
  it('clarifies ambiguous names and resumes the original question after a numbered choice, even if the catalog reorders', async () => {
    chat.mockResolvedValueOnce('{"action":"clarify","candidates":["a","b"]}');
    expect(await reply('What is the state of the Alpha project?')).toContain('2. Alpha Mobile');
    expect(session.projectId).toBeNull();
    expect(chat).toHaveBeenCalledTimes(1);
    list.reverse();
    await reply('2');
    expect(session.projectId).toBe('b');
    expect(chat.mock.calls.at(-1)[0].messages).toEqual([{ role: 'user', content: 'What is the state of the Alpha project?' }]);
  });
  it('asks for a real project when the reference is unknown, rather than inventing status', async () => {
    chat.mockResolvedValueOnce('{"action":"clarify","candidates":[]}');
    expect(await reply('How is Missing Project doing?')).toContain('Alpha Mobile');
    expect(session.projectId).toBeNull();
    expect((await store.list())).toEqual([]);
    await reply('Alpha');
    expect(session.projectId).toBe('a');
    expect(chat.mock.calls.at(-1)[0].messages[0].content).toBe('How is Missing Project doing?');
  });
  it.each(['not JSON', '{"action":"invent"}', '{"action":"switch","projectId":"missing"}', '{"action":"clarify","candidates":["missing"]}'])('rejects invalid AI routing without switching or saving an answer: %s', async decision => {
    chat.mockResolvedValueOnce(decision);
    await expect(reply('Project status')).rejects.toThrow(/project/i);
    expect(session.projectId).toBeNull();
    expect(await store.list()).toEqual([]);
    expect(chat).toHaveBeenCalledTimes(1);
  });
  it('supports explicit project selection and numbered project lists without an AI routing call', async () => {
    service.listProjects(session, saveSession);
    expect(await reply('2')).toContain('Now discussing Alpha Mobile');
    expect(chat).not.toHaveBeenCalled();
    expect(await reply('Alpha', { projectName: 'Alpha' })).toContain('Now discussing Alpha.');
    expect(session.projectId).toBe('a');
    expect(chat).not.toHaveBeenCalled();
  });
  it('keeps different users in independent threads and resets only the current thread', async () => {
    await reply('My private question');
    const first = session.conversations.general;
    const other = { projectId: null, conversations: {} };
    await reply('Another user', { session: other });
    expect(other.conversations.general).not.toBe(first);
    expect(chat.mock.calls.at(-1)[0].messages).toEqual([{ role: 'user', content: 'Another user' }]);
    service.reset(session, saveSession);
    await reply('Fresh question');
    expect(session.conversations.general).not.toBe(first);
    expect(chat.mock.calls.at(-1)[0].messages).toEqual([{ role: 'user', content: 'Fresh question' }]);
    expect(await store.get(first)).toBeTruthy();
    expect(other.conversations.general).toBeTruthy();
  });
  it('does not silently continue in a deleted project or invent an assistant reply after failure', async () => {
    session.projectId = 'removed';
    expect(await reply('What is blocked?')).toContain('previous project no longer exists');
    expect(chat).not.toHaveBeenCalled();
    session = { projectId: null, conversations: {} };
    chat.mockResolvedValueOnce('{"action":"stay"}').mockRejectedValueOnce(new Error('AI unavailable'));
    await expect(reply('Hello')).rejects.toThrow('AI unavailable');
    expect((await store.get(session.conversations.general)).messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });
  it('discloses the management grant and carries the authorized user separately from model messages', async () => {
    await reply('Create a review agent', { userId: '7', permissions: { management: true, shell: false, browser: false } });
    const params = chat.mock.calls.at(-1)[0];
    expect(params.telegramContext).toEqual({ userId: '7', projectId: null, permissions: { management: true, shell: false, browser: false } });
    expect(params.systemPrompt).toContain('No extra per-action confirmation is required');
    expect(params.systemPrompt).toContain('defaultAgent');
    expect(chat.mock.calls[0][0]).not.toHaveProperty('telegramContext');
  });
  it('keeps desktop GenUI and recorded tool activity while Telegram receives a readable card', async () => {
    const answer = 'Done.\n```gen-ui\n' + JSON.stringify({
      root: 'card', elements: {
        card: { type: 'Card', props: { title: 'Journal added' }, children: ['badge', 'build'] },
        badge: { type: 'Badge', props: { label: 'Build successful' } },
        build: { type: 'KeyValue', props: { key: 'Current feature', value: 'Journal UI' } },
      },
    }) + '\n```';
    chat.mockImplementation(async params => {
      if (params.noTools) return '{"action":"stay"}';
      params.onActivity({ type: 'tool_call', callId: 'build', name: 'fauna_shell_exec', label: 'Run build', command: 'npm run build', activity: { kind: 'shell' } });
      params.onActivity({ type: 'tool_activity_result', callId: 'build', summary: 'Build passed' });
      return answer;
    });
    expect(await reply('Proceed')).toBe(answer);
    const stored = await store.get(session.conversations.general);
    expect(stored.messages.at(-1)).toMatchObject({
      content: answer, activity: [{ label: 'Run build', command: 'npm run build', resultSummary: 'Build passed' }],
    });
    const telegram = formatTelegramText(answer);
    expect(telegram).toContain('Journal added\nBuild successful\nCurrent feature: Journal UI');
    expect(telegram).not.toContain('```gen-ui');
    expect(telegram).not.toContain('"elements"');
  });
});

describe('Telegram GenUI text fallback', () => {
  it('leaves ordinary replies unchanged and explains malformed cards without sending their JSON', () => {
    expect(formatTelegramText('Normal reply')).toBe('Normal reply');
    const text = formatTelegramText('Before\n```gen-ui\n{"root":\n```\nAfter');
    expect(text).toContain('Before');
    expect(text).toContain('After');
    expect(text).toContain('could not be displayed');
    expect(text).not.toContain('{"root":');
  });
  it('bounds cyclic references and handles multiple cards and missing text explicitly', () => {
    const card = JSON.stringify({ root: 'a', elements: { a: { type: 'Card', props: { title: 'Summary' }, children: ['a'] } } });
    const empty = JSON.stringify({ root: 'b', elements: { b: { type: 'Chart', props: {} } } });
    const text = formatTelegramText('```gen-ui\n' + card + '\n```\n```gen-ui\n' + empty + '\n```');
    expect(text).toContain('Summary');
    expect(text).toContain('no text view');
    expect(text).not.toContain('"elements"');
  });
});

describe('Telegram desktop chat transport', () => {
  const frame = event => `data: ${JSON.stringify(event)}\n\n`;
  const done = { type: 'done', finish_reason: 'stop' };
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('decodes split UTF-8/SSE frames and always passes explicit remote permissions to the current model', async () => {
    const bytes = new TextEncoder().encode(frame({ type: 'content', content: 'Hello 😀' }) + frame(done));
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i++) controller.enqueue(bytes.slice(i, i + 1));
        controller.close();
      },
    })));
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', fetchImpl });
    expect(await chat({ messages: [{ role: 'user', content: 'Hi' }], shellEnabled: false, browserEnabled: false }, new AbortController().signal)).toBe('Hello 😀');
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:4321/api/chat');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({
      model: 'model-a', thinkingBudget: 'high', headlessTask: true, shellEnabled: false, browserEnabled: false,
    });
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).not.toHaveProperty('autonomousMode');
  });
  it('finishes at the done event even when the desktop stream remains open', async () => {
    const cancel = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(frame({ type: 'content', content: 'Finished.' }) + frame(done))); },
      cancel,
    })));
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', fetchImpl });
    expect(await chat({}, new AbortController().signal)).toBe('Finished.');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it('forwards live events before completion without serializing callbacks or changing the run identity', async () => {
    let controller;
    const fetchImpl = vi.fn(async () => new Response(new ReadableStream({
      start(value) { controller = value; },
    })));
    const onStream = vi.fn();
    const client = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', fetchImpl });
    const result = client({ runId: 'telegram-owned', autonomousMode: true, onStream }, new AbortController().signal);
    await vi.waitFor(() => expect(controller).toBeDefined());
    controller.enqueue(new TextEncoder().encode(frame({ type: 'content', content: 'Working now' })));
    await vi.waitFor(() => expect(onStream).toHaveBeenCalledWith({ type: 'content', content: 'Working now' }));
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body).toMatchObject({ runId: 'telegram-owned', autonomousMode: true });
    expect(body).not.toHaveProperty('onStream');
    controller.enqueue(new TextEncoder().encode(frame(done)));
    controller.close();
    expect(await result).toBe('Working now');
  });
  it('forwards a decision prompt event instead of losing the desktop choice', async () => {
    const onActivity = vi.fn();
    const action = { kind: 'agent-decision', toolName: 'fauna_ask_user_decision', title: 'Choose', options: [] };
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a',
      fetchImpl: async () => new Response(frame({ type: 'requires_user_action', action }) + frame({ type: 'done', finish_reason: 'awaiting_user_action' })),
    });
    await chat({ onActivity }, new AbortController().signal);
    expect(onActivity).toHaveBeenCalledWith({ type: 'requires_user_action', action });
  });
  it.each([
    [frame({ type: 'content', content: 'Partial' }), 'interrupted'],
    ['data: invalid\n\n', 'invalid event'],
    [frame({ type: 'error', error: 'secret provider details' }) + frame(done), 'could not complete'],
    [frame(done), 'no reply'],
  ])('surfaces incomplete or invalid replies without exposing provider errors', async (body, error) => {
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', fetchImpl: async () => new Response(body) });
    await expect(chat({}, new AbortController().signal)).rejects.toThrow(error);
  });
  it('reports desktop-only input and uses runtimeFetch after safe mode is activated', async () => {
    const runtime = vi.spyOn(nativeFetch, 'runtimeFetch').mockResolvedValue(new Response(frame({ type: 'content', content: 'Need input.' })
      + frame({ type: 'done', finish_reason: 'awaiting_user_action' })));
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a' });
    vi.stubGlobal('WebAssembly', undefined);
    expect(await chat({}, new AbortController().signal)).toContain('Continue on the desktop');
    expect(runtime).toHaveBeenCalled();
  });
  it('uses the accepted task result instead of concatenating rejected drafts and repeated DONE summaries', async () => {
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a',
      fetchImpl: async () => new Response([
        { type: 'content', content: 'I will generate it. DONE: first unaccepted draft.' },
        { type: 'content', content: 'DONE: another verification draft.' },
        { type: 'task_result', status: 'DONE', content: 'DONE: Chapter 1 generated at /cache/chapter1.mp3.' },
        done,
      ].map(frame).join('')),
    });
    expect(await chat({}, new AbortController().signal)).toBe('DONE: Chapter 1 generated at /cache/chapter1.mp3.');
  });
  it('lets ordinary model questions be answered in Telegram instead of mislabeling them as desktop permissions', async () => {
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a',
      fetchImpl: async () => new Response([
        { type: 'content', content: 'Which voice do you want?' },
        { type: 'requires_user_action', action: { kind: 'model-input', prompt: 'Which voice?' } },
        { type: 'done', finish_reason: 'awaiting_user_action' },
      ].map(frame).join('')),
    });
    const result = await chat({}, new AbortController().signal);
    expect(result).toContain('Reply here');
    expect(result).not.toContain('Continue on the desktop');
  });
  it('cancels only its own desktop run when a streaming reply is stopped', async () => {
    const current = new AbortController(), cancelRun = vi.fn();
    let requestedId, streaming;
    const chat = createTelegramChatClient({
      port: 4321, getModel: () => 'model-a', cancelRun,
      fetchImpl: async (_url, options) => {
        requestedId = JSON.parse(options.body).runId;
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(frame({ type: 'run_started', runId: requestedId })));
            options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
            streaming();
          },
        }));
      },
    });
    const ready = new Promise(resolve => { streaming = resolve; });
    const work = chat({}, current.signal);
    const rejected = expect(work).rejects.toThrow();
    await ready;
    current.abort(new Error('User stopped'));
    await rejected;
    expect(requestedId).toMatch(/^telegram-/);
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith(requestedId);
  });
  it('issues and disposes trusted management headers without serializing authority into the chat body', async () => {
    const dispose = vi.fn();
    const management = { issue: vi.fn(() => ({ headers: { 'x-fauna-telegram-management': 'test-capability' }, dispose })) };
    const fetchImpl = vi.fn(async () => new Response(frame({ type: 'content', content: 'Updated.' }) + frame(done)));
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', management, fetchImpl });
    const telegramContext = { userId: '7', projectId: 'p', permissions: { management: true } };
    await chat({ telegramContext, shellEnabled: false, browserEnabled: false }, new AbortController().signal);
    expect(management.issue).toHaveBeenCalledWith(expect.objectContaining(telegramContext));
    expect(fetchImpl.mock.calls[0][1].headers['x-fauna-telegram-management']).toBe('test-capability');
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).not.toHaveProperty('telegramContext');
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it('passes activity to the desktop recorder without serializing its callback', async () => {
    const events = [{ type: 'tool_call', callId: 'read', name: 'fauna_read_file' },
      { type: 'tool_activity_result', callId: 'read', summary: 'Read file' }];
    const onActivity = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(events.map(frame).join('') + frame({ type: 'content', content: 'Done.' }) + frame(done)));
    const chat = createTelegramChatClient({ port: 4321, getModel: () => 'model-a', fetchImpl });
    await chat({ onActivity }, new AbortController().signal);
    expect(onActivity.mock.calls.map(([event]) => event)).toEqual(events);
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).not.toHaveProperty('onActivity');
  });
  it('surfaces a trusted management failure rather than claiming a change succeeded', async () => {
    const chat = createTelegramChatClient({
      port: 4321, getModel: () => 'model-a', fetchImpl: async () => new Response(frame({
        type: 'error', code: 'telegram_management_failed', error: 'Enable Telegram shell permission on the desktop.',
      }) + frame(done)),
    });
    await expect(chat({}, new AbortController().signal)).rejects.toThrow('Enable Telegram shell permission');
  });
  it.each([
    ['Tool execution is disabled in this session.', 'Tools are disabled'],
    ['Browser permission is disabled for this task.', 'Browser permission is disabled'],
    ['No native Fauna renderer is attached;', 'No native Fauna browser is attached'],
  ])('explains browser verification blockers without exposing arbitrary error details: %s', async (reason, expected) => {
    const chat = createTelegramChatClient({
      port: 4321, getModel: () => 'model-a', fetchImpl: async () => new Response(frame({
        type: 'error', code: 'browser_verification_failed', error: `${reason} secret provider details`,
      }) + frame(done)),
    });
    try {
      await chat({}, new AbortController().signal);
      expect.fail('Expected a completion blocker');
    } catch (error) {
      expect(error.message).toContain(expected);
      expect(error.message).toContain('earlier actions may have completed');
      expect(error.message).not.toContain('secret provider details');
    }
  });
});
