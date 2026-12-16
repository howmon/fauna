import { estimateTokens } from './token-budget.js';
import { formatActivityEvidence } from './summarize-history.js';
import crypto from 'node:crypto';

const COMPACTED_TOOL_PREFIX = '[Earlier tool result compacted for model context';

function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n');
  }
  return '';
}

function messageDigest(message) {
  return crypto.createHash('sha256')
    .update(`${message?.role || ''}\0${messageText(message)}`)
    .digest('hex')
    .slice(0, 20);
}

export function createSummaryAnchor(message) {
  if (!message || typeof message !== 'object') return null;
  return {
    turnId: typeof message.turnId === 'string' ? message.turnId : null,
    role: message.role || null,
    digest: messageDigest(message),
  };
}

export function summaryAnchorsMatch(left, right) {
  if (!left || !right) return false;
  if (left.turnId && right.turnId) {
    return left.turnId === right.turnId && (!left.role || !right.role || left.role === right.role);
  }
  return !!left.digest && left.digest === right.digest;
}

export function shouldSkipFailedCompaction(compaction, attemptedAnchor) {
  return compaction?.outcome === 'failed' &&
    summaryAnchorsMatch(compaction.attemptedAnchor, attemptedAnchor);
}

export function projectMessagesAfterSummaryAnchor(messages, anchor) {
  const list = Array.isArray(messages) ? messages : [];
  if (!anchor || !list.length) return list;
  let anchorIndex = -1;
  for (let index = list.length - 1; index >= 0; index--) {
    const message = list[index];
    const turnMatches = anchor.turnId && message?.turnId === anchor.turnId &&
      (!anchor.role || message.role === anchor.role);
    const digestMatches = anchor.digest && messageDigest(message) === anchor.digest;
    if (turnMatches || digestMatches) {
      anchorIndex = index;
      break;
    }
  }
  if (anchorIndex < 0) return list;
  if (anchorIndex === 0) return list.slice(1);
  return [list[0], ...list.slice(anchorIndex + 1)];
}

export function shouldStartBackgroundCompaction({ contextTokens, capacityTokens, cacheWarm }) {
  if (!Number.isFinite(contextTokens) || !Number.isFinite(capacityTokens) || capacityTokens <= 0) return false;
  const ratio = contextTokens / capacityTokens;
  return ratio >= (cacheWarm ? 0.80 : 0.90);
}

function uniqueLines(lines) {
  const seen = new Set();
  return lines.filter(line => {
    const key = line.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function clipLine(line, limit = 240) {
  if (line.length <= limit) return line;
  const marker = ' ... ';
  const side = Math.floor((limit - marker.length) / 2);
  return line.slice(0, side) + marker + line.slice(-side);
}

function compactToolContent(content, toolName, maxChars = 1600) {
  const text = String(content || '');
  if (text.startsWith(COMPACTED_TOOL_PREFIX)) return text.slice(0, maxChars);
  const lines = text.split(/\r?\n/);
  const diagnostic = lines.filter(line =>
    /\b(?:error|failed|failure|passed|success|exit(?: code)?|warning|warn|tests?|built|created|updated|deleted|not found|timeout|timed out)\b/i.test(line));
  const selected = uniqueLines([
    ...diagnostic.slice(-10),
    ...lines.slice(0, 3),
    ...lines.slice(-5),
  ]).map(line => clipLine(line));
  const header = `${COMPACTED_TOOL_PREFIX}: ${toolName || 'tool'}, ${text.length} original chars]`;
  const body = selected.join('\n');
  const available = Math.max(0, maxChars - header.length - 1);
  return header + (body ? '\n' + body.slice(0, available) : '');
}

export function projectStoredMessages(messages, {
  recentActivityMessages = 2,
  maxActivityEntries = 8,
  maxActivityOutputChars = 320,
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  let activityMessagesRemaining = Math.max(0, recentActivityMessages);
  const includeActivity = new Set();
  for (let index = list.length - 1; index >= 0 && activityMessagesRemaining > 0; index--) {
    if (Array.isArray(list[index]?.activity) && list[index].activity.length) {
      includeActivity.add(index);
      activityMessagesRemaining--;
    }
  }

  return list.map((stored, index) => {
    const message = {
      role: stored.role,
      content: stored.content,
    };
    if (stored.name) message.name = stored.name;
    if (stored.tool_call_id) message.tool_call_id = stored.tool_call_id;
    if (Array.isArray(stored.tool_calls)) message.tool_calls = stored.tool_calls;
    if (includeActivity.has(index) && typeof message.content === 'string') {
      message.content += formatActivityEvidence(stored.activity, {
        maxEntries: maxActivityEntries,
        maxOutputChars: maxActivityOutputChars,
      });
    }
    return message;
  });
}
export function compactLiveToolContext(messages, {
  maxToolTokens = 16000,
  keepRecent = 6,
  compactedResultChars = 1600,
  maxResultFraction = 0.50,
} = {}) {
  if (!Array.isArray(messages)) return { compacted: 0, beforeTokens: 0, afterTokens: 0 };
  const callNames = new Map();
  for (const message of messages) {
    for (const call of message?.tool_calls || []) {
      if (call?.id) callNames.set(call.id, call.function?.name || 'tool');
    }
  }

  const tools = messages
    .map((message, index) => ({ message, index, tokens: message?.role === 'tool' ? estimateTokens(message) : 0 }))
    .filter(entry => entry.tokens > 0);
  const beforeTokens = tools.reduce((sum, entry) => sum + entry.tokens, 0);
  const maxResultTokens = Math.max(28, Math.floor(maxToolTokens * maxResultFraction));
  if (beforeTokens <= maxToolTokens && tools.every(entry => entry.tokens <= maxResultTokens)) {
    return { compacted: 0, beforeTokens, afterTokens: beforeTokens };
  }

  const minimumResultTokens = 28;
  const allocationTarget = Math.floor(maxToolTokens * 0.90);
  let remainingTokens = Math.max(allocationTarget, tools.length * minimumResultTokens);
  let compacted = 0;
  for (let position = tools.length - 1; position >= 0; position--) {
    const entry = tools[position];
    const recency = tools.length - 1 - position;
    const olderResultReserve = position * minimumResultTokens;
    const canKeepRecent = recency < keepRecent && entry.tokens <= maxResultTokens &&
      entry.tokens + olderResultReserve <= remainingTokens;
    if (canKeepRecent) {
      remainingTokens -= entry.tokens;
      continue;
    }
    const fairTokenShare = Math.max(minimumResultTokens,
      Math.floor((remainingTokens - olderResultReserve) / Math.max(1, position + 1)));
    const cappedTokenShare = Math.min(maxResultTokens, fairTokenShare);
    const resultCharBudget = Math.max(100,
      Math.min(compactedResultChars, Math.floor(cappedTokenShare * 3.2)));
    const replacement = compactToolContent(
      entry.message.content,
      callNames.get(entry.message.tool_call_id),
      resultCharBudget,
    );
    if (replacement !== entry.message.content) {
      entry.message.content = replacement;
      compacted++;
    }
    remainingTokens = Math.max(0, remainingTokens - estimateTokens(entry.message));
  }

  return {
    compacted,
    beforeTokens,
    afterTokens: tools.reduce((sum, entry) => sum + estimateTokens(entry.message), 0),
  };
}

export const _contextProjectionInternals = { compactToolContent, messageDigest, COMPACTED_TOOL_PREFIX };