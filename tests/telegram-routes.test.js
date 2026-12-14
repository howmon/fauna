import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerTelegramRoutes } from '../server/routes/telegram.js';
import { registerAgentRoutes } from '../server/routes/agents.js';
import * as conversationAPI from '../server/lib/telegram-conversation.js';
import * as vault from '../credentials-store.js';

vi.mock('../credentials-store.js', () => ({
  createCredential: vi.fn(() => ({ id: 'cred-test', encrypted: true })),
  updateCredential: vi.fn(() => ({ id: 'cred-test', encrypted: true })),
  resolveCredential: vi.fn(),
  getCredentialMeta: vi.fn(),
  isCredentialEncryptionAvailable: vi.fn(() => true),
}));

describe('Telegram desktop-only configuration', () => {
  let app, server, bridge, dir, url;
  const headers = { 'x-fauna-ui': 'test-ui-nonce', 'content-type': 'application/json' };
  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv('FAUNA_UI_NONCE', 'test-ui-nonce');
    vi.stubEnv('FAUNA_TELEGRAM_BOT_TOKEN', '');
    vault.isCredentialEncryptionAvailable.mockReturnValue(true);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-telegram-route-'));
    app = express(); app.use(express.json());
    bridge = registerTelegramRoutes(app, { configDir: dir, tasks: {} });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/api/telegram`;
  });
  afterEach(async () => {
    await bridge.stop();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('rejects reads and writes without the desktop nonce, including mobile token requests', async () => {
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(url, { method: 'PUT', headers: { 'x-fauna-token': 'mobile-token' } })).status).toBe(403);
    expect((await fetch(url, { headers: { 'x-fauna-ui': 'wrong' } })).status).toBe(403);
    expect((await fetch(url, { headers })).status).toBe(200);
  });
  it('persists disabling locally without erasing credentials, permissions or conversations', async () => {
    bridge.configure({ enabled: true, allowedUserIds: ['7'], credentialId: 'cred-test', permissions: { files: true, browser: true } });
    const history = path.join(dir, 'saved-conversation.json');
    fs.writeFileSync(history, '{"messages":["fixture history"]}');
    expect((await fetch(url + '/disable', { method: 'POST' })).status).toBe(403);
    expect(bridge.status().enabled).toBe(true);
    const response = await fetch(url + '/disable', { method: 'POST', headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      enabled: false, running: false, credentialId: 'cred-test', allowedUserIds: ['7'], permissions: { files: true, browser: true },
    });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'))).enabled).toBe(false);
    expect(fs.readFileSync(history, 'utf8')).toBe('{"messages":["fixture history"]}');
    expect(vault.updateCredential).not.toHaveBeenCalled();
    expect(vault.createCredential).not.toHaveBeenCalled();
    expect((await fetch(url + '/disable', { method: 'POST', headers })).status).toBe(200);
  });
  it('loads the real wrapped installed-agent response before routing Telegram messages', async () => {
    const agentDir = path.join(dir, 'coworker');
    fs.mkdirSync(agentDir);
    fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({
      name: 'coworker', displayName: 'Coworker', description: 'Fixture agent', systemPrompt: 'Not part of the routing catalog.',
      permissions: { shell: true, browser: false, fileRead: ['/fixture-project'] },
    }));
    registerAgentRoutes(app, { express, agentsDir: dir, iterAgentDirs: () => [{ name: 'coworker', agentDir, source: 'user' }] });
    let getAgents;
    const original = conversationAPI.createTelegramConversationService;
    vi.spyOn(conversationAPI, 'createTelegramConversationService').mockImplementation(options => {
      getAgents = options.getAgents;
      return original(options);
    });
    const probe = registerTelegramRoutes(express(), {
      configDir: dir, tasks: {}, projects: {}, conversationStore: {}, port: server.address().port,
    });
    try {
      expect(await getAgents(new AbortController().signal)).toEqual([
        { name: 'coworker', displayName: 'Coworker', description: 'Fixture agent',
          permissions: { shell: true, browser: false, fileRead: ['/fixture-project'] } },
      ]);
    } finally { await probe.stop(); }
  });
  it('stores the bot token only through the vault and never returns it in configuration', async () => {
    const token = '123:fake_test_only';
    const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({
      enabled: false, allowedUserIds: ['7'], token, permissions: { shell: false },
    }) });
    expect(response.status).toBe(200);
    expect(vault.createCredential).toHaveBeenCalledWith(expect.objectContaining({ type: 'bearer', data: { token } }));
    expect(await response.text()).not.toContain(token);
    expect(fs.readFileSync(path.join(dir, 'telegram.json'), 'utf8')).not.toContain(token);
    expect(await (await fetch(url, { headers })).text()).not.toContain(token);
  });
  it('refuses plaintext storage and invalid allowlists with actionable errors', async () => {
    vault.isCredentialEncryptionAvailable.mockReturnValue(false);
    const denied = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({
      enabled: true, allowedUserIds: ['7'], token: '123:fake_test_only',
    }) });
    expect(denied.status).toBe(400);
    expect((await denied.json()).error).toContain('Encrypted storage');
    expect(vault.createCredential).not.toHaveBeenCalled();
    const invalid = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({ enabled: true, allowedUserIds: [] }) });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toContain('At least one');
    expect(bridge.status().enabled).toBe(false);
  });
  it('keeps unattended management off by default and accepts an explicit desktop-only grant', async () => {
    expect(bridge.status().permissions.management).toBe(false);
    const settings = { enabled: false, allowedUserIds: ['7'], permissions: { management: true, shell: false, browser: false } };
    const denied = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
    expect(denied.status).toBe(403);
    expect(bridge.status().permissions.management).toBe(false);
    const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(settings) });
    expect(response.status).toBe(200);
    expect((await response.json()).permissions).toMatchObject({ management: true, shell: false, browser: false });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'))).permissions.management).toBe(true);
  });
  it('requires desktop consent to persist inheritance and ignores non-boolean opt-ins', async () => {
    expect(bridge.status().permissions.inheritConversation).toBe(false);
    const settings = { enabled: false, allowedUserIds: ['7'], permissions: { inheritConversation: true } };
    expect((await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) })).status).toBe(403);
    expect(bridge.status().permissions.inheritConversation).toBe(false);
    const accepted = await fetch(url, { method: 'PUT', headers, body: JSON.stringify(settings) });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).permissions).toMatchObject({ inheritConversation: true, management: false, files: false });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'telegram.json'))).permissions.inheritConversation).toBe(true);
    for (const value of [false, 'true', undefined]) {
      const response = await fetch(url, { method: 'PUT', headers, body: JSON.stringify({
        ...settings, permissions: { inheritConversation: value },
      }) });
      expect(response.status).toBe(200);
      expect((await response.json()).permissions.inheritConversation).toBe(false);
    }
  });
});
