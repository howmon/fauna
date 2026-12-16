import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export class TaskScopeError extends Error {
  constructor(code, message, value = null) {
    super(message);
    this.name = 'TaskScopeError';
    this.code = code;
    this.value = value;
    this.recoverable = true;
  }
}

function expandHome(value) {
  if (value === '~') return os.homedir();
  if (typeof value === 'string' && value.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function isPackagedResource(candidate) {
  return candidate.split(path.sep).some(part => part === 'app.asar' || part.endsWith('.asar'));
}

export async function canonicalDirectory(value, { label = 'task scope' } = {}) {
  if (!value || typeof value !== 'string') {
    throw new TaskScopeError('scope_missing', `${label} directory is required`, value);
  }
  const resolved = path.resolve(expandHome(value));
  if (isPackagedResource(resolved)) {
    throw new TaskScopeError('scope_packaged_resource', `${label} cannot use packaged application resources`, value);
  }
  let real;
  let stat;
  try {
    real = await fs.realpath(resolved);
    stat = await fs.stat(real);
  } catch (error) {
    throw new TaskScopeError('scope_unavailable', `${label} is not available: ${resolved}`, value);
  }
  if (!stat.isDirectory()) {
    throw new TaskScopeError('scope_not_directory', `${label} must be a directory: ${resolved}`, value);
  }
  return real;
}

export function pathWithinRoot(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export async function resolveTaskScope({
  explicitCwd = null,
  projectRoot = null,
  conversationRoot = null,
  creationDestination = null,
  readOnly = false,
  projectId = null,
  conversationId = null,
  authorizedRoots = [],
} = {}) {
  const candidates = [
    ['explicit', explicitCwd],
    ['project', projectRoot],
    ['conversation', conversationRoot],
    ['creation', creationDestination],
    ...(readOnly ? [['home', os.homedir()]] : []),
  ].filter(([, value]) => value);

  if (!candidates.length) {
    throw new TaskScopeError('scope_selection_required', 'Choose a destination before creating or modifying files');
  }

  const [source, selected] = candidates[0];
  const root = await canonicalDirectory(selected, { label: 'task scope' });
  const roots = [];
  for (const candidate of [selected, ...authorizedRoots]) {
    const canonical = await canonicalDirectory(candidate, { label: 'authorized root' });
    if (!roots.includes(canonical)) roots.push(canonical);
  }
  if (!roots.includes(root)) roots.unshift(root);

  return Object.freeze({
    root,
    roots: Object.freeze(roots),
    source,
    projectId: projectId || null,
    conversationId: conversationId || null,
    revision: 0,
    writable: !readOnly,
  });
}

export async function createScopedScratch(scope, { prefix = 'fauna-' } = {}) {
  if (!scope?.conversationId) {
    throw new TaskScopeError('scratch_scope_required', 'Conversation scope is required for temporary files');
  }
  const base = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return Object.freeze({ root: await fs.realpath(base), owner: scope.conversationId });
}
