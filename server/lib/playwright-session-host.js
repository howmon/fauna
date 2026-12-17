import crypto from 'node:crypto';
import path from 'node:path';

const DEFAULT_SESSION_ID = 'desktop-default';
const DEFAULT_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_DEFER_MS = 15 * 1000;
const DEFAULT_WAIT_MS = 30 * 1000;
const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_MAX_RESULT_CHARS = 200_000;

export const PLAYWRIGHT_TOOL_ALLOWLIST = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_navigate_forward',
  'browser_reload',
  'browser_click',
  'browser_hover',
  'browser_drag',
  'browser_fill_form',
  'browser_type',
  'browser_press_key',
  'browser_select_option',
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_mouse_wheel',
  'browser_evaluate',
  'browser_tabs',
  'browser_console_messages',
  'browser_console_clear',
  'browser_network_requests',
  'browser_wait_for',
  'browser_handle_dialog',
  'browser_file_upload',
]);

const SENSITIVE_TOOLS = new Set(['browser_evaluate']);
const MUTATING_TOOLS = new Set([
  'browser_navigate', 'browser_navigate_back', 'browser_navigate_forward',
  'browser_reload', 'browser_click', 'browser_hover', 'browser_drag',
  'browser_fill_form', 'browser_type', 'browser_press_key', 'browser_select_option',
  'browser_mouse_wheel', 'browser_evaluate', 'browser_handle_dialog',
  'browser_file_upload',
]);

function sanitizeSessionId(value) {
  const sessionId = String(value || DEFAULT_SESSION_ID).trim();
  if (!sessionId || sessionId.length > 200) throw new Error('A valid browser sessionId is required');
  return sessionId;
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
}

function assertSafeUrl(value, policy = {}) {
  let url;
  try { url = new URL(String(value)); } catch (_) { throw new Error('Browser URL must be absolute'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Browser URL scheme is not allowed: ${url.protocol}`);
  if (url.username || url.password) throw new Error('Credentials in browser URLs are not allowed');
  const hostname = url.hostname.toLowerCase();
  if ((policy.deniedHosts || []).some(host => hostname === host || hostname.endsWith(`.${host}`))) {
    throw new Error(`Browser host is denied: ${hostname}`);
  }
  if (policy.allowedHosts?.length && !policy.allowedHosts.some(host => hostname === host || hostname.endsWith(`.${host}`))) {
    throw new Error(`Browser host is not allowed: ${hostname}`);
  }
}

function extractUploadPaths(args) {
  const values = args.paths || args.files || (args.path ? [args.path] : []);
  if (!Array.isArray(values) || values.length === 0) throw new Error('File upload requires at least one path');
  return values.map(value => {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('Upload paths must be absolute');
    return path.resolve(value);
  });
}

function validateToolCall(tool, args, session, policy) {
  if (!PLAYWRIGHT_TOOL_ALLOWLIST.has(tool)) throw new Error(`Unsupported browser tool: ${tool}`);
  assertPlainObject(args, 'Browser tool arguments');
  let encoded;
  try { encoded = JSON.stringify(args); } catch (_) { throw new Error('Browser tool arguments must be serializable'); }
  if (encoded.length > 256_000) throw new Error('Browser tool arguments are too large');
  if (tool === 'browser_navigate') assertSafeUrl(args.url, policy);
  if (SENSITIVE_TOOLS.has(tool) && !args.__faunaApproved) {
    throw new Error(`${tool} requires explicit user approval`);
  }
  if (tool === 'browser_file_upload') {
    const uploadPaths = extractUploadPaths(args);
    for (const uploadPath of uploadPaths) {
      if (!session.uploadGrants.has(uploadPath)) throw new Error(`Upload path is not approved: ${uploadPath}`);
    }
    uploadPaths.forEach(uploadPath => session.uploadGrants.delete(uploadPath));
  }
  const cleanArgs = { ...args };
  delete cleanArgs.__faunaApproved;
  return cleanArgs;
}

function truncateValue(value, remaining) {
  if (remaining.count <= 0) return '[truncated]';
  if (typeof value === 'string') {
    if (value.length <= remaining.count) {
      remaining.count -= value.length;
      return value;
    }
    const truncated = value.slice(0, Math.max(0, remaining.count));
    remaining.count = 0;
    return `${truncated}\n[truncated]`;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 200).map(item => truncateValue(item, remaining));
    if (value.length > 200) items.push(`[${value.length - 200} items truncated]`);
    return items;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value);
    const boundedEntries = entries.slice(0, 200).map(([key, item]) => [key, truncateValue(item, remaining)]);
    if (entries.length > 200) boundedEntries.push(['_truncatedKeys', entries.length - 200]);
    return Object.fromEntries(boundedEntries);
  }
  return value;
}

function normalizeResult(result, session, tool, maxResultChars) {
  const bounded = truncateValue(result, { count: maxResultChars });
  const snapshotSource = JSON.stringify(bounded?.content || bounded?.structuredContent || bounded || null);
  const snapshotHash = crypto.createHash('sha256').update(snapshotSource).digest('hex').slice(0, 16);
  const unchanged = snapshotHash === session.lastSnapshotHash;
  session.lastSnapshotHash = snapshotHash;
  const text = Array.isArray(bounded?.content)
    ? bounded.content.filter(item => item?.type === 'text').map(item => item.text || '').join('\n')
    : snapshotSource;
  const references = [...text.matchAll(/\bref=([^\]\s]+)/g)].map(match => match[1]).slice(0, 500);
  const url = text.match(/^[-# ]*Page URL:\s*(.+)$/mi)?.[1]?.trim() || null;
  const title = text.match(/^[-# ]*Page Title:\s*(.+)$/mi)?.[1]?.trim() || null;
  return {
    ...bounded,
    _fauna: {
      sessionId: session.id,
      tool,
      snapshotHash,
      unchanged,
      mutating: MUTATING_TOOLS.has(tool),
      references,
      page: { url, title },
    },
  };
}

export function createPlaywrightSessionHost({
  createClient,
  now = () => Date.now(),
  idleMs = DEFAULT_IDLE_MS,
  deferMs = DEFAULT_DEFER_MS,
  waitMs = DEFAULT_WAIT_MS,
  maxSessions = DEFAULT_MAX_SESSIONS,
  maxResultChars = DEFAULT_MAX_RESULT_CHARS,
  policy = {},
} = {}) {
  if (typeof createClient !== 'function') throw new Error('createClient is required');
  const sessions = new Map();
  let closed = false;
  let sessionMutation = Promise.resolve();

  async function closeSession(session, reason = 'disposed') {
    if (!session || session.closed) return;
    session.closed = true;
    sessions.delete(session.id);
    for (const operation of session.operations.values()) {
      operation.cancelled = true;
      operation.rejectCancellation?.(new Error('Browser operation was cancelled'));
    }
    session.operations.clear();
    try { await session.clientPromise.then(client => client.close?.(reason)); } catch (_) {}
  }

  async function evictIdle() {
    const cutoff = now() - idleMs;
    const stale = [...sessions.values()].filter(session => session.lastActivity < cutoff && session.operations.size === 0);
    await Promise.all(stale.map(session => closeSession(session, 'idle')));
  }

  async function getSession(identity = {}) {
    let releaseMutation;
    const previousMutation = sessionMutation;
    sessionMutation = new Promise(resolve => { releaseMutation = resolve; });
    await previousMutation;
    try {
      if (closed) throw new Error('Browser session host is closed');
      const id = sanitizeSessionId(identity.sessionId);
      await evictIdle();
      let session = sessions.get(id);
      if (session) {
        session.lastActivity = now();
        return session;
      }
      if (sessions.size >= maxSessions) {
        const oldest = [...sessions.values()].sort((a, b) => a.lastActivity - b.lastActivity)[0];
        await closeSession(oldest, 'capacity');
      }
      session = {
        id,
        projectId: identity.projectId || null,
        runId: identity.runId || null,
        createdAt: now(),
        lastActivity: now(),
        clientPromise: null,
        queue: Promise.resolve(),
        operations: new Map(),
        uploadGrants: new Set(),
        lastSnapshotHash: null,
        closed: false,
      };
      session.clientPromise = Promise.resolve().then(() => createClient({
        sessionId: id,
        projectId: session.projectId,
        runId: session.runId,
      }));
      sessions.set(id, session);
      return session;
    } finally {
      releaseMutation();
    }
  }

  async function call(identity, tool, args = {}, options = {}) {
    const session = await getSession(identity);
    const cleanArgs = validateToolCall(tool, args, session, policy);
    const resultId = crypto.randomUUID();
    const operation = { id: resultId, tool, settled: false, cancelled: false, result: null, error: null, promise: null, rejectCancellation: null };
    const execute = async () => {
      if (operation.cancelled || session.closed) throw new Error('Browser operation was cancelled');
      const client = await session.clientPromise;
      const result = await client.callTool(tool, cleanArgs);
      if (operation.cancelled || session.closed) throw new Error('Browser operation was cancelled');
      return normalizeResult(result, session, tool, maxResultChars);
    };
    const workPromise = session.queue.then(execute);
    const cancellationPromise = new Promise((_, reject) => { operation.rejectCancellation = reject; });
    operation.promise = Promise.race([workPromise, cancellationPromise]);
    workPromise.catch(() => {});
    session.queue = operation.promise.catch(() => {});
    const abortSignal = options.signal;
    const onAbort = () => {
      operation.cancelled = true;
      void closeSession(session, 'cancelled');
    };
    if (abortSignal) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener('abort', onAbort, { once: true });
    }
    operation.promise.then(
      result => { operation.settled = true; operation.result = result; },
      error => { operation.settled = true; operation.error = error; },
    ).finally(() => abortSignal?.removeEventListener('abort', onAbort));
    session.operations.set(resultId, operation);
    const timeoutMs = Math.max(0, Number(options.deferMs ?? deferMs));
    const completed = await Promise.race([
      operation.promise.then(() => true, () => true),
      new Promise(resolve => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!completed) return { deferred: true, resultId, sessionId: session.id };
    session.operations.delete(resultId);
    if (operation.error) throw operation.error;
    return { deferred: false, result: operation.result, sessionId: session.id };
  }

  async function wait(identity, resultId, options = {}) {
    const session = sessions.get(sanitizeSessionId(identity.sessionId));
    const operation = session?.operations.get(String(resultId || ''));
    if (!operation) throw new Error('Deferred browser result was not found for this session');
    const timeoutMs = Math.max(0, Number(options.waitMs ?? waitMs));
    const completed = operation.settled || await Promise.race([
      operation.promise.then(() => true, () => true),
      new Promise(resolve => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    if (!completed) return { deferred: true, resultId: operation.id, sessionId: session.id };
    session.operations.delete(operation.id);
    if (operation.error) throw operation.error;
    return { deferred: false, result: operation.result, sessionId: session.id };
  }

  async function cancel(identity, resultId) {
    const session = sessions.get(sanitizeSessionId(identity.sessionId));
    const operation = session?.operations.get(String(resultId || ''));
    if (!operation) return false;
    operation.cancelled = true;
    await closeSession(session, 'cancelled');
    return true;
  }

  async function approveUploads(identity, paths) {
    const session = await getSession(identity);
    const uploadPaths = extractUploadPaths({ paths });
    uploadPaths.forEach(uploadPath => session.uploadGrants.add(uploadPath));
    return uploadPaths;
  }

  async function dispose(identity) {
    const session = sessions.get(sanitizeSessionId(identity.sessionId));
    await closeSession(session);
  }

  async function disposeAll() {
    if (closed) return;
    closed = true;
    await Promise.all([...sessions.values()].map(session => closeSession(session, 'shutdown')));
  }

  function status() {
    return {
      enabled: true,
      activeSessions: sessions.size,
      sessions: [...sessions.values()].map(session => ({
        sessionId: session.id,
        projectId: session.projectId,
        runId: session.runId,
        createdAt: session.createdAt,
        lastActivity: session.lastActivity,
        pendingOperations: session.operations.size,
      })),
      allowedTools: [...PLAYWRIGHT_TOOL_ALLOWLIST],
    };
  }

  return { call, wait, cancel, approveUploads, dispose, disposeAll, status };
}
