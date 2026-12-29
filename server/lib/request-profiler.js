import { buildTaskRequirements, contextualDisplayDefect, contextualDisplayInvestigation, contextualHttpReport, explicitlyReadOnly, featureIntent, inspectionOnly, isImplementationIntent, isProjectChange, isStatusQuestion, orchestrationApproval, projectUiTask, textOf, resumeAfterToolFailure, sourceAssessment, submissionFailure } from './task-requirements.js';
import { isUserRequest } from './message-provenance.js';

import { appBuildRequest } from './app-build.js';

const CANCEL_RE = /^(?:cancel|stop|abort|never mind|nevermind)(?:\s+(?:it|that|the task))?[.!]?$/i;
const CONTINUE_RE = /^(?:continue|resume|keep going|go on|proceed|finish it|do the rest)[.!]?$/i;
export const DATA_MUTATION_RE = /^(?:please\s+)?(?:(?:resume|continue)\s+(?:seeding|populating|inserting)\b|(?:seed|populate|insert)\s+\S)/i;
const RESEARCH_RE = /\b(news|research|latest|today|current events?|sources?|citations?|look up|web search|find online|search the web)\b/i;
const LITERATURE_RE = /\b(?:literature review|research papers?|scholarly|peer.reviewed|arxiv|alphaxiv|openalex|(?:find|compare|review|search for) (?:\w+ ){0,3}papers|(?:novel|experimental|state.of.the.art) (?:\w+ ){0,3}(?:approach|algorithm|method|technique|strategy|solution|prototype)s?)\b/i;
const BROWSER_RE = /\b(browser|navigate|click|fill (?:in|out)|sign in|log in|web ?page|website|screenshot|playwright)\b|https?:\/\//i;
const MANAGEMENT_RE = /\b(settings?|permissions?|models?|agents?|projects?|backlog|work ?items?|notifications?)\b/i;
const ENGINEERING_RE = /\b(implement|fix|debug|refactor|code|test|build|edit|write|create|delete|rename|install|file|function|class|component|endpoint|repository|repo)\b|\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|swift|css|html|json|ya?ml|toml|sql)\b/i;
const ACTION_RE = /^(?:(?:please|can you|could you|would you)\s+)?(?:rename|submit|send|publish|deploy|click|fill|type)\b/i;
const LIVE_RE = /\b(live|right now|real[- ]?time|currently)\b/i;
const TODAY_RE = /\b(today|latest|current|news)\b/i;
const RECENT_RE = /\b(recent|newest|this (?:week|month|year)|last \d+ (?:hours?|days?|weeks?))\b/i;
const PRODUCT_UI_RE = /\b(ui|ux|frontend|web ?app|web ?page|website|react|vue|svelte|css|html|component|button|modal|dashboard)\b/i;
const EXTERNAL_WRITE_RE = /\b(submit|send|publish|deploy|post|comment|email|message|purchase|book|register)\b/i;

export function latestUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content.trim();
    if (Array.isArray(message.content)) {
      return message.content
        .map(part => typeof part?.text === 'string' ? part.text : '')
        .join(' ')
        .trim();
    }
  }
  return '';
}

function classifyTurnIntent(text, previousTask) {
  if (CANCEL_RE.test(text)) return 'cancel';
  if (/^(?:where did we get to|what(?:'s| is) running)\??$/i.test(text)) return 'status';
  if (CONTINUE_RE.test(text)) return previousTask ? 'continue' : 'answer';
  return DATA_MUTATION_RE.test(text) || isImplementationIntent(text) || ACTION_RE.test(text) ? 'execute' : 'answer';
}

function classifyTaskKind(text, previousTask, turnIntent) {
  if (turnIntent === 'continue' && previousTask?.taskKind) return previousTask.taskKind;
  if (DATA_MUTATION_RE.test(text)) return 'engineering';
  if (RESEARCH_RE.test(text)) return 'research';
  if (BROWSER_RE.test(text)) return 'browser';
  if (ENGINEERING_RE.test(text)) return 'engineering';
  if (MANAGEMENT_RE.test(text)) return 'management';
  return 'conversation';
}

function inlineDraft(text) {
  return /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:create|write|draft|compose|generate|prepare|rewrite)\s+(?:[\w'-]+\s+){0,9}(?:letter|memo|email|message|speech|poem|essay|story|announcement|reply|paragraph)\b/i.test(text)
    && !/\b(?:save|export|download|attach|send|publish|submit|implement|install|deploy|file|folder|directory|repository|code|script|component|function|class|generator|api|pdf|docx?|markdown|html|word document)\b|\.\w{1,5}\b|[\\/]/i.test(text);
}

export function profileRequest({ messages = [], previousTask = null, noTools = false, stored = null, projectScoped = false } = {}) {
  const httpReport = contextualHttpReport(messages, stored);
  const latest = textOf(messages.findLast(isUserRequest));
  const drafting = !projectScoped && inlineDraft(latest);
  const resumed = projectScoped && (resumeAfterToolFailure(latest) || orchestrationApproval(messages)) && buildTaskRequirements(messages, stored);
  const text = httpReport || (resumed && (sourceAssessment(resumed.intent) || (!resumed.readOnly && isImplementationIntent(resumed.intent))) ? resumed.intent : latest);
  const feature = featureIntent(messages, stored);
  const uiTask = projectScoped && !noTools && !httpReport && !EXTERNAL_WRITE_RE.test(text) && projectUiTask(messages, stored);
  const appBuild = projectScoped && !noTools && !explicitlyReadOnly(text) && appBuildRequest(text);
  const projectChange = appBuild || uiTask === 'implement' || isProjectChange(text) || (projectScoped && isImplementationIntent(text)
    && !explicitlyReadOnly(text) && classifyTaskKind(text) === 'conversation'
    && !EXTERNAL_WRITE_RE.test(text));
  const displayDefect = !noTools && contextualDisplayDefect(messages, stored);
  const investigation = !noTools && contextualDisplayInvestigation(messages, stored);
  const experiment = !noTools && !investigation && !displayDefect && !httpReport &&
    /\b(?:experiments?|benchmark(?:s|ing)?)\b/i.test(text);
  const runExperiment = experiment && /^(?:please\s+)?(?:run|perform|conduct|benchmark)\b/i.test(text);
  const turnIntent = drafting ? 'answer' : isStatusQuestion(latest) ? 'status'
    : explicitlyReadOnly(text) || (inspectionOnly(text) && !investigation && !runExperiment) ? 'answer' : feature ? (feature === 'plan' ? 'answer' : 'execute')
    : investigation ? (investigation.prepareForm ? 'execute' : 'answer') : displayDefect || runExperiment || projectChange ? 'execute' : httpReport ? 'answer' : classifyTurnIntent(text, previousTask);
  const localOnly = /\b(?:offline|local only|no (?:web|internet|external|research)|without (?:the )?(?:web|internet|external)|do not search|don't search)\b/i.test(text);
  const literature = !noTools && !displayDefect && !httpReport && !investigation && LITERATURE_RE.test(text) && !localOnly;
  const taskKind = drafting ? 'conversation' : feature || uiTask || projectChange || displayDefect || httpReport || investigation || runExperiment || submissionFailure(text) ? 'engineering'
    : literature ? (turnIntent === 'execute' && ENGINEERING_RE.test(text) ? 'engineering' : 'research')
      : projectScoped && sourceAssessment(text) && !BROWSER_RE.test(text) && !RESEARCH_RE.test(text) ? 'conversation'
        : classifyTaskKind(text, previousTask, turnIntent);
  const mutating = turnIntent === 'execute';
  const freshness = LIVE_RE.test(text) ? 'live'
    : TODAY_RE.test(text) ? 'today'
      : RECENT_RE.test(text) ? 'recent'
        : 'static';
  const surface = taskKind === 'research' ? 'web'
    : taskKind === 'browser' ? 'browser_ui'
      : taskKind === 'engineering' && (uiTask || displayDefect || investigation?.target || PRODUCT_UI_RE.test(text)) ? 'product_ui'
        : EXTERNAL_WRITE_RE.test(text) ? 'external_system'
          : taskKind === 'engineering' ? 'code'
            : 'none';
  const openProjectTurn = projectScoped && !noTools && (taskKind === 'conversation' || taskKind === 'engineering')
    && !feature && !investigation && !httpReport && !explicitlyReadOnly(text) && !inspectionOnly(text)
    && (turnIntent === 'answer' || turnIntent === 'continue');
  const mode = investigation?.prepareForm || openProjectTurn ? 'mixed' : mutating ? (taskKind === 'research' ? 'mixed' : 'mutating') : 'read_only';
  const budgetProfile = taskKind === 'research' ? 'research'
    : taskKind === 'engineering' ? 'engineering'
      : turnIntent === 'continue' ? 'autonomous'
        : 'conversational';
  const confidence = text ? 1 : 0;

  return Object.freeze({
    turnIntent,
    ...(drafting ? { inlineDraft: true } : {}),
    ...(appBuild ? { appBuild } : {}),
    ...(uiTask && !investigation && !displayDefect ? { uiTask } : {}),
    ...(feature ? { feature } : {}),
    ...(investigation?.prepareForm ? { prepareForm: true } : {}),
    ...(experiment ? { experiment: true } : {}),
    ...(literature ? { literature: true } : {}),
    ...(localOnly && LITERATURE_RE.test(text) ? { localResearchOnly: true } : {}),
    taskKind,
    mode,
    freshness,
    surface,
    budgetProfile,
    toolsAllowed: !noTools && !['status', 'cancel'].includes(turnIntent),
    reason: text ? `deterministic:${turnIntent}/${taskKind}` : 'deterministic:empty-request',
    confidence,
    text,
  });
}
