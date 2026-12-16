// Conversation-scoped Playwright MCP bridge. MCP is an implementation detail:
// callers interact with the bounded session host and never forward arbitrary
// tool names directly to a shared subprocess.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createPlaywrightSessionHost } from '../lib/playwright-session-host.js';

const DEFAULT_SESSION_ID = 'desktop-default';

function parseList(value) {
  return String(value || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
}

function parseOriginList(value) {
  return String(value || '').split(',').map(item => item.trim()).filter(Boolean);
}

function requestIdentity(body = {}) {
  return {
    sessionId: body.sessionId || body.conversationId || DEFAULT_SESSION_ID,
    projectId: body.projectId || null,
    runId: body.runId || null,
  };
}

function safeDirectoryName(value) {
  return Buffer.from(String(value)).toString('base64url').slice(0, 80) || DEFAULT_SESSION_ID;
}

export function registerPlaywrightMcpRoutes(app, deps = {}) {
  const {
    express,
    require,
    isWin = process.platform === 'win32',
    runtimeDir = process.cwd(),
    createClient: injectedCreateClient = null,
  } = deps;

  let installInProgress = false;
  let installError = null;

  function resolveRuntime() {
    const packagePath = require.resolve('@playwright/mcp/package.json');
    const cliPath = path.join(path.dirname(packagePath), 'cli.js');
    const stdioPath = require.resolve('@modelcontextprotocol/sdk/client/stdio.js');
    const clientPath = require.resolve('@modelcontextprotocol/sdk/client/index.js');
    return { cliPath, stdioPath, clientPath };
  }

  function availability() {
    try {
      const { cliPath } = resolveRuntime();
      return { available: true, cliPath };
    } catch (error) {
      return { available: false, error: error.message };
    }
  }

  async function createClient(identity) {
    const { cliPath, stdioPath, clientPath } = resolveRuntime();
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import(clientPath),
      import(stdioPath),
    ]);
    const sessionDir = path.join(runtimeDir, 'browser-sessions', safeDirectoryName(identity.sessionId));
    fs.mkdirSync(sessionDir, { recursive: true });
    const allowedOrigins = parseOriginList(process.env.FAUNA_BROWSER_ALLOWED_ORIGINS);
    const blockedOrigins = parseOriginList(process.env.FAUNA_BROWSER_BLOCKED_ORIGINS);
    const configPath = path.join(sessionDir, 'playwright-mcp.json');
    const config = {
      browser: { isolated: true, launchOptions: { headless: true } },
      capabilities: ['core', 'network'],
      outputDir: sessionDir,
    };
    if (allowedOrigins.length || blockedOrigins.length) config.network = { allowedOrigins, blockedOrigins };
    fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, '--config', configPath],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'fauna-browser-host', version: '2.2.5' },
      { capabilities: {} },
    );
    await client.connect(transport);
    return {
      callTool: (tool, args) => client.callTool({ name: tool, arguments: args || {} }),
      close: async () => {
        try { await client.close(); } catch (_) {
          try { await transport.close(); } catch (_) {}
        }
        fs.rmSync(sessionDir, { recursive: true, force: true });
      },
    };
  }

  const host = createPlaywrightSessionHost({
    createClient: injectedCreateClient || createClient,
    policy: {
      allowedHosts: parseList(process.env.FAUNA_BROWSER_ALLOWED_HOSTS),
      deniedHosts: parseList(process.env.FAUNA_BROWSER_DENIED_HOSTS),
    },
  });

  function sendError(res, error) {
    const status = /not found/i.test(error.message) ? 404
      : /approval|not approved/i.test(error.message) ? 403
        : /unsupported|must|required|not allowed|denied|too large|absolute|credentials/i.test(error.message) ? 400
          : 500;
    res.status(status).json({ ok: false, error: error.message });
  }

  app.get('/api/playwright-mcp/status', (_req, res) => {
    res.json({
      ...availability(),
      installInProgress,
      installError,
      architecture: 'conversation-scoped',
      ...host.status(),
    });
  });

  app.post('/api/playwright-mcp/start', express.json(), async (req, res) => {
    try {
      const result = await host.call(requestIdentity(req.body), 'browser_snapshot', {}, { deferMs: 30_000 });
      if (result.deferred) return res.status(202).json({ ok: true, ...result });
      res.json({ ok: true, sessionId: result.sessionId, result: result.result });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/playwright-mcp/call', express.json({ limit: '300kb' }), async (req, res) => {
    const abortController = new AbortController();
    const abort = () => abortController.abort();
    req.on('aborted', abort);
    res.on('close', abort);
    try {
      const { tool, args = {}, deferMs } = req.body || {};
      const result = await host.call(requestIdentity(req.body), tool, args, { deferMs, signal: abortController.signal });
      if (result.deferred) return res.status(202).json({ ok: true, ...result });
      res.json(result.result);
    } catch (error) {
      if (!abortController.signal.aborted && !res.headersSent) sendError(res, error);
    } finally {
      req.off?.('aborted', abort);
      res.off?.('close', abort);
    }
  });

  app.post('/api/playwright-mcp/wait', express.json(), async (req, res) => {
    try {
      const result = await host.wait(requestIdentity(req.body), req.body?.resultId, { waitMs: req.body?.waitMs });
      if (result.deferred) return res.status(202).json({ ok: true, ...result });
      res.json(result.result);
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/playwright-mcp/cancel', express.json(), async (req, res) => {
    try {
      const cancelled = await host.cancel(requestIdentity(req.body), req.body?.resultId);
      res.json({ ok: true, cancelled });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/playwright-mcp/uploads/approve', express.json({ limit: '100kb' }), async (req, res) => {
    try {
      const paths = await host.approveUploads(requestIdentity(req.body), req.body?.paths);
      res.json({ ok: true, paths });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/playwright-mcp/dispose', express.json(), async (req, res) => {
    try {
      await host.dispose(requestIdentity(req.body));
      res.json({ ok: true });
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/playwright-mcp/install', express.json(), (_req, res) => {
    if (installInProgress) return res.status(409).json({ ok: false, error: 'Browser installation already in progress' });
    installInProgress = true;
    installError = null;
    setImmediate(() => {
      try {
        const playwrightCli = require.resolve('playwright-core/cli');
        const result = spawnSync(process.execPath, [playwrightCli, 'install', 'chromium'], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          encoding: 'utf8',
          timeout: 10 * 60 * 1000,
          windowsHide: isWin,
        });
        if (result.status !== 0) installError = result.stderr || result.stdout || `Installer exited ${result.status}`;
      } catch (error) {
        installError = error.message;
      } finally {
        installInProgress = false;
      }
    });
    res.json({ ok: true, status: 'installing' });
  });

  async function callTool(tool, args = {}, identity = {}) {
    const scopedIdentity = requestIdentity(identity);
    const result = await host.call(scopedIdentity, tool, args, { deferMs: 1_000, signal: identity.signal });
    if (!result.deferred) return result.result;
    const completed = await host.wait(scopedIdentity, result.resultId, { waitMs: 60_000 });
    if (completed.deferred) throw new Error(`Browser operation is still running: ${result.resultId}`);
    return completed.result;
  }

  async function prewarm() {
    const identity = { sessionId: DEFAULT_SESSION_ID };
    const result = await host.call(identity, 'browser_snapshot', {}, { deferMs: 30_000 });
    if (!result.deferred) return result.result;
    const completed = await host.wait(identity, result.resultId, { waitMs: 30_000 });
    if (completed.deferred) throw new Error('Playwright MCP prewarm timed out');
    return completed.result;
  }

  return {
    callTool,
    prewarm,
    reset: identity => host.dispose(requestIdentity(identity || {})),
    cleanup: () => host.disposeAll(),
    status: () => ({ ...availability(), ...host.status() }),
  };
}