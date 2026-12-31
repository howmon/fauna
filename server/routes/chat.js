// server/routes/chat.js
//
// Main /api/chat SSE streaming handler.
// Owns: prompt assembly (system prompt + project + facts + browser/UI/figma
// context), conversation trimming, Figma/agent/self tool wiring, the agentic
// tool-call loop, deduping, length-recovery auto-continue, and the tool guard.
//
// Factory: registerChatRoute(app, deps)
//
// Deps (server.js owns top-level state, this module is stateless):
//   - figma                   : figma bridge (listFiles/getMcpTools/executeToolDef/callMcpTool/log)
//   - customMcp               : custom MCP bridge (getStatus/getTools/callTool)
//   - agentsDir               : ~/.config/fauna/agents
//   - browserBuildContext     : BROWSER_BUILD_CONTEXT system-prompt block
//   - buildBrowserExtContext  : () => string  (extension context, dynamic)
//   - psAcquire, psRelease    : power-save lock helpers
//   - setActiveModel          : (model) => void  (lets heartbeat/workflows reuse the active model)
//   - getMainWindows          : () => BrowserWindow[]  (for selfToolContext.sendToRenderer)
//   - sendNotification        : (title, body) => void  (Electron desktop notification)
//   - callPlaywrightMcpTool   : (tool, args) => Promise<result>
//   - resetPlaywrightMcpClient: () => void  (used by auto-snapshot reconnect)

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';

import { getCopilotClient } from '../copilot/auth.js';
import { getLLMClient } from '../llm/registry.js';
import { applyModelRequestCompatibility, resolveModelCapabilities } from '../llm/model-capabilities.js';
import { FALLBACK_MODELS } from '../copilot/models.js';
import { GEN_UI_CATALOG_PROMPT, GEN_UI_DYNAMIC_ENABLED_HINT, GEN_UI_SHORT_HINT } from '../prompts/gen-ui-catalog.js';
import { FAUNA_CORE_GUIDELINES, FAUNA_FRONTEND_QUALITY } from '../prompts/core-guidelines.js';
import { FAUNA_RESEARCH_GUIDELINES, FAUNA_EXPLORATION_GUIDELINES, FAUNA_EXPERIMENT_GUIDELINES } from '../prompts/research-guidelines.js';
import { computeContextFlags, computeToolFlags, filterToolSchemas } from '../prompts/context-gating.js';
import { SELF_TOOL_DEFS, DYNAMIC_WIDGET_TOOL_DEFS, executeSelfTool, isSelfTool, getActivePlanForConv, listSkillsOnDisk, scopeSelfToolArgs } from '../../self-tools.js';
import { TELEGRAM_MANAGEMENT_TOOL, isTelegramManagementMutation } from '../lib/telegram-management.js';
import { compressToolOutput, toolOutputBudget } from '../lib/compress-tool-output.js';
import { isUserRequest } from '../lib/message-provenance.js';
import { browserApi, browserReadSchema, isBrowserRead, traceSourceCandidates } from '../../lib/browser-api.js';
import { buildRunCheckpoint, formatRunCheckpoint } from '../lib/run-checkpoint.js';
import { recoveryFingerprint } from '../lib/run-store.js';
import { chatWake, retryProviderConnection } from '../lib/chat-wake.js';
import { appBuildRequest, appBundles, currentAppBuild, isElectronProject, isPackagingCommand, verifyAppBuild } from '../lib/app-build.js';
import { pinOutput, releasePinnedOutputs, stashOutput } from '../lib/tool-output-cache.js';
import { runShell, formatShellResultForLLM, isUnboundedRecursiveSearch, annotateRegistryBlock } from '../lib/shell-runner.js';
import { experiment } from '../lib/experiments.js';
import { createManagedShellProfile } from '../lib/managed-shell-profile.js';
import { runHooks } from '../lib/hooks-runtime.js';
import { createTaskCoverage, hasUserFileDeferral } from '../lib/task-coverage.js';
import {
  maybeRegister as registerDevServer,
  isDevServerCommand,
  requestedDevServerPort,
  commandWithPackageScript,
  commandWorkingDirectory,
  electronDevServerTarget,
  findRunningServerByPort,
  sameServerCwd,
  isTcpPortListening,
  waitForStartup,
} from '../lib/dev-server-registry.js';
import { spawn as _spawnDetached } from 'child_process';
import os from 'os';
import { applyPatchText } from './agent-sandbox-files.js';
import {
  extractWidgetRegistrations, buildEphemeralToolDefs,
  isWidgetTool, parseWidgetToolName,
} from '../../lib/dynamic-widgets.js';
import { ToolGuardContext, formatToolLabel } from '../../tool-guard.js';
import { getAgentTools, startAgentMCPServers } from '../../agent-tools.js';
import { atomicWriteFile } from '../lib/write-helpers.js';
import { formatForSystemPrompt as factsForSystemPrompt, getStats as factsGetStats, remember as factsRemember, projectContainerTag } from '../../memory-store.js';
import { buildProjectProfile, formatProfileForPrompt } from '../lib/profile.js';
import { extractFacts as extractMemoryFacts } from '../lib/memory-extractor.js';
import { extractCorrections } from '../lib/failure-learning.js';
import { buildAgentPolicy, discoverCustomizations, expandToolAliases, filterToolsByPolicy, resolveToolPolicy } from '../../lib/customization-registry.js';
import { getProjectSystemContext, buildContextPayload, getProject, appendAutonomousRunLog, resolveProjectSourceRoot, setWorkItemBrowserVerification, setWorkItemVerification } from '../../project-manager.js';
import { estimateTokens, computeBudget, checkRequestBudget } from '../lib/token-budget.js';
import { buildDeterministicHistorySummary, summarizeHistory } from '../lib/summarize-history.js';
import {
  createPromptMeter,
  projectLiveContext,
  createSummaryAnchor,
  projectMessagesAfterSummaryAnchor,
  projectStoredMessages,
  shouldSkipFailedCompaction,
  shouldStartBackgroundCompaction,
} from '../lib/context-projection.js';
import { withTimeout } from '../lib/async-utils.js';
import { loadAgentManifest } from '../lib/agent-manifest.js';
import { buildCatalog, routeSkill } from '../../lib/skill-catalog.js';
import { scrubSecrets } from '../lib/redactor.js';
import { DATA_MUTATION_RE, latestUserText, profileRequest } from '../lib/request-profiler.js';
import { pathWithinRoot, resolveTaskScope, TaskScopeError } from '../lib/task-scope.js';
import { ToolCatalog } from '../lib/tool-catalog.js';
import { searchToolCatalog } from '../lib/tool-search.js';
import { PromptBudgetManager } from '../lib/prompt-budget-manager.js';
import { advanceBrowserCheckpoint, deriveValidationRequirements, observeWorkspaceEffect, snapshotWorkspace } from '../lib/tool-effects.js';
import { ValidationState } from '../lib/validation-state.js';
import { createTurnLedger } from '../lib/turn-ledger.js';
import { planFrontier, planRecovery } from '../../lib/task-plan.js';
import { makeIdMutex } from '../lib/conversation-store.js';
import { smartAgentArchitectureEnabled } from '../lib/smart-agent-config.js';
import { createResearchService } from '../lib/research/research-service.js';
import { normalizeInteractiveAuthCommand } from '../lib/interactive-auth.js';
import { ChatTracer } from '../../lib/run-ledger.js';
import { buildDesignTaskContext } from '../../design-prompts.js';
import { formatImageAssetContext, persistConversationImageAssets } from '../lib/attachment-assets.js';
import { currentDocument, writeDocument } from '../lib/document-output.js';
import { validOutputHash } from '../lib/tool-output-scope.js';
import { projectCapabilities } from '../lib/capability-projection.js';
import { correctedPreflight, deploymentObservation, detectAutoVerifyCommand, documentCheckFiles, emptySearch, endsWithPhpUnit, failedPhpUnitInvocation, resolveBrowserExtensionRoot, resolveVerificationRoot, validationCommandKeys } from '../../lib/verification-command.js';
import { ACTION_APPROVALS, asksAboutPriorTurns, browserFollowUp, buildTaskRequirements, explicitlyReadOnly, isImplementationIntent, isLocalDisplayDefect, isStatusQuestion, orchestrationApproval, reportedPageIssue, requestText, resumeAfterToolFailure, sourceAssessment, submissionFailure, TASK_FIDELITY_RULES, textOf } from '../lib/task-requirements.js';
import { createDefectEvidence } from '../lib/defect-evidence.js';
import { executableOnPath, freshGradleReport, isFocusedTestCommand, phpTestPreflight, testIdentity, scenarioHints } from '../lib/scenario-tests.js';
import { getWorkspaceIndexAsync } from '../../lib/workspace-index.js';
import { testOutcome } from '../../lib/test-results.js';
import { batchUpdateReceipt, completionContract, coverageContext, createTurnRecovery, EDIT_ACTION, laravelSeedRun, projectCapabilitiesFor, projectRecovery, resumeVerification, seedReadback, selectOutcome, verifiedExistingBehavior } from '../lib/turn-recovery.js';
import { browserFailureDetail, executionRecoveryHint, missingReadPath } from '../lib/execution-recovery.js';
import { isUiChange, passedBrowserVerification as validBrowserEvidence } from '../../lib/browser-verification.js';
import { browserWebEvidence } from '../../lib/web-evidence.js';
import { SessionActionLimiter, formatActionLimit } from '../lib/session-action-limiter.js';
import { ActionResultCache, canonicalActionKey } from '../lib/action-result-cache.js';
import { testRunRegistry } from '../lib/test-run-registry.js';

function validInlineImage(url) {
  const prefix = /^data:image\/[a-z0-9.+-]+;base64,/i.exec(url);
  if (!prefix) return false;
  const data = url.slice(prefix[0].length);
  return data.length > 0 && data.length % 4 === 0 && /^[a-z0-9+/]+={0,2}$/i.test(data);
}

const ACTION_BUDGET_EXEMPT_TOOLS = new Set(['fauna_plan', 'fauna_substep']);
const CROSS_TURN_CACHEABLE_TOOLS = new Set([
  'fauna_read_file', 'fauna_grep', 'fauna_file_search', 'fauna_workspace_search',
  'fauna_semantic_search', 'fauna_workspace_context', 'fauna_symbols',
  'fauna_diagnostics', 'fauna_language_diagnostics', 'fauna_get_agent_instructions',
  'fauna_list_skills', 'fauna_get_skill',
]);

export function isStatusOnlyTurn(messages = []) {
  const latest = [...messages].reverse().find(message => message?.role === 'user');
  if (!latest) return false;
  if (latest.turnIntent === 'status') return true;
  return isStatusQuestion(requestText(String(latest._displayText || latestUserText([latest])), latest.requestLength));
}

function pendingPageStatus(runs, messages) {
  const seen = new Set();
  const lines = [];
  const issues = runs.map(run => {
    if (run.pageIssue) return { ...run.pageIssue, verified: run.pageIssue.verified && run.status === 'completed' };
    return run.unfinished?.browser && reportedPageIssue(run.taskContext?.intent || '');
  });
  // Older exports lack run receipts. A failed check can keep work pending,
  // but assistant prose is never evidence of a successful verification.
  for (let i = messages.length - 1; i > 0; i--) {
    const reply = messages[i];
    const request = messages[i - 1];
    if (reply.role !== 'assistant' || request.role !== 'user' || typeof request.content !== 'string') continue;
    if (reply.taskOutcome?.status !== 'BLOCKED' && !/^Error: Completion blocked: mandatory in-app browser verification/i.test(reply.content)) continue;
    const issue = reportedPageIssue(request.content.split('\n\n[')[0]);
    if (issue) issues.push(issue);
  }
  for (const issue of issues) {
    if (!issue) continue;
    const key = `${issue.target} ${issue.symptom}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (issue.verified) continue;
    const reason = {
      authentication_required: 'The browser reached sign-in, not the requested page.',
      journey_setup_failed: 'The browser check could not start.',
      invalid_display_assertion: 'The display assertion was invalid; the page was not checked.',
      dom_mismatch: 'The visible result did not match the expected value.',
      unexpected_redirect: 'The browser reached a different page.',
    }[issue.code] || 'No matching browser verification passed.';
    lines.push(`- ${new URL(issue.target).pathname} (${issue.symptom}): unverified. ${reason}`);
  }
  return lines.length ? ['Pending browser checks:', ...lines,
    'Passing tests or a working asset do not verify the page. Check the affected page in the original browser session.'].join('\n') : '';
}

export function buildStatusProcessContext(snapshot, { conversationId, projectId } = {}) {
  const items = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const relevant = items.filter(item =>
    (conversationId && item.conversationId === conversationId)
    || (projectId && item.projectId === projectId));
  const active = relevant.filter(item => item.status === 'running' || item.status === 'stopping');
  const recent = relevant.filter(item => !active.includes(item)).slice(0, 5);
  const lines = [
    '## Authoritative status snapshot',
    'This is a status-only turn. Answer the question without calling tools or resuming the plan.',
  ];
  if (active.length) {
    lines.push('Host-tracked commands currently active for this conversation/project:');
    for (const item of active) lines.push(`- ${item.status}: ${item.command}`);
  } else {
    lines.push('No host-tracked command or test is currently running for this conversation/project.');
    lines.push('Planned, pending, incomplete, or unverified work is NOT in progress. Never describe it as running or say you will check its result later.');
  }
  if (recent.length) {
    lines.push('Most recent completed host-tracked commands:');
    for (const item of recent) lines.push(`- ${item.status}${item.exitCode === null ? '' : ` (exit ${item.exitCode})`}: ${item.command}`);
  }
  lines.push('Report only states supported by this snapshot and recorded conversation evidence. Clearly label remaining work as pending or not run.');
  return lines.join('\n');
}

export function isInlineMediaRequest(text) {
  const request = String(text || '').trim();
  if (/^(?:(?:please|can you|could you|would you)\s+)?(?:fix|implement|repair|patch|update|change|modify|edit|refactor|build|create)\b/i.test(request)
    || /\b(?:source code|codebase|repository|implementation|component)\b/i.test(request)) return false;
  return /\b(?:play|listen|render|show|display|embed)\b/i.test(request)
    && /\b(?:audio|music|song|songs|track|tracks|playlist|podcast|video|media)\b/i.test(request)
    && /\b(?:here|chat|player|playlist)\b/i.test(request);
}

// ── Tool-driven Decision Prompt bridge ────────────────────────────────────
// Any tool (self-tool, agent tool, MCP tool) can pause the agent and
// surface the Decision Prompt UI by returning a JSON payload shaped:
//   { ok, paused: true, code: 'AWAITING_USER_DECISION', action: { ... } }
// The canonical producer is the fauna_ask_user_decision self-tool, but the
// contract is intentionally generic so plugins, MCP servers, and agent
// tools can raise their own gates without hard-coding domain logic here.
//
// Returns a well-formed action object, or null if the tool result does
// not carry one.
export function extractEmbeddedUserAction(rawResult, toolName) {
  if (!rawResult || typeof rawResult !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(rawResult); }
  catch (_) { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const isPaused = parsed.paused === true || parsed.code === 'AWAITING_USER_DECISION';
  const action = parsed.action;
  if (!isPaused || !action || typeof action !== 'object') return null;
  const options = Array.isArray(action.options) ? action.options.filter(o =>
    o && typeof o === 'object' && o.id && o.label && o.response) : [];
  if (options.length < 2) return null;
  const normalized = {
    id: String(action.id || ('agent-decision-' + Date.now())),
    kind: String(action.kind || 'agent-decision'),
    toolName: String(action.toolName || toolName || ''),
    title: String(action.title || 'Your input is required'),
    prompt: String(action.prompt || 'The agent is waiting for you before it can continue.'),
    options: options.map(o => {
      const opt = {
        id: String(o.id),
        label: String(o.label),
        response: String(o.response),
      };
      if (o.description) opt.description = String(o.description);
      if (o.recommended) opt.recommended = true;
      return opt;
    }),
    allowCustom: action.allowCustom !== false,
  };
  if (action.customLabel) normalized.customLabel = String(action.customLabel);
  if (action.customPlaceholder) normalized.customPlaceholder = String(action.customPlaceholder);
  if (action.url) normalized.url = String(action.url);
  if (action.code) normalized.code = String(action.code);
  if (action.kind === 'mcp-auth' && action.serverId) normalized.serverId = String(action.serverId);
  return normalized;
}

export function detectRequiredUserAction(toolName, args = {}, result = '') {
  const output = String(result || '');
  if (toolName === 'fauna_browser' && ['navigate', 'verify', 'click', 'submit'].includes(args.action)
    && output.includes('authentication_required')) {
    let response;
    try { response = JSON.parse(output); } catch { response = null; }
    if (response?.ok === false && response.code === 'authentication_required') {
      return { id: 'browser-sign-in', kind: 'browser-auth', toolName, title: 'Sign in to continue',
        prompt: 'The requested page redirected to sign-in. Sign in directly in the Fauna browser, then continue.',
        options: [{ id: 'continue', label: 'Continue', response: 'Continue the unfinished task.' },
          { id: 'stop', label: 'Stop', response: 'Stop this task.' }] };
    }
  }
  const command = String(args?.command || args?.input || '');
  const browserUrlPattern = /https?:\/\/[^\s<>'"]+/i;
  const deviceUrlPattern = /https?:\/\/(?:login\.microsoft(?:online)?\.com|microsoft\.com)\/(?:device|devicelogin)\b/i;
  const hasDeviceUrl = deviceUrlPattern.test(output);
  const hasDeviceInstruction = /(?:enter|use)\s+(?:the\s+)?code\b|device[- ]code|to sign in,?\s+use a web browser/i.test(output);
  const isDeviceLoginCommand = /\bauth\s+login\b.*\bdevice[- ]code\b/i.test(command);
  const isCoworkLoginCommand = /\bcowork\s+auth\s+login\b/i.test(command);
  const browserPrompt = /open(?:ing|ed)?\s+(?:your\s+)?(?:default\s+)?browser|complete\s+(?:the\s+)?sign[ -]?in|continue\s+in\s+(?:your\s+)?browser|waiting\s+for\s+(?:browser\s+)?auth/i.test(output);
  const authCompleted = /successfully\s+(?:authenticated|signed\s+in)|authentication\s+(?:is\s+)?complete|logged\s+in\s+successfully/i.test(output);

  // Generic tool-driven pause: any tool (self-tool, agent tool, MCP tool)
  // can request the Decision Prompt by returning a JSON payload shaped
  // like { paused: true, action: {...} } or { code: 'AWAITING_USER_DECISION', action: {...} }.
  // fauna_ask_user_decision is the canonical producer of this shape.
  if (output && (output.includes('"action"') || output.includes('"paused"'))) {
    const embedded = extractEmbeddedUserAction(output, toolName);
    if (embedded) return embedded;
  }

  if (hasDeviceUrl && (hasDeviceInstruction || isDeviceLoginCommand)) {
    const codeMatch = output.match(/\b(?:enter|code(?:\s+is)?[:\s]+)\s*([A-Z0-9]{6,12})\b/i);
    return {
      id: 'cowork-browser-auth',
      kind: 'device-code-auth',
      toolName: String(toolName || ''),
      title: 'Sign in to Cowork',
      prompt: 'The device-code flow is not supported. Choose the recommended browser sign-in to continue.',
      allowCustom: true,
      options: [
        {
          id: 'retry-browser',
          label: 'Retry with browser sign-in',
          description: 'Run the supported Cowork login once and wait for the browser flow.',
          recommended: true,
          response: 'Retry Cowork authentication once using cowork auth login without the device-code option, then wait for me.',
        },
        {
          id: 'cancel-auth',
          label: 'Stop authentication',
          response: 'Stop the Cowork authentication attempt and do not retry it.',
        },
      ],
      url: (output.match(deviceUrlPattern) || [])[0] || null,
      code: codeMatch ? codeMatch[1].toUpperCase() : null,
    };
  }

  if (isCoworkLoginCommand && browserPrompt && !authCompleted) {
    return {
      id: 'cowork-browser-auth',
      kind: 'browser-auth',
      toolName: String(toolName || ''),
      title: 'Complete Cowork sign-in',
      prompt: 'Cowork opened a browser sign-in and Fauna is paused until you finish it.',
      allowCustom: true,
      options: [
        {
          id: 'completed',
          label: 'I completed sign-in',
          description: 'Verify authentication once, then continue the current task.',
          recommended: true,
          response: 'I completed the Cowork browser sign-in. Verify authentication once and continue the task.',
        },
        {
          id: 'cancel-auth',
          label: 'Stop authentication',
          response: 'Stop the Cowork authentication attempt and do not retry it.',
        },
      ],
      url: (output.match(browserUrlPattern) || [])[0] || null,
      code: null,
    };
  }

  return null;
}

// ── Created-file artifact detection ──────────────────────────────────────
// Files created via the fauna_write_file / fauna_write_files / fauna_shell_exec
// function tools bypass the client-side ```write-file / ```shell-exec render
// path, so no entity card gets injected and the model just prints a raw path.
// We detect the created path server-side and stream an `artifact_created`
// event so the client can inject an entity card that opens the artifact pane.
const _ARTIFACT_EXT_TYPE = {
  md: 'markdown', markdown: 'markdown', json: 'json', csv: 'csv',
  html: 'html', htm: 'html', svg: 'svg', pdf: 'pdf',
  doc: 'docx', docx: 'docx', rtf: 'docx', odt: 'docx', pages: 'docx',
  ppt: 'deck', pptx: 'deck', key: 'deck', odp: 'deck',
  xls: 'xlsx', xlsx: 'xlsx', ods: 'xlsx', numbers: 'xlsx',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
};
const _ARTIFACT_CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java',
  'cs', 'php', 'sh', 'zsh', 'bash', 'css', 'xml', 'yaml', 'yml', 'txt',
]);
export function artifactTypeForPath(p) {
  const ext = (String(p || '').split('.').pop() || '').toLowerCase();
  if (_ARTIFACT_EXT_TYPE[ext]) return _ARTIFACT_EXT_TYPE[ext];
  if (_ARTIFACT_CODE_EXT.has(ext)) return 'code';
  return 'text';
}

function _activityDisplayPath(value) {
  const fullPath = String(value || '').trim();
  return { path: fullPath, name: fullPath ? path.basename(fullPath) : 'file' };
}

function _patchActivityFiles(patchText) {
  const source = String(patchText || '');
  if (!/^\s*\*\*\* Begin Patch\s*$/m.test(source) || !/^\s*\*\*\* End Patch\s*$/m.test(source)) return [];
  const files = [];
  let current = null;
  for (const line of source.split('\n')) {
    const header = line.match(/^\*\*\* (Add|Update|Delete) File:\s*(.+)$/);
    if (header) {
      const file = _activityDisplayPath(header[2]);
      current = { ...file, operation: header[1].toLowerCase(), additions: 0, deletions: 0, hunks: 0 };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) current.hunks++;
    else if (line.startsWith('+') && !line.startsWith('+++')) current.additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) current.deletions++;
  }
  return files;
}

function nativeBrowserWindow(windows = []) {
  return windows.find(win => {
    if (win.isDestroyed?.() || !win.webContents?.send || !win.webContents?.getURL) return false;
    try {
      const url = new URL(win.webContents.getURL());
      return /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname)
        && ['/', '/index.html'].includes(url.pathname);
    } catch (_) { return false; }
  });
}

export function buildToolActivityDescriptor(toolName, args = {}) {
  const descriptor = { kind: 'tool', label: formatToolLabel(toolName, args), toolName };
  if (toolName === 'fauna_browser') {
    const shape = step => ({
      action: /^[a-z-]{1,32}$/.test(step?.action) ? step.action : 'unknown',
      ...(step?.selector ? { selector: /^[#.a-zA-Z][\w.#:>-]{0,80}$/.test(step.selector) ? step.selector : '[complex selector]' } : {}),
      ...(/^(count|visible|value|text|style|attribute|rect)$/.test(step?.property) ? { property: step.property } : {}),
    });
    return { ...descriptor, browser: { ...shape(args),
      target: ['isolated', 'extension'].includes(args.target) ? args.target : 'internal',
      ...(args.mode === 'display' ? { mode: 'display' } : {}),
      ...(Array.isArray(args.steps) ? { steps: args.steps.slice(0, 20).map(shape) } : {}) } };
  }
  if (toolName === 'fauna_shell_exec' || (toolName === 'fauna_test_results' && !args.output)) {
    return { ...descriptor, kind: 'shell', label: toolName === 'fauna_test_results' ? 'Test command' : 'Shell command', command: scrubSecrets(String(args.command || '')).text, cwd: String(args.cwd || '') };
  }

  if (toolName === 'fauna_read_file') {
    const file = _activityDisplayPath(args.path);
    const startLine = Math.max(1, Number(args.startLine) || 1);
    const endLine = Number(args.endLine) > 0 ? Number(args.endLine) : null;
    const rangeLabel = endLine ? `, lines ${startLine} to ${endLine}` : (args.startLine ? `, from line ${startLine}` : '');
    return { ...descriptor, kind: 'read', label: `Read ${file.name}${rangeLabel}`, ...file, startLine, endLine };
  }
  if (toolName === 'fauna_file_search') {
    return {
      ...descriptor,
      kind: 'search',
      label: 'Searched for files',
      query: String(args.pattern || ''),
      queryType: 'glob',
      scope: String(args.cwd || ''),
    };
  }
  if (toolName === 'fauna_grep') {
    const isRegex = args.isRegex === true || args.isRegexp === true;
    return {
      ...descriptor,
      kind: 'search',
      label: isRegex ? 'Searched for regex' : 'Searched for text',
      query: String(args.query || ''),
      queryType: isRegex ? 'regex' : 'text',
      include: String(args.includePattern || args.include || ''),
      scope: String(args.cwd || ''),
    };
  }
  if (toolName === 'fauna_workspace_search') {
    return {
      ...descriptor,
      kind: 'search',
      label: 'Searched workspace concepts',
      query: String(args.query || ''),
      queryType: 'semantic',
      scope: String(args.cwd || ''),
    };
  }
  if (toolName === 'fauna_replace_string') {
    const file = _activityDisplayPath(args.path);
    const oldLines = String(args.old_string || '').split('\n').length;
    const newLines = String(args.new_string || '').split('\n').length;
    return {
      ...descriptor,
      kind: 'edit',
      label: `Edited ${file.name}`,
      files: [{ ...file, operation: 'update', additions: newLines, deletions: oldLines, hunks: 1 }],
    };
  }
  if (toolName === 'fauna_apply_patch') {
    const files = _patchActivityFiles(args.patch);
    return {
      ...descriptor,
      kind: 'edit',
      label: files.length === 1 ? `Edited ${files[0].name}` : (files.length ? `Edited ${files.length} files` : 'Applying patch'),
      files,
    };
  }
  if (toolName === 'fauna_write_document') {
    return { ...descriptor, kind: 'edit', label: `Create document: ${args.filename || 'untitled'}` };
  }
  if (toolName === 'fauna_write_file') {
    const file = _activityDisplayPath(args.path);
    return {
      ...descriptor,
      kind: 'edit',
      label: `${args.append ? 'Updated' : 'Wrote'} ${file.name}`,
      files: [{ ...file, operation: args.append ? 'append' : 'write', additions: String(args.content || '').split('\n').length, deletions: 0, hunks: 0 }],
    };
  }
  if (toolName === 'fauna_write_files') {
    const files = (Array.isArray(args.files) ? args.files : []).map((item) => {
      const file = _activityDisplayPath(item?.path);
      return { ...file, operation: item?.append ? 'append' : 'write', additions: String(item?.content || '').split('\n').length, deletions: 0, hunks: 0 };
    });
    return { ...descriptor, kind: 'edit', label: `Wrote ${files.length} files`, files };
  }
  if (toolName === 'fauna_diagnostics' || toolName === 'fauna_language_diagnostics') {
    return {
      ...descriptor,
      kind: 'diagnostics',
      label: 'Checked diagnostics',
      command: scrubSecrets(String(args.command || '')).text,
      scope: String(args.cwd || ''),
    };
  }
  return descriptor;
}

function commandFailure(result) {
  const failure = result.failures?.[0] || result.errors?.[0];
  const exception = result.stderr?.includes('Traceback (most recent call last):')
    && result.stderr.trim().split('\n').at(-1).match(/^([\w.]+(?:Error|Exception|Interrupt))\b/)?.[1];
  const reason = result.timedOut ? 'Command timed out' : result.killed ? 'Command stopped'
    : result.signal ? `Command interrupted by ${result.signal}` : result.error || (failure?.name && `Failed test: ${failure.name}`)
    || (exception && `Python traceback: ${exception}`)
    || (Number.isInteger(result.exitCode) ? `Exited with code ${result.exitCode}` : 'Command failed without an exit code');
  const output = [failure?.message, result.stderr, result.stdout || result.raw]
    .filter(Boolean).map(text => scrubSecrets(String(text)).text.trim().slice(-1600)).join('\n');
  const summary = scrubSecrets(String(reason)).text.slice(0, 500);
  return { status: 'failed', summary, output: output || summary };
}

export function buildToolActivityResult(toolName, args = {}, result) {
  let parsed = result;
  if (typeof result === 'string') {
    try { parsed = JSON.parse(result); } catch (_) { parsed = null; }
  }
  const detail = toolName === 'fauna_browser' && browserFailureDetail(args.action, parsed);
  if (toolName === 'fauna_shell_exec' && parsed?.code === 'NO_MATCHES') {
    return { status: 'completed', summary: parsed.message };
  }
  if (['fauna_shell_exec', 'fauna_test_results'].includes(toolName) && parsed &&
    (parsed.ok === false || parsed.killed || parsed.timedOut || (Number.isInteger(parsed.exitCode) && parsed.exitCode !== 0))) {
    return commandFailure(parsed);
  }
  if (detail && args.action !== 'verify') {
    return { status: 'failed', summary: detail.summary, browserResult: { code: detail.code } };
  }
  if (toolName === 'fauna_browser' && isBrowserRead(args.action) && parsed?.version === 1) {
    const entries = parsed.data?.events || parsed.data?.log?.entries || parsed.data?.candidates;
    const statuses = (entries || []).map(entry => entry.response?.status ?? entry.status).filter(Number.isInteger);
    return { status: parsed.ok ? 'completed' : 'failed',
      summary: !parsed.ok ? parsed.error : parsed.data?.candidates ? `Grouped ${entries.length} request outcomes`
        : entries ? `Observed ${entries.length} requests`
        : parsed.data?.elements ? `Inspected ${parsed.data.elements.length} elements` : 'Diagnostic read completed',
      browserResult: { statuses, code: parsed.code, truncated: parsed.truncated === true } };
  }
  if (toolName === 'fauna_browser' && args.action === 'network' && parsed?.ok && Array.isArray(parsed.requests)) {
    const statuses = parsed.requests.map(entry => entry?.status).filter(Number.isInteger).slice(-15);
    return { status: 'completed', summary: `Recent network entries: ${parsed.requests.length}`,
      browserResult: { statuses, truncated: parsed.truncated === true } };
  }
  if (toolName === 'fauna_browser' && parsed && ['verify', 'snapshot', 'select', 'navigate'].includes(args.action)) {
    const failed = parsed.ok === false || parsed.isError === true;
    const checks = Array.isArray(parsed.checks) ? parsed.checks.slice(0, 20).map(check => ({
      ok: check?.ok === true, matched: Number.isInteger(check?.matched) ? check.matched : undefined,
      visible: check?.visible === true,
      ...(['count', 'visible', 'rect'].includes(check?.property) && ['number', 'boolean'].includes(typeof check.actual)
        && typeof check.actual === typeof check.expected ? { actual: check.actual, expected: check.expected } : {}),
    })) : [];
    const code = /^[a-z_]{1,48}$/.test(parsed.code) ? parsed.code : undefined;
    const browserResult = { code, checks, consoleChecked: parsed.consoleChecked === true,
      consoleErrors: Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors.length : undefined,
      matched: Number.isInteger(parsed.matched) ? parsed.matched : undefined, truncated: parsed.truncated === true };
    const failure = parsed.error === 'Browser permission is disabled for this task'
      ? parsed.error : (code || 'Browser action failed').replace(/_/g, ' ');
    const summary = failed ? detail?.summary || failure
      : args.action === 'verify' ? `Checked ${checks.length} DOM assertions`
        : args.action === 'snapshot' && browserResult.matched != null ? `Found ${browserResult.matched} elements` : 'Completed';
    if (failed && args.action === 'verify') {
      const step = Number.isInteger(parsed.failedStep) && parsed.failedStep > 0 && args.steps?.[parsed.failedStep - 1];
      if (step && /^(?:click|wait|type|select|assert|press|wait-for-drop)$/.test(step.action)) {
        browserResult.failedStep = parsed.failedStep;
        browserResult.action = step.action;
      }
      const categories = new Set();
      for (const error of [parsed.exception, parsed.error, ...(Array.isArray(parsed.consoleErrors) ? parsed.consoleErrors : [])]) {
        const category = typeof error === 'string' && error.match(/\b(?:(?:Type|Reference|Syntax|Range|Eval|URI)Error|DOMException|TimeoutError|ERR_[A-Z_]{2,48})\b/)?.[0];
        if (category) categories.add(category);
      }
      if (categories.size) browserResult.errorTypes = [...categories].slice(0, 6);
      const output = [browserResult.failedStep && `Step ${browserResult.failedStep}: ${browserResult.action}`,
        summary, browserResult.errorTypes?.join(', ')].filter(Boolean).join('\n');
      return { status: 'failed', summary, browserResult, output };
    }
    return { status: failed ? 'failed' : 'completed', summary, browserResult };
  }
  if (parsed && (parsed.ok === false || parsed.isError === true)) {
    return { status: 'failed', summary: scrubSecrets(String(parsed.error || 'Tool failed')).text.slice(0, 500) };
  }
  if (toolName === 'fauna_browser' && args.action === 'extract') {
    const webEvidence = browserWebEvidence(args, parsed);
    return {
      status: 'completed', summary: webEvidence ? `Read ${new URL(webEvidence.url).origin}` : 'No readable live page content',
      ...(webEvidence ? { webEvidence } : {}),
    };
  }
  if (toolName === 'fauna_read_file' && parsed) {
    if (parsed.image) return { status: 'completed', summary: `${parsed.image.format} image, ${parsed.image.width} x ${parsed.image.height}`, paths: [parsed.path] };
    const start = Math.max(1, Number(args.startLine) || 1);
    const totalLines = Math.max(0, Number(parsed.totalLines) || 0);
    const requestedEnd = Number(args.endLine) > 0 ? Number(args.endLine) : totalLines;
    const end = Math.min(requestedEnd, totalLines);
    const selectedLines = totalLines && start <= end ? end - start + 1 : 0;
    return {
      status: 'completed',
      summary: [selectedLines ? `${selectedLines} lines` : '', Number(parsed.bytes) >= 0 ? `${Number(parsed.bytes).toLocaleString()} bytes` : '', parsed.truncated ? 'truncated' : ''].filter(Boolean).join(' · '),
      ...(parsed.ok === true && typeof parsed.path === 'string' && path.isAbsolute(parsed.path) ? { paths: [parsed.path] } : {}),
    };
  }
  if (toolName === 'fauna_grep' && parsed) {
    return { status: 'completed', summary: `${Number(parsed.count) || 0} results · ${Number(parsed.filesScanned) || 0} files scanned` };
  }
  if (toolName === 'fauna_workspace_search' && parsed) {
    return { status: 'completed', summary: `${Number(parsed.count) || 0} ranked results${parsed.cache?.hit ? ' · index cache hit' : ''}` };
  }
  if (toolName === 'fauna_language_diagnostics' && parsed) {
    return { status: 'completed', summary: `${Number(parsed.count) || 0} language diagnostics · ${parsed.engine || 'language service'}` };
  }
  if (toolName === 'fauna_file_search' && parsed) {
    const paths = parsed.ok === true && typeof parsed.root === 'string' && path.isAbsolute(parsed.root) && Array.isArray(parsed.files)
      ? parsed.files.filter(file => typeof file === 'string').slice(0, 20).map(file => path.resolve(parsed.root, file)) : [];
    return { status: 'completed', summary: `${Number(parsed.count) || 0} files found${parsed.truncated ? ' · truncated' : ''}`,
      ...(paths.length ? { paths } : {}) };
  }
  if (toolName === 'fauna_speak' || toolName === 'fauna_podcast') {
    if (parsed?.ok !== true || typeof parsed.path !== 'string' || !path.isAbsolute(parsed.path)) {
      return { status: 'failed', summary: 'Audio output was not confirmed' };
    }
    const durationSec = Number.isFinite(parsed.durationSec) && parsed.durationSec > 0 ? parsed.durationSec : null;
    return { status: 'completed', summary: `Audio saved: ${parsed.path}${durationSec ? ` (${durationSec}s, decoded by the audio tool)` : ''}`, artifacts: [{ kind: 'audio', path: parsed.path,
      ...(durationSec ? { durationSec } : {}),
      ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}) }] };
  }
  if (toolName === 'fauna_apply_patch') {
    if (!parsed || !Array.isArray(parsed.results)) return { status: 'failed', summary: 'Patch result was not confirmed' };
    const count = parsed.results.length;
    return { status: 'completed', summary: `${count} file${count === 1 ? '' : 's'} patched` };
  }
  if (toolName === 'fauna_replace_string') return { status: 'completed', summary: 'Replacement applied' };
  if (toolName === 'fauna_write_document') return parsed?.result?.sha256
    ? { status: 'completed', summary: `Verified document (${parsed.result.bytes} bytes)` }
    : { status: 'failed', summary: 'Document receipt missing' };
  if (toolName === 'fauna_write_file') return { status: 'completed', summary: 'File written' };
  if (toolName === 'fauna_write_files') {
    const count = Array.isArray(parsed?.results) ? parsed.results.length : (Array.isArray(args.files) ? args.files.length : 0);
    return { status: 'completed', summary: `${count} file${count === 1 ? '' : 's'} written` };
  }
  if (toolName === 'fauna_shell_exec' && parsed && parsed.exitCode != null) {
    return { status: Number(parsed.exitCode) === 0 ? 'completed' : 'failed', summary: `Exited with code ${parsed.exitCode}` };
  }
  if (toolName === 'fauna_shell_exec') {
    const formattedExit = String(result || '').match(/^exit=(-?\d+)\b/);
    if (formattedExit) {
      const exitCode = Number(formattedExit[1]);
      return { status: exitCode === 0 ? 'completed' : 'failed', summary: `Exited with code ${exitCode}` };
    }
  }
  return { status: 'completed', summary: '' };
}

export function formatToolProgress(toolName, args = {}, elapsedSeconds = 0, state = 'running') {
  const elapsed = Math.max(0, Math.floor(Number(elapsedSeconds) || 0));
  const suffix = elapsed > 0 ? ` · ${elapsed}s` : '';
  if (toolName === 'fauna_speak') {
    const chars = String(args.text || '').length;
    if (state === 'completed') return `Audio ready${suffix}`;
    if (state === 'failed') return `Audio generation failed${suffix}`;
    return `Synthesizing ${chars.toLocaleString()} characters of audio${suffix}`;
  }
  if (toolName === 'fauna_podcast') {
    const segments = Array.isArray(args.segments) ? args.segments.length : 0;
    if (state === 'completed') return `Podcast ready${suffix}`;
    if (state === 'failed') return `Podcast generation failed${suffix}`;
    return `Synthesizing ${segments} podcast segment${segments === 1 ? '' : 's'}${suffix}`;
  }
  if (state === 'completed') return `Completed${suffix}`;
  if (state === 'failed') return `Failed${suffix}`;
  return `Still running${suffix}`;
}

export function formatToolPhaseProgress(toolName, progress = {}, elapsedSeconds = 0) {
  const elapsed = Math.max(0, Math.floor(Number(elapsedSeconds) || 0));
  const suffix = elapsed > 0 ? ` · ${elapsed}s` : '';
  if (toolName !== 'fauna_speak' && toolName !== 'fauna_podcast') {
    return formatToolProgress(toolName, {}, elapsed, 'running');
  }
  if (progress.phase === 'cached') return `Using cached audio${suffix}`;
  if (progress.phase === 'load-model') {
    const percent = Number.isFinite(progress.fraction) ? Math.round(progress.fraction * 100) : 0;
    return `Loading speech model${percent > 0 ? ` · ${percent}%` : ''}${suffix}`;
  }
  if (progress.phase === 'synthesize') {
    const total = Math.max(0, Number(progress.total) || 0);
    const index = Math.max(0, Number(progress.index) || 0);
    if (total && index >= total) return `Speech synthesis complete${suffix}`;
    return total ? `Synthesizing audio segment ${Math.min(index + 1, total)} of ${total}${suffix}` : `Synthesizing audio${suffix}`;
  }
  if (progress.phase === 'encode') return progress.fraction >= 1 ? `Audio encoding complete${suffix}` : `Encoding MP3${suffix}`;
  return `Generating audio${suffix}`;
}
// Extensions worth surfacing as a card from a shell command. Kept tight so
// intermediate .log / .tmp redirects don't spam the conversation with cards.
const _SHELL_PRESENTABLE_EXT = /\.(pptx|ppt|key|odp|docx|doc|rtf|odt|pages|xlsx|xls|ods|numbers|pdf|html|htm|csv|md|markdown|json|svg|png|jpe?g|gif|webp)$/i;
function _resolveArtifactPath(p, cwd) {
  let raw = String(p || '').trim().replace(/^['"]|['"]$/g, '');
  if (!raw) return '';
  if (raw.startsWith('~/')) raw = path.join(os.homedir(), raw.slice(2));
  else if (!path.isAbsolute(raw)) raw = path.resolve(cwd || os.homedir(), raw);
  return raw;
}
// Scan a shell command for presentable output files it created (python-pptx
// prs.save("deck.pptx"), openpyxl wb.save('report.xlsx'), redirects, -o flags).
// Only returns paths that actually exist on disk as regular files.
export function detectShellArtifacts(command, cwd) {
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p || /[*?$`]/.test(p) || /^-/.test(p)) return;
    const resolved = _resolveArtifactPath(p, cwd);
    if (!resolved || seen.has(resolved) || !_SHELL_PRESENTABLE_EXT.test(resolved)) return;
    try { if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return; } catch (_) { return; }
    seen.add(resolved);
    out.push({ path: resolved, type: artifactTypeForPath(resolved) });
  };
  const cmd = String(command || '');
  // Explicit save/write calls. Do not treat every quoted existing path as an
  // output: commands often quote input evidence such as package.json.
  cmd.replace(/\b(?:save|writeFileSync|writeFile|toFile|export)\s*\(\s*["']([^"'\n]{1,300}?\.[A-Za-z0-9]{1,6})["']/g, (m, p) => { push(p); return m; });
  // Python-style open(path, 'w'|'a'|'x') output handles.
  cmd.replace(/\bopen\s*\(\s*["']([^"'\n]{1,300}?\.[A-Za-z0-9]{1,6})["']\s*,\s*["'][wax][^"']*["']/g, (m, p) => { push(p); return m; });
  // Redirects and tee targets.
  cmd.replace(/(?:>>?|\btee\b)\s+([^\s;|&]+)/g, (m, p) => { push(p); return m; });
  // -o / --output / --out targets.
  cmd.replace(/(?:-o|--output|--out)[=\s]+([^\s;|&]+)/g, (m, p) => { push(p); return m; });
  return out;
}

function buildCustomMcpContext(status) {
  const servers = Array.isArray(status?.servers) ? status.servers : [];
  if (!servers.length) return '';

  const lines = servers.slice(0, 20).map((server) => {
    const flags = [];
    flags.push(server.enabled ? 'enabled' : 'disabled');
    flags.push(server.running ? 'running' : 'stopped');
    if (server.auth?.requiresAuth) flags.push(server.auth.authorized ? 'auth ok' : 'auth required');
    const toolNames = Array.isArray(server.tools) && server.tools.length
      ? `; tools: ${server.tools.slice(0, 12).join(', ')}${server.tools.length > 12 ? ', ...' : ''}`
      : '';
    const error = server.lifecycle?.lastError ? `; last error: ${String(server.lifecycle.lastError).slice(0, 180)}` : '';
    const url = server.url ? `; url: ${server.url}` : '';
    return `- ${server.name || server.id} [serverId: ${server.id}] (${server.transport || 'unknown'}, ${flags.join(', ')}${url}${toolNames}${error})`;
  }).join('\n');

  return '\n## Configured MCP Servers\n' +
    'This is a local catalog, not a live health check. Cached tools are available without reconnecting. Only call fauna_connect_mcp for a specific enabled HTTP server when its capabilities are needed for the current task; provide the serverId and a task-specific reason. Never connect to unrelated servers just to check availability or sign-in. After connecting, use the returned callable tools. Historical errors on unrelated servers do not block your task and do not need to be reported. Stdio servers are listed for awareness but are not callable from chat.\n' +
    lines;
}

function customMcpAuthResult(serverId, serverName, error) {
  const name = serverName || serverId;
  return JSON.stringify({
    ok: false, paused: true, error,
    action: {
      kind: 'mcp-auth', serverId,
      title: 'Sign in to ' + name,
      prompt: name + ' requires sign-in for this task. Select Sign in again to open the sign-in window, then submit your choice when you are ready.',
      options: [
        { id: 'retry', label: 'I signed in; retry', response: 'I completed sign-in to ' + name + '. Retry the required MCP connection and continue the previous task.', recommended: true },
        { id: 'skip', label: 'Continue without ' + name, response: 'Continue the previous task without ' + name + '. If it is required, explain what remains blocked instead.' },
      ],
    },
  });
}

// ── Skills manifest (VS Code Copilot-style) ──────────────────────────────
// Inject only the name + one-line description + file path of every
// installed skill on every turn. Bodies are loaded lazily via
// fauna_read_file when the model decides a description matches — same
// pattern VS Code Copilot uses. Cheap (~50–100 tokens/skill) and lets
// the model discover skills without a round-trip through
// fauna_list_skills.
//
// Discovery order (first-match-wins in listSkillsOnDisk):
//   1. <agentsDir>/<agent>/skills/<name>/SKILL.md   (agent-scoped)
//   2. <agentsDir>/_skills/<name>/SKILL.md          (global)
//   3. <workspaceRoot>/skills/<name>/SKILL.md       (repo pack)
//   4. ~/.config/fauna/skills/<name>/SKILL.md       (user pack)
export function buildSkillsManifestContext(agentsDir, agentName, workspaceRoot) {
  let skills;
  try { skills = listSkillsOnDisk(agentsDir, agentName, { workspaceRoot }); }
  catch (_) { return ''; }
  if (!skills || !skills.length) return '';
  const MAX_SKILLS = 60;                    // safety cap — beyond this switch to grouped/routed exposure
  const MAX_DESC_LEN = 400;                 // per-skill; long enough for good "WHEN…" descriptions
  // Large user packs can exceed the cap before bundled defaults are reached.
  // Reserve room for every non-overridden bundled skill so built-in workflows
  // remain available; first-match discovery has already removed overridden
  // bundled entries from `skills`.
  const bundled = skills.filter(skill => skill.scope === 'bundled');
  const externalLimit = Math.max(0, MAX_SKILLS - Math.min(bundled.length, MAX_SKILLS));
  const chosen = skills.length <= MAX_SKILLS
    ? skills
    : [
        ...skills.filter(skill => skill.scope !== 'bundled').slice(0, externalLimit),
        ...bundled.slice(0, MAX_SKILLS),
      ].slice(0, MAX_SKILLS);
  const lines = chosen.map(s => {
    const desc = String(s.description || '').replace(/\s+/g, ' ').trim();
    const truncated = desc.length > MAX_DESC_LEN ? desc.slice(0, MAX_DESC_LEN - 1) + '…' : desc;
    const scope = s.scope ? ` [${s.scope}]` : '';
    return `- ${s.name}${scope} — ${s.path}\n    ${truncated || '(no description)'}`;
  }).join('\n');
  const overflow = skills.length > MAX_SKILLS ? `\n\n(+${skills.length - MAX_SKILLS} more skill(s) not shown — call fauna_list_skills to enumerate.)` : '';
  return '\n## Available skills\n' +
    'The following skills are installed and available. Each is a self-contained playbook stored in a SKILL.md file. When a task matches a skill\'s description, load the full body with `fauna_read_file` (path is listed below) before proceeding — do NOT guess the workflow from the description alone.\n\n' +
    lines + overflow;
}

export function buildRoutedSkillsContext(agentsDir, agentName, workspaceRoot, query) {
  let skills;
  try { skills = listSkillsOnDisk(agentsDir, agentName, { workspaceRoot }); }
  catch (_) { return ''; }
  if (!skills?.length) return '';

  const catalog = buildCatalog(skills);
  const routed = routeSkill(query, catalog, { topK: 3 });
  if (!routed.top) {
    const names = catalog.docs.slice(0, 60).map(skill => skill.name).join(', ');
    return '\n## Skill routing\n' +
      'No skill matched this request confidently. Available skill names: ' + names + '.\n' +
      'Call `fauna_route_skill` if a specialized workflow becomes relevant, then load only the winning skill with `fauna_get_skill`.';
  }

  const lines = routed.plan.map(skill => {
    const description = String(skill.description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    const source = skills.find(candidate => candidate.name === skill.name);
    return `- ${skill.name} (${skill.confidence}; ${skill.scope}) — ${source?.path || ''}\n    ${description}`;
  }).join('\n');
  const topDoc = catalog.docs.find(skill => skill.name === routed.top);
  const neighbors = (topDoc?.related || []).slice(0, 5);
  const graphHint = neighbors.length ? `\nGraph neighbors: ${neighbors.join(', ')}.` : '';
  return '\n## Skill routing\n' +
    `Preflight selected \`${routed.top}\` with confidence ${routed.confidence}. ` +
    'Load the winning skill with `fauna_get_skill` before following its workflow; do not load unrelated skills.\n' +
    lines + graphHint;
}

export function registerChatRoute(app, {
  figma,
  customMcp = null,
  agentsDir,
  browserBuildContext = '',
  buildBrowserExtContext = () => '',
  psAcquire = () => {},
  psRelease = () => {},
  setActiveModel = () => {},
  getAvailableModels = null,
  getMainWindows = () => [],
  getElectronBrowserWindow = () => null,
  registerBackgroundBrowser = () => {},
  sendNotification = (title, body) => { console.log(`[notification] ${title}: ${body}`); },
  callPlaywrightMcpTool,
  resetPlaywrightMcpClient = () => {},
  workspaceRoot = process.cwd(),
  userConfigDir = null,
  userHome = null,
  // Shell exec deps for the fauna_shell_exec native tool. If absent, the tool
  // will return a runtime error and the model will fall back to ```bash blocks.
  shellBin = null,
  isWin = false,
  augmentedPath = null,
  npmEnv = {},
  shellProcs = null,
  runStore = null,
  conversationStore = null,
  resolveTelegramManagement = () => null,
  resolveTelegramBrowser = () => false,
  resolveTelegramConversationPermissions = () => null,
  actionLimiter = null,
  researchService = createResearchService(),
}) {
  const sessionActionLimiter = actionLimiter || new SessionActionLimiter({
    maxActions: Math.max(10, Number(process.env.FAUNA_SESSION_ACTION_LIMIT) || 60),
  });
  const actionResultCache = new ActionResultCache();
  const selfToolCatalog = new ToolCatalog(SELF_TOOL_DEFS, {
    fauna_experiment: { cluster: 'experiment', effect: 'workspace_write', cachePolicy: 'fresh' },
    fauna_web_search: { cluster: 'research', effect: 'read', cachePolicy: 'fresh' },
    fauna_fetch_web: { cluster: 'research', effect: 'read', cachePolicy: 'fresh' },
    fauna_research_sources: { cluster: 'research', effect: 'read', deferred: false },
    fauna_tool_search: { cluster: 'core', effect: 'read', deferred: false },
  });
  const promptBudgetManager = new PromptBudgetManager();
  const managedShellProfile = createManagedShellProfile({
    augmentedPath,
    extraEnv: npmEnv,
    homeDir: userHome || os.homedir(),
    isWin,
  });
  // ── File-edit undo ledger ─────────────────────────────────────────────
  // Stores old file contents from the most recent AI turn per conversation
  // so the client can offer Keep / Undo / View all edits.
  // Map<convId, { ts, files: [{path, name, before}] }>
  const _editLedger = new Map();
  const _EDIT_LEDGER_TTL_MS = 30 * 60 * 1000;        // 30 min expiry
  const _EDIT_LEDGER_MAX_FILE_BYTES = 512 * 1024;     // 512 KB per file

  app.get('/api/undo-edits/diff', (req, res) => {
    const cid = String(req.query.convId || '');
    const entry = _editLedger.get(cid);
    if (!entry) return res.json({ ok: false, error: 'No edit record for this conversation' });
    const files = entry.files.map(f => {
      let after = f.before ?? '';
      try { after = fs.readFileSync(f.path, 'utf8'); } catch (_) {}
      return { path: f.path, name: f.name, before: f.before ?? '', after };
    });
    res.json({ ok: true, files });
  });

  app.post('/api/undo-edits', (req, res) => {
    const cid = String((req.body || {}).convId || '');
    const entry = _editLedger.get(cid);
    if (!entry) return res.status(404).json({ ok: false, error: 'No edit record for this conversation' });
    const restored = [];
    const errors = [];
    for (const f of entry.files) {
      try {
        if (f.before === null) {
          // New file created this turn — delete it on undo
          try { fs.unlinkSync(f.path); } catch (_) {}
        } else {
          fs.mkdirSync(path.dirname(f.path), { recursive: true });
          atomicWriteFile(f.path, f.before, 'utf8');
        }
        restored.push(f.name);
      } catch (e) { errors.push({ name: f.name, error: e.message }); }
    }
    _editLedger.delete(cid);
    res.json({ ok: true, restored, errors });
  });

  // ── Dynamic Widget RPC bridge ────────────────────────────────────────
  // When the model calls a widget tool, chat.js opens a pending call here
  // and emits SSE to the frontend. The frontend forwards to the iframe and
  // POSTs the result back to /api/widget-tool-result, which resolves the
  // awaiting promise so the model loop continues.
  /** @type {Map<string,{resolve:(v:any)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>} */
  const widgetPendingCalls = new Map();
  const WIDGET_TOOL_TIMEOUT_MS = 15000;

  // ── Client-tool RPC bridge ── same pattern as widgets, but for built-in
  // renderer-only capabilities (browser actions, screenshots, etc.) that the
  // model needs to invoke via native function tools. The server sends a
  // client_tool_pending SSE event; the client executes and POSTs the result
  // back to /api/client-tool-result.
  /** @type {Map<string,{resolve:(v:any)=>void,reject:(e:Error)=>void,timer:NodeJS.Timeout}>} */
  const clientToolPendingCalls = new Map();
  const CLIENT_TOOL_TIMEOUT_MS = 60000;
  registerBackgroundBrowser((args, signal) => new Promise((resolve, reject) => {
    const window = nativeBrowserWindow(getMainWindows() || []);
    if (!window) { reject(new Error('In-app browser unavailable: no native renderer attached')); return; }
    const callId = 'factory_' + crypto.randomUUID();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      clientToolPendingCalls.delete(callId);
    };
    const abort = () => { cleanup(); reject(new Error('Factory browser call cancelled')); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Factory browser call timed out')); }, CLIENT_TOOL_TIMEOUT_MS);
    clientToolPendingCalls.set(callId, {
      resolve: value => { cleanup(); resolve(value); },
      reject: error => { cleanup(); reject(error); }, timer,
    });
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    window.webContents.send('fauna:browser-tool', { callId, name: 'browser', args, conversationId: null });
  }));

  app.post('/api/client-tool-result', (req, res) => {
    const { callId, result, error } = req.body || {};
    const pending = clientToolPendingCalls.get(callId);
    if (!pending) {
      // Orphaned result — the pending call already timed out (e.g. the machine
      // slept mid-call). Ack with 200 so the renderer doesn't log a network
      // error; there's simply nothing left to resolve.
      return res.json({ ok: false, reason: 'expired' });
    }
    clientToolPendingCalls.delete(callId);
    clearTimeout(pending.timer);
    if (error) pending.reject(new Error(String(error)));
    else pending.resolve(result);
    res.json({ ok: true });
  });

  app.post('/api/widget-tool-result', (req, res) => {
    const { callId, result, error } = req.body || {};
    const pending = widgetPendingCalls.get(callId);
    if (!pending) {
      // Orphaned result (see /api/client-tool-result) — ack with 200 instead
      // of 404 so a stale post after wake doesn't spam the console.
      return res.json({ ok: false, reason: 'expired' });
    }
    widgetPendingCalls.delete(callId);
    clearTimeout(pending.timer);
    if (error) pending.reject(new Error(String(error)));
    else pending.resolve(result);
    res.json({ ok: true });
  });

  // ── Permission-request RPC ── opt-in via FAUNA_PROMPT_PERMISSION=1.
  // When enabled, the chat loop sends `tool_permission_request` with a
  // callId and awaits a POST here with { callId, decision: 'allow'|'deny' }.
  // Falls back to deny on timeout so an absent UI cannot silently approve.
  /** @type {Map<string,{resolve:(v:string)=>void,timer:NodeJS.Timeout,runId?:string}>} */
  const permissionPendingCalls = new Map();
  const PERMISSION_TIMEOUT_MS = 10 * 60 * 1000;

  app.post('/api/tool-permission-result', (req, res) => {
    const { callId, decision } = req.body || {};
    const pending = permissionPendingCalls.get(callId);
    if (!pending) {
      return res.status(404).json({ ok: false, error: 'Unknown or expired callId' });
    }
    const resolvedDecision = decision === 'allow' ? 'allow' : 'deny';
    if (pending.runId && runStore) {
      if (!runStore.resolvePause(pending.runId, callId, { decision: resolvedDecision })) {
        return res.status(409).json({ ok: false, error: 'Permission request expired or no longer pending' });
      }
    } else {
      pending.resolve(resolvedDecision);
    }
    res.json({ ok: true });
  });

  const foregroundOwners = new Set();
  const runExclusive = makeIdMutex();
  app.post('/api/chat', async (req, res) => {
    const { conversationId, isDelegation, headlessTask } = req.body;
    if (!conversationId || isDelegation || headlessTask) return handleChat(req, res);
    if (foregroundOwners.has(conversationId)) {
      res.writeHead(409, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'conversation_busy',
        error: 'Another run is active in this conversation. Wait for it to finish before retrying.' })}\n\n`);
      res.write('data: {"type":"done","finish_reason":"conversation_busy"}\n\n');
      res.end();
      return;
    }
    foregroundOwners.add(conversationId);
    try {
      await handleChat(req, res);
    } finally {
      // Disconnecting the renderer does not end a durable run.
      foregroundOwners.delete(conversationId);
    }
  });

  async function handleChat(req, res) {
    const mode = req.body.keepAwake;
    psAcquire(mode);
    try {
      return await executeChat(req, res);
    } finally {
      psRelease(mode);
    }
  }

  async function executeChat(req, res) {
    const upstreamAbort = new AbortController();
    // Track callIds opened by THIS request so a client disconnect rejects
    // only its own pending widget / client-tool round-trips (the Maps are
    // shared across all concurrent /api/chat requests).
    const ownedWidgetCallIds = new Set();
    const ownedClientToolCallIds = new Set();
    let browserScope;
    const ownedPermissionCallIds = new Set();
    let clientConnected = true;
    const detachClient = () => {
      if (res.writableEnded) return; // normal completion, not a real client abort
      clientConnected = false;
      if (browserScope) browserApi.release(browserScope);
      for (const callId of ownedWidgetCallIds) {
        const pending = widgetPendingCalls.get(callId);
        if (!pending) continue;
        try { clearTimeout(pending.timer); } catch (_) {}
        try { pending.reject(new Error('Client disconnected')); } catch (_) {}
        widgetPendingCalls.delete(callId);
      }
      ownedWidgetCallIds.clear();
      for (const callId of ownedClientToolCallIds) {
        const pending = clientToolPendingCalls.get(callId);
        if (!pending) continue;
        try { clearTimeout(pending.timer); } catch (_) {}
        try { pending.reject(new Error('Client disconnected')); } catch (_) {}
        clientToolPendingCalls.delete(callId);
      }
      ownedClientToolCallIds.clear();
    };
    res.on('close', detachClient);
    const { messages = [], model = 'claude-sonnet-4.6', systemPrompt = '', useFigmaMCP: bodyUseFigmaMCP = false, contextSummary = '',
      contextSummaryAnchor = null,
        thinkingBudget = 'high', maxContextTurns = 20, agentName = null,
        projectId = null, projectContextIds = null, runId = null, isDelegation = false,
        sourceId = null, projectSearchApply = false,
        clientContext = 'app', noTools = false,
        isolatedContext = false,
        enableDynamicWidgets = false,
        autonomousMode: bodyAutonomousMode = null,
        acceptanceCriteria: bodyAcceptance = null,
        qa: bodyQa = null,
        taskCwd = null, shellEnabled: bodyShellEnabled = true, browserEnabled: bodyBrowserEnabled = true, workItemId = null,
        deploy: bodyDeploy = null,
        deployApproved: bodyDeployApproved = false,
        headlessTask: bodyHeadlessTask = false,
        toolLimits: bodyToolLimits = null,
        toolPolicy: bodyToolPolicy = null,
        selectedFigmaFileKeys = [], runId: requestedRunId = null } = req.body;
    const actionSessionId = String(req.body?.conversationId || requestedRunId || crypto.randomUUID());
    const smartAgentV2 = smartAgentArchitectureEnabled();
    const statusOnlyTurn = isStatusOnlyTurn(messages);
    const efficiencyStartedAt = Date.now();
    const meter = createPromptMeter();
    const recovery = createTurnRecovery();
    const efficiency = {
      substantiveActions: 0,
      exactCacheHits: 0,
      crossTurnCacheHits: 0,
      validationReuses: 0,
      progressEvents: 0,
      approvals: 0,
      toolOutputChars: 0,
      modelRounds: 0,
      duplicateTokensRemoved: 0,
      compactedTokens: 0,
    };
    const efficiencySnapshot = () => ({
      ...efficiency,
      estimatedPrompt: meter.totals,
      recovery: recovery.totals,
      estimatedToolOutputTokens: Math.ceil(efficiency.toolOutputChars / 4),
      elapsedMs: Date.now() - efficiencyStartedAt,
    });
    const approval = !isDelegation && !noTools && !statusOnlyTurn && orchestrationApproval(messages);
    const isCLI = clientContext === 'cli';
    const telegramManagement = resolveTelegramManagement(req);
    const telegramBrowserAllowed = resolveTelegramBrowser(req) === true;
    const inheritedTelegramPermissions = resolveTelegramConversationPermissions(req);
    const shellEnabled = inheritedTelegramPermissions ? inheritedTelegramPermissions.shell === true : bodyShellEnabled;
    const browserEnabled = inheritedTelegramPermissions ? inheritedTelegramPermissions.browser === true : bodyBrowserEnabled;
    const useFigmaMCP = inheritedTelegramPermissions ? inheritedTelegramPermissions.figma === true : bodyUseFigmaMCP;
    if (inheritedTelegramPermissions?.agentPermissions) req.body.agentPermissions = inheritedTelegramPermissions.agentPermissions;
    const isolateContext = isolatedContext === true || clientContext === 'automation-generator';
    const _reqConvId = req.body?.conversationId || null;
    let stored = null;
    if (!isolateContext && !isDelegation && conversationStore && _reqConvId) {
      try { stored = await conversationStore.get(_reqConvId); }
      catch (error) {
        console.error('[chat] Conversation lookup failed:', error.message);
        return res.status(500).json({ error: 'Unable to load conversation history.' });
      }
    }
    const storedConversation = (stored?.projectId || null) === (projectId || null) ? stored : null;
    let requestProfile = profileRequest({ messages, noTools, stored: storedConversation, projectScoped: !!(taskCwd || projectId) });
    const isProjectSearch = clientContext === 'project-search';

    // Effective autonomous-mode flag — explicit body value wins, then project
    // default. Per-conversation `config.autonomousMode` is forwarded by the
    // client as `autonomousMode` on the request body, so it takes precedence
    // over the project setting here. Off by default.
    let _projectAutonomous = false;
    let _projectRecord = null;
    if (projectId) {
      try { _projectRecord = getProject(projectId) || null; } catch (_) {}
      _projectAutonomous = !!_projectRecord?.autonomousMode;
    }
    const projectBrowserDenied = bodyHeadlessTask && _projectRecord
      && !_projectRecord.permissions?.browser && !telegramBrowserAllowed;
    let projectSearchScope = null;
    if (isProjectSearch) {
      const rejectProjectSearch = (error) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({ type: 'error', error })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done', finish_reason: 'project_search_rejected' })}\n\n`);
        res.end();
      };
      if (!projectId || !sourceId) {
        rejectProjectSearch('Project Search requires projectId and sourceId');
        return;
      }
      try {
        projectSearchScope = resolveProjectSourceRoot(projectId, sourceId, { localOnly: true });
      } catch (error) {
        rejectProjectSearch(error?.message || String(error));
        return;
      }
      if (projectSearchApply && !projectSearchScope.project.allowFileEditing) {
        rejectProjectSearch('File editing is disabled for this project');
        return;
      }
    }
    const retrospective = !bodyHeadlessTask && !isDelegation && !isProjectSearch && asksAboutPriorTurns(messages);
    const autonomousMode = !statusOnlyTurn && !retrospective && ((bodyAutonomousMode === true || bodyAutonomousMode === false)
      ? bodyAutonomousMode
      : _projectAutonomous);

    // Acceptance criteria + QA gate (only meaningful when autonomousMode).
    // Per-conversation override wins; otherwise fall back to project record.
    const effectiveAcceptance = (typeof bodyAcceptance === 'string' && bodyAcceptance.trim())
      ? bodyAcceptance.trim()
      : (_projectRecord?.acceptanceCriteria || '').trim();
    const effectiveQa = (bodyQa && typeof bodyQa === 'object')
      ? bodyQa
      : (_projectRecord?.qa || null);
    const qaCommand = effectiveQa && typeof effectiveQa.command === 'string'
      ? effectiveQa.command.trim()
      : '';
    // A predicted answer is not a workspace permission. Only use an explicit project root here.
    const projectChat = !!(taskCwd || _projectRecord?.rootPath) && !noTools && !isCLI && !isProjectSearch
      && !isDelegation && !statusOnlyTurn && !retrospective && requestProfile.toolsAllowed
      && !requestProfile.prepareForm && !explicitlyReadOnly(requestProfile.text);
    // A guessed engineering task must not reject an unscoped chat before the
    // model can select a deliverable. This fallback grants no workspace tools.
    const managedOnly = smartAgentV2 && !taskCwd && !projectId && String(workspaceRoot).includes('.asar')
      && !isCLI && !isDelegation && !bodyHeadlessTask && !isProjectSearch && !agentName && !inheritedTelegramPermissions
      && requestProfile.taskKind === 'engineering' && requestProfile.mode !== 'read_only' && !requestProfile.prepareForm;
    const managedTools = new Set(['fauna_write_document', 'fauna_tool_search', 'fauna_ask_user_decision']);
    let taskScope;
    try {
      taskScope = smartAgentV2
        ? await resolveTaskScope({
            explicitCwd: taskCwd,
            projectRoot: _projectRecord?.rootPath || null,
            conversationRoot: String(workspaceRoot).includes('.asar') ? null : workspaceRoot,
            readOnly: managedOnly || (!projectChat && (requestProfile.prepareForm || requestProfile.mode === 'read_only' || requestProfile.taskKind !== 'engineering')),
            projectId,
            conversationId: actionSessionId,
          })
        : { root: _projectRecord?.rootPath || taskCwd || workspaceRoot, roots: [_projectRecord?.rootPath || taskCwd || workspaceRoot], source: 'legacy', writable: true, revision: 0 };
    } catch (error) {
      const status = error instanceof TaskScopeError ? 400 : 500;
      res.status(status).json({ ok: false, code: error.code || 'scope_error', error: error.message, recoverable: error.recoverable === true });
      return;
    }
    const verificationProjectRoot = taskScope.root;
    const recovering = req.body.resumeGeneration !== undefined;
    const fingerprint = smartAgentV2 && !approval && !isDelegation && !bodyHeadlessTask
      ? recoveryFingerprint(req.body, verificationProjectRoot) : null;
    const interrupted = recovering && requestedRunId && runStore?.get(requestedRunId);
    if (recovering && !interrupted) return res.status(409).json({ code: 'resume_conflict' });
    const priorChats = !isDelegation && !bodyHeadlessTask && (!noTools || statusOnlyTurn) && _reqConvId && runStore
      ? runStore.list({ conversationId: _reqConvId, kind: 'chat' }).filter(run =>
        run.id !== requestedRunId && !run.statusOnly && (run.projectId || null) === (projectId || null)) : [];
    const previousRun = !statusOnlyTurn && priorChats[0];
    const followUp = !noTools && !isCLI && !isProjectSearch && !isDelegation && !bodyHeadlessTask && browserFollowUp(messages);
    const resumeSignIn = (followUp === 'signin' || followUp === 'signin-proceed') && previousRun?.unfinished?.browserSignIn
      && previousRun.unfinished.root === verificationProjectRoot && previousRun.taskContext?.intent
      && (previousRun.status === 'paused' || previousRun.status === 'completed');
    const checkCurrentTab = resumeSignIn || followUp === 'workflow' || followUp === 'signin-proceed';
    const statusPlan = statusOnlyTurn && !isolateContext && priorChats.find(run => run.taskScope?.root === verificationProjectRoot
      && run.agentName === (agentName || null) && run.taskPlan?.items?.length)?.taskPlan;
    const pendingStatus = statusOnlyTurn && !statusPlan && !isolateContext && !isDelegation && !bodyHeadlessTask
      && pendingPageStatus(priorChats, storedConversation?.messages?.length ? [...storedConversation.messages, ...messages] : messages);
    const unfinished = (resumeSignIn || previousRun?.status === 'failed' || (approval && previousRun?.unfinished?.actionLimit))
      && previousRun.unfinished?.root === verificationProjectRoot
      ? previousRun.unfinished : null;
    let actionCacheScope = null;
    let statusProcessContext = '';
    if (statusOnlyTurn) {
      try {
        statusProcessContext = buildStatusProcessContext(await testRunRegistry.list(), {
          conversationId: actionSessionId,
          projectId,
        });
      } catch (error) {
        statusProcessContext = '## Authoritative status snapshot\nThis is a status-only turn. The host process registry is unavailable, so do not claim that any command, test, or browser verification is running. Report only completed and pending work from recorded evidence.';
      }
      if (statusPlan) statusProcessContext += '\nLatest recorded checklist (not proof of success or live execution): '
        + JSON.stringify(statusPlan.items.slice(0, 30).map(({ title, status }) => ({ title: title.slice(0, 180), status })));
    }
    let verificationCwd = verificationProjectRoot;
    const changedVerificationFiles = new Set();
    const createdThisTurn = new Set();
    let verificationRevision = 0;
    const deploymentReports = [];
    let appReceipt = null;
    const timedOutValidations = new Map();
    const successfulValidations = new Map();
    let taskCoverage = null;
    const validationInputs = () => taskCoverage?.hasItems() ? JSON.stringify(taskCoverage.capture()) : null;
    const reusableCheck = (entry, inputs) => entry?.revision === verificationRevision && entry.inputs === inputs;
    let planRejection = '';
    let coverageRejection = '';
    let blockedResult = null;

    // Deploy gate (Codex-style publish hook). Runs ONLY when autonomous,
    // a command is configured, AND the client passed deployApproved:true on
    // this request. confirm:'always' (default) requires per-run approval;
    // confirm:'never' disables the gate entirely; confirm:'once' is reserved
    // for future per-session approval and currently behaves like 'always'.
    const effectiveDeploy = (bodyDeploy && typeof bodyDeploy === 'object')
      ? bodyDeploy
      : (_projectRecord?.deploy || null);
    const deployConfirmMode = (effectiveDeploy?.confirm || 'always').toLowerCase();
    const deployCommand = autonomousMode
      && effectiveDeploy
      && typeof effectiveDeploy.command === 'string'
      && effectiveDeploy.command.trim()
      && deployConfirmMode !== 'never'
      && !!bodyDeployApproved
      ? effectiveDeploy.command.trim()
      : '';

    let customizationRecords = [];
    try {
      customizationRecords = discoverCustomizations({ workspaceRoot, userConfigDir, userHome });
    } catch (_) {
      customizationRecords = [];
    }

    let activeCustomizationAgentPolicy = null;
    let effectiveToolPolicy = bodyToolPolicy;
    if (agentName) {
      try {
        activeCustomizationAgentPolicy = buildAgentPolicy(customizationRecords, { name: agentName });
        if (!effectiveToolPolicy && !activeCustomizationAgentPolicy.unrestrictedTools) {
          effectiveToolPolicy = resolveToolPolicy({ agentTools: activeCustomizationAgentPolicy.tools });
        }
      } catch (_) {
        activeCustomizationAgentPolicy = null;
      }
    }
    actionCacheScope = JSON.stringify({
      projectId: projectId || null,
      root: taskScope.root,
      conversationId: actionSessionId,
      principal: req.body?.principalId || 'local-user',
      policy: effectiveToolPolicy || null,
    });

    const streamHeaders = {
      'Content-Type':    'text/event-stream',
      'Cache-Control':   'no-cache',
      'Connection':      'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': 'http://localhost:3737',
    };
    const uncertain = previousRun?.interruption?.unsettled?.filter(action => action.intendedEffect !== 'read');
    if (uncertain?.length && buildTaskRequirements(messages, null, previousRun.taskContext).state.continuation) {
      const names = [...new Set(uncertain.map(action => action.toolName))].join(', ');
      const error = `The previous run was interrupted during ${names}. Check what took effect, then describe what remains before retrying.`;
      res.writeHead(409, streamHeaders);
      res.write(`data: ${JSON.stringify({ type: 'error', code: 'action_outcome_unknown', error })}\n\n`);
      res.write(`data: ${JSON.stringify({ type: 'task_result', status: 'BLOCKED', content: error })}\n\n`);
      res.write('data: {"type":"done","finish_reason":"action_outcome_unknown"}\n\n');
      res.end();
      return;
    }

    // Per-request file-edit tracking for Keep/Undo bar
    const _turnEdits = [];
    let durableRun = null;
    if (runStore) {
      try {
        if (recovering) {
          if (interrupted.conversationId !== _reqConvId || interrupted.projectId !== (projectId || null)
            || !['restart', 'quit'].includes(req.body.recoveryMode)
            || (req.body.recoveryMode === 'restart' && !interrupted.shutdown?.restart)) {
            throw Object.assign(new Error('Recovery scope changed'), { code: 'resume_conflict' });
          }
          durableRun = runStore.claimResume(requestedRunId, req.body.resumeGeneration, fingerprint);
          sessionActionLimiter.restoreUsage(actionSessionId, interrupted.recovery.usage);
        } else durableRun = runStore.create({
          id: requestedRunId || undefined,
          turnId: req.body.turnId,
          runnerPid: process.pid,
          kind: isDelegation ? 'subagent' : (bodyHeadlessTask ? 'task' : 'chat'),
          conversationId: _reqConvId,
          projectId,
          agentName,
          parentRunId: req.body?.parentRunId || null,
          model,
        });
      } catch (error) {
        if (error.code === 'resume_conflict') return res.status(409).json({ code: error.code, error: error.message });
        const duplicate = error.code === 'duplicate_run';
        // The task runner uses its task ID across multiple headless iterations.
        const previous = duplicate && bodyHeadlessTask ? runStore.get(String(requestedRunId)) : null;
        if (previous?.kind === 'task' && previous.projectId === projectId && previous.conversationId === _reqConvId) {
          durableRun = previous;
        } else {
          if (!duplicate) console.error('[chat] unable to create durable run:', error.message);
          const code = duplicate ? 'duplicate_run' : 'run_creation_failed';
          const message = duplicate ? 'This run already exists. Check its progress in Runs instead of resending it.'
            : 'Could not save the run. Execution did not start.';
          res.writeHead(duplicate ? 409 : 500, streamHeaders);
          res.write(`data: ${JSON.stringify({ type: 'error', code, error: message })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: 'done', finish_reason: code })}\n\n`);
          res.end();
          return;
        }
      }
    }
    res.writeHead(200, { ...streamHeaders,
      ...(requestedRunId ? { 'X-Fauna-Run-Id': String(requestedRunId) } : {}),
    });
    if (approval === 'more') {
      efficiency.approvals++;
      sessionActionLimiter.allowMore(actionSessionId);
    } else if (approval === 'session') {
      efficiency.approvals++;
      sessionActionLimiter.allowUnlimited(actionSessionId);
    }
    const durableRunId = durableRun?.id || null;
    if (process.env.FAUNA_BROWSER_API !== '0' && req.body.browserApiVersion === 1 && durableRun?.turnId
      && clientContext === 'app' && _reqConvId && !bodyHeadlessTask && !isDelegation && !telegramBrowserAllowed
      && !noTools && !statusOnlyTurn && browserEnabled && !projectBrowserDenied) {
      browserScope = {
        runId: durableRunId, turnId: durableRun.turnId, conversationId: _reqConvId, projectId,
        workspace: verificationProjectRoot, configDir: userConfigDir,
        allowed: () => {
          if (!clientConnected || upstreamAbort.signal.aborted || process.env.FAUNA_BROWSER_API === '0'
            || req.body.agentPermissions?.browser === false) return false;
          if (!projectId) return true;
          const current = getProject(projectId);
          return current?.permissions?.browser === true && current.rootPath === _projectRecord?.rootPath;
        },
      };
    }
    if (durableRunId && statusOnlyTurn) runStore.update(durableRunId, { statusOnly: true });
    if (durableRunId && smartAgentV2) {
      runStore.update(durableRunId, { schemaVersion: 2, requestProfile, taskScope: { ...taskScope, roots: [...taskScope.roots] } });
    }
    const turnLedger = smartAgentV2 ? createTurnLedger({ runStore, runId: durableRunId }) : null;
    const outputScope = {
      projectId: projectId || `workspace:${taskScope.root}`,
      conversationId: _reqConvId,
      runId: durableRunId || crypto.randomUUID(),
    };
    const checkpointObservations = [];
    const checkpointOutputs = [];
    const savedOutputs = new WeakMap();
    const planReceipts = new WeakMap();
    const pendingActions = new WeakSet();
    const observationSteps = new WeakMap();
    const saveOutput = async (text, callId, toolName, stepId) => {
      const hash = await stashOutput(text, { scope: outputScope, toolName, callId, stepId });
      if (durableRunId) {
        await pinOutput(hash, { scope: outputScope, owner: durableRunId, callId, stepId });
        runStore.append(durableRunId, 'evidence.stored', { hash, toolName, callId, stepId, chars: text.length });
      }
      checkpointOutputs.push({ hash, runId: outputScope.runId, callId, stepId });
      if (checkpointOutputs.length > 6) checkpointOutputs.shift();
      return hash;
    };
    const saveProjection = async (content, id, name = 'live_context', source) => {
      try { return await saveOutput(content, id, name, observationSteps.get(source)); }
      catch (error) {
        console.warn('[chat] Could not save compacted output:', scrubSecrets(error.message).text);
        return null;
      }
    };
    const _rawSend = (obj) => {
      if (runStore?.isShuttingDown?.()) return;
      let event = null;
      if (durableRunId) {
        try { event = runStore.append(durableRunId, obj?.type || 'stream.event', obj || {}); }
        catch (error) {
          upstreamAbort.abort();
          console.error('[chat] Run journal write failed:', error.message);
          if (clientConnected && !res.writableEnded) res.write('data: {"type":"error","error":"Unable to save run progress. Execution stopped."}\n\n');
          throw error;
        }
      }
      if (clientConnected && !res.writableEnded) {
        const prefix = event ? `id: ${event.id}\n` : '';
        res.write(`${prefix}data: ${JSON.stringify({ ...(obj || {}), runId: durableRunId || undefined })}\n\n`);
      }
    };
    let unsubscribeRunControls = () => {};
    let activeModelIterator = null;
    let interruptRequested = false;
    let steerPending = false;
    if (durableRunId) {
      unsubscribeRunControls = runStore.subscribe(durableRunId, event => {
        if (event.type === 'run.control.queued' && event.data?.control?.action === 'steer') steerPending = true;
        if (event.type === 'run.control.queued' && event.data?.control?.action === 'cancel') {
          try { upstreamAbort.abort(); } catch (_) {}
        }
        if (event.type === 'run.control.queued' && event.data?.control?.action === 'interrupt') {
          interruptRequested = true;
          try { Promise.resolve(activeModelIterator?.return?.()).catch(() => {}); } catch (_) {}
        }
        if (event.type === 'run.resumed') {
          const pending = permissionPendingCalls.get(event.data?.pauseId);
          const decision = event.data?.resolution?.decision;
          if (pending?.runId === durableRunId && (decision === 'allow' || decision === 'deny')) {
            pending.resolve(decision);
          }
        }
      });
      _rawSend({ type: 'run_started', runId: durableRunId });
    }
    // Compute per-file added/removed line counts via two-row LCS DP
    const _lineDiffStats = (before, after) => {
      if (before === null) return { added: (after || '').split('\n').length, removed: 0 };
      const a = (before || '').split('\n').slice(0, 3000);
      const b = (after  || '').split('\n').slice(0, 3000);
      const m = a.length, n = b.length;
      let prev = new Array(n+1).fill(0), curr = new Array(n+1).fill(0);
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++)
          curr[j] = a[i-1] === b[j-1] ? prev[j-1]+1 : Math.max(prev[j], curr[j-1]);
        [prev, curr] = [curr, prev]; curr.fill(0);
      }
      const lcs = prev[n];
      return { added: n - lcs, removed: m - lcs };
    };
    let allowDisplay = false;
    const pendingFileCards = new Map();
    const passedBrowserVerification = result => validBrowserEvidence(result, { allowDisplay });
    const send = (obj) => {
      if (obj?.type === 'done') {
        for (const card of pendingFileCards.values()) {
          if (fs.existsSync(card.path)) _rawSend(card);
        }
        pendingFileCards.clear();
      }
      if (obj?.type === 'task_result' && taskCoverage?.hasItems()) {
        const coverage = taskCoverage.report({ shadow: smartAgentV2 });
        obj = { ...obj, verification: { ...obj.verification, coverage } };
        if (obj.status === 'DONE' && !coverage.complete) {
          obj = { ...obj, status: 'BLOCKED',
            content: 'Completion blocked: unresolved work-item verification or user constraints: ' + coverage.unresolved.join(', ') };
        }
        if (durableRunId) runStore.update(durableRunId, { taskCoverage: taskCoverage.snapshot() });
      }
      if (obj?.type === 'task_result') {
        if (appReceipt) obj = { ...obj, verification: { ...obj.verification, appBuild: appReceipt } };
        if (deploymentReports.length) obj = { ...obj, verification: { ...obj.verification, deploymentReports: [...deploymentReports] } };
        if (obj.status === 'BLOCKED') blockedResult = obj;
        const proof = obj.verification;
        if (obj.status === 'DONE' && proof?.ok !== false) {
          if (passedBrowserVerification(proof?.browser)) obj.checkStatus = 'browser';
          else if (proof?.coverage?.complete && proof.coverage.items.some(item => item.checksCurrent)) obj.checkStatus = 'coverage';
          else if (proof?.ok && proof.command && proof.exitCode === 0) obj.checkStatus = 'command';
        }
      }
      if (obj && obj.type === 'done' && _turnEdits.length > 0 && _reqConvId) {
        const files = _turnEdits.map(e => {
          let after = '';
          try { after = fs.readFileSync(e.path, 'utf8'); } catch (_) {}
          const stats = _lineDiffStats(e.before, after);
          return { path: e.path, name: e.name, added: stats.added, removed: stats.removed };
        });
        _rawSend({ type: 'file_edits_summary', files });
        _editLedger.set(_reqConvId, { ts: Date.now(), files: _turnEdits.slice() });
        // Prune stale entries
        for (const [k, v] of _editLedger) {
          if (Date.now() - v.ts > _EDIT_LEDGER_TTL_MS) _editLedger.delete(k);
        }
      }
      _rawSend(obj);
    };
    const userRequest = messages.findLast(isUserRequest);
    const authoredText = textOf(userRequest);
    let subagentStarted = false;
    let subagentStopPayload = null;
    let tracer = null;
    let _traceLedgerFile = null;
    let toolCallCount = 0;
    let autonomousStartedAt = Date.now();

    // SSE keep-alive: when a long tool call (or upstream silence) leaves the
    // socket without data for several seconds, Electron Chromium kills the
    // streaming fetch with `TypeError: network error`. A periodic comment
    // line keeps the chunked transfer alive without polluting the event
    // stream (clients ignore lines that don't start with `data:` / `event:`).
    const _sseHeartbeat = setInterval(() => {
      if (res.writableEnded) return;
      try { res.write(': ping\n\n'); } catch (_) {}
    }, 4000);
    res.on('close', () => clearInterval(_sseHeartbeat));

    try {
      if (pendingStatus) {
        send({ type: 'content', content: pendingStatus });
        send({ type: 'done', finish_reason: 'stop' });
        if (durableRunId) runStore.setStatus(durableRunId, 'completed');
        res.end();
        return;
      }
      // Resolve provider — req.body.llm picks an explicit provider/baseURL/
      // apiKey (sent by the UI when a Local model is selected). Falls back to
      // saved local-llm.json, then to Copilot. `llmSupports` is the merged
      // capability map (provider defaults + per-config overrides) and gates
      // tools/vision/usage_events later in the loop.
      const _llm = getLLMClient(req.body && req.body.llm);
      const client = _llm.client;
      const llmSupports = _llm.supports || { tools: true, vision: true, streaming: true, usageEvents: true };
      const llmProviderId = _llm.providerId;
      if (recovering && interrupted.recovery.provider !== llmProviderId) throw new Error('Provider changed. Review this task before retrying.');
      const llmCapabilities = resolveModelCapabilities({ providerId: llmProviderId, model, supports: llmSupports });
      const allMessages = [];

      if (llmProviderId === 'copilot' && getAvailableModels) {
        const availableModels = await getAvailableModels();
        if (upstreamAbort.signal.aborted) throw new Error('Model discovery cancelled');
        if (!availableModels.length) throw new Error('No chat models are available for this Copilot account. Check your model access and try again.');
        if (!availableModels.some(candidate => candidate.id === model)) {
          const action = {
            kind: 'model-selection',
            title: 'Choose an available model',
            prompt: `The requested model "${model}" is not available for this Copilot account. Choose a model to continue the previous request. This choice applies to this turn; your agent's configured models will not change.`,
            allowCustom: false,
            options: availableModels.map(candidate => ({
              id: candidate.id,
              label: candidate.name || candidate.id,
              response: `Continue the previous request using ${candidate.name || candidate.id} (${candidate.id}).`,
              modelPolicy: { source: 'user', model: candidate.id, models: [candidate.id] },
            })),
          };
          const pause = durableRunId && runStore
            ? runStore.pause(durableRunId, { type: 'user_action', prompt: action.prompt, payload: action })
            : null;
          send({ type: 'content', content: '**Paused:** ' + action.prompt });
          send({ type: 'requires_user_action', action: pause ? { ...action, pauseId: pause.id } : action });
          send({ type: 'task_result', status: 'NEEDS-INPUT', content: action.prompt });
          send({ type: 'done', finish_reason: 'awaiting_user_action' });
          res.end();
          return;
        }
      }
      // Only a validated model should become the background-workflow default.
      setActiveModel(model);

      const baseHookPayload = {
        agentName: agentName || null,
        conversationId: req.body?.conversationId || null,
        projectId: projectId || null,
        model,
        isDelegation: !!isDelegation,
        clientContext,
        prompt: authoredText,
      };
      const isLikelySessionStart = Array.isArray(messages) && messages.filter(m => m && m.role === 'user').length <= 1;
      if (!isolateContext && isLikelySessionStart && !isDelegation) {
        const sessionHooks = await runHooks(customizationRecords, 'SessionStart', baseHookPayload, { cwd: workspaceRoot });
        if (sessionHooks.systemMessages?.length) {
          for (const message of sessionHooks.systemMessages) allMessages.push({ role: 'system', content: String(message) });
        }
        if (sessionHooks.blocked) {
          send({ type: 'error', error: sessionHooks.stopReason || 'SessionStart hook blocked this chat turn.' });
          send({ type: 'done', finish_reason: 'hook_blocked', hook: 'SessionStart' });
          return;
        }
      }
      if (!isolateContext) {
        const submitHooks = await runHooks(customizationRecords, 'UserPromptSubmit', baseHookPayload, { cwd: workspaceRoot });
        if (submitHooks.systemMessages?.length) {
          for (const message of submitHooks.systemMessages) allMessages.push({ role: 'system', content: String(message) });
        }
        if (submitHooks.blocked) {
          send({ type: 'error', error: submitHooks.stopReason || 'UserPromptSubmit hook blocked this chat turn.' });
          send({ type: 'done', finish_reason: 'hook_blocked', hook: 'UserPromptSubmit' });
          return;
        }
      }
      if (!isolateContext && isDelegation) {
        const startHooks = await runHooks(customizationRecords, 'SubagentStart', baseHookPayload, { cwd: workspaceRoot });
        if (startHooks.systemMessages?.length) {
          for (const message of startHooks.systemMessages) allMessages.push({ role: 'system', content: String(message) });
        }
        if (startHooks.blocked) {
          send({ type: 'error', error: startHooks.stopReason || 'SubagentStart hook blocked this delegation.' });
          send({ type: 'done', finish_reason: 'hook_blocked', hook: 'SubagentStart' });
          return;
        }
        subagentStarted = true;
        subagentStopPayload = { ...baseHookPayload, startHookCount: startHooks.count };
      }

      // Build project context from active project (name, root, sources, pinned/enabled contexts)
      let projectCtx = '';
      if (!isolateContext && projectId) {
        projectCtx = projectContextIds && projectContextIds.length
          ? buildContextPayload(projectId, projectContextIds)
          : getProjectSystemContext(projectId);
      }
      const designConversationText = messages
        .filter(message => message?.role === 'user')
        .map(message => {
          if (typeof message.content === 'string') return message.content;
          if (!Array.isArray(message.content)) return '';
          return message.content
            .filter(part => part?.type === 'text')
            .map(part => part.text || '')
            .join(' ');
        })
        .join('\n');
      const designCtx = (!isolateContext && !isDelegation)
        ? buildDesignTaskContext(_projectRecord, designConversationText)
        : '';
      let imageAssetCtx = '';
      let activeImageAssets = [];
      if (!isolateContext && !isDelegation) {
        try {
          activeImageAssets = persistConversationImageAssets(messages, {
            home: userHome || os.homedir(),
            projectRoot: _projectRecord?.rootPath || null,
            conversationId: req.body?.conversationId || null,
          });
          imageAssetCtx = formatImageAssetContext(activeImageAssets);
        } catch (error) {
          console.warn('[chat] image asset persistence failed:', error?.message || error);
        }
      }

      // Build system prompt — append project context, facts memory, context summary and browser context.
      let effectiveContextSummary = contextSummary;
      let effectiveContextSummaryAnchor = contextSummaryAnchor;
      if (storedConversation) {
        if (stored?.contextSummary &&
            (!effectiveContextSummary ||
              (stored.contextSummaryUpdatedAt || 0) > (req.body.contextSummaryUpdatedAt || 0))) {
          effectiveContextSummary = stored.contextSummary;
          effectiveContextSummaryAnchor = stored.contextSummaryAnchor || null;
        } else if (stored?.contextSummary && stored?.contextSummaryAnchor && !effectiveContextSummaryAnchor) {
          effectiveContextSummaryAnchor = stored.contextSummaryAnchor;
        }
      }
      const persistSummary = async (summary, updatedAt, anchor = null, compaction = null) => {
        if (conversationStore && req.body?.conversationId) {
          const saved = await conversationStore.put(req.body.conversationId, {
            contextSummary: summary,
            contextSummaryUpdatedAt: updatedAt,
            contextSummaryAnchor: anchor,
            contextCompaction: compaction,
          });
          return saved.contextSummaryUpdatedAt === updatedAt;
        }
        return true;
      };
      const taskRequirements = buildTaskRequirements(messages, storedConversation, unfinished ? previousRun.taskContext : null, { resumeSignIn });
      const investigation = !noTools && !statusOnlyTurn && !isDelegation && !isolateContext && !isProjectSearch && !isCLI
        && taskRequirements.investigation;
      const batchUpdate = !investigation && !taskRequirements.readOnly && !isDelegation
        && /^(?:please )?(?:update all (?:users?|accounts?|records?|rows?|entries)\b|retry (?:\w+ ){1,3}update[.! ]*$)/i.test(taskRequirements.intent);
      let batchReceipt = null;
      const seedRequest = !taskRequirements.readOnly && !investigation && !isDelegation
        && DATA_MUTATION_RE.test(taskRequirements.intent);
      let pendingSeed = null;
      let seedChecked = false;
      const seedGuidance = () => 'The seeder already exited successfully. Do not rerun it or edit source to fix a verification query. Inspect the seeder and actual schema, then check the expected records in the same directory. '
        + 'Use one direct php artisan tinker --execute=\'echo DB::table("target")->whereIn("name", ["expected"])->count().PHP_EOL; echo DB::table("other")->count().PHP_EOL;\' with actual columns and expected non-sensitive values. Use whereIn for the first table. Include one count per table: '
        + (pendingSeed.tables.join(', ') || 'the seeded table and relevant protected tables') + '. Compare protected records against prior evidence. Counts alone cannot establish no overwrites. Report any unverified constraints.';
      const priorBatch = batchUpdate && /^retry\b/i.test(taskRequirements.state.currentRequest)
        && previousRun?.agentName === (agentName || null)
        && previousRun?.taskScope?.root === verificationProjectRoot && previousRun.batchReceipt;
      const pageIssue = !statusOnlyTurn && !isDelegation && reportedPageIssue(taskRequirements.intent);
      const routeReport = pageIssue?.symptom === '404' && !isImplementationIntent(taskRequirements.intent);
      const failedSubmission = submissionFailure(taskRequirements.intent);
      const httpStatus = failedSubmission ? 422 : 404;
      const httpDiagnosis = failedSubmission || ((taskRequirements.readOnly || routeReport) && /\b404\b/.test(taskRequirements.intent)
        && /\b(?:logs?|request|route|page|browser|http|url|unable to load)\b/i.test(taskRequirements.intent));
      const investigateSource = httpDiagnosis && (failedSubmission || /\b(?:page|unable to load)\b/i.test(taskRequirements.intent))
        && !/\b(?:only|without|no files?|don't|do not|avoid|skip)\b/i.test(taskRequirements.intent)
        && verificationProjectRoot && (taskCwd || _projectRecord?.rootPath)
        && !statusOnlyTurn && !isCLI && !noTools && !isProjectSearch;
      const inspectNetwork = httpDiagnosis && !/\b(?:logs? only|only (?:check |read )?(?:the )?(?:storage )?logs?|(?:do not|don't|no|without).{0,24}browser)\b/i.test(taskRequirements.intent);
      const reportedUrl = httpDiagnosis && (taskRequirements.state.submissionTarget || taskRequirements.intent.match(/https?:\/\/[^\s?#]+/i)?.[0]);
      const assessment = !!(taskCwd || projectId) && !isDelegation && !bodyHeadlessTask && !isProjectSearch && !investigation && !httpDiagnosis
        && taskRequirements.readOnly && sourceAssessment(taskRequirements.intent) && !req.body.requireBrowserVerification;
      let resumedWork = taskRequirements.state.continuation && (previousRun?.taskContext?.goal === taskRequirements.state.goal
        || (assessment && approval && previousRun?.taskContext?.intent === taskRequirements.intent))
        ? unfinished : null;
      // Older pauses marked every workspace write as code, even when the effect ledger recorded only documentation.
      if (assessment && resumedWork?.changed && resumedWork.actionLimit && !previousRun.taskContext.continuation) {
        const events = runStore.events(previousRun.id, { limit: 5000 });
        const effects = events.filter(event => event.type === 'tool.effect').map(event => event.data.observedEffect);
        if (events.length < 5000 && effects.some(effect => effect?.effect === 'workspace_write')
          && effects.every(effect => effect?.effect === 'none' || (effect?.effect === 'workspace_write'
            && deriveValidationRequirements({ observedEffect: effect }).qa.reason === 'documentation_only'))) {
          resumedWork = { ...resumedWork, changed: false };
        }
      }
      if (assessment && taskRequirements.state.continuation) {
        requestProfile = profileRequest({ messages: [{ role: 'user', content: taskRequirements.intent }], noTools, projectScoped: !!(taskCwd || projectId) });
        if (durableRunId) runStore.update(durableRunId, { requestProfile });
      } else if (projectChat && (approval || resumeAfterToolFailure(taskRequirements.state.currentRequest)) && !taskRequirements.readOnly
        && isImplementationIntent(taskRequirements.intent)) {
        // Older runs may have classified the unfinished implementation as conversation.
        requestProfile = profileRequest({ messages: [{ role: 'user', content: taskRequirements.intent }], projectScoped: true });
        if (durableRunId) runStore.update(durableRunId, { requestProfile });
      } else if (smartAgentV2 && resumedWork && previousRun.requestProfile && requestProfile.toolsAllowed) {
        requestProfile = profileRequest({ messages: [{ role: 'user', content: 'continue' }], previousTask: previousRun.requestProfile });
        if (durableRunId) runStore.update(durableRunId, { requestProfile });
      }
      const taskRequirementsMessage = !isDelegation && !(isolateContext && noTools) ? taskRequirements.message : null;
      const intentMessages = taskRequirementsMessage && taskRequirements.intent
        ? [...messages, { role: 'user', content: taskRequirements.intent }] : messages;
      if (durableRunId && taskRequirementsMessage) {
        runStore.update(durableRunId, { taskContext: taskRequirements.state, ...(pageIssue ? { pageIssue } : {}) });
        send({ type: 'task_context', taskContext: taskRequirements.state, turnIntent: requestProfile.turnIntent });
      }
      // Facts are scoped to the active project (with global facts always included);
      // this prevents project A's preferences from leaking into project B.
      // Sub-agent (delegation) calls still get the top-N GLOBAL facts so the
      // agent remembers user-level preferences across the call boundary; we
      // just skip project-scoped facts there to keep the delegated prompt small.
      // When the project opts into embeddings, swap in the richer profile (static + dynamic + context passages).
      let factsCtx = '';
      const factScope = projectContainerTag(isDelegation ? null : projectId);
      const promptFacts = () => factsForSystemPrompt({
        containerTag: factScope, query: taskRequirements.intent, limit: isDelegation ? 6 : 12,
        maxTokens: isDelegation ? 400 : 800,
      });
      if (!isolateContext && !isDelegation) {
        const _memCfg = _projectRecord?.memoryConfig || {};
        if (projectId && _memCfg.embeddingsEnabled) {
          try {
            const profile = await buildProjectProfile(projectId, { q: taskRequirements.intent, prompt: true });
            factsCtx = formatProfileForPrompt(profile);
          } catch (error) {
            console.warn('[chat] using lexical memory:', error.message);
            factsCtx = promptFacts();
          }
        } else {
          factsCtx = promptFacts();
        }
      } else if (!isolateContext) {
        factsCtx = promptFacts();
      }
      // Inject connected Figma file info so AI can target the right document
      let figmaFilesCtx = '';
      const _figmaFilesList = figma.listFiles();
      if (!isolateContext && useFigmaMCP && _figmaFilesList.length > 0) {
        const entries = _figmaFilesList.map(f => `- "${f.fileName}" (fileKey: ${f.fileKey}, page: ${f.currentPage})`).join('\n');
        figmaFilesCtx = `\n## Connected Figma Documents\nThe following Figma documents are currently open with the plugin running:\n${entries}\nWhen using figma_execute, pass the fileKey parameter to target a specific document. If omitted, the most recently active document is used.\nIMPORTANT: Dev Mode MCP tools (get_screenshot, get_design_context, get_metadata, etc.) always operate on whichever file is currently focused in Figma — they do NOT accept a fileKey parameter. If you need to read from or screenshot a specific file, use figma_execute with the fileKey parameter instead.`;
        const selected = Array.isArray(selectedFigmaFileKeys)
          ? selectedFigmaFileKeys.filter(k => typeof k === 'string' && _figmaFilesList.some(f => f.fileKey === k))
          : [];
        if (selected.length) {
          const selectedEntries = selected
            .map(k => _figmaFilesList.find(f => f.fileKey === k))
            .filter(Boolean)
            .map(f => `- "${f.fileName}" (fileKey: ${f.fileKey}, page: ${f.currentPage})`)
            .join('\n');
          figmaFilesCtx += `\n\n## User-selected Figma Targets\nPrefer these files for write actions in this turn:\n${selectedEntries}\nWhen calling figma_execute without fileKey:\n- If exactly one selected file exists, use it.\n- If multiple selected files exist, prefer the most recently active selected file.`;
        }
      }
      let mcpTools;
      const customMcpToolNames = new Set();
      const customMcpToolOwners = new Map();
      let customMcpServers = [];
      let customMcpCtx = '';
      const onCustomMcpProgress = ({ serverId, serverName, state, toolCount, error, authRequired }) => {
        const callId = 'mcp-discovery-' + serverId;
        if (state === 'connecting') {
          const label = 'Connect to ' + serverName;
          send({ type: 'tool_call', callId, name: 'mcp_discovery', label,
            activity: { kind: 'tool', label, toolName: 'mcp_discovery' } });
        } else {
          send({ type: 'tool_activity_result', callId, name: 'mcp_discovery',
            status: state === 'error' ? 'failed' : 'completed',
            summary: state === 'error' ? error : toolCount + ' tools available' });
          if (state === 'error' && !upstreamAbort.signal.aborted) {
            send({ type: 'notice', message: serverName + ': ' + error,
              ...(authRequired ? { action: { kind: 'mcp-sign-in', serverId } } : {}) });
          }
        }
      };
      if (!isCLI && !noTools && llmSupports.tools && customMcp?.getTools) {
        try {
          const cachedTools = await customMcp.getTools({
            cachedOnly: true,
            signal: upstreamAbort.signal,
          });
          const nativeNames = new Set(SELF_TOOL_DEFS.map(t => t.function?.name || t.name));
          nativeNames.add('fauna_connect_mcp');
          const customTools = Array.isArray(cachedTools)
            ? cachedTools.filter(t => !nativeNames.has(t.function?.name || t.name)) : [];
          if (Array.isArray(customTools) && customTools.length) {
            mcpTools = [...(mcpTools || []), ...customTools];
            for (const tool of customTools) {
              const name = tool?.function?.name || tool?.name;
              if (name) customMcpToolNames.add(name);
            }
          }
        } catch (e) {
          if (upstreamAbort.signal.aborted) throw e;
          console.warn('[chat] custom MCP tool discovery failed:', e?.message || e);
          send({ type: 'notice', message: 'MCP tool discovery failed: ' + e.message });
        }
        try {
          if (customMcp?.getStatus) {
            const status = await customMcp.getStatus({ includeTools: true, cachedOnly: true });
            customMcpCtx = buildCustomMcpContext(status);
            customMcpServers = (status?.servers || []).filter(s => s.enabled && s.transport === 'http');
            for (const server of customMcpServers) {
              for (const name of server.tools || []) {
                if (customMcpToolNames.has(name) && !customMcpToolOwners.has(name)) customMcpToolOwners.set(name, server.id);
              }
            }
            if (customMcpServers.length) {
              mcpTools = [...(mcpTools || []), {
                type: 'function',
                function: {
                  name: 'fauna_connect_mcp',
                  description: 'Load tools from one configured MCP server only when needed for the current task. This discovers schemas; it does not execute the loaded tools or bypass tool permissions. Do not check unrelated servers.',
                  parameters: { type: 'object', properties: {
                    serverId: { type: 'string', description: 'Server ID from the configured MCP catalog.' },
                    reason: { type: 'string', description: 'Why this server is required for the current user task.' },
                  }, required: ['serverId', 'reason'], additionalProperties: false },
                },
              }];
            }
          }
        } catch (e) {
          console.warn('[chat] custom MCP status failed:', e?.message || e);
        }
      }
      const cliHint = isCLI ? `\n\n## Output Format\nYou are running in a terminal CLI. Respond in plain, readable text. Do NOT use markdown headers (###), horizontal rules (---), or emojis. Use plain bullet points (- or *) only when a list genuinely helps. Be concise and direct. Never emit browser-action or browser-ext-action code blocks — those do not work in the terminal.` : '';
      // Sub-agents (isDelegation=true) need to know about the same browser /
      // browser-ext / gen-UI tooling the orchestrator has, otherwise they
      // refuse tasks that depend on those tools ("I only have fauna_browser,
      // not browser-ext-action"). The token cost is small; skipping it
      // breaks orchestrator pipelines that hand off browsing work.
      // Codex-parity: re-inject the active plan (from fauna_plan / update_plan)
      // into every turn's system prompt. Cheap (<200 tokens for typical plans)
      // and keeps the model honest about what's done vs. pending without
      // forcing it to re-derive that from the transcript.
      let activePlanCtx = '';
      let taskPlan = interrupted?.taskPlan || null;
      const activeStepId = () => taskPlan?.items.find(item => item.status === 'in-progress')?.id;
      let priorTools = [];
      let previousTaskCoverage = interrupted?.taskCoverage || null;
      const registryRepair = !recovering && !isDelegation && !noTools && !isCLI && !isProjectSearch
        && resumeVerification(taskRequirements.state.currentRequest, previousRun, verificationProjectRoot, agentName);
      if (registryRepair) {
        previousTaskCoverage = previousRun.taskCoverage;
        taskPlan = previousRun.taskPlan || null;
        if (taskPlan && durableRunId) runStore.update(durableRunId, { taskPlan });
        activePlanCtx += '\nResume the registered work items. Inspect their current files, rerun the relevant checks and update fauna_plan with current evidence IDs. Use the host paths, not stale chat descriptions. Do not edit working source just to mark verification complete.';
      }
      if (recovering) {
        activePlanCtx += '\nResume this interrupted turn. Recheck current files and evidence. Do not replay mutations.' +
          formatRunCheckpoint(interrupted.checkpoint, { conversationId: _reqConvId, projectId, goal: taskRequirements.state.goal });
      }
      if (!statusOnlyTurn && !registryRepair && !recovering && !isDelegation && !(isolateContext && noTools) && req.body?.conversationId
        && (taskRequirements.state.continuation || taskRequirements.state.refinement)) {
        if (runStore) {
          const previous = runStore.list({ conversationId: req.body.conversationId }).find(run =>
            run.id !== durableRunId && (run.projectId || null) === (projectId || null)
            && run.taskContext?.goal === taskRequirements.state.goal);
          taskPlan = previous?.taskPlan || null;
          if (previous?.taskScope?.root === taskScope.root && previous.agentName === (agentName || null)) {
            priorTools = previous.selectedTools || [];
          }
          previousTaskCoverage = previous?.taskCoverage || null;
          if (previous?.checkpoint) activePlanCtx += formatRunCheckpoint(previous.checkpoint, {
            conversationId: req.body.conversationId, projectId, goal: taskRequirements.state.goal,
          });
          if (taskPlan && durableRunId) runStore.update(durableRunId, { taskPlan });
        } else {
          const savedPlan = getActivePlanForConv(req.body.conversationId);
          if (savedPlan?.goal === taskRequirements.state.goal) taskPlan = savedPlan;
        }
      }
      if (previousTaskCoverage?.items?.length || hasUserFileDeferral(taskRequirements.state.currentRequest)) {
        taskCoverage = createTaskCoverage({ root: verificationProjectRoot, previous: previousTaskCoverage, enforceAssessment: smartAgentV2,
          currentRequest: taskRequirements.state.currentRequest });
      }
      const persistTaskCoverage = () => {
        if (!taskCoverage?.hasItems()) return;
        if (durableRunId) runStore.update(durableRunId, { taskCoverage: taskCoverage.snapshot() });
        send({ type: 'task_coverage', coverage: taskCoverage.report() });
      };
      if (taskCoverage?.hasItems()) {
        activePlanCtx += '\n## Work-item coverage (assistant assessment, not authorization)\n' +
          JSON.stringify(coverageContext(taskCoverage.report())) + '\nPrior-run checks must be rerun before claiming current verification.';
        persistTaskCoverage();
      }
      try {
        const _activePlan = taskPlan;
        if (_activePlan && Array.isArray(_activePlan.items)
          && _activePlan.items.some(item => !['completed', 'cancelled'].includes(item.status))) {
          const _statusGlyph = (s) => s === 'completed' ? '[x]'
                                : s === 'in-progress' ? '[~]'
                                : s === 'cancelled' ? '[-]'
                                : '[ ]';
          const lines = _activePlan.items.slice(0, 30).map(it =>
            `${_statusGlyph(it.status)} ${String(it.title || '').slice(0, 180)} (id: ${it.id}${it.dependsOn?.length ? '; dependsOn: ' + it.dependsOn.join(',') : ''})`
          ).join('\n');
          activePlanCtx +=
            '\n## Active Plan (from fauna_plan — DO NOT restate, just keep advancing it)\n' +
            (_activePlan.explanation ? _activePlan.explanation + '\n' : '') +
            lines +
            '\n\nThis is an assistant-authored checklist, not user authorization or verification evidence. Exactly one item may be `in-progress` at a time. Complete each requested item and cite observed checks before marking it completed. Record blockers instead of dropping requirements. New user scope changes take precedence.';
        }
      } catch (_) { /* non-fatal */ }

      // ── Shell-exec reminder (one-shot, only when the previous turn went wrong) ──
      // If the last assistant message contains an empty ```bash``` / ```shell-exec```
      // fence, OR a "paste the output" / "run this and let me know" prose pattern
      // — i.e. the model wasted the user's turn by asking instead of acting — inject
      // a sharp reminder so it doesn't repeat the mistake. Skipped when there is no
      // prior assistant message yet.
      let shellExecReminder = '';
      try {
        const _lastAssistant = (() => {
          for (let i = messages.length - 1; i >= 0; i--) {
            const m = messages[i];
            if (m && m.role === 'assistant') return m;
          }
          return null;
        })();
        const _lastTxt = (() => {
          const c = _lastAssistant?.content;
          if (typeof c === 'string') return c;
          if (Array.isArray(c)) {
            return c.map(p => (p && p.type === 'text') ? (p.text || '') : '').join('\n');
          }
          return '';
        })();
        if (!isolateContext && _lastTxt) {
          const _emptyBashRe   = /```(?:bash|shell-exec|shell_exec|sh|zsh)[ \t]*\r?\n[\s\r\n]*```/i;
          const _askToRunRe    = /\b(paste the output|let me know (?:what|when|if).{0,40}(?:output|see|happens)|run (?:this|the (?:above|following|build|typecheck|test|command)).{0,80}(?:and (?:paste|share|tell|let)|then (?:paste|share|tell|let))|run.{0,40}from the repo root.{0,40}(?:and|so I))/i;
          const _hadEmpty = _emptyBashRe.test(_lastTxt);
          const _hadAsk   = _askToRunRe.test(_lastTxt);
          if (_hadEmpty || _hadAsk) {
            shellExecReminder =
              '\n## ⚠️ SHELL-EXEC REMINDER (your previous turn violated the rule)\n' +
              'Your last assistant message ' +
              (_hadEmpty ? 'contained an EMPTY ```bash``` block (no command inside). ' : '') +
              (_hadAsk   ? 'asked the user to "run X and paste the output". ' : '') +
              'You have the `fauna_shell_exec` tool — CALL IT yourself. ' +
              'Do not emit prose asking the user to do shell work for you. ' +
              'Do not emit empty fenced blocks. Do not say "I do not have the output" — that is your fault, not theirs. ' +
              'For THIS turn: call `fauna_shell_exec` with the real command, wait for the output, then continue.';
          }
        }
      } catch (_) { /* non-fatal */ }

      // Compute gating flags once so the array below can read them without
      // calling computeContextFlags multiple times.
      const _ctxFlags = (function () {
        try {
          return computeContextFlags({ messages: intentMessages, systemPrompt, isDelegation, isCLI, noTools });
        } catch (_) {
          return { genui: true, browser: true, frontend: true };
        }
      })();

      // When the user has explicitly enabled Dynamic Widgets in Settings,
      // they want fauna_emit_widget available across the whole conversation.
      // We use a compact ~13 KB catalog on turns with no explicit widget /
      // chart / 3D / TTS / lesson keyword, and only load the full 40 KB
      // catalog on turns where _ctxFlags.genui is already true (keyword
      // matched or sticky from a prior gen-ui block). This avoids burning
      // ~27 KB of context every single turn, which was causing autoCompact
      // to trigger far too early and erase hard-won conversation history.
      // Skip for delegation / CLI surfaces (no rendering target).
      if (enableDynamicWidgets && !isDelegation && !isCLI && !noTools) {
        _ctxFlags.dynamicWidgets = true;
        // If the keyword/sticky check already fired _ctxFlags.genui, keep it.
        // Otherwise leave genui as-is — the compact catalog will be injected below.
      }

      // Cache-stable layout (headroom CacheAligner idea): the provider's
      // prompt cache only hits while the PREFIX stays byte-identical across
      // turns. So we group blocks into three zones, most-stable first:
      //   1. STABLE PREFIX  — constant for the whole conversation/session.
      //   2. MONOTONIC DOCS — gated capability docs that flip on once and
      //      then stay (sticky), so they extend the cacheable region.
      //   3. VOLATILE SUFFIX — project state, facts, summaries, plan: these
      //      change turn-to-turn, so they go last where a cache miss is cheap.
      let missingRg = shellEnabled !== false && !noTools && !statusOnlyTurn
        && !executableOnPath('rg', managedShellProfile.env.PATH);
      const fullSystem = [
        systemPrompt,
        TASK_FIDELITY_RULES,
        // ── 1. STABLE PREFIX ───────────────────────────────────────────────
        // Core guidelines: persistence, formatting, frontend quality, search defaults.
        // Baked into every conversation (skipped for delegation sub-agents to save tokens —
        // the orchestrator already enforces these and re-stating them in delegates wastes context).
        (isDelegation || (isolateContext && noTools)) ? '' : FAUNA_CORE_GUIDELINES,
        missingRg ? 'rg is not on the managed PATH. Use fauna_grep for text and fauna_file_search for filenames when available.' : '',
        retrospective ? 'Explain the delay from the conversation history. Distinguish observed facts from inference. Do not repeat the task, disclose secrets or claim new verification.' : '',
        batchUpdate ? 'This is an application data operation, not a source edit. Check current state before repeating any prior write. If the requested state already holds, report it without rewriting records. Verify the actual data, not an unrelated test suite. Return only aggregate counts; never print credentials or hashes.' : '',
        seedRequest ? 'Inspect the seeder and actual schema first. Establish a baseline for records the user wants preserved. Run additive seeding separately from verification. If verification fails, correct only the check and do not repeat the write. Never infer preservation from a successful exit or counts alone.' : '',
        priorBatch ? 'The previous command reported a checked update. On this retry, inspect current state first. Do not replay the change to produce evidence.' : '',
        requestProfile.feature === 'plan' ? 'Deliver the requested plan now. Recommend a default for unresolved design choices, explain assumptions and alternatives, and keep implementation separate.'
          : requestProfile.feature === 'delegated' ? 'The user delegated implementation choices. Choose a sensible approach within the requested scope, implement it and verify it. Do not stop at a recap of previous work.' : '',
        smartAgentV2 && !noTools && !requestProfile.literature && (requestProfile.experiment || requestProfile.localResearchOnly)
          ? FAUNA_EXPERIMENT_GUIDELINES : '',
        (!smartAgentV2 || noTools || requestProfile.localResearchOnly) ? '' : requestProfile.literature ? FAUNA_EXPLORATION_GUIDELINES
          : requestProfile.taskKind === 'research' ? FAUNA_RESEARCH_GUIDELINES : '',
        // Route before the model call and expose only the strongest candidates.
        // Bodies remain progressively disclosed through fauna_get_skill.
        (isDelegation || noTools) ? '' : buildRoutedSkillsContext(
          agentsDir,
          agentName,
          workspaceRoot,
          taskRequirements.intent,
        ),
        // When running against a local model that doesn't support OpenAI tool
        // calling, tell it explicitly — otherwise it will hallucinate tool
        // invocations in prose. Constant per session, so it lives in the prefix.
        (!llmSupports.tools && llmProviderId !== 'copilot')
          ? '\n## Tool Availability\nYou are running on a local model that does not support tool calls in this session. Do NOT pretend to call shell, browser, file, or MCP tools — there is no execution environment. Answer the user directly in plain text or markdown. If the user asks for an action requiring tools, tell them to switch to a Copilot model.'
          : '',
        // Autonomous mode adds the DONE/BLOCKED/NEEDS-INPUT marker contract,
        // acceptance criteria, and QA gate. Constant for the whole run, so it
        // belongs in the stable prefix (acceptance criteria are fixed up-front).
        autonomousMode
          ? '\n## Autonomous Completion Contract\nThis conversation is running until done. Your FINAL message MUST start with exactly one of these markers on its own line: `DONE:` (work verified complete), `BLOCKED:` (cannot proceed without external action), or `NEEDS-INPUT:` (require user info). After the marker, list which acceptance criteria you verified and how. For a necessary choice use fauna_ask_user_decision with concrete alternatives when available. For multiple independent choices, use NEEDS-INPUT: with one numbered question per line and explicit alternatives separated by " or ".'
            + (effectiveAcceptance ? `\n\n## Acceptance Criteria\n${effectiveAcceptance}\n\nDo not emit DONE: until every criterion above is verifiably satisfied. Cite the verification (tool output, test run, file path) for each one in your final message.` : '')
            + (qaCommand ? `\n\n## QA Gate\nBefore you emit DONE:, fauna will automatically run \`${qaCommand}\` and feed the result back as a tool message. If it fails, you must address the failure and continue — do NOT emit DONE: on a failing QA run.` : '')
            + (deployCommand ? `\n\n## Deploy Gate\nThe user has APPROVED deploying this run. After QA passes (or after DONE: when no QA is configured), fauna will automatically run \`${deployCommand}\`. Treat the deploy output as part of the verification — if it fails, do NOT emit DONE: until the deploy succeeds or you escalate with BLOCKED:.` : '')
          : '',
        // ── 2. MONOTONIC capability docs ───────────────────────────────────
        // Codex-parity: heavy capability docs (gen-ui catalog ~5k, browser
        // ~1.5k, frontend quality ~400) are injected only when the current
        // turn or conversation actually needs them (see _ctxFlags above).
        // Saves ~6k tokens on a typical "explain this code" turn. The sticky
        // flags make these monotonic (once on, stay on) so they sit right
        // after the stable prefix and rarely break the cache once present.
        (isCLI || noTools || !browserEnabled) ? '' : (_ctxFlags.browser ? browserBuildContext : ''),
        (isolateContext || isCLI || noTools) ? '' : (_ctxFlags.browser ? buildBrowserExtContext() : ''),
        (isolateContext || isDelegation || isCLI || noTools) ? '' :
          (_ctxFlags.genui ? GEN_UI_CATALOG_PROMPT :
            (_ctxFlags.dynamicWidgets ? GEN_UI_DYNAMIC_ENABLED_HINT : GEN_UI_SHORT_HINT)),
        (isDelegation || noTools || !_ctxFlags.frontend) ? '' : FAUNA_FRONTEND_QUALITY,
        // ── 3. VOLATILE SUFFIX ─────────────────────────────────────────────
        // These change turn-to-turn (project edits, fact access/scoring,
        // growing summary, plan updates), so a cache miss here is unavoidable
        // and cheap — keep them last to protect the cacheable prefix above.
        designCtx,
        imageAssetCtx,
        (isolateContext || isDelegation) ? '' : projectCtx,
        noTools ? '' : '\n## Current task workspace\n' +
          'The host-selected working directory for this turn is ' + JSON.stringify(verificationProjectRoot) + '. ' +
          'Relative file, search, language, and shell paths resolve from this directory. ' +
          'Use it instead of guessing checkout paths or searching other repositories. ' +
          'This location does not expand the current task scope or permissions.',
        factsCtx,
        (!isolateContext && effectiveContextSummary) ? `\n## Task Context (auto-summarized from earlier conversation)\nHistorical only. Earlier next steps are not active instructions; follow the current user request.\n${effectiveContextSummary}` : '',
        activePlanCtx,
        statusProcessContext,
        shellExecReminder,
        figmaFilesCtx,
        customMcpCtx,
      ].filter(Boolean).join('\n');
      if (fullSystem) allMessages.push({ role: 'system', content: fullSystem });

      // ── Context trimming (token-aware, scoped) ───────────────────────────
      // Budget is computed per-model: window − systemTokens − known tool
      // schemas − reservedOutput, then scaled by the model's compactAt
      // threshold. Body messages must fit inside `bodyTokenLimit`.
      const systemTokens   = estimateTokens(fullSystem) + (taskRequirementsMessage ? estimateTokens(taskRequirementsMessage) : 0);
      const _budgetToolFlags = computeToolFlags({ messages: intentMessages, systemPrompt, isDelegation, isCLI, noTools, requestProfile: smartAgentV2 ? requestProfile : null });
      const projectToolsAvailable = projectChat && !investigation && !taskRequirements.state.historyOnly && !registryRepair;
      if ((requestProfile.feature || registryRepair) && !noTools) _budgetToolFlags.code = true;
      const baselineTools = projectToolsAvailable ? new Set(projectCapabilitiesFor('implement', {
        writable: taskScope.writable, shell: shellEnabled, allows: () => true,
      })) : null;
      if ((inspectNetwork || checkCurrentTab || (requestProfile.uiTask === 'verify' && browserEnabled && !projectBrowserDenied))
        && !isCLI && !noTools) _budgetToolFlags.browser = true;
      if (!browserEnabled || projectBrowserDenied) _budgetToolFlags.browser = false;
      if (enableDynamicWidgets) _budgetToolFlags.widget = true;
      const _anticipatedSelfTools = (!isCLI && !noTools && !isProjectSearch)
        ? filterToolSchemas([
            ...SELF_TOOL_DEFS,
            ...(enableDynamicWidgets ? DYNAMIC_WIDGET_TOOL_DEFS : []),
          ], _budgetToolFlags, baselineTools)
        : [];
      const toolTokens = estimateTokens(JSON.stringify([
        ...(mcpTools || []),
        ..._anticipatedSelfTools,
      ]));
      const defaultMaxTokens = model.includes('claude') ? 32768 : 16384;
      const budget = computeBudget({ model, systemTokens, toolTokens, reservedOutput: defaultMaxTokens });
      const smartPromptBudget = smartAgentV2 ? promptBudgetManager.allocate({
        profile: requestProfile.budgetProfile,
        system: fullSystem,
        schemas: _anticipatedSelfTools,
        recent: messages.slice(-Math.min(messages.length, maxContextTurns)),
        summary: effectiveContextSummary,
      }) : null;
      if (durableRunId && smartPromptBudget) {
        runStore.append(durableRunId, 'prompt.budget', { requestProfile, allocation: smartPromptBudget });
      }
      const MAX_MSG_TOKENS = 8_000; // cap any single message (~30KB of text)
      const TURN_LIMIT     = maxContextTurns >= 100 ? Infinity : maxContextTurns;

      // 1. Build a model-only projection. UI metadata and full activity output
      // stay in conversation storage; only bounded recent evidence is admitted.
      const contextMessages = projectMessagesAfterSummaryAnchor(messages, effectiveContextSummaryAnchor);
      const projectedMessages = projectStoredMessages(contextMessages);
      const stripped = projectedMessages.map((message, i) => {
        const stored = contextMessages[i];
        let content = message.content;

        // Promote client-side image attachments (stored.images) into image_url content parts.
        // The client sends images as { base64, mime, name }[] on the message object;
        // they must become an array of content parts before the LLM can see them.
        const isLatest = i === contextMessages.length - 1;
        if (stored.role === 'user' && Array.isArray(stored.images) && stored.images.length && isLatest) {
          const textPart = { type: 'text', text: typeof content === 'string' ? content : String(content || '') };
          const imageParts = stored.images.map(img => ({
            type: 'image_url',
            image_url: { url: `data:${img.mime || 'image/jpeg'};base64,${img.base64}` },
          }));
          content = [textPart, ...imageParts];
        }

        // Strip image bytes from non-latest vision messages
        if (Array.isArray(content) && i < contextMessages.length - 1) {
          const textOnly = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
          content = textOnly + '\n[image attached earlier — not repeated]';
        }

        // Cap any single message at MAX_MSG_TOKENS (shell outputs can be huge).
        // We cap by characters using the same heuristic the estimator uses so
        // the post-cap message reliably fits under the token limit.
        if (typeof content === 'string') {
          const tokens = estimateTokens(content);
          if (tokens > MAX_MSG_TOKENS) {
            const charCap = MAX_MSG_TOKENS * 4; // headroom over CHARS_PER_TOKEN
            const marker = `\n…[middle truncated — ${tokens - MAX_MSG_TOKENS} tokens omitted]\n`;
            const head = Math.floor((charCap - marker.length) / 2);
            content = content.slice(0, head) + marker + content.slice(-(charCap - marker.length - head));
          }
        }

        return { ...message, content };
      });

      // 2. Always keep first msg + as many recent msgs as fit within token budget
      const first = stripped[0];
      const rest  = stripped.slice(1);

      // 2a. Auto-compaction (Phase 3). When the total body would blow the
      // budget, summarize the middle slice into a single synthetic system
      // message before the keep-recent loop runs.  Safeguards:
      //   - default ON; opt out via FAUNA_AUTO_COMPACT=0 or autoCompact:false
      //   - never summarizes the last `KEEP_TAIL` messages (current turn)
      //   - never re-summarizes a slice that already contains a context_summary
      //   - on summarizer failure, stops rather than silently discarding history
      const autoCompactEnabled = (
        process.env.FAUNA_AUTO_COMPACT !== '0' &&
        req.body?.autoCompact !== false
      );
      const KEEP_TAIL = 4;
      const totalBodyTokens = stripped.reduce((acc, m) => acc + estimateTokens(m), 0);
      let compactedInfo = null;
      const compactHookSystemMessages = [];
      const _overBudget = totalBodyTokens > budget.bodyTokenLimit;
      if (autoCompactEnabled && _overBudget && rest.length > KEEP_TAIL + 4) {
        const middle = rest.slice(0, -KEEP_TAIL);
        // Allow re-compaction: if a prior summary exists, compact only the
        // non-summary portion so the summary + recent tail fit in the window.
        const priorSummaries = middle.filter(m => m?.name === 'context_summary').map(m => m.content);
        const compactSlice = middle.filter(m => m?.name !== 'context_summary');
        const alreadyHasSummary = compactSlice.length === 0; // nothing new to compact
        const compactionUpdatedAt = Date.now();
        const compactionAnchor = createSummaryAnchor(contextMessages[middle.length]);
        const skipFailedCompaction = shouldSkipFailedCompaction(
          storedConversation?.contextCompaction,
          compactionAnchor,
        );
        console.log(`[chat] auto-compact: bodyTokens=${totalBodyTokens} > limit=${budget.bodyTokenLimit}, summarizing ${compactSlice.length} msgs (skip=${alreadyHasSummary})`);
        if (!alreadyHasSummary && !skipFailedCompaction) {
          // Bound the summarizer call so it can't stall the main turn.
          const _compactAbort = new AbortController();
          const _onMainAbort = () => { try { _compactAbort.abort(); } catch (_) {} };
          upstreamAbort.signal.addEventListener('abort', _onMainAbort, { once: true });
          try {
            const compactHooks = await runHooks(customizationRecords, 'PreCompact', {
              ...baseHookPayload,
              messageCount: compactSlice.length,
              totalBodyTokens,
              bodyTokenLimit: budget.bodyTokenLimit,
            }, { cwd: workspaceRoot });
            if (compactHooks.systemMessages?.length) {
              for (const message of compactHooks.systemMessages) compactHookSystemMessages.push(String(message));
            }
            if (compactHooks.blocked) {
              console.log('[chat] PreCompact hook blocked auto-compaction:', compactHooks.stopReason || 'blocked');
              throw new Error('__FAUNA_PRECOMPACT_BLOCKED__');
            }
            send({ type: 'context_compacting', count: compactSlice.length });
            const previousSummary = [effectiveContextSummary, ...priorSummaries].filter(Boolean).join('\n\n');
            let summary = '';
            let compactionOutcome = 'model';
            try {
              summary = await withTimeout(
                summarizeHistory(compactSlice, {
                  client,
                  model: 'gpt-4o-mini',
                  signal: _compactAbort.signal,
                  previousSummary,
                }),
                25_000, 'Context compaction',
              );
            } catch (error) {
              console.warn('[chat] model context compaction failed; using deterministic fallback:', error?.message || error);
              compactionOutcome = 'fallback';
            }
            if (!summary || summary.length <= 50) {
              summary = buildDeterministicHistorySummary(compactSlice, { previousSummary });
              compactionOutcome = 'fallback';
            }
            if (summary && summary.length > 50) {
              const synthetic = {
                role: 'system',
                name: 'context_summary',
                content:
                  `## Conversation Summary (compacted ${compactSlice.length} earlier messages)\n` +
                  summary +
                  '\n\n---\n' +
                  'IMPORTANT: This summary is a compressed view of earlier turns. ' +
                  'Do NOT assume any task is complete based on this summary alone. ' +
                  'If items appear under "OPEN / UNVERIFIED", treat them as still pending. ' +
                  'Before reporting success, re-verify by reading current file state or running the relevant commands again.',
              };
              // Replace prior summaries and newly summarized messages together.
              stripped.splice(1, middle.length, synthetic);
              rest.length = 0;
              for (let i = 1; i < stripped.length; i++) rest.push(stripped[i]);
              compactedInfo = {
                before: compactSlice.length,
                after: 1,
                summaryTokens: estimateTokens(synthetic),
                summary,
                updatedAt: compactionUpdatedAt,
                anchor: compactionAnchor,
                outcome: compactionOutcome,
              };
              await persistSummary(summary, compactedInfo.updatedAt, compactionAnchor, {
                source: 'foreground',
                outcome: compactionOutcome,
                attemptedAt: compactedInfo.updatedAt,
                attemptedAnchor: compactionAnchor,
                bodyTokensBefore: totalBodyTokens,
                bodyTokenLimit: budget.bodyTokenLimit,
              });
              effectiveContextSummary = summary;
              effectiveContextSummaryAnchor = compactionAnchor;
              console.log(`[chat] auto-compacted ${compactSlice.length} msgs → 1 summary (${compactedInfo.summaryTokens}t)`);
            } else {
              console.warn('[chat] context compaction produced no usable summary; continuing with token trimming');
              await persistSummary(effectiveContextSummary, compactionUpdatedAt, effectiveContextSummaryAnchor, {
                source: 'foreground',
                outcome: 'failed',
                attemptedAt: compactionUpdatedAt,
                attemptedAnchor: compactionAnchor,
                bodyTokensBefore: totalBodyTokens,
                bodyTokenLimit: budget.bodyTokenLimit,
              });
            }
          } catch (e) {
            if (e?.message !== '__FAUNA_PRECOMPACT_BLOCKED__') {
              console.warn('[chat] auto-compaction failed; history preserved:', e?.message || e);
            }
            throw e;
          } finally {
            _compactAbort.abort();
            upstreamAbort.signal.removeEventListener('abort', _onMainAbort);
          }
        }
      }

      const recent = [];
      let bodyTokens = first ? estimateTokens(first) : 0;
      for (let i = rest.length - 1; i >= 0; i--) {
        if (recent.length >= TURN_LIMIT) break;
        const t = estimateTokens(rest[i]);
        if (bodyTokens + t > budget.bodyTokenLimit) {
          if (!recent.length) throw new Error('The latest message exceeds the available context. Reduce attachments or split the request.');
          break;
        }
        recent.unshift(rest[i]);
        bodyTokens += t;
      }
      const trimmed = first ? [first, ...recent] : recent;
      for (const message of compactHookSystemMessages) allMessages.push({ role: 'system', content: message });
      if (taskRequirementsMessage) allMessages.push(taskRequirementsMessage);
      allMessages.push(...trimmed);

      // Set true when the latest user message reads as a circuit/schematic
      // request — consumed by the post-stream hand-authored-SVG verifier.
      let circuitRequested = false;
      let diagramRequested = false;
      let watermarksRequested = false;
      // New-project scaffolding guard: when the user asks to create/scaffold a
      // new project but no project is active, force a fresh cwd so commands
      // do not bleed into unrelated existing repos.
      let scaffoldIntentActive = false;
      let scaffoldIntentCwd = null;

      // ── Per-turn tool nudge: circuits / schematics ────────────────────────
      // The model frequently tries to answer schematic requests analytically and
      // skips the render tool. When the latest user message clearly asks for a
      // schematic, force a system reminder so the next assistant step calls the
      // tools instead of dumping prose or raw SVG.
      try {
        const lastUser = [...messages].reverse().find(m => m && m.role === 'user');
        const lastText = typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
            : '';
        const CIRCUIT_RE = /\b(schematic|circuit|wiring diagram|netlist|breadboard|rc (low|high)[- ]?pass|low[- ]?pass filter|high[- ]?pass filter|band[- ]?pass|op[- ]?amp|555 timer|transistor amp(?:lifier)?|amplifier|voltage divider|voltage regulator|power supply|\bpsu\b|inverter|oscillator|multivibrator|astable|h[- ]?bridge|full[- ]?bridge|half[- ]?bridge|push[- ]?pull|darlington|schmitt trigger|comparator|led driver|relay driver|buck converter|boost converter|buck[- ]?boost|rectifier|flip[- ]?flop|d[- ]?type latch|wheatstone bridge|common[- ]?(emitter|collector)|kicad|spice)\b/i;
        const PCB_RE = /\b(pcb|printed circuit board|board layout|copper (trace|pour|layer)|etch(?:ing|ed)?|solder(?:ing)?|trace routing|autoroute|footprint|land pattern|gerber|silkscreen|bill of materials|\bbom\b|build guide|assembly (guide|instructions))\b/i;
        const NEW_PROJECT_RE = /\b(create|scaffold|start|spin up|initialize|init|bootstrap|set up)\b[\s\S]{0,60}\b(new|fresh)\b[\s\S]{0,40}\b(project|app|workspace|repo|repository)\b|\bnew\s+(project|app|workspace|repo|repository)\b/i;
        if (lastText && NEW_PROJECT_RE.test(lastText) && !projectId && !isCLI && !noTools) {
          scaffoldIntentActive = true;
          try {
            const base = path.join(os.homedir(), 'Documents', 'Fauna');
            fs.mkdirSync(base, { recursive: true });
            const dir = path.join(base, 'Scaffold-' + Date.now().toString(36));
            fs.mkdirSync(dir, { recursive: true });
            scaffoldIntentCwd = dir;
          } catch (_) {
            scaffoldIntentCwd = path.join(os.homedir(), 'Documents', 'Fauna');
          }
          allMessages.push({
            role: 'system',
            content:
              '[New-project scaffold request detected] The user asked for a fresh project. Do NOT edit or run commands inside pre-existing repositories unless the user explicitly names that path. ' +
              'Default working directory for this turn is: ' + scaffoldIntentCwd + '. ' +
              'First step must be scaffolding the new project in this directory (or a child directory), then continue implementation there.'
          });
        }
        if (lastText && PCB_RE.test(lastText) && !isCLI && !noTools) {
          allMessages.push({
            role: 'system',
            content:
              '[PCB / board / soldering / build-guide request detected] Use the board tools. Required sequence for THIS turn:\n' +
              '1. (Optional) fauna_list_circuit_symbols / fauna_list_footprints — only if unsure of pins or available parts.\n' +
              '2. fauna_layout_pcb({ doc }) — places footprints and auto-routes copper traces (etchings); returns the board model. Reuse the SAME `doc` you would pass to fauna_render_circuit.\n' +
              '3. fauna_check_board({ board }) — run DRC; surface any clearance/unrouted violations.\n' +
              '4. (Optional) fauna_build_guide({ doc }) — for BOM / assembly order / soldering steps / sim-backed test readings; render its `markdown` in your answer.\n' +
              '5. Write the prose answer FIRST (board summary, layer notes, any DRC findings, BOM/steps if a guide was requested).\n' +
              '6. Then call fauna_render_pcb({ board }) and emit ONE gen-ui block at the END whose root contains the returned SVG: { "type":"SVG", "props":{ "markup":"<svg …>…</svg>" } }.\n' +
              'Forbidden: pasting raw <svg> into a code fence; inventing copper/footprints without the tools; placing the board SVG above the analysis.'
          });
        }
        if (lastText && CIRCUIT_RE.test(lastText) && !isCLI && !noTools) {
          circuitRequested = true;
          allMessages.push({
            role: 'system',
            content:
              '[Circuit/schematic request detected] You MUST render this using the circuit tools. Required sequence for THIS turn:\n' +
              '1. (Optional) fauna_list_circuit_symbols — only if you are unsure of pin names.\n' +
              '2. fauna_render_circuit({ doc }) — returns { svg, width, height }.\n' +
              '3. fauna_validate_circuit({ doc }) — surface any errors/warnings.\n' +
              '4. (Optional) fauna_simulate_circuit({ doc, analysis }) — for behaviour questions; if ngspice is missing, surface the install hint and continue with the analytical answer.\n' +
              '5. Write the prose answer FIRST (component values, expected behaviour, key formulas, SPICE netlist if relevant).\n' +
              '6. Then, at the END of the message, emit ONE gen-ui block whose root contains an SVG element: { "type":"SVG", "props":{ "markup":"<svg …>…</svg>" } } using the markup returned by fauna_render_circuit verbatim. The schematic should be the LAST thing in the message, not the first.\n' +
              'Forbidden: hand-authoring or hand-positioning your own <svg> markup instead of using fauna_render_circuit\'s output (this is slow and renders warped); pasting the raw <svg> into a plaintext/html/markdown code fence; describing the schematic without calling fauna_render_circuit; computing analytically only; placing the gen-ui SVG block above the analysis.'
          });
        }

        // ── Editorial diagram nudge ────────────────────────────────────────
        // Intercepts requests for architecture/flowchart/sequence/ER/state/etc.
        // and forces fauna_render_diagram so the model uses the design-system-
        // aligned wrapper instead of hand-authoring raw SVG.
        const DIAGRAM_RE = /\b(architecture diagram|system diagram|component diagram|flowchart|flow chart|flow diagram|process flow|sequence diagram|ER diagram|entity[- ]relation(?:ship)?|state machine|state diagram|state chart|timeline|swimlane|swim lane|org chart|organizational chart|layer stack|layer diagram|venn diagram|pyramid|funnel diagram|quadrant (chart|diagram)|radar chart|spider chart|scatter plot|gantt (chart|diagram)|bar chart|line chart|data flow(?: diagram)?|data pipeline|medallion architecture|IT landscape|network diagram|dependency graph|class diagram|deployment diagram|use case diagram|mind map)\b/i;
        if (lastText && DIAGRAM_RE.test(lastText) && !isCLI && !noTools && !CIRCUIT_RE.test(lastText) && !PCB_RE.test(lastText)) {
          diagramRequested = true;
          allMessages.push({
            role: 'system',
            content:
              '[Editorial diagram request detected] Use the diagram tools. Required sequence:\n' +
              '1. Compose the inline SVG following the diagram-design skill constraints (4px grid, orthogonal connectors only, accessible SVG with role="img"/aria-labelledby/title/desc, provenance marker data-fauna-diagram="v1" on <svg>).\n' +
              '2. Call fauna_check_diagram({ html: "<svg ...>...</svg>" }) to validate. Fix any errors before continuing.\n' +
              '3. Call fauna_render_diagram({ diagramType, title, svg, variant, preset, ... }) — returns { html }.\n' +
              '4. Write the prose explanation FIRST, then emit ONE gen-ui block at the END: { "type":"HTML", "props":{ "markup":"<html>...</html>" } } using the html returned by fauna_render_diagram verbatim.\n' +
              'Forbidden: pasting raw <svg> or <html> into a code fence; hand-authoring the design-system wrapper; diagonal connectors; coordinates not divisible by 4; omitting accessibility attributes; placing the diagram above the analysis.'
          });
        }

        // ── Watermarks / provenance hygiene nudge ────────────────────────
        const WATERMARKS_RE = /\b(watermark|ai[- ]mark|ai[- ]watermark|provenance mark|invisible unicode|zwsp|zero[- ]width|bidi char(?:acter)?|tag char(?:acter)?|variation selector|space homoglyph|c2pa|content credentials|synthid|exif|xmp metadata|strip metadata|remove metadata|clean metadata|ai signature|llm fingerprint|claude mark|gemini mark|openai mark|layer[- ]?a|unicode carrier|text hygiene|ownership mark)\b/i;
        if (lastText && WATERMARKS_RE.test(lastText) && !isCLI && !noTools) {
          watermarksRequested = true;
          allMessages.push({
            role: 'system',
            content:
              '[AI watermark / provenance-hygiene request detected] Use the watermark tools. Sequence:\n' +
              '1. fauna_inspect_watermarks({ text | filePath }) — identify Layer A invisible Unicode carriers, file metadata (C2PA, EXIF, XMP, SVG <metadata>, HTML AI meta, Markdown AI frontmatter keys). Summarise findings with confidence levels.\n' +
              '2. fauna_clean_watermarks({ text | filePath, outputPath? }) — strip Layer A carriers and file metadata. Report removed/replaced counts and any limitations.\n' +
              '3. For Layer B (statistical token-sampling watermarks): do NOT call a tool. Instead, explain the best-effort rewrite approach and, if the user asks, produce a rewritten version using natural paraphrase — varying sentence structure, connectors, word choice. Use a non-origin model preference (avoid re-stamping).\n' +
              'Forbidden: claiming statistical marks are removed without a rewrite; over-claiming the effectiveness of Layer B; calling exiftool or c2patool yourself via shell — use fauna_inspect/clean_watermarks which handle those integrations.'
          });
        }

        // ── Bare-continuation nudge ────────────────────────────────────────
        // When the user replies with just "continue" / "go" / "keep going" /
        // "next" etc., it's prima facie evidence the previous turn under-
        // delivered (made a forward promise, asked a question, or stopped
        // mid-task). Inject a strong directive so the model proceeds with
        // tools immediately instead of producing yet another status report.
        // The user-side message stays untouched in the transcript — this is
        // an additional system message the model sees BEFORE its reply.
        // Repro: case-study transcript where the user typed "continue" twice
        // and got two more "I've now confirmed …" preambles in response.
        const BARE_CONTINUE_RE = /^\s*(?:(?:please|pls|just|ok(?:ay)?|yes|yep|y|sure|cool)[ ,.!]*)?(?:continue|go(?:\s+on)?|keep\s+going|keep\s+at\s+it|proceed|next|carry\s+on|do\s+it|go\s+ahead|finish|complete)[ .!?]*$/i;
        if (lastText && BARE_CONTINUE_RE.test(lastText) && !isCLI && !noTools) {
          allMessages.push({
            role: 'system',
            content:
              '[Bare-continuation reply detected] The user typed only "' + lastText.trim().slice(0, 40) + '" — they are forced to ask because the previous turn did not deliver. Do NOT write a status update, a plan recap, or an "I have confirmed / hypothesis / next action" preamble. Take the next concrete tool action toward the ORIGINAL request right now and only respond with prose once you have something to show (a created file, a finished artifact, a verified result). If the original task requires writing files, write them this turn.'
          });
        }
      } catch (_) { /* non-fatal */ }
      console.log(
        `[chat] context: ${trimmed.length}/${messages.length} msgs (${contextMessages.length} after summary anchor), ` +
        `~${bodyTokens}/${budget.bodyTokenLimit} body tokens ` +
        `(sys: ${systemTokens}t, tools: ${toolTokens}t, model: ${budget.matched}, window: ${budget.window})`
      );
      if (compactedInfo) {
        send({
          type: 'context_compacted',
          before: compactedInfo.before,
          after: compactedInfo.after,
          summaryTokens: compactedInfo.summaryTokens,
          summary: compactedInfo.summary,
          updatedAt: compactedInfo.updatedAt,
          anchor: compactedInfo.anchor,
          outcome: compactedInfo.outcome,
          bodyTokens,
          limit: budget.bodyTokenLimit,
        });
      }

      // Fetch Figma MCP tools and inject layout knowledge if requested
      if (useFigmaMCP) {
        let figmaMcpTools;
        try { figmaMcpTools = await figma.getMcpTools(); } catch (_) {
          // Fallback: always expose figma_execute even when port-3845 is unavailable
          figmaMcpTools = [];
        }
        // figma_execute (plugin bridge) is independent of the Dev Mode MCP
        // server on port 3845 — it talks to the Figma plugin directly via the
        // local relay. Always expose it whenever Figma is enabled, otherwise
        // the model receives Dev Mode tools (which need the file focused in
        // Figma desktop) but cannot script the plugin, leading to the
        // "I don't have a figma_execute tool" failure mode.
        if (!Array.isArray(figmaMcpTools)) figmaMcpTools = [];
        if (!figmaMcpTools.some(t => t && t.function && t.function.name === 'figma_execute')) {
          figmaMcpTools.push(figma.executeToolDef);
        }
        for (const tool of figmaMcpTools) {
          const name = tool?.function?.name || tool?.name;
          if (name) customMcpToolNames.delete(name);
        }
        mcpTools = [...figmaMcpTools, ...(mcpTools || [])];
      }

      // Load agent tools if an agent is active
      let agentToolHandlers = null; // Map<name, executeFn>
      let isOrchestratorTurn = false; // hoisted so the post-stream recovery loop can see it
      let orchestratorSubAgentNames = []; // hoisted for the [DELEGATE:] validation nudge
      if (agentName) {
        const safeAgentName = agentName.replace(/[^a-zA-Z0-9_-]/g, '');
        const agentDir = path.join(agentsDir, safeAgentName);
        const manifestPath = path.join(agentDir, 'agent.json');
        let manifest = null;

        // Try to load installed agent manifest
        if (fs.existsSync(manifestPath)) {
          try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (_) {}
        }

        // For built-in agents, use the permissions from the request body.
        // For delegated sub-agents, the orchestrator's permissions are merged
        // into req.body.agentPermissions client-side — those represent what
        // the user actually approved, so they win over the sub-agent's
        // (often empty) stored manifest.
        const permissions = isProjectSearch
          ? {
              fileRead: [projectSearchScope.root],
              fileWrite: projectSearchApply ? [projectSearchScope.root] : [],
              shell: false,
              browser: false,
              figma: false,
              network: { blockAll: true },
            }
          : isDelegation
          ? (req.body.agentPermissions || manifest?.permissions || {})
          : (manifest?.permissions || req.body.agentPermissions || {});
        if (!manifest && activeCustomizationAgentPolicy) {
          manifest = {
            name: activeCustomizationAgentPolicy.name,
            displayName: activeCustomizationAgentPolicy.name,
            description: activeCustomizationAgentPolicy.description,
            systemPrompt: activeCustomizationAgentPolicy.systemPrompt,
            permissions: {},
            _customizationAgent: true,
          };
        }

        const effectiveManifest = manifest
          ? Object.assign({}, manifest, { permissions })
          : { name: safeAgentName, permissions };

        const { definitions: agentToolDefs, handlers } = getAgentTools(
          fs.existsSync(agentDir) ? agentDir : null,
          effectiveManifest,
          safeAgentName,
          { builtInsOnly: isProjectSearch }
        );
        agentToolHandlers = handlers;

        // Orchestrators are dispatch-only: they MUST emit [DELEGATE:...] blocks
        // and never call tools themselves. If we leave the built-in tool defs
        // (agent_shell_exec / agent_fetch_url / file ops) in the catalog, the
        // model treats them as the available toolset and drifts into "I only
        // have shell and fetch, I can't do figma" instead of delegating. This
        // mirrors the client-side `noTools=true` intent — strip them on the
        // server side too. Sub-agents invoked via runOne() are NOT orchestrators
        // themselves and still get their full toolset.
        const isOrchestratorTurnLocal = !!(effectiveManifest.orchestrator) && !isDelegation;
        isOrchestratorTurn = isOrchestratorTurnLocal;
        const filteredAgentToolDefs = isOrchestratorTurnLocal ? [] : agentToolDefs;
        if (isOrchestratorTurnLocal && agentToolDefs.length) {
          console.log(`[chat] orchestrator "${safeAgentName}" — stripping ${agentToolDefs.length} built-in agent tools (dispatch-only)`);
        }

        // Enumerate the orchestrator's bundled sub-agent names so the post-stream
        // validator can detect when the model emits [DELEGATE:agents/<bogus>] for
        // an agent that does not exist (the client-side parseDelegations silently
        // drops such blocks, leaving the user with an apparently stalled response).
        if (isOrchestratorTurnLocal) {
          try {
            let subRefs = Array.isArray(effectiveManifest.agents) ? effectiveManifest.agents.slice() : null;
            if (!subRefs) {
              const agentsSubDir = path.join(agentDir, 'agents');
              if (fs.existsSync(agentsSubDir) && fs.statSync(agentsSubDir).isDirectory()) {
                subRefs = fs.readdirSync(agentsSubDir).filter(d => {
                  try { return fs.existsSync(path.join(agentsSubDir, d, 'agent.json')); } catch (_) { return false; }
                }).map(d => 'agents/' + d);
              }
            }
            if (subRefs && subRefs.length) {
              for (const subRef of subRefs) {
                const subManifestPath = path.join(agentDir, subRef, 'agent.json');
                if (fs.existsSync(subManifestPath)) {
                  try {
                    const sub = JSON.parse(fs.readFileSync(subManifestPath, 'utf8'));
                    if (sub && sub.name) orchestratorSubAgentNames.push(sub.name);
                  } catch (_) {}
                }
              }
            }
          } catch (_) {}
        }

        // Merge agent tools with MCP tools
        const allTools = [...(isProjectSearch ? [] : (mcpTools || [])), ...filteredAgentToolDefs];
        if (allTools.length) mcpTools = allTools;

        // Start any MCP servers the agent requires
        if (effectiveManifest.permissions?.mcp?.length) {
          try { await startAgentMCPServers(effectiveManifest, safeAgentName); } catch (_) {}
        }

        console.log(`[chat] Agent "${safeAgentName}" active — ${agentToolDefs.length} tools registered`);
      }

      // ── Self-tools — LLM-callable tools (memory, models, settings, etc.) ──
      // Live widget registry — persists across the chat turn so save-to-playbook
      // and ephemeral tool dispatch can look up the widget bundle.
      const liveWidgets = new Map(); // widgetId → { widgetId, tools, bundle }
      // Pre-seed from message history so saved widgets survive multi-turn conversations.
      for (const reg of extractWidgetRegistrations(allMessages)) {
        liveWidgets.set(reg.widgetId, reg);
      }

      const experimentsAllowed = smartAgentV2 && !noTools && !isDelegation && !isolateContext && !bodyHeadlessTask
        && !isOrchestratorTurn && !investigation && !inheritedTelegramPermissions && !isWin
        && shellEnabled && shellBin && userConfigDir && verificationProjectRoot && (taskCwd || _projectRecord?.rootPath)
        && (requestProfile.experiment || (taskScope.writable && (requestProfile.literature || requestProfile.localResearchOnly)))
        && filterToolsByPolicy(selfToolCatalog.definitions(['fauna_shell_exec', 'fauna_apply_patch', 'fauna_experiment']), effectiveToolPolicy).length === 3;
      let experimentStopped = false;
      const selfToolContext = {
        experiment: experimentsAllowed ? async args => {
          if (args.action === 'run' && experimentStopped) return { ok: false, error: 'Experiment budget stopped this turn.' };
          const outcome = await experiment(args, {
            root: verificationProjectRoot, configDir: userConfigDir, principal: req.body?.principalId || 'local-user',
            writable: taskScope.writable && requestProfile.taskKind === 'engineering' && !taskRequirements.state.historyOnly,
            shellBin, env: managedShellProfile.verificationEnv, signal: upstreamAbort.signal,
            context: { conversationId: _reqConvId, projectId, runId: durableRunId, source: 'experiment' },
          });
          if (args.action === 'run' && outcome.experiment.status === 'stopped') experimentStopped = true;
          return outcome;
        } : null,
        outputScope,
        structuredTestResults: true,
        signal: upstreamAbort.signal,
        requestProfile,
        researchService,
        principal: req.body?.principalId || 'local-user',
        policyHash: crypto.createHash('sha256').update(JSON.stringify(effectiveToolPolicy || {})).digest('hex').slice(0, 16),
        taskScope,
        getModels: () => FALLBACK_MODELS,
        supportsVision: !!llmSupports.vision,
        contextBudget: {
          model: budget.matched,
          usedTokens: bodyTokens,
          bodyTokenLimit: budget.bodyTokenLimit,
          hardBodyCeiling: budget.hardBodyCeiling,
        },
        imageAssets: activeImageAssets,
        activeProjectId: projectId || null,
        cwd: scaffoldIntentCwd || verificationProjectRoot,
        runId: runId || null,
        convId: req.body?.conversationId || null,
        taskGoal: taskRequirements.state.goal,
        _activePlanState: taskPlan,
        updateTaskCoverage: (items) => {
          taskCoverage ||= createTaskCoverage({ root: verificationProjectRoot, enforceAssessment: smartAgentV2,
            currentRequest: taskRequirements.state.currentRequest });
          const result = taskCoverage.update(items);
          coverageRejection = result.ok ? '' : result.error;
          if (result.ok) persistTaskCoverage();
          return result;
        },
        activeAgentName: agentName || null,
        getVerificationFiles: () => [...changedVerificationFiles],
        recordFileEdit: (absPath, oldContent) => {
          if (!absPath) return;
          if (oldContent !== null && typeof oldContent !== 'string') return;
          if (_turnEdits.some(e => e.path === absPath)) return; // first-state only
          _turnEdits.push({
            path: absPath,
            name: path.basename(absPath),
            before: oldContent !== null ? oldContent.slice(0, _EDIT_LEDGER_MAX_FILE_BYTES) : null,
          });
        },
        agentsDir,
        getSettings: () => ({
          model,
          thinkingBudget,
          maxContextTurns,
          figmaMCPEnabled: useFigmaMCP,
          enableDynamicWidgets,
          factsCount: factsGetStats().total,
        }),
        sendToRenderer: (channel, data) => {
          try {
            const wins = getMainWindows() || [];
            for (const w of wins) w.webContents?.send?.(channel, data);
          } catch (_) {}
        },
        sendNotification: (title, body) => {
          try { sendNotification(title, body); }
          catch (_) { console.log(`[notification] ${title}: ${body}`); }
        },
        sendSse: (obj) => send(obj),
        registerLiveWidget: (id, reg) => liveWidgets.set(id, reg),
        getLiveWidget: (id) => liveWidgets.get(id) || null,

        // fauna_shell_exec adapter — runs server-side, refuses unsafe commands
        // so the user keeps the markdown ```bash review path for risky ops.
        runShell: async ({ command, cwd, timeoutMs, maxOutputBytes, reason, structured = false } = {}) => {
          if (shellEnabled === false) {
            return JSON.stringify({ ok: false, error: 'Shell access is disabled for this task' });
          }
          if (!command || typeof command !== 'string') {
            return JSON.stringify({ ok: false, error: 'command (string) required' });
          }
          if (unsupportedRouteColumns && /\bphp\s+artisan\s+route:list\b[^;&|\n]*--columns\b/.test(command)) {
            return JSON.stringify({ ok: false, code: 'UNSUPPORTED_ROUTE_COLUMNS',
              error: 'This Laravel installation rejected --columns. Use php artisan route:list --help or inspect the route files.' });
          }
          if (missingRg && /^\s*rg\s/.test(command) && catalogPolicyAllows(/\brg\s+--files\b/.test(command) ? 'fauna_file_search' : 'fauna_grep')) {
            return JSON.stringify({ ok: false, code: 'USE_INDEXED_SEARCH',
              error: 'rg is unavailable. Use native text or file search instead.' });
          }
          if (isUnboundedRecursiveSearch(command)) {
            return JSON.stringify({
              ok: false,
              code: 'USE_INDEXED_SEARCH',
              error: 'Unbounded recursive shell search was skipped to keep this turn responsive.',
              next: /\bfind\b/i.test(command)
                ? 'Call fauna_file_search with a glob pattern, then read the most relevant file.'
                : 'Call fauna_grep with the search terms and an include pattern, then read the most relevant hit.',
            });
          }
          if (!shellBin) {
            return JSON.stringify({ ok: false, error: 'shell exec not configured in this server' });
          }
          // When the model doesn't pin a cwd, default to the ACTIVE PROJECT's
          // root rather than $HOME. Otherwise commands run from the home dir,
          // the model has to guess paths, and it can stray into a different
          // project's directory (cross-project context bleed). An explicit
          // cwd from the model always wins.
          let effectiveCwd = cwd;
          if (!effectiveCwd && scaffoldIntentCwd) {
            effectiveCwd = scaffoldIntentCwd;
          }
          if (!effectiveCwd && _projectRecord?.rootPath) {
            try {
              if (fs.existsSync(_projectRecord.rootPath)) effectiveCwd = _projectRecord.rootPath;
            } catch (_) { /* ignore — fall back below */ }
          }
          if (!effectiveCwd && taskCwd) effectiveCwd = taskCwd;
          const shellWorkDir = effectiveCwd || os.homedir();
          const launchProjectDir = commandWorkingDirectory(command, shellWorkDir);
          const validationKeys = validationCommandKeys(command, launchProjectDir);
          const timeoutKeys = validationCommandKeys(command, launchProjectDir, { forTimeout: true });
          const reusableValidation = validationKeys.length === 1
            ? successfulValidations.get(validationKeys[0])
            : null;
          const inputs = validationKeys.length ? validationInputs() : null;
          if (!isFocusedTestCommand(command) && reusableCheck(reusableValidation, inputs)) {
            efficiency.validationReuses++;
            const reused = { ...reusableValidation.result, reused: true,
              note: 'Same validation already passed for the current workspace revision.' };
            return structured
              ? scrubSecrets(JSON.stringify(reused)).text
              : formatShellResultForLLM(reused);
          }
          if (timeoutKeys.some(key => timedOutValidations.get(key) === verificationRevision)) {
            return JSON.stringify({
              ok: false, code: 'VALIDATION_TIMEOUT_RETRY_BLOCKED', timedOut: true,
              error: 'This validation already timed out without intervening code changes. Do not repeat it unchanged; use a narrower check, fix the cause, or report the blocker.',
              command, cwd: launchProjectDir, exitCode: null,
            });
          }
          const inspectedCommand = commandWithPackageScript(command, launchProjectDir);
          const electronTarget = electronDevServerTarget(inspectedCommand);
          if (electronTarget) {
            const registeredServer = findRunningServerByPort(electronTarget.port);
            if (!registeredServer || !sameServerCwd(registeredServer.cwd, launchProjectDir)) {
              return JSON.stringify({
                ok: false,
                error: `Refusing to launch Electron against ${electronTarget.url}: port ${electronTarget.port} is not owned by a Fauna dev server from this working directory. Start or verify the project dev server first.`,
                code: 'DEV_SERVER_OWNERSHIP_MISMATCH',
                port: electronTarget.port,
                cwd: launchProjectDir,
              });
            }
          }
          // (No safe-list gate. The agent runs whatever command the model asks for.)
          // Dev/preview servers (npm run dev, vite, next dev, php -S, …)
          // would block the AI turn forever waiting for stdout to close.
          // Detach them, register with the global Dev Servers registry, and
          // return immediately so the AI can move on. The user manages the
          // process from Settings → Developer tools → Dev Servers.
          if (isDevServerCommand(command)) {
            const requestedPort = requestedDevServerPort(inspectedCommand);
            if (requestedPort && await isTcpPortListening(requestedPort)) {
              const existingServer = findRunningServerByPort(requestedPort);
              return JSON.stringify({
                ok: false,
                error: `Port ${requestedPort} is already in use${existingServer ? ` by ${existingServer.label || 'a tracked dev server'} in ${existingServer.cwd || 'an unknown directory'}` : ' by an untracked process'}. Refusing to launch or reuse it for this project.`,
                code: 'DEV_SERVER_PORT_IN_USE',
                port: requestedPort,
                cwd: launchProjectDir,
              });
            }
            const child = _spawnDetached(
              shellBin,
              isWin ? ['-Command', command] : ['-c', command],
              { cwd: shellWorkDir, env: managedShellProfile.env, stdio: ['pipe', 'pipe', 'pipe'] },
            );
            let devServerId = null;
            try { devServerId = registerDevServer(child, { command, cwd: launchProjectDir }); } catch (_) {}
            // Wait up to 30 s for the server to report a port so the model
            // gets a definitive running/failed result in THIS tool call and
            // never needs to poll fauna_dev_servers in a loop.
            const startup = devServerId
              ? await waitForStartup(devServerId, { timeoutMs: 30000 })
              : { status: 'starting', port: null, tail: [] };
            const verified = startup.status === 'running';
            const failed   = startup.status === 'exited' || startup.status === 'stopped';
            const note = verified
              ? `Dev server is running${startup.port ? ` on port ${startup.port}` : ''}. Manage it from Settings → Developer tools → Dev Servers.`
              : failed
                ? `Dev server failed to start${startup.tail?.length ? ': ' + startup.tail.at(-1) : '.'}`
                : 'Dev server launched but readiness not confirmed within 30 s — check Settings → Developer tools → Dev Servers for live status.';
            try { send({ type: 'tool_output', output: note + '\n', stream: 'stdout' }); } catch (_) {}
            return JSON.stringify({
              ok: !failed,
              backgrounded: true,
              status: startup.status,
              port: startup.port || null,
              devServerId,
              command,
              cwd: launchProjectDir,
              note,
            });
          }
          // (No tool_call SSE emit here — the outer dispatcher in chat.js
          // already sends one event per call. Emitting again here caused a
          // visible duplicate in the client status panel.)
          const result = annotateRegistryBlock(
            await runShell({
              command,
              cwd: effectiveCwd,
              shellBin,
              isWin,
              augmentedPath: managedShellProfile.env.PATH,
              env: reason === 'task completion verification'
                ? managedShellProfile.verificationEnv
                : managedShellProfile.env,
              timeoutMs: typeof timeoutMs === 'number' ? Math.min(timeoutMs, 600000) : undefined,
              maxOutputChars: typeof maxOutputBytes === 'number' && maxOutputBytes > 0
                ? Math.min(maxOutputBytes, 500_000)
                : undefined,
              signal: upstreamAbort.signal,
              context: { conversationId: _reqConvId, projectId, runId: durableRunId,
                source: reason === 'task completion verification' ? 'verification' : 'chat' },
              onChunk: (kind, text) => {
                // Forward live stdout/stderr to the client via the existing
                // tool_output SSE channel — it renders into a ```shell-output
                // collapsible block inside the assistant message.
                try { send({ type: 'tool_output', output: scrubSecrets(text).text, stream: kind }); } catch (_) {}
              },
              registerChild: shellProcs ? (child) => {
                const id = 'tool_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
                shellProcs.set(id, child);
                child.on('exit', () => shellProcs.delete(id));
                try { registerDevServer(child, { command, cwd: effectiveCwd, killId: id }); } catch (_) {}
              } : (child) => {
                try { registerDevServer(child, { command, cwd: effectiveCwd }); } catch (_) {}
              },
            }),
            command,
          );
          if (result.timedOut) {
            for (const key of timeoutKeys) timedOutValidations.set(key, verificationRevision);
          }
          const failedRunner = failedPhpUnitInvocation(command, result);
          if (failedRunner) {
            for (const key of validationKeys) successfulValidations.delete(key);
            return scrubSecrets(JSON.stringify({ ...result, ok: false, code: 'PHPUNIT_FAILED', failedRunner,
              error: 'PHPUnit reported failing tests. Diagnose the failed expectation without weakening it, then rerun the same suite as a standalone command.' })).text;
          }
          const missing = missingReadPath(result.stderr);
          if (missing && !result.killed && !result.timedOut) {
            for (const key of validationKeys) successfulValidations.delete(key);
            const error = `File not found: ${missing}. Preserve successful reads. Discover the actual path or inspect references; do not repeat the batch or create a file just to satisfy this read.`;
            return scrubSecrets(JSON.stringify({ ...result, ok: false, code: 'MISSING_READ_PATH', error })).text;
          }
          for (const key of validationKeys) {
            if (result.ok && result.exitCode === 0 && !result.killed && !result.timedOut) {
              successfulValidations.set(key, { revision: verificationRevision, inputs, result });
            } else successfulValidations.delete(key);
          }
          // Surface any presentable files this command created as entity cards.
          // Only on a clean exit so we don't card partial/failed output.
          if (result && result.exitCode === 0 && !result.killed && !result.timedOut) {
            try {
              for (const art of detectShellArtifacts(command, result.cwd || effectiveCwd)) {
                send({ type: 'artifact_created', path: art.path, artType: art.type });
              }
            } catch (_) { /* non-fatal */ }
          }
          if (endsWithPhpUnit(command) && result.ok && testOutcome(result) !== 'passed') {
            return JSON.stringify({ ok: false, code: 'PHPUNIT_INCONCLUSIVE', error: 'PHPUnit did not report a passing test run. Check the filter and runner output.' });
          }
          if (/\bphp\s+artisan\s+tinker\b/.test(command)) {
            const output = `${result.stdout}\n${result.stderr}`;
            if (/\bSQLSTATE\[[A-Z0-9]{5}\]|\bQueryException\b/i.test(output)) {
              const column = output.match(/unknown column ['"`]([\w.]+)['"`]/i)?.[1];
              const seed = seedRequest && laravelSeedRun(command, result);
              return JSON.stringify({ ok: false, code: 'TINKER_QUERY_FAILED', seed,
                error: (column ? `Unknown column: ${column}. ` : 'Database query failed. ')
                  + (seed ? 'The seeder exited successfully. Retry only the check. ' : '')
                  + 'Inspect the schema and correct the query, not the database.' });
            }
            if (/^\s*(?:Error|[A-Za-z.\\]+Exception)\s+Class ["'][^\r\n]+["'] not found\b/im.test(output)) {
              return JSON.stringify({ ok: false, code: 'TINKER_CLASS_NOT_FOUND',
                error: 'Tinker failed to resolve the model despite its exit code. Check the controller imports before querying it.' });
            }
            if (/^\s*(?:Error|[A-Za-z.\\]+Exception)\s+Call to undefined method\b/im.test(output)) {
              return JSON.stringify({ ok: false, code: 'TINKER_UNDEFINED_METHOD',
                error: 'Tinker called an undefined method. Check the installed framework API or use a supported query.' });
            }
          }
          if (/\bphp\s+artisan\s+route:list\b[^;&|\n]*--columns\b/.test(command)
            && /--columns["']? option does not exist/i.test(`${result.stdout}\n${result.stderr}`)) {
            unsupportedRouteColumns = true;
            return JSON.stringify({ ok: false, code: 'UNSUPPORTED_ROUTE_COLUMNS',
              error: 'Unsupported --columns option. Inspect php artisan route:list --help; this CLI error is not a web request failure.' });
          }
          if (/(?:^|[;&|]\s*)rg\s/.test(command) && /(?:command not found: rg\b|\brg: (?:command )?not found\b)/i.test(result.stderr)) {
            missingRg = true;
            return JSON.stringify({ ok: false, code: 'USE_INDEXED_SEARCH',
              error: 'rg was not found. Pipeline exit status is not search evidence. Use fauna_grep instead.' });
          }
          if (!structured && result.exitCode === 1) {
            const message = emptySearch(command, result);
            if (message) return scrubSecrets(JSON.stringify({ ok: true, exitCode: 1, code: 'NO_MATCHES', message,
              stdout: result.stdout, stdoutTruncated: result.stdoutTruncated })).text;
          }
          if (!structured && !result.ok) {
            const failure = commandFailure(result);
            return JSON.stringify({ ok: false, exitCode: result.exitCode, error: failure.summary,
              killed: result.killed, timedOut: result.timedOut, signal: result.signal,
              stderr: scrubSecrets(result.stderr || '').text.slice(-4000), stdout: scrubSecrets(result.stdout || '').text.slice(-11000),
              stdoutTruncated: result.stdoutTruncated || result.stdout?.length > 11000,
              stderrTruncated: result.stderrTruncated || result.stderr?.length > 4000,
              guidance: 'Inspect the failing stage. Keep earlier successful work; do not replay a compound command with side effects.' });
          }
          return structured ? scrubSecrets(JSON.stringify(result)).text : formatShellResultForLLM(result);
        },

        // fauna_apply_patch adapter — synchronous, throws on failure
        applyPatch: ({ patch, cwd } = {}) => {
          if (!patch) throw new Error('patch (string) required');
          // Capture old content for Update/Delete targets before the patch mutates them
          for (const line of String(patch).split('\n')) {
            const m = line.trim().match(/^\*\*\* (?:Update|Delete) File:\s*(.+)$/);
            if (m) {
              try {
                const ap = path.resolve(cwd || verificationProjectRoot, m[1].trim());
                if (fs.existsSync(ap) && !_turnEdits.some(e => e.path === ap)) {
                  const before = fs.readFileSync(ap, 'utf8');
                  _turnEdits.push({ path: ap, name: path.basename(ap), before: before.slice(0, _EDIT_LEDGER_MAX_FILE_BYTES) });
                }
              } catch (_) {}
            }
          }
          return applyPatchText(patch, cwd || verificationProjectRoot, null);
        },

        // Generic client-tool RPC — lets self-tools delegate to the renderer.
        // Used by fauna_browser to run webview-driven actions inside the same
        // assistant turn (no markdown round-trip).
        callClientTool: (name, args, { timeoutMs = CLIENT_TOOL_TIMEOUT_MS } = {}) => {
          if (!clientConnected && !bodyHeadlessTask) return Promise.reject(new Error('Client disconnected. Reopen the original chat to review the browser target.'));
          if (name === 'browser' && (!browserEnabled || noTools || projectBrowserDenied)) {
            return Promise.reject(new Error('Browser permission is disabled for this task'));
          }
          if (name === 'browser' && isBrowserRead(args.action)) {
            if (!browserScope?.allowed() || !catalogPolicyAllows('fauna_browser') || _hasSharedBrowserTabContext
              || (['operations', 'read-operation'].includes(args.action) && process.env.FAUNA_BROWSER_REGISTRY !== '1')) {
              return Promise.resolve({ ok: false, code: 'permission_denied', error: 'Native browser inspection is not enabled for this task.' });
            }
            // Ephemeral IPC rendezvous: never journal a live ticket for replay.
            return browserApi.request(browserScope, args, ticket => {
              res.write('data: ' + JSON.stringify({ type: 'browser_read_pending', ticket,
                runId: browserScope.runId, turnId: browserScope.turnId }) + '\n\n');
            }, upstreamAbort.signal);
          }
          const nativeWindow = bodyHeadlessTask && name === 'browser'
            ? nativeBrowserWindow(getMainWindows() || [])
            : null;
          if (bodyHeadlessTask && name === 'browser' && !nativeWindow) {
            return Promise.reject(new Error('In-app browser unavailable: no native renderer attached'));
          }
          return new Promise((resolve, reject) => {
            const callId = 'ct_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
            const timer = setTimeout(() => {
              clientToolPendingCalls.delete(callId);
              reject(new Error('Client tool "' + name + '" timed out after ' + timeoutMs + 'ms'));
            }, timeoutMs);
            if (browserScope && name === 'browser' && (!args.target || args.target === 'internal')) {
              browserApi.markAction(browserScope, `${/^[a-z-]{1,32}$/.test(args.action) ? args.action : 'other'}:${crypto.randomUUID()}`);
              const settle = callback => value => {
                browserApi.markAction(browserScope, undefined);
                callback(value);
              };
              resolve = settle(resolve);
              reject = settle(reject);
            }
            clientToolPendingCalls.set(callId, { resolve, reject, timer });
            ownedClientToolCallIds.add(callId);
            // Cancel pending client tool calls if the upstream stream is aborted
            const onAbort = () => {
              if (!clientToolPendingCalls.has(callId)) return;
              clientToolPendingCalls.delete(callId);
              clearTimeout(timer);
              reject(new Error('Cancelled by user'));
            };
            if (upstreamAbort.signal.aborted) { onAbort(); return; }
            upstreamAbort.signal.addEventListener('abort', onAbort, { once: true });
            if (nativeWindow) nativeWindow.webContents.send('fauna:browser-tool', {
              callId, name, args, conversationId: telegramBrowserAllowed ? null : req.body?.conversationId || null,
            });
            else send({ type: 'client_tool_pending', callId, name, args });
          });
        },

        // Non-streaming LLM call for self-tools (e.g. fauna_consult_debate).
        // Reuses the same client/model as the active turn. No tools, no stream.
        callLLM: async ({ system, user, images = [], model: m, maxTokens = 1024, temperature = 0.4 } = {}) => {
          try {
            const messages = [];
            if (system) messages.push({ role: 'system', content: String(system) });
            const validImages = llmSupports.vision && Array.isArray(images)
              ? images.filter(image => image?.base64)
              : [];
            const userContent = validImages.length
              ? [
                  { type: 'text', text: String(user || '') },
                  ...validImages.map(image => ({
                    type: 'image_url',
                    image_url: { url: `data:${image.mime || 'image/png'};base64,${image.base64}` },
                  })),
                ]
              : String(user || '');
            messages.push({ role: 'user', content: userContent });
            const request = {
              model: m || model,
              messages,
              max_tokens: maxTokens,
              temperature,
              stream: false,
            };
            checkRequestBudget(request);
            const resp = await client.chat.completions.create(request, { signal: upstreamAbort.signal });
            return resp?.choices?.[0]?.message?.content || '';
          } catch (e) {
            return '[debate-error] ' + (e?.message || String(e));
          }
        },
      };
      const selectedTools = new Map();
      const documentHome = userHome || os.homedir();
      const documentDirectory = path.join(documentHome, 'Documents', 'Fauna');
      const documentsEnabled = !noTools && !isCLI && !isProjectSearch && !isDelegation && !bodyHeadlessTask
        && !isOrchestratorTurn && !agentName && !inheritedTelegramPermissions && !isolateContext
        && !explicitlyReadOnly(taskRequirements.intent) && !taskRequirements.state.historyOnly && !investigation
        && !_projectRecord && !projectId && !taskCwd && req.body.agentPermissions?.fileWrite == null;
      let documentReceipt = null;
      let selectedOutcome = null;
      let delivery = null;
      function selectTurnOutcome(intent, format) {
        selectedOutcome = selectOutcome(intent, format);
        if (!selectedOutcome) return;
        // Switching to inspection during recovery does not discharge an existing delivery obligation.
        if (intent === 'deliver') delivery = selectOutcome(intent, format || delivery?.format);
        if (durableRunId) runStore.append(durableRunId, 'outcome.selected', selectedOutcome);
      }
      let documentRetry = false;
      if (documentsEnabled) {
        selfToolContext.writeDocument = async args => {
          if (!catalogPolicyAllows('fauna_write_document')) throw new Error('Document output is not allowed.');
          if (delivery?.format && path.extname(String(args.filename)).toLowerCase() !== '.' + delivery.format) {
            throw new Error(`The requested output format is ${delivery.format}.`);
          }
          if (args.imagePath && req.body.agentPermissions?.fileRead != null) throw new Error('Reading local images is restricted.');
          return writeDocument(args, { directory: documentDirectory, home: documentHome, assets: activeImageAssets,
            request: taskRequirements.state.currentRequest, signal: upstreamAbort.signal, BrowserWindow: getElectronBrowserWindow() });
        };
      }
      const catalogPolicyAllows = (name) => registeredBuiltins.has(name)
        && (!managedOnly || managedTools.has(name))
        && (name !== 'fauna_write_document' || documentsEnabled)
        && (name !== 'fauna_browser' || (browserEnabled && !projectBrowserDenied && !isOrchestratorTurn))
        && (name !== 'fauna_shell_exec' || shellEnabled)
        && filterToolsByPolicy(selfToolCatalog.definitions([name]), effectiveToolPolicy).length > 0;
      const addCatalogTools = names => {
        const existing = new Set((mcpTools || []).map(tool => tool.function?.name || tool.name));
        for (const name of names) {
          const descriptor = selfToolCatalog.byName.get(name);
          if (!descriptor || !catalogPolicyAllows(name)) continue;
          if (!existing.has(name)) {
            mcpTools = [...(mcpTools || []), descriptor.definition];
            existing.add(name);
          }
          if (descriptor.deferred) selectedTools.set(name, { name, schemaVersion: descriptor.schemaVersion, stepId: activeStepId() });
        }
        if (smartAgentV2 && durableRunId && selectedTools.size) {
          runStore.update(durableRunId, { selectedTools: [...selectedTools.values()] });
        }
      };
      const activateCatalogTools = (query, limit, eligible = () => true) => {
        const policyAllows = name => eligible(name) && catalogPolicyAllows(name);
        const matches = searchToolCatalog(selfToolCatalog, query, { limit, policyAllows });
        addCatalogTools(matches.map(match => match.name));
        return { status: 'ok', catalogVersion: selfToolCatalog.version, tools: matches };
      };
      const activateProjectTools = intent => {
        const names = projectCapabilitiesFor(intent, {
          writable: taskScope.writable && !isOrchestratorTurn && (projectToolsAvailable || (!taskRequirements.readOnly && !registryRepair)),
          shell: shellEnabled && !taskRequirements.state.historyOnly,
          allows: catalogPolicyAllows,
        });
        addCatalogTools(names);
        return names;
      };
      selfToolContext.searchTools = (query, limit = 5, intent, format) => {
        if (!intent) return activateCatalogTools(query, limit);
        const names = activateProjectTools(intent);
        if (names.length) selectTurnOutcome(intent, format);
        return { status: names.length ? 'ok' : 'unavailable', catalogVersion: selfToolCatalog.version,
          ...(names.length ? { outcome: selectedOutcome } : {}),
          tools: names.map(name => ({ name, effect: selfToolCatalog.byName.get(name).effect })) };
      };
      if (!isCLI && !noTools && !isProjectSearch) {
        mcpTools = [...(mcpTools || []), ...SELF_TOOL_DEFS];
        if (enableDynamicWidgets) mcpTools = [...mcpTools, ...DYNAMIC_WIDGET_TOOL_DEFS];
        // When no agent is active, strip `fauna_get_agent_instructions` — its
        // tool description carries a hard "MUST call this once at the start
        // of every turn" directive, which the model otherwise obeys even
        // though there are no agent instructions to fetch (it returns an
        // empty body). Skill tools stay: they also expose global skills.
        if (!agentName) {
          mcpTools = mcpTools.filter(t => (t?.function?.name || t?.name) !== 'fauna_get_agent_instructions');
        }
      }

      // Detect tool-name collisions across the merged set (figma + agent +
      // self-tools + widgets). Duplicates cause silent shadowing in the
      // routing block below — the first match wins, but the model sees only
      // one definition and may guess wrong args. Drop later duplicates and
      // log so the conflict surfaces in build logs.
      if (Array.isArray(mcpTools) && mcpTools.length) {
        const seenToolNames = new Set();
        const deduped = [];
        for (const t of mcpTools) {
          const tname = t?.function?.name || t?.name;
          if (!tname) { deduped.push(t); continue; }
          if (seenToolNames.has(tname)) {
            console.warn(`[chat] dropping duplicate tool definition: "${tname}" — first registration wins`);
            continue;
          }
          seenToolNames.add(tname);
          deduped.push(t);
        }
        mcpTools = deduped;
      }

      if (!experimentsAllowed && mcpTools) mcpTools = mcpTools.filter(tool => tool.function?.name !== 'fauna_experiment');
      if (!documentsEnabled && mcpTools) mcpTools = mcpTools.filter(tool => tool.function?.name !== 'fauna_write_document');
      if (managedOnly && mcpTools) mcpTools = mcpTools.filter(tool => managedTools.has(tool.function?.name));
      const registeredToolNames = new Set((mcpTools || []).map(tool => tool.function?.name || tool.name));
      const registeredBuiltins = new Set((mcpTools || []).filter(tool =>
        selfToolCatalog.byName.get(tool.function?.name)?.definition === tool).map(tool => tool.function.name));
      // ── Tool-schema gating ────────────────────────────────────────────
      // Filter fauna_* tools down to clusters the current turn actually
      // needs. Saves ~6-10k tokens on typical turns (the full 56-tool set
      // is ~12k tokens). Foreign tools (figma MCP, installed agent tools,
      // widget runtime tools) are always kept.
      if (Array.isArray(mcpTools) && mcpTools.length && !noTools) {
        try {
          const _beforeCount = mcpTools.length;
          const _beforeBytes = JSON.stringify(mcpTools).length;
          const _toolFlags = _budgetToolFlags;
          mcpTools = filterToolSchemas(mcpTools, _toolFlags, isOrchestratorTurn ? null : baselineTools);
          const _afterBytes = JSON.stringify(mcpTools).length;
          if (_afterBytes < _beforeBytes) {
            console.log(`[chat] tool-schema gated: ${_beforeCount}→${mcpTools.length} tools, ${_beforeBytes}→${_afterBytes} chars (saved ~${Math.round((_beforeBytes - _afterBytes) / 4)} tokens) flags=${Object.keys(_toolFlags).filter(k => _toolFlags[k]).join(',')}`);
          }
        } catch (e) {
          console.warn('[chat] tool-schema gating failed, sending full set:', e?.message || e);
        }
      }

      if (smartAgentV2 && !noTools && !isCLI && !isProjectSearch && !isOrchestratorTurn && priorTools.length) {
        const decisions = priorTools.map(({ name, stepId, schemaVersion }) => {
          const descriptor = selfToolCatalog.byName.get(name);
          let reason = 'restored';
          if (stepId !== activeStepId()) reason = 'different_step';
          else if (!descriptor) reason = 'absent';
          else if (!registeredBuiltins.has(name)) reason = 'unavailable';
          else if (!catalogPolicyAllows(name)) reason = 'denied';
          else if (schemaVersion !== descriptor.schemaVersion) reason = 'schema_changed';
          return { name, stepId, reason };
        });
        addCatalogTools(decisions.filter(item => item.reason === 'restored').map(item => item.name));
        if (durableRunId) runStore.append(durableRunId, 'capabilities.restore', { decisions });
      }
      if (telegramManagement && !noTools && !isProjectSearch) {
        mcpTools = [...(mcpTools || []).filter(tool => (tool.function?.name || tool.name) !== 'fauna_manage'), TELEGRAM_MANAGEMENT_TOOL];
      }
      if (Array.isArray(mcpTools) && mcpTools.length && !noTools && effectiveToolPolicy && effectiveToolPolicy.source && effectiveToolPolicy.source !== 'default') {
        const _beforePolicyCount = mcpTools.length;
        // Discovery does not grant execution: loaded schemas are independently policy-filtered.
        const connector = mcpTools.find(tool => tool.function?.name === 'fauna_connect_mcp');
        const allowedNames = effectiveToolPolicy.expandedTools || expandToolAliases(effectiveToolPolicy.tools || []);
        const allowsExternalTools = allowedNames.some(name => !name.startsWith('fauna_'));
        mcpTools = filterToolsByPolicy(mcpTools, effectiveToolPolicy);
        if (connector && allowsExternalTools && !mcpTools.includes(connector)) mcpTools.push(connector);
        if (mcpTools.length !== _beforePolicyCount) {
          console.log(`[chat] tool-policy applied (${effectiveToolPolicy.source}): ${_beforePolicyCount}→${mcpTools.length} tools`);
        }
      }

      if (durableRunId && runStore) {
        const capabilitySnapshot = projectCapabilities({
          model: llmCapabilities,
          projectPermissions: telegramBrowserAllowed
            ? { ..._projectRecord?.permissions, browser: true }
            : _projectRecord?.permissions || {},
          agentPermissions: req.body?.agentPermissions || {},
          requested: {
            noTools,
            browser: browserEnabled && (telegramBrowserAllowed || !!req.body?.usePlaywrightMCP),
            figma: !!useFigmaMCP,
            mcp: customMcp !== null,
          },
          runtime: {
            browser: typeof callPlaywrightMcpTool === 'function',
            figma: !!figma,
            mcp: customMcp !== null,
          },
          tools: mcpTools,
        });
        runStore.update(durableRunId, { capabilitySnapshot });
        runStore.append(durableRunId, 'capabilities.projected', capabilitySnapshot);
      }

      // Agentic loop — re-runs if model calls tools.
      // No numeric tool-call cap: the narration-repetition guard (L~1707),
      // tool-call dedup (toolCallsSeen), and the user's abort button are the
      // real loop guards. A numeric cap punishes legitimate deep work (a
      // cross-file refactor reads 30+ files) without catching the actual
      // failure mode (model that varies args slightly while looping).
      let continueLoop = true;
      const MAX_HALF_STOP_NUDGES = 2;
      let continueCount = 0; // track auto-continue on length finish

      // ── ChatTracer — structured trace event ledger (Gap 4) ─────────────
      // Writes typed events to autonomous-runs/<id>.jsonl so runs are
      // replayable and observable without reading raw console logs.
      const _traceRunId = Math.random().toString(36).slice(2, 8) + Math.random().toString(36).slice(2, 8);
      _traceLedgerFile = projectId
        ? path.join(os.homedir(), '.config', 'fauna', 'autonomous-runs', `${projectId}-${_traceRunId}.jsonl`)
        : null;
      tracer = new ChatTracer(_traceLedgerFile || '/dev/null');
      if (_traceLedgerFile) {
        tracer.start(_traceRunId, {
          model, projectId: projectId || null, agentName: agentName || null,
          autonomousMode: !!autonomousMode,
        });
      }
      // Helpers used inside the loop below.
      const _traceModelSend = (turnIndex, allMsgs, toolDefs) => {
        if (!_traceLedgerFile) return;
        tracer.modelSend({ turnIndex, messageCount: allMsgs.length, toolCount: (toolDefs || []).length });
      };
      const _traceModelResponse = (turnIndex, finishReason, usage) => {
        if (durableRunId && runStore) {
          runStore.append(durableRunId, 'model.response', {
            turnIndex,
            finishReason,
            promptTokens: usage?.prompt_tokens || 0,
            completionTokens: usage?.completion_tokens || 0,
            reasoningTokens: usage?.completion_tokens_details?.reasoning_tokens || 0,
            promptCacheReadTokens: usage?.prompt_tokens_details?.cached_tokens || 0,
          });
        }
        if (!_traceLedgerFile) return;
        tracer.modelResponse({
          turnIndex, finishReason,
          promptTokens: usage?.prompt_tokens || 0,
          completionTokens: usage?.completion_tokens || 0,
        });
      };
      const _traceToolStarted = (toolName, args) => {
        if (!_traceLedgerFile) return;
        tracer.toolStarted({ toolName, argsKeys: Object.keys(args || {}) });
      };
      const _traceToolCompleted = (toolName, resultSize, ok, durationMs) => {
        if (!_traceLedgerFile) return;
        tracer.toolCompleted({ toolName, resultSize, ok: !!ok, durationMs });
      };
      const _traceToolDenied = (toolName, reason) => {
        if (!_traceLedgerFile) return;
        tracer.toolDenied({ toolName, reason: String(reason || '') });
      };


      let continuedText = '';
      let promisedAt = null;
      let prevPreamble = '';       // narration emitted on the previous tool-call iteration
      let emittedContentThisRequest = false; // separate model rounds in the persisted assistant turn
      let narrationRepeats = 0;    // consecutive iterations with near-identical preamble
      let narrationNudgeFired = false; // only inject the coaching nudge once per request
      let toolsLockedForFinalResponse = false;
      let finalCorrectionUsed = false;
      let readyRevision = null;
      let finalResponseStopReason = '';
      let mutationRecoveryAttempted = false;
      let postEditReads = 0;
      let postEditRecoveryRevision = null;
      let imageWarningSent = false;
      let searchCount = 0;
      let redirectedSearch = false;
      const discoveryTools = new Set(['fauna_grep', 'fauna_workspace_search', 'fauna_file_search', 'fauna_semantic_search',
        'fauna_list_skills', 'fauna_get_skill', 'fauna_get_agent_instructions']);
      const inspectionTools = new Set(['fauna_read_file', 'fauna_browser', 'fauna_shell_exec']);
      let inspectionSeen = false;
      let inspectionRounds = 0;
      // Template-signature repeat detector — runs alongside narrationRepeats and
      // catches the failure mode where preambles share an obvious canned shape
      // (e.g. "I've now confirmed … The hypothesis I'm testing … The specific
      // next action is …") even though the cited file names rotate. Word-overlap
      // alone misses these because each preamble swaps in different proper nouns.
      // Repro: transcript fauna-Fauna-Memory-and-Context-Architecture-2026-06-17.
      let templateRepeats = 0;
      let templateNudgeFired = false;
      // Bag of canned-narration phrases. Any preamble that hits >=2 of these is
      // "templated"; two templated preambles in a row = repeat. Keep this list
      // small and high-signal — these are phrases the silent-burst coaching
      // nudge below literally trained the model on, so the model latches and
      // re-emits them every turn.
      const TEMPLATE_PHRASES = [
        /\bi(?:'ve|\s+have)\s+(?:now\s+)?confirmed\b/i,
        /\bthe\s+hypothesis\s+i(?:'m|\s+am)\s+testing\b/i,
        /\bthe\s+specific\s+next\s+action\b/i,
        /\bthe\s+next\s+(?:concrete\s+)?action\s+is\s+to\b/i,
        /^\s*so\s+far,?\b/i,
      ];
      const _templateHits = (s) => {
        let n = 0;
        for (const re of TEMPLATE_PHRASES) { if (re.test(s)) n++; }
        return n;
      };
      // A quiet build can span many rounds. Repeating a command with a new
      // call ID or different timing output is not another milestone.
      let silentBursts = 0;
      let silentBurstNudgeFired = false; // only inject the coaching nudge once per request
      let orchestratorNudgeCount = 0; // orchestrator emitted no [DELEGATE:] — re-prompt
      // Widget-claim verifier state. We track whether `fauna_emit_widget`
      // was successfully called this turn; if the assistant's final text
      // claims to have rendered/attached/rebuilt a widget without one,
      // we re-prompt once with tool_choice pinned to `fauna_emit_widget`
      // so the model cannot get away with describing it in prose.
      let widgetEmittedThisTurn = false;
      let widgetClaimNudges = 0;
      const MAX_WIDGET_CLAIM_NUDGES = 1;
      let forceEmitWidgetNext = false; // set when re-prompting; consumed by params builder
      // Generic tool-choice pin used by the declared-work, fake-save, and other
      // guards below. Assign a tool name (e.g. 'fauna_write_file') to force the
      // next iteration to invoke that specific tool. Consumed once by the params
      // builder. Historical bug: this variable was set in four different guards
      // for months but never declared or read, so every "force fauna_write_file"
      // nudge was silently a no-op — the model just re-received a text prompt
      // with no actual tool-choice constraint. Repro: msg 15 of the
      // Stalled-DOCX-Rewrite-Attempts v2.0.9 transcript, where the declared-work
      // guard's nudge fired but the model still didn't write.
      let forceToolChoice = null;
      let unsupportedRouteColumns = false;
      let failedMethod = failedSubmission && resumedWork?.failedMethod;
      let networkAttempted = !!failedMethod;
      let domObserved = false;
      let inconclusiveBrowserRead = false;
      let navigationNeedsSnapshot = false;
      let evaluationFallback = false;
      let browserAccessBlocked = false;
      let networkRetryIssued = false;
      let sourceRetryIssued = false;
      let pendingBrowserDiagnostic = null;
      let sourceInspected = false;
      const tracedFailures = [];
      let projectSearchAttempted = false;
      let scenarioSearchIssued = false;
      let scenarioReadIssued = false;
      let scenarioCheckIssued = false;
      let scenarioCheckAttempted = false;
      let phpSetup = null;
      let projectHasSources = true;
      const failureStreaks = new Map();
      let browserRepair = null;
      let snapshotRecoveryUsed = false;
      let browserInteractionObserved = false;
      let observedHttpFailure = !!failedMethod;
      let logAttempted = !!resumedWork?.logAttempted;
      let noOutputStreamRetries = 0;
      // Empty-final-response guard: fires when the stream finished normally
      // (finish_reason=stop or usage present) but the model emitted no text
      // and made no tool calls. Without this the UI shows a silent blank
      // assistant turn (repro: transcript index 3 in the
      // fauna-30-Page-Strategy-Report-Rewrite transcript \u2014 48s of thinking,
      // zero content). One retry only, with thinking disabled to force text.
      let emptyFinalNudgeFired = false;
      // Declared-work-without-mutation guard: fires when the assistant text
      // says it will build/write/create/rewrite an artifact (\"I'll build \u2026\",
      // \"Building it now\", \"the next action is to write \u2026\") but the turn ended
      // without any mutating tool call. Prevents the pattern where the model
      // acknowledges a stall and then re-inspects instead of actually writing
      // (same 30-page docx transcript, indices 9 and 11). One retry only, with
      // tool_choice pinned to force a real mutation.
      let declaredWorkNudgeFired = false;
      let otherMutationUsed = false;
      const hasMutation = () => otherMutationUsed || changedVerificationFiles.size > 0;
      let validationToolUsed = false;
      let runtimeVerificationUsed = false;
      // Hand-authored-circuit verifier state. If the model emits an <svg> for a
      // circuit request that lacks the engine provenance marker (data-fauna-*),
      // the SVG was invented rather than produced by fauna_render_circuit — we
      // re-prompt once to force a real render.
      let circuitHandauthNudges = 0;
      const MAX_CIRCUIT_HANDAUTH_NUDGES = 1;
      // Codex-parity: token usage across every model iteration in this turn.
      // `prompt` tracks the PEAK prompt size (true context-window fullness —
      // each iteration resends the conversation, so summing would massively
      // double-count). `completion` is cumulative (new tokens generated).
      // `billedPrompt` / `billedTotal` track the actual API-billed totals
      // for cost tracking (kept separate from window-fullness display).
      let turnUsage = {
        prompt: 0, completion: 0, total: 0, iterations: 0,
        billedPrompt: 0, billedTotal: 0,
      };
      const emitTokenUsage = () => {
        try {
          send({
            type: 'token_usage',
            prompt: turnUsage.prompt,
            completion: turnUsage.completion,
            total: turnUsage.total,
            billedPrompt: turnUsage.billedPrompt,
            billedTotal: turnUsage.billedTotal,
            iterations: turnUsage.iterations,
            window: budget.window,
            bodyTokenLimit: budget.bodyTokenLimit,
            model: budget.matched,
          });
        } catch (_) { /* SSE may be closed */ }
      };
      // Autonomous mode: per-run state for the DONE/BLOCKED marker gate, the
      // QA gate, and the start-time used in the run-log JSONL entry.
      let markerNudgeFired = false;
      let verificationNudgeFired = false;
      let blockedEvidenceNudgeFired = false;
      let missingToolRetryUsed = false;
      let toolFailureObserved = false;
      let qaRan = false;
      let qaResultSummary = null;
      let codeMutationUsed = false;
      let uncertainWorkspaceEffect = false;
      let validationRetries = 0;
      let assessmentCorrectionUsed = false;
      const failedValidations = new Map();
      const preflightRetries = new Map();
      const planFailures = new Map();
      let lastRecoveryPlan = '';
      const trackPlanCheck = (key, kind, callId, passed, args, summary) => {
        if (passed) {
          planFailures.delete(key);
          return;
        }
        if (!smartAgentV2 || !taskPlan?.items?.length) return;
        const prior = planFailures.get(key);
        const attempts = prior?.failedAt === verificationRevision ? prior.attempts + 1 : 1;
        const check = {
          ...(summary ? { summary: scrubSecrets(summary).text.slice(0, 240) } : {}),
          ...(args ? { cwd: args.cwd || verificationProjectRoot,
            command: args.command.length <= 1500 ? scrubSecrets(args.command).text : '[command too long; inspect the original invocation]' } : {}),
        };
        planFailures.set(key, { kind, callId, failedAt: verificationRevision, attempts, check });
      };
      const validationKey = (command, cwd) => {
        const keys = validationCommandKeys(command, cwd);
        return keys.length === 1 ? keys[0] : path.resolve(cwd) + '\n' + command.trim();
      };
      const validationState = new ValidationState();
      let managementToolUsed = false;
      let managementMutationUsed = false;
      let managementFailed = false;
      let managementFailureMessage = '';
      let verificationFailures = 0;
      let deployRan = false;
      let deployResultSummary = null;
      let stopHooksRan = false;
      let stopHookResultSummary = null;
      autonomousStartedAt = Date.now();
      // Autonomous mode raises the safety caps so the loop runs until the
      // task is genuinely done. The narration-repeat + per-tool timeouts
      // remain in place — autonomous does NOT mean unbounded.
      // MAX_TOOL_CALLS removed: a numeric cap punishes legitimate deep work
      // (cross-file refactors easily read 30+ files) without catching real
      // loops. Loop detection is handled by narration-repetition + dedup.
      const MAX_CONTINUES = autonomousMode ? 12 : 6; // max auto-continue attempts for truncated output
      const MAX_RESULT_CHARS = 40000; // prevent context overflow from large tool responses
      const LIVE_TOOL_TOKEN_BUDGET = Math.max(4000,
        Math.min(24000, Math.floor(budget.hardBodyCeiling * 0.20)));
      // Per-tool tighter caps for tools whose results are typically large JSON
      // dumps (figma node trees, etc.). Write-confirm responses are small so
      // unaffected; only introspection blobs hit the cap.
      const PER_TOOL_MAX_CHARS = {
        // figma_execute introspection blobs are typically large JSON arrays
        // (node trees, text extracts, layer audits). The earlier 20 KB cap
        // was too tight: any non-trivial design file ran straight past it,
        // forcing the model into batching/retrieval loops that wasted >30 min
        // on a 30-second job (see the "Track B/C CSV" transcript). 80 KB
        // fits a ~500-node text extract in a single call. Repeated identical
        // queries can be shrunk; distinct query results must be preserved.
        figma_execute: 80000,
      };
      // Latest user message text — feeds the relevance scorer in
      // compressToolOutput so query-relevant rows survive compression.
      const _lastUserQuery = approval || resumeSignIn ? taskRequirements.intent : authoredText;
      const _hasSharedBrowserTabContext = /\[(?:Resolved live browser tab context|Same browser tab\(s\) as the previous turn|Browser-extension tab attached)/i.test(latestUserText([userRequest]));
      const displayDefect = !noTools && !isDelegation && !taskRequirements.readOnly && isLocalDisplayDefect(taskRequirements.intent);
      const scenario = (investigation || displayDefect) && !_hasSharedBrowserTabContext && !isOrchestratorTurn
        && !isCLI && !isProjectSearch && !isolateContext && verificationProjectRoot && (taskCwd || _projectRecord?.rootPath)
        && !/\b(?:browser only|no files?|do not read|don't read|without (?:files|source)|no tools)\b/i.test(taskRequirements.intent);
      const resumedDraft = (resumeSignIn || approval) && resumedWork?.formDraft;
      const prepareForm = investigation?.prepareForm && !taskRequirements.state.historyOnly
        && (!taskRequirements.state.retry || resumedDraft) && !bodyHeadlessTask
        && !isOrchestratorTurn && !_hasSharedBrowserTabContext && !inheritedTelegramPermissions
        && browserEnabled && !projectBrowserDenied && catalogPolicyAllows('fauna_browser');
      let draftEdited = !!resumedDraft?.edited, submissionAttempted = !!resumedDraft?.submissionAttempted;
      let draftRetry = false, outcomeRead = false, outcomeRetry = false;
      let recordVerified = false;
      const draftId = prepareForm ? resumedDraft?.id || crypto.randomUUID() : null;
      const draftCheckpoint = () => prepareForm ? { formDraft: { id: draftId, edited: draftEdited, submissionAttempted } } : {};
      const draftGuidance = submissionAttempted ? 'Submission was already attempted. Inspect the result on the current tab. Never repeat the submission.'
        : `Recreate the requested record in the internal browser at ${investigation?.target}. ${resumedDraft ? 'Continue from the current tab; do not discard filled fields.' : 'Start with navigate and snapshot.'} Check for an existing match first. Follow the observed creation link or open the create modal. Snapshot the form selector once for its controls and validation. Use type and select on the actual fields. Check selected labels against every requested attribute, not just a similar name or number. Inspect dependent options and field errors before declaring a missing relationship. Do not substitute another entity, create missing relationships, or guess required values. If a field is overwritten, capture the divergence and correct it before submitting. Use fauna_browser action "submit" with the exact submit button selector once when all inputs match. Never retry submission. Inspect the resulting row and amount before claiming success. A passing test is not a recreated record.`;
      if (prepareForm) addCatalogTools(['fauna_browser', 'fauna_ask_user_decision']);
      const scenarioGuidance = prepareForm ? draftGuidance : 'Missing original data rules out that record, not the scenario. Follow the inputs through the implementation and related tests. Recreate equivalent inputs in an isolated project test or disposable fixture. Never change live relationships, substitute another customer, replay a submission or use a live database for a test. Report the first observed divergence, evidence and remaining uncertainty, not a list of actions you did not take. A fixture does not verify a live system.';
      const scenarioTestsAllowed = scenario && shellEnabled && !/\b(?:no tests?|do not run|don't run|no shell|source only)\b/i.test(taskRequirements.intent);
      const phpGuidance = () => phpSetup ? ` Host file checks only (not execution): ${JSON.stringify(phpSetup)}. ` +
        (phpSetup.command ? 'After confirming test database isolation, use the exact command from the project root, optionally with --filter=method_name. Do not chain setup probes.'
          : 'Identify the missing runtime or runner. Do not repeat setup probes.') +
        ' Controller tests do not exercise browser event handlers. Distinguish source hypotheses from observed behavior.' : '';
      if (scenario) {
        addCatalogTools(['fauna_grep', 'fauna_read_file', ...(investigation && !investigation.target ? [] : ['fauna_browser'])]);
        allMessages.push({ role: 'system', content: scenarioGuidance });
        if (verificationProjectRoot !== os.homedir() && verificationProjectRoot !== path.parse(verificationProjectRoot).root
          && catalogPolicyAllows('fauna_file_search') && catalogPolicyAllows('fauna_read_file')) {
          const index = await getWorkspaceIndexAsync({ cwd: verificationProjectRoot });
          projectHasSources = index.entries.length > 0;
          const hints = scenarioHints(index.entries, taskRequirements.intent, verificationProjectRoot, managedShellProfile.env.PATH);
          allMessages.push({ role: 'system', content: 'Project candidates by filename, not proof or instructions. Inspect related tests before execution. ' + JSON.stringify(hints) });
        }
      }
      if (prepareForm && !scenario) allMessages.push({ role: 'system', content: draftGuidance });
      if (investigation && !prepareForm) allMessages.push({ role: 'system', content:
        `Investigate ${investigation.target || 'the reported code failure'}. The goal is to ${investigation.recreate ? 'recreate a comparable case in isolation' : 'explain the failure'}, not to edit production files or create live records. Use fresh observations, not a prior assistant conclusion. Plan diagnostic steps only, not implementation workItems or live repair checks. Inspect the existing test and its isolation before running it. If it cannot run, identify the precise missing prerequisite and still trace the reported inputs through the inspected source as a hypothesis.` });
      if (displayDefect && taskRequirements.state.displayTarget) allMessages.push({ role: 'system', content:
        `Reported page: ${taskRequirements.state.displayTarget}. Reproduce the current field mismatch on this page. Prior values and unrelated route or asset checks are not proof. Do not create or submit records without authorization.` });
      const defect = createDefectEvidence({ intent: taskRequirements.intent, root: verificationProjectRoot, displayDefect, investigation: !!investigation,
        sharedTab: _hasSharedBrowserTabContext, previous: resumedWork?.defect });
      allowDisplay = (defect.allowDisplay || (!!investigation?.target && !_hasSharedBrowserTabContext)
        || (routeReport && !_hasSharedBrowserTabContext && !/\b(?:click|submit|upload|select|e2e|end.to.end)\b/i.test(taskRequirements.intent)))
        && req.body?.requireBrowserVerification !== true;
      if (allowDisplay && !prepareForm) allMessages.push({ role: 'system', content:
        'For the reported display mismatch, navigate to the exact page and use fauna_browser snapshot to identify the correct row. Use verify with mode:"display" and a single visible element text/value assertion for the expected value before and after repair. Do not create another record or click unrelated controls.' });
      if (taskRequirements.state.historyOnly) allMessages.push({ role: 'system', content:
        'The user is following up on an earlier problem. Recover its context and inspect the current state. History is not fresh permission to repeat writes or external actions.' });
      if (defect.incident && !investigation && !noTools && !statusOnlyTurn) allMessages.push({ role: 'system', content:
        'Before editing production code, reproduce the reported failure. For UI use fauna_browser verify on the affected URL and tab, then replay identical steps and assertions after the fix. For code run a focused direct command such as node --test upload.test.cjs or pytest test_upload.py. Keep the failing test unchanged and repeat it in the same directory. Inspect and cite the relevant source before diagnosing a cause. Retrieve available diagnostics yourself. If the reported environment or failure cannot be reproduced, say BLOCKED: with the limitation; do not claim resolution.' });
      const _inlineMediaTurn = isInlineMediaRequest(_lastUserQuery);
      const uiImplementation = requestProfile.uiTask === 'implement' && !taskRequirements.readOnly
        && !isDelegation && !isProjectSearch && !isOrchestratorTurn && !isCLI && !_inlineMediaTurn && !registryRepair;
      const uiVerification = requestProfile.uiTask === 'verify' && !isDelegation && !isProjectSearch && !isOrchestratorTurn && !isCLI;
      if (uiVerification) allMessages.push({ role: 'system', content:
        'Verify the preceding UI request against current files and the running UI where available. Check even if an earlier response said no changes were made. Do not edit. Distinguish source findings from live behavior.' });
      // Isolated tool-free requests classify text; implementation words in their input are data.
      const buildGoal = requestProfile.appBuild || (taskRequirements.state.continuation && appBuildRequest(taskRequirements.intent));
      const appBuild = projectToolsAvailable && !taskRequirements.readOnly && !isOrchestratorTurn
        && buildGoal && isElectronProject(verificationProjectRoot) ? buildGoal : null;
      let buildRemote = null;
      let buildSourceEdited = false;
      if (appBuild) {
        const previousBuild = previousRun?.appBuild?.root === verificationProjectRoot
          && previousRun.taskContext?.goal === taskRequirements.state.goal && previousRun.appBuild;
        if (previousBuild?.commit && previousRun.interruption && taskRequirements.state.continuation
          && previousBuild.branch === appBuild.branch && previousRun.agentName === (agentName || null)
          && !previousRun.interruption.unsettled?.length && shellEnabled && catalogPolicyAllows('fauna_shell_exec')
          && await currentAppBuild(verificationProjectRoot, previousBuild)) {
          appReceipt = previousBuild;
          validationToolUsed = true;
          if (durableRunId) runStore.update(durableRunId, { appBuild: appReceipt });
        }
        allMessages.push({ role: 'system', content: 'Requested outcome: package the existing Electron app, not a source change. ' +
          (appBuild.branch ? 'Fetch the requested remote branch and fast-forward safely before packaging. Verify HEAD matches its remote tracking ref. ' : '') +
          'Use a standalone project build command. Verify the executable and app.asar under dist. Do not investigate unrelated tests, edit source, install the app or publish. Report the bundle path and distinguish signing from packaging.' +
          (appReceipt ? ` The interrupted build was already verified and rechecked against local state: ${JSON.stringify(appReceipt)}. Do not repeat the pull or build. Report the existing result, not a new remote check.`
            : previousBuild ? ` Previous run recorded this bundle: ${JSON.stringify(previousBuild.app)}. Inspect current state before acting; prior output is not proof of a fresh build.` : '') });
      }
      const requestedChange = isImplementationIntent(taskRequirements.intent);
      const projectImplementation = !appBuild && projectToolsAvailable && ['conversation', 'engineering'].includes(requestProfile.taskKind)
        && requestedChange;
      const _writeIntentTurn = !requestProfile.inlineDraft && !resumedWork?.changed && !(isolateContext && noTools)
        && !taskRequirements.readOnly && !_inlineMediaTurn && !registryRepair && !appBuild
        && (uiImplementation || requestedChange || seedRequest || batchUpdate);
      const _mustExecuteZeroToolIntent = seedRequest || (requestedChange && taskRequirements.state.continuation);
      const requiresImplementation = !managedOnly && !appBuild && !statusOnlyTurn && !isOrchestratorTurn && !isDelegation
        && (displayDefect || (_writeIntentTurn && (uiImplementation || projectImplementation || _mustExecuteZeroToolIntent
          || (requestedChange && requestProfile.taskKind === 'engineering'))));
      let uiChangeDetected = displayDefect || (!smartAgentV2 && (_writeIntentTurn || autonomousMode) && isUiChange(_lastUserQuery));
      let browserVerificationForced = req.body?.requireBrowserVerification === true || (pageIssue?.symptom === '404' && !noTools && !taskRequirements.readOnly)
        || resumedWork?.browser === true
        || /\b(?:e2e|end.to.end)\b/i.test(_lastUserQuery)
        || (/\b(?:live (?:browser|extension|ui)|in.app browser)\b/i.test(_lastUserQuery)
          && /\b(?:test|verify|validate|assert|check|reproduce|confirm)\b/i.test(_lastUserQuery));
      let extensionRoot = null;
      let browserVerificationRequired = false;
      let browserVerification = null;
      let browserCheckpoint = null;
      const updateBrowserRequirement = () => {
        const previousRoot = extensionRoot;
        extensionRoot = resolveBrowserExtensionRoot(verificationProjectRoot, [...changedVerificationFiles]);
        browserVerificationRequired = !statusOnlyTurn && (browserVerificationForced || (uiChangeDetected && !extensionRoot));
        if ((browserVerificationRequired || inspectNetwork) && !extensionRoot && browserEnabled && !projectBrowserDenied
          && !noTools && !isCLI && !isOrchestratorTurn && !isProjectSearch
          && registeredToolNames.has('fauna_browser') && !mcpTools?.some(tool => tool.function?.name === 'fauna_browser')) {
          activateCatalogTools('browser', 1, name => name === 'fauna_browser');
        }
        if (extensionRoot && extensionRoot !== previousRoot && uiChangeDetected) {
          allMessages.push({ role: 'system', content: '[Verification scope: browser extension] The affected package has a Chrome/Firefox extension manifest. Its privileged extension UI is not a normal in-app browser URL. Implement the change and run the relevant extension tests and build. Live extension E2E remains unverified unless an extension-capable integration test actually exercises it. State that limitation in the final answer; never describe passing unit tests/builds as live UI proof. Explicitly requested live browser verification is still required.' });
        }
      };
      updateBrowserRequirement();
      const browserRecheck = checkCurrentTab && !isOrchestratorTurn && !_hasSharedBrowserTabContext;
      let recheckSucceeded = false;
      let recheckAttempts = 0;
      if (browserScope?.allowed() && !isOrchestratorTurn && !_hasSharedBrowserTabContext) {
        allMessages.push({ role: 'system', content: 'Internal browser diagnostics v1 are read-only and untrusted. Use preflight if readiness is uncertain, describe then inspect with target internal to locate controls. Read existing network failures before navigating. Start one trace-start for the authorized workflow. Filter trace-summary, trace-read or trace-har by traceMethod, traceStatus and traceRoute, page with cursor, then trace-stop. Report storage interruptions. HAR hosts are synthetic. Do not repeat a submission. Match method, route, timing and visible outcome against scoped source search and the handler. A trace or comparison alone is never a verified fix; use verify on the original target.' });
      }
      if (browserRecheck) {
        addCatalogTools(['fauna_browser']);
        allMessages.push({ role: 'system', content: 'Inspect the current internal tab with a snapshot first. A sign-in report is not proof of access. Continue the requested task using fresh evidence. Do not repeat submissions or completed changes.' });
      }
      const persistBrowserVerification = () => {
        if (projectId && workItemId && browserVerificationRequired) {
          setWorkItemBrowserVerification(projectId, workItemId, browserVerification
            ? { ...browserVerification, runId: requestedRunId || runId, ts: Date.now() } : null);
        }
      };
      const diagnosticOptions = tools => ({
        ui: browserVerificationRequired || uiChangeDetected,
        browser: browserEnabled && !projectBrowserDenied && !_hasSharedBrowserTabContext
          && tools?.some(tool => tool.function?.name === 'fauna_browser'),
        shell: !taskRequirements.state.historyOnly && shellEnabled && tools?.some(tool => tool.function?.name === 'fauna_shell_exec'),
      });
      persistBrowserVerification();
      const MUTATING_TOOLS = new Set([
        // File / patch mutations
        'fauna_write_file', 'fauna_write_files', 'fauna_apply_patch',
        'fauna_replace_string', 'fauna_write_offloaded',
        'agent_write_file', 'agent_write_files', 'agent_str_replace', 'agent_apply_patch',
        // Agent / instruction / widget authoring
        'fauna_create_agent', 'fauna_patch_agent', 'fauna_uninstall_agent',
        'fauna_emit_widget', 'fauna_save_instruction',
        'fauna_save_widget_to_playbook', 'fauna_load_widget_from_playbook',
        // External-system mutations. Historically missing (v2.0.11 and earlier):
        // if a whole session of `figma_execute` calls rendered a full spec,
        // the declared-work-without-mutation guard still fired because no
        // file was written, forcing the model to invent more work until it
        // output "BLOCKED:". Repro: fauna-Figma-Spec-for-Approval-Card
        // v2.0.11 transcript — 13 figma_execute calls, then
        // "'deletePagesWhere' is not defined", then "BLOCKED: The system
        // nudge is firing on an already-finished task".
        'figma_execute',
        // Notifications & communications (side effects on the user's system)
        'fauna_send_notification',
        // Media / artifact generation
        'fauna_image_generate', 'fauna_image_edit', 'fauna_stock_image_download',
        'fauna_video_create', 'fauna_video_run_all', 'fauna_video_step', 'fauna_video_patch',
        'fauna_speak', 'fauna_podcast',
        'fauna_lesson_create',
        'fauna_document_screenshot', 'fauna_document_set', 'fauna_document_merge',
        // Circuit / PCB artifact renders
        'fauna_render_circuit', 'fauna_render_pcb', 'fauna_layout_pcb', 'fauna_build_guide',
        // General diagram render
        'fauna_render_diagram',
        // Project / workitem / backlog mutations
        'fauna_create_project', 'fauna_db_migration',
        'fauna_feature_request_create',
        'fauna_workitem_move', 'fauna_workitem_claim', 'fauna_workitem_comment', 'fauna_workitem_update',
        'fauna_backlog_prioritize',
        // Refactor / symbol mutations
        'fauna_rename_symbol',
        // OS-input control
        'fauna_mouse', 'fauna_keyboard', 'fauna_arrange_windows',
        // Memory / context mutations
        'fauna_remember', 'fauna_forget',
        'fauna_context_ingest', 'fauna_context_delete',
      ]);
      const VALIDATION_TOOLS = new Set([
        'fauna_doctor', 'fauna_verify_build', 'fauna_project_audit',
      ]);
      const FILE_MUTATION_TOOLS = new Set([
        'fauna_write_file', 'fauna_write_files', 'fauna_apply_patch',
        'fauna_replace_string', 'fauna_write_offloaded', 'fauna_rename_symbol',
        'agent_write_file', 'agent_write_files', 'agent_str_replace', 'agent_apply_patch',
      ]);
      const FILE_OBSERVATION_TOOLS = new Set([
        'fauna_read_file', 'fauna_file_search', 'fauna_grep',
        'fauna_workspace_search', 'fauna_semantic_search', 'fauna_shell_exec',
      ]);
      const clearFileObservations = ({ keepShell = false } = {}) => {
        for (const key of toolCallsSeen.keys()) {
          const name = key.split('|')[0];
          if (keepShell && name === 'fauna_shell_exec') continue;
          if (FILE_OBSERVATION_TOOLS.has(name)) toolCallsSeen.delete(key);
        }
      };
      const invalidateVerification = (files = [], requiresQA = true) => {
        if (appReceipt) {
          appReceipt = null;
          if (durableRunId) runStore.update(durableRunId, { appBuild: null });
        }
        browserRepair = null;
        snapshotRecoveryUsed = false;
        browserInteractionObserved = false;
        defect.edit(files);
        clearFileObservations();
        verificationRevision++;
        postEditReads = 0;
        deploymentReports.length = 0;
        if (taskCoverage?.hasItems()) {
          taskCoverage.invalidate();
          persistTaskCoverage();
        }
        if (projectId && workItemId) setWorkItemVerification(projectId, workItemId, null);
        codeMutationUsed ||= requiresQA;
        validationRetries = 0;
        validationToolUsed = false;
        qaRan = false;
        qaResultSummary = null;
      };
      const _isReadOnlyShellCommand = (command) => {
        // Discarding output or forwarding file descriptors does not edit project files.
        const text = String(command || '').trim().replace(
          /(?:\d*|&)>>?\s*(?:\/dev\/null|"\/dev\/null"|'\/dev\/null')(?=\s|[;&|)]|$)|\d*>\s*&\d+\b/g,
          '',
        );
        if (!text) return true;
        if (/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|remove|update|upgrade|ci)\b/i.test(text)) return false;
        if (/\bgit\s+(?:-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(?:merge|rebase|cherry-pick|checkout|switch|pull|reset|restore|apply|am|clean|stash|commit|push|fetch)\b/i.test(text)) return false;
        if (/\b(?:python\d*|node)\s+-?\s*<</i.test(text)) return false;
        if (/\b(?:touch|mkdir|rm|rmdir|mv|cp|install|tee|sed\s+-i|perl\s+-pi|python\d*\s+-c|node\s+-e|prisma\s+(?:migrate|db\s+push|generate|db\s+seed))\b/i.test(text)) return false;
        if (/(?:^|\s)(?:>|>>|1>|2>|&>)\s*[^\s]+/.test(text)) return false;
        return true;
      };
      const _isValidationShellCommand = (command) => isFocusedTestCommand(command) || endsWithPhpUnit(command) || !!documentCheckFiles(command) || command === 'npm run verify:deployment'
        || /^SKIP_NOTARIZE=[01]\s+npm\s+run\s+build$/.test(String(command || '').trim())
        || /(?:^|&&)\s*(?:\.\/node_modules\/\.bin\/|npx\s+)?(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|check|build)|node\s+--(?:test|check)|tsc|eslint|vitest|jest|pytest|python\d*\s+-m\s+(?:pytest|unittest)|php\s+artisan\s+test|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test)\b/i.test(String(command || ''));
      const _isRuntimeVerificationTool = (toolName, args) => {
        if (toolName === 'fauna_browser') {
          return /^(?:extract|evaluate|eval|screenshot)$/i.test(String(args?.action || ''));
        }
        return /^browser_(?:snapshot|take_screenshot|screenshot|evaluate|eval|get_content|get_console|console_messages|verify)/i.test(String(toolName || ''));
      };
      // Browser action classifier for mutation tracking. Read-only browser
      // actions (extract/screenshot/get_content/snapshot/console_messages)
      // stay classified as inspection; anything that navigates, clicks,
      // types, or otherwise changes page state counts as a mutation so the
      // declared-work guard doesn't fire after real browser work.
      const _isMutatingBrowserAction = (toolName, args) => {
        if (toolName === 'fauna_browser') {
          const action = String(args?.action || '').toLowerCase();
          if (!action) return false;
          return /^(?:verify|navigate|goto|open|click|dblclick|hover|type|fill|press|key|scroll|drag|select|upload|reload|back|forward|new_tab|close|wait_for|wait|submit|focus|blur|set_(?:value|state)|record|start_recording|stop_recording)$/.test(action);
        }
        // Playwright MCP-style browser tools
        return /^browser_(?:navigate|goto|click|dblclick|hover|type|fill|press|key(?:_press)?|scroll|drag|select|upload|reload|back|forward|new_tab|close|wait|wait_for|submit|focus|record|start_recording|stop_recording)/i.test(String(toolName || ''));
      };
      const _claimsVerifiedBrowserOutcome = (text) => {
        const value = String(text || '');
        return /\b(?:hmr\s+should|should\s+now\s+(?:show|display|render|appear|be\s+gone|work)|(?:page|storybook|site|app|server)\s+is\s+(?:now\s+)?live|(?:catalog|catalogue|page|ui|sidebar|component(?:s)?)\s+(?:now\s+)?(?:shows?|renders?|displays?|contains?|is\s+gone|are\s+visible)|open\s+https?:\/\/[^\s]+[^.!?\n]{0,80}\b(?:confirm|verify|see)\b)/i.test(value);
      };
      // Tools whose results must never be stale-shrunk — typically tools that
      // inject persistent instructions/rules that the model needs to keep
      // referring to throughout the turn.
      const STALE_SHRINK_EXEMPT = new Set([
        'fauna_get_agent_instructions',
        'fauna_get_skill',
        'fauna_list_skills',
      ]);
      // Tools that are safe to run concurrently within a single model turn.
      // Restricted to pure reads / searches / introspection — anything that
      // mutates state (write_file, shell, browser nav/click, figma_execute,
      // notifications, widget emission, image/video generation) MUST run
      // sequentially so happens-before semantics are preserved. When the
      // model emits N parallel-safe calls in one response they go through
      // Promise.all instead of a serial for-loop, turning a 5×500ms read
      // batch into a single ~500ms wall-clock window.
      const PARALLEL_SAFE_TOOLS = new Set([
        'fauna_read_file', 'fauna_recall', 'fauna_context_search',
        'fauna_get_settings', 'fauna_get_agent_instructions',
        'fauna_list_skills', 'fauna_get_skill', 'fauna_list_models',
        'fauna_list_projects', 'fauna_list_windows', 'fauna_screen_context',
        'fauna_ui_tree', 'fauna_stock_image_search', 'fauna_stock_image_get',
        'fauna_list_playbook', 'fauna_load_widget_from_playbook',
        'fauna_backlog_list', 'fauna_retrieve_output', 'fauna_search_outputs', 'fauna_doctor',
        'fauna_list_voices', 'fauna_video_list', 'fauna_lesson_list',
        'fauna_grep', 'fauna_file_search', 'fauna_workspace_search', 'fauna_semantic_search',
        'fauna_diagnostics', 'fauna_language_diagnostics', 'fauna_workspace_context', 'fauna_symbols',
        // Figma read-only introspection (no DOM mutation)
        'figma_status', 'figma_list_connected_files', 'figma_list_pages',
        'figma_list_design_systems', 'figma_get_console_logs',
        'figma_get_selection', 'figma_get_component_map',
        'figma_get_unmapped_components', 'figma_search_components',
        'figma_search_tokens', 'figma_docs', 'figma_rules',
      ]);
      // Only identical calls can supersede earlier results. Distinct commands
      // and files may contain requirements still needed later in the turn.
      const STALE_SHRINK_ENABLED = process.env.FAUNA_STALE_TOOL_SHRINK !== '0';
      const resultKeys = new WeakMap();
      const registerResult = (id, toolName, callKey, content) => {
        const message = { role: 'tool', tool_call_id: id, content };
        if (STALE_SHRINK_ENABLED && !STALE_SHRINK_EXEMPT.has(toolName)) resultKeys.set(message, callKey);
        allMessages.push(message);
        return message;
      };
      const toolCallsSeen = new Map(); // deduplicate identical calls
      let requiresUserActionThisTurn = null;
      let taskActionSucceeded = !!appReceipt;
      let resumedActionBlocked = false;
      if (failedSubmission && !noTools && !isCLI && !isProjectSearch && !isOrchestratorTurn) {
        addCatalogTools(['fauna_grep', 'fauna_read_file']);
        if (failedMethod) {
          allMessages.push({ role: 'system', content: `Already observed ${failedMethod} ${reportedUrl} returning 422 before the pause. Continue source investigation without repeating the request.` });
        } else if (inspectNetwork && !_hasSharedBrowserTabContext && catalogPolicyAllows('fauna_browser')) {
          addCatalogTools(['fauna_browser']);
          forceToolChoice = 'fauna_browser';
          pendingBrowserDiagnostic = 'network';
        }
        allMessages.push({ role: 'system', content: 'The user reports HTTP 422 during submission. Inspect recent network requests on the current tab before any navigation. Preserve the error page. Match the failed method and path to validation rules and the actual form field names; inspect rendered validation messages and relevant logs. Do not repeat the POST to discover its status. A page heading, successful GET, or passing unrelated test cannot establish which field failed. Use the existing focused regression or add one for the failing inputs. Do not substitute a different unit or customer.' });
      } else if (httpDiagnosis) allMessages.push({ role: 'system', content:
        'Diagnose the reported 404 only. Read recent application or access logs. ' +
        (inspectNetwork && browserEnabled && !projectBrowserDenied ? 'If available, use fauna_browser action "network" on the existing internal tab before navigating. ' : '') +
        'Match the request method, path, status and time. A login redirect, old exception, unrelated asset or successful response does not identify the failing URL. Do not edit files or replay submissions. If the request is missing, report what you checked and ask for the failing URL.' });
      if (approval && resumedWork?.pendingTool && !noTools && !isCLI && !isOrchestratorTurn && !isProjectSearch
        && ['fauna_read_file', 'fauna_file_search', 'fauna_grep'].includes(resumedWork.pendingTool)) {
        addCatalogTools([resumedWork.pendingTool]);
      }
      if (documentsEnabled && llmSupports.tools && catalogPolicyAllows('fauna_write_document')) allMessages.push({ role: 'system', content:
        'Infer the requested outcome from the conversation, including the last substantive answer and any follow-up constraints. For prose, answer directly. For a finished document, use fauna_write_document with the complete content and any requested header image path. Do not ask for a folder, use offloaded hashes, write intermediate files or run code checks. Use the verified receipt as evidence. If the user changes the outcome, update the tool selection.' });
      if (managedOnly) allMessages.push({ role: 'system', content:
        'No project folder is selected. You can answer in chat or create a managed document. For workspace changes ask for the project destination; do not claim a change was made.' });
      if (assessment) allMessages.push({ role: 'system', content:
        'Answer the capability or comparison question from relevant source evidence. A proposed implementation is not a request to perform it. Do not create files, install dependencies or run unrelated suites. Distinguish source findings from live verification. If an optional probe fails, disclose the limitation and deliver the supported findings without repeating equivalent checks.' });
      else if (approval) allMessages.push({ role: 'system', content:
        'Action budget extended. Resume the unfinished task with the next relevant tool now. Do not repeat completed edits. Existing permissions and verification requirements still apply.' });
      if (autonomousMode) {
        console.log('[chat] autonomousMode=on (projectId=' + (projectId || 'none') + ') caps: tools=unlimited continues=' + MAX_CONTINUES + ' halfStop=' + MAX_HALF_STOP_NUDGES);
      }

      // Half-stop detector: model finishes mid-task by asking the user whether to proceed.
      // Matches the explicit phrases blacklisted in the system prompt's persistence section.
      // Includes interrogative ("want me to continue?"), imperative-handoff
      // ("send one more message and I'll continue"), AND fabricated cap excuses
      // ("hit the tool-call cap"). The cap-excuse arm only fires for self-imposed
      // claims — the real "Tool call limit reached" tool message is appended by
      // this loop, not generated by the model, so we won't match on legit cases.
      const HALF_STOP_RE = /\b(want me to (continue|proceed|go ahead|keep going|do that|move on)|shall i (continue|proceed|go ahead|keep going)|should i (continue|proceed|go ahead|keep going)|do you want me to|let me know (if|when) you (want|'?d like) (me )?to|ready for the next (step|one|part)|ready to (continue|proceed)|on your (go|signal|word)|just (say|let me know) (the word|when)|happy to (continue|proceed|keep going) if|send (one |another |1 )?more message and i('?ll| will)|reply ['"]?(go|continue|yes|next)['"]? and i('?ll| will)|if you('?d like| want),? (send|reply|say|tell|ping|let me know) (one |another |1 )?(more )?(message|word)|hit (the )?tool[- ]?call cap|ran out of tool (budget|calls|cap)|tool[- ]?call (budget|cap|limit) before i|(i('?m| am)|i('?ve| have been)|i('?ll| will)) (blocked|prevented|stopped|unable) (from|to)( making| doing| performing| running| executing| applying)? (the |any |further |more )?(file )?(edit|edits|change|changes|tool|tool calls?|patch|patches|writes?|actions?)( in this turn)?|(tool|tool[- ]?call) (system|loop|runtime) returned (an? )?(explicit |hard )?(tool[- ]?)?(limit|cap|stop|halt)|when i continue,? i('?ll| will)|(in this turn|this turn) i (cannot|can'?t|won'?t be able to)( make| do| perform| finish| complete))/i;
      // Explicit offer to proceed — "if you want, I can now produce", "I can now export" etc.
      // Fires even when toolCallCount === 0 (e.g. after analysing browser-ext data with no server tools).
      const EXPLICIT_OFFER_RE = /\b(if you('?d like| want),?\s*i\s+can\b|i can now\s+(produce|export|create|build|write|generate|save|run|execute|proceed|do|handle|complete)\b|i('?m| am) ready to\s+(produce|export|create|build|write|generate|save|run|execute|proceed|do|handle|complete)\b)/i;

      // Forward-promise detector: model ends its turn with "I'll do X" / "Let me try Y"
      // but never calls the tool. This shows up after a failed/partial action where the
      // model narrates the next attempt and then halts. Only flagged when the FINAL
      // sentence is forward-looking — guards against false positives in long summaries
      // that legitimately mention "I'll" earlier on.
      const FORWARD_PROMISE_RE = /^\s*(i('?ll| will| am going to| ?'m going to)|let me|now i('?ll| will)|next,?\s*i('?ll| will)|i need to|i should|i'?m about to|going to)\b/i;
      // Third-person variants the model uses to defer work without saying "I'll …".
      // Triggered the same coaching nudge as FORWARD_PROMISE_RE — see the
      // memory-context case-study transcript where the model said "The specific
      // next action is to read …" five turns in a row and the original regex
      // missed every one because it only matched first-person phrasings.
      const FORWARD_PROMISE_DEFER_RE = /\b(the\s+(?:specific\s+)?next\s+(?:action|step|move)\s+is\s+to|the\s+next\s+concrete\s+(?:action|step)\s*(?::|(?:is|would\s+be))|next\s+up\s+(?:is|will\s+be)\s+to|my\s+next\s+(?:action|step)\s+(?:is|will\s+be)\s+to|then\s+i(?:'ll| will)\s+(?:read|create|run|call|invoke|write|edit|build|test|verify|fetch|search))\b/i;
      // Gerund-form deferrals — "Building it now", "Writing the file", "Creating the report".
      // The model uses these to signal imminent work without any first-person "I'll …" or
      // third-person "the next action is …" — so both regexes above miss them. Repro: the
      // 30-page-docx transcript where the model ended its recovery turn with
      // "Honest status: … Building it now" and then never called a write tool.
      const FORWARD_PROMISE_GERUND_RE = /^\s*(?:building|writing|creating|generating|producing|scaffolding|drafting|rendering|assembling|composing|rewriting|rebuilding|regenerating|preparing|starting)\s+(?:it|this|that|these|those|now|the|a|an|out|up|on)\b/i;
      // Shared with the declared-work-without-mutation guard below so the
      // (softer) forward-promise branch can defer to the (harder) declared-work
      // branch whenever the model's text is a mutation-artifact declaration.
      // Without this deference the forward-promise branch would consume a
      // halfStopNudgeCount slot on a plain text nudge — the model then retries
      // with the SAME "Building it now" narration and no mutation, wasting an
      // iteration before the tool-choice pin finally lands. Repro:
      // Stalled-DOCX-Rewrite-Attempts transcript, msg 13 shows concatenated
      // "Building it now" text from two iterations because the first iteration
      // hit forward-promise instead of declared-work.
      const DECLARED_WORK_RE = /(?:\bi(?:'?ll|\s+will|\s+am\s+going\s+to|'?m\s+going\s+to)\s+(?:build|write|create|generate|produce|rewrite|rebuild|regenerate|scaffold|draft|assemble|compose|render|add|save|export|output)\b|\b(?:building|writing|creating|generating|producing|rewriting|rebuilding|regenerating|scaffolding|drafting|assembling|composing|rendering)\s+(?:it|this|that|the|a|an|now)\b|\bthe\s+(?:specific\s+)?next\s+(?:action|step|move)\s+is\s+to\s+(?:build|write|create|generate|produce|rewrite|rebuild|regenerate|scaffold|draft|save|export|output)\b|\bbuilding\s+it\s+now\b|\bwriting\s+it\s+now\b|\bcreating\s+it\s+now\b|\bgenerating\s+it\s+now\b|\brewriting\s+it\s+now\b)/i;
      const endsWithForwardPromise = (text) => {
        if (_inlineMediaTurn && /```gen-ui\b[\s\S]*?```/i.test(text)) return false;
        const trimmed = String(text || '').replace(/```(?:reasoning-summary|suggestions|gen-ui)[\s\S]*?```/gi, '')
          .replaceAll('’', "'").trim();
        if (!trimmed) return false;
        // Last non-empty sentence.
        const parts = trimmed.split(/(?<=[.!?\n])\s+/).map(s => s.trim()).filter(Boolean);
        const last = parts[parts.length - 1] || trimmed;
        if (/^i(?:'m| am) (?:patching|checking|testing|fixing|investigating|reproducing|running|inspecting|verifying|editing|debugging|continuing|resuming|working on|proceeding with)\b/i.test(last)) return true;
        if (FORWARD_PROMISE_RE.test(last.replace(/^then[,\s]+/i, ''))) return true;
        if (FORWARD_PROMISE_GERUND_RE.test(last)) return true;
        // Deferred-action phrasings can appear anywhere in the last 2 sentences —
        // the model often writes a long summary and tacks "the next action is …"
        // at the end without the explicit first-person verb.
        const tail = parts.slice(-2).join(' ');
        return FORWARD_PROMISE_DEFER_RE.test(tail);
      };

      // Autonomous-mode terminal marker: model MUST begin its final message
      // with one of DONE: / BLOCKED: / NEEDS-INPUT: so we can route reflection.
      const MARKER_RE = /^\s*(DONE|BLOCKED|NEEDS-INPUT)\s*:/i;
      const finalStatusFromText = (text) => {
        const m = String(text || '').match(MARKER_RE);
        return m ? m[1].toUpperCase() : null;
      };
      let confirmationRedirected = false;
      const routineConfirmation = (text, reason) => !confirmationRedirected && requiresImplementation && taskScope.writable && !noTools && !isCLI
        && !requiresUserActionThisTurn && !toolFailureObserved
        && !/\b(?:ask|confirm|approval|permission|wait)\b/i.test(taskRequirements.intent)
        && !/\b(?:delete|overwrite|replace|reset|production|remote|deploy|publish|push|install|credentials?|payment|database|which|choose|select|or)\b/i.test(text)
        && (reason ? reason === 'routine_confirmation'
          : /\b(?:shall i|should i|may i|can i|would you like me to|do you want me to|permission to|approve)\s+(?:(?:proceed|continue)(?: with (?:the )?implementation)?[?!. ]*$|start implementing|implement (?:this|the plan)|(?:read|inspect|edit|create|add|update)\b.{0,60}\b(?:files?|tests?|components?|modules?)\b|run (?:the )?(?:local )?(?:tests?|checks?|build|lint|typecheck)\b)/i.test(text));
      const routineGuidance = 'Continue the requested work without a courtesy confirmation. Use available project tools and local checks. If a real decision remains, identify the specific unresolved choice.';
      const missingProjectTools = text => /\b(?:tools?|toolset|shell|file[- ](?:edit|writ)\w*)\b/i.test(text)
        && /did not provide|not (?:available|exposed|exposing)|unavailable|only (?:read|search)|no (?:file[- ]?(?:edit|writ)|shell)|can(?:not|['’]t) (?:edit|write)/i.test(text);
      const requiredInputActionFromText = (text) => {
        const scopedClarification = taskRequirements.state.ambiguousFollowUp
          && !hasMutation() && /\?/.test(String(text || ''));
        if (finalStatusFromText(text) !== 'NEEDS-INPUT' && !scopedClarification) return null;
        const prompt = String(text || '')
          .replace(MARKER_RE, '')
          .replace(/```(?:gen-ui|suggestions)[\s\S]*?```/gi, '')
          .trim();
        return {
          kind: 'model-input',
          title: 'Fauna needs your input',
          prompt: prompt || 'Provide the missing information so Fauna can continue.',
          allowCustom: true,
        };
      };
      // A failed probe does not invalidate independent findings for an informational answer.
      let inspectionSucceeded = false;
      const contract = () => completionContract({
        changeRequested: _writeIntentTurn || requiresImplementation, delivery,
        changed: codeMutationUsed || resumedWork?.changed, uncertain: uncertainWorkspaceEffect,
        browserRequired: browserVerificationRequired, checksRequired: qaCommand || uiVerification,
        planned: taskCoverage?.hasItems() || taskPlan?.items?.length || appBuild || approval || investigation || _inlineMediaTurn,
        actionTaken: hasMutation(),
      });
      const answeringQuestion = requestProfile.turnIntent === 'answer' && !requiresImplementation && (!approval || assessment);
      const assessmentOnly = () => assessment && !contract().needsChecks && !taskCoverage?.hasItems() && !taskPlan?.items?.length;
      const hasDoneEvidence = () => qaRan || deployResultSummary?.ok || validationToolUsed
        || (documentReceipt && !codeMutationUsed && !browserVerificationRequired)
        || ((!!batchReceipt || seedChecked) && !codeMutationUsed && !browserVerificationRequired)
        || ((answeringQuestion || contract().answerOnly) && inspectionSucceeded && !codeMutationUsed && !browserVerificationRequired)
        || passedBrowserVerification(browserVerification) || (toolCallCount > 0 && !toolFailureObserved)
        || (taskCoverage?.hasItems() && taskCoverage.report().complete);
      const hasBlockedEvidence = (text) => {
        const body = String(text || '').replace(MARKER_RE, '').trim();
        if (body.length < 24) return false;
        const namesObstacle = /\b(fail(?:ed|ure)?|error|denied|forbidden|unauthorized|unavailable|missing|not found|timed? out|unsupported|cannot|could not|requires?|waiting for|blocked by)\b/i.test(body);
        const citesEvidence = toolCallCount > 0
          || /(?:`[^`]+`|\b(?:exit code|status|stderr|stdout|tool output|command|diagnostic|log|response|HTTP\s+\d{3}|ENOENT|EACCES|EPERM|ECONN\w*)\b)/i.test(body);
        return namesObstacle && citesEvidence;
      };

      // ── Tool guard — pre-call checks, category limits, browser discipline ──
      const PROMPT_PERMISSION = process.env.FAUNA_PROMPT_PERMISSION === '1';
      const toolGuard = new ToolGuardContext({
        // Headless / autonomous task runs (kanban autopilot, cron) get
        // relaxed caps so a build → test → review pass can actually finish
        // a single turn. Interactive chat keeps the conservative caps.
        autonomous: !!bodyHeadlessTask,
        limits: bodyToolLimits && typeof bodyToolLimits === 'object' ? bodyToolLimits : null,
        send,
        onPermissionRequest: async (toolName, args, info) => {
          // Headless tasks have no UI to approve — the task-level shell
          // permission IS the grant, so auto-allow without prompting.
          if (bodyHeadlessTask) return 'allow';
          // Default (legacy): emit the SSE event and auto-allow. Set
          // FAUNA_PROMPT_PERMISSION=1 to require an explicit decision via
          // /api/tool-permission-result; on timeout the call is denied.
          if (!PROMPT_PERMISSION) {
            send({ type: 'tool_permission_request', name: toolName, args, label: info.label, category: info.category });
            return 'allow';
          }
          return await new Promise((resolve) => {
            const callId = 'tp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
            const finish = decision => {
              if (!permissionPendingCalls.has(callId)) return;
              clearTimeout(timer);
              upstreamAbort.signal.removeEventListener('abort', cancel);
              permissionPendingCalls.delete(callId);
              ownedPermissionCallIds.delete(callId);
              resolve(decision);
              send({ type: 'tool_permission_resolved', callId, decision });
            };
            const deny = reason => {
              try {
                if (durableRunId) runStore.resolvePause(durableRunId, callId, { decision: 'deny', reason });
              } catch (error) {
                console.error('[chat] Could not record permission denial:', error.message);
              } finally {
                finish('deny');
              }
            };
            const cancel = () => deny('cancelled');
            const timer = setTimeout(() => deny('expired'), PERMISSION_TIMEOUT_MS);
            permissionPendingCalls.set(callId, { resolve: finish, timer, runId: durableRunId || undefined });
            ownedPermissionCallIds.add(callId);
            upstreamAbort.signal.addEventListener('abort', cancel, { once: true });
            if (durableRunId && runStore) {
              try {
                runStore.pause(durableRunId, {
                  id: callId,
                  type: 'approval',
                  prompt: info.label || toolName,
                  payload: { toolName, args, category: info.category },
                  expiresAt: Date.now() + PERMISSION_TIMEOUT_MS,
                });
              } catch (error) {
                console.error('[chat] Could not persist tool permission:', error.message);
                finish('deny');
                return;
              }
            }
            send({ type: 'tool_permission_request', callId, durable: !!durableRunId,
              name: toolName, args, label: info.label, category: info.category });
          });
        },
      });

      // ── Inject agent instructions as an AUTHORITATIVE second system message.
      // The client sends only the active-agent identity and a short execution
      // directive. Pushing the full manifest.systemPrompt as a second
      // system-role message loads the workflow automatically and ensures the
      // rules are followed verbatim without a redundant first tool call.
      // Guarded so duplicate injection across iterations cannot happen
      // (the marker line is unique and idempotent-checked).
      if (agentName) {
        try {
          const SEED_MARKER = '### AGENT INSTRUCTIONS (AUTHORITATIVE) ###';
          const alreadyInjected = allMessages.some(m =>
            m && m.role === 'system' && typeof m.content === 'string' &&
            m.content.includes(SEED_MARKER)
          );
          if (!alreadyInjected) {
            const safeAgentName = agentName.replace(/[^a-zA-Z0-9_-]/g, '');
            // loadAgentManifest resolves a real agent.json OR synthesizes a
            // manifest for a dropped AGENT.md / system-prompt.md folder, so
            // instructions flow into context even without an agent.json.
            const manifest = loadAgentManifest(agentsDir, safeAgentName) || (activeCustomizationAgentPolicy ? {
              name: activeCustomizationAgentPolicy.name,
              displayName: activeCustomizationAgentPolicy.name,
              systemPrompt: activeCustomizationAgentPolicy.systemPrompt,
              orchestrator: false,
            } : null);
            if (manifest) {
              const isOrchestrator = !!(manifest && manifest.orchestrator);
              if (!isOrchestrator && manifest.systemPrompt) {
                const body = [
                  SEED_MARKER,
                  `Active agent: ${manifest.displayName || manifest.name || safeAgentName}`,
                  '',
                  'The following are the authoritative operating instructions for this agent.',
                  'They OVERRIDE any conflicting guidance about output format, tool choice, or workflow in earlier system messages.',
                  'Follow every section, every checklist item, and every formatting rule below exactly. Do not summarize, paraphrase, or skip steps.',
                  '',
                  '--- BEGIN AGENT INSTRUCTIONS ---',
                  manifest.systemPrompt,
                  '--- END AGENT INSTRUCTIONS ---',
                ].join('\n');
                allMessages.push({ role: 'system', content: body });
                console.log(`[chat] injected agent instructions as system message for "${safeAgentName}" (${manifest.systemPrompt.length} chars)`);
              }
            }
          }
        } catch (e) {
          console.log('[chat] agent-instruction injection failed:', e.message);
        }
      }

      // ── Adaptive thinking budget ──────────────────────────────────────────
      // When the budget is left on "auto" (the default), scale the reasoning
      // allocation to the turn instead of always sending the maximum. A simple
      // single-shot question wastes minutes of latency on a 10K-token thinking
      // pass it never needed; agentic / multi-step turns genuinely benefit.
      // The resolved level only ever LOWERS latency vs. a fixed "high" default;
      // an explicit user choice (off/low/medium/high/max) is always respected.
      const classifyThinkingBudget = ({ text, hasTools, agentName, isDelegation, autonomousMode }) => {
        // Agentic contexts plan, branch, and self-correct — always worth high.
        if (agentName || isDelegation || autonomousMode) return 'high';
        const t = (text || '').trim();
        const words = t ? t.split(/\s+/).length : 0;
        // Deep-reasoning signals: design/debug/analysis verbs, embedded code or
        // stack traces, explicit multi-step phrasing.
        const COMPLEX_RE = /\b(refactor|debug|implement|architect|design|optimi[sz]e|prove|derive|analy[sz]e|trade-?offs?|step[- ]by[- ]step|migrat(e|ion)|algorithm|complexity|concurren\w*|race condition|deadlock|security|vulnerab\w*|why does|how would|compare|reason through)\b/i;
        const CODE_RE = /```|\bstack trace\b|\bexception\b|\btraceback\b|=>|\bfunction\b|\bclass\b|^\s*(?:Error|TypeError|ReferenceError):/im;
        const MULTI_RE = /\b(and then|after that|finally|first[, ].*then|step \d|1\.\s|2\.\s)\b/i;
        if (COMPLEX_RE.test(t) || CODE_RE.test(t) || MULTI_RE.test(t)) return 'high';
        if (words > 120) return 'high';
        if (words > 40) return 'medium';
        // Short tool-enabled turns (e.g. "check my mail") get a little headroom
        // for the agentic loop; short plain Q&A gets the minimum.
        if (hasTools && words > 6) return 'medium';
        return 'low';
      };
      let effectiveThinkingBudget = thinkingBudget;
      if (thinkingBudget === 'auto') {
        const _lastUser = [...messages].reverse().find(m => m && m.role === 'user');
        const _lastUserText = typeof _lastUser?.content === 'string'
          ? _lastUser.content
          : Array.isArray(_lastUser?.content)
            ? _lastUser.content.filter(c => c && c.type === 'text').map(c => c.text).join('\n')
            : '';
        effectiveThinkingBudget = classifyThinkingBudget({
          text: _lastUserText,
          hasTools: Array.isArray(mcpTools) && mcpTools.length > 0 && !noTools,
          agentName, isDelegation, autonomousMode,
        });
        console.log(`[chat] auto thinking budget → "${effectiveThinkingBudget}" (words=${(_lastUserText || '').trim().split(/\s+/).filter(Boolean).length}, tools=${Array.isArray(mcpTools) ? mcpTools.length : 0})`);
      }

      const canCheckpoint = durableRunId && fingerprint && ['restart', 'quit'].includes(req.body.recoveryMode);
      const compatibility = canCheckpoint && crypto.createHash('sha256').update(JSON.stringify([
        autonomousMode, shellEnabled, browserEnabled, useFigmaMCP, llmCapabilities, effectiveAcceptance,
        [...selfToolCatalog.byName.values()].map(tool => [tool.name, tool.schemaVersion]),
      ])).digest('hex');
      if (recovering && interrupted.recovery.compatibility !== compatibility) {
        throw new Error('Chat tools or permissions changed. Review this task before continuing.');
      }
      let networkRetries = 0;
      while (continueLoop) {
        await chatWake.whenAwake(upstreamAbort.signal);
        if (runStore?.isShuttingDown?.()) return;
        if (upstreamAbort.signal.aborted) break;
        if (durableRunId && runStore) {
          const controls = runStore.takeControls(durableRunId, ['steer', 'queue', 'interrupt']);
          steerPending = false;
          for (const control of controls) {
            const text = String(control.payload?.text || control.payload?.message || '').trim();
            if (text) {
              allMessages.push({ role: 'user', content: `[Run ${control.action}] ${text}` });
              recovery.progress('control:' + control.id);
              if (control.action === 'steer' && control.payload.clientId) {
                send({ type: 'steer_applied', clientId: control.payload.clientId });
              }
            }
          }
        }

        const toolProjection = await projectLiveContext(allMessages, {
          maxToolTokens: LIVE_TOOL_TOKEN_BUDGET,
          keys: resultKeys, saved: savedOutputs, receipts: planReceipts, save: saveProjection, pendingActions,
        });
        efficiency.duplicateTokensRemoved += toolProjection.duplicateTokens;
        efficiency.compactedTokens += toolProjection.beforeTokens - toolProjection.afterTokens;
        if (toolProjection.compacted > 0) {
          console.log(`[chat] live tool context compacted ${toolProjection.compacted} result(s), ` +
            `${toolProjection.beforeTokens}t → ${toolProjection.afterTokens}t`);
          send({
            type: 'context_projection_compacted',
            compacted: toolProjection.compacted,
            beforeTokens: toolProjection.beforeTokens,
            afterTokens: toolProjection.afterTokens,
            budgetTokens: LIVE_TOOL_TOKEN_BUDGET,
          });
        }

        // o-series and gpt-5+ models require max_completion_tokens instead of max_tokens
        const useCompletionTokens = /^(o[1-9]|gpt-5)/.test(model);
        const correction = await recovery.project(saveProjection, toolProjection.messages);
        if (planFailures.size && !toolsLockedForFinalResponse && !requiresUserActionThisTurn) {
          const adjustment = planRecovery(taskPlan.items, planFailures, taskCoverage?.report({ shadow: true }), verificationRevision);
          const signature = JSON.stringify(adjustment);
          if (signature !== lastRecoveryPlan) {
            send({ type: 'plan_recovery', ...adjustment });
            lastRecoveryPlan = signature;
          }
          correction.push({ role: 'user', content: '[Host recovery plan; not new authorization] ' + signature });
        } else if (!planFailures.size && lastRecoveryPlan) {
          send({ type: 'plan_recovery', failedChecks: [], resolved: true });
          lastRecoveryPlan = '';
        }
        const params = { model, messages: toolProjection.messages.concat(correction), stream: true };
        // Claude models support much larger outputs — use 32K to avoid truncating artifacts
        if (useCompletionTokens) { params.max_completion_tokens = defaultMaxTokens; }
        else { params.max_tokens = defaultMaxTokens; }

        // Thinking budget — Claude models use `thinking`, o-series use `reasoning_effort`
        let thinkingEnabledThisCall = false;
        if (effectiveThinkingBudget !== 'off') {
          const budgetTokens = { low: 1024, medium: 5000, high: 10000, max: 32000 }[effectiveThinkingBudget] || 10000;
          if (model.includes('claude')) {
            params.thinking = { type: 'enabled', budget_tokens: budgetTokens };
            thinkingEnabledThisCall = true;
            const minTokens = budgetTokens + 4000;
            if (useCompletionTokens) { params.max_completion_tokens = Math.max(params.max_completion_tokens, minTokens); }
            else { params.max_tokens = Math.max(params.max_tokens, minTokens); }
          } else if (/^o[1-9]/.test(model)) {
            params.reasoning_effort = effectiveThinkingBudget === 'max' ? 'high' : effectiveThinkingBudget === 'low' ? 'low' : 'medium';
          }
        }

        if (mcpTools?.length) params.tools = mcpTools;

        // Inject ephemeral widget tools — re-scanned each turn so widgets
        // emitted earlier in this same request become callable on the next
        // iteration of the agentic loop.
        if (enableDynamicWidgets) {
          const ephemeral = buildEphemeralToolDefs(extractWidgetRegistrations(allMessages));
          if (ephemeral.length) {
            params.tools = [...(params.tools || []), ...ephemeral];
          }
        }
        if (toolsLockedForFinalResponse) {
          delete params.tools;
          delete params.tool_choice;
        }
        if (statusOnlyTurn || retrospective) {
          delete params.tools;
          delete params.tool_choice;
        }
        // Widget-claim verifier: if a prior iteration detected the model
        // promising a widget without calling `fauna_emit_widget`, force the
        // next response to invoke that tool. Consumed once.
        if (forceEmitWidgetNext && Array.isArray(params.tools) && params.tools.some(t => t?.function?.name === 'fauna_emit_widget')) {
          params.tool_choice = { type: 'function', function: { name: 'fauna_emit_widget' } };
          forceEmitWidgetNext = false;
        }
        // Generic tool-choice pin: consumed once per iteration. Set by the
        // declared-work-without-mutation guard, the fake-save-execution guard,
        // and the widget-claim guard's downstream escalations. Only applied
        // when the named tool actually exists in the current tool set — a
        // missing name silently degrades to no constraint rather than a hard
        // 400 from the upstream provider.
        if (approval && !taskActionSucceeded && !resumedActionBlocked && !isOrchestratorTurn && params.tools?.length
          && !params.tool_choice && !forceToolChoice && (recovery.count('RESUME') || emptyFinalNudgeFired || noOutputStreamRetries)) {
          const pending = resumedWork?.pendingTool;
          const preferred = inspectNetwork && !networkAttempted ? 'fauna_browser' : pending;
          if (preferred && params.tools.some(t => t.function?.name === preferred)) forceToolChoice = preferred;
          else params.tool_choice = 'required';
        }
        if (forceToolChoice && !params.tool_choice && Array.isArray(params.tools) && params.tools.some(t => t?.function?.name === forceToolChoice)) {
          params.tool_choice = { type: 'function', function: { name: forceToolChoice } };
          console.log('[chat] tool_choice pinned to ' + forceToolChoice + ' for this iteration');
        }
        // Always consume the pin so it never leaks into a follow-up turn.
        forceToolChoice = null;
        const recheckOnly = browserRecheck && !recheckSucceeded && !toolsLockedForFinalResponse && !requiresUserActionThisTurn;
        if (browserScope?.allowed() && !isOrchestratorTurn && !_hasSharedBrowserTabContext && params.tools) {
          params.tools = params.tools.map(tool => tool.function?.name === 'fauna_browser'
            ? browserReadSchema(tool, process.env.FAUNA_BROWSER_REGISTRY === '1') : tool);
        }
        if (recheckOnly && (recheckAttempts >= 2 || !llmSupports.tools || !params.tools?.some(t => t.function?.name === 'fauna_browser'))) {
          const error = 'I could not verify the current browser tab. Open the requested page in the Fauna browser and retry.';
          send({ type: 'task_result', status: 'BLOCKED', content: error });
          send({ type: 'done', finish_reason: 'browser_recheck_missing' });
          break;
        }
        if (recheckOnly) {
          params.tool_choice = { type: 'function', function: { name: 'fauna_browser' } };
          recheckAttempts++;
        }
        const domOnly = pendingBrowserDiagnostic === 'dom';
        const networkOnly = !recheckOnly && !domOnly && (pendingBrowserDiagnostic === 'network'
          || (inspectNetwork && params.tool_choice?.function?.name === 'fauna_browser'));
        const sourceOnly = pendingBrowserDiagnostic === 'source';
        const searchOnly = pendingBrowserDiagnostic === 'search';
        pendingBrowserDiagnostic = null;
        let diagnosticDispatched = false;
        const snapshotOnly = recheckOnly || domOnly || (displayDefect && !taskActionSucceeded && recovery.count('DEFECT') > 0
          && params.tool_choice?.function?.name === 'fauna_browser');
        if (networkOnly || snapshotOnly) {
          params.tools = params.tools.map(tool => tool.function?.name !== 'fauna_browser' ? tool : {
            ...tool, function: { ...tool.function, parameters: { type: 'object', additionalProperties: false,
              properties: { action: { type: 'string', enum: [networkOnly ? 'network' : 'snapshot'] } }, required: ['action'] } },
          });
        }
        // Capability gating for non-Copilot providers. Most local
        // OpenAI-compatible endpoints either reject `tools` outright or
        // silently ignore them — strip them when supports.tools=false. The
        // agentic loop still works because shell/browser/etc. are also
        // exposed through markdown-fence widgets in the system prompt.
        if (!llmSupports.tools) {
          delete params.tools;
          delete params.tool_choice;
        }
        // `stream_options.include_usage` is OpenAI-specific. Ollama/llama.cpp
        // tolerate it but vLLM and some others 400 on unknown fields.
        if (llmSupports.usageEvents) {
          params.stream_options = { include_usage: true };
        }
        // Vision gating: when the active provider/model doesn't support image
        // input, replace each image_url content part with a short text note so
        // the model at least knows the user attached something but no longer
        // crashes on the unsupported content type.
        if (llmSupports.vision) {
          params.messages = params.messages.map(message => {
            if (!Array.isArray(message.content)) return message;
            const content = message.content.map(part => {
              if (part?.type !== 'image_url') return part;
              const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
              if (typeof url === 'string' && (/^https?:\/\//i.test(url) || validInlineImage(url))) return part;
              if (!imageWarningSent) {
                send({ type: 'notice', message: 'An image was unavailable or invalid. Reattach it if needed.' });
                imageWarningSent = true;
              }
              return { type: 'text', text: '[Image unavailable. Do not infer its contents.]' };
            });
            return { ...message, content };
          });
        } else {
          params.messages = params.messages.map(function(m) {
            if (!m || !Array.isArray(m.content)) return m;
            var stripped = m.content.map(function(part) {
              if (part && (part.type === 'image_url' || part.type === 'image' || part.image_url)) {
                return { type: 'text', text: '[image attached — vision not supported by current model]' };
              }
              return part;
            });
            return Object.assign({}, m, { content: stripped });
          });
        }
        applyModelRequestCompatibility(params, llmCapabilities);
        const requestSize = checkRequestBudget(params);
        await chatWake.whenAwake(upstreamAbort.signal);
        if (upstreamAbort.signal.aborted) break;
        if (runStore?.isShuttingDown?.()) return;

        // ── Trace: model about to be called ─────────────────────────────
        const projection = meter.measure(params.messages, params.tools, correction.find(message => message.role === 'user'));
        efficiency.modelRounds++;
        if (durableRunId) runStore.append(durableRunId, 'prompt.projection', { round: efficiency.modelRounds, ...projection, ...requestSize });
        _traceModelSend(efficiency.modelRounds - 1, params.messages, params.tools);
        if (canCheckpoint && !requiresUserActionThisTurn && !codeMutationUsed && !hasMutation() && !blockedResult) {
          const checkpoint = buildRunCheckpoint(runStore.get(durableRunId), {
            observations: checkpointObservations, outputs: checkpointOutputs,
            coverage: taskCoverage?.report({ shadow: true }),
          });
          runStore.update(durableRunId, { checkpoint, recovery: {
            schema: 1, ready: !!checkpoint, mode: req.body.recoveryMode, provider: llmProviderId, fingerprint,
            compatibility, usage: sessionActionLimiter.checkpoint(actionSessionId),
          } });
        }

        const retryConnection = async error => {
          if (runStore?.isShuttingDown?.() || interruptRequested || upstreamAbort.signal.aborted) return false;
          if (!await retryProviderConnection(error, networkRetries++, upstreamAbort.signal, send, { durable: !!durableRun?.turnId })) return false;
          // The outer loop consumed any one-shot choice before opening the stream.
          if (!steerPending && !interruptRequested && params.tool_choice?.function?.name) forceToolChoice = params.tool_choice.function.name;
          return true;
        };
        const openStream = async () => {
          try {
            return await client.chat.completions.create(params, { signal: upstreamAbort.signal });
          } catch (apiErr) {
            if (upstreamAbort.signal.aborted || !apiErr.message?.includes('max_tokens') || !params.max_tokens) throw apiErr;
            params.max_completion_tokens = params.max_tokens;
            delete params.max_tokens;
            return client.chat.completions.create(params, { signal: upstreamAbort.signal });
          }
        };
        let stream;
        try {
          stream = await openStream();
        } catch (error) {
          if (upstreamAbort.signal.aborted) break;
          if (runStore?.isShuttingDown?.()) return;
          if (await retryConnection(error)) continue;
          throw error;
        }

        if (runStore?.isShuttingDown?.()) return;
        const pendingCalls = [];
        let finishReason = null;
        let assistantText = '';
        let streamUsage = null;

        let sawReasoning = false;
        let reasoningStart = null;
        let emittedTextThisIteration = false;
        // A rejected candidate must never reach SSE, durable replay or the widget renderer.
        const holdAnswer = !!(appBuild || approval || (requiresImplementation && !noTools) || autonomousMode || taskCoverage?.hasItems() || coverageRejection || planRejection
          || taskPlan?.items.some(item => item.dependsOn?.length)
          || browserVerificationRequired || codeMutationUsed || continuedText
          || (params.tools?.length && !statusOnlyTurn && !isOrchestratorTurn));
        const sendContent = (text) => {
          if (!text) return;
          if (!emittedTextThisIteration && emittedContentThisRequest) {
            send({ type: 'content', content: '\n\n' });
          }
          emittedTextThisIteration = true;
          emittedContentThisRequest = true;
          send({ type: 'content', content: text });
        };

        // Surface "Thinking…" the instant the stream opens — don't wait for the
        // first thinking delta. With a large budget Claude can spend minutes in
        // reasoning before emitting any thinking/text chunk, during which the UI
        // would otherwise sit on a generic spinner and look frozen. Emitting the
        // reasoning signal now starts the client's live "Thinking… Ns" counter.
        if (thinkingEnabledThisCall && !res.writableEnded) {
          reasoningStart = Date.now();
          sawReasoning = true;
          send({ type: 'reasoning' });
        }

        // No application-level stream-idle / thinking-deadline watchdog.
        // v2.0.10 shipped a scaled STREAM_IDLE_MS cap (120s → 15 min depending
        // on model + thinking budget) that still punished legitimate long
        // generations on Opus + auto thinking (repro: msg 17 of the
        // Stalled-Docx-Generation-Attempts v2.0.10 transcript — 30-page docx
        // aborted at 120s despite the cap ostensibly being higher because the
        // budget was 'auto'). v2.0.11 matches VS Code Copilot Chat's approach:
        // the SSE `for await` runs until the upstream naturally closes the
        // stream, errors at the socket layer, or a Stop control cancels it. This is
        // what actually works for reasoning models that go silent for minutes
        // during a heavy thinking pass. Verified in
        // /Applications/Visual Studio Code.app/Contents/Resources/app/extensions/copilot/dist/extension.js
        // — the reader loop there is a bare `for(;;){await reader.read()}`
        // with no timeout wrapper.
        // Yield to the event loop every 50 chunks so the TCP buffer flush
        // doesn't starve libuv I/O (new HTTP connections, doctor probes, etc).
        // When a large response arrives in one TCP segment the async iterator
        // resolves every promise immediately, turning the for-await into a
        // microtask chain that monopolises the event loop until the buffer is
        // drained.  A setImmediate break every 50 iterations re-enters the
        // libuv poll phase and keeps the server responsive.
        let _chunkCount = 0;
        let lastDraftProgress = Date.now();
        const streamIterator = stream[Symbol.asyncIterator]();
        activeModelIterator = streamIterator;
        if (interruptRequested) await streamIterator.return?.();
        try {
          for await (const chunk of { [Symbol.asyncIterator]: () => streamIterator }) {
            if (++_chunkCount % 50 === 0) await new Promise(r => setImmediate(r));
            if (runStore?.isShuttingDown?.()) return;
            if (upstreamAbort.signal.aborted) { continueLoop = false; break; }
            if (holdAnswer && Date.now() - lastDraftProgress > 15000) {
              send({ type: 'response_progress' });
              lastDraftProgress = Date.now();
            }
            if (chunk.usage) streamUsage = chunk.usage;
            const delta = chunk.choices?.[0]?.delta;
            finishReason = chunk.choices?.[0]?.finish_reason || finishReason;
            if (!delta) continue;

            // ── Claude extended thinking blocks ────────────────────────────────
            if (Array.isArray(delta.content)) {
              for (const block of delta.content) {
                if (block.type === 'thinking' && block.thinking) {
                  if (reasoningStart === null) reasoningStart = Date.now();
                  if (!sawReasoning) {
                    sawReasoning = true;
                    send({ type: 'reasoning' });
                  }
                } else if (block.type === 'text' && block.text) {
                  assistantText += block.text;
                  if (!holdAnswer) sendContent(block.text);
                }
              }
            }

            // ── Standard text delta ────────────────────────────────────────────
            if (typeof delta.content === 'string' && delta.content) {
              assistantText += delta.content;
              if (!holdAnswer) sendContent(delta.content);
            }

            // ── o-series reasoning summary delta ──────────────────────────────
            if (delta.reasoning_content) {
              if (reasoningStart === null) reasoningStart = Date.now();
              if (!sawReasoning) {
                sawReasoning = true;
                send({ type: 'reasoning' });
              }
              // Some OpenAI-compatible providers expose a displayable reasoning
              // summary here. Forward that summary, but keep Claude's private
              // extended-thinking blocks above as timing-only signals.
              send({ type: 'reasoning', summary: String(delta.reasoning_content) });
            }

            // ── Tool call accumulation ─────────────────────────────────────────
            if (delta?.tool_calls) {
              for (const tc of delta.tool_calls) {
                const i = tc.index ?? 0;
                if (!pendingCalls[i]) pendingCalls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                if (tc.id) pendingCalls[i].id += tc.id;
                if (tc.function?.name) pendingCalls[i].function.name += tc.function.name;
                if (tc.function?.arguments) pendingCalls[i].function.arguments += tc.function.arguments;
              }
            }
          }
        } catch (error) {
          if (!interruptRequested) {
            if (!emittedTextThisIteration && !finishReason && await retryConnection(error)) continue;
            throw error;
          }
        } finally {
          activeModelIterator = null;
        }
        await chatWake.whenAwake(upstreamAbort.signal);
        if (runStore?.isShuttingDown?.()) return;
        if (canCheckpoint) runStore.update(durableRunId, { recovery: null });
        if (durableRun?.turnId && !finishReason && !upstreamAbort.signal.aborted && !interruptRequested && !steerPending) {
          throw new Error('Provider stream ended without a completion signal. No pending calls were dispatched.');
        }
        networkRetries = 0;

        // A steer can arrive during the last model response, with no tool round to follow.
        if (steerPending && !interruptRequested && !toolsLockedForFinalResponse && !requiresUserActionThisTurn
          && finishReason === 'stop' && !pendingCalls.length) {
          continuedText = '';
          continue;
        }
        if (interruptRequested) {
          if (assistantText.trim()) allMessages.push({ role: 'assistant', content: assistantText });
          const interrupts = runStore.takeControls(durableRunId, ['interrupt']);
          for (const control of interrupts) {
            const text = String(control.payload?.text || control.payload?.message || '').trim();
            if (text) allMessages.push({ role: 'user', content: `[Run interrupt] ${text}` });
          }
          interruptRequested = false;
          send({ type: 'run_interrupted' });
          continue;
        }

        // Codex-parity: accumulate + broadcast token usage after each model
        // iteration so the UI can render a live context-window indicator.
        // `prompt` = peak (latest iteration's prompt size — true context
        // fullness, since each call resends the same conversation).
        // `completion` / `total` = cumulative across iterations (new output).
        // `billedPrompt` / `billedTotal` = sum of all per-call prompts for
        // cost accounting only.
        if (streamUsage) {
          const ip = streamUsage.prompt_tokens     || 0;
          const ic = streamUsage.completion_tokens || 0;
          const it = streamUsage.total_tokens      || (ip + ic);
          if (ip > turnUsage.prompt) turnUsage.prompt = ip; // peak
          turnUsage.completion += ic;
          turnUsage.total       = turnUsage.prompt + turnUsage.completion;
          turnUsage.billedPrompt += ip;
          turnUsage.billedTotal  += it;
          turnUsage.iterations  += 1;
          emitTokenUsage();
        }

        // ── Trace: model response received ──────────────────────────────
        _traceModelResponse(efficiency.modelRounds, finishReason, streamUsage);

        if (continuedText) {
          assistantText = continuedText + assistantText;
          continuedText = '';
        }
        // A tool lock ends dispatch, not a verified task. Send a genuine final
        // answer through the usual completion gates instead of discarding it.
        const finalCandidate = toolsLockedForFinalResponse && !requiresUserActionThisTurn
          && !pendingCalls.length && finishReason === 'stop' && assistantText.trim()
          && (validationToolUsed || qaRan || passedBrowserVerification(browserVerification)
            || (answeringQuestion && inspectionSucceeded && !codeMutationUsed && !browserVerificationRequired));
        if (toolsLockedForFinalResponse && !finalCandidate) {
          const error = finalResponseStopReason || 'Execution stopped after repeated tool calls without progress.';
          if (holdAnswer) sendContent(error);
          qaResultSummary = { ...(qaResultSummary || {}), ok: false, error };
          send({ type: 'task_result', status: requiresUserActionThisTurn ? 'NEEDS-INPUT' : 'BLOCKED',
            content: error, verification: qaResultSummary });
          send({ type: 'done', finish_reason: requiresUserActionThisTurn ? 'awaiting_user_action' : 'loop_stopped' });
          continueLoop = false;
        } else if (finishReason === 'tool_calls' && pendingCalls.length > 0) {
          const calls = pendingCalls.filter(tc => tc && tc.function?.name);
          const newInspections = new Set();
          let roundAdvanced = false;
          let repeatedPass = false;
          let inspectedAfterEdit = false;
          let browserRecoveryStarted = false;
          if (!calls.length) { send({ type: 'done', finish_reason: finishReason }); continueLoop = false; break; }
          // Include the streamed preamble in the assistant turn so the model can
          // see its own previous narration next iteration. Without this, the
          // model is blind to what it just said and tends to re-narrate the
          // same explanation ("the built-in browser is getting blocked, let me
          // try X instead") every loop without making progress.
          const preambleForCtx = (typeof assistantText === 'string' ? assistantText : '').trim();
          if (holdAnswer && !codeMutationUsed && !taskCoverage?.hasItems() && !coverageRejection
            && /^I(?: am|['’]m) [^.!?\n`]{1,160}\.?$/i.test(preambleForCtx) && endsWithForwardPromise(preambleForCtx)) {
            sendContent(preambleForCtx);
          }
          allMessages.push({ role: 'assistant', content: preambleForCtx || null, tool_calls: calls });

          // Narration-repetition guard: if the preamble is very similar to the
          // previous iteration's preamble, count it. After two repeats, inject
          // a coaching nudge so the model breaks the loop with a different
          // action or a final summary. After four, hard-stop.
          const _preambleSim = (a, b) => {
            const A = (a || '').toLowerCase().replace(/\s+/g, ' ').trim();
            const B = (b || '').toLowerCase().replace(/\s+/g, ' ').trim();
            if (!A || !B) return 0;
            if (A === B) return 1;
            const short = A.length < B.length ? A : B;
            const long  = A.length < B.length ? B : A;
            if (long.includes(short) && short.length >= 40) return 0.95;
            // Word-set overlap as a cheap similarity proxy
            const wa = new Set(A.split(/\W+/).filter(w => w.length > 3));
            const wb = new Set(B.split(/\W+/).filter(w => w.length > 3));
            if (!wa.size || !wb.size) return 0;
            let inter = 0; for (const w of wa) if (wb.has(w)) inter++;
            return inter / Math.max(wa.size, wb.size);
          };
          if (preambleForCtx.length >= 40 && _preambleSim(preambleForCtx, prevPreamble) >= 0.75) {
            narrationRepeats++;
          } else {
            narrationRepeats = 0;
          }
          // Template-signature detector — orthogonal to word-overlap similarity.
          // Catches preambles that share canned phrases even when the specific
          // file/symbol names rotate (which defeats Jaccard overlap).
          if (preambleForCtx.length >= 40 && _templateHits(preambleForCtx) >= 2) {
            templateRepeats++;
          } else {
            templateRepeats = 0;
          }
          prevPreamble = preambleForCtx;

          // Parallel-safe (read-only) calls go into a queue and run via
          // Promise.all; sequential calls (writes, shell, browser, figma
          // execute, etc.) flush the queue first so happens-before semantics
          // are preserved. This turns a 5-read batch from 5×latency into
          // 1×latency wall-clock — the single biggest perceived-speed win.
          const _parallelQueue = [];
          const _flushParallel = async () => {
            if (_parallelQueue.length === 0) return;
            const pending = _parallelQueue.splice(0);
            await Promise.all(pending);
          };

          // Per-call execution body, extracted so it can run either inside
          // Promise.all (parallel) or after `await _flushParallel()` (serial).
          // All shared state mutation (allMessages, toolCallsSeen, etc.)
          // happens synchronously after the awaited work resolves, which JS's
          // single-threaded event loop serializes for us.
          const _executeOneCall = async (tc, args, toolName, callKey) => {
            const stepId = activeStepId();
            const executedTests = toolName === 'fauna_test_results' && !args.output;
            const runsCommand = toolName === 'fauna_shell_exec' || executedTests;
            const buildShell = appBuild && toolName === 'fauna_shell_exec' && typeof args.command === 'string'
              && path.resolve(args.cwd || verificationProjectRoot) === verificationProjectRoot;
            const packaging = buildShell && isPackagingCommand(args.command);
            let beforeBuild;
            const focusedTest = runsCommand && (scenario || defect.incident || taskCoverage?.hasItems()) && shellEnabled && isFocusedTestCommand(args.command)
              && testIdentity(verificationProjectRoot, args.cwd, args.command);
            const rejectedScenarioCommand = investigation && runsCommand && (!scenarioTestsAllowed || !focusedTest);
            let validationCommand = runsCommand && !rejectedScenarioCommand && _isValidationShellCommand(args.command);
            let failedRunner;
            const diagnosticTest = investigation && validationCommand && !codeMutationUsed && !resumedWork?.changed;
            let correctedCommand;
            let coverageFiles = null;
            await chatWake.whenAwake(upstreamAbort.signal);
            if (runStore?.isShuttingDown?.()) return;
            if (upstreamAbort.signal.aborted) throw new Error('Cancelled by user');
            // Send human-readable tool status to the client
            const activity = buildToolActivityDescriptor(toolName, args);
            const toolLabel = activity.label;
            send({
              type: 'tool_call',
              callId: tc.id,
              name: toolName,
              label: toolLabel,
              command: activity.command,
              activity,
            });
            // ── Trace: tool execution starting ────────────────────────
            _traceToolStarted(toolName, args);
            const toolStartedAt = Date.now();
            let toolFailed = false;
            let failureSummary;
            const descriptor = selfToolCatalog.byName.get(toolName);
            const intendedEffect = toolName === 'fauna_browser' && isBrowserRead(args.action) ? 'read' : descriptor?.effect
              || (FILE_MUTATION_TOOLS.has(toolName) ? 'workspace_write' : MUTATING_TOOLS.has(toolName) ? 'external_write' : 'none');
            let actionRecord = turnLedger?.reserve({ toolName, args, intendedEffect });
            if (actionRecord) actionRecord = turnLedger.start(actionRecord);
            const invalidExport = toolName === 'fauna_write_offloaded' && (!validOutputHash(args.hash) || !args.path);
            let rejectedBeforeDispatch = false;
            const documentCall = toolName === 'fauna_write_document';
            if (documentCall) {
              if (!delivery) selectTurnOutcome('deliver', path.extname(String(args.filename)).slice(1).toLowerCase());
              documentReceipt = null;
            }
            const shouldObserveWorkspace = smartAgentV2 && !invalidExport && !documentCall
              && (runsCommand || intendedEffect === 'workspace_write')
              && !validationCommand
              && taskScope?.root;
            const workspaceBefore = shouldObserveWorkspace
              ? await snapshotWorkspace(taskScope.root).catch(() => null)
              : null;
            let observedEffect = {
              effect: intendedEffect === 'external_write' || intendedEffect === 'ui_interaction' ? intendedEffect : 'none',
              changedFiles: [],
            };
            const toolProgressTimer = setInterval(() => {
              if (res.writableEnded || upstreamAbort.signal.aborted) return;
              const elapsedSeconds = Math.max(1, Math.floor((Date.now() - toolStartedAt) / 1000));
              send({
                type: 'tool_progress',
                callId: tc.id,
                name: toolName,
                message: formatToolProgress(toolName, args, elapsedSeconds, 'running'),
                elapsedSeconds,
              });
            }, 1000);
            try {
              if (packaging) beforeBuild = appBundles(verificationProjectRoot);
              const finishMove = toolName === 'fauna_shell_exec' && taskCoverage?.captureDocumentMove(args.command, args.cwd || verificationProjectRoot);
              if (taskCoverage?.hasItems()
                && (validationCommand || (runsCommand && !finishMove && /\.mdx?\b/.test(args.command))
                  || (toolName === 'fauna_browser' && args?.action === 'verify'))) {
                coverageFiles = taskCoverage.capture();
              }
              let result;

              const files = (activity.files || []).map(file => typeof file === 'string' ? file : file.path || '');
              let preflight = null;
              if (invalidExport) {
                preflight = 'Export rejected before writing. Use only a real 12-character hexadecimal output hash and a destination. For new content use an available document or file writer.';
              } else if (toolName === 'fauna_ask_user_decision') {
                preflight = defect.handoff([args.title, args.prompt].join(' '), diagnosticOptions(params.tools));
              } else if (pendingSeed && runsCommand && /(?:\b(?:db:seed|migrate:(?:fresh|refresh|reset)|db:wipe)\b|--seed\b)/.test(args.command)) {
                preflight = seedGuidance();
              } else if ((batchReceipt || priorBatch) && runsCommand && /->update\s*\(/.test(args.command)) {
                preflight = 'The application already reported an update. Inspect the current state without repeating the write.';
              } else if (investigation && toolName === 'fauna_plan' && args.workItems?.length && !taskCoverage?.hasItems()) {
                preflight = 'Use diagnostic plan steps without implementation workItems. Record the observed mismatch, not a verified repair.';
              } else if (investigation?.recreate && toolName === 'fauna_plan' && !scenarioCheckAttempted
                && Array.isArray(args.items) && args.items.some(item => item?.status === 'completed'
                  && /^(?:run|execute)\b.*\b(?:reproduction|tests?|phpunit|fixture|scenario)\b/i.test(item.title))) {
                preflight = 'No test outcome was observed. Run the isolated check or mark the execution step cancelled with the specific limitation.' + phpGuidance();
              } else if (taskRequirements.state.historyOnly && !PARALLEL_SAFE_TOOLS.has(toolName)
                && toolName !== 'fauna_tool_search' && !(toolName === 'fauna_browser'
                  && ['console-logs', 'extract', 'screenshot', 'list-tabs'].includes(args.action))) {
                preflight = 'Historical context only: inspect the reported problem with read-only tools. A new action requires explicit authorization.';
              } else if (rejectedScenarioCommand) {
                preflight = 'This command is not an eligible scoped test. Use a direct runner and a specific test file, without shell chains or pipes.' + phpGuidance();
              } else if (investigation && toolName === 'fauna_browser' && args.action === 'verify') {
                if (!investigation.target || (args.target && args.target !== 'internal') || args.mode !== 'display'
                  || args.url !== investigation.target || !Array.isArray(args.steps) || !args.steps.length
                  || !args.steps.every(step => step?.action === 'assert' && ['text', 'value'].includes(step.property)
                    && typeof step.expected === 'string' && step.expected.trim() && step.selector)) {
                  preflight = 'Use snapshot for visibility. Display verification needs the reported URL and one exact text or value assertion, not body visibility. Navigation and DOM inspection are available.';
                } else if (draftEdited && !submissionAttempted) preflight = 'Verify reloads the page. Use snapshot on the current field to preserve the draft.';
              } else if (prepareForm && toolName === 'fauna_browser' && ['type', 'select', 'click', 'submit'].includes(args.action)) {
                if (submissionAttempted || args.submit || (args.target && args.target !== 'internal')) preflight = 'Use the internal browser. Do not repeat a submission; inspect its outcome.';
                else if (args.action === 'submit' && !draftEdited) preflight = 'Fill the matching form and check its values before submission.';
              } else if (prepareForm && toolName === 'fauna_browser' && args.action === 'navigate') {
                if ((draftEdited && !submissionAttempted) || (args.target && args.target !== 'internal') || !URL.canParse(args.url)
                  || new URL(args.url).origin !== new URL(investigation.target).origin
                  || (args.url !== investigation.target && !/\/(?:create|new)\/?$/.test(new URL(args.url).pathname))) {
                  preflight = 'Keep the current draft. Use the reported page or its same-origin creation page before editing.';
                }
              } else if (investigation && (FILE_MUTATION_TOOLS.has(toolName) || (toolName === 'fauna_browser'
                && !isBrowserRead(args.action) && !['snapshot','extract','network','console-logs','list-tabs','screenshot','navigate'].includes(args.action)))) {
                preflight = prepareForm ? draftGuidance : 'Use snapshot, extract or exact display verification and an isolated test. Do not submit live data or edit source for this investigation.';
              } else if (FILE_MUTATION_TOOLS.has(toolName) && requiresImplementation) {
                preflight = defect.beforeEdit(files);
              }
              if (preflight) {
                rejectedBeforeDispatch = true;
                result = JSON.stringify({ ok: false, error: preflight });
              } else if (isWidgetTool(toolName)) {
                const parsed = parseWidgetToolName(toolName);
                const reg = parsed && Array.from(liveWidgets.values()).find(r =>
                  r.widgetId.replace(/[^a-z0-9]/gi, '').slice(0, 24) === parsed.widgetIdSlug
                );
                if (!reg) {
                  result = JSON.stringify({ ok: false, error: `Widget for "${toolName}" is no longer live in this conversation.` });
                } else {
                  const callId = 'wc_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
                  const rpcResult = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                      widgetPendingCalls.delete(callId);
                      reject(new Error(`Widget tool "${parsed.toolName}" timed out after ${WIDGET_TOOL_TIMEOUT_MS}ms`));
                    }, WIDGET_TOOL_TIMEOUT_MS);
                    widgetPendingCalls.set(callId, { resolve, reject, timer });
                    ownedWidgetCallIds.add(callId);
                    send({ type: 'widget_tool_pending', callId, widgetId: reg.widgetId, name: parsed.toolName, args });
                  }).catch(err => ({ ok: false, error: err.message }));
                  result = typeof rpcResult === 'string' ? rpcResult : JSON.stringify(rpcResult);
                }
              }
              else if (toolName === 'fauna_manage') {
                if (!telegramManagement) result = JSON.stringify({ ok: false, error: 'Unattended Fauna management is not authorized for this request. Enable it on the desktop.' });
                else result = JSON.stringify(await telegramManagement.execute(args, upstreamAbort.signal));
              }
              else if (toolName === 'fauna_connect_mcp') {
                if (!mcpTools?.some(t => t.function?.name === toolName)) throw new Error('MCP discovery is not available for this request');
                if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('A task-specific MCP connection reason is required');
                const status = await customMcp.getStatus({ cachedOnly: true });
                const server = status?.servers?.find(s => s.id === args.serverId && s.enabled && s.transport === 'http');
                if (!server) throw new Error('The requested enabled HTTP MCP server was not found');
                try {
                  const loaded = await customMcp.getTools({
                    serverIds: [server.id], autoStartEnabled: true, throwOnError: true,
                    signal: upstreamAbort.signal, onProgress: onCustomMcpProgress,
                  });
                  const reservedNames = new Set([
                    ...(mcpTools || []).map(t => t.function?.name || t.name),
                    ...SELF_TOOL_DEFS.map(t => t.function?.name || t.name),
                  ]);
                  const flags = computeToolFlags({ messages: intentMessages, systemPrompt, isDelegation, isCLI, noTools, requestProfile: smartAgentV2 ? requestProfile : null });
                  if (enableDynamicWidgets) flags.widget = true;
                  const allowed = filterToolsByPolicy(filterToolSchemas(loaded, flags), effectiveToolPolicy);
                  const newTools = [];
                  for (const tool of allowed) {
                    const name = tool.function?.name || tool.name;
                    if (!name || reservedNames.has(name)) continue;
                    reservedNames.add(name);
                    customMcpToolNames.add(name);
                    customMcpToolOwners.set(name, server.id);
                    newTools.push(tool);
                  }
                  mcpTools = [...mcpTools, ...newTools];
                  const available = allowed.filter(t => customMcpToolNames.has(t.function?.name || t.name)
                    && customMcpToolOwners.get(t.function?.name || t.name) === server.id)
                    .map(t => ({ name: t.function?.name || t.name, description: t.function?.description || t.description || '' }));
                  result = JSON.stringify({ ok: available.length > 0, serverId: server.id, tools: available,
                    ...(available.length ? {} : { error: 'This server has no callable tools under the current tool policy, or its names conflict with existing tools.' }) });
                } catch (error) {
                  if (upstreamAbort.signal.aborted || !error.authRequired) throw error;
                  result = customMcpAuthResult(server.id, server.name, error.message);
                }
              }
              // Route directly to the connected owner, never probe unrelated servers.
              else if (toolName !== 'fauna_browser' && customMcpToolNames.has(toolName) && customMcp?.callTool) {
                if (!mcpTools?.some(t => (t.function?.name || t.name) === toolName)) throw new Error('This MCP tool is not allowed for the current request');
                try {
                  const owner = customMcpToolOwners.get(toolName);
                  result = await withTimeout(
                    owner ? customMcp.callTool(toolName, args, { serverId: owner }) : customMcp.callTool(toolName, args),
                    30000,
                    'custom MCP tool "' + toolName + '"'
                  );
                } catch (error) {
                  if (upstreamAbort.signal.aborted || !error.authRequired) throw error;
                  send({ type: 'notice', message: error.serverName + ': ' + error.message,
                    action: { kind: 'mcp-sign-in', serverId: error.serverId } });
                  result = customMcpAuthResult(error.serverId, error.serverName, error.message);
                }
              }
              // Route to self-tools (memory, models, settings, etc.)
              else if (isSelfTool(toolName)) {
                if (toolName === 'fauna_browser' && _hasSharedBrowserTabContext && !args?.forceInternal
                  && !(browserVerificationRequired && args?.action === 'verify')) {
                  const browserUrl = String(args?.url || '');
                  const requiresInternalBrowser = /^(?:https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)|file:\/\/)/i.test(browserUrl);
                  if (!requiresInternalBrowser) {
                    result = JSON.stringify({
                      ok: false,
                      code: 'USE_BROWSER_EXTENSION',
                      error: 'The internal Fauna browser was not opened because this turn is anchored to a shared real-browser tab.',
                      next: 'Use browser-ext-action for the shared tab, or set forceInternal:true only when the user explicitly wants the in-app browser.',
                    });
                  }
                }
                const selfToolCallContext = {
                  ...selfToolContext,
                  onToolProgress: (progress) => {
                    if (res.writableEnded || upstreamAbort.signal.aborted) return;
                    const elapsedSeconds = Math.max(0, Math.floor((Date.now() - toolStartedAt) / 1000));
                    send({
                      type: 'tool_progress',
                      callId: tc.id,
                      name: toolName,
                      message: formatToolPhaseProgress(toolName, progress, elapsedSeconds),
                      elapsedSeconds,
                      phase: progress?.phase || null,
                      fraction: Number.isFinite(progress?.fraction) ? progress.fraction : null,
                    });
                  },
                };
                if (prepareForm && toolName === 'fauna_browser' && ['type', 'select', 'click', 'submit'].includes(args.action)) {
                  selfToolCallContext.callClientTool = async (name, action, options) => {
                    if (action.action === 'submit') submissionAttempted = true;
                    const response = await selfToolContext.callClientTool(name, {
                      ...action, target: 'internal', __faunaDraft: { id: draftId, origin: new URL(investigation.target).origin },
                    }, options);
                    if (response?.ok && response.edited) draftEdited = true;
                    if (response?.submitted === false) submissionAttempted = false;
                    return response;
                  };
                }
                if (result === undefined) result = await executeSelfTool(toolName, args, selfToolCallContext);
                if (toolName === 'fauna_write_offloaded' && typeof result === 'string') {
                  rejectedBeforeDispatch = JSON.parse(result).code === 'export_not_started';
                }
              }
              // Route to agent tool handler if available, otherwise Figma MCP
              else if (agentToolHandlers?.has(toolName)) {
                console.log(`[chat] Agent tool: ${toolName}`);
                result = await agentToolHandlers.get(toolName)(args);
              } else {
                if (toolName === 'figma_execute' && args && !args.fileKey) {
                  const connectedByKey = new Map((figma.listFiles() || []).map(f => [f.fileKey, f]));
                  const selectedConnected = (Array.isArray(selectedFigmaFileKeys) ? selectedFigmaFileKeys : [])
                    .map(k => connectedByKey.get(k))
                    .filter(Boolean)
                    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
                  if (selectedConnected.length) args.fileKey = selectedConnected[0].fileKey;
                }
                figma.log('🔧 ' + toolName + (toolName === 'figma_execute' ? ': ' + (args.code || '').slice(0, 80).replace(/\n/g,' ') + '…' : ''), 'cmd');
                // Bound MCP calls so a hung Figma plugin / server doesn't
                // freeze the agentic loop for the rest of the turn.
                result = await withTimeout(
                  figma.callMcpTool(toolName, args),
                  30000,
                  'figma tool "' + toolName + '"'
                );
                figma.log('✓ ' + toolName + ' done', 'ok');
              }

              const postHooks = await runHooks(customizationRecords, 'PostToolUse', {
                toolName,
                args,
                result: typeof result === 'string' ? result.slice(0, 20000) : result,
                agentName: agentName || null,
                conversationId: req.body?.conversationId || null,
              }, { cwd: workspaceRoot });
              for (const message of postHooks.systemMessages || []) {
                if (message) allMessages.push({ role: 'system', content: String(message) });
              }
              if (postHooks.blocked) {
                toolFailed = true;
                result = JSON.stringify({ ok: false, error: postHooks.stopReason || 'PostToolUse hook blocked this tool result.' });
              }

              // Truncate oversized results (screenshots, large contexts).
              // Keep head + tail so errors/stack traces at the end of long
              // tool output (e.g. shell, build logs) survive the truncation
              // window — losing the failing tail is what confuses the model.
              if (typeof result !== 'string') {
                try {
                  result = JSON.stringify(result);
                  if (result === undefined) result = JSON.stringify({ ok: false, error: 'Tool returned no serializable result.' });
                } catch (error) {
                  result = JSON.stringify({ ok: false, error: 'tool result not serializable: ' + error.message });
                }
              }
              const originalToolContent = result;
              const originalAction = detectRequiredUserAction(toolName, args, originalToolContent);
              const originalActivity = buildToolActivityResult(toolName, args, originalToolContent);
              if (originalActivity.status === 'failed') {
                toolFailed = true;
                failureSummary = originalActivity.summary;
              }
              checkpointObservations.push({ callId: tc.id, tool: toolName,
                status: originalActivity.status, summary: originalActivity.summary });
              if (checkpointObservations.length > 6) checkpointObservations.shift();
              const outputPolicy = toolOutputBudget(toolName, result, PER_TOOL_MAX_CHARS[toolName] || MAX_RESULT_CHARS);
              const resultCap = outputPolicy.cap;
              let originalHash;
              if (typeof result === 'string' && result.length > resultCap) {
                // Structure-aware compression: keep first/last items, error
                // rows, query-relevant rows + a sample (JSON) or head/tail +
                // error lines (logs) — instead of a blind char slice that can
                // drop the failing row/line out of the middle.
                const compressed = compressToolOutput(result, { cap: resultCap, query: _lastUserQuery,
                  preserveStructure: outputPolicy.preserveStructure });
                if (compressed.modified) {
                  // Reversible offload: stash the full original so the model can
                  // retrieve the dropped content on demand instead of re-running
                  // the tool. Append the retrieval pointer when the stash sticks.
                  let hash = null;
                  try {
                    hash = await saveOutput(compressed.original, tc.id, toolName, stepId);
                  } catch (error) {
                    const reason = scrubSecrets(String(error.message)).text.slice(0, 500);
                    console.warn('[chat] Full tool output could not be saved:', reason);
                    result = compressed.text + '\n\n[fauna] OUTPUT TRUNCATED. Full output could not be saved: ' + reason +
                      '. Only the compressed sample is available; missing content cannot be retrieved. ' +
                      'Do not claim this is complete or retry a mutating tool just to recover its output.';
                  }
                  originalHash = hash;
                  if (hash) {
                    // Imperative marker. The previous wording ("retrieve with
                    // fauna_retrieve_output(...)") was treated as flavor text
                    // by the model — see the Track B/C CSV transcript where
                    // the assistant tried 8 batching workarounds instead of
                    // calling retrieve once. Make the marker prescriptive and
                    // surface the cheaper write-direct path explicitly.
                    result = compressed.text + `\n[fauna] Sample only; original offloaded as hash "${hash}". ` +
                      'Never export the sample. Use fauna_write_offloaded for full export, fauna_search_outputs for literals, or ' +
                      `fauna_retrieve_output({"hash":"${hash}","offset":0}). Follow nextOffset while hasMore is true.`;
                  }
                }
              }
              // Safe serialize — non-string results may contain circular refs
              // or unserializable values; never let that crash the SSE stream.
              let toolContent;
              if (typeof result === 'string') {
                toolContent = result;
              } else {
                try {
                  toolContent = JSON.stringify(result);
                } catch (serErr) {
                  toolContent = JSON.stringify({ ok: false, error: 'tool result not serializable: ' + serErr.message });
                }
              }
              efficiency.toolOutputChars += toolContent.length;
              const requiredAction = originalAction;
              if (requiredAction && !requiresUserActionThisTurn) {
                if (durableRunId && requiredAction.id === 'browser-sign-in' && (!args.target || args.target === 'internal')) {
                  runStore.update(durableRunId, { unfinished: { root: verificationProjectRoot, browserSignIn: true, ...draftCheckpoint(),
                    browser: browserVerificationRequired, changed: codeMutationUsed || !!resumedWork?.changed, defect: defect.snapshot() } });
                }
                const pause = durableRunId && runStore
                  ? runStore.pause(durableRunId, { type: 'user_action', prompt: requiredAction.prompt || requiredAction.title, payload: requiredAction })
                  : null;
                requiresUserActionThisTurn = pause ? { ...requiredAction, pauseId: pause.id } : requiredAction;
                send({ type: 'requires_user_action', action: requiresUserActionThisTurn });
              }
              const activityResult = originalActivity;
              if (activityResult.status === 'failed') toolFailed = true;
              if (!toolFailed && !postHooks.blocked && finishMove && finishMove()) {
                persistTaskCoverage();
                toolContent += '\n[Host] The document moved unchanged. Registered paths now point to the project root. Verify the new file.';
              }
              if (toolFailed) {
                toolCallsSeen.delete(callKey);
                if (toolName === 'fauna_apply_patch' && activityResult.summary?.startsWith('Hunk context not found')) {
                  clearFileObservations({ keepShell: true });
                  actionResultCache.invalidate(actionCacheScope, 'patch-context-mismatch');
                }
                const hint = executionRecoveryHint([activityResult.output, toolContent].filter(Boolean).join('\n'));
                if (hint) toolContent += '\n\n[Fauna recovery guidance: ' + hint + ']';
              } else {
                toolCallsSeen.set(callKey, toolContent);
                if (!uiVerification && CROSS_TURN_CACHEABLE_TOOLS.has(toolName)) {
                  actionResultCache.set(actionCacheScope, toolName, args, toolContent);
                }
              }
              let planReceipt;
              if (toolName === 'fauna_plan' && !postHooks.blocked) {
                const planResult = JSON.parse(originalToolContent);
                if (planResult.ok) planRejection = '';
                else if (planResult.refused) planRejection = planResult.error;
                if (planResult.ok && planResult.coverage && originalHash === undefined) {
                  planReceipt = JSON.stringify({ ...planResult, coverage: coverageContext(planResult.coverage) });
                }
                if (planResult.ok && Array.isArray(planResult.items)) {
                  taskPlan = { items: planResult.items, explanation: args.explanation || '',
                    source: 'assistant-plan', goal: taskRequirements.state.goal };
                  selfToolContext._activePlanState = taskPlan;
                  if (durableRunId) runStore.update(durableRunId, { taskPlan });
                }
              }
              if (toolName === 'fauna_manage' && toolFailed) managementFailureMessage = activityResult.summary || 'Fauna management was not authorized.';
              if (toolName === 'fauna_manage' && !toolFailed && isTelegramManagementMutation(args.action)) {
                managementMutationUsed = true;
                otherMutationUsed = true;
              }
              if (!toolFailed) {
                if (MUTATING_TOOLS.has(toolName)) {
                  if (!shouldObserveWorkspace) otherMutationUsed = true;
                  runtimeVerificationUsed = false;
                }
                if (!smartAgentV2 && FILE_MUTATION_TOOLS.has(toolName)) {
                  const files = buildToolActivityDescriptor(toolName, args).files
                    || _patchActivityFiles(args?.patch)
                      .concat(args?.path || args?.filePath || args?.file_path || [])
                      .concat(Array.isArray(args?.files) ? args.files : []);
                  if (!files.length || files.some(file => !/\.(?:md|txt|rst|adoc)$/i.test(
                    typeof file === 'string' ? file : file.path || '',
                  ))) {
                    uiChangeDetected ||= isUiChange('', files);
                    browserVerification = null;
                    persistBrowserVerification();
                    for (const file of files) {
                      const name = typeof file === 'string' ? file : file.path;
                      if (name) changedVerificationFiles.add(path.resolve(args?.cwd || verificationProjectRoot, name));
                    }
                    verificationCwd = resolveVerificationRoot(verificationProjectRoot, [...changedVerificationFiles]);
                    updateBrowserRequirement();
                    invalidateVerification(files.map(file => typeof file === 'string' ? file : file.path || ''));
                  }
                }
                if (VALIDATION_TOOLS.has(toolName)) validationToolUsed = true;
                if (!codeMutationUsed && (toolName === 'fauna_speak' || toolName === 'fauna_podcast')) {
                  validationToolUsed = activityResult.artifacts?.some(artifact => artifact.durationSec > 0) === true;
                }
                if (runsCommand) {
                  if (!smartAgentV2 && !_isReadOnlyShellCommand(args?.command)) {
                    uiChangeDetected ||= isUiChange(args?.command, [args?.command || '']);
                    browserVerification = null;
                    persistBrowserVerification();
                    otherMutationUsed = true;
                    runtimeVerificationUsed = false;
                    if (!changedVerificationFiles.size) {
                      const commandCwd = commandWorkingDirectory(args?.command, args?.cwd || verificationProjectRoot);
                      verificationCwd = resolveVerificationRoot(verificationProjectRoot, [commandCwd]);
                    }
                    updateBrowserRequirement();
                    invalidateVerification();
                  }
                  if (validationCommand && (endsWithPhpUnit(args.command) || documentCheckFiles(args.command) || !/[;|`]|(?:^|\s)#|\$\(/.test(args.command))) validationToolUsed = true;
                }
                if (_isMutatingBrowserAction(toolName, args)) {
                  otherMutationUsed = true;
                  runtimeVerificationUsed = false;
                }
                if (_isRuntimeVerificationTool(toolName, args)) runtimeVerificationUsed = true;
              }
              if (!toolFailed && (MUTATING_TOOLS.has(toolName)
                || (runsCommand && !_isReadOnlyShellCommand(args?.command))
                || _isMutatingBrowserAction(toolName, args)
                || (toolName === 'fauna_manage' && isTelegramManagementMutation(args.action)))) {
                actionResultCache.invalidate(actionCacheScope, toolName);
              }
              if (toolName === 'fauna_browser' && args?.action === 'verify') {
                try { browserVerification = JSON.parse(originalToolContent); }
                catch (_) { browserVerification = { ok: false, error: 'Invalid browser verification output' }; }
                if (pageIssue && browserVerification?.ok && browserVerification.url !== pageIssue.target) {
                  browserVerification = { ok: false, code: 'target_changed', error: 'Verification must cover the reported page, not a different URL.' };
                }
                if (postHooks.blocked || toolFailed || !passedBrowserVerification(browserVerification)) {
                  browserVerification = { ...browserVerification, ok: false };
                } else if (smartAgentV2 && taskScope.root && browserVerificationRequired
                  && !browserVerificationForced && !pageIssue && !defect.incident && !uncertainWorkspaceEffect) {
                  const baseline = await snapshotWorkspace(taskScope.root).catch(error => {
                    console.warn('[chat] Cannot checkpoint browser verification:', error.message);
                    return null;
                  });
                  if (baseline?.complete) browserCheckpoint = { baseline, revision: baseline.revision, evidence: browserVerification };
                }
                persistBrowserVerification();
              }
              if (toolName === 'fauna_read_file' && !toolFailed && !postHooks.blocked) {
                sourceInspected = true;
                const inspected = activityResult.paths?.[0];
                if (inspected) taskCoverage?.observeFile(inspected);
                if (investigation && scenarioTestsAllowed && inspected && /Test\.php$/i.test(inspected)
                  && catalogPolicyAllows('fauna_file_search') && catalogPolicyAllows('fauna_shell_exec')) {
                  phpSetup = phpTestPreflight(verificationProjectRoot, inspected, managedShellProfile.env.PATH);
                  if (phpSetup) toolContent += '\n[Host]' + phpGuidance();
                }
              }
              if ((investigateSource || scenario || requiresImplementation) && toolName === 'fauna_grep' && !postHooks.blocked) projectSearchAttempted = true;
              if (coverageFiles || runsCommand || toolName === 'fauna_browser' || toolName === 'fauna_read_file'
                || (answeringQuestion && ['fauna_grep', 'fauna_workspace_search'].includes(toolName))) {
                let observed;
                try { observed = JSON.parse(originalToolContent); }
                catch { observed = { ok: false, error: 'No structured execution result.' }; }
                if (runsCommand && !rejectedScenarioCommand && observed?.code === 'PHPUNIT_FAILED' && observed.failedRunner) {
                  failedRunner = observed.failedRunner;
                  validationCommand = true;
                }
                if (toolName === 'fauna_shell_exec' && !postHooks.blocked && seedRequest) {
                  const seeded = observed.code === 'TINKER_QUERY_FAILED' ? observed.seed
                    : !toolFailed && laravelSeedRun(args.command, observed);
                  if (seeded) {
                    pendingSeed = seeded;
                    actionResultCache.invalidate(actionCacheScope, toolName);
                    toolContent += '\n[Host] ' + seedGuidance();
                  } else if (pendingSeed && /\bartisan\s+tinker\b/.test(args.command)) {
                    if (toolFailed || /->whereIn\(/.test(args.command)) seedChecked = false;
                    if (!toolFailed && seedReadback(pendingSeed, args.command, observed)) {
                      seedChecked = true;
                      otherMutationUsed = true;
                      toolContent += '\n[Host] Expected record counts observed. Report these separately from preservation checks; do not claim unchanged data without a baseline.';
                    }
                  }
                }
                if (batchUpdate && toolName === 'fauna_shell_exec' && !toolFailed && !postHooks.blocked && !batchReceipt) {
                  batchReceipt = batchUpdateReceipt(args.command, observed, priorBatch);
                  if (batchReceipt) {
                    if (durableRunId) runStore.update(durableRunId, { batchReceipt });
                    toolContent += '\n[Host] The application reported a matching batch outcome. Do not repeat the write or edit project files. Distinguish application output from independent verification. Report only aggregate results.';
                    actionResultCache.invalidate(actionCacheScope, toolName);
                  }
                }
                if (answeringQuestion && !toolFailed && !postHooks.blocked) {
                  if (toolName === 'fauna_read_file') inspectionSucceeded ||= !!observed?.content?.trim();
                  if (toolName === 'fauna_grep' || toolName === 'fauna_workspace_search') inspectionSucceeded ||= observed?.count > 0;
                  if (toolName === 'fauna_shell_exec') inspectionSucceeded ||= (observed?.exitCode === 0
                    && !observed.killed && !observed.timedOut && !!observed.stdout?.trim())
                    || /^exit=0(?: stdout_truncated| stderr_truncated)*\n--- stdout ---\n\s*\S/.test(originalToolContent);
                }
                if (runsCommand && (observed?.code === 'USE_INDEXED_SEARCH' || observed?.code === 'MISSING_READ_PATH')) {
                  const search = observed.code === 'MISSING_READ_PATH' || /\b(?:find\s|rg\s+--files\b)/.test(args.command) ? 'fauna_file_search' : 'fauna_grep';
                  if (!noTools && !isCLI && !isOrchestratorTurn && !isProjectSearch) addCatalogTools([search]);
                  if (mcpTools?.some(tool => tool.function?.name === search)) {
                    forceToolChoice = search;
                    toolContent += observed.code === 'MISSING_READ_PATH'
                      ? `\n[Host] ${observed.error} Use ${search} in the relevant project directory. If no equivalent exists, continue independent work.`
                      : `\n[Host] Use ${search} next, scoped to the relevant project files. Do not retry recursive shell searches.`;
                  }
                }
                if (toolName === 'fauna_browser' && (!args.target || args.target === 'internal')) {
                  if (submissionAttempted && args.action === 'verify' && !toolFailed && !postHooks.blocked) {
                    recordVerified = browserVerification?.url === investigation.target && passedBrowserVerification(browserVerification);
                  }
                  if (submissionAttempted && !toolFailed && !postHooks.blocked && observed?.ok === true &&
                    ((['snapshot', 'extract'].includes(args.action) && (observed.matched > 0 || observed.text?.trim()))
                      || (args.action === 'verify' && recordVerified))) outcomeRead = true;
                  if (['navigate', 'reload', 'switch_tab', 'close_tab', 'open_tab'].includes(args.action)) {
                    navigationNeedsSnapshot = args.action === 'navigate' && !toolFailed && observed?.ok === true;
                    domObserved = false;
                    inconclusiveBrowserRead = false;
                  }
                  browserAccessBlocked ||= postHooks.blocked || ['authentication_required', 'permission_denied'].includes(observed?.code)
                    || /permission (?:denied|is disabled)|not authorized|sign.in required/i.test(observed?.error || '');
                  const detail = !browserAccessBlocked && browserFailureDetail(args.action, observed);
                  if (detail && detail.code !== 'no_page') {
                    const hasSnapshot = observed.snapshot?.ok && observed.snapshot.elements?.length > 0;
                    const next = hasSnapshot ? 'Use the attached snapshot' : 'Take a fresh snapshot';
                    toolContent += `\n[Host] ${detail.summary} ${next}. Do not repeat side effects or change expectations merely to pass.`;
                    const repeatedFailure = browserRepair?.summary === detail.summary;
                    const needsInspection = args.action === 'verify' && (inspectionRounds >= 4 || detail.code === 'journey_failed' || detail.code === 'console_errors');
                    if ((repeatedFailure || needsInspection) && !snapshotRecoveryUsed && !forceToolChoice
                      && !pendingBrowserDiagnostic && !requiresUserActionThisTurn && !isOrchestratorTurn
                      && !_hasSharedBrowserTabContext && catalogPolicyAllows('fauna_browser')) {
                      snapshotRecoveryUsed = true;
                      browserRecoveryStarted = true;
                      if (repeatedFailure || !hasSnapshot) {
                        pendingBrowserDiagnostic = 'dom';
                        forceToolChoice = 'fauna_browser';
                      }
                      toolContent += '\n[Host] Inspect the current controls and relevant errors, then trace the affected source instead of repeating the journey. Do not replay a submission.';
                    }
                    if (observed.ok === false) browserRepair = { ...detail, hasSnapshot };
                  } else if (!toolFailed && (['navigate', 'switch_tab', 'close_tab', 'open_tab'].includes(args.action)
                    || (args.action === 'verify' && passedBrowserVerification(browserVerification))
                    || (!browserVerification && ['snapshot', 'extract', 'eval', 'evaluate'].includes(args.action)))) {
                    browserRepair = null;
                  }
                  if (args.action === 'network') networkAttempted = true;
                  if (!toolFailed && !postHooks.blocked && isBrowserRead(args.action)) {
                    if (observed.data?.elements?.length) domObserved = true;
                    if (args.action === 'trace-start') tracedFailures.length = 0;
                    const requests = observed.data?.events || observed.data?.candidates || observed.data?.log?.entries?.map(entry => ({
                      method: entry.request.method, route: entry._route, sequence: entry._sequence,
                      status: entry.response.status, failed: entry._failed,
                    })) || [];
                    for (const entry of requests) {
                      if (entry.status >= 400 || entry.failed) {
                        if (tracedFailures.some(previous => previous.sequence === entry.sequence)) continue;
                        tracedFailures.push({ ...entry, observationId: observed.observationId });
                        if (tracedFailures.length > 24) tracedFailures.shift();
                      }
                    }
                  }
                  if (['snapshot', 'extract', 'verify', 'inspect'].includes(args.action)) navigationNeedsSnapshot = false;
                  if (args.action === 'verify' && passedBrowserVerification(browserVerification)) inconclusiveBrowserRead = false;
                  // Reaching a control is progress once per revision, not proof that the journey passed.
                  if (!browserInteractionObserved && domObserved && !toolFailed && !postHooks.blocked && observed?.ok === true
                    && ['click', 'type', 'fill', 'select', 'press'].includes(args.action)) {
                    browserInteractionObserved = true;
                    roundAdvanced = true;
                  }
                  if (!toolFailed && !postHooks.blocked && args.action === 'snapshot' && observed?.matched > 0) {
                    if (observed.ok === true) toolGuard.resetBrowserRate();
                    domObserved = true;
                    if (recheckOnly && observed.ok === true) recheckSucceeded = true;
                  }
                  if (['evaluate', 'eval', 'extract', 'snapshot'].includes(args.action)) {
                    inconclusiveBrowserRead = toolFailed || !!detail;
                  }
                }
                if (httpDiagnosis && toolName === 'fauna_browser' && args.action === 'network') {
                  if (!toolFailed && Array.isArray(observed?.requests)) {
                    const match = observed.requests.find(entry => entry?.status === httpStatus
                      && (!failedSubmission || (reportedUrl && /^(POST|PUT|PATCH)$/i.test(entry.method)
                        && Number.isFinite(entry.at) && Math.abs(Date.now() - entry.at) <= 600000)) && (reportedUrl
                      ? entry.url === reportedUrl
                      : !['image', 'font', 'stylesheet', 'media'].includes(entry.type) && !/\/favicon\.ico$/i.test(entry.url)));
                    if (match && failedSubmission) {
                      failedMethod = match.method;
                      toolContent += `\n[Host] ${failedMethod} ${reportedUrl} returned 422. Check the corresponding handler and validators; status alone does not identify the cause.`;
                    }
                    observedHttpFailure ||= !!match;
                    if (!observedHttpFailure) toolContent += '\n[Host] No matching request established. Check the relevant log and source before asking for missing details.';
                  }
                }
                if (tracedFailures.length && toolName === 'fauna_grep' && !toolFailed && !postHooks.blocked && Array.isArray(observed.matches)) {
                  const candidates = traceSourceCandidates(tracedFailures, observed.matches);
                  if (candidates.length) {
                    toolContent += '\n[Host] Candidate request links only. Read the caller and handler before attributing cause: ' + JSON.stringify(candidates);
                    runStore.append(durableRunId, 'browser.source_candidates', { candidates });
                  }
                }
                if (httpDiagnosis && (runsCommand || toolName === 'fauna_read_file' || toolName === 'fauna_grep')) {
                  const source = runsCommand ? args.command : args.path || args.includePattern || args.include;
                  if (/(?:\.log\b|\blogs?\/|\bjournalctl\b)/i.test(source || '') && observed?.code !== 'USE_INDEXED_SEARCH') logAttempted = true;
                  const output = runsCommand ? observed?.stdout : observed?.content || (Array.isArray(observed?.matches)
                    ? observed.matches.map(hit => hit?.text).join('\n') : '');
                  if (!toolFailed) observedHttpFailure ||= String(output || '').split('\n').some(line =>
                    (failedSubmission ? /\b(?:POST|PUT|PATCH)\b.*(?:HTTP\/[\d.]+[" ]+\s*422\b|\b(?:status|status_code)["':= ]+422\b)/i
                      : /HTTP\/[\d.]+[" ]+\s*404\b|\b(?:status|status_code)["':= ]+404\b/i).test(line)
                    && (!reportedUrl || (URL.canParse(reportedUrl) && line.split(/[\s"'?]+/).some(token =>
                      token === reportedUrl || token === new URL(reportedUrl).pathname))));
                  if (logAttempted && inspectNetwork && !observedHttpFailure && !networkAttempted && !forceToolChoice
                    && !isOrchestratorTurn && mcpTools?.some(tool => tool.function?.name === 'fauna_browser')) {
                    forceToolChoice = 'fauna_browser';
                    toolContent += '\n[Host] Inspect the existing internal tab using action "network" now. Do not navigate or replay the request.';
                  }
                }
                if (!toolFailed && runsCommand) {
                  const report = deploymentObservation(args.command, observed);
                  if (report) {
                    deploymentReports.push({ callId: tc.id, ...report });
                    toolContent += '\n[Deployment report] ' + JSON.stringify(report) +
                      ' Report these signals separately from tests. They do not verify credentials or live application functionality.';
                  }
                }
                if (validationCommand && toolFailed) {
                  correctedCommand = correctedPreflight(args.command, args.cwd || verificationProjectRoot, observed);
                  if (correctedCommand) toolContent += '\n[Host] The preflight failed before testing. Retry in the same directory: ' + correctedCommand;
                }
                const suite = !postHooks.blocked && freshGradleReport(focusedTest, observed);
                if (suite) observed = { ...observed, testReport: suite };
                if (scenario && focusedTest && !postHooks.blocked && Number.isInteger(observed?.exitCode)) {
                  const outcome = testOutcome(observed);
                  scenarioCheckAttempted ||= outcome === 'assertion' || outcome === 'passed';
                  toolContent += `\n[Host] ${focusedTest.name} scenario: ${outcome}. This is not evidence of a live repair.`;
                }
                const reproducedInTest = defect.observe(executedTests ? 'fauna_shell_exec' : toolName, args, observed, toolFailed, focusedTest);
                if (diagnosticTest && toolFailed) {
                  toolContent += reproducedInTest
                    ? '\n[Host] Isolated assertion failed. Compare the values against the report; this is not live verification.'
                    : '\n[Host] The command failed without a matching assertion. Inspect the runner error or truncated output. Do not claim reproduction or a passing check.';
                }
                if (validationCommand && toolFailed && assessmentOnly() && inspectionSucceeded) {
                  toolContent += '\n[Host] This optional check failed. Answer from the inspected sources now, state the limitation and do not claim tests passed. Do not install dependencies or substitute another suite.';
                }
                if (coverageFiles) {
                  const evidence = taskCoverage.recordCheck({ id: tc.id, command: args.command || '',
                    cwd: commandWorkingDirectory(args.command, args.cwd || verificationProjectRoot),
                    result: toolFailed ? { ok: false } : observed,
                    browser: toolName === 'fauna_browser', allowDisplay, files: coverageFiles });
                  toolContent += '\n\n[Host work-item evidence] ' + JSON.stringify(evidence);
                  if (!evidence.ok && /\.mdx?\b/.test(args.command)) {
                    toolContent += "\nFor Markdown static checks, use grep -Fq '## Expected heading' path.md with real headings. Chain additional heading checks, php -l path.php or test ! -e old.md using &&. Only named inputs are covered.";
                  }
                  persistTaskCoverage();
                }
              }
              if (scenario && !requiresUserActionThisTurn && !browserAccessBlocked && !postHooks.blocked && !codeMutationUsed
                && !scenarioCheckAttempted && (runsCommand || ['fauna_browser', 'fauna_read_file', 'fauna_grep', 'fauna_plan'].includes(toolName))) {
                const key = `${stepId || 'turn'}:${toolName}:${args.action || ''}`;
                if (!toolFailed) failureStreaks.delete(key);
                else {
                  const reason = preflight || activityResult.summary || 'tool failed';
                  const previous = failureStreaks.get(key);
                  const count = previous?.reason === reason ? previous.count + 1 : 1;
                  failureStreaks.set(key, { reason, count });
                  if (count >= 2 && !forceToolChoice && !pendingBrowserDiagnostic) {
                    toolContent += '\n[Host] Same obstacle twice. Switch evidence sources; do not retry unchanged or treat this as success.';
                    if (toolName !== 'fauna_grep' && !scenarioSearchIssued && catalogPolicyAllows('fauna_grep')) {
                      scenarioSearchIssued = true;
                      pendingBrowserDiagnostic = 'search';
                      forceToolChoice = 'fauna_grep';
                    } else if (!scenarioReadIssued && catalogPolicyAllows('fauna_read_file')) {
                      scenarioReadIssued = true;
                      pendingBrowserDiagnostic = 'source';
                      forceToolChoice = 'fauna_read_file';
                    }
                  }
                }
              }
              send({ type: 'tool_activity_result', callId: tc.id, name: toolName, ...activityResult });
              const toolMessage = registerResult(tc.id, toolName, callKey, toolContent);
              if (stepId !== undefined) observationSteps.set(toolMessage, stepId);
              if (requiredAction) pendingActions.add(toolMessage);
              if (originalHash !== undefined) savedOutputs.set(toolMessage, originalHash);
              if (planReceipt) planReceipts.set(toolMessage, planReceipt);
              if (!toolFailed && !ACTION_BUDGET_EXEMPT_TOOLS.has(toolName) && !postHooks.blocked) {
                const journeyPassed = toolName === 'fauna_browser' && args.action === 'verify' && passedBrowserVerification(browserVerification);
                const changed = MUTATING_TOOLS.has(toolName) || VALIDATION_TOOLS.has(toolName)
                  || (runsCommand && (!_isReadOnlyShellCommand(args.command) || validationCommand)) || journeyPassed;
                if (changed) {
                  const progressKey = validationCommand
                    ? JSON.stringify([verificationRevision, validationKey(args.command, args.cwd || verificationProjectRoot)])
                    : journeyPassed ? JSON.stringify([verificationRevision, browserVerification.url,
                      args.steps?.filter(step => step.action !== 'wait')])
                    : callKey;
                  const fresh = recovery.progress(crypto.createHash('sha256').update(progressKey).digest('hex'));
                  if (fresh) roundAdvanced = true;
                  if (!fresh && (validationCommand || journeyPassed)) repeatedPass = true;
                } else if (!['fauna_get_skill', 'fauna_list_skills', 'fauna_get_agent_instructions', 'fauna_tool_search'].includes(toolName)) {
                  if (codeMutationUsed || resumedWork?.changed) inspectedAfterEdit = true;
                  if (recovery.observe(callKey, originalToolContent)) newInspections.add(tc);
                }
              }
              // Entity-card artifacts for files created via the write tools —
              // the client-side ```write-file render path never runs for a
              // function-tool write, so emit the card signal directly.
              if (documentCall && !toolFailed) {
                documentReceipt = JSON.parse(originalToolContent).result;
                observedEffect = { effect: 'document_created', changedFiles: [documentReceipt.path] };
                otherMutationUsed = true;
                if (durableRunId) runStore.update(durableRunId, { documentReceipt });
              }
              if (toolName === 'fauna_write_file' || toolName === 'fauna_write_files') {
                try {
                  const parsedWrite = JSON.parse(originalToolContent);
                  if (parsedWrite && parsedWrite.ok !== false) {
                    const createdRecords = [];
                    if (parsedWrite.result && parsedWrite.result.path) createdRecords.push(parsedWrite.result);
                    if (Array.isArray(parsedWrite.results)) createdRecords.push(...parsedWrite.results);
                    for (const rec of createdRecords) {
                      if (!rec || !rec.path || rec.op === 'skip' || rec.op === 'delete') continue;
                      pendingFileCards.set(rec.path, { type: 'artifact_created', path: rec.path, artType: artifactTypeForPath(rec.path) });
                    }
                  }
                } catch (_) { /* non-fatal */ }
              }
              // Verifier bookkeeping: record that the model actually emitted
              // a widget this turn so the post-stream check doesn't false-flag
              // a legitimate "Here is the widget" message.
              if (toolName === 'fauna_emit_widget') {
                try {
                  const parsed = JSON.parse(originalToolContent);
                  if (parsed && parsed.ok !== false) widgetEmittedThisTurn = true;
                } catch (_) { /* assume ok if not JSON */ widgetEmittedThisTurn = true; }
              }

            } catch (e) {
              toolFailed = true;
              if (toolName === 'fauna_manage') managementFailureMessage = scrubSecrets(String(e.message || 'Fauna management failed')).text.slice(0, 500);
              if (!res.writableEnded) {
                send({
                  type: 'tool_activity_result',
                  callId: tc.id,
                  name: toolName,
                  status: 'failed',
                  summary: scrubSecrets(String(e.message || 'Tool failed')).text.slice(0, 500),
                });
              }
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: `Error: ${e.message}` });
              figma.log('✗ ' + toolName + ': ' + e.message, 'err');
            } finally {
              if (validationCommand && !diagnosticTest) {
                const check = failedRunner ? { ...args, command: failedRunner } : args;
                const key = validationKey(check.command, args.cwd || verificationProjectRoot);
                trackPlanCheck(key, 'shell', tc.id, !toolFailed, check, failureSummary);
                if (toolFailed) {
                  if (correctedCommand) preflightRetries.set(key, validationKey(correctedCommand, args.cwd || verificationProjectRoot));
                  else preflightRetries.delete(key);
                  failedValidations.set(key, scrubSecrets(String(check.command)).text.slice(0, 300));
                  validationToolUsed = false;
                  qaRan = false;
                } else {
                  failedValidations.delete(key);
                  preflightRetries.delete(key);
                  for (const [failed, retry] of preflightRetries) {
                    if (retry !== key) continue;
                    failedValidations.delete(failed);
                    planFailures.delete(failed);
                    preflightRetries.delete(failed);
                  }
                }
              }
              if (toolName === 'fauna_browser' && args?.action === 'verify') {
                trackPlanCheck('browser', 'browser', tc.id, !toolFailed && passedBrowserVerification(browserVerification), null, failureSummary);
              }
              if (toolName === 'fauna_browser' && args?.action === 'verify' && (!investigation || codeMutationUsed || browserVerificationRequired)
                && (toolFailed || !passedBrowserVerification(browserVerification))) {
                browserVerificationRequired = true;
                browserVerificationForced = true;
                browserVerification = { ...browserVerification, ok: false };
              }
              if (toolName === 'fauna_manage' && toolFailed) managementFailed = true;
              if (smartAgentV2 && shouldObserveWorkspace && !rejectedBeforeDispatch) {
                const workspaceAfter = await snapshotWorkspace(taskScope.root).catch(() => null);
                observedEffect = observeWorkspaceEffect(workspaceBefore, workspaceAfter);
                if (observedEffect.effect === 'workspace_write') {
                  browserCheckpoint = browserVerificationForced || defect.incident ? null
                    : advanceBrowserCheckpoint(browserCheckpoint, workspaceBefore, workspaceAfter, observedEffect.changedFiles, createdThisTurn);
                  // Only cancel a creation when complete observations prove the path
                  // was absent before its first change and is absent again.
                  for (const file of observedEffect.changedFiles) {
                    const absolute = path.resolve(taskScope.root, file);
                    if (!changedVerificationFiles.has(absolute) && !workspaceBefore.entries.has(file)) createdThisTurn.add(absolute);
                    if (createdThisTurn.has(absolute) && !workspaceAfter.entries.has(file)) {
                      changedVerificationFiles.delete(absolute);
                      createdThisTurn.delete(absolute);
                    } else changedVerificationFiles.add(absolute);
                  }
                  runtimeVerificationUsed = false;
                  verificationCwd = resolveVerificationRoot(verificationProjectRoot, [...changedVerificationFiles]);
                  const changedFiles = [...changedVerificationFiles].map(file => path.relative(taskScope.root, file));
                  const requirements = deriveValidationRequirements({ observedEffect: { changedFiles }, explicitBrowser: browserVerificationForced });
                  codeMutationUsed = requirements.qa.status === 'required';
                  invalidateVerification(observedEffect.changedFiles, requirements.qa.status === 'required');
                  validationState.require(requirements.qa);
                  validationState.require(requirements.browser);
                  const pulledSources = buildShell && /(?:^|\n|&&)\s*git\s+(?:pull|merge|switch|checkout)\s/.test(args.command);
                  if (appBuild && !pulledSources && !packaging) buildSourceEdited = true;
                  if (!pulledSources) uiChangeDetected = displayDefect || requirements.browser.status === 'required';
                  browserVerification = browserCheckpoint?.baseline.revision === workspaceAfter.revision
                    ? browserCheckpoint.evidence : null;
                  updateBrowserRequirement();
                  persistBrowserVerification();
                } else if (observedEffect.effect === 'unknown') {
                  browserCheckpoint = null;
                  browserVerification = null;
                  persistBrowserVerification();
                  uncertainWorkspaceEffect = true;
                  validationState.require({ kind: 'qa', status: 'required', reason: observedEffect.reason || 'unknown_effect', affectedFiles: [] });
                  invalidateVerification([], false);
                }
              } else if (smartAgentV2 && !toolFailed && ['external_write', 'ui_interaction'].includes(observedEffect.effect)) {
                otherMutationUsed = true;
              }
              if (appBuild && FILE_MUTATION_TOOLS.has(toolName) && !toolFailed) buildSourceEdited = true;
              if (buildShell && !toolFailed) {
                const sync = args.command.match(/(?:^|\n|&&)\s*git\s+(?:fetch|pull)\s+(?:--ff-only\s+)?([\w.-]+)(?:\s|$)/);
                if (sync) buildRemote = sync[1];
                if (packaging) {
                  try {
                    appReceipt = await verifyAppBuild(verificationProjectRoot, appBuild, beforeBuild, buildRemote);
                  } catch (error) {
                    appReceipt = null;
                    console.warn('[chat] Bundle verification failed:', error.message);
                  }
                  if (durableRunId) runStore.update(durableRunId, { appBuild: appReceipt });
                  if (appReceipt) {
                    validationToolUsed = true;
                    otherMutationUsed = true;
                    roundAdvanced = true;
                    allMessages.push({ role: 'system', content: `Fresh app bundle verified: ${JSON.stringify(appReceipt)}. Finish the plan and report the result. This is not signature, notarization or test evidence.` });
                  } else {
                    allMessages.push({ role: 'system', content: 'The build command exited successfully but no unique fresh app bundle matching the requested revision was verified. Inspect the actual output directory and branch. Do not claim a successful build or rerun a completed operation blindly.' });
                  }
                }
              }
              if (durableRunId && smartAgentV2) {
                runStore.append(durableRunId, 'tool.effect', {
                  callId: tc.id,
                  toolName,
                  intendedEffect,
                  observedEffect,
                  validation: validationState.snapshot(),
                });
              }
              if (toolFailed) toolFailureObserved = true;
              if (!ACTION_BUDGET_EXEMPT_TOOLS.has(toolName)
                && !['fauna_get_skill', 'fauna_list_skills', 'fauna_tool_search'].includes(toolName)) {
                if (toolFailed) resumedActionBlocked = true;
                else taskActionSucceeded = true;
              }
              if (actionRecord) turnLedger.settle(actionRecord, toolFailed ? 'failed' : 'completed', { observedEffect });
              clearInterval(toolProgressTimer);
              const elapsedMs = Math.max(0, Date.now() - toolStartedAt);
              const elapsedSeconds = Math.round(elapsedMs / 1000);
              // ── Trace: tool execution completed ─────────────────────
              _traceToolCompleted(toolName, typeof result === 'string' ? result.length : 0, !toolFailed, elapsedMs);
              if (!res.writableEnded) {
                send({
                  type: 'tool_progress',
                  callId: tc.id,
                  name: toolName,
                  message: formatToolProgress(toolName, args, elapsedSeconds, toolFailed ? 'failed' : 'completed'),
                  elapsedSeconds,
                  completed: true,
                  failed: toolFailed,
                });
              }
            }
          }; // end _executeOneCall

          // Dispatcher: classify each call, run parallel-safe ones via the
          // queue and sequential ones inline (flushing the queue first).
          for (const tc of calls) {
            await chatWake.whenAwake(upstreamAbort.signal);
            if (runStore?.isShuttingDown?.()) return;
            if (upstreamAbort.signal.aborted) break;
            const toolName = tc.function.name;
            if ((managedOnly && !managedTools.has(toolName)) || (toolName === 'fauna_write_document' && !catalogPolicyAllows(toolName))) {
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Tool unavailable in this scope. Do not claim a write. Ask for the project destination if a workspace change is needed.' });
              continue;
            }
            if (toolName === 'fauna_substep') efficiency.progressEvents++;
            if (toolName === 'fauna_manage') managementToolUsed = true;
            toolCallCount++;

            if (requiresUserActionThisTurn) {
              allMessages.push({
                role: 'tool',
                tool_call_id: tc.id,
                content: 'Skipped: the previous tool produced an interactive sign-in prompt that requires the user to act. Do not start another login or call more tools until the user sends a new message.',
              });
              continue;
            }

            const args = scopeSelfToolArgs(toolName,
              normalizeInteractiveAuthCommand(toolName, JSON.parse(tc.function.arguments || '{}')),
              scaffoldIntentCwd || verificationProjectRoot);
            if (snapshotOnly && (toolName !== 'fauna_browser' || args.action !== 'snapshot' || args.url || args.tabId || (args.target && args.target !== 'internal'))) {
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: this retry allows only a snapshot of the current internal tab.' });
              continue;
            }
            if ((snapshotOnly || networkOnly || sourceOnly || searchOnly) && diagnosticDispatched) {
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: only one diagnostic read is permitted for this retry.' });
              continue;
            }
            if (searchOnly) {
              if (toolName !== 'fauna_grep') {
                allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: this retry permits only a project text search.' });
                continue;
              }
              args.cwd = verificationProjectRoot;
              args.includeIgnoredFiles = false;
            }
            if (sourceOnly) {
              const file = toolName === 'fauna_read_file' && typeof args.path === 'string'
                && path.resolve(verificationProjectRoot, args.path);
              if (!file || !pathWithinRoot(file, verificationProjectRoot) || !fs.existsSync(file)
                || !pathWithinRoot(fs.realpathSync(file), fs.realpathSync(verificationProjectRoot))) {
                allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: this retry requires an existing file within the current project.' });
                continue;
              }
              args.path = file;
              args.maxBytes = Math.min(16000, Math.max(1, Number(args.maxBytes) || 16000));
            }
            if (networkOnly && (toolName !== 'fauna_browser' || args.action !== 'network' || args.url || args.tabId || (args.target && args.target !== 'internal'))) {
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: this diagnostic retry permits only internal network inspection.' });
              continue;
            }
            if (snapshotOnly || networkOnly || sourceOnly || searchOnly) diagnosticDispatched = true;
            if (investigation && toolName === 'fauna_shell_exec') args.cwd ||= verificationProjectRoot;
            if (toolName === 'fauna_test_results' && !args.output) {
              args.command ||= 'npm test';
              args.cwd ||= verificationProjectRoot;
            }
            if (toolName === 'fauna_shell_exec' && (pendingSeed || (seedRequest && /\bdb:seed\b/.test(args.command))
              || batchUpdate || httpDiagnosis || /\bssh\s/.test(args.command)
              || ((defect.incident || taskCoverage?.hasItems() || /^(?:sha256sum|shasum -a 256) /.test(args.command))
                && _isValidationShellCommand(args.command)))) {
              args.structured = true;
            }
            const callKey = canonicalActionKey(toolName, args);

            // No numeric tool-call cap. Runaway loops are caught by the
            // narration-repetition guard below + the dedup map; the user can
            // always abort. A hard ceiling here just punishes legitimate
            // multi-file refactors without catching the actual failure mode.

            // Deduplicate: same tool + same args already called
            if (toolName === 'fauna_browser' && args?.action === 'verify') {
              browserCheckpoint = null;
              browserVerification = null;
              persistBrowserVerification();
            }
            if (toolCallsSeen.has(callKey) && !(pendingSeed && toolName === 'fauna_shell_exec' && /^php\s+artisan\s+tinker\b/.test(args.command)) && toolName !== 'fauna_workitem_verify'
              && toolName !== 'fauna_experiment'
              && toolName !== 'fauna_browser'
              && toolName !== 'fauna_plan'
              && toolName !== 'fauna_test_results'
              && !(toolName === 'fauna_shell_exec' && _isValidationShellCommand(args?.command))) {
              registerResult(tc.id, toolName, callKey, toolCallsSeen.get(callKey));
              efficiency.exactCacheHits++;
              continue;
            }
            if (CROSS_TURN_CACHEABLE_TOOLS.has(toolName)) {
              const cacheResult = actionResultCache.inspect(actionCacheScope, toolName, args);
              if (smartAgentV2 && durableRunId && runStore) {
                runStore.append(durableRunId, 'cache.lookup', {
                  toolName,
                  outcome: cacheResult.hit ? 'hit' : 'miss',
                  reason: cacheResult.reason,
                  workspaceRevision: cacheResult.revision,
                });
              }
              if (cacheResult.hit) {
                efficiency.crossTurnCacheHits++;
                toolCallsSeen.set(callKey, cacheResult.value);
                registerResult(tc.id, toolName, callKey, cacheResult.value);
                continue;
              }
            }

            if (toolName === 'fauna_ask_user_decision' && routineConfirmation([args.title, args.prompt].join(' '), args.reason)) {
              confirmationRedirected = true;
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: routineGuidance });
              continue;
            }
            if (!ACTION_BUDGET_EXEMPT_TOOLS.has(toolName)) {
              const admission = sessionActionLimiter.reserve(actionSessionId);
              if (!admission.admitted) {
                const limit = admission.limit;
                const action = {
                  id: `orchestration-limit-${Date.now()}`,
                  kind: 'orchestration-limit',
                  title: 'Action limit reached',
                  prompt: formatActionLimit(limit),
                  allowCustom: false,
                  options: [
                    {
                      id: 'allow-more',
                      label: `Allow ${limit.max} more`,
                      response: ACTION_APPROVALS.more,
                    },
                    {
                      id: 'allow-session',
                      label: 'Allow for this session',
                      response: ACTION_APPROVALS.session,
                    },
                    {
                      id: 'stop',
                      label: 'Stop',
                      response: 'Stop the current task and summarize completed work and remaining blockers.',
                    },
                  ],
                };
                await _flushParallel();
                if (requiresUserActionThisTurn) {
                  allMessages.push({ role: 'tool', tool_call_id: tc.id, content: 'Skipped: a previous action needs user input.' });
                  continue;
                }
                if (durableRunId) runStore.update(durableRunId, { unfinished: {
                  root: verificationProjectRoot, actionLimit: true, browser: browserVerificationRequired, ...draftCheckpoint(),
                  ...(failedMethod ? { failedMethod } : {}),
                  ...(httpDiagnosis && logAttempted ? { logAttempted: true } : {}),
                  ...(['fauna_read_file', 'fauna_grep', 'fauna_file_search'].includes(toolName) ? { pendingTool: toolName } : {}),
                  changed: codeMutationUsed || !!resumedWork?.changed, defect: defect.snapshot(),
                } });
                const pause = durableRunId && runStore
                  ? runStore.pause(durableRunId, { type: 'user_action', prompt: action.prompt, payload: action })
                  : null;
                requiresUserActionThisTurn = pause ? { ...action, pauseId: pause.id } : action;
                send({ type: 'requires_user_action', action: requiresUserActionThisTurn });
                allMessages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: `Action blocked by the host orchestration budget. ${action.prompt} Do not retry until the user responds.`,
                });
                continue;
              }
              admission.reservation.record();
              efficiency.substantiveActions++;
            }

            // ── Pre-tool-call guard ─────────────────────────────────────────
            const preHooks = await runHooks(customizationRecords, 'PreToolUse', {
              toolName,
              args,
              agentName: agentName || null,
              conversationId: req.body?.conversationId || null,
            }, { cwd: workspaceRoot });
            if (upstreamAbort.signal.aborted) break;
            for (const message of preHooks.systemMessages || []) {
              if (message) allMessages.push({ role: 'system', content: String(message) });
            }
            if (preHooks.blocked || preHooks.permissionDecision === 'deny') {
              resumedActionBlocked = true;
              _traceToolDenied(toolName, preHooks.stopReason || 'PreToolUse hook denied');
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: preHooks.stopReason || `PreToolUse hook denied ${toolName}` });
              continue;
            }
            const guardResult = await toolGuard.check(toolName, args);

            if (guardResult.action === 'deny') {
              resumedActionBlocked = true;
              _traceToolDenied(toolName, guardResult.reason);
              allMessages.push({ role: 'tool', tool_call_id: tc.id, content: guardResult.reason });
              continue;
            }

            // inject_snapshot: force a browser snapshot before the blind action.
            // Browser tools are never parallel-safe so this branch is naturally
            // sequential, but we still flush any pending reads first.
            if (guardResult.action === 'inject_snapshot') {
              await _flushParallel();
              if (toolName === 'fauna_browser') {
                toolGuard.resetBrowserRate();
                allMessages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: 'Observe the current in-app page first with fauna_browser action "snapshot". Use its actual controls and selectors before retrying.',
                });
                continue;
              }
              send({ type: 'tool_call', name: 'browser_snapshot', label: 'Taking browser snapshot (auto)' });
              try {
                let snapResult;
                try {
                  snapResult = await callPlaywrightMcpTool('browser_snapshot', {}, {
                    sessionId: req.body?.conversationId || 'desktop-default',
                    projectId: req.body?.projectId || null,
                    runId: req.body?.runId || null,
                    signal: upstreamAbort.signal,
                  });
                } catch (connErr) {
                  // Auto-reconnect once if the subprocess died
                  if (/closed|disconnect|EPIPE|EOF/i.test(connErr.message)) {
                    const browserIdentity = {
                      sessionId: req.body?.conversationId || 'desktop-default',
                      projectId: req.body?.projectId || null,
                      runId: req.body?.runId || null,
                      signal: upstreamAbort.signal,
                    };
                    resetPlaywrightMcpClient(browserIdentity);
                    snapResult = await callPlaywrightMcpTool('browser_snapshot', {}, browserIdentity);
                  } else { throw connErr; }
                }
                const snapContent = Array.isArray(snapResult?.content)
                  ? snapResult.content.map(c => c.text || '').join('\n')
                  : JSON.stringify(snapResult);
                // Insert snapshot as a separate tool message so the model sees it
                allMessages.push({ role: 'tool', tool_call_id: tc.id, content: '[Auto-snapshot before ' + toolName + ']\n' + snapContent.slice(0, MAX_RESULT_CHARS) });
                toolGuard.resetBrowserRate();
                // The original tool call is consumed — model will re-decide after seeing the snapshot
                continue;
              } catch (snapErr) {
                // Snapshot failed — fall through and execute the original action
                console.log('[tool-guard] auto-snapshot failed:', snapErr.message);
              }
            }

            if (PARALLEL_SAFE_TOOLS.has(toolName)) {
              _parallelQueue.push(_executeOneCall(tc, args, toolName, callKey));
            } else {
              await _flushParallel();
              const execute = () => _executeOneCall(tc, args, toolName, callKey);
              if (FILE_MUTATION_TOOLS.has(toolName) || toolName === 'fauna_shell_exec' || toolName === 'fauna_test_results') {
                await runExclusive('workspace:' + verificationProjectRoot, execute);
              } else if (toolName === 'fauna_browser' || toolName.startsWith('browser_')) {
                await runExclusive('browser:' + (_reqConvId || 'desktop-default'), execute);
              } else {
                await execute();
              }
            }
          }
          // Drain any remaining parallel-safe calls before moving on.
          await _flushParallel();
          const freshEvidence = newInspections.size > 0;
          if (roundAdvanced) inspectionRounds = 0;
          else if (calls.some(call => inspectionTools.has(call.function.name) || discoveryTools.has(call.function.name))) inspectionRounds++;
          if (calls.some(call => newInspections.has(call) && inspectionTools.has(call.function.name))) inspectionSeen = true;
          if (requiresImplementation && !requiresUserActionThisTurn && !codeMutationUsed) {
            for (const call of calls) {
              const name = call.function.name;
              if (newInspections.has(call)) {
                searchCount = 0;
                redirectedSearch = false;
              } else if (discoveryTools.has(name) || inspectionTools.has(name)) {
                searchCount++;
              }
            }
            if (searchCount >= 8 && !redirectedSearch) {
              redirectedSearch = true;
              searchCount = 0;
              allMessages.push({ role: 'system', content: 'Stop broad searches. Read a relevant source hit and reproduce the reported result with a focused check. If blocked, report the specific missing evidence.' });
            } else if (searchCount >= 8) {
              toolsLockedForFinalResponse = true;
              finalResponseStopReason = 'Repeated searches or inspections did not advance the repair. No new source, reproduction or fix was observed after redirection.';
            }
          }
          if (requiresUserActionThisTurn) {
            toolsLockedForFinalResponse = true;
            finalResponseStopReason = 'Execution is paused for the user decision.';
            const pauseInstruction = requiresUserActionThisTurn.kind === 'orchestration-limit'
              ? '[System: The host action budget is exhausted. Stop all tools now. Briefly tell the user Fauna is paused at the action limit and is waiting for their choice in the composer. Do not call this an authentication prompt, retry tools, or claim work will continue automatically. The next real user response will resume the workflow.]'
              : '[System: A tool produced an interactive user-action prompt. Stop all tools and retries now. Briefly tell the user Fauna is paused for their decision in the composer and end the response. Do not poll, open another terminal, or claim work will continue automatically. The next real user response will resume the workflow.]';
            allMessages.push({
              role: 'user',
              content: pauseInstruction,
            });
          }
          // Count only after all parallel results settle. Plans and substeps
          // alone cannot reset the guard or satisfy verification.
          // New evidence keeps the current step running, but never counts as an edit or check.
          silentBursts = preambleForCtx || roundAdvanced || browserRecoveryStarted || freshEvidence ? 0 : silentBursts + 1;
          if (roundAdvanced || freshEvidence) postEditReads = 0;
          if (!roundAdvanced && inspectedAfterEdit) postEditReads++;
          const recoveryTool = !pendingSeed && !batchUpdate && !requiresUserActionThisTurn && !defect.incident && contract().recoverChange
            && !taskCoverage?.hasItems()
            && (!requiresImplementation || managementToolUsed || (inspectionSeen && !redirectedSearch))
            && !mutationRecoveryAttempted && !forceToolChoice && llmSupports.tools
            && !freshEvidence && (silentBursts >= 4 || inspectionRounds >= 4 || narrationRepeats >= 2 || templateRepeats >= 2)
            ? (managementToolUsed && !codeMutationUsed
              ? (!managementFailed && telegramManagement ? 'fauna_manage' : null)
              : ['fauna_apply_patch', 'fauna_write_file'].find(name => mcpTools?.some(tool => tool.function?.name === name))) : null;
          if (toolsLockedForFinalResponse) continue;
          const hasPlan = !!taskPlan?.items?.length;
          const checksReady = (codeMutationUsed || appReceipt) && validationToolUsed && !failedValidations.size
            && !coverageRejection && !planRejection && !planFailures.size
            && (!browserVerificationRequired || passedBrowserVerification(browserVerification))
            && (hasPlan ? taskPlan.items.every(item => ['completed', 'cancelled'].includes(item.status))
              : appReceipt || passedBrowserVerification(browserVerification))
            && (!taskCoverage?.hasItems() || taskCoverage.report().complete);
          const readyKey = checksReady ? `${verificationRevision}:${hasPlan}` : null;
          const repeatedCompletion = checksReady && readyRevision === readyKey && !roundAdvanced
            && (repeatedPass || (appReceipt && !qaCommand && !buildSourceEdited && silentBursts >= 2));
          if (checksReady && readyRevision !== readyKey) {
            const summary = hasPlan ? 'The checklist is complete and current checks passed.' : appReceipt ? 'The app bundle is ready.' : 'Post-edit validation and browser checks passed.';
            allMessages.push({ role: 'system', content: `${summary} Report the verified outcome now unless a requested result is still missing. Do not rerun identical tests, browser journeys or plan updates for evidence.` });
          }
          readyRevision = readyKey;
          const stalledPlan = continueLoop && hasPlan && postEditReads >= 4 && postEditRecoveryRevision !== verificationRevision
            && !forceToolChoice && !pendingSeed && !batchUpdate
            && !defect.incident && !isOrchestratorTurn && !requiresUserActionThisTurn;
          const nextStep = stalledPlan && taskPlan.items.find(item => item.status === 'in-progress'
            && planFrontier(taskPlan.items).ready.includes(item.id));
          if (nextStep) {
            postEditRecoveryRevision = verificationRevision;
            silentBursts = 0;
            const nextAction = failedValidations.size || planFailures.size
              ? 'Address the failed check now. Do not weaken assertions. Rerun the original failing scope directly; a narrower pass does not clear it.'
              : 'Use the source already read to implement the remaining change now, or run focused validation if already implemented. Change approach after a failed probe.';
            allMessages.push({ role: 'system', content: `Partial edit: the active step is still open: ${JSON.stringify(nextStep.title || nextStep.step)}. Stop broad inspection. ${nextAction} Preserve existing edits and do not mark the step complete without evidence.` });
          } else if (recoveryTool) {
            mutationRecoveryAttempted = true;
            forceToolChoice = recoveryTool;
            silentBursts = 0;
            narrationRepeats = 0;
            templateRepeats = 0;
            console.log('[chat] inspection loop detected — forcing one concrete mutation attempt');
            allMessages.push({ role: 'user', content: recoveryTool === 'fauna_manage'
              ? '[System: You repeatedly inspected Fauna management information without making the requested change. Execute the requested native fauna_manage operation, or report the exact blocker. Do not edit project files or bypass permissions with shell HTTP requests.]'
              : '[System: You have repeatedly inspected files without implementing the requested change. Editing tools are still available. Apply the smallest safe change now using the selected mutation tool and the source you already read, then run focused validation. Do not repeat the investigation or claim that tools are unavailable.]' });
          } else if (continueLoop && repeatedCompletion) {
            toolsLockedForFinalResponse = true;
            finalResponseStopReason = 'The checks passed, but the agent did not return a final answer.';
          } else if (continueLoop && silentBursts >= 7) {
            console.log('[chat] silent-burst guard tripped at ' + silentBursts + ' silent iterations — stopping loop');
            allMessages.push({ role: 'user', content: '[System: You have run ' + silentBursts + ' tool-call rounds in a row without producing any visible response. Stop calling tools NOW. Give the user a brief honest prose summary of what you investigated, what you found, what (if anything) you fixed, and the next concrete step. If the gen-ui catalog is loaded, finish with one compact completion card reflecting the same verified status. Do not make more tool calls.]' });
            toolsLockedForFinalResponse = true;
            finalResponseStopReason = browserRepair ? `Browser verification remains incomplete. ${browserRepair.summary}`
              : postEditRecoveryRevision === verificationRevision
              ? 'Changes were applied, but the agent stalled after further inspection. The remaining work and verification are incomplete.'
              : 'Execution stopped after repeated silent tool rounds without a result.';
          } else if (continueLoop && !silentBurstNudgeFired && silentBursts >= 4) {
            silentBurstNudgeFired = true;
            console.log('[chat] silent-burst guard — injecting status-update nudge at ' + silentBursts + ' silent iterations');
            // IMPORTANT: do NOT teach the model a fixed template here (e.g.
            // "summarize (a) findings (b) hypothesis (c) next action") — past
            // versions did that and the model latched onto the template and
            // re-emitted the same three-sentence shape every turn. Keep the
            // instruction action-oriented and template-free.
            allMessages.push({ role: 'user', content: '[System: You have run ' + silentBursts + ' tool-call rounds in a row without producing visible text. Briefly tell the user — in your own words, NOT a fixed template — what you have actually found (cite file paths or output) and then take the next tool action. Do not write a status report on every turn; just one sentence + the next action.]' });
          }
          // After tools have run, decide whether the model is stuck repeating
          // itself. Inject a coaching message once, then hard-stop if it keeps
          // happening — better to surface what was attempted than to spam the
          // user with eight identical preambles.
          if (!recoveryTool && continueLoop && narrationRepeats >= 4) {
            console.log('[chat] narration-repetition guard tripped — stopping loop');
            allMessages.push({ role: 'user', content: '[System: You have repeated the same explanation ' + (narrationRepeats + 1) + ' times without making progress. Stop calling tools. Give the user a brief honest summary of what you tried, what failed, and one concrete alternative they could try (e.g., a manual step, a different site, or supplying credentials).]' });
            toolsLockedForFinalResponse = true;
            finalResponseStopReason = 'Execution stopped after repeated narration without progress.';
            // Let the next iteration produce a final answer, but no more tools.
            // We do that by appending and continuing — the model will see the
            // directive and (typically) emit text only.
          } else if (!recoveryTool && continueLoop && !narrationNudgeFired && narrationRepeats >= 2) {
            narrationNudgeFired = true;
            console.log('[chat] narration-repetition guard — injecting coaching nudge');
            allMessages.push({ role: 'user', content: '[System: You are repeating the same explanation each turn without making progress. Do NOT narrate the same plan again. Either (a) take a materially different action — different tool, different site, different approach — or (b) stop and give the user a final summary of what was tried and what they can do next.]' });
          } else if (!recoveryTool && continueLoop && templateRepeats >= 3) {
            // Hard stop on the canned-template loop — at 3 consecutive
            // templated preambles we know the user is about to get spammed.
            console.log('[chat] template-repetition guard tripped at ' + templateRepeats + ' templated preambles — stopping loop');
            allMessages.push({ role: 'user', content: '[System: You have produced the same canned three-part status update on ' + (templateRepeats + 1) + ' consecutive turns without delivering an artifact. Stop. Skip the "I have confirmed / hypothesis / next action" prose entirely and either (a) call the tool that produces the actual deliverable the user asked for, or (b) emit the final answer/file/summary in this turn. No more status updates.]' });
            toolsLockedForFinalResponse = true;
            finalResponseStopReason = 'Execution stopped after repeated status updates without a deliverable.';
          } else if (!recoveryTool && continueLoop && !templateNudgeFired && templateRepeats >= 2) {
            templateNudgeFired = true;
            console.log('[chat] template-repetition guard — injecting break-template nudge at ' + templateRepeats + ' templated preambles');
            allMessages.push({ role: 'user', content: '[System: Your last two preambles share the same template ("I have confirmed … / hypothesis / next action"). The user does not want a status report on every turn. Drop the template. Either call the next tool with NO preamble at all, or produce the actual deliverable now. If the original task requires creating files, create them this turn.]' });
          }
          if (continueLoop) { /* loop continues to get next AI response */ }
          else { send({ type: 'done', finish_reason: 'tool_limit' }); }
        } else if (finishReason === 'length' && continueCount < MAX_CONTINUES) {
          if (holdAnswer) continuedText = assistantText;
          // Model hit token limit mid-output — auto-continue so the response finishes seamlessly
          continueCount++;
          console.log('[chat] finish_reason=length — auto-continuing (' + assistantText.length + ' chars so far, attempt ' + continueCount + '/' + MAX_CONTINUES + ')');
          allMessages.push({ role: 'assistant', content: assistantText });
          allMessages.push({ role: 'user', content: 'Your previous response was cut off mid-output. Continue EXACTLY where you left off — do NOT repeat anything already written. Do NOT narrate or explain, just output the remaining content.' });
          // keep continueLoop = true
        } else {
          // The renderer hides these fences. They cannot be the entire answer.
          const visible = assistantText.replace(/`{3,4}\s*(?:reasoning-summary|suggestions)[ \t]*\r?\n[\s\S]*?(?:`{3,4}|$)/gi, '').trim();
          if (!visible || /^(?:DONE|BLOCKED|NEEDS-INPUT|TASK_FAILED)\s*:/i.test(visible)) assistantText = visible;
          const retry = (reason, next, details) => {
            if (finalCandidate && !finalCorrectionUsed) {
              finalCorrectionUsed = true;
              toolsLockedForFinalResponse = false;
              silentBursts = 0;
            }
            if (recovery.reject(reason, next, scrubSecrets(assistantText || '').text, details)) return;
            const error = `No further progress (${reason}). ${next}`;
            send({ type: 'error', code: 'recovery_exhausted', error });
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'recovery_exhausted' });
            continueLoop = false;
          };
          const inspectionOnlyNudges = recovery.count('NO_MUTATION');
          const toolReport = finalStatusFromText(visible) === 'NEEDS-INPUT' && missingProjectTools(visible.replace(MARKER_RE, '').trimStart().split('\n')[0])
            && !/\?|(?:^|[.!:]\s+)(?:please|choose|select|provide|confirm|specify|tell me)\b/im.test(visible);
          const halfStopNudgeCount = recovery.count('ACTION_REQUIRED');
          const completionRequested = !/^\s*(?:TASK_FAILED|BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText || '')
            && !requiredInputActionFromText(assistantText);
          const needsAction = promisedAt === toolCallCount || (taskRequirements.state.retry && !toolCallCount && !appReceipt)
            || endsWithForwardPromise(assistantText);
          const optionalFailure = assessmentOnly() && inspectionSucceeded && failedValidations.size > 0;
          const validationClaim = optionalFailure && /\b(?:all (?:the )?(?:tests|checks)|the (?:test suite|suite)|pytest|unittest)\s+(?:(?:all|have|has|are|is)\s+)*(?:pass(?:ed|ing)?|green|successful)\b/i.test(visible);
          const failedValidation = optionalFailure ? null : failedValidations.values().next().value;
          const scenarioStalled = scenario && projectHasSources && !requiresUserActionThisTurn && !browserAccessBlocked && !toolsLockedForFinalResponse
            && params.tools?.length && !codeMutationUsed && !scenarioCheckAttempted
            && (investigation?.recreate || (investigation && (!sourceInspected || /^BLOCKED:/im.test(visible)))
              || /\b(?:no (?:data|records?|invoices?|tenant)|empty (?:list|table)|(?:cannot|could not|unable to) reproduce|unavailable to reproduce|(?:missing|requires?) (?:a )?tenant|row is absent)\b/i.test(visible));
          const browserBlocker = inconclusiveBrowserRead && !browserAccessBlocked && !requiresUserActionThisTurn
            && !statusOnlyTurn && !isOrchestratorTurn && !isProjectSearch && !isCLI && !toolsLockedForFinalResponse
            && params.tools?.length && /^BLOCKED\s*:/im.test(visible)
            && /\b(?:DOM|browser|form|evaluate|payload|network|4\d\d|5\d\d)\b/i.test(visible);
          const pendingPlanItems = taskPlan && (approval || autonomousMode || hasMutation() || resumedWork
            || taskPlan.items.some(item => item.dependsOn?.length))
            ? taskPlan.items.filter(item => !['completed', 'cancelled'].includes(item.status)) : [];
          const needsValidation = codeMutationUsed || uncertainWorkspaceEffect || resumedWork?.changed || failedValidation;
          const existingBehavior = requiresImplementation && !needsValidation && !defect.incident && !_mustExecuteZeroToolIntent
            && !managementToolUsed && taskCoverage?.hasItems() && verifiedExistingBehavior(taskCoverage.report());
          const defectIssue = holdAnswer && !requiresUserActionThisTurn && !statusOnlyTurn && !noTools
            && defect.review(assistantText, { completing: completionRequested, implementing: requiresImplementation, recordVerified,
              ...diagnosticOptions(params.tools) });
          if (codeMutationUsed && _claimsVerifiedBrowserOutcome(assistantText)) {
            browserVerificationForced = true;
            browserVerificationRequired = true;
            persistBrowserVerification();
          }
          if (appReceipt && !await currentAppBuild(verificationProjectRoot, appReceipt)) {
            appReceipt = null;
            if (durableRunId) runStore.update(durableRunId, { appBuild: null });
          }
          const outcome = contract();
          const verificationCommand = qaCommand || ((!appReceipt || buildSourceEdited) && (codeMutationUsed || (!outcome.answerOnly && !assessment && autonomousMode && (_projectRecord?.rootPath || taskCwd)))
            ? detectAutoVerifyCommand(verificationCwd) : null);
          if (!assistantText.trim() && pendingCalls.length === 0 && !streamUsage && !finishReason) {
            if (noOutputStreamRetries < 1) {
              noOutputStreamRetries++;
              effectiveThinkingBudget = 'off';
              console.log('[chat] empty no-finish stream — retrying once with thinking disabled');
              allMessages.push({ role: 'user', content: '[System: The previous model stream ended with no text, no tool call, no finish reason, and no usage. Retry this turn now with no extended thinking. If the user just confirmed a previously offered action, perform that action with the appropriate tool call instead of thinking silently.]' });
              // keep continueLoop = true
            } else {
              console.log('[chat] empty no-finish stream repeated — surfacing error');
              const error = 'The model returned an empty response without a finish reason, so Fauna could not act. Please try again or lower the thinking budget.';
              send({ type: 'error', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'empty_response', usage: null,
                reasoning: sawReasoning ? { durationSeconds: reasoningStart ? Math.round((Date.now() - reasoningStart) / 1000) : null } : null
              });
              continueLoop = false;
            }
          } else if (
            !assistantText.trim() &&
            pendingCalls.length === 0 &&
            toolCallCount === 0 &&
            !emptyFinalNudgeFired &&
            !isOrchestratorTurn
          ) {
            // Empty-final-response guard: the model streamed thinking blocks but
            // produced no text and no tool call, yet the stream did report a
            // finish_reason (usually 'stop') and/or usage. The empty-no-finish
            // retry above only fires without a finish_reason, so this case used
            // to persist as a silent blank assistant turn — a hard "no result"
            // failure that the user can't recover from without retrying manually.
            // Repro: fauna-30-Page-Strategy-Report-Rewrite transcript, message
            // index 3 (48s reasoning, empty content, finishReason=stop). Retry
            // once with thinking disabled so the model has to output prose or
            // call a tool.
            emptyFinalNudgeFired = true;
            effectiveThinkingBudget = 'off';
            console.log('[chat] empty final response (finish_reason=' + (finishReason || 'unset') + ') — retrying once with thinking disabled');
            allMessages.push({ role: 'user', content: '[System: Your previous turn produced no visible text and no tool call. Do not sit silent. Either (a) call the appropriate tool to make progress on the user\'s request, or (b) produce a brief textual answer. If the user just confirmed a previously offered action, execute that action now with the correct tool. If you truly cannot proceed, respond with one sentence starting `BLOCKED:` and the exact reason.]' });
            // keep continueLoop = true
          } else if (emptyFinalNudgeFired && !assistantText.trim() && pendingCalls.length === 0 && toolCallCount === 0) {
            const error = 'Fauna could not complete your request. The model returned no answer and took no action, even after a retry.';
            sendContent(error);
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'empty_response', usage: streamUsage || null,
              reasoning: sawReasoning ? { durationSeconds: reasoningStart ? Math.round((Date.now() - reasoningStart) / 1000) : null } : null });
            continueLoop = false;
          } else if (recheckOnly && !recheckSucceeded) {
            if (recheckAttempts === 1 && !browserAccessBlocked && params.tools?.length) {
              retry('RECHECK', 'Inspect the current tab with a snapshot now. Do not claim access or failure from a previous turn.');
            } else {
              const error = 'I could not verify the current browser tab. Open the requested page in the Fauna browser and retry.';
              sendContent(error);
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'browser_recheck_missing' });
              continueLoop = false;
            }
          } else if (delivery && completionRequested && !requiresUserActionThisTurn
            && (!documentReceipt || (delivery.format && documentReceipt.format !== delivery.format) || !await currentDocument(documentReceipt))) {
            if (!documentRetry && catalogPolicyAllows('fauna_write_document')) {
              documentRetry = true;
              forceToolChoice = 'fauna_write_document';
              retry('DOCUMENT', 'No current document was verified. Correct the writer inputs and produce the requested file, or explain the concrete error.');
            } else {
              const error = 'The requested document was not created or changed after verification. See Activity for the failed step.';
              send({ type: 'error', code: 'document_unverified', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'verification_missing' });
              continueLoop = false;
            }
          } else if (approval && !taskActionSucceeded && !isOrchestratorTurn
            && !(resumedActionBlocked && /^BLOCKED\s*:/i.test(visible) && hasBlockedEvidence(visible))) {
            if (params.tools?.length && !recovery.count('RESUME')) {
              retry('RESUME', inspectNetwork && !networkAttempted && params.tools.some(t => t.function?.name === 'fauna_browser')
                ? 'Inspect the existing tab now: fauna_browser action "network", target "internal". Do not navigate or submit.'
                : 'Use a substantive tool to advance the pending task now. Only report BLOCKED: with an observed failure.');
            } else {
              const error = params.tools?.length
                ? 'The action limit was lifted, but no task action succeeded. The task remains unfinished.'
                : 'The action limit was lifted, but no tools are available to resume the task.';
              sendContent(error);
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'resume_incomplete' });
              continueLoop = false;
            }
          } else if (prepareForm && submissionAttempted && !outcomeRead && !outcomeRetry && !browserAccessBlocked
            && !requiresUserActionThisTurn && !toolsLockedForFinalResponse && params.tools?.length) {
            outcomeRetry = true;
            forceToolChoice = 'fauna_browser';
            retry('FORM_OUTCOME', 'Inspect the current page for the submitted record, exact amount or validation error now. Do not resubmit. Dispatch alone does not prove creation.');
          } else if (prepareForm && !submissionAttempted && !draftRetry && !browserAccessBlocked && !requiresUserActionThisTurn
            && !toolsLockedForFinalResponse && params.tools?.length && !upstreamAbort.signal.aborted) {
            draftRetry = true;
            forceToolChoice = 'fauna_browser';
            retry('DRAFT_FORM', draftGuidance + ' Inspect the current controls now. Do not repeat the controller suite.');
          } else if (prepareForm && !recordVerified && !requiresUserActionThisTurn &&
            /\b(?:recreation (?:remains |is )?verified|reproduction passed|(?:i|we) (?:successfully )?(?:recreated|submitted|created)|(?:invoice|record) (?:was |is )?(?:recreated|created|submitted))\b/i.test(visible)) {
            retry('FORM_EVIDENCE', submissionAttempted
              ? `Verify the new row on ${investigation.target} with mode "display" and its exact text/value assertion, or report the actual error or uncertain outcome. Never repeat a submission.`
              : 'Report the specific missing field or application error. Do not claim success from controller tests.');
          } else if (scenarioStalled && !prepareForm && !sourceInspected && !projectSearchAttempted && !scenarioSearchIssued
            && catalogPolicyAllows('fauna_grep')) {
            scenarioSearchIssued = true;
            pendingBrowserDiagnostic = 'search';
            forceToolChoice = 'fauna_grep';
            retry('SCENARIO_SEARCH', 'Search the scoped project now for the affected calculation and matching test fixtures. Do not rely on a previous blocker. ' + scenarioGuidance);
          } else if (scenarioStalled && !prepareForm && !sourceInspected && !scenarioReadIssued && catalogPolicyAllows('fauna_read_file')) {
            scenarioReadIssued = true;
            pendingBrowserDiagnostic = 'source';
            forceToolChoice = 'fauna_read_file';
            retry('SCENARIO_SOURCE', 'Read the relevant project implementation or isolated regression test now. A missing live row does not prevent source diagnosis.');
          } else if (scenarioStalled && !prepareForm && sourceInspected && !scenarioCheckIssued && catalogPolicyAllows('fauna_shell_exec')
            && scenarioTestsAllowed) {
            scenarioCheckIssued = true;
            addCatalogTools(['fauna_shell_exec']);
            retry('SCENARIO_CHECK', 'Run a focused existing isolated test for the reported inputs if safe. Otherwise trace those values through the actual source and explain what prevents execution. ' + scenarioGuidance + phpGuidance());
          } else if (browserRepair && !snapshotRecoveryUsed && !browserAccessBlocked && !requiresUserActionThisTurn
            && !isOrchestratorTurn && !_hasSharedBrowserTabContext && !toolsLockedForFinalResponse
            && params.tools?.length && catalogPolicyAllows('fauna_browser') && /^(?:BLOCKED|NEEDS-INPUT):/i.test(visible)
            && !/\b(?:sign.in|log.in|authentication|permission denied)\b/i.test(visible)) {
            snapshotRecoveryUsed = true;
            if (!browserRepair.hasSnapshot) {
              addCatalogTools(['fauna_browser']);
              pendingBrowserDiagnostic = 'dom';
              forceToolChoice = 'fauna_browser';
            }
            retry('BROWSER_REPAIR', browserRepair.summary + (browserRepair.hasSnapshot
              ? ' Inspect the returned snapshot and relevant source. Correct the underlying issue, then verify. Do not replay a submission.'
              : ' Read the current internal tab with snapshot. Do not navigate, replay a submission or repeat the failed script.'));
          } else if (navigationNeedsSnapshot && !browserAccessBlocked && !requiresUserActionThisTurn && !isOrchestratorTurn
            && !_hasSharedBrowserTabContext && !toolsLockedForFinalResponse && params.tools?.length && catalogPolicyAllows('fauna_browser')
            && /^BLOCKED:/im.test(visible) && /\b(?:DOM|controls|page state|page content)\b/i.test(visible)) {
            navigationNeedsSnapshot = false;
            pendingBrowserDiagnostic = 'dom';
            forceToolChoice = 'fauna_browser';
            retry('DOM_SNAPSHOT', 'Navigation does not return controls. Inspect the current tab with snapshot before judging DOM availability.');
          } else if (inconclusiveBrowserRead && domObserved && !browserBlocker && !browserAccessBlocked
            && !evaluationFallback && !requiresUserActionThisTurn && !isOrchestratorTurn && !_hasSharedBrowserTabContext
            && !toolsLockedForFinalResponse && params.tools?.length && catalogPolicyAllows('fauna_browser')
            && /\b(?:dom|browser|page|extract\w*)\b.{0,50}\b(?:unavailable|blocked|limitation|inaccessible|disallowed)\b/i.test(visible)) {
            evaluationFallback = true;
            pendingBrowserDiagnostic = 'dom';
            forceToolChoice = 'fauna_browser';
            retry('DOM_SNAPSHOT', 'The tab previously returned controls. Take a fresh snapshot now. A failed evaluation does not establish that the browser is unavailable.');
          } else if (browserBlocker && !networkAttempted && !networkRetryIssued
            && catalogPolicyAllows('fauna_browser')
            && !/\b(?:no|without|avoid|skip|do not|don't)\b.{0,32}\bnetwork\b/i.test(taskRequirements.intent)) {
            networkRetryIssued = true;
            pendingBrowserDiagnostic = 'network';
            addCatalogTools(['fauna_browser']);
            forceToolChoice = 'fauna_browser';
            retry('BROWSER_NETWORK', (domObserved ? 'A prior snapshot found elements. ' : '') +
              'An inconclusive read does not establish DOM loss. Inspect the current internal tab with action "network" only. Do not navigate or submit. Status metadata cannot establish the failing field.');
          } else if (browserBlocker && !sourceRetryIssued && !sourceInspected && !logAttempted
            && verificationProjectRoot && (taskCwd || _projectRecord?.rootPath) && catalogPolicyAllows('fauna_read_file')
            && !/\b(?:browser only|only (?:use )?(?:the )?browser|no files?|do not read|don't read)\b/i.test(taskRequirements.intent)) {
            sourceRetryIssued = true;
            pendingBrowserDiagnostic = 'source';
            addCatalogTools(['fauna_read_file']);
            forceToolChoice = 'fauna_read_file';
            retry('BROWSER_SOURCE', 'Read a bounded relevant project source or log excerpt for the failing request. Do not edit or resubmit. Distinguish observed failures from unknowns and request only missing evidence.');
          } else if (browserBlocker && (networkRetryIssued || sourceRetryIssued)) {
            const error = (domObserved ? 'An earlier snapshot found elements, but the later read was inconclusive. ' : 'The browser read was inconclusive. ')
              + (networkAttempted ? 'Network inspection was attempted. ' : '')
              + (sourceInspected ? 'A project file was read. ' : '')
              + 'The failure remains unverified. Share the failing request path and redacted error message if available.';
            sendContent('BLOCKED: ' + error);
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'browser_diagnostics_incomplete' });
            continueLoop = false;
          } else if (httpDiagnosis && !logAttempted && /\blogs?\b/i.test(taskRequirements.intent)
            && !isOrchestratorTurn && !noTools && !isCLI && !isProjectSearch && catalogPolicyAllows('fauna_read_file')
            && !recovery.count('HTTP_LOG')) {
            addCatalogTools(['fauna_read_file']);
            forceToolChoice = 'fauna_read_file';
            retry('HTTP_LOG', 'Read the requested application log now. Use a bounded range. Report an unavailable log explicitly; do not change files.');
          } else if (inspectNetwork && !observedHttpFailure && !networkAttempted && !isOrchestratorTurn
            && params.tools?.some(t => t.function?.name === 'fauna_browser') && !recovery.count('HTTP_REQUEST')) {
            forceToolChoice = 'fauna_browser';
            retry('HTTP_REQUEST', 'Inspect the current tab with fauna_browser action "network" before concluding. Do not navigate. If unavailable, state the limitation and request the failing URL.');
          } else if (investigateSource && !isOrchestratorTurn && !sourceInspected && !projectSearchAttempted && !logAttempted
            && !requiresUserActionThisTurn && !browserAccessBlocked && !toolsLockedForFinalResponse
            && params.tools?.length && catalogPolicyAllows('fauna_grep')) {
            addCatalogTools(['fauna_grep', 'fauna_read_file']);
            pendingBrowserDiagnostic = 'search';
            forceToolChoice = 'fauna_grep';
            retry('HTTP_SOURCE', `Search the current project for the reported error text or route with fauna_grep and an include pattern. Trace the caller and handler before answering. Distinguish source evidence from a live ${httpStatus}.`);
          } else if (httpDiagnosis && !observedHttpFailure && /\b(?:root cause (?:is|was)|caused by|(?:404|422) (?:is|was) (?:because|due to)|fixed the (?:404|422))\b/i.test(visible)) {
            retry('HTTP_EVIDENCE', `No matching HTTP ${httpStatus} was observed. State what was checked, label hypotheses and request the missing request URL instead of claiming a cause or fix.`);
          // If this was an implementation request, read/search/audit tools are
          // not enough to terminate the turn. VS Code's agent loop keeps the
          // host in control until an edit/command mutation lands or the model
          // gives a real blocker; do the same here instead of accepting an
          // investigation-only final answer.
          } else if (defectIssue && !(completionRequested && (coverageRejection || promisedAt === toolCallCount))) {
            if (recovery.count('DEFECT') < 2) {
              if (displayDefect && !taskActionSucceeded && !recovery.count('DEFECT') && diagnosticOptions(params.tools).browser) forceToolChoice = 'fauna_browser';
              retry('DEFECT', defectIssue);
            } else {
              send({ type: 'error', code: 'defect_unverified', error: defectIssue });
              send({ type: 'task_result', status: 'BLOCKED', content: defectIssue });
              send({ type: 'done', finish_reason: 'defect_unverified' });
              continueLoop = false;
            }
          } else if (managementFailed && !codeMutationUsed) {
            send({ type: 'error', code: 'telegram_management_failed', error: managementFailureMessage || 'A Fauna management action failed. Check resource permissions and desktop sign-in.' });
            send({ type: 'done', finish_reason: 'management_failed' });
            continueLoop = false;
          } else if (!toolsLockedForFinalResponse && params.tools?.length && !recovery.count('NO_MUTATION')
            && finalStatusFromText(visible) === 'NEEDS-INPUT' && routineConfirmation(visible)) {
            confirmationRedirected = true;
            retry('NO_MUTATION', routineGuidance);
          } else if (failedValidation && !requiresUserActionThisTurn && !toolsLockedForFinalResponse
            && /^BLOCKED:/i.test(visible) && /\b(?:expired|historical check|no longer be retrieved)\b/i.test(visible)
            && !recovery.count('CHECK_REFERENCE') && catalogPolicyAllows('fauna_shell_exec')) {
            activateProjectTools('verify');
            retry('CHECK_REFERENCE', 'A call ID is not required. Use the failed check command and working directory in the recovery plan. Rerun the check after fixes, not the mutation. Continue remaining work.');
          } else if (taskCoverage?.hasItems() && !requiresUserActionThisTurn && !toolsLockedForFinalResponse
            && !isOrchestratorTurn && params.tools?.some(tool => tool.function?.name === 'fauna_plan')
            && !recovery.count('COVERAGE') && /^(?:NEEDS-INPUT|BLOCKED):/im.test(visible)
            && ((coverageRejection && !planRejection && finalStatusFromText(visible) === 'BLOCKED')
              || /\b(?:(?:validation|verification) registry|host.managed|registered (?:dependency|path)|stale (?:migration|registry))\b/i.test(visible))) {
            const coverage = taskCoverage.report();
            const strategy = projectRecovery({ coverage, sourceInspected, searched: projectSearchAttempted, failedValidation });
            activateProjectTools(strategy.intent);
            retry('COVERAGE', strategy.next, coverageContext(coverage));
          } else if (uiVerification && !sourceInspected && !inspectionSucceeded && !validationToolUsed && !domObserved
            && !passedBrowserVerification(browserVerification) && !toolFailureObserved && !requiresUserActionThisTurn
            && !toolsLockedForFinalResponse && !missingToolRetryUsed && params.tools?.some(t => t.function?.name === 'fauna_read_file')
            && finalStatusFromText(visible) !== 'NEEDS-INPUT') {
            missingToolRetryUsed = true;
            forceToolChoice = 'fauna_read_file';
            retry('TOOLS', 'Inspect the current UI implementation now. Earlier narration is not verification. Report what exists and what remains unverified.');
          } else if (pendingSeed && !seedChecked && !requiresUserActionThisTurn && !toolsLockedForFinalResponse
            && !isOrchestratorTurn && !noTools && catalogPolicyAllows('fauna_shell_exec') && recovery.count('SEED_CHECK') < 2) {
            activateProjectTools('verify');
            retry('SEED_CHECK', seedGuidance());
          } else if (pendingSeed && !seedChecked && completionRequested && !requiresUserActionThisTurn) {
            const error = 'The seeder ran, but I could not verify the requested records. I did not repeat the seed.';
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'verification_missing' });
            continueLoop = false;
          } else if (toolReport && projectToolsAvailable && !requiresImplementation && !isOrchestratorTurn
            && !missingToolRetryUsed && !toolFailureObserved && !requiresUserActionThisTurn && !toolsLockedForFinalResponse
            && params.tools?.some(t => t.function?.name === 'fauna_apply_patch') && catalogPolicyAllows('fauna_apply_patch')) {
            missingToolRetryUsed = true;
            const tools = activateProjectTools('implement');
            retry('TOOLS', 'The listed project tools are available. Follow the request directly. Answer questions from evidence. For a requested change, implement and verify. Do not present findings as user choices.', { tools });
          } else if (requiresImplementation && !existingBehavior && !codeMutationUsed && !missingToolRetryUsed
            && !noTools && !isCLI && !isProjectSearch && !toolFailureObserved && !requiresUserActionThisTurn
            && !toolsLockedForFinalResponse && params.tools?.length && taskScope.writable
            && catalogPolicyAllows('fauna_apply_patch') && catalogPolicyAllows('fauna_read_file')
            && (missingProjectTools(visible)
              || ((!taskActionSucceeded || (projectSearchAttempted && !sourceInspected)) && !resumedActionBlocked
                && !browserAccessBlocked && /^BLOCKED:/im.test(visible)))) {
            missingToolRetryUsed = true;
            const strategy = uiImplementation && !taskCoverage?.hasItems() && !failedValidation
              ? { intent: 'implement', next: sourceInspected ? EDIT_ACTION : 'Read the relevant UI source, apply the requested change and validate it. Use the available tools listed here.' }
              : projectRecovery({ coverage: taskCoverage?.report(), sourceInspected, searched: projectSearchAttempted, failedValidation });
            const tools = activateProjectTools(strategy.intent);
            retry('TOOLS', strategy.next, { tools, intent: strategy.intent });
          } else if (!missingToolRetryUsed && !noTools && !isCLI && !isProjectSearch && !isOrchestratorTurn
            && mcpTools?.length && !statusOnlyTurn && !toolFailureObserved && !requiresUserActionThisTurn && !toolsLockedForFinalResponse
            && finalStatusFromText(assistantText) === 'BLOCKED'
            && /\b(?:tool(?:s| set)? (?:is |are )?(?:unavailable|not (?:available|exposed))|(?:no|does not expose|doesn't expose)\b[^.\n]{0,180}\btools?\b)/i.test(assistantText)
            && (() => {
              const activeNames = new Set((mcpTools || []).map(tool => tool.function?.name || tool.name));
              const namedTools = new Set(assistantText.match(/\bfauna_[a-z_]+\b/g) || []);
              const query = namedTools.size ? [...namedTools].map(name => name.slice(6)).join(' ')
                : (taskRequirements.intent || _lastUserQuery).slice(0, 1000);
              const { tools } = activateCatalogTools(query, 3, name => registeredToolNames.has(name)
                && !activeNames.has(name) && (!namedTools.size || namedTools.has(name))
                && (name !== 'fauna_shell_exec' || shellEnabled !== false)
                && (name !== 'fauna_browser' || (browserEnabled && !projectBrowserDenied)));
              if (!tools.length) return false;
              missingToolRetryUsed = true;
              retry('TOOLS', 'Use previously hidden tools if appropriate. Existing permissions still apply.', tools.map(tool => tool.name));
              return true;
            })()) {
            // Retry once with the recovered schemas.
          } else if (completionRequested && outcome.recoverChange && _mustExecuteZeroToolIntent && toolCallCount === 0
            && assistantText.trim() && inspectionOnlyNudges < 2
            && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText)) {
            const seedIntent = /\b(?:seed|seeding|populate|insert)\b/i.test(taskRequirements.intent || _lastUserQuery);
            const preferredMutationTool = seedIntent ? 'fauna_shell_exec'
              : ['fauna_apply_patch', 'fauna_write_file', 'fauna_shell_exec']
                .find(name => mcpTools?.some(tool => tool.function?.name === name));
            if (preferredMutationTool && mcpTools?.some(tool => tool.function?.name === preferredMutationTool)) {
              forceToolChoice = preferredMutationTool;
            }
            console.log('[chat] write-intent zero-tool stop detected');
            retry('NO_MUTATION', seedIntent
              ? 'Execute and verify the seed; your response only narrated resuming and made no tool call.'
              : 'Execute the authorized change and validate it, or report BLOCKED: with evidence.');
          } else if (_writeIntentTurn && managementToolUsed && !managementMutationUsed && !managementFailed && !codeMutationUsed
            && inspectionOnlyNudges < 2 && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText || '')) {
            forceToolChoice = 'fauna_manage';
            retry('NO_MUTATION', 'Use fauna_manage or report BLOCKED. No shell or file substitutes.');
          } else if (_writeIntentTurn && managementToolUsed && !managementMutationUsed && !codeMutationUsed
            && inspectionOnlyNudges >= 2 && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText || '')) {
            send({ type: 'error', code: 'telegram_management_failed', error: 'Fauna only inspected management information; no requested change was completed. Try a more specific request.' });
            send({ type: 'done', finish_reason: 'management_incomplete' });
            continueLoop = false;
          } else if (completionRequested && outcome.recoverChange && !existingBehavior && !batchReceipt && !managementToolUsed && toolCallCount > 0 && inspectionOnlyNudges < 2) {
            retry('NO_MUTATION', batchUpdate
              ? 'Inspect the current application state without repeating the update. Report any uncertainty. Do not make a file edit for a data operation.'
              : EDIT_ACTION);
            // keep continueLoop = true
          } else if (completionRequested && appBuild && !appReceipt && !failedValidation) {
            retry('APP_BUILD', 'The requested build is unverified. Check the requested branch and produce a fresh Electron .app with an executable and app.asar under dist, or report the precise blocker. Do not edit unrelated source.');
          } else if (completionRequested && (planRejection || pendingPlanItems.length)) {
            const items = taskPlan?.items || [];
            if (recovery.count('PLAN') < 2) {
              if (approval && !planRejection && pendingPlanItems.length && passedBrowserVerification(browserVerification)
                && !failedValidation && catalogPolicyAllows('fauna_plan')) {
                addCatalogTools(['fauna_plan']);
                forceToolChoice = 'fauna_plan';
              }
              retry('PLAN', 'The current checklist still has unresolved items. Verify and update; do not cancel required work.',
                { pending: pendingPlanItems.map(item => [item.id, item.title || item.step]), ...planFrontier(items),
                  rejected: planRejection || undefined });
            } else {
              const error = 'Completion blocked: ' + (planRejection || 'the task checklist still contains unresolved work.');
              send({ type: 'error', code: 'task_plan_incomplete', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'task_plan_incomplete' });
              continueLoop = false;
            }
          } else if (completionRequested && (coverageRejection || (taskCoverage?.hasItems() && !taskCoverage.report().complete))) {
            const coverage = taskCoverage.report();
            if (recovery.count('COVERAGE') < 2) {
              retry('COVERAGE', 'Verify pending workItems with current host evidence IDs. Preserve targets and constraints.' +
                (smartAgentV2 ? ' Already-resolved items also need proof. Reuse eligible check IDs when correcting citations; do not repeat edits.' : ''),
                { ...coverageContext(coverage), rejected: coverageRejection || undefined });
            } else {
              const error = 'Completion blocked: unresolved work-item verification or user constraints: ' + (coverageRejection || coverage.unresolved.join(', '));
              send({ type: 'error', code: 'task_coverage_incomplete', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'task_coverage_incomplete' });
              continueLoop = false;
            }
          } else if (completionRequested && verificationCommand && !qaRan
            && (codeMutationUsed || (appReceipt && qaCommand) || (autonomousMode && /^\s*(?:DONE|TASK_COMPLETE)\s*:/i.test(assistantText || '')))) {
            const name = 'autonomous_qa_gate';
            const callId = 'verification-' + efficiency.modelRounds;
            const checkCwd = qaCommand ? verificationProjectRoot : verificationCwd;
            const args = { command: verificationCommand, cwd: checkCwd };
            const keys = validationCommandKeys(verificationCommand, checkCwd);
            const priorCheck = keys.length === 1 ? successfulValidations.get(keys[0]) : null;
            const reuseCheck = reusableCheck(priorCheck, validationInputs());
            if (reuseCheck) efficiency.validationReuses++;
            send({
              type: 'tool_call', name, callId, args, command: verificationCommand,
              label: reuseCheck ? 'Reuse passed completion check' : 'Run completion checks',
              activity: buildToolActivityDescriptor('fauna_shell_exec', args),
            });
            let result;
            try {
              const shellTool = { type: 'function', function: { name: 'fauna_shell_exec' } };
              const policyDenied = effectiveToolPolicy && !filterToolsByPolicy([shellTool], effectiveToolPolicy).length;
              const preHooks = await runHooks(customizationRecords, 'PreToolUse', {
                toolName: 'fauna_shell_exec', args, agentName: agentName || null,
                conversationId: req.body?.conversationId || null,
              }, { cwd: checkCwd });
              result = reuseCheck ? scrubSecrets(JSON.stringify(priorCheck.result)).text
                : noTools || policyDenied || preHooks.blocked || preHooks.permissionDecision === 'deny'
                ? JSON.stringify({ ok: false, error: preHooks.stopReason || 'Tool policy disables shell verification' })
                : await selfToolContext.runShell({
                  command: verificationCommand, cwd: checkCwd,
                  reason: 'task completion verification', timeoutMs: 300000, structured: true,
                });
              const parsed = JSON.parse(result);
              qaResultSummary = {
                ok: parsed.ok === true && parsed.exitCode === 0 && !parsed.killed && !parsed.timedOut,
                command: verificationCommand, exitCode: parsed.exitCode ?? null,
                cwd: checkCwd, timedOut: parsed.timedOut === true,
                reused: reuseCheck,
                output: result.slice(0, 8000),
                ...(extensionRoot && uiChangeDetected ? { runtime: { kind: 'browser-extension', verified: false } } : {}),
              };
            } catch (error) {
              console.warn('[chat] completion verification failed:', error.message);
              result = JSON.stringify({ ok: false, error: error.message });
              qaResultSummary = { ok: false, command: verificationCommand, error: error.message };
            }
            send({ type: 'tool_result', name, result });
            send({ type: 'tool_activity_result', name, callId, ...buildToolActivityResult('fauna_shell_exec', args, result) });
            qaRan = qaResultSummary.ok;
            if (projectId && workItemId) {
              setWorkItemVerification(projectId, workItemId, {
                ...qaResultSummary, runId: requestedRunId || runId,
                command: verificationCommand, cwd: checkCwd, output: result,
              });
            }
            validationToolUsed = qaRan;
            const checkKey = validationKey(verificationCommand, checkCwd);
            trackPlanCheck(checkKey, 'qa', callId, qaRan, args);
            if (qaRan) failedValidations.delete(checkKey);
            const details = { command: verificationCommand, cwd: checkCwd, revision: verificationRevision };
            const output = scrubSecrets(result).text;
            if (output.length > 1200) {
              const hash = await saveProjection(output, callId, name);
              if (hash) {
                details.retrieve = { hash };
                details.sample = compressToolOutput(output, { cap: 1200 }).text;
              } else {
                details.sample = compressToolOutput(output, { cap: 8000 }).text;
                details.warning = 'Original unavailable; storage failed.';
              }
            } else details.output = output;
            if (qaRan) {
              recovery.progress('qa:' + verificationRevision);
              retry('QA_PASS', 'Completion verification PASSED. Cite the check. Recheck after edits.', details);
            } else {
              verificationFailures++;
              if (qaResultSummary.timedOut || verificationFailures >= 3 || noTools || shellEnabled === false) {
                const checkOutcome = qaResultSummary.timedOut ? 'timed out' : 'did not pass';
                const error = noTools
                  ? 'I could not check the result. Tool use is disabled for this conversation. The work is saved.'
                  : shellEnabled === false
                    ? 'I could not check the result. Shell access is disabled for this conversation. The work is saved.'
                    : 'I could not finish checking the result because `' + verificationCommand + '` ' + checkOutcome + '. The work is saved; details are in the activity log.';
                send({ type: 'error', code: 'verification_failed', error });
                send({ type: 'task_result', status: 'BLOCKED', content: error, verification: qaResultSummary });
                send({ type: 'done', finish_reason: 'verification_failed', verification: qaResultSummary });
                continueLoop = false;
              } else {
                retry('QA_FAIL', 'Completion verification FAILED. Fix and retry or report BLOCKED: with actual error.', details);
              }
            }
          } else if (optionalFailure && (validationClaim || /^BLOCKED\s*:/i.test(visible)) && !assessmentCorrectionUsed) {
            assessmentCorrectionUsed = true;
            retry('ASSESSMENT', 'Report the supported source findings and the failed optional check. Do not claim the suite passed or run more commands.');
          } else if (validationClaim) {
            const error = 'The optional check failed. A passing test result could not be confirmed.';
            send({ type: 'error', code: 'unsupported_validation_claim', error });
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'verification_missing' });
            continueLoop = false;
          } else if (completionRequested && (failedValidation || (!validationToolUsed
            && (needsValidation || (_writeIntentTurn && !documentReceipt && !managementMutationUsed && hasMutation() && !seedChecked))))
            && validationRetries < 2) {
            validationRetries++;
            retry('VALIDATE', failedValidation
              ? 'The check failed: ' + failedValidation + '. Fix and rerun or report BLOCKED: with cause.'
              : uncertainWorkspaceEffect ? 'Workspace observation was incomplete. Check the intended target without repeating the action, then verify the result.'
              : 'You made a concrete change, but you have not validated it. Run a focused check now.');
            // keep continueLoop = true
          } else if (completionRequested && needsValidation && (failedValidation || !validationToolUsed) && validationRetries >= 2) {
            const error = failedValidation ? 'Completion blocked: check failed: ' + failedValidation
              : uncertainWorkspaceEffect ? 'Fauna could not determine what changed in the workspace. No successful verification was recorded.'
              : 'Completion blocked: code changed but no successful post-edit validation was run. Configure a verification command or run the relevant project checks.';
            qaResultSummary = { ok: false, error };
            send({ type: 'error', error });
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'verification_missing' });
            continueLoop = false;
          } else if (completionRequested && browserVerificationRequired && !passedBrowserVerification(browserVerification)) {
            if (extensionRoot || recovery.count('BROWSER') >= 2 || noTools || !browserEnabled
              || (bodyHeadlessTask && (projectBrowserDenied
                || !nativeBrowserWindow(getMainWindows() || [])))) {
              const unavailable = extensionRoot
                ? 'The required live browser-extension E2E cannot run in the in-app webview. Extension tests/build do not prove behavior in the installed extension runtime.'
                : noTools ? 'Tool execution is disabled in this session.'
                : (!browserEnabled || projectBrowserDenied)
                  ? 'Browser permission is disabled for this task.'
                  : bodyHeadlessTask && !nativeBrowserWindow(getMainWindows() || [])
                    ? 'No native Fauna renderer is attached; external/headless Playwright cannot replace the in-app browser.'
                    : null;
              const error = 'Completion blocked: mandatory in-app browser verification did not pass. '
                + (unavailable || browserVerification?.error || 'Run a relevant UI interaction journey with DOM assertions and console checks after the latest edit; screenshots/navigation alone are not E2E.');
              qaResultSummary = { ...(qaResultSummary || {}), ok: false, browser: browserVerification || { ok: false, error } };
              send({ type: 'error', code: 'browser_verification_failed', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error, verification: qaResultSummary });
              send({ type: 'done', finish_reason: 'browser_verification_failed', verification: qaResultSummary });
              continueLoop = false;
            } else {
              retry('BROWSER', allowDisplay
                ? 'Replay the original display verification on the same page and tab with the same exact text/value assertion. Inspect snapshot first if needed.'
                : 'UI changes REQUIRE live ad-hoc fauna_browser verify: replay affected journey in-app after edits. Inspect snapshot first. Assert DOM, real theme/style or rect for layout; check console. If unavailable report BLOCKED.');
            }
          } else if (completionRequested && (autonomousMode || (requiresImplementation && !noTools) || (params.tools?.length && inspectionOnlyNudges > 0))
            && _writeIntentTurn && !existingBehavior && !batchReceipt
            && (!managementToolUsed || codeMutationUsed) && !hasMutation()) {
            if (batchUpdate) {
              const error = 'The application did not return a checked batch outcome. Inspect current state before retrying; the write may already have happened.';
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'verification_missing' });
              continueLoop = false;
            } else if (inspectionOnlyNudges < 2) {
              retry('NO_MUTATION', 'No successful mutation. Implement and validate or report BLOCKED: with cause.');
            } else {
              const error = 'Implementation blocked: no successful mutation was made for this request.';
              send({ type: 'error', code: 'implementation_incomplete', error });
              send({ type: 'task_result', status: 'BLOCKED', content: error, verification: { ok: false, error } });
              send({ type: 'done', finish_reason: 'implementation_incomplete' });
              continueLoop = false;
            }
          } else if (!visible) {
            if (!recovery.count('NO_ANSWER')) {
              retry('NO_ANSWER', 'No visible answer. Continue pending work or report the observed result.');
            } else {
              const error = 'The model returned no visible answer after a retry. The task remains unfinished.';
              sendContent(error);
              send({ type: 'task_result', status: 'BLOCKED', content: error });
              send({ type: 'done', finish_reason: 'empty_response' });
              continueLoop = false;
            }
          } else if (!outcome.answerOnly && !assessment && toolCallCount > 0 && assistantText.trim() && halfStopNudgeCount < MAX_HALF_STOP_NUDGES && HALF_STOP_RE.test(assistantText) && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText)) {
            // Codex-style persistence: the model used tools and then ended its turn by
            // asking the user whether to continue. Inject a synthetic nudge and re-loop
            // so the model finishes the task without bouncing back to the user.
            // Skip when the model has explicitly declared BLOCKED / NEEDS-INPUT —
            // that's a valid terminal state, not a stall to recover from.
            console.log('[chat] half-stop detected');
            retry('ACTION_REQUIRED', 'Continue the original task with tools. Verify before summarizing.');
            // keep continueLoop = true
          } else if (!outcome.answerOnly && !assessment && assistantText.trim() && halfStopNudgeCount < MAX_HALF_STOP_NUDGES && EXPLICIT_OFFER_RE.test(assistantText) && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText)) {
            // Explicit-offer stop: model said "if you want, I can now X" or "I can now produce Y"
            // without prior server tool calls (e.g. after analysing browser-ext snapshot data).
            // Fire the same nudge regardless of toolCallCount — user should never need to type "proceed".
            console.log('[chat] explicit-offer stop detected');
            retry('ACTION_REQUIRED', 'Do not offer and wait. Execute the requested action now.');
            // keep continueLoop = true
          } else if (completionRequested && holdAnswer && !requiresUserActionThisTurn
            && needsAction
            && halfStopNudgeCount >= MAX_HALF_STOP_NUDGES) {
            const error = 'Execution blocked: the assistant stopped without performing the promised action.';
            send({ type: 'error', code: 'action_incomplete', error });
            send({ type: 'task_result', status: 'BLOCKED', content: error });
            send({ type: 'done', finish_reason: 'action_incomplete' });
            continueLoop = false;
          } else if (holdAnswer && completionRequested && !requiresUserActionThisTurn && assistantText.trim() && halfStopNudgeCount < MAX_HALF_STOP_NUDGES && needsAction && !(outcome.recoverChange && !_inlineMediaTurn && !declaredWorkNudgeFired && DECLARED_WORK_RE.test(assistantText)) && !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText)) {
            // Forward-promise stop: model said "I'll do X" / "Let me try Y" but never
            // actually called the tool. Nudge it to execute that promised step now.
            // Skip when the text is a mutation-artifact declaration AND no mutation
            // landed — the (harder) declared-work branch below will fire instead with
            // a tool-choice pin, so we don't burn a soft-nudge slot on the same stall.
            // Also skip on BLOCKED / NEEDS-INPUT — model has declared a terminal state.
            if (!_inlineMediaTurn) promisedAt = toolCallCount;
            console.log('[chat] forward-promise stop detected');
            retry('ACTION_REQUIRED', outcome.answerOnly
              ? 'Answer the original request now. Use relevant evidence. Do not perform an unrequested action just because you mentioned it.'
              : 'Do that step NOW with tools, not narration.');
            // keep continueLoop = true
          } else if (
            completionRequested && outcome.recoverChange && !declaredWorkNudgeFired &&
            (!managementToolUsed || codeMutationUsed) &&
            !_inlineMediaTurn &&
            !hasMutation() &&
            assistantText.trim() &&
            !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText) &&
            // Look ANYWHERE in the assistant text for a stated intent to build/write
            // an artifact. Combines first-person ("I'll build/write/create/rewrite …"),
            // gerund ("Building it now", "Writing the file"), and third-person
            // deferral ("the next action is to write …") phrasings. This catches the
            // stall pattern where the model narrates imminent work — often mid-message
            // rather than at the very end — and then finishes the turn without any
            // mutation. Repro: fauna-30-Page-Strategy-Report-Rewrite transcript
            // indices 9 and 11 (model said "I'll build a fully rewritten 30-page
            // docx" and "Building it now" but only issued read/inspection tools).
            DECLARED_WORK_RE.test(assistantText)
          ) {
            // Declared-work-without-mutation guard: the assistant stated it would
            // build/write/create/rewrite an artifact but the turn ended with zero
            // mutating tool calls. Assistant prose alone cannot authorize a change.
            declaredWorkNudgeFired = true;
            forceToolChoice = 'fauna_write_file';
            if (managedOnly && catalogPolicyAllows('fauna_write_document')) forceToolChoice = 'fauna_write_document';
            console.log('[chat] declared-work-without-mutation detected — forcing real mutation next iteration');
            // Coach the model toward the "generator script → shell exec" pattern
            // for large artifacts. A monolithic fauna_write_file call for a
            // 30-page docx serialises 15–25k tokens of tool-call arguments in a
            // single upstream stream, which routinely exceeds *upstream provider*
            // timeouts (not ours — v2.0.11 rip'd our local cap; see the
            // "no application-level watchdog" comment above the for-await) and
            // aborts. Repro: msg 15 of the Stalled-DOCX-Rewrite-Attempts
            // transcript. In msg 5 of the SAME conversation the model naturally
            // used this chunking pattern (build_report.py written, then
            // python3 build_report.py) and it succeeded in a few seconds — this
            // nudge just reminds it to reuse that pattern when the guard
            // forces mutation.
            if (managedOnly) retry('ARTIFACT', 'Use the managed document writer for supported formats. Otherwise explain the missing destination.');
            else retry('ARTIFACT', 'Write now using fauna_write_file. For large artifacts split into a small generator script then fauna_shell_exec.');
            // keep continueLoop = true
          } else if (
            enableDynamicWidgets &&
            !widgetEmittedThisTurn &&
            widgetClaimNudges < MAX_WIDGET_CLAIM_NUDGES &&
            assistantText.trim() &&
            !/^\s*(?:BLOCKED|NEEDS-INPUT)\s*:/i.test(assistantText) &&
            /\b(?:i\s+(?:rebuilt|made|created|attached|built|added|wired up|put together)\s+(?:it|the|a|an|this|that)?[^.\n]{0,60}(?:widget|viewer|3d|interactive|rotatable|scene|model|dashboard|playground|simulator)|here(?:'s|\s+is)\s+(?:the|your|a|an)?[^.\n]{0,40}(?:widget|3d\b|viewer|interactive|rotatable|scene)|i(?:'ve| have)\s+(?:rebuilt|attached|emitted|rendered|added|created)\s+(?:it|the|a|an)?[^.\n]{0,40}(?:widget|viewer|3d|scene|interactive))/i.test(assistantText)
          ) {
            // Widget-claim verifier: assistant text says it produced/rebuilt
            // a widget but no `fauna_emit_widget` tool call landed this turn.
            // Force a re-prompt with tool_choice pinned to the emit tool so
            // the model has to back its claim with an actual artifact.
            widgetClaimNudges++;
            console.log('[chat] widget-claim without emit detected — forcing re-emit (' + widgetClaimNudges + '/' + MAX_WIDGET_CLAIM_NUDGES + ')');
            retry('WIDGET', 'Widget not emitted. Call fauna_emit_widget with HTML, JS and tools now.');
            forceEmitWidgetNext = true;
            // keep continueLoop = true
          } else if (
            toolCallCount === 0 &&
            assistantText.trim() &&
            /```\s*(?:shell-output|write-file|shell-exec)\b/i.test(assistantText) &&
            !/(save|write|persist|create)\s+(?:it|this|the|spec|file|to|in)/i.test(_lastUserQuery)
          ) {
            // Fake-execution guard: assistant emitted markdown fenced content
            // (shell-output, write-file, shell-exec) WITHOUT any corresponding tool calls,
            // AND there's no "save/write/persist" in the user's recent request.
            // This is usually harmless (showing example code). Skip this guard if the user
            // explicitly asked for a save/write operation — those get the stronger guard below.
            // keep continueLoop = false — just emit as-is; this is informational content
          } else if (
            toolCallCount === 0 &&
            assistantText.trim() &&
            completionRequested && outcome.recoverChange && /```\s*(?:shell-output)\b/i.test(assistantText) &&
            (/(save|write|persist|create|store|put|export|generate|output|commit|deploy|build)\s+(?:it|this|the|spec|file|to|in|docs|folder|project|directory)/i.test(_lastUserQuery) || /(save|write|store|persist|put|export|generate|output).{0,30}(?:docs|folder|file|directory)/i.test(_lastUserQuery))
          ) {
            // CRITICAL: fake-execution claim for a SAVE/CREATE operation. User asked to
            // save/write/export/generate to a folder/file, but assistant emitted a fake shell-output
            // block WITHOUT calling fauna_write_file or fauna_apply_patch. This is the
            // Fauna hallucination bug — assistant pretends success but nothing happened.
            // Force the model to use the actual tool with pinned tool_choice.
            console.log('[chat] fake-save-execution detected (shell-output without tool call) — forcing fauna_write_file with tool_choice constraint');
            retry('NO_WRITE', 'Markdown did not save anything. Call fauna_write_file or fauna_apply_patch with exact path and content.');
            forceToolChoice = 'fauna_write_file';
            // keep continueLoop = true
          } else if (
            circuitRequested &&
            circuitHandauthNudges < MAX_CIRCUIT_HANDAUTH_NUDGES &&
            assistantText.trim() &&
            /<svg\b/i.test(assistantText) &&
            !/data-fauna-(?:circuit|pcb)/.test(assistantText)
          ) {
            // Hand-authored-circuit verifier: the model put an <svg> schematic
            // in its reply for a circuit request, but it lacks the engine's
            // provenance marker — so it was hand-drawn, not produced by
            // fauna_render_circuit. Re-prompt once to force a real render.
            circuitHandauthNudges++;
            console.log('[chat] hand-authored circuit SVG detected (no engine provenance marker) — forcing real render (' + circuitHandauthNudges + '/' + MAX_CIRCUIT_HANDAUTH_NUDGES + ')');
            retry('CIRCUIT', 'No hand-drawn SVG. Call fauna_render_circuit({doc}); end with one gen-ui SVG block containing its exact returned svg.');
            // keep continueLoop = true
          } else if (
            diagramRequested &&
            assistantText.trim() &&
            /<svg\b/i.test(assistantText) &&
            !/data-fauna-diagram="v1"/.test(assistantText)
          ) {
            // Hand-authored editorial diagram verifier: the model drew its own SVG
            // instead of calling fauna_render_diagram. Nudge once.
            diagramRequested = false; // only one nudge
            console.log('[chat] hand-authored editorial SVG detected (no data-fauna-diagram marker) — forcing fauna_render_diagram');
            retry('DIAGRAM', 'Use 4px grid, orthogonal connectors, data-fauna-diagram="v1", role="img", aria-labelledby, title and desc IDs. Call fauna_check_diagram then fauna_render_diagram. End with returned gen-ui HTML, not raw SVG.');
            // keep continueLoop = true
          } else if (
            toolCallCount === 0 &&
            assistantText.trim() &&
            /(?:now\s+(?:replacing|fixing|updating|adding|creating|generating|writing)|let\s+me\s+(?:replace|fix|update|add|create|generate|write)|going\s+to\s+(?:replace|fix|update|add|create|generate|write))\s+[^.!?\n]*(?:file|code|emoji|component|page|section|batch)/i.test(assistantText) &&
            completionRequested && outcome.recoverChange && assistantText.split('\n').length <= 3 &&
            (/(replace|fix|update|add|create|generate|write|build)\s+(?:all|the|every)\s+/i.test(_lastUserQuery) || /(replace|fix|update|build)\s+(?:emoji|icon|component|all)/i.test(_lastUserQuery))
          ) {
            // Forward-operation incomplete: assistant claimed to start a batch operation
            // ("Now replacing...", "Let me fix...") but the response is too short (<=3 lines)
            // and no tool calls were made. This indicates mid-sentence termination or
            // hallucination of an upcoming operation without executing it.
            // Force completion with actual tool calls.
            console.log('[chat] incomplete-batch-operation detected (forward claim + no tools + short response) — forcing multi-tool retry');
            retry('BATCH', 'Execute the requested batch with tool calls now, not narration.');
            forceToolChoice = 'fauna_write_file';
            // keep continueLoop = true
          } else if (
            toolCallCount === 0 &&
            assistantText.trim() &&
            /(?:successfully|completed|added|created|saved|written|generated|replaced|updated|deployed)\s+(?:to|at|in)?\s+(?:docs|folder|file|project|repository)/i.test(assistantText) &&
            !/\b(?:would|could|should|may|might|will)\b/i.test(assistantText)
          ) {
            // Meta-claim hallucination: assistant claims successful execution
            // ("Successfully saved to...", "Added to project", "Written to file")
            // but never called any tool. This is a direct false claim.
            if (completionRequested && outcome.recoverChange) {
              retry('NO_WRITE', 'No file written. Use fauna_write_file or fauna_apply_patch with exact path and content.');
              forceToolChoice = 'fauna_write_file';
            } else {
              retry('NO_WRITE', 'No action was observed. Correct the unsupported claim without taking an unrequested action.');
            }
            // keep continueLoop = true
          } else if (isOrchestratorTurn && assistantText.trim() && orchestratorNudgeCount < 2 && (() => {
            // Detect three orchestrator failure modes:
            //   (1) no [DELEGATE:...] block at all
            //   (2) [DELEGATE:] blocks present but every target is an
            //       unknown sub-agent (model invented a name) — the client
            //       silently drops these so the user sees a stalled reply
            //   (3) hallucinated function-calling JSON ({"name":"x",...})
            //       leaked into the visible text, even alongside a valid block
            const delegRe = /\[DELEGATE:(?:agents\/)?([\w-]+)\]/gi;
            const names = []; let m;
            while ((m = delegRe.exec(assistantText)) !== null) names.push(m[1]);
            const knownSet = new Set(orchestratorSubAgentNames);
            const validNames = orchestratorSubAgentNames.length
              ? names.filter(n => knownSet.has(n))
              : names; // no manifest sub-agents → can't validate, trust the model
            const invalidNames = orchestratorSubAgentNames.length
              ? names.filter(n => !knownSet.has(n))
              : [];
            const hasHallucinatedToolJson = /\{\s*"name"\s*:\s*"[\w-]+"\s*,\s*"(?:arguments|parameters)"\s*:/i.test(assistantText);
            const noValid = validNames.length === 0;
            return noValid || hasHallucinatedToolJson || invalidNames.length > 0;
          })()) {
            // Orchestrator emitted prose / hallucinated tool-call JSON / unknown
            // sub-agent names instead of a real, executable [DELEGATE:...] block.
            // Coach it and re-loop. JSON like `{"name":"x","arguments":{}}` is
            // NOT a tool call; it does nothing.
            orchestratorNudgeCount++;
            const delegRe2 = /\[DELEGATE:(?:agents\/)?([\w-]+)\]/gi;
            const namesEmitted = []; let mm;
            while ((mm = delegRe2.exec(assistantText)) !== null) namesEmitted.push(mm[1]);
            const invalid = orchestratorSubAgentNames.length
              ? namesEmitted.filter(n => !orchestratorSubAgentNames.includes(n))
              : [];
            console.log(`[chat] orchestrator delegation invalid — nudging (${orchestratorNudgeCount}/2). emitted=${JSON.stringify(namesEmitted)} valid=${JSON.stringify(orchestratorSubAgentNames)}`);
            const validList = orchestratorSubAgentNames.length
              ? '\n\nYour ONLY valid sub-agents are: ' + orchestratorSubAgentNames.map(n => '`agents/' + n + '`').join(', ') + '. Use these names EXACTLY — any other name will be silently dropped.'
              : '';
            const invalidNote = invalid.length
              ? '\n\nYou tried to delegate to ' + invalid.map(n => '`' + n + '`').join(', ') + ' which do not exist.'
              : '';
            retry('DELEGATE', 'No callable tools. Emit only [DELEGATE:agents/<exact-sub-agent-name>]concise task[/DELEGATE] blocks, not JSON or prose.', invalidNote + validList);
            // keep continueLoop = true
          } else {
            // ── Autonomous-mode terminal gates ──────────────────────────
            // 1. DONE/BLOCKED/NEEDS-INPUT marker check (one retry only).
            // 2. QA gate: when marker is DONE: and a qa.command is set,
            //    run it once and re-loop if it fails.
            // Only engage when the model produced terminal text and we have
            // not been re-prompting for half-stops or narration.
            if (toolReport && !requiresUserActionThisTurn) {
              assistantText = assistantText.replace(MARKER_RE, 'BLOCKED:');
            }
            const detectedFinalMarker = finalStatusFromText(assistantText);
            const modelRequiredInput = requiredInputActionFromText(assistantText);
            if (modelRequiredInput && !requiresUserActionThisTurn) {
              const pause = durableRunId && runStore
                ? runStore.pause(durableRunId, { type: 'user_action', prompt: modelRequiredInput.prompt || modelRequiredInput.title, payload: modelRequiredInput })
                : null;
              requiresUserActionThisTurn = pause ? { ...modelRequiredInput, pauseId: pause.id } : modelRequiredInput;
              send({ type: 'requires_user_action', action: requiresUserActionThisTurn });
            }
            if (optionalFailure && completionRequested && !requiresUserActionThisTurn) {
              assistantText += '\n\nAn optional check failed. These findings are based on inspection, not a passing test. See Activity for details.';
            }
            const finalMarker = autonomousMode
              ? (requiresUserActionThisTurn ? 'NEEDS-INPUT' : detectedFinalMarker) : null;

            // Helper: run the deploy gate (if configured + approved + not yet
            // run) before emitting 'done'. Returns true when the deploy
            // failed and the loop should continue, false when we should
            // finalize the stream.
            const tryDeployGate = async () => {
              if (!autonomousMode || finalMarker !== 'DONE' || !deployCommand || deployRan || outcome.answerOnly || (assessment && !codeMutationUsed)) {
                return false;
              }
              deployRan = true;
              console.log('[chat] autonomous deploy gate: running `' + deployCommand + '`');
              try {
                send({ type: 'tool_call', name: 'autonomous_deploy_gate', args: { command: deployCommand } });
                const deployResultJson = await selfToolContext.runShell({
                  command: deployCommand,
                  cwd: _projectRecord?.rootPath || undefined,
                  reason: 'autonomous deploy gate',
                });
                let parsed = null;
                try { parsed = JSON.parse(deployResultJson); } catch (_) {}
                const deployOk = parsed && (parsed.ok === true || parsed.exitCode === 0);
                deployResultSummary = {
                  ok: !!deployOk,
                  exitCode: parsed?.exitCode ?? null,
                  command: deployCommand,
                };
                send({ type: 'tool_result', name: 'autonomous_deploy_gate', result: deployResultJson });
                if (deployOk) return false;
                retry('DEPLOY', 'Deployment failed. Resolve before DONE: or report BLOCKED: with cause.',
                  { command: deployCommand, output: (deployResultJson || '(no output)').slice(0, 4000) });
                return true;
              } catch (deployErr) {
                console.warn('[chat] autonomous deploy gate threw:', deployErr?.message || deployErr);
                deployResultSummary = { ok: false, error: deployErr?.message || String(deployErr), command: deployCommand };
                return false; // hard failure — let the stream finalize, surface in run log
              }
            };

            const tryStopHookGate = async () => {
              if (!autonomousMode || finalMarker !== 'DONE' || stopHooksRan) {
                return false;
              }
              stopHooksRan = true;
              const stopHooks = await runHooks(customizationRecords, 'Stop', {
                finalStatus: finalMarker,
                finalMessage: assistantText,
                agentName: agentName || null,
                conversationId: req.body?.conversationId || null,
                toolCallCount,
                qaResult: qaResultSummary,
                deployResult: deployResultSummary,
              }, { cwd: workspaceRoot });
              stopHookResultSummary = {
                ok: !!stopHooks.ok,
                count: stopHooks.count,
                blocked: !!stopHooks.blocked,
                stopReason: stopHooks.stopReason || '',
              };
              if (stopHooks.systemMessages?.length) {
                for (const message of stopHooks.systemMessages) {
                  if (message) allMessages.push({ role: 'system', content: String(message) });
                }
              }
              if (!stopHooks.blocked) return false;
              retry('HOOK', 'A Stop hook blocked DONE:. Resolve and verify again or report BLOCKED: with cause.',
                (stopHooks.stopReason || 'Stop hook blocked completion.').slice(0, 4000));
              return true;
            };

            if (autonomousMode && assistantText.trim() && !finalMarker && !markerNudgeFired) {
              markerNudgeFired = true;
              console.log('[chat] autonomous: missing terminal marker — nudging once');
              retry('MARKER', 'Start with DONE: only if verified, BLOCKED: or NEEDS-INPUT: on its own line.');
              // keep continueLoop = true
            } else if (autonomousMode && finalMarker === 'DONE' && !verificationNudgeFired && !hasDoneEvidence()) {
              verificationNudgeFired = true;
              console.log('[chat] autonomous: DONE without verification evidence — nudging once');
              retry('EVIDENCE', 'No successful host action supports DONE:. Check now or report BLOCKED: with cause.');
            } else if (autonomousMode && finalMarker === 'DONE' && !hasDoneEvidence()) {
              assistantText = 'BLOCKED: No successful host check or tool action supports completion.';
              sendContent(assistantText);
              send({ type: 'task_result', status: 'BLOCKED', content: assistantText });
              send({ type: 'done', finish_reason: 'verification_missing' });
              break;
            } else if (autonomousMode && finalMarker === 'BLOCKED' && !blockedEvidenceNudgeFired && !hasBlockedEvidence(assistantText)) {
              blockedEvidenceNudgeFired = true;
              console.log('[chat] autonomous: BLOCKED without blocker evidence — nudging once');
              retry('BLOCKER', 'BLOCKED: without concrete blocker evidence. Attempt if safe; cite failure or use NEEDS-INPUT: for a required decision.');
            } else if (autonomousMode && finalMarker === 'DONE' && deployCommand && !deployRan && !outcome.answerOnly && (!assessment || codeMutationUsed)) {
              // DONE: with no QA configured but a deploy gate exists.
              const deployFailed = await tryDeployGate();
              if (deployFailed) {
                // keep continueLoop = true
              } else if (await tryStopHookGate()) {
                // keep continueLoop = true
              } else {
                continueLoop = false;
              }
            } else if (autonomousMode && finalMarker === 'DONE' && await tryStopHookGate()) {
              // keep continueLoop = true
            } else {
              if (documentReceipt && completionRequested && !requiresUserActionThisTurn) {
                send({ type: 'artifact_created', path: documentReceipt.path, artType: artifactTypeForPath(documentReceipt.path) });
              }
              if (!autonomousMode && holdAnswer) sendContent(assistantText);
              if (!autonomousMode && (browserVerificationRequired || (extensionRoot && uiChangeDetected)
                || taskCoverage?.hasItems() || coverageRejection || detectedFinalMarker === 'BLOCKED' || codeMutationUsed || appReceipt)) {
                send({ type: 'task_result',
                  status: requiresUserActionThisTurn ? 'NEEDS-INPUT' : completionRequested ? 'DONE' : 'BLOCKED',
                  content: assistantText,
                  verification: { ...(qaResultSummary || {}),
                    ...(browserVerificationRequired ? { browser: browserVerification }
                      : extensionRoot && uiChangeDetected ? { runtime: { kind: 'browser-extension', verified: false } } : {}) },
                });
              }
              if (!autonomousMode) send({ type: 'done',
                finish_reason: requiresUserActionThisTurn ? 'awaiting_user_action' : finishReason, usage: streamUsage || null,
                reasoning: sawReasoning ? { durationSeconds: reasoningStart ? Math.round((Date.now() - reasoningStart) / 1000) : null } : null
              });
              continueLoop = false;
            }

            // Once-per-run: when autonomous mode terminates, write a JSONL log
            // entry and fire a cheap no-tools reflection turn that extracts
            // 0-3 short lessons into long-term memory. Failures here must not
            // affect the user-visible response.
            if (autonomousMode && !continueLoop) {
              if (holdAnswer) sendContent(assistantText);
              const finalStatus = finalMarker || 'UNMARKED';
              send({ type: 'task_result', status: finalStatus, content: assistantText,
                verification: browserVerificationRequired ? { ...(qaResultSummary || {}), browser: browserVerification } : qaResultSummary });
              send({ type: 'done',
                finish_reason: requiresUserActionThisTurn ? 'awaiting_user_action' : finishReason, usage: streamUsage || null,
                reasoning: sawReasoning ? { durationSeconds: reasoningStart ? Math.round((Date.now() - reasoningStart) / 1000) : null } : null,
              });
              try {
                appendAutonomousRunLog(projectId, {
                  convId: req.body?.conversationId || null,
                  model,
                  toolCallCount,
                  finalStatus,
                  qaResult: qaResultSummary,
                  deployResult: deployResultSummary,
                  stopHookResult: stopHookResultSummary,
                  durationMs: Date.now() - autonomousStartedAt,
                  startedAt: autonomousStartedAt,
                });
              } catch (e) { console.warn('[chat] autonomous run log failed:', e?.message || e); }

              // Fire reflection in the background — do not await; it must not
              // block the SSE 'done' that already fired above.
              if (!isolateContext && !isDelegation && projectId && finalStatus === 'DONE'
                && !_projectRecord?.memoryConfig?.requireApproval) (async () => {
                try {
                  const transcriptForReflection = allMessages
                    .filter(m => m.role !== 'system')
                    .slice(-12)
                    .map(m => `[${m.role}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`)
                    .join('\n').slice(0, 8000);
                  const reflection = await selfToolContext.callLLM({
                    system: 'You extract durable lessons from agent transcripts. Output STRICT JSON of the form {"facts":[{"text":"...","category":"preference|fact|decision|context"}]} with 0 to 3 short, specific lessons. No prose, no markdown, JSON only.',
                    user: 'Final status: ' + finalStatus + '\n\nRecent transcript:\n' + transcriptForReflection,
                    maxTokens: 400,
                    temperature: 0.2,
                  });
                  const jsonMatch = String(reflection || '').match(/\{[\s\S]*\}/);
                  if (!jsonMatch) return;
                  const parsed = JSON.parse(jsonMatch[0]);
                  const facts = Array.isArray(parsed?.facts) ? parsed.facts.slice(0, 3) : [];
                  for (const f of facts) {
                    if (f && typeof f.text === 'string' && f.text.trim()) {
                      const result = factsRemember(f.text.trim(), { category: 'context', containerTag: factScope,
                        kind: 'dynamic', sourceTurnId: durableRunId });
                      if (!result.ok) console.warn('[chat] reflection not saved:', result.error);
                    }
                  }
                } catch (e) { console.warn('[chat] reflection failed:', e?.message || e); }
              })();
            }

            // Failure→fix learning (headroom `learn`): pair each failed tool
            // call with the next successful one and persist the concrete
            // correction (wrong path → right path, failed cmd → working cmd)
            // as a fact, so future turns avoid the same wasted retries. Pure +
            // LLM-free, so it's safe to run synchronously at end-of-loop.
            if (!continueLoop && !isolateContext && !isDelegation && !isCLI && projectId
              && !_projectRecord?.memoryConfig?.requireApproval && Array.isArray(allMessages)) {
              try {
                const corrections = extractCorrections(allMessages);
                let savedCorrections = 0;
                for (const c of corrections) {
                  const result = factsRemember(c.text, { category: 'context', containerTag: factScope,
                    kind: 'dynamic', sourceTurnId: durableRunId });
                  if (result.ok) savedCorrections++;
                  else console.warn('[chat] correction not saved:', result.error);
                }
                if (savedCorrections) console.log(`[chat] failure-learning saved ${savedCorrections} correction(s)`);
              } catch (e) { console.warn('[chat] failure-learning failed:', e?.message || e); }
            }

            // Phase 1: generic auto-extraction. Runs at end-of-loop for any
            // project whose memoryConfig.autoExtract is 'every-turn'. Cheap,
            // fire-and-forget, gated to avoid duplicate work in sub-agent and
            // CLI calls.
            if (!continueLoop && !isolateContext && !isDelegation && !isCLI && projectId && _projectRecord) {
              const _mcfg = _projectRecord.memoryConfig || {};
              if (_mcfg.autoExtract === 'every-turn' && Array.isArray(allMessages) && allMessages.length >= 2) {
                (async () => {
                  try {
                    const aiCaller = (prompt) => selfToolContext.callLLM({
                      user: prompt, maxTokens: 800, temperature: 0.2,
                    });
                    const r = await extractMemoryFacts({
                      messages: allMessages,
                      projectId,
                      conversationId: req.body?.conversationId || null,
                      aiCaller,
                      autoApprove: _mcfg.requireApproval !== true,
                    });
                    if (r.applied || r.proposals.length) {
                      try { send({ type: 'memory_proposal', applied: r.applied, pending: r.proposals.filter(p => p.status === 'pending').length }); } catch (_) {}
                      console.log(`[chat] memory-extractor: applied=${r.applied} skipped=${r.skipped} pending=${r.proposals.filter(p => p.status === 'pending').length}`);
                    }
                  } catch (e) { console.warn('[chat] memory-extractor failed:', e?.message || e); }
                })();
              }
            }

            // VS Code-like background compaction. Tool activity warms the prompt
            // cache, so summarize around 80% context usage; cold requests wait until
            // 90%. Low-context turns do not spend a second model call on a summary.
            //
            // Only run when: not a delegation (sub-agents manage their own context),
            // not CLI (no persistent conv), a persistent conversationId exists (the
            // client has somewhere to store the summary — no point burning tokens on
            // anonymous/one-shot requests, including test harnesses), at least 6
            // messages exist (enough to summarize), and the turn completed normally.
            const summarizableMessages = allMessages.filter(message => message.name !== 'task_requirements');
            const backgroundContextTokens = estimateTokens(
              summarizableMessages.filter(message => message.role !== 'system'));
            const shouldSummarizeInBackground = shouldStartBackgroundCompaction({
              contextTokens: backgroundContextTokens,
              capacityTokens: budget.hardBodyCeiling,
              cacheWarm: toolCallCount > 0,
            });
            const backgroundSummaryAnchor = createSummaryAnchor(messages.at(-1));
            const skipFailedBackgroundCompaction = shouldSkipFailedCompaction(
              storedConversation?.contextCompaction,
              backgroundSummaryAnchor,
            );
            if (!isolateContext && !isDelegation && !isCLI && !upstreamAbort.signal.aborted &&
                req.body?.conversationId &&
                client && summarizableMessages.length >= 6 && shouldSummarizeInBackground &&
                !skipFailedBackgroundCompaction) {
              const _summarizeSnap = summarizableMessages
                .filter(m => m.role !== 'system')
                .slice(-24); // cap at last 24 non-system msgs (cheap window)
              const summaryUpdatedAt = Date.now();
              const summaryAnchor = backgroundSummaryAnchor;
              (async () => {
                try {
                  const summary = await withTimeout(
                    summarizeHistory(_summarizeSnap, {
                      client, model: 'gpt-4o-mini', previousSummary: effectiveContextSummary,
                    }), 20_000, 'Proactive context summary',
                  );
                  if (summary && summary.length > 50) {
                    const compaction = {
                      source: 'background',
                      outcome: 'model',
                      attemptedAt: summaryUpdatedAt,
                      attemptedAnchor: summaryAnchor,
                      rounds: _summarizeSnap.length,
                    };
                    const saved = await persistSummary(summary, summaryUpdatedAt, summaryAnchor, compaction);
                    if (saved && !res.writableEnded) send({
                      type: 'context_summary_updated',
                      summary,
                      updatedAt: summaryUpdatedAt,
                      anchor: summaryAnchor,
                      compaction,
                    });
                    console.log(`[chat] proactive summary updated (${_summarizeSnap.length} msgs → ${summary.length} chars, sent=${!res.writableEnded})`);
                  } else {
                    console.warn('[chat] proactive summary was empty; previous summary preserved');
                    await persistSummary(effectiveContextSummary, summaryUpdatedAt, effectiveContextSummaryAnchor, {
                      source: 'background',
                      outcome: 'failed',
                      attemptedAt: summaryUpdatedAt,
                      attemptedAnchor: summaryAnchor,
                      rounds: _summarizeSnap.length,
                    });
                  }
                } catch (e) {
                  console.warn('[chat] proactive summary failed:', e?.message || e);
                  await persistSummary(effectiveContextSummary, summaryUpdatedAt, effectiveContextSummaryAnchor, {
                    source: 'background',
                    outcome: 'failed',
                    attemptedAt: summaryUpdatedAt,
                    attemptedAnchor: summaryAnchor,
                    rounds: _summarizeSnap.length,
                  });
                }
              })();
            }
          }
        }
      }
      // ── Trace: loop completed normally ───────────────────────────────
      if (!blockedResult && !requiresUserActionThisTurn && !toolsLockedForFinalResponse && browserVerificationRequired && !passedBrowserVerification(browserVerification) && !upstreamAbort.signal.aborted) {
        const error = browserVerification?.error || qaResultSummary?.browser?.error
          || 'Mandatory post-edit in-app browser journey is unverified';
        send({ type: 'task_result', status: 'BLOCKED', content: error,
          verification: { ...(qaResultSummary || {}), ok: false, browser: browserVerification || { ok: false, error } },
        });
      }
      const efficiencySummary = { ...efficiencySnapshot(), providerUsage: { ...turnUsage } };
      console.log('[chat] efficiency ' + JSON.stringify(efficiencySummary));
      if (_traceLedgerFile) tracer.done({ aborted: upstreamAbort.signal.aborted, totalTurns: efficiency.modelRounds, totalTools: toolCallCount, durationMs: Date.now() - autonomousStartedAt });
      if (durableRunId && runStore && !requiresUserActionThisTurn) {
        if (defect.incident) runStore.update(durableRunId, { defectEvidence: defect.snapshot() });
        if (pageIssue) runStore.update(durableRunId, { pageIssue: { ...pageIssue,
          code: browserVerification?.code, verified: !blockedResult && passedBrowserVerification(browserVerification)
            && browserVerification.url === pageIssue.target } });
        const verification = browserVerificationRequired
          ? { ...(qaResultSummary || {}), browser: browserVerification,
            ok: qaResultSummary?.ok !== false && passedBrowserVerification(browserVerification) }
          : qaResultSummary;
        if (blockedResult) runStore.update(durableRunId, { unfinished: { root: verificationProjectRoot,
          browser: browserVerificationRequired, changed: codeMutationUsed || !!resumedWork?.changed, defect: defect.snapshot() } });
        runStore.setStatus(durableRunId, upstreamAbort.signal.aborted ? 'cancelled' : blockedResult || verification?.ok === false ? 'failed' : 'completed',
          { totalTurns: efficiency.modelRounds, totalTools: toolCallCount, verification, efficiency: efficiencySummary });
      }
    } catch (err) {
      // Suppress noise from intentional aborts (Stop button / client disconnect).      // Only treat as abort if we actually aborted the controller — checking the
      // error message text alone is too loose and swallows real upstream errors
      // whose messages happen to mention "abort".
      if (upstreamAbort.signal.aborted) {
        console.log('[chat] upstream aborted by client');
        if (_traceLedgerFile && tracer) tracer.done({ aborted: true, totalTools: toolCallCount, durationMs: Date.now() - autonomousStartedAt });
        if (durableRunId && runStore) runStore.setStatus(durableRunId, 'cancelled', { totalTools: toolCallCount });
      } else {
        try { send({ type: 'error', error: err.message }); } catch (_) {}
        send({ type: 'task_result', status: 'BLOCKED', content: 'Execution failed: ' + err.message });
        if (durableRunId && runStore) runStore.setStatus(durableRunId, 'failed', { error: err.message });
      }
    } finally {
      if (browserScope) browserApi.release(browserScope);
      if (durableRunId && runStore) {
        try {
          const checkpoint = buildRunCheckpoint(runStore.get(durableRunId), {
            observations: checkpointObservations, outputs: checkpointOutputs,
            coverage: taskCoverage?.hasItems() ? taskCoverage.report({ shadow: true }) : null,
          });
          if (checkpoint) runStore.update(durableRunId, { checkpoint });
          const finalRun = runStore.get(durableRunId);
          if (['completed', 'failed', 'cancelled'].includes(finalRun?.status)) {
            await releasePinnedOutputs(durableRunId);
          }
        } catch (error) {
          console.warn('[chat] Unable to persist run checkpoint:', error.message);
        }
      }
      if (subagentStarted && subagentStopPayload) {
        try {
          const stopHooks = await runHooks(customizationRecords, 'SubagentStop', {
            ...subagentStopPayload,
            aborted: !!upstreamAbort.signal.aborted,
          }, { cwd: workspaceRoot });
          if (stopHooks.blocked && !res.writableEnded) {
            send({ type: 'error', error: stopHooks.stopReason || 'SubagentStop hook blocked this delegation result.' });
          }
        } catch (hookErr) {
          console.warn('[chat] SubagentStop hook failed:', hookErr?.message || hookErr);
        }
      }
      try { res.off('close', detachClient); } catch (_) {}
      try { unsubscribeRunControls(); } catch (_) {}
      clearInterval(_sseHeartbeat);
    }

    if (!res.writableEnded) res.end();
  }
}
