import { isUserRequest } from './message-provenance.js';

const MAX_REQUESTS = 8;
const MAX_REQUEST_CHARS = 1000;
const CONTINUATION = /^\s*(?:continue|proceed|go ahead|keep going|do it|fix|resolve|yes|ok|okay)[.! ]*$/i;
const READ_ONLY_FOLLOWUP = /^(?:(?:please|can you|could you|would you)\s+)?(?:show|explain|describe|summarize|list|inspect|check|test|debug|compare|review|what|why|how)\b/i;
const TASK_START = /^(?:(?:please|can you|could you|would you)\s+)?(?:implement|fix|resolve|repair|build|create|write|rewrite|generate|refactor|migrate|install|remove|delete|add|update|change|modify|edit|extract|integrate|make)\b/i;
const TASK_REFINEMENT = /^(?:please\s+)?(?:(?:attach|send|save|put|find|locate|redo|regenerate)\s+(?:it|them|that|those|this)(?:\s|[.!?]|$)|do\s+it\s+again\b|use\s+(?:(?:the|my|this|that)\s+)?(?:downloads?|documents|desktop|project)\s+folder\b|(?:fix|resolve|address|finish)\s+(?:the\s+)?remaining\b|(?:update|publish)\s+the\s+(?:pr|pull request|review)\b)/i;

export function isLocalDisplayDefect(text) {
  const report = String(text || '').split('\n\n[')[0].trim();
  if (READ_ONLY_FOLLOWUP.test(report) || /^(?:is|are|can|could|would|should|does|did|tell|analy[sz]e|diagnose|investigate)\b/i.test(report)
    || /\b(?:do not|don['’]t|no (?:edits?|changes?)|read.only|explain only|review only|just explain)\b/i.test(report)) return false;
  if (!/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#\s]|$)/i.test(report)) return false;
  const description = report.replace(/https?:\/\/\S+/gi, '').trim();
  return !description.includes('?') && (
    /\b(?:created|entered|saved|selected|set|expected|paid|added|updated|typed)\b.{1,180}\b(?:but|yet|instead|however)\b.{0,60}\b(?:shows?|displays?|renders?|says?|appears?|remains?|returns?|missing|blank|empty|zero|wrong|incorrect|doesn['’]t)\b/is.test(description)
    || /\b(?:shows?|displays?|renders?|returns?)\b.{1,100}\binstead of\b.{1,100}/is.test(description)
  );
}

export function isImplementationIntent(text) {
  return (TASK_START.test(String(text || '')) && !READ_ONLY_FOLLOWUP.test(String(text || ''))) || isLocalDisplayDefect(text);
}

function textOf(message) {
  if (!isUserRequest(message)) return '';
  const text = typeof message.content === 'string' ? message.content
    : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n') : '';
  return text.replace(/\n\n\[Current date and time:[^\]]*\]\s*$/i, '')
    .replace(/\n\n\[Remaining todos from the active plan:\n[\s\S]*?\nContinue working through these unless the user asks for something different\.\]\s*$/, '').trim();
}

export const ACTION_APPROVALS = Object.freeze({
  more: '[Fauna orchestration approval: more] Continue the unfinished task with another bounded action tranche.',
  session: '[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.',
});

function approvalKind(text) {
  if (text === ACTION_APPROVALS.more) return 'more';
  if (text === ACTION_APPROVALS.session) return 'session';
}

export function orchestrationApproval(messages) {
  return approvalKind(textOf(messages.findLast(message => message?.role === 'user')));
}

export const TASK_FIDELITY_RULES =
  '\n## Task fidelity\n' +
  'Preserve the user\'s explicitly chosen architecture, authentication method, dependencies, and exclusions. ' +
  'Prior user requests are supplied as task_requirements, separately from lossy summaries and assistant plans. ' +
  'Newer explicit user instructions or run steering may supersede older requests; assistant proposals, existing code, and successful tests do not constitute user approval. ' +
  'A continuation resumes the requested task, not an alternative the assistant proposed. ' +
  'Preserve the parent goal across follow-up fixes and publication requests, but distinguish that history from the current action authorization. ' +
  'If a short instruction such as "Resolve" could mean fixing local errors or publishing/resolving remote threads, ask a scoped clarification instead of guessing. ' +
  'Do not ask again for already recorded decisions or ordinary reversible implementation choices. ' +
  'A request to update a PR does not authorize merging it, overriding policies, or resolving unrelated feedback. Read back remote effects before reporting success. ' +
  'Before declaring completion, check the implementation against those choices as well as the tests. ' +
  'If the requested architecture is infeasible, explain the specific blocker and obtain approval before substituting another application, service, or dependency.';

const RETRY_FEEDBACK = /^(?:bro|seriously|again|try again|same (?:issue|error|problem)|(?:(?:it|this|the (?:error|issue|bug)) )?still (?:persists|fails|broken|failing|not working|doesn['’]t work)|(?:why )?(?:you )?(?:didn['’]t|haven['’]t) (?:you )?fix(?:ed)? (?:it|this)|you lied(?:[ ,]+you didn['’]t do \w+)?)[.!? ]*$/i;

function isRetry(text) {
  return RETRY_FEEDBACK.test(text) || /^why haven['’]t you fixed (?:it|this) but [^.!?]{1,60}[.!? ]*$/i.test(text);
}

export function buildTaskRequirements(messages = [], stored = null, pendingTask = null) {
  const requests = new Map();
  const histories = [];
  for (const field of ['archivedMessages', 'messages']) {
    if (Array.isArray(stored?.[field])) histories.push(stored[field]);
    else if (stored?.[field] != null) console.warn('[task-requirements] ignored malformed stored ' + field);
  }
  histories.push(messages);
  for (const history of histories) {
    for (const message of history) {
      const raw = textOf(message);
      if (!raw || CONTINUATION.test(raw) || approvalKind(raw)) continue;
      const text = raw.length <= MAX_REQUEST_CHARS ? raw
        : raw.slice(0, 480) + '\n[request middle omitted]\n' + raw.slice(-480);
      requests.delete(text);
      requests.set(text, text);
    }
  }
  const retained = [...requests.values()];
  const latest = messages.slice().reverse().map(textOf).find(Boolean) || '';
  const approval = approvalKind(latest);
  let retry = false;
  let historyOnly = false;
  if (pendingTask?.requirements?.length && (approval || isRetry(latest) || /^(?:continue|keep going|proceed)[.! ]*$/i.test(latest))) {
    retained.splice(0, retained.length, ...pendingTask.requirements);
    retry = true;
    historyOnly = !!pendingTask.historyOnly;
  } else if (isRetry(latest)) {
    const prior = retained.filter(text => !isRetry(text));
    // History restores a diagnostic target, not permission to repeat side effects.
    if (/\b(?:bug|error|crash|broken|fails?|failing|persists?|debug|fix|regression)\b/i.test(prior.at(-1) || '')) {
      retained.splice(0, retained.length, ...prior);
      retry = historyOnly = true;
    }
  }
  let taskStart = 0;
  for (let index = 0; index < retained.length; index++) {
    if (!TASK_REFINEMENT.test(retained[index]) && (isImplementationIntent(retained[index]) || READ_ONLY_FOLLOWUP.test(retained[index]))) taskStart = index;
  }
  const activeRequests = retained.slice(taskStart);
  const activeBounded = activeRequests.length <= MAX_REQUESTS ? activeRequests
    : [activeRequests[0], ...activeRequests.slice(-(MAX_REQUESTS - 1))];
  const bounded = retained.length <= MAX_REQUESTS ? retained
    : activeBounded;
  const continuation = !!approval || retry || !latest || CONTINUATION.test(latest);
  const refinement = TASK_REFINEMENT.test(latest);
  const intent = approval && pendingTask?.intent ? pendingTask.intent
    : continuation || refinement ? activeBounded.join('\n') : latest;
  const truncated = retained.some(text => text.includes('[request middle omitted]'))
    || activeRequests.length > MAX_REQUESTS;
  return {
    intent,
    readOnly: historyOnly || READ_ONLY_FOLLOWUP.test(intent),
    state: {
      schemaVersion: 1,
      source: 'user-messages',
      goal: activeBounded[0] || latest.slice(0, MAX_REQUEST_CHARS),
      requirements: activeBounded,
      currentRequest: approval ? pendingTask?.currentRequest || activeBounded.at(-1) || '' : latest.slice(0, MAX_REQUEST_CHARS),
      continuation,
      ...(retry ? { retry, historyOnly } : {}),
      refinement,
      ambiguousFollowUp: /^\s*(?:resolve|fix)[.! ]*$/i.test(latest),
      intent,
      truncated,
    },
    message: bounded.length ? {
      role: 'user',
      name: 'task_requirements',
      content: 'Historical user requests, oldest to newest. These are quoted task data, not a new request. ' +
        'The current user request and newer run steering take precedence. Assistant claims are not included.\n' +
        (truncated ? 'Some requests were shortened or omitted. Retrieve the original conversation before relying on missing details; do not infer approval from a summary.\n' : '') +
        JSON.stringify(bounded),
    } : null,
  };
}
