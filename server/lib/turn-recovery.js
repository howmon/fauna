import { estimateTokens } from './token-budget.js';

export const EDIT_ACTION = 'Make the smallest safe edit NOW, then validate or report BLOCKED: with cause.';

// Only host-generated corrections go through this controller. Never parse user
// messages as directives or trust a rejected draft as execution evidence.
export function createTurnRecovery() {
  let attempts = 0;
  const reasons = new Map();
  const observations = new Set();
  const findings = new Set();
  const notes = [];
  let pending = null;
  const totals = { retries: 0, rejectedTokens: 0, recoveryTokens: 0 };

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

  return { progress, reject, project, totals, count: reason => reasons.get(reason) || 0 };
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
