import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTelegramManagement } from '../server/lib/telegram-management.js';
import { registerAgentBuilderRoutes } from '../server/routes/agent-builder.js';
import { registerAgentRoutes } from '../server/routes/agents.js';

describe('desktop-authorized Telegram management', () => {
  let dir, server, manager, app, project, patches, imports;
  function authorize(permissions = {}, projectId = 'p') {
    const controller = new AbortController();
    const authorization = manager.issue({
      userId: '7', projectId, permissions: { management: true, shell: false, browser: false, ...permissions },
      signal: controller.signal,
    });
    const req = { ip: '127.0.0.1', get: name => authorization.headers[name], body: { projectId } };
    return { controller, authorization, req, context: manager.resolve(req) };
  }
  const signal = () => new AbortController().signal;
  beforeEach(async () => {
    vi.stubEnv('FAUNA_UI_NONCE', 'management-test-nonce');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-telegram-management-'));
    patches = []; imports = [];
    project = { id: 'p', name: 'Project', defaultAgent: 'old-agent', kanban: { autopilot: false }, permissions: { shell: false, browser: false } };
    app = express(); app.use(express.json());
    app.get('/api/projects/p', (_req, res) => res.json(project));
    app.patch('/api/projects/p', (req, res) => {
      patches.push(req.body);
      Object.assign(project, req.body);
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project));
      res.json(project);
    });
    app.get('/api/projects', (_req, res) => res.json([project]));
    app.post('/api/projects', (req, res) => res.status(201).json({ ...req.body, id: 'new-project' }));
    app.post('/api/projects/p/workitems', (req, res) => res.status(201).json({ ...req.body, id: 'card' }));
    app.get('/api/tasks/task', (_req, res) => res.json({ id: 'task', permissions: { shell: true, browser: false } }));
    app.post('/api/tasks/task/run', (_req, res) => res.json({ ok: true }));
    app.get('/api/custom-mcp-servers', (_req, res) => res.json([{
      id: 'mcp', name: 'Local MCP', transport: 'stdio', env: { SECRET: 'fake-environment-secret' },
      authHeader: 'fake-header-secret', auth: { authorized: true, accessToken: 'fake-access-secret' },
      url: 'https://example.test/mcp?api_key=short-secret',
    }]));
    app.get('/api/store/agents/helper/zip', (_req, res) => res.type('application/zip').send(Buffer.from('zip-fixture')));
    app.post('/api/agents/import', express.raw({ type: 'application/zip' }), (req, res) => {
      imports.push(req.body);
      const agentDir = path.join(dir, 'agents', 'helper');
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, 'agent.json'), '{"name":"helper","displayName":"Helper"}');
      res.json({ ok: true, name: 'helper' });
    });
    app.use('/api/agent-builder', (req, res, next) => req.get('x-fauna-ui') === 'management-test-nonce'
      ? next() : res.status(403).json({ error: 'Desktop authorization required' }));
    registerAgentBuilderRoutes(app, { agentsDir: path.join(dir, 'agents') });
    registerAgentRoutes(app, { express, agentsDir: path.join(dir, 'agents'), iterAgentDirs: () => [], builtinAgentNames: [] });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    manager = createTelegramManagement({ port: server.address().port });
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    vi.unstubAllEnvs(); vi.unstubAllGlobals();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('does not grant management from request-body flags, missing opt-in, or non-loopback requests', () => {
    const denied = manager.issue({ userId: '7', projectId: 'p', permissions: { management: false }, signal: signal() });
    expect(denied.headers).toEqual({});
    expect(manager.resolve({ ip: '127.0.0.1', get: () => 'forged', body: { management: true, telegramContext: { permissions: { management: true } } } })).toBeNull();
    const { req } = authorize();
    expect(manager.resolve({ ...req, ip: '192.0.2.1' })).toBeNull();
  });
  it('authorizes browser-only conversations without granting management, and revokes on stop or completion', () => {
    const controller = new AbortController();
    const authorization = manager.issue({ userId: '7', projectId: 'p', permissions: { browser: true, management: false }, signal: controller.signal });
    const req = { ip: '127.0.0.1', get: name => authorization.headers[name] };
    expect(manager.resolveBrowser(req)).toBe(true);
    expect(manager.resolve(req)).toBeNull();
    expect(manager.resolveBrowser({ ...req, ip: '192.0.2.1' })).toBe(false);
    expect(manager.resolveBrowser({ ip: '127.0.0.1', get: () => 'forged', body: { browserEnabled: true } })).toBe(false);
    controller.abort();
    expect(manager.resolveBrowser(req)).toBe(false);
    const second = authorize({ browser: true });
    expect(manager.resolveBrowser(second.req)).toBe(true);
    second.authorization.dispose();
    expect(manager.resolveBrowser(second.req)).toBe(false);
    expect(manager.resolveBrowser(authorize({ browser: false }).req)).toBe(false);
  });
  it('resolves inherited execution grants only from a live internal token, never forged body flags', () => {
    const controller = new AbortController();
    const permissions = { inheritConversation: true, shell: false, browser: false, figma: false, management: false };
    const profile = { shell: false, fileRead: ['/selected-project'] };
    const authorization = manager.issue({ userId: '7', projectId: 'p', permissions, agentPermissions: profile, signal: controller.signal });
    const req = { ip: '127.0.0.1', get: name => authorization.headers[name], body: {
      shellEnabled: true, browserEnabled: true, useFigmaMCP: true, agentPermissions: { shell: true },
    } };
    profile.shell = true;
    permissions.shell = true;
    expect(manager.resolveConversationPermissions(req)).toMatchObject({
      shell: false, browser: false, figma: false, agentPermissions: { shell: false, fileRead: ['/selected-project'] },
    });
    expect(manager.resolve(req)).toBeNull();
    expect(manager.resolveBrowser(req)).toBe(false);
    expect(manager.resolveConversationPermissions({ ...req, ip: '192.0.2.1' })).toBeNull();
    expect(manager.resolveConversationPermissions({ ...req, get: () => 'forged' })).toBeNull();
    controller.abort();
    expect(manager.resolveConversationPermissions(req)).toBeNull();
    const second = manager.issue({ userId: '7', permissions, signal: signal() });
    const secondReq = { ip: '127.0.0.1', get: name => second.headers[name] };
    expect(manager.resolveConversationPermissions(secondReq).shell).toBe(true);
    second.dispose();
    expect(manager.resolveConversationPermissions(secondReq)).toBeNull();
    expect(manager.resolveConversationPermissions(authorize({ browser: true }).req)).toBeNull();
  });
  it('changes the Kanban agent through the project API and persists the exact installed agent slug', async () => {
    const { context } = authorize();
    const result = await context.execute({ action: 'projects.update', body: { defaultAgent: 'review-agent' } }, signal());
    expect(result.data.defaultAgent).toBe('review-agent');
    expect(patches).toEqual([{ defaultAgent: 'review-agent' }]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'project.json'))).defaultAgent).toBe('review-agent');
  });
  it('registers notifications only after a successful natural task start', async () => {
    const onTaskStarted = vi.fn(() => true);
    manager = createTelegramManagement({ port: server.address().port, onTaskStarted });
    await expect(authorize().context.execute({ action: 'tasks.run', params: { id: 'task' } }, signal())).rejects.toThrow('beyond your Telegram grants');
    expect(onTaskStarted).not.toHaveBeenCalled();
    const result = await authorize({ shell: true }).context.execute({ action: 'tasks.run', params: { id: 'task' } }, signal());
    expect(onTaskStarted).toHaveBeenCalledExactlyOnceWith({ taskId: 'task', userId: '7' });
    expect(result.telegramNotification).toBe(true);
  });
  it('creates a real installed agent through the desktop builder and verifies it by reading it back', async () => {
    const { context } = authorize();
    const result = await context.execute({ action: 'agents.save', body: {
      name: 'review-agent', displayName: 'Review agent', systemPrompt: 'Review code and report verified findings.',
    } }, signal());
    expect(result).toMatchObject({ ok: true, verified: true, data: { name: 'review-agent' } });
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'agents', 'review-agent', 'agent.json')));
    expect(manifest.systemPrompt).toBe('Review code and report verified findings.');
    expect(fs.readFileSync(path.join(dir, 'agents', 'review-agent', 'system-prompt.md'), 'utf8')).toBe(manifest.systemPrompt);
    await expect(context.execute({ action: 'agents.save', body: { name: 'review-agent' } }, signal())).rejects.toThrow('HTTP 409');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'agents', 'review-agent', 'agent.json'))).systemPrompt).toBe(manifest.systemPrompt);
  });
  it('imports a store archive rather than treating a download as an installation', async () => {
    const { context } = authorize({ shell: true });
    const result = await context.execute({ action: 'store.install', params: { name: 'helper' } }, signal());
    expect(result).toMatchObject({ ok: true, verified: true, data: { name: 'helper' } });
    expect(imports).toHaveLength(1);
    expect(imports[0].toString()).toBe('zip-fixture');
    expect(fs.existsSync(path.join(dir, 'agents', 'helper', 'agent.json'))).toBe(true);
  });
  it('revokes management on stop or completion and isolates the selected project', async () => {
    const first = authorize();
    await expect(first.context.execute({ action: 'projects.update', params: { projectId: 'other' }, body: { name: 'Wrong project' } }, signal())).rejects.toThrow('Select this project');
    expect(patches).toEqual([]);
    first.controller.abort();
    expect(manager.resolve(first.req)).toBeNull();
    await expect(first.context.execute({ action: 'projects.update', body: { name: 'After stop' } }, signal())).rejects.toThrow('expired');
    const second = authorize();
    second.authorization.dispose();
    await expect(second.context.execute({ action: 'agents.save', body: { name: 'after-completion' } }, signal())).rejects.toThrow('expired');
    expect(fs.existsSync(path.join(dir, 'agents', 'after-completion'))).toBe(false);
  });
  it('preserves shell/browser restrictions for tasks, autopilot, installers, and stdio MCPs', async () => {
    const { context } = authorize();
    await expect(context.execute({ action: 'tasks.run', params: { id: 'task' } }, signal())).rejects.toThrow('beyond your Telegram grants');
    await expect(context.execute({ action: 'store.install', params: { name: 'helper' } }, signal())).rejects.toThrow('shell permission');
    await expect(context.execute({ action: 'mcp.start', params: { id: 'mcp' } }, signal())).rejects.toThrow('shell permission');
    await expect(context.execute({ action: 'projects.update', body: { permissions: {} } }, signal())).rejects.toThrow('beyond your Telegram grants');
    project.kanban.autopilot = true;
    project.permissions.shell = true;
    await expect(context.execute({ action: 'board.create', body: { title: 'Run AI', assignee: 'ai', column: 'todo' } }, signal())).rejects.toThrow('beyond your Telegram grants');
    expect(patches).toEqual([]);
    expect(imports).toEqual([]);
    const created = await context.execute({ action: 'projects.create', body: { name: 'Safe project' } }, signal());
    expect(created.data.permissions).toEqual({ shell: false, browser: false });
  });
  it('redacts existing credential/environment values and rejects credential changes', async () => {
    const { context } = authorize();
    const result = await context.execute({ action: 'mcp.list' }, signal());
    const raw = JSON.stringify(result);
    expect(raw).not.toContain('fake-environment-secret');
    expect(raw).not.toContain('fake-header-secret');
    expect(raw).not.toContain('fake-access-secret');
    expect(raw).not.toContain('short-secret');
    expect(result.data[0].auth.authorized).toBe(true);
    for (const body of [{ env: { TOKEN: 'fake' } }, { authHeader: 'fake' }, { url: 'https://example.test?api_key=short' }]) {
      await expect(context.execute({ action: 'mcp.add', body }, signal())).rejects.toThrow(/credentials|secrets/i);
    }
    await expect(context.execute({ action: 'telegram.update', body: { permissions: { management: true } } }, signal())).rejects.toThrow('Unknown management operation');
    await expect(context.execute({ action: 'credentials.list' }, signal())).rejects.toThrow('Unknown management operation');
  });
  it('rejects redirects and unsafe route parameters without forwarding the desktop nonce', async () => {
    let leaked = false;
    app.get('/api/agents/redirect/meta', (_req, res) => res.json({ ok: true }));
    app.get('/api/skills/redirect/content', (_req, res) => res.redirect('/leak'));
    app.get('/leak', (_req, res) => { leaked = true; res.json({ ok: true }); });
    const { context } = authorize();
    await expect(context.execute({ action: 'skills.get', params: { name: 'redirect' } }, signal())).rejects.toThrow('HTTP 302');
    expect(leaked).toBe(false);
    await expect(context.execute({ action: 'agents.get', params: { name: '../credentials' } }, signal())).rejects.toThrow('valid name');
    await expect(context.execute({ action: 'agents.save', body: JSON.parse('{"name":"safe","__proto__":{"polluted":true}}') }, signal())).rejects.toThrow('Invalid management field');
    expect({}.polluted).toBeUndefined();
  });
  it('discovers supported operations and works with WebAssembly disabled after construction', async () => {
    const { context } = authorize();
    const discovery = await context.execute({ action: 'discover', category: 'agents' }, signal());
    expect(discovery.actions.some(action => action.action === 'agents.save')).toBe(true);
    expect(discovery.actions.every(action => action.action.startsWith('agents.'))).toBe(true);
    vi.stubGlobal('WebAssembly', undefined);
    expect((await context.execute({ action: 'projects.get' }, signal())).data.id).toBe('p');
  });
});
