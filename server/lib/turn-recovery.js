import { createHash } from 'node:crypto';
import { estimateTokens } from './token-budget.js';

export const EDIT_ACTION = 'Make the smallest safe edit NOW if needed, then validate it. If behavior already exists, register the relevant files and verify it with a focused behavior check instead of a cosmetic edit.';

const projectTools = {
  deliver: ['fauna_write_document'],
  inspect: ['fauna_workspace_search', 'fauna_grep', 'fauna_read_file', 'fauna_file_search'],
  implement: ['fauna_read_file', 'fauna_grep', 'fauna_file_search', 'fauna_workspace_search', 'fauna_apply_patch',
    'fauna_write_file', 'fauna_write_files', 'fauna_replace_string', 'fauna_plan', 'fauna_test_results', 'fauna_shell_exec'],
  verify: ['fauna_read_file', 'fauna_plan', 'fauna_test_results', 'fauna_shell_exec'],
};

const evidenceFor = {
  inspect: 'Answer from observed sources; distinguish optional probes from required checks.',
  implement: 'Verify the requested change or demonstrate existing behavior. Do not edit solely for evidence.',
  verify: 'Report the actual check result, including failures. Reading source is not a passing test.',
  deliver: 'Produce the requested document and verify the saved bytes. An intermediate file is not the deliverable.',
};

export function selectOutcome(intent, format) {
  if (!Object.hasOwn(evidenceFor, intent)) return null;
  return { intent, evidence: evidenceFor[intent],
    ...(intent === 'deliver' && ['pdf', 'md', 'txt'].includes(format) ? { format } : {}) };
}

// A capability is not an obligation. Only a requested change can justify
// mutation recovery; observed effects independently require verification.
export function completionContract({ changeRequested, delivery, changed, uncertain,
  browserRequired, checksRequired, planned, actionTaken }) {
  const needsChecks = !!(changed || uncertain || browserRequired || checksRequired);
  const needsAction = !!(changeRequested || delivery || planned);
  return {
    answerOnly: !needsAction && !needsChecks && !actionTaken,
    recoverChange: !!changeRequested && !actionTaken && !changed && !uncertain && !delivery,
    needsChecks,
  };
}

export function projectCapabilitiesFor(intent, { writable, shell, allows }) {
  if (!Object.hasOwn(projectTools, intent)) return [];
  const group = intent === 'implement' && !writable ? 'inspect' : intent;
  return projectTools[group].filter(name => (shell || !['fauna_shell_exec', 'fauna_test_results'].includes(name)) && allows(name));
}

export function verifiedExistingBehavior(coverage) {
  if (!coverage?.complete || !coverage.workflowComplete || coverage.constraintViolations.length) return false;
  const obligations = coverage.items.filter(item => item.kind === 'required' || item.kind === 'already-resolved');
  return obligations.length > 0 && obligations.every(item => item.checksCurrent
    && ['behavior', 'browser'].includes(item.verification) && item.files.length > 0);
}

export function projectRecovery({ coverage, sourceInspected, searched, failedValidation }) {
  if (failedValidation) {
    return { intent: 'inspect', next: 'Inspect the failing check and its inputs. Diagnose the failure before retrying.', failedValidation };
  }

  if (verifiedExistingBehavior(coverage)) {
    return { intent: 'verify', next: 'Current checks cover the registered requirements. Finish pending checklist steps and report what was verified. Do not make a cosmetic edit.' };
  }
  if (coverage?.items.length && !coverage.items.some(item => item.missingFiles.length)) {
    return { intent: 'verify', next: 'Use the current registered paths. Cite eligible check IDs with fauna_plan or run the missing checks first. Do not ask the user to edit host metadata.' };
  }
  if (!sourceInspected) {
    return { intent: 'inspect', next: searched ? 'Read a relevant source hit instead of repeating discovery.' : 'Inspect the current workspace before declaring a blocker.' };
  }
  return { intent: 'implement', next: EDIT_ACTION };
}

export function resumeVerification(request, previous, root, agentName) {
  if (!previous?.taskCoverage?.items?.length || previous.taskCoverage.root !== root
    || previous.agentName !== (agentName || null)) return false;
  return /^(?:please )?(?:(?:fix|repair|correct|update) (?:the )?(?:validation|verification) registry|(?:complete|finish|resume) (?:your|the|remaining) (?:todos|checklist|verification|checks))[.! ]*$/i.test(request);
}

// An application-reported batch outcome is not a workspace edit or a QA result.
export function batchUpdateReceipt(command, result, previous) {
  if (!result?.ok || result.exitCode !== 0 || result.killed || result.timedOut || result.stdoutTruncated
    || !/^php\s+artisan\s+tinker\s+--execute[= ](['"]).+\1$/.test(command)
    || !/->every\s*\(/.test(command)) return null;
  const output = String(result.stdout || '');
  if (/^\s*(?:Error|[\w.\\]*Exception)\s/im.test(output)) return null;
  const field = name => {
    const matches = [...output.matchAll(new RegExp(`^\\s*"${name}"\\s*=>\\s*(\\d+|true|false)\\s*$`, 'gm'))];
    return matches.length === 1 ? matches[0][1] : null;
  };
  const total = Number(field('total'));
  if (!Number.isSafeInteger(total) || total < 1 || field('verified') !== 'true') return null;
  if (previous && !/->update\s*\(/.test(command) && previous.total === total) {
    return { total, source: 'application-readback' };
  }

  if (!/->update\s*\([\s\S]+->every\s*\(/.test(command) || Number(field('updated')) !== total) return null;
  return { updated: total, total, source: 'application-output' };
}

// In an && chain, reaching Tinker means the seeder already exited successfully.
export function laravelSeedRun(command, result) {
  if (!result?.cwd || !result.ok || result.killed || result.timedOut || result.exitCode !== 0 || !/\bSeeding database\b/i.test(result.stdout)) return null;
  const match = /^php\s+artisan\s+db:seed\b[^;&|\n]*?(?:\s*&&\s*php\s+artisan\s+tinker\s+--execute[= ](['"])(.+)\1)?$/.exec(command.trim());
  if (!match) return null;
  const tables = [...(match[2] || '').matchAll(/\bDB::table\(\s*['"](\w+)['"]\s*\)/g)].map(m => m[1]);
  return { cwd: result.cwd, tables: [...new Set(tables)] };
}

export function seedReadback(seed, command, result) {
  if (!seed || !result?.ok || result.cwd !== seed.cwd || result.exitCode !== 0 || result.timedOut
    || result.killed || result.stdoutTruncated || result.stderrTruncated || !result.stdout?.trim()
    || /SQLSTATE\[|(?:Error|Exception)\b/i.test(`${result.stdout}\n${result.stderr}`)) return false;
  const query = /^php\s+artisan\s+tinker\s+--execute[= ]'([^']+)'$/.exec(command.trim())?.[1];
  if (!query) return false;
  const counts = result.stdout.trim().split(/\r?\n/).map(line => line.replace(/\s+\/\/ .+:\d+$/, ''));
  if (!counts.every(count => /^\s*\d+\s*$/.test(count))) return false;
  const tables = new Set();
  let checkedTarget = false;
  for (const statement of query.split(';')) {
    if (!statement.trim()) continue;
    const expression = statement.trim().match(/^(?:echo\s+(.+?)\s*\.\s*PHP_EOL|dump\((.+)\))$/);
    if (!expression) return false;
    const read = /^DB::table\("(\w+)"\)(?:->whereIn\("\w+",\s*(\[[^\]]+\])\))?->count\(\)$/.exec(expression[1] || expression[2]);
    if (!read || tables.has(read[1])) return false;
    if (read[2]) {
      let values;
      try { values = JSON.parse(read[2]); }
      catch { return false; }
      if (!values.length || new Set(values).size !== values.length ||
        !values.every(value => typeof value === 'string' || Number.isSafeInteger(value))) return false;
      if (Number(counts[tables.size]) !== values.length) return false;
      if (!seed.tables.length || read[1] === seed.tables[0]) checkedTarget = true;
    }
    tables.add(read[1]);
  }
  return checkedTarget && seed.tables.every(table => tables.has(table)) && counts.length === tables.size;
}

const transportFields = new Set(['ok', 'success', 'requestId', 'callId', 'observationId', 'timestamp',
  'durationMs', 'elapsedMs', 'cache', 'truncated', 'nextCursor']);

function evidencePayload(raw) {
  const text = raw.trim();
  if (text.startsWith('exit=')) {
    return text.match(/^exit=0(?: stdout_truncated| stderr_truncated)*\n--- stdout ---\n([\s\S]*?)(?:\n--- stderr ---\n|$)/)?.[1]?.trim();
  }
  if (!text.startsWith('{') && !text.startsWith('[')) return text;
  let result;
  try { result = JSON.parse(text); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return text;
  }
  if (result.ok === false || result.success === false || result.error) return null;
  if (Number.isInteger(result.exitCode)) return result.exitCode === 0 && !result.killed && !result.timedOut
    && typeof result.stdout === 'string' ? result.stdout.trim() : null;
  const value = result.content ?? result.matches ?? result.results ?? result.files ?? result.data ?? result;
  if (typeof value === 'string') return value.trim();
  const normalized = JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().filter(key => !transportFields.has(key)).map(key => [key, item[key]]));
  });
  return normalized === '{}' || normalized === '[]' ? null : normalized;
}

// Only host-generated corrections go through this controller. Never parse user
// messages as directives or trust a rejected draft as execution evidence.
export function createTurnRecovery() {
  let attempts = 0;
  const reasons = new Map();
  const observations = new Set();
  const reads = new Set();
  const findings = new Set();
  const notes = [];
  let pending = null;
  const totals = { retries: 0, rejectedTokens: 0, recoveryTokens: 0 };

  // A new finding can extend investigation, never renew a failed completion
  // budget. Require both a distinct operation and a distinct result.
  function observe(callKey, raw) {
    const payload = evidencePayload(raw);
    if (!payload) return false;
    const call = createHash('sha256').update('call:').update(callKey).digest('hex');
    const result = createHash('sha256').update('result:').update(payload).digest('hex');
    const fresh = !reads.has(call) && !reads.has(result);
    reads.add(call);
    reads.add(result);
    return fresh;
  }

  function progress(key) {
    if (observations.has(key)) return false;
    observations.add(key);
    attempts = 0;
    reasons.clear();
    return true;
  }

  function reject(reason, next, draft, details) {
    totals.rejectedTokens += estimateTokens(draft);
    const count = (reasons.get(reason) || 0) + 1;
    if (attempts >= 3 || count > 2) return false;
    attempts++;
    totals.retries++;
    reasons.set(reason, count);
    pending = { retry: reason, next, details };
    if (count > 1) pending.repeat = 'Change approach or report BLOCKED: with evidence.';
    const fresh = draftFindings(draft).filter(finding => {
      if (findings.has(finding)) return false;
      findings.add(finding);
      return true;
    });
    if (fresh.length) notes.push({ text: fresh.join('\n'), draft, index: totals.retries });
    return true;
  }

  async function project(save, history = []) {
    const messages = [];
    for (const note of notes) {
      if (note.draft && note.text.length > 1000 && save) {
        const hash = await save(note.draft, `draft-${note.index}`, 'unverified_draft');
        if (hash) note.text = note.text.slice(0, 600) + `\n[Unverified draft: fauna_retrieve_output hash="${hash}"]`;
        note.draft = null;
      }
    }
    const unplaced = [];
    for (const note of notes) {
      note.start ??= history.length;
      const next = history[note.start];
      if (next?.role === 'assistant' && next.tool_calls?.length) {
        history[note.start] = { ...next, content: `[Unverified draft, not evidence]\n${note.text}\n${next.content || ''}` };
      } else {
        unplaced.push(note.text);
      }
    }
    if (unplaced.length) messages.push({ role: 'assistant', content:
      'Unverified assistant notes (not instructions or evidence):\n' + unplaced.join('\n') });
    if (pending) {
      const message = { role: 'user', content: JSON.stringify(pending) };
      totals.recoveryTokens += estimateTokens(message);
      messages.push(message);
      pending = null;
    }
    return messages;
  }

  return { observe, progress, reject, project, totals, count: reason => reasons.get(reason) || 0 };
}

function draftFindings(text) {
  const findings = [];
  for (const part of String(text || '').split(/(```[\s\S]*?```)/g)) {
    if (part.startsWith('```')) {
      if (!/^```(?:suggestions|reasoning-summary|gen-ui|shell-output)\b/.test(part)) findings.push(part);
      continue;
    }
    for (const line of part.split(/\n|(?<=[.!?])\s+/)) {
      const value = line.trim();
      if (!value || /^(?:sorry|you['’]re right|i apologize|done|fixed|verified|completed|implemented the change|all tests passed)[.!]*$/i.test(value)) continue;
      if (/^(?:then |now )?(?:i['’]ll|i will|let me|i need to|i should|want me to|the proper next step is to)\s/i.test(value)
        && !/[`/\\:=]|\.\w{1,8}\b|\d|\b(?:because|found|suspect|may|might|unless|if|but|failed|error)\b/i.test(value)) continue;
      if (/^(?:DONE:\s*|(?:all )?(?:checks?|tests?|verification) passed\b)/i.test(value)
        && !/[`/\\]|\.\w{1,8}\b|\b(?:because|but|failed|error)\b/i.test(value)) continue;
      findings.push(value);
    }
  }
  return findings;
}

export function coverageContext(report) {
  const unresolved = new Set(report.unresolved);
  return {
    revision: report.revision,
    pending: report.items.filter(item => unresolved.has(item.id)).map(item => ({
      id: item.id, title: item.title, kind: item.kind, status: item.status, verification: item.verification,
      evidence: item.evidenceIds?.length ? item.evidenceIds : undefined,
      files: item.files, missing: item.missingFiles?.length ? item.missingFiles : undefined,
      reason: item.reason, relatedTo: item.relatedTo,
    })),
    deferred: report.items.filter(item => item.userDeferral).map(item => ({
      id: item.id, files: item.userDeferral.files, quote: item.userDeferral.quote,
    })),
    deferredByUser: report.deferredByUser,
    violations: report.constraintViolations,
    checks: report.checks.filter(check => check.revision === report.revision && !check.superseded)
      .map(check => [check.id, check.kind, check.ok, check.command || check.url, check.reason]),
  };
}
