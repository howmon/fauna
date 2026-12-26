import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { commandWithPackageScript } from './dev-server-registry.js';
import { passedBrowserVerification } from '../../lib/browser-verification.js';
import { scrubSecrets } from './redactor.js';
import { isImplementationIntent } from './task-requirements.js';
import { isFocusedTestCommand } from './scenario-tests.js';
import { testOutcome } from '../../lib/test-results.js';
import { documentCheckFiles, endsWithPhpUnit } from '../../lib/verification-command.js';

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

function generatedName(name) {
  // Laravel/Rails timestamps, numbered migrations and Flyway version prefixes.
  return name.match(/^(?:\d{4}_\d{2}_\d{2}_\d{6}_|\d{3,14}[_-]|V\d+(?:[._]\d+)*__)(.+)$/)?.[1];
}

export function createTaskCoverage({ root, previous = null, currentRequest = '', enforceAssessment = false }) {
  root = fs.realpathSync(root);
  let revision = 0;
  const items = new Map();
  const checks = new Map();
  const pendingFiles = new Set();
  const boundFiles = new Map();
  const provisional = new Set();
  const inspected = new Map();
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
  // Never reinterpret an existing file that was later deleted.
  const generatedInput = file => /^(?:migrations?|migrate)$/i.test(path.basename(path.dirname(file))) && !generatedName(path.basename(file));
  function bindGeneratedFiles() {
    const directories = new Map();
    for (const file of pendingFiles) {
      const absolute = path.join(root, file);
      if (fs.existsSync(absolute)) {
        pendingFiles.delete(file);
        continue;
      }
      const dir = path.dirname(absolute);
      if (!fs.existsSync(dir) || !within(fs.realpathSync(dir)) || !fs.statSync(dir).isDirectory()) continue;
      if (!directories.has(dir)) {
        const names = new Map();
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const name = generatedName(entry.name);
          if (name) names.set(name, names.has(name) || !entry.isFile() ? null : entry.name);
        }
        directories.set(dir, names);
      }
      const match = directories.get(dir).get(path.basename(file));
      if (!match) continue;
      const actual = normalizeFile(path.join(dir, match));
      for (const item of items.values()) {
        if (item.files.includes(file) && !item.userDeferral) {
          item.files = [...new Set(item.files.map(name => name === file ? actual : name))];
        }
      }
      boundFiles.set(file, actual);
      pendingFiles.delete(file);
    }
  }
  const registeredFile = file => {
    const relative = normalizeFile(file);
    if (boundFiles.has(relative) && !fs.existsSync(path.join(root, relative))) return boundFiles.get(relative);
    const prefix = path.basename(root) + path.sep;
    if (!path.isAbsolute(file) && relative.startsWith(prefix) && !fs.existsSync(path.join(root, relative))) {
      const candidate = relative.slice(prefix.length);
      if (fs.existsSync(path.join(root, candidate))) return normalizeFile(candidate);
    }
    return relative;
  };
  if (previous?.root === root && Array.isArray(previous.items)) {
    for (const file of previous.provisional || []) provisional.add(normalizeFile(file));
    for (const item of previous.items) {
      for (const file of item.files) {
        if (!item.userDeferral && (previous.pendingFiles?.includes(file)
          || (!previous.pendingFiles && generatedInput(file) && (previous.pendingMigrations || item.missingFiles || []).includes(file)))) {
          pendingFiles.add(normalizeFile(file));
        }
      }
      items.set(item.id, { ...item, status: item.status === 'verified' ? 'implemented' : item.status,
        evidenceIds: [], ...(activates(item) ? { userDeferral: undefined } : {}),
        evidenceNote: 'Prior-run checks are historical; recheck in this run.' });
    }
    bindGeneratedFiles();
  }
  const exclusions = new Map();
  for (const match of request.matchAll(EXCLUSION_PATTERN)) {
    const file = registeredFile(match[1]);
    exclusions.set(file, { quote: match[0].trim(), hash: fingerprint(file) });
  }
  const deferred = item => item.userDeferral && item.files.length > 0
    && item.files.every(file => ENVIRONMENT_FILES.includes(file) || item.userDeferral.files.includes(file));
  const missingFiles = item => item.files.filter(file => !fs.existsSync(path.join(root, file)));
  function captureDocumentMove(command, cwd) {
    if (!/\b(?:save|move|put)\b.*\b(?:project|repo(?:sitory)?) root\b/i.test(request)
      || path.resolve(cwd) !== root) return null;
    const move = /^mv\s+([\w./-]+\/([\w.-]+\.mdx?))\s+(?:\.\/)?\2(?:\s*&&|$)/.exec(command.trim());
    if (!move) return null;
    const [, from, to] = move;
    const affected = [...items.values()].filter(item => item.files.includes(from));
    if (!affected.length || affected.some(item => item.userDeferral || item.verification !== 'static')
      || exclusions.has(from) || exclusions.has(to) || fs.existsSync(path.join(root, to))
      || !fs.existsSync(path.join(root, from)) || fs.realpathSync(path.join(root, from)) !== path.join(root, from)) return null;
    const before = fingerprint(from);
    return () => {
      const target = path.join(root, to);
      if (fs.existsSync(path.join(root, from)) || !fs.existsSync(target) || fs.realpathSync(target) !== target
        || !fs.statSync(target).isFile() || fingerprint(to) !== before) return false;
      for (const item of affected) item.files = [...new Set(item.files.map(file => file === from ? to : file))];
      boundFiles.set(from, to);
      invalidate();
      return true;
    };
  }
  function observeFile(file) {
    if (!provisional.size || !within(file) || !fs.existsSync(file) || !within(fs.realpathSync(file))
      || fs.statSync(file).size > 8 * 1024 * 1024) return;
    const name = path.relative(root, file);
    provisional.delete(name);
    inspected.set(name, fingerprint(name));
  }
  function refreshProvisional() {
    for (const file of provisional) {
      if (fs.existsSync(path.join(root, file)) || boundFiles.has(file)) provisional.delete(file);
    }
  }
  function capture() {
    bindGeneratedFiles();
    refreshProvisional();
    if (!items.size) return {};
    const files = new Set([...items.values()].flatMap(item => item.files));
    for (const file of [...files]) {
      for (let dir = path.dirname(normalizeFile(file)); dir !== '.'; dir = path.dirname(dir)) {
        files.add(path.join(dir, 'package.json'));
      }
    }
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
      && (!check.documentFiles || item.files.every(file => check.documentFiles.includes(file)))
      && item.files.length > 0 && item.files.every(file =>
        check.files[file] != null && check.files[file] === read(file))
      && Object.entries(check.files).every(([file, hash]) => read(file) === hash);
    } catch (error) {
      console.warn('[task-coverage] evidence is no longer readable:', error.message);
      return false;
    }
  }
  function report({ shadow = false } = {}) {
    const fingerprints = new Map();
    const citations = new Map();
    const assess = shadow || enforceAssessment;
    const workItems = [...items.values()].map(item => {
      const eligible = id => current(checks.get(id), item, fingerprints);
      if (assess && item.status === 'verified') {
        citations.set(item.id, [...new Set(item.evidenceIds)].filter(eligible));
      }
      const currentIds = citations.get(item.id);
      const verified = item.status === 'verified' && (assess
        ? currentIds.length > 0 && (!enforceAssessment || currentIds.length === new Set(item.evidenceIds).size)
        : item.evidenceIds.some(eligible));
      if (!verified) citations.delete(item.id);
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
    const pending = new Set([...currentUnresolved.map(item => item.id), ...constraintViolations.map(item => item.id)]);
    const assessment = assess && assessRegisteredItems(workItems, citations, constraintViolations, pending.size === 0);
    if (enforceAssessment) {
      for (const outcome of assessment.outcomes) {
        if (outcome.status === 'unknown' || outcome.status === 'unmet') pending.add(outcome.id);
      }
    }
    return { schemaVersion: 1, root, revision, items: workItems, complete: pending.size === 0,
      ...(shadow ? { shadowAssessment: { ...assessment, enforced: enforceAssessment } } : {}),
      completionScope: 'current-user-request', workflowComplete: unresolved.length === 0 && pending.size === 0,
      deferredByUser: workItems.filter(item => item.scope === 'deferred-by-user').map(item => item.id),
      constraintViolations, unresolved: [...pending],
      checks: [...checks.values()].map(({ files, ...check }) => check),
      limitation: 'The host validates execution and freshness, not semantic test coverage or completeness of the registered requirements.' };
  }

  function assessRegisteredItems(items, citations, violations, complete) {
    const violated = new Set(violations.map(item => item.id));
    const outcomes = items.map(item => {
      const result = (status, reason, evidenceIds = []) => ({ id: item.id, status, reason, evidenceIds });
      if (violated.has(item.id)) return result('unmet', 'constraint_violation');
      if (item.scope === 'deferred-by-user') return result('excluded', 'user_deferred');
      if (item.kind === 'suggestion' && item.status === 'deferred') return result('excluded', 'optional_suggestion');
      const source = item.kind === 'duplicate' ? item.relatedTo : item.id;
      const evidence = citations.get(source);
      if (evidence?.length) return result('satisfied', source === item.id ? 'current_check' : 'verified_duplicate', evidence);
      if (item.kind === 'duplicate') return result('unknown', 'unverified_duplicate');
      if (item.missingFiles.length) return result('unknown', 'missing_input');
      if (item.status === 'blocked' || item.status === 'deferred') return result('unmet', item.status);
      return result('unknown', item.evidenceIds.length ? 'stale_evidence' : 'missing_evidence');
    });
    const supported = outcomes.every(item => item.status === 'satisfied' || item.status === 'excluded');
    return { schemaVersion: 1, scope: 'registered-items', supported, differsFromCoverage: supported !== complete, outcomes };
  }
  function update(updates) {
    try {
      bindGeneratedFiles();
      refreshProvisional();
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
        if (update.generatedFiles != null && (!Array.isArray(update.generatedFiles) || !Array.isArray(update.files)
          || !update.generatedFiles.every(file => typeof file === 'string' && update.files.includes(file)))) {
          throw new Error('generatedFiles must be a subset of files at registration.');
        }
        if (!old && !Array.isArray(update.files)) throw new Error('New work items require a files array relative to ' + root);
        const item = { ...old, ...update, id: update.id,
          title: String(update.title ?? old?.title ?? '').trim(),
          kind: update.kind || old?.kind || 'required',
          verification: update.verification || old?.verification || 'behavior',
          status: update.status || old?.status || 'pending',
          reason: String(update.reason ?? old?.reason ?? '').trim(),
          files: update.files == null ? old?.files || [] : update.files.map(registeredFile),
          evidenceIds: update.evidenceIds ?? old?.evidenceIds ?? [],
          userDeferral: old?.userDeferral };
        if (!item.title || !KINDS.has(item.kind) || !STATUSES.has(item.status) || !TARGETS.has(item.verification)
          || !Array.isArray(item.evidenceIds) || item.evidenceIds.some(id => typeof id !== 'string')) {
          throw new Error('Invalid work-item title, classification, status, verification target, or evidence IDs.');
        }
        if (old && (old.kind !== item.kind || old.verification !== item.verification || old.title !== item.title)) {
          throw new Error('Do not replace a registered requirement or weaken its verification target: ' + item.id);
        }
        const removed = old?.files.filter(file => !item.files.includes(file)) || [];
        if (removed.length) {
          const replacements = new Set(item.files.filter(file => !old.files.includes(file)
            && inspected.has(file) && inspected.get(file) === fingerprint(file)));
          for (const file of removed) {
            const replacement = [...replacements].find(name => path.extname(name) === path.extname(file));
            if (!replacement || !provisional.has(file) || old.userDeferral || mentionedFiles.has(file) || pendingFiles.has(file)) {
              throw new Error('Do not remove registered work-item dependencies: ' + item.id +
                '. Omit files to keep existing dependencies, or include: ' + old.files.join(', ') +
                '. For a guessed path that never existed, read the actual source first and include its path instead.');
            }
            replacements.delete(replacement);
          }
        }
        if ((['deferred', 'blocked'].includes(item.status) || item.kind !== 'required') && !item.reason) {
          throw new Error('A reason is required for deferred, blocked, duplicate, resolved, or suggestion items.');
        }
        const affected = item.files.filter(file => !ENVIRONMENT_FILES.includes(file));
        if (!item.userDeferral && affected.length && affected.every(file => exclusions.has(file))) {
          item.userDeferral = { files: affected, quote: affected.map(file => exclusions.get(file).quote).join('\n'),
            hashes: Object.fromEntries(affected.map(file => [file, exclusions.get(file).hash])) };
        }
        const eligible = item.status === 'verified'
          ? item.evidenceIds.filter(id => current(checks.get(id), item, fingerprints)) : [];
        if (enforceAssessment && eligible.length && eligible.length !== item.evidenceIds.length) {
          throw new Error(`Remove unsupported citations for ${item.id}. Resubmit with only current evidence IDs: ${[...new Set(eligible)].join(', ')}. No new edit or check is needed.`);
        }
        if (item.status === 'verified' && !eligible.length) {
          const missing = missingFiles(item);
          throw new Error('No current host-observed ' + item.verification + ' check covers ' + item.id +
            (missing.some(file => provisional.has(file) && !pendingFiles.has(file))
              ? '. Missing provisional inputs: ' + missing.join(', ') + '. Read the actual source and replace each guessed path in files before rerunning tests'
              : missing.length ? '. Missing registered verification inputs: ' + missing.join(', ') +
              `. Paths are relative to ${root}. Check the task root and package directory first. Inspect recent cleanup/removal commands and restore required source/test fixtures before rerunning; ` +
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
      for (const id of seen) {
        const item = next.get(id);
        const prior = items.get(id);
        for (const file of item.files) {
          if (!prior?.files.includes(file) && !mentionedFiles.has(file) && !fs.existsSync(path.join(root, file))) provisional.add(file);
          if (!item.userDeferral && !prior?.files.includes(file)
            && (generatedInput(file) || item.generatedFiles?.some(name => normalizeFile(name) === file))
            && !fs.existsSync(path.join(root, file))) pendingFiles.add(file);
        }
      }
      items.clear();
      for (const [id, item] of next) items.set(id, item);
      bindGeneratedFiles();
      return { ok: true, coverage: report() };
    } catch (error) {
      console.warn('[task-coverage] update rejected:', error.message);
      const repair = [...items.values()].filter(item => Array.isArray(updates) && updates.some(u => u?.id === item.id))
        .map(({ id, title, verification, files }) => ({ id, title, verification, files,
          eligibleIds: [...checks.values()].filter(check => current(check, items.get(id))).map(check => check.id) }));
      return { ok: false, error: error.message, ...(repair.length ? { root, registered: repair,
        guidance: repair.some(item => item.files.some(file => provisional.has(file) && !pendingFiles.has(file)))
          ? 'Read the actual source. Replace only never-seen guessed paths with newly inspected files of the same type. Update files before rerunning the check.'
          : 'Keep the registered files and target. Submit only id, status and relevant eligible evidenceIds. If none qualify, run the direct check first.' } : {}) };
    }
  }
  function invalidate() {
    revision++;
    bindGeneratedFiles();
    refreshProvisional();
  }
  function recordCheck({ id, command = '', cwd = root, result, browser = false, allowDisplay = false, files }) {
    const unwrap = value => value.trim().replace(/^env\s+/, '')
      .replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)+/, '')
      .replace(/^(?:(?:npm|pnpm|yarn)\s+exec\s+(?:--\s+)?|npx\s+(?:--no-install\s+)?)/, '');
    const expanded = commandWithPackageScript(command, cwd);
    const script = expanded === command ? command : expanded.slice(command.length + 1);
    const source = unwrap(command);
    const inspected = unwrap(script);
    const entry = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?[\w:-]+(?:\s|$)/.test(source)
      ? expanded !== command : isFocusedTestCommand(source) || BEHAVIOR_COMMAND.test(source) || STATIC_COMMAND.test(source);
    const direct = entry && !/[;&|`<>\r\n]|\$\(/.test(command + script)
      && !/--(?:help|version|showConfig|listFilesOnly|listTests|collect-only|dry-run|list)\b/.test(inspected);
    // A deployment preflight can wrap the package's test suite. Only accept
    // a fail-fast chain of known checks, never arbitrary shell output.
    let deploymentTests = false;
    if (command === 'npm run verify:deployment' && fs.existsSync(cwd) && within(fs.realpathSync(cwd))) {
      const chain = script.trim().split(/\s*&&\s*/);
      const last = chain.pop();
      if (last === 'npm test' && chain.every(part => /^(?:git diff --check|node --check [\w./-]+)$/.test(part))) {
        let runner = commandWithPackageScript(last, cwd).split('\n').slice(1).join('\n').trim();
        const nested = runner.match(/^npm --prefix ([\w-]+) test$/);
        if (nested) {
          const dir = path.join(cwd, nested[1]);
          runner = fs.existsSync(dir) && within(fs.realpathSync(dir))
            ? commandWithPackageScript(last, dir).split('\n').slice(1).join('\n').trim() : '';
        }
        deploymentTests = BEHAVIOR_COMMAND.test(runner) && !/[;&|`<>\r\n]|\$\(|--(?:help|version|list|collect-only|dry-run)/.test(runner)
          && /(?:^|\s)(?:pass\s+[1-9]\d*|[1-9]\d* passed)\b/im.test(result?.stdout || '');
      }
    }
    const focused = (direct && isFocusedTestCommand(inspected)) || endsWithPhpUnit(command);
    const documentFiles = documentCheckFiles(command)?.map(file => path.relative(root, path.resolve(cwd, file)));
    const behavior = deploymentTests || focused || (direct && BEHAVIOR_COMMAND.test(inspected));
    const staticCheck = !!documentFiles || (direct && STATIC_COMMAND.test(inspected));
    const kind = browser ? 'browser' : behavior ? 'behavior' : 'static';
    const workspaceCheck = fs.existsSync(cwd) && within(fs.realpathSync(cwd));
    const emptyLaravelRun = /^(?:\S*[/\\])?php\s+artisan\s+test\b/.test(inspected)
      && /\b(?:no tests (?:found|executed|ran)|0 passed|tests:\s+0)\b/i.test(result?.stdout || '');
    const inconclusive = focused && (result?.stdout != null || result?.stderr != null) && testOutcome(result) !== 'passed';
    const ok = workspaceCheck && !emptyLaravelRun && !inconclusive && (browser ? passedBrowserVerification(result, { allowDisplay })
      : (behavior || staticCheck) && result?.ok === true && result.exitCode === 0 && !result.timedOut && !result.killed);
    const key = crypto.createHash('sha256').update(JSON.stringify(browser ? {
      cwd, url: result?.url, steps: Array.isArray(result?.steps) ? result.steps.map(({ ok, ...step }) => step) : [],
      checks: Array.isArray(result?.checks) ? result.checks.map(({ ok, actual, ...check }) => check) : [],
    } : { cwd, command })).digest('hex');
    for (const check of checks.values()) {
      if (check.key === key && check.kind === kind) check.superseded = true;
    }
    const check = { id, key, revision, kind, command: scrubSecrets(command).text, cwd, ok, documentFiles,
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
  return { update, capture, captureDocumentMove, invalidate, observeFile, recordCheck, report,
    snapshot: () => ({ root, items: report().items, pendingFiles: [...pendingFiles], provisional: [...provisional] }), hasItems: () => items.size > 0 };
}
