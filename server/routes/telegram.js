import { createTelegramBridge, validateTelegramConfig } from '../lib/telegram-bridge.js';
import { createTelegramChatClient, createTelegramConversationService, TelegramConversationError } from '../lib/telegram-conversation.js';
import { runtimeFetch } from '../copilot/native-https-fetch.js';
import {
  createCredential, updateCredential, resolveCredential, getCredentialMeta,
  isCredentialEncryptionAvailable,
} from '../../credentials-store.js';

export function registerTelegramRoutes(app, { configDir, tasks, projects, conversationStore, port, getModel, cancelRun, management }) {
  const bridge = createTelegramBridge({
    configDir, tasks,
    conversations: projects && conversationStore ? createTelegramConversationService({
      projects, store: conversationStore, chat: createTelegramChatClient({ port, getModel, cancelRun, management }),
      getAgents: async signal => {
        const response = await runtimeFetch(`http://127.0.0.1:${port}/api/agents`, {
          signal, redirect: 'manual', headers: process.env.FAUNA_UI_NONCE ? { 'x-fauna-ui': process.env.FAUNA_UI_NONCE } : {},
        });
        if (!response.ok) throw new TelegramConversationError(`Unable to load installed agents (HTTP ${response.status}). Check the Fauna desktop server.`);
        let result;
        try { result = await response.json(); }
        catch { throw new TelegramConversationError('Fauna returned an unreadable installed-agent catalog.'); }
        const agents = result?.agents;
        if (!Array.isArray(agents)) throw new TelegramConversationError('Fauna returned an invalid installed-agent catalog.');
        return agents.map(agent => ({ name: agent.name, displayName: agent.displayName, description: agent.description,
          ...(agent.permissions ? { permissions: agent.permissions } : {}) }))
          .filter(agent => typeof agent.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,179}$/.test(agent.name));
      },
    }) : undefined,
    getToken: id => {
      if (process.env.FAUNA_TELEGRAM_BOT_TOKEN) return process.env.FAUNA_TELEGRAM_BOT_TOKEN;
      if (!id || !getCredentialMeta(id)?.encrypted) throw new Error('Telegram requires an encrypted bot credential. Use the desktop app or FAUNA_TELEGRAM_BOT_TOKEN.');
      return resolveCredential(id)?.data.token;
    },
  });
  // Configuration is desktop-only, including reads; never expose tokens or
  // allow a paired phone (or tunnel proxy) to grant itself permissions.
  app.use('/api/telegram', (req, res, next) => {
    const ip = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (!['127.0.0.1', '::1'].includes(ip) || !process.env.FAUNA_UI_NONCE
      || req.get('x-fauna-ui') !== process.env.FAUNA_UI_NONCE) {
      return res.status(403).json({ error: 'Telegram settings are restricted to the desktop UI.' });
    }
    next();
  });
  app.get('/api/telegram', (_req, res) => {
    res.json({ ...bridge.status(), environmentToken: !!process.env.FAUNA_TELEGRAM_BOT_TOKEN, encryptedStorage: isCredentialEncryptionAvailable() });
  });
  let changing = false;
  app.post('/api/telegram/disable', async (_req, res) => {
    if (changing) return res.status(409).json({ error: 'Telegram settings are being updated.' });
    changing = true;
    try {
      const current = bridge.status();
      await bridge.stop();
      bridge.configure({ ...current, enabled: false });
      res.json(bridge.status());
    } catch (error) {
      res.status(400).json({ ...bridge.status(), error: error.message });
    } finally { changing = false; }
  });
  app.put('/api/telegram', async (req, res) => {
    if (changing) return res.status(409).json({ error: 'Telegram settings are being updated.' });
    changing = true;
    try {
      const body = req.body || {};
      if (body.token && (typeof body.token !== 'string' || !/^\d+:[A-Za-z0-9_-]+$/.test(body.token))) throw new Error('Enter a valid bot token from BotFather.');
      if (body.token && !isCredentialEncryptionAvailable()) throw new Error('Encrypted storage is unavailable. Use the desktop app or set FAUNA_TELEGRAM_BOT_TOKEN before starting Fauna.');
      const current = bridge.status();
      // Validate and persist only the settings this surface owns.
      const settings = validateTelegramConfig({ enabled: body.enabled, allowedUserIds: body.allowedUserIds, permissions: body.permissions, credentialId: current.credentialId });
      await bridge.stop();
      bridge.configure(settings);
      if (body.token) {
        const credential = current.credentialId && getCredentialMeta(current.credentialId)
          ? updateCredential(current.credentialId, { data: { token: body.token } })
          : createCredential({ name: 'Telegram task bridge', type: 'bearer', data: { token: body.token } });
        if (!credential) throw new Error('Unable to update the stored bot credential.');
        settings.credentialId = credential.id;
        bridge.configure(settings);
      }
      if (settings.enabled) await bridge.start();
      res.json(bridge.status());
    } catch (error) {
      res.status(400).json({ ...bridge.status(), error: error.message });
    } finally { changing = false; }
  });
  return bridge;
}
