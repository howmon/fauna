import crypto from 'node:crypto';
import path from 'node:path';
import { passedBrowserVerification } from '../../lib/browser-verification.js';
import { testOutcome } from '../../lib/test-results.js';
import { testFile, testIdentity } from './scenario-tests.js';

const symptom = /\b(?:bug|regression|broken|crash(?:es|ed|ing)?|uncaught|exception|(?:type|reference|syntax)?error(?! handling| messages?\b)|fails?|failing|not working|still persists|doesn['’]t work)\b/i;
const resolution = /\b(?:fixed|resolved|repaired|no longer (?:fails|throws|crashes|occurs)|works now|now works|zero (?:uncaught|browser|renderer) errors)\b/i;
const diagnosis = /\b(?:root cause\s*(?:is\b|was\b|:)|caused by\b|the (?:recurring )?(?:failure|problem|error|issue) (?:is|was) (?:in|due to|caused by|a)\b|confirmed (?:that )?the cause\b)/i;
const request = /\b(?:send|share|paste|provide|capture|show me|give me|i need|can you (?:get|check))\b[^.\n]{0,100}\b(?:console|stack(?: trace)?|logs?|test output|error message)\b/i;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

function canonicalUrl(value) {
  try { return new URL(value).href; }
  catch { return null; }
}

export function createDefectEvidence({ intent, root, previous, sharedTab = false, displayDefect = false, investigation = false }) {
  const incident = investigation || displayDefect || symptom.test(intent) || /\b(?:root cause|diagnose|debug|reproduce)\b/i.test(intent) || !!previous?.baseline;
  const browserSymptom = /\b(?:browser|renderer|uncaught|web page|dropzone|drag.and.drop)\b/i.test(intent);
  const fileDrop = /\b(?:drag(?:ging)?|drop(?:ping)?|dropzone)\b/i.test(intent) && /\b(?:files?|pdfs?|uploads?)\b/i.test(intent);
  sharedTab ||= previous?.sharedTab === true;
  const target = canonicalUrl(intent.match(/(?:https?|file):\/\/[^\s<>"'`]+/i)?.[0]?.replace(/[.,;)]$/, ''));
  const allowDisplay = displayDefect && !!target && !fileDrop && !sharedTab
    && !/\b(?:click|select|type|submit|upload|drag|drop|when I|after I|e2e|end.to.end)\b/i.test(intent);
  const expected = [...intent.matchAll(/[`"“]([^`"”\n]{4,160})[`"”]/g)]
    .find(match => symptom.test(match[1]))?.[1].toLowerCase();
  const sources = new Set();
  const edits = new Set();
  let baseline = previous?.baseline || null;
  let changed = !!previous?.changed;
  let replayed = false;
  let diagnosticsAttempted = false;
  let browserAttempted = false;
  let consoleRead = false;

  function beforeEdit(files) {
    if (!incident || baseline || changed || !files.some(file => !testFile.test(file))) return null;
    return 'Reproduce the reported failure before changing production files. You can add a focused regression test first. If reproduction is unavailable, report BLOCKED with the reason.';
  }

  function edit(files) {
    replayed = false;
    for (const file of files) {
      if (file && !testFile.test(file)) edits.add(path.basename(file));
    }
    if (!files.length || files.some(file => !testFile.test(file))) {
      changed = true;
    }
  }

  function observe(name, args, result, failed, initialTest) {
    if (name === 'fauna_read_file' && !failed && typeof args.path === 'string' && !testFile.test(args.path)) sources.add(path.basename(args.path));
    if (name === 'fauna_browser' && ['verify', 'console-logs'].includes(args.action)) {
      browserAttempted ||= args.action === 'console-logs' || result?.consoleChecked === true;
      consoleRead ||= !!(result?.logs?.length || result?.consoleErrors?.length);
    }
    if (name === 'fauna_shell_exec' && /\b(?:test|pytest|vitest|jest|tail|journalctl)\b|\.log\b/.test(args.command)) diagnosticsAttempted = true;
    if (!incident || !result) return;
    let key, kind, failure, pass;
    if (name === 'fauna_browser' && args.action === 'verify') {
      if (sharedTab || result.source !== 'internal' || result.kind !== 'browser-journey'
        || !result.navigated || !result.tabId || !result.consoleChecked || !Array.isArray(args.steps)) return;
      const start = canonicalUrl(result.startUrl);
      if (!start || start !== canonicalUrl(args.url) || (target && start !== target)) return;
      if (/\b(?:this|current|active) (?:page|tab)\b/i.test(intent) && !target && !baseline
        && !result.wasCurrentPage) return;
      if (!Array.isArray(result.steps) || !Array.isArray(result.checks) || !Array.isArray(result.consoleErrors)) return;
      const drop = result.steps.find(step => step.ok && step.action === 'wait-for-drop')?.file;
      const display = allowDisplay && args.mode === 'display' && result.mode === 'display'
        && canonicalUrl(result.url) === start && result.checks.length > 0
        && result.checks.every(c => c.visible && c.matched === 1 && ['text', 'value'].includes(c.property)
          && typeof c.actual === 'string' && typeof c.expected === 'string' && c.expected.trim());
      if (!display && !drop && (fileDrop || !result.steps.some(step => step.ok && ['click', 'type', 'select'].includes(step.action)))) return;
      if (drop && /\bpdf\b/i.test(intent) && drop.type !== 'application/pdf') return;
      kind = 'browser';
      key = digest(JSON.stringify([result.tabId, start, drop, args.steps.map(step =>
        [step.action, step.selector, step.name, step.property, step.expected, step.text, step.value, step.values, step.key])]));
      const mismatch = result.checks.find(check => check.ok === false && check.actual !== check.expected);
      failure = [...result.consoleErrors, mismatch && String(mismatch.actual)].filter(Boolean).join('\n');
      pass = passedBrowserVerification(result, { allowDisplay: display });
    } else if (name === 'fauna_shell_exec' && (investigation || (!target && !browserSymptom)) && !fileDrop && !sharedTab && typeof args.command === 'string') {
      if (result.timedOut || result.killed) return;
      kind = 'test';
      key = testIdentity(root, result.cwd || args.cwd || root, args.command)?.key;
      if (!key || (initialTest !== undefined && key !== initialTest?.key)) return;
      const output = `${result.stdout || ''}\n${result.stderr || ''}`;
      const outcome = testOutcome(result);
      failure = outcome === 'assertion' ? output : '';
      pass = outcome === 'passed';
    } else return;
    if (!changed && !baseline && !pass && failure && (!expected || failure.toLowerCase().includes(expected))) {
      baseline = { kind, key };
    }
    if (baseline?.key === key) replayed = changed && !failed && pass;
    return investigation && kind === 'test' && !!failure && baseline?.key === key;
  }

  function handoff(text, { browser, shell, ui }) {
    if (request.test(text)) {
      const useBrowser = /console|browser|renderer/i.test(text + ' ' + intent) || ui || browserSymptom;
      if (useBrowser && consoleRead) return 'Use the console diagnostics already collected. Identify any specific missing detail instead of asking for the same logs.';
      if (useBrowser ? browser && !browserAttempted : shell && !diagnosticsAttempted) {
        return useBrowser ? 'Inspect the affected browser console with console-logs or verify before requesting logs.'
          : 'Inspect the available logs or run the relevant diagnostic check before requesting output.';
      }
    }
    return null;
  }

  function review(text, options) {
    const { ui, completing, implementing } = options;
    const missing = handoff(text, options);
    if (missing) return missing;
    if (!incident) return null;
    const claimsRepair = resolution.test(text.replace(/\b(?:not|isn['’]t|wasn['’]t|haven['’]t|hasn['’]t)\s+(?:been\s+)?(?:fixed|repaired|resolved)\b/gi, ''));
    if (investigation && !changed && claimsRepair) {
      return 'Report the diagnostic result only. An isolated case does not establish a repair or verify the original record.';
    }
    if (investigation && !baseline && !options.recordVerified && /\b(?:I|we|test|fixture|check|scenario)\s+(?:successfully\s+)?(?:reproduced|recreated)\b/i.test(text)) {
      return 'No failing assertion was observed. Report the actual test outcome and any source hypothesis without claiming reproduction.';
    }
    if (investigation && !baseline && /\b(?:the (?:first |initial )?divergence (?:occurs|is|happens)|the (?:backend|server|controller) therefore (?:receives|stores|saves))\b/i.test(text)) {
      return 'The runtime path was not reproduced. Describe what the source would do conditionally, not what the backend received.';
    }
    if (diagnosis.test(text) && (!baseline || ![...sources].some(file =>
      text.includes(file) && (!edits.size || edits.has(file))))) {
      return 'A definitive cause needs the observed failure and a cited source file you inspected. Otherwise describe it as a hypothesis.';
    }
    if (!completing || (!changed && !implementing && !claimsRepair)) return null;
    if (sharedTab) return 'The reported environment is an attached browser tab. An internal browser or local fixture cannot verify that session.';
    if (fileDrop && !baseline) return 'Use native verify with wait-for-drop on the affected selector, then assert the expected DOM outcome. Clicks and redirects do not prove a file drop.';
    if (!baseline || (ui && baseline.kind !== 'browser')) return 'Reproduce the reported symptom first. If the original state is missing, trace the affected source and test an equivalent isolated case. Distinguish findings from proof of a live repair.';
    if (!changed) return 'Use the reproduced failure to locate the cause, implement the requested repair and replay the failing check. If that is unsafe, explain the specific obstacle and the evidence.';
    if (!replayed) return 'Replay the original failing check after the fix with the same test contents and working directory, or the same tab, URL, interactions and assertions. A different passing check is not proof.';
    return null;
  }

  return { incident, allowDisplay, beforeEdit, edit, observe, handoff, review, snapshot: () => ({
    baseline, changed, sharedTab,
    stage: changed ? (replayed ? 'verified' : 'implemented') : baseline ? 'reproduced' : 'investigating',
  }) };
}
