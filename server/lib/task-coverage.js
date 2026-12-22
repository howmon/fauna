import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { commandWithPackageScript } from './dev-server-registry.js';
import { passedBrowserVerification } from '../../lib/browser-verification.js';
import { scrubSecrets } from './redactor.js';
import { isImplementationIntent } from './task-requirements.js';

const STATUSES = new Set(['pending', 'implemented', 'verified', 'deferred', 'blocked']);
const KINDS = new Set(['required', 'duplicate', 'already-resolved', 'suggestion']);
const TARGETS = new Set(['behavior', 'static', 'browser']);
const ENVIRONMENT_FILES = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json'];
const BEHAVIOR_COMMAND = /^(?:\S*[/\\])?(?:vitest\s+(?:run|--run)\b|jest\b|pytest\b|node\s+--test\b|bun\s+test\b|python\d*\s+-m\s+(?:pytest|unittest)\b|php\s+artisan\s+test\b|cargo\s+test\b|go\s+test\b|mvn\s+test\b|gradle\s+test\b)/;
const STATIC_COMMAND = /^(?:\S*[/\\])?(?:node\s+--check\b|tsc\b|eslint\b|biome\s+check\b|vite\s+build\b|next\s+build\b|webpack\b|rollup\b|esbuild\b|python\d*\s+-m\s+py_compile\b|cargo\s+(?:check|build)\b|go\s+(?:vet|build)\b|dotnet\s+build\b)/;
const EXCLUSION_PATTERN = /(?:^|[.!?\n]\s*)(?:please\s+)?leave\s+`?([\w./\\-]+)`?\s+unchanged(?:\s+for\s+now)?(?=\s*(?:[.!?\n]|$|and\s+report\b))/gi;
const requestText = text => String(text || '').replace(/```[\s\S]*?```/g, '');

export function hasUserFileDeferral(text) {
  return Boolean(requestText(text).match(EXCLUSION_PATTERN));
}

export function createTaskCoverage({ root, previous = null, currentRequest = '' }) {
  root = fs.realpathSync(root);
  let revision = 0;
  const items = new Map();
  const checks = new Map();
  const request = requestText(currentRequest);
  const mentionedFiles = new Set((request.match(/[\w./\\-]+/g) || []).map(word =>
    path.relative(root, path.resolve(root, word.replace(/\.$/, '')))));
  const publicationRequest = /^(?:please\s+)?(?:update|publish)\s+the\s+(?:pr|pull request|review)\b/i.test(request);
  const activates = item => isImplementationIntent(request) && !publicationRequest
    && item.userDeferral?.files.some(file => {
      const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const prohibited = new RegExp("\\b(?:(?:do not|don't)\\s+(?:modify|edit|touch|change|fix|update|remove|delete)|leave)\\s+`?" +
        escaped + '(?:`?\\s|[.!?]|$)', 'i');
      return mentionedFiles.has(file) && !prohibited.test(request);
    });
  if (previous?.root === root && Array.isArray(previous.items)) {
    for (const item of previous.items) {
      items.set(item.id, { ...item, status: item.status === 'verified' ? 'implemented' : item.status,
        evidenceIds: [], ...(activates(item) ? { userDeferral: undefined } : {}),
        evidenceNote: 'Prior-run checks are historical; recheck in this run.' });
    }
  }
  const within = file => file === root || file.startsWith(root + path.sep);
  const normalizeFile = file => {
    if (typeof file !== 'string' || !file.trim()) throw new Error('Work-item files must be non-empty paths.');
    const absolute = path.resolve(root, file);
    if (!within(absolute) || (fs.existsSync(absolute) && !within(fs.realpathSync(absolute)))) {
      throw new Error('Work-item dependency is outside the task workspace: ' + file);
    }
    if (fs.existsSync(absolute) && !fs.statSync(absolute).isFile()) {
      throw new Error('Work-item dependencies must name files, not directories: ' + file);
    }
    return path.relative(root, absolute);
  };
  const fingerprint = file => {
    const absolute = path.join(root, normalizeFile(file));
    if (!fs.existsSync(absolute)) return null;
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Cannot fingerprint work-item dependency: ' + file);
    return crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
  };
  const exclusions = new Map();
  for (const match of request.matchAll(EXCLUSION_PATTERN)) {
    const file = normalizeFile(match[1]);
    exclusions.set(file, { quote: match[0].trim(), hash: fingerprint(file) });
  }
  const deferred = item => item.userDeferral && item.files.length > 0
    && item.files.every(file => ENVIRONMENT_FILES.includes(file) || item.userDeferral.files.includes(file));
  const missingFiles = item => item.files.filter(file => !fs.existsSync(path.join(root, file)));
  function capture() {
    if (!items.size) return {};
    const files = new Set([...items.values()].flatMap(item => item.files));
    for (const file of ENVIRONMENT_FILES) files.add(file);
    return Object.fromEntries([...files].map(file => [file, fingerprint(file)]));
  }
  function current(check, item, fingerprints = new Map()) {
    try {
      const read = file => {
        if (!fingerprints.has(file)) fingerprints.set(file, fingerprint(file));
        return fingerprints.get(file);
      };
      return check?.ok === true && !check.superseded && check.revision === revision
      && (item.verification === 'static' || check.kind === item.verification)
      && item.files.length > 0 && item.files.every(file =>
        check.files[file] != null && check.files[file] === read(file))
      && Object.entries(check.files).every(([file, hash]) => read(file) === hash);
    } catch (error) {
      console.warn('[task-coverage] evidence is no longer readable:', error.message);
      return false;
    }
  }
  function report() {
    const fingerprints = new Map();
    const workItems = [...items.values()].map(item => {
      const verified = item.status === 'verified' && item.evidenceIds.some(id => current(checks.get(id), item, fingerprints));
      return { ...item, status: item.status === 'verified' && !verified ? 'implemented' : item.status,
        scope: deferred(item) ? 'deferred-by-user' : 'current-request',
        missingFiles: missingFiles(item),
        checksCurrent: verified, coverageAssessment: 'assistant', executionEvidence: 'host-observed' };
    });
    const unresolved = workItems.filter(item => {
      if (item.kind === 'already-resolved') return false;
      if (item.kind === 'duplicate') return !workItems.find(other => other.id === item.relatedTo)?.checksCurrent;
      if (item.kind === 'suggestion' && item.status === 'deferred' && item.reason) return false;
      return !item.checksCurrent;
    });
    const exclusionViolation = item => {
      try {
        return item.userDeferral.files.some(file => fingerprint(file) !== item.userDeferral.hashes[file])
          ? 'A file explicitly left unchanged by the user was modified.' : null;
      }
      catch (error) {
        console.warn('[task-coverage] cannot check user exclusion:', error.message);
        return 'Cannot verify an explicitly excluded file remains unchanged: ' + error.message;
      }
    };
    const constraintViolations = workItems.filter(item => item.userDeferral)
      .map(item => ({ id: item.id, reason: exclusionViolation(item) })).filter(violation => violation.reason);
    const currentUnresolved = unresolved.filter(item => item.scope !== 'deferred-by-user'
      || constraintViolations.some(violation => violation.id === item.id));
    return { schemaVersion: 1, root, revision, items: workItems, complete: currentUnresolved.length === 0 && constraintViolations.length === 0,
      completionScope: 'current-user-request', workflowComplete: unresolved.length === 0 && constraintViolations.length === 0,
      deferredByUser: workItems.filter(item => item.scope === 'deferred-by-user').map(item => item.id),
      constraintViolations, unresolved: [...new Set([...currentUnresolved.map(item => item.id),
        ...constraintViolations.map(item => item.id)])],
      checks: [...checks.values()].map(({ files, ...check }) => check),
      limitation: 'The host validates execution and freshness, not semantic test coverage or completeness of the registered requirements.' };
  }
  function update(updates) {
    try {
      if (!Array.isArray(updates) || updates.length > 256) throw new Error('workItems must be an array of at most 256 items.');
      const next = new Map(items);
      const seen = new Set();
      const fingerprints = new Map();
      for (const update of updates) {
        if (!update || typeof update.id !== 'string' || !/^[\w.-]{1,100}$/.test(update.id) || seen.has(update.id)) {
          throw new Error('Work-item IDs must be unique non-empty identifiers.');
        }
        seen.add(update.id);
        const old = items.get(update.id);
        const item = { ...old, ...update, id: update.id,
          title: String(update.title ?? old?.title ?? '').trim(),
          kind: update.kind || old?.kind || 'required',
          verification: update.verification || old?.verification || 'behavior',
          status: update.status || old?.status || 'pending',
          reason: String(update.reason ?? old?.reason ?? '').trim(),
          files: (update.files ?? old?.files ?? []).map(normalizeFile),
          evidenceIds: update.evidenceIds ?? old?.evidenceIds ?? [],
          userDeferral: old?.userDeferral };
        if (!item.title || !KINDS.has(item.kind) || !STATUSES.has(item.status) || !TARGETS.has(item.verification)
          || !Array.isArray(item.evidenceIds) || item.evidenceIds.some(id => typeof id !== 'string')) {
          throw new Error('Invalid work-item title, classification, status, verification target, or evidence IDs.');
        }
        if (old && (old.kind !== item.kind || old.verification !== item.verification || old.title !== item.title)) {
          throw new Error('Do not replace a registered requirement or weaken its verification target: ' + item.id);
        }
        if (old && !old.files.every(file => item.files.includes(file))) {
          throw new Error('Do not remove registered work-item dependencies: ' + item.id +
            '. Omit files to keep existing dependencies, or include: ' + old.files.join(', '));
        }
        if ((['deferred', 'blocked'].includes(item.status) || item.kind !== 'required') && !item.reason) {
          throw new Error('A reason is required for deferred, blocked, duplicate, resolved, or suggestion items.');
        }
        const affected = item.files.filter(file => !ENVIRONMENT_FILES.includes(file));
        if (!item.userDeferral && affected.length && affected.every(file => exclusions.has(file))) {
          item.userDeferral = { files: affected, quote: affected.map(file => exclusions.get(file).quote).join('\n'),
            hashes: Object.fromEntries(affected.map(file => [file, exclusions.get(file).hash])) };
        }
        if (item.status === 'verified' && !item.evidenceIds.some(id => current(checks.get(id), item, fingerprints))) {
          const missing = missingFiles(item);
          throw new Error('No current host-observed ' + item.verification + ' check covers ' + item.id +
            (missing.length ? '. Missing registered verification inputs: ' + missing.join(', ') +
              '. Inspect recent cleanup/removal commands and restore required source/test fixtures before rerunning; ' +
              'do not keep retrying a runner against an absent test file' : '') +
            '. Register its files before checking, run the relevant check after the last edit, then reference its evidence ID. ' +
            'For behavior, use a direct supported runner such as node --test feature.test.mjs, vitest run, Jest, or pytest. ' +
            'Inline node -e assertions are probes, not registered test-runner evidence: move those assertions into a focused test file and run it. ' +
            'This is recoverable without user input. Syntax smoke checks cannot prove behavior.');
        }
        next.set(item.id, item);
      }
      if (next.size > 256) throw new Error('At most 256 work items may be registered.');
      for (const item of next.values()) {
        if (item.kind === 'duplicate' && (!next.has(item.relatedTo) || next.get(item.relatedTo).kind !== 'required')) {
          throw new Error('A duplicate must reference a registered required item.');
        }
      }
      items.clear();
      for (const [id, item] of next) items.set(id, item);
      return { ok: true, coverage: report() };
    } catch (error) {
      console.warn('[task-coverage] update rejected:', error.message);
      return { ok: false, error: error.message };
    }
  }
  function invalidate() {
    revision++;
  }
  function recordCheck({ id, command = '', cwd = root, result, browser = false, files }) {
    const unwrap = value => value.trim().replace(/^env\s+/, '')
      .replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
      .replace(/^(?:(?:npm|pnpm|yarn)\s+exec\s+(?:--\s+)?|npx\s+(?:--no-install\s+)?)/, '');
    const expanded = commandWithPackageScript(command, cwd);
    const script = expanded === command ? command : expanded.slice(command.length + 1);
    const source = unwrap(command);
    const inspected = unwrap(script);
    const entry = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]+(?:\s|$)/.test(source)
      ? expanded !== command : BEHAVIOR_COMMAND.test(source) || STATIC_COMMAND.test(source);
    const direct = entry && !/[;&|`<>\r\n]|\$\(/.test(command + script)
      && !/--(?:help|version|showConfig|listFilesOnly|listTests|collect-only|dry-run|list)\b/.test(inspected);
    const behavior = direct && BEHAVIOR_COMMAND.test(inspected);
    const staticCheck = direct && STATIC_COMMAND.test(inspected);
    const kind = browser ? 'browser' : behavior ? 'behavior' : 'static';
    const workspaceCheck = fs.existsSync(cwd) && within(fs.realpathSync(cwd));
    const emptyLaravelRun = /^(?:\S*[/\\])?php\s+artisan\s+test\b/.test(inspected)
      && /\b(?:no tests (?:found|executed|ran)|0 passed|tests:\s+0)\b/i.test(result?.stdout || '');
    const ok = workspaceCheck && !emptyLaravelRun && (browser ? passedBrowserVerification(result)
      : (behavior || staticCheck) && result?.ok === true && result.exitCode === 0 && !result.timedOut && !result.killed);
    const key = crypto.createHash('sha256').update(JSON.stringify(browser ? {
      cwd, url: result?.url, steps: Array.isArray(result?.steps) ? result.steps.map(({ ok, ...step }) => step) : [],
      checks: Array.isArray(result?.checks) ? result.checks.map(({ ok, actual, ...check }) => check) : [],
    } : { cwd, command })).digest('hex');
    for (const check of checks.values()) {
      if (check.key === key && check.kind === kind) check.superseded = true;
    }
    const check = { id, key, revision, kind, command: scrubSecrets(command).text, cwd, ok,
      ...(!browser && !behavior && !staticCheck
        ? { reason: 'Unsupported or compound check command; use a direct supported test/static-check invocation.' } : {}),
      ...(browser ? { url: scrubSecrets(String(result?.url || '')).text } : {}),
      files: files || capture() };
    checks.set(id, check);
    if (!ok && !check.reason) {
      check.reason = !workspaceCheck ? 'Check ran outside the registered workspace.'
        : browser ? 'Use a native verify journey with a successful interaction, matching DOM assertions and a clean console.'
          : emptyLaravelRun ? 'No Laravel tests ran.' : 'Check did not complete successfully.';
    }
    return { id, revision, kind, ok, ...(check.reason ? { reason: check.reason } : {}) };
  }
  return { update, capture, invalidate, recordCheck, report,
    snapshot: () => ({ root, items: report().items }), hasItems: () => items.size > 0 };
}
