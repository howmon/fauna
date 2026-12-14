import crypto from 'node:crypto';
import { runtimeFetch } from '../copilot/native-https-fetch.js';
import { scrubSecrets } from './redactor.js';

const ACTIONS = [
  ['projects.list', 'GET', '/api/projects', 'List configured projects.'],
  ['projects.get', 'GET', '/api/projects/:projectId', 'Read the selected project, including defaultAgent, permissions and kanban settings.'],
  ['projects.create', 'POST', '/api/projects', 'Create a project. Body: name, description, rootPath?, defaultAgent?, kanban?, permissions?.'],
  ['projects.update', 'PATCH', '/api/projects/:projectId', 'Update project settings. Body: defaultAgent (agent slug), kanban (autopilot, concurrency, skillBindings), name, description, design, permissions. Read current settings first; merge nested settings.'],
  ['projects.delete', 'DELETE', '/api/projects/:projectId', 'Delete the selected project. Only when explicitly requested.'],
  ['board.get', 'GET', '/api/projects/:projectId/board', 'Read Kanban columns/cards and autopilot state.'],
  ['board.create', 'POST', '/api/projects/:projectId/workitems', 'Add a Kanban card. Body: title, body?, column?, assignee?, priority?, acceptance?, tags?, blockedBy?.'],
  ['board.update', 'PATCH', '/api/projects/:projectId/workitems/:id', 'Update a card. Body: title, body, assignee, priority, tags, acceptance, column.'],
  ['board.move', 'POST', '/api/projects/:projectId/workitems/:id/move', 'Move a card. Body: column, assignee?, claimedBy?. Forward workflow validation still applies.'],
  ['board.delete', 'DELETE', '/api/projects/:projectId/workitems/:id', 'Archive a card. Query hard=1 permanently deletes it; only when explicitly requested.'],
  ['board.emptyArchive', 'DELETE', '/api/projects/:projectId/workitems/archived', 'Permanently empty the archived column; only when explicitly requested.'],
  ['board.comment', 'POST', '/api/projects/:projectId/workitems/:id/comments', 'Comment on a card. Body: text, author?.'],
  ['board.prioritize', 'POST', '/api/projects/:projectId/prioritize', 'Prioritize the selected project backlog.'],
  ['agents.list', 'GET', '/api/agents', 'List installed agents and their slugs, prompts and capabilities.'],
  ['agents.get', 'GET', '/api/agents/:name', 'Read an installed agent.'],
  ['agents.save', 'POST', '/api/agent-builder/save', 'Create or edit an agent. Body: name (slug), displayName, description, systemPrompt, category?, skills?, agents?, subAgents?, tools?, permissions?. Set _editing=true only to edit an existing agent. Read it first and preserve existing fields.'],
  ['agents.prompt', 'POST', '/api/agents/:name/update-prompt', 'Update an agent prompt. Body: systemPrompt.'],
  ['agents.importFolder', 'POST', '/api/agents/import-folder', 'Import an agent already on this computer. Body: localPath, force?.'],
  ['agents.delete', 'DELETE', '/api/agents/:name', 'Delete an installed agent; only when explicitly requested.'],
  ['agents.tools', 'GET', '/api/agents/:name/tools', 'Read agent tool definitions.'],
  ['agents.scan', 'POST', '/api/agents/:name/scan', 'Scan an installed agent.'],
  ['store.list', 'GET', '/api/store/agents', 'Browse the agent store. Query: search, category, sort, page, limit.'],
  ['store.get', 'GET', '/api/store/agents/:name', 'Read an agent store listing.'],
  ['store.categories', 'GET', '/api/store/categories', 'List agent store categories.'],
  ['store.install', 'POST', '/api/store/agents/:name/install', 'Download and import an agent store ZIP into Fauna. Shell permission is required for the existing ZIP importer. Query force=1 explicitly replaces an installed agent. Authentication, if required, stays on desktop.'],
  ['mcp.list', 'GET', '/api/custom-mcp-servers', 'List MCP server configurations/status with secrets redacted.'],
  ['mcp.diagnostics', 'GET', '/api/custom-mcp-servers/diagnostics', 'Inspect MCP diagnostics. Query includeTools=true.'],
  ['mcp.add', 'POST', '/api/custom-mcp-servers', 'Add an MCP. Body: name, transport (http or stdio), url for http; command and args for stdio. Credentials must be configured on desktop.'],
  ['mcp.update', 'PUT', '/api/custom-mcp-servers/:id', 'Update MCP name, url, transport, command, args or enabled. Credentials stay desktop-only.'],
  ['mcp.start', 'POST', '/api/custom-mcp-servers/:id/start', 'Connect an MCP. Stdio requires shell permission; OAuth may require desktop sign-in.'],
  ['mcp.stop', 'POST', '/api/custom-mcp-servers/:id/stop', 'Stop an MCP connection.'],
  ['mcp.delete', 'DELETE', '/api/custom-mcp-servers/:id', 'Remove an MCP configuration; only when explicitly requested.'],
  ['skills.list', 'GET', '/api/skills', 'List installed skills.'],
  ['skills.get', 'GET', '/api/skills/:name/content', 'Read a skill.'],
  ['skills.import', 'POST', '/api/skills/import', 'Import a skill pack. Body: url (HTTPS or git), name?, force?. Requires shell permission for the existing importer.'],
  ['skills.save', 'PUT', '/api/skills/:name', 'Save a skill. Body: content (SKILL.md text).'],
  ['skills.delete', 'DELETE', '/api/skills/:name', 'Delete a skill; only when explicitly requested.'],
  ['tasks.list', 'GET', '/api/tasks', 'List desktop tasks. Full management includes tasks outside Telegram.'],
  ['tasks.get', 'GET', '/api/tasks/:id', 'Read a desktop task.'],
  ['tasks.create', 'POST', '/api/tasks', 'Create a task. Body: title, description, projectId?, agents?, kind?, schedule?, permissions?. Execution permissions cannot exceed Telegram grants.'],
  ['tasks.update', 'PUT', '/api/tasks/:id', 'Update a task; read it first and preserve settings. Execution permissions cannot exceed Telegram grants.'],
  ['tasks.run', 'POST', '/api/tasks/:id/run', 'Run a task within Telegram execution grants.'],
  ['tasks.pause', 'POST', '/api/tasks/:id/pause', 'Pause a task.'],
  ['tasks.resume', 'POST', '/api/tasks/:id/resume', 'Resume a task within Telegram execution grants.'],
  ['tasks.stop', 'POST', '/api/tasks/:id/stop', 'Stop a desktop task.'],
  ['tasks.delete', 'DELETE', '/api/tasks/:id', 'Delete a task; only when explicitly requested.'],
  ['tasks.steer', 'POST', '/api/tasks/:id/steer', 'Guide a running task. Body: message.'],
  ['runs.list', 'GET', '/api/agent-runs', 'List desktop AI runs.'],
  ['runs.get', 'GET', '/api/agent-runs/:id', 'Read an AI run.'],
  ['runs.control', 'POST', '/api/agent-runs/:id/controls', 'Guide or cancel a run. Body: action (steer, queue, interrupt or cancel), payload. Execution grants still apply.'],
  ['preferences.get', 'GET', '/api/preferences', 'Read Fauna playbook and agent preferences.'],
  ['preferences.update', 'PUT', '/api/preferences', 'Update Fauna preferences. Credentials and remote access remain desktop-only.'],
  ['models.list', 'GET', '/api/models', 'List available AI models.'],
  ['devServers.list', 'GET', '/api/dev-servers', 'List development servers.'],
  ['devServers.stop', 'POST', '/api/dev-servers/:id/kill', 'Stop a development server.'],
  ['devServers.restart', 'POST', '/api/dev-servers/:id/restart', 'Restart a development server; requires shell permission.'],
].map(([action, method, path, description]) => ({ action, method, path, description }));

export function isTelegramManagementMutation(action) {
  return ACTIONS.some(item => item.action === action && item.method !== 'GET');
}

export const TELEGRAM_MANAGEMENT_TOOL = {
  type: 'function',
  function: {
    name: 'fauna_manage',
    description: 'Manage Fauna from an authorized Telegram conversation: Kanban/cards, project agent/autopilot, installed agents and agent store, MCP, skills, tasks, runs, preferences and dev servers. Call action=discover first (optional category such as board or agents) to learn supported operations and exact body fields. Use native actions, not shell HTTP requests. Only take changes the user requests; report verified API results. Desktop-only credentials, sign-in and Telegram authorization cannot be changed.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'discover or an exact operation returned by discovery.' },
        category: { type: 'string', description: 'Optional discovery category, e.g. projects, board, agents, store, mcp, skills, tasks, runs.' },
        params: { type: 'object', description: 'Route parameters: projectId (defaults to selected project), id or name.' },
        body: { type: 'object', description: 'JSON request fields from discovery.' },
        query: { type: 'object', description: 'Optional scalar query fields from discovery.' },
      },
      required: ['action'],
    },
  },
};

const secretKey = key => /(?:token|secret|password|passwd|privatekey|apikey|authorization|authheader)$/.test(key.replace(/[_-]/g, '').toLowerCase())
  || ['env', 'environment', 'headers'].includes(key.toLowerCase());
const secretQuery = /([?&](?:token|api[_-]?key|password|secret|auth)=)[^&#\s]+/gi;
function redact(value) {
  if (typeof value === 'string') {
    let text = scrubSecrets(value).text.replace(secretQuery, '$1[REDACTED]');
    if (/^https?:\/\//i.test(text)) {
      try { const url = new URL(text); url.username = ''; url.password = ''; text = url.href; }
      catch { /* Non-URL descriptions still receive string redaction. */ }
    }
    return text;
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, secretKey(key) ? '[REDACTED]' : redact(item)]));
  return value;
}
function validateBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Management body must be a JSON object.');
  for (const [key, item] of Object.entries(value)) {
    if (secretKey(key)) throw new Error('Credentials and environment secrets must be configured on the desktop.');
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new Error('Invalid management field.');
    if (typeof item === 'string' && (scrubSecrets(item).mutated || /[?&](?:token|api[_-]?key|password|secret|auth)=/i.test(item) || /^https?:\/\/[^/]*@/i.test(item))) {
      throw new Error('Do not send credentials through Telegram. Configure them on the desktop.');
    }
    if (Array.isArray(item)) for (const child of item) { if (child && typeof child === 'object') validateBody(child); }
    else if (item && typeof item === 'object') validateBody(item);
  }
}
function checkExecution(permissions, grants, defaultShell = false) {
  if (((permissions?.shell ?? defaultShell) && !grants.shell) || (permissions?.browser && !grants.browser)) {
    throw new Error('This operation can run with shell/browser access beyond your Telegram grants. Enable the required Telegram permission on the desktop, or reduce the resource permissions first.');
  }
}

export function createTelegramManagement({ port, fetchImpl = runtimeFetch, onTaskStarted = () => undefined }) {
  const contexts = new Map();
  function issue({ userId, projectId, permissions, agentPermissions, signal }) {
    if (permissions.management !== true && permissions.browser !== true && permissions.inheritConversation !== true) return { headers: {}, dispose() {} };
    const token = crypto.randomBytes(32).toString('hex');
    const scope = { userId, projectId, permissions: { ...permissions }, agentPermissions: agentPermissions ? structuredClone(agentPermissions) : undefined, signal };
    contexts.set(token, scope);
    const dispose = () => { contexts.delete(token); signal.removeEventListener('abort', dispose); };
    signal.addEventListener('abort', dispose, { once: true });
    if (signal.aborted) dispose();
    return { headers: { 'x-fauna-telegram-management': token }, dispose };
  }
  function resolveAuthorization(req) {
    const ip = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (!['127.0.0.1', '::1'].includes(ip)) return null;
    const token = req.get('x-fauna-telegram-management');
    const scope = contexts.get(token);
    if (!scope || scope.signal.aborted) return null;
    return { token, scope };
  }
  function resolveBrowser(req) {
    return resolveAuthorization(req)?.scope.permissions.browser === true;
  }
  function resolveConversationPermissions(req) {
    const scope = resolveAuthorization(req)?.scope;
    if (scope?.permissions.inheritConversation !== true) return null;
    return { ...scope.permissions, agentPermissions: scope.agentPermissions };
  }
  function resolve(req) {
    const authorization = resolveAuthorization(req);
    if (!authorization || authorization.scope.permissions.management !== true) return null;
    const { token, scope } = authorization;
    function active() {
      if (contexts.get(token) !== scope || scope.signal.aborted) throw new Error('Telegram management authorization expired. Send a new message.');
    }
    async function request(method, path, body, query = {}, signal, binary = false) {
      active();
      const url = new URL(path, `http://127.0.0.1:${port}`);
      for (const [key, value] of Object.entries(query)) {
        if (!['string', 'number', 'boolean'].includes(typeof value) || secretKey(key)) throw new Error('Invalid management query field.');
        url.searchParams.set(key, String(value));
      }
      let response;
      try {
        response = await fetchImpl(url.href, {
          method, redirect: 'manual',
          headers: {
            'Content-Type': binary ? 'application/zip' : 'application/json',
            'x-fauna-actor': 'ai',
            ...(process.env.FAUNA_UI_NONCE ? { 'x-fauna-ui': process.env.FAUNA_UI_NONCE } : {}),
          },
          ...(body !== undefined ? { body: binary ? body : JSON.stringify(body) } : {}),
          signal: AbortSignal.any([scope.signal, signal, AbortSignal.timeout(120000)]),
        });
      } catch (error) {
        if (scope.signal.aborted || signal.aborted) throw error;
        throw new Error('Fauna management transport failed. Check the desktop app and try again.');
      }
      if (!response.ok) throw new Error(`Fauna management failed (HTTP ${response.status}). Check the resource and desktop sign-in. No success is confirmed.`);
      let result;
      try { result = await response.json(); }
      catch { throw new Error('Fauna management returned an invalid JSON response. No success is confirmed.'); }
      if (result?.ok === false || result?.error) throw new Error(`Fauna management failed: ${redact(String(result.error || 'operation rejected'))}`);
      return redact(result);
    }
    async function execute(args, signal) {
      active();
      if (args.action === 'discover') return {
        ok: true, actions: ACTIONS.filter(action => !args.category || action.action.startsWith(args.category + '.')),
        grants: scope.permissions, selectedProjectId: scope.projectId || null,
        limitations: 'Credentials, sign-in, Telegram authorization and native approval dialogs remain desktop-only. Shell/browser grants cannot be raised here.',
      };
      const action = ACTIONS.find(item => item.action === args.action);
      if (!action) throw new Error('Unknown management operation. Call fauna_manage with action=discover.');
      const params = { ...args.params };
      params.projectId ||= scope.projectId;
      if (action.path.includes(':projectId') && (!scope.projectId || params.projectId !== scope.projectId)) throw new Error('Select this project in the bot before modifying or inspecting it.');
      const path = action.path.replace(/:(\w+)/g, (_match, key) => {
        const value = params[key];
        if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,179}$/.test(value)) throw new Error(`Provide a valid ${key} from the resource list.`);
        return encodeURIComponent(value);
      });
      let body = args.body;
      if (body !== undefined) { validateBody(body); body = structuredClone(body); }
      if (body?.permissions) checkExecution(body.permissions, scope.permissions, ['projects.update', 'tasks.update'].includes(args.action));
      const needsShell = ['store.install', 'skills.import', 'devServers.restart'].includes(args.action);
      if (needsShell && !scope.permissions.shell) throw new Error('This operation requires Telegram shell permission. Enable it on the desktop.');
      if (args.action.startsWith('mcp.')) {
        let server = body;
        if (params.id && ['mcp.update', 'mcp.start'].includes(args.action)) {
          const servers = await request('GET', '/api/custom-mcp-servers', undefined, {}, signal);
          server = { ...servers.find(item => item.id === params.id), ...body };
        }
        if (server?.transport === 'stdio' && !scope.permissions.shell) throw new Error('Stdio MCP configuration and startup require Telegram shell permission.');
      }
      if (['tasks.create', 'projects.create'].includes(args.action)) {
        body ||= {};
        body.permissions = { ...body.permissions, shell: scope.permissions.shell === true && body.permissions?.shell !== false, browser: scope.permissions.browser === true && body.permissions?.browser === true };
      }
      if (['tasks.update', 'tasks.run', 'tasks.resume'].includes(args.action)) {
        const task = await request('GET', `/api/tasks/${encodeURIComponent(params.id)}`, undefined, {}, signal);
        checkExecution(body?.permissions || task.permissions, scope.permissions, true);
      }
      if ((args.action.startsWith('board.') && action.method !== 'GET') || args.action === 'projects.update') {
        const project = await request('GET', `/api/projects/${encodeURIComponent(params.projectId)}`, undefined, {}, signal);
        if ((body?.kanban?.autopilot ?? project.kanban?.autopilot) !== false) checkExecution(body?.permissions || project.permissions, scope.permissions, true);
      }
      if (args.action === 'runs.control' && body?.action !== 'cancel' && body?.action !== 'interrupt') {
        const run = await request('GET', `/api/agent-runs/${encodeURIComponent(params.id)}`, undefined, {}, signal);
        checkExecution({ shell: run.capabilitySnapshot?.shell !== false, browser: run.capabilitySnapshot?.browser !== false }, scope.permissions);
      }
      if (args.action === 'store.install') {
        active();
        const zip = await fetchImpl(`http://127.0.0.1:${port}/api/store/agents/${encodeURIComponent(params.name)}/zip`, { signal: AbortSignal.any([scope.signal, signal, AbortSignal.timeout(120000)]), redirect: 'manual' });
        if (!zip.ok || !(zip.headers.get('content-type') || '').includes('zip')) throw new Error('Agent download failed or requires desktop sign-in. Nothing was imported.');
        const bytes = new Uint8Array(await zip.arrayBuffer());
        if (bytes.byteLength > 10 * 1024 * 1024) throw new Error('The agent archive exceeds the 10 MB import limit.');
        const installed = await request('POST', '/api/agents/import', bytes, args.query || {}, signal, true);
        const agent = await request('GET', `/api/agents/${encodeURIComponent(installed.name)}`, undefined, {}, signal);
        return { ok: true, action: args.action, verified: true, data: { name: agent.name, displayName: agent.displayName } };
      }
      const result = await request(action.method, path, body, args.query || {}, signal);
      let telegramNotification;
      if (['tasks.create', 'tasks.run', 'tasks.resume'].includes(args.action)) {
        const taskId = args.action === 'tasks.create' ? result.id : params.id;
        if (typeof taskId !== 'string') throw new Error('Fauna did not return a task ID for notification tracking. Check the task on desktop.');
        telegramNotification = onTaskStarted({ taskId, userId: scope.userId });
      }
      if (args.action === 'agents.save') {
        const agent = await request('GET', `/api/agents/${encodeURIComponent(result.name)}`, undefined, {}, signal);
        const serialized = JSON.stringify(agent);
        return serialized.length > 48000
          ? { ok: true, action: args.action, verified: true, truncated: true, resultPreview: serialized.slice(0, 40000), note: 'Installed agent verified; inspect the full manifest on desktop.' }
          : { ok: true, action: args.action, verified: true, data: agent };
      }
      const serialized = JSON.stringify(result);
      return serialized.length > 48000
        ? { ok: true, action: args.action, telegramNotification, truncated: true, resultPreview: serialized.slice(0, 40000), note: 'Large result; narrow the request or inspect the full resource on desktop.' }
        : { ok: true, action: args.action, telegramNotification, data: result };
    }
    return { execute };
  }
  return { issue, resolve, resolveBrowser, resolveConversationPermissions };
}
