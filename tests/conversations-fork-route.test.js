import { describe, expect, it, vi } from 'vitest';

vi.mock('../project-manager.js', () => ({ getProject: vi.fn(() => null), linkConversation: vi.fn(() => true) }));
vi.mock('../server/lib/sync-engine.js', () => ({ enqueueChange: vi.fn() }));

const { registerConversationRoutes } = await import('../server/routes/conversations.js');
const { linkConversation } = await import('../project-manager.js');

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

describe('conversation fork route', () => {
  it('creates a branch at the selected message', async () => {
    const records = new Map();
    records.set('root', {
      id: 'root', title: 'Original', branchDepth: 0, projectId: 'project',
      lastRunId: 'parent-run', lastRequestSnapshot: { conversationId: 'root' },
      messages: [
        { id: 'm1', role: 'user', content: 'one' },
        { id: 'm2', role: 'assistant', content: 'two' },
        { id: 'm3', role: 'user', content: 'three' },
      ],
    });
    const store = {
      get: vi.fn(async id => records.get(id) || null),
      put: vi.fn(async (id, value) => { records.set(id, value); return value; }),
    };
    const routes = new Map();
    const app = {};
    for (const method of ['get', 'post', 'put', 'delete']) {
      app[method] = (route, handler) => routes.set(`${method.toUpperCase()} ${route}`, handler);
    }
    registerConversationRoutes(app, {
      fs: {}, path: {}, configDir: '/tmp', conversationStore: store,
      getCopilotClient: vi.fn(),
    });

    const res = response();
    await routes.get('POST /api/conversations/:id/fork')({
      params: { id: 'root' },
      body: { id: 'branch-1', messageId: 'm2', title: 'Alternate path' },
    }, res);

    expect(res.statusCode).toBe(201);
    expect(res.body.conversation).toMatchObject({
      id: 'branch-1', title: 'Alternate path', parentConversationId: 'root',
      forkedFromMessageId: 'm2', forkedFromMessageIndex: 1, branchDepth: 1,
    });
    expect(res.body.conversation.messages.map(message => message.id)).toEqual(['m1', 'm2']);
    const latest = response();
    await routes.get('POST /api/conversations/:id/fork')({ params: { id: 'root' } }, latest);
    expect(latest.statusCode).toBe(201);
    const branch = latest.body.conversation;
    expect(branch).toMatchObject({ projectId: 'project', forkedFromMessageIndex: 2, forkedFromMessageId: 'm3' });
    expect(linkConversation).toHaveBeenCalledWith('project', branch.id);
    expect(branch).not.toHaveProperty('lastRunId');
    expect(branch).not.toHaveProperty('lastRequestSnapshot');
    expect(records.get('root').lastRunId).toBe('parent-run');
  });
});

describe('conversation auxiliary model routes', () => {
  it('uses the requested avocet model without unsupported temperature', async () => {
    const create = vi.fn(async () => ({
      choices: [{ message: { content: '["Run the tests","Review the diff","Build the app"]' } }],
    }));
    const routes = new Map();
    const app = {};
    for (const method of ['get', 'post', 'put', 'delete']) {
      app[method] = (route, handler) => routes.set(`${method.toUpperCase()} ${route}`, handler);
    }
    registerConversationRoutes(app, {
      fs: {}, path: {}, configDir: '/tmp', conversationStore: {},
      getCopilotClient: () => ({ chat: { completions: { create } } }),
    });

    const res = response();
    await routes.get('POST /api/conversation-suggestions')({
      body: { model: 'avocet', messages: [{ role: 'user', content: 'Fix the tests' }] },
    }, res);

    expect(create).toHaveBeenCalledOnce();
    expect(create.mock.calls[0][0]).toMatchObject({ model: 'avocet', max_tokens: 120 });
    expect(create.mock.calls[0][0]).not.toHaveProperty('temperature');
    expect(res.body.suggestions).toEqual(['Run the tests', 'Review the diff', 'Build the app']);
  });
});