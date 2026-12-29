import crypto from 'node:crypto';

const digest = value => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);
export const OUTPUT_FILE_RE = /^(?:(?<project>[a-f0-9]{24})-(?<conversation>[a-f0-9]{24})-(?<run>[a-f0-9]{24})-(?:[a-f0-9]{24}-)?)?(?<hash>[a-f0-9]{12})\.txt$/;

export function normalizeOutputScope(scope) {
  if (scope == null) return null;
  for (const key of ['projectId', 'runId', 'conversationId']) {
    const value = scope[key];
    if (key === 'conversationId' && value == null) continue;
    if (typeof value !== 'string' || !value || value.length > 512) {
      throw new TypeError(`Output scope ${key} must be a nonempty string of at most 512 characters.`);
    }
  }
  return { projectId: scope.projectId, conversationId: scope.conversationId || null, runId: scope.runId };
}

export function validOutputHash(hash) {
  return typeof hash === 'string' && /^[a-f0-9]{12}$/i.test(hash);
}

export function outputFileName(hash, scope, observation) {
  if (!validOutputHash(hash)) {
    throw new TypeError('Expected a 12-character hexadecimal output hash.');
  }
  const normalized = normalizeOutputScope(scope);
  const prefix = normalized ? [normalized.projectId, normalized.conversationId || '', normalized.runId].map(digest).join('-') + '-' : '';
  const key = normalized && observation?.callId
    ? digest(JSON.stringify([observation.callId, observation.stepId])) + '-' : '';
  return `${prefix}${key}${hash.toLowerCase()}.txt`;
}

export function matchesOutputScope(name, scope, visibility = 'conversation') {
  if (!['run', 'conversation', 'project'].includes(visibility)) throw new TypeError('Unknown output search scope.');
  const match = OUTPUT_FILE_RE.exec(name);
  if (!match) return false;
  const normalized = normalizeOutputScope(scope);
  if (!normalized) return !match.groups.project;
  if (match.groups.project !== digest(normalized.projectId)) return false;
  if (visibility === 'project') return true;
  if (match.groups.conversation !== digest(normalized.conversationId || '')) return false;
  return visibility === 'conversation' && normalized.conversationId != null
    ? true : match.groups.run === digest(normalized.runId);
}
