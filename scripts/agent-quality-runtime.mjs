import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { createRunStore } from '../server/lib/run-store.js';
import { registerModelsDebugRoute } from '../server/routes/models-debug.js';
import { readSavedConfig, getGhToken } from '../server/copilot/auth.js';

export async function startEvaluationRuntime(workspace, stateDirectory) {
  const { registerChatRoute } = await import('../server/routes/chat.js');
  const app = express();
  const nonce = crypto.randomBytes(32).toString('hex');
  const headers = { 'x-fauna-evaluation': nonce };
  app.use((req, res, next) => {
    if (req.get('x-fauna-evaluation') !== nonce) return res.status(403).json({ error: 'Evaluation runtime access denied' });
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  const runStore = createRunStore({ configDir: stateDirectory });
  const pendingRequests = new Set();
  const cancel = runId => {
    const run = runStore.get(runId);
    if (run && !['completed', 'failed', 'cancelled'].includes(run.status)) runStore.enqueueControl(runId, 'cancel');
  };
  const agentsDir = path.join(stateDirectory, 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });
  registerModelsDebugRoute(app, { readSavedConfig, getGhToken });
  registerChatRoute({
    get: app.get.bind(app),
    post(route, handler) {
      app.post(route, (req, res, next) => {
        const pending = Promise.resolve().then(() => handler(req, res, next));
        pendingRequests.add(pending);
        pending.then(() => pendingRequests.delete(pending), error => {
          pendingRequests.delete(pending);
          next(error);
        });
      });
    },
  }, {
    figma: { listFiles: () => [], getMcpTools: async () => [], log: () => {} },
    customMcp: null, workspaceRoot: workspace, agentsDir,
    userHome: stateDirectory, userConfigDir: stateDirectory, runStore,
    shellBin: process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || '/bin/sh',
    isWin: process.platform === 'win32', augmentedPath: process.env.PATH,
    getMainWindows: () => [],
  });
  const sourceHashes = Object.fromEntries([
    'server/routes/chat.js', 'server/lib/task-requirements.js', 'server/lib/task-coverage.js', 'server/lib/execution-recovery.js',
    'server/prompts/core-guidelines.js', 'server/prompts/context-gating.js', 'lib/browser-verification.js', 'public/js/browser.js',
    'self-tools.js', 'scripts/agent-quality-runtime.mjs',
  ].map(file => [file, crypto.createHash('sha256')
    .update(fs.readFileSync(new URL('../' + file, import.meta.url))).digest('hex')]));
  app.get('/api/agent-evaluation/capabilities', (_req, res) => res.json({
    schemaVersion: 1, isolatedMemory: true, sourceSha256: sourceHashes['server/routes/chat.js'], sourceHashes,
  }));
  const server = await new Promise((resolve, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    listener.once('error', reject);
  });
  return {
    endpoint: 'http://127.0.0.1:' + server.address().port,
    headers,
    cancel,
    async close() {
      for (const run of runStore.list()) cancel(run.id);
      try { await Promise.all(pendingRequests); }
      finally {
        await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    },
  };
}
