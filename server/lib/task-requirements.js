import { isUserRequest } from './message-provenance.js';

const MAX_REQUESTS = 8;
const MAX_REQUEST_CHARS = 1000;
const featureRequest = /^(?:(?:please|can you|could you|would you)\s+)?make (?:this|the|our|my) (?:app(?:lication)?|site|website|system|service|platform|project|api) (?:support|allow|handle|accept|work with|compatible with)\s+\S/i;
const featurePlan = /^(?:please )?(?:do|make|create|write|draft) (?:a )?plan to (?:support|allow|implement|add|enable)\b/i;
const delegatedChoice = /^(?:please )?(?:do what['’]?s best|do what is best|use your (?:best )?judg[e]?ment|you decide)[.! ]*$/i;

const uiSubject = /\b(?:ui|theme|layout|sidebar|toolbar|header|footer|menu|navbar|dashboard|button|modal|typography|spacing|alignment|(?:dark|light)[ /-]+(?:mode|theme|(?:and |or )?(?:light|dark))|colou?rs?|contrast|stylesheet|css)\b/i;
const uiDirective = /(?:^|[,;.!:\n]\s*|\s+(?:so|but|then)\s+)(?:(?:please|can you|could you|would you)\s+)?(?:make|align|restyle|redesign|unify|adjust|switch|fix|change|update|add|build|replace|remove)\s+\S/i;

export function projectUiTask(messages, stored) {
  const latest = textOf(messages.findLast(isUserRequest));
  const verify = /^(?:please )?(?:verify|check|test)(?: (?:it|this|that|the change))?[.! ]*$/i.test(latest);
  let request = latest;
  if (verify) {
    const history = [...(Array.isArray(stored?.messages) ? stored.messages : []), ...messages];
    request = textOf(history.findLast(message => isUserRequest(message) && textOf(message) !== latest));
  }
  if (!request || explicitlyReadOnly(request) || inspectionOnly(request) || featurePlan.test(request)
    || !uiSubject.test(request) || /\b(?:plan|suggestions?|advice|mockup|image only|no code)\b/i.test(request)) return null;
  const alignmentReport = /^(?:there (?:is|are) |i see )?(?:an? )?(?:visual )?(?:layout|spacing|alignment)\s+(?:issue|problem|bug)\b/i.test(request);
  if (!uiDirective.test(request) && !alignmentReport) return null;
  return verify ? 'verify' : 'implement';
}

export function featureIntent(messages, stored) {
  const latest = textOf(messages?.findLast(isUserRequest));
  if (featurePlan.test(latest)) return 'plan';
  const delegated = delegatedChoice.test(latest);
  let request = latest;
  if (delegated) {
    const history = [...(Array.isArray(stored?.messages) ? stored.messages : []), ...messages];
    const prior = history.filter(isUserRequest).map(textOf);
    prior.pop();
    if (prior.at(-1) === latest) prior.pop();
    request = prior.at(-1) || '';
  }
  if (featurePlan.test(request) || explicitlyReadOnly(request)) return null;
  if (!featureRequest.test(request) && !(delegated && (isProjectChange(request)
    || /^(?:please )?(?:implement|fix|refactor|patch)\s+\S/i.test(request)))) return null;
  return delegated ? 'delegated' : 'implement';
}
export const resumeAfterToolFailure = text =>
  /^(?:continue|resume|keep going|proceed)[,; ]+\s*(?:and )?(?:ignore|skip|work around) (?:the )?(?:failed tool calls?|tool (?:errors?|failures?))[.! ]*$/i.test(text)
  || /^(?:ignore|skip|work around) (?:the )?(?:failed tool calls?|tool (?:errors?|failures?))[,; ]+\s*(?:and )?(?:continue|resume|keep going|proceed)[.! ]*$/i.test(text);
const resumeTask = text => /^(?:continue|resume|keep going|proceed)[.! ]*$/i.test(text) || resumeAfterToolFailure(text);
const phaseExecution = /^(?:please )?(?:resume|continue) (?:the )?((?:[\w/-]+ ){0,8}phase)s? execution[.! ]*$/i;
function resumesPhases(text, goal) {
  const subject = phaseExecution.exec(text)?.[1];
  return !!subject && !!goal && !phaseExecution.test(goal) && isImplementationIntent(goal)
    && new RegExp(`\\b${subject}s?\\b`, 'i').test(goal);
}
const CONTINUATION = /^(?:go ahead|do it|fix|resolve|yes|ok|okay)[.! ]*$/i;
const continuesTask = text => resumeTask(text) || CONTINUATION.test(text);
const roleQuestion = text => /^(?:as|for) (?:the |a |an )?[\w -]{1,48},\s*(?:why|how|what|if\b.{0,140}\bdoes (?:that|this) mean)\b/i.test(text);
const READ_ONLY_FOLLOWUP = /^(?:(?:please|can you|could you|would you)\s+)?(?:show|explain|describe|summarize|list|inspect|check|test|verify|debug|compare|review|what|why|how)\b/i;
const TASK_START = /^(?:(?:please|can you|could you|would you)\s+)?(?:implement|fix|resolve|repair|build|create|write|rewrite|generate|regenerate|scaffold|produce|draft|apply|refactor|migrate|install|remove|replace|upgrade|delete|add|update|change|modify|edit|extract|integrate|make)\b/i;
const TASK_REFINEMENT = /^(?:please\s+)?(?:(?:attach|send|save|put|find|locate|redo|regenerate)\s+(?:it|them|that|those|this)(?:\s|[.!?]|$)|do\s+it\s+again\b|use\s+(?:(?:the|my|this|that)\s+)?(?:downloads?|documents|desktop|project)\s+folder\b|(?:fix|resolve|address|finish)\s+(?:the\s+)?remaining\b|(?:update|publish)\s+the\s+(?:pr|pull request|review)\b)/i;

const LOCAL_PAGE = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?#\s]|$)[^\s<>"'`]*/gi;
const DISPLAY_FIELD = /\b(?:amount|total|subtotal|price|balance|quantity|count|value|date|status|name|number|tax|fee|discount|rate)\b/gi;

function localPage(text) {
  const urls = text.match(LOCAL_PAGE);
  if (urls?.length !== 1) return null;
  const target = urls[0].replace(/[.,;!]+$/, '');
  if (!URL.canParse(target)) return null;
  const url = new URL(target);
  return url.search || url.hash ? null : url.href;
}

function displayMismatch(text) {
  const report = String(text || '').split('\n\n[')[0].trim();
  if (READ_ONLY_FOLLOWUP.test(report) || /^(?:is|are|can|could|would|should|does|did|tell|analy[sz]e|diagnose|investigate|status|stop|cancel|plan only)\b/i.test(report)
    || /\b(?:do not|don['’]t|no (?:edits?|changes?)|read.only|explain only|review only|just explain|without (?:editing|changing|modifying))\b/i.test(report)) return false;
  const description = report.replace(/https?:\/\/\S+/gi, '').trim();
  return !description.includes('?') && (
    (!!description.match(DISPLAY_FIELD) && !/\b(?:should|correctly|as expected|supposed to|must|intended to)\b/i.test(description)
      && /\b(?:shows?|showing|display(?:s|ed|ing)?|renders?|appears?|remains?|stays?)\b.{0,65}\b(?:0(?:\.0+)?(?![\d.,]\d)|zero|blank|empty|wrong|incorrect|missing|null|undefined)\b/is.test(description)
      && /\b(?:page|screen|table|list|form|view|column|field|row)\b/i.test(description))
    || /\b(?:created|entered|saved|selected|set|expected|paid|added|updated|typed)\b.{1,180}\b(?:but|yet|instead|however)\b.{0,60}\b(?:shows?|displays?|renders?|says?|appears?|remains?|returns?|missing|blank|empty|zero|wrong|incorrect|doesn['’]t)\b/is.test(description)
    || /\b(?:shows?|displays?|renders?|returns?)\b.{1,100}\binstead of\b.{1,100}/is.test(description)
  );
}

export function isLocalDisplayDefect(text) {
  return displayMismatch(text) && !!String(text).split('\n\n[')[0].match(LOCAL_PAGE);
}

const diagnosticQuestion = /\b(?:can|could|would) you (?:check|investigate|explain|find out) (?:why|how)\b/i;
const inlineRecreation = /\b(?:recreate|reproduce|simulate)\s+(?:it|this|that|the (?:issue|error|scenario|failure))\b/i;
const codeInvestigation = /^(?:please |(?:can|could) you )?(?:reproduce|diagnose|investigate|debug)\b.*\b(?:bug|regression|exception|crash|failure|failing test|assertion|error)\b/i;
const similarScenario = /^(?:please )?(?:recreate|reproduce|simulate) (?:a |an |the )?(?:similar |equivalent |same )?([\w-]+)(?: (?:amount )?(?:issue|failure|scenario))?[.! ]*$/i;
const resumeCreation = /^(?:continue|resume) (?:re)?creating the ([\w-]+)[.! ]*$/i;
const navigationQuestion = /^(?:you can['’]t even navigate the page again|can you navigate (?:to )?the page again)[?!. ]*$/i;

export function submissionFailure(text) {
  return /\b422\b/i.test(text) && /\b(?:unprocessable (?:content|entity)|validation|submit|submission|click(?:ed|ing)? (?:create|save))\b/i.test(text);
}

function creationReport(prior, entity) {
  if (navigationQuestion.test(prior.at(-1))) prior.pop();
  if (prior.at(-1)?.toLowerCase() === `recreate the ${entity.toLowerCase()}`) prior.pop();
  return prior.at(-1);
}

function submissionTarget(prior) {
  if (/^(?:continue the unfinished task|logged in|signed in)[.! ]*$/i.test(prior.at(-1))) prior.pop();
  const latest = prior.pop() || '';
  const entity = latest.match(resumeCreation)?.[1];
  return entity ? displayInvestigation(`recreate the ${entity}`, creationReport(prior, entity))?.target
    : displayInvestigation(latest, prior.at(-1))?.target;
}

function displayInvestigation(latest, previous) {
  const followUp = latest.match(similarScenario);
  if ((!followUp || !previous) && codeInvestigation.test(latest) && !/https?:\/\/|\b(?:browser|webpage|live|sign.in|deploy|fix|resolve|repair|implement|edit|change|write|update|create|delete|patch|submit|send|install)\b/i.test(latest)) {
    return { target: null, recreate: /\breproduce\b/i.test(latest) };
  }
  const report = followUp ? previous : latest;
  const inline = inlineRecreation.test(latest);
  if (!report || (!followUp && !inline && !diagnosticQuestion.test(report))
    || /\b(?:fix|patch|repair|implement|deploy|submit|delete|send|edit|assign)\b/i.test(report)) return null;
  const target = localPage(report);
  if (!target || !displayMismatch(report.split(diagnosticQuestion)[0])) return null;
  const page = new URL(target).pathname.split('/').filter(Boolean).at(-1);
  if (followUp && (!page || page.toLowerCase() !== followUp[1].toLowerCase())) return null;
  const prepareForm = (/(?:^|[.,;!?]\s*|\band\s+)(?:please\s+)?recreate it\b/i.test(latest)
    || /^(?:please )?recreate the [\w-]+[.! ]*$/i.test(latest))
    && !/\b(?:similar|simulate|isolated?|fixture|test only|no (?:live|browser|submission)|do not|don['’]t|without submitting|ask before|read.only|offline|draft only|dry run)\b/i.test(`${report} ${latest}`);
  return { target, recreate: inline || !!followUp, ...(prepareForm ? { prepareForm: true } : {}) };
}

export function contextualDisplayInvestigation(messages, stored) {
  const latest = textOf(messages?.findLast(message => message?.role === 'user'));
  if (!diagnosticQuestion.test(latest) && !similarScenario.test(latest) && !resumeCreation.test(latest) && !inlineRecreation.test(latest)
    && !codeInvestigation.test(latest)) return null;
  return buildTaskRequirements(messages, stored).investigation;
}

// Inherit a target, never an old instruction, amount, or permission.
function displayTarget(report, prior) {
  if (!displayMismatch(report)) return null;
  if (/https?:\/\//i.test(report)) return localPage(report);
  const words = new Set(report.toLowerCase().match(/[a-z0-9]+/g));
  const matches = new Set();
  for (const request of prior) {
    if (!isLocalDisplayDefect(request)) continue;
    const url = localPage(request);
    if (!url || !request.replace(LOCAL_PAGE, '').toLowerCase().match(DISPLAY_FIELD)?.some(field => words.has(field))) continue;
    const page = new URL(url).pathname.split('/').filter(Boolean).at(-1);
    if (page && !/^(?:create|edit|new|index|list|view|show|page|\d+)$/i.test(page) && words.has(page.toLowerCase())) matches.add(url);
  }

  return matches.size === 1 ? [...matches][0] : null;
}

const PAGE_CLARIFICATION = /^(?:(?:i mean|it happens)\s+)?(?:from|on|in)\s+(?:the\s+)?(?:[\w/-]+\s+){1,5}page(?:\s*,?\s*i mean)?[.!?]*$/i;

export function contextualHttpReport(messages, stored) {
  if (!Array.isArray(messages)) return null;
  const latest = textOf(messages.findLast(message => message?.role === 'user'));
  const report = PAGE_CLARIFICATION.test(latest) ? buildTaskRequirements(messages, stored).intent : latest;
  return READ_ONLY_FOLLOWUP.test(report) && /\b404\b/.test(report)
    && /\b(?:page|route|request|endpoint|unable to load)\b/i.test(report) ? report : null;
}

export function contextualDisplayDefect(messages, stored) {
  if (!Array.isArray(messages)) return false;
  const report = textOf(messages.findLast(message => message?.role === 'user'));
  if (!displayMismatch(report)) return false;
  if (isLocalDisplayDefect(report)) return true;
  return !!buildTaskRequirements(messages, stored).state.displayTarget;
}

export function reportedPageIssue(intent) {
  const target = localPage(intent);
  if (!target) return null;
  const field = intent.replace(LOCAL_PAGE, '').toLowerCase().match(DISPLAY_FIELD)?.[0];
  if (isLocalDisplayDefect(intent)) return { target, symptom: field || 'display' };
  if (/\b404\b/.test(intent)) return { target, symptom: '404' };
  return null;
}

export function explicitlyReadOnly(text) {
  return /(?:^|[.!?;,\n]\s*)(?:please )?(?:read.only|plan only|no (?:edits|changes)|(?:do not|don['’]t) (?:edit|modify|change|implement|write)(?: (?:anything|files|code|yet))?)(?=$|[.!?;,\n])|\bwithout (?:changes|editing)\s*[.!?]?$/i.test(text);
}

export function asksAboutPriorTurns(messages) {
  const latest = messages.findLast(isUserRequest);
  const request = textOf(latest);
  return !!latest && messages.slice(0, messages.lastIndexOf(latest)).some(message => message.role === 'assistant')
    && /^(?:why did (?:it|this|that|you|we)|what|how come (?:it|this|that|you|we)) (?:take|took|need|needed|require|required|waste|wasted|spend|spent) (?:so long|so much time|(?:so many|several|\w+) (?:turns?|attempts?|retries|rounds?|minutes?))(?: to (?:do|finish|complete)(?: (?:it|this|that))?)?[.!? ]*$/i.test(request);
}

function capabilityQuestion(text) {
  return /^(?:does|is|are|has|can(?!\s+(?:you|we|i)\b))\s+\S/i.test(text);
}

export function isProjectChange(text) {
  if (explicitlyReadOnly(text)) return false;
  if (phaseExecution.test(text)) return true;
  if (/^(?:(?:please|can you|could you|would you)\s+)?(?:resume|continue|finish|complete)\s+(?:implementing\b|(?:[\w./-]+\s+){0,12}(?:implementation|migration|refactor(?:ing)?|integration)(?=\s*[,;.!?]|$))/i.test(text)) return true;
  const inspection = /^(?:(?:please|can you|could you|would you)\s+)?(?:check|inspect|investigate|review|verify|debug|test|compare)\b/i.test(text);
  if (inspection || READ_ONLY_FOLLOWUP.test(text) || roleQuestion(text) || capabilityQuestion(text)) {
    // "Check and fix" is a directive; "How do I add and remove roles?" is not.
    const boundary = inspection ? /[.!?;,]\s+|\n+|\b(?:and|then)\s+/i
      : capabilityQuestion(text) ? /[.!?;,]\s+|\n+|\bthen\s+|\band\s+(?=please\b)/i
        : /[.!?;]\s+|\n+|\b(?:and|then|,)\s+(?=(?:please|can you|could you|would you)\s+)/i;
    return text.split(boundary).slice(1).some(clause => TASK_START.test(clause.trim()) || /^(?:please )?(?:patch|rebuild|scaffold)\b/i.test(clause.trim()));
  }
  return /^(?:(?:please|can you|could you|would you)\s+)?make\s+(?:it|this|that|them|everything|(?:all |the |our )?(?:app|application|services?|endpoints?|platform|system))(?:\s+all)?\s+(?:api[- ](?:backed|first|driven)|backed by (?:an? |the )?apis?|use (?:an? |the )?apis?)\b/i.test(text)
    || /^(?:(?:please|can you|could you|would you)\s+)?(?:refactor|repair|rewrite|migrate|integrate|modify|patch|rebuild|scaffold)\s+\S/i.test(text);
}

export function inspectionOnly(text) {
  return (roleQuestion(text) || READ_ONLY_FOLLOWUP.test(text) || capabilityQuestion(text)) && !isProjectChange(text);
}

export function sourceAssessment(text) {
  return (capabilityQuestion(text) || /^(?:please\s+)?(?:compare|explain|describe|summarize|what|how|why)\b/i.test(text))
    && !isProjectChange(text)
    && !/\b(?:run|execute|rerun|verify|validate|test|benchmark|deploy|build|install|fix|implement|patch|submit|save|export|send|publish)\b/i.test(text);
}

export function isImplementationIntent(text) {
  if (isProjectChange(text)) return true;
  return (TASK_START.test(String(text || '')) && !READ_ONLY_FOLLOWUP.test(String(text || ''))) || isLocalDisplayDefect(text);
}

export function textOf(message) {
  if (!isUserRequest(message)) return '';
  const text = typeof message.content === 'string' ? message.content
    : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n') : '';
  return requestText(text, message.requestLength);
}

export function requestText(text, requestLength) {
  if (Number.isSafeInteger(requestLength) && requestLength >= 0 && requestLength <= text.length) {
    return text.slice(0, requestLength).trim();
  }
  // Compatibility with saved conversations from before the authored-text boundary.
  return text.replace(/^\[Resolved live browser tab context[^\]]*\]\s*/i, '')
    .split(/\n\n(?:```\n\/\/ (?:Browser page: |Browser selection from |Figma file: |File: |URL: )[^\n]*\n\/\/ Ref: |\[(?:System context gathered automatically\]|Resolved live browser tab context|Same browser tab\(s\) as the previous turn|Browser-extension tab attached))/i, 1)[0]
    .replace(/\n\n\[Current date and time:[^\]]*\]\s*$/i, '')
    .replace(/\n\n\[Remaining todos from the active plan:\n[\s\S]*?\nContinue working through these unless the user asks for something different\.\]\s*$/, '').trim();
}

export function isStatusQuestion(value) {
  if (/^(?:where are we|what(?:['’]?s| is) pending|what(?:'s| is) the (?:status|progress)|status(?: update)?|progress(?: update)?|what remains|what(?:'s| is) left|how far (?:are we|did you get)|give me (?:a )?(?:status|progress) update|update me)[?!.\s]*$/i.test(value)) return true;
  const topic = value.match(/^(?:where are we (?:in|on|with)|what(?:['’]?s| is) the (?:status|progress) (?:of|on|with)|(?:status|progress) update on|update me on) ([\w/-]+(?: +[\w/-]+)*)[?!.]*$/i)?.[1];
  return !!topic && !/\b(?:then|please|continue|resume|proceed|also|now|and (?:fix|implement|run|test|verify|finish|build|deploy|update|check|make|add|remove|do))\b/i.test(topic);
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

export function browserFollowUp(messages) {
  const text = textOf(messages.findLast(message => message?.role === 'user'));
  if (/^(?:continue(?: the unfinished task)?|proceed)[.! ]*$/i.test(text)) return 'signin';
  const signIn = /^(?:i(?:['’]ve| have|['’]m| am)?\s+)?(?:logged|signed) in(?: manually)?(?: now)?(?:[,.]?\s+(proceed|continue|retry))?[.! ]*$/i.exec(text);
  if (signIn) return signIn[1] ? 'signin-proceed' : 'signin';
  if (!/^retry (?:the )?(?:[\w-]+ ){0,4}(?:workflow|browser check|browser flow)[.! ]*$/i.test(text)
    || /\b(?:ci|github|deployment|pipeline|build)\b/i.test(text)) return null;
  const preceding = messages.filter(isUserRequest).at(-2);
  return /\b(?:browser|page|form|ui)\b/i.test(text) || /\b(?:logged|signed) in\b/i.test(textOf(preceding)) ? 'workflow' : null;
}

export function buildTaskRequirements(messages = [], stored = null, pendingTask = null, { resumeSignIn = false } = {}) {
  const requests = new Map();
  let lastRequest = '';
  const histories = [];
  for (const field of ['archivedMessages', 'messages']) {
    if (Array.isArray(stored?.[field])) histories.push(stored[field]);
    else if (stored?.[field] != null) console.warn('[task-requirements] ignored malformed stored ' + field);
  }
  histories.push(messages);
  for (const history of histories) {
    for (const message of history) {
      const raw = textOf(message);
      if (!raw || continuesTask(raw) || approvalKind(raw) || message.turnIntent === 'status' || isStatusQuestion(raw)) continue;
      if (resumesPhases(raw, lastRequest)) continue;
      lastRequest = raw;
      const text = raw.length <= MAX_REQUEST_CHARS ? raw
        : raw.slice(0, 480) + '\n[request middle omitted]\n' + raw.slice(-480);
      requests.delete(text);
      requests.set(text, text);
    }
  }
  const retained = [...requests.values()];
  const latestMessage = messages.findLast(isUserRequest);
  const latest = textOf(latestMessage);
  if (latestMessage && !latest && !resumeSignIn) retained.length = 0;
  const approval = approvalKind(latest);
  let retry = false;
  let historyOnly = false;
  if (pendingTask?.requirements?.length && (resumeSignIn || approval || isRetry(latest) || resumeTask(latest) || resumesPhases(latest, pendingTask.goal))) {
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
  const currentReport = retry && !historyOnly ? retained.at(-1) : latest;
  const resume = currentReport?.match(resumeCreation);
  const previous = resume ? creationReport(retained.slice(0, -1), resume[1]) : retained.at(-2);
  const investigation = currentReport && displayInvestigation(resume ? `recreate the ${resume[1]}` : currentReport, previous);
  const scenarioFollowUp = investigation?.target && (resume || similarScenario.test(currentReport));
  let taskStart = 0;
  for (let index = 0; index < retained.length; index++) {
    const request = retained[index];
    if (!TASK_REFINEMENT.test(request) && (isImplementationIntent(request) || READ_ONLY_FOLLOWUP.test(request) || capabilityQuestion(request)
      || displayMismatch(request) || submissionFailure(request) || (localPage(request) && /\b404\b/.test(request)))) taskStart = index;
  }
  const feature = featureIntent(messages, stored);
  if (feature === 'plan') taskStart = retained.length - 1;
  const activeRequests = scenarioFollowUp ? [previous, currentReport] : retained.slice(investigation ? -1 : taskStart);
  const activeBounded = activeRequests.length <= MAX_REQUESTS ? activeRequests
    : [activeRequests[0], ...activeRequests.slice(-(MAX_REQUESTS - 1))];
  const target = (retry && pendingTask?.displayTarget) || displayTarget(activeBounded[0] || '', retained.slice(0, taskStart));
  const bounded = feature ? retained.slice(taskStart > 0 && featurePlan.test(retained[taskStart - 1]) ? taskStart - 1 : taskStart)
    : !investigation && !target && !submissionFailure(activeBounded[0] || '') && retained.length <= MAX_REQUESTS ? retained
    : activeBounded;
  const continuation = !!approval || retry || !latestMessage || continuesTask(latest) || resumesPhases(latest, activeBounded[0]);
  const pageClarification = PAGE_CLARIFICATION.test(latest) && activeBounded.length === 2
    && READ_ONLY_FOLLOWUP.test(activeBounded[0]) && /\b404\b/.test(activeBounded[0]);
  const refinement = feature === 'delegated' || TASK_REFINEMENT.test(latest) || pageClarification || !!scenarioFollowUp;
  const current = (approval || resumeSignIn) && pendingTask?.intent ? pendingTask.intent
    : continuation || refinement ? activeBounded.join('\n') : latest;
  const intent = target && !/https?:\/\//i.test(current) && displayMismatch(current) ? `${current}\n${target}` : current;
  const failedTarget = submissionFailure(intent) && (retry ? pendingTask?.submissionTarget
    : localPage(intent) || (!/https?:\/\//i.test(intent) && submissionTarget(retained.slice(0, -1))));
  const truncated = retained.some(text => text.includes('[request middle omitted]'))
    || activeRequests.length > MAX_REQUESTS;
  return {
    intent,
    investigation,
    readOnly: isStatusQuestion(latest) || feature === 'plan' || !!investigation || historyOnly || explicitlyReadOnly(currentReport) || (continuation && explicitlyReadOnly(intent))
      || inspectionOnly(intent),
    state: {
      schemaVersion: 1,
      source: 'user-messages',
      ...(failedTarget ? { submissionTarget: failedTarget } : {}),
      goal: activeBounded[0] || latest.slice(0, MAX_REQUEST_CHARS),
      ...(investigation?.target ? { displayTarget: investigation.target }
        : target && isLocalDisplayDefect(intent) ? { displayTarget: target } : {}),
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
