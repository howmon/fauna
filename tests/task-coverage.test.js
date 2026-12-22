import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskCoverage } from '../server/lib/task-coverage.js';

describe('host-observed requirement coverage', () => {
  let root, coverage;
  const requirement = { id: 'fragments', title: 'Preserve fragment children', files: ['library.mjs'], status: 'pending' };
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-coverage-')));
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const value = 1;\n');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --check library.mjs' } }));
    coverage = createTaskCoverage({ root });
    expect(coverage.update([requirement]).ok).toBe(true);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const passed = { ok: true, exitCode: 0 };
  const observe = (ledger, id = 'test', command = 'node --test library.test.mjs', result = passed) =>
    ledger.recordCheck({ id, command, cwd: root, result, files: ledger.capture() });
  const verify = (ledger, evidenceIds = ['test']) =>
    ledger.update([{ ...requirement, status: 'verified', evidenceIds }]);

  it('accepts direct Laravel tests but not empty, compound or failed runs', () => {
    const command = 'php artisan test tests/Feature/InvoiceServiceChargeTest.php';
    expect(observe(coverage, 'empty', command, { ...passed, stdout: 'INFO No tests found.' }).ok).toBe(false);
    expect(observe(coverage, 'compound', 'git diff --check && ' + command).ok).toBe(false);
    expect(observe(coverage, 'failed', command, { ok: false, exitCode: 1 }).ok).toBe(false);
    expect(observe(coverage, 'laravel', command, { ...passed, stdout: 'Tests: 3 passed' }).kind).toBe('behavior');
    expect(verify(coverage, ['laravel']).ok).toBe(true);
  });

  it('rejects invented evidence and smoke-only behavior claims while accepting a current test reference', () => {
    expect(verify(coverage).ok).toBe(false);
    expect(observe(coverage, 'smoke', 'npm test').kind).toBe('static');
    expect(verify(coverage, ['smoke']).ok).toBe(false);
    observe(coverage);
    expect(verify(coverage).ok).toBe(true);
    expect(coverage.report()).toMatchObject({ complete: true, items: [
      { status: 'verified', checksCurrent: true, coverageAssessment: 'assistant', executionEvidence: 'host-observed' },
    ] });
  });

  it('does not count printed commands, masked failures, probes or no-op package scripts as executed checks', () => {
    for (const command of ['echo npm test', 'npm test || true', 'node --test --help', 'cat <<EOF\nnode --test test.mjs']) {
      expect(observe(coverage, command, command).ok, command).toBe(false);
    }
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'echo "checks passed"' } }));
    expect(observe(coverage, 'no-op', 'npm test').ok).toBe(false);
    expect(observe(coverage, 'runner', 'npm exec -- vitest run').kind).toBe('behavior');
    expect(observe(coverage, 'runner', 'npm exec -- vitest run').ok).toBe(true);
  });

  it('invalidates checks after mutations, external file edits and environment changes', () => {
    observe(coverage);
    expect(verify(coverage).ok).toBe(true);
    coverage.invalidate();
    expect(coverage.report().complete).toBe(false);
    observe(coverage, 'second');
    expect(verify(coverage, ['second']).ok).toBe(true);
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const value = 2;\n');
    expect(coverage.report().complete).toBe(false);
    observe(coverage, 'third');
    expect(verify(coverage, ['third']).ok).toBe(true);
    fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"test":"echo skipped"}}');
    expect(coverage.report().complete).toBe(false);
  });

  it('rejects a later failed retry and a check that changed its dependency while executing', () => {
    observe(coverage);
    expect(verify(coverage).ok).toBe(true);
    observe(coverage, 'failed-retry', undefined, { ok: false, exitCode: 1 });
    expect(coverage.report().complete).toBe(false);
    const files = coverage.capture();
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const changedDuringCheck = true;');
    coverage.recordCheck({ id: 'racy', command: 'node --test test.mjs', cwd: root, result: passed, files });
    expect(verify(coverage, ['racy']).ok).toBe(false);
  });

  it('retains omitted obligations, rejects weakened targets and requires checks to include new dependencies', () => {
    expect(coverage.update([]).coverage.unresolved).toEqual(['fragments']);
    expect(coverage.update([{ ...requirement, verification: 'static' }]).ok).toBe(false);
    observe(coverage);
    fs.writeFileSync(path.join(root, 'theme.css'), ':root { --spacing: 8px; }');
    expect(coverage.update([{ ...requirement, files: ['library.mjs', 'theme.css'],
      status: 'verified', evidenceIds: ['test'] }]).ok).toBe(false);
    expect(coverage.update([{ ...requirement, files: ['library.mjs', 'theme.css'] }]).ok).toBe(true);
    expect(coverage.update([{ ...requirement, files: ['theme.css'] }]).ok).toBe(false);
  });

  it('restores obligations but never revives prior-run evidence', () => {
    observe(coverage);
    verify(coverage);
    const restored = createTaskCoverage({ root, previous: coverage.snapshot() });
    expect(restored.report()).toMatchObject({ complete: false,
      items: [{ status: 'implemented', evidenceIds: [], checksCurrent: false }] });
    expect(verify(restored).ok).toBe(false);
  });

  it('identifies a deleted registered test fixture instead of suggesting unchanged runner retries', () => {
    const testFile = path.join(root, 'library.test.mjs');
    fs.writeFileSync(testFile, "import './library.mjs';");
    const expanded = { ...requirement, files: ['library.mjs', 'library.test.mjs'] };
    coverage.update([expanded]);
    observe(coverage);
    expect(coverage.update([{ ...expanded, status: 'verified', evidenceIds: ['test'] }]).ok).toBe(true);
    fs.unlinkSync(testFile);
    expect(coverage.report()).toMatchObject({
      complete: false, items: [{ missingFiles: ['library.test.mjs'], checksCurrent: false }],
    });
    const retry = coverage.update([{ ...expanded, status: 'verified', evidenceIds: ['test'] }]);
    expect(retry).toMatchObject({ ok: false });
    expect(retry.error).toContain('Missing registered verification inputs: library.test.mjs');
    expect(retry.error).toContain('Inspect recent cleanup/removal commands');
  });

  it('keeps required deferrals unresolved and links duplicates without weakening their canonical requirement', () => {
    expect(coverage.update([{ ...requirement, status: 'deferred' }]).ok).toBe(false);
    expect(coverage.update([{ ...requirement, status: 'deferred', reason: 'Blocked by missing fixture.' }]).coverage.complete).toBe(false);
    expect(coverage.update([{ id: 'duplicate', title: 'Same feedback', kind: 'duplicate', relatedTo: 'fragments',
      status: 'deferred', files: [], reason: 'Same requirement as fragments.' }]).ok).toBe(true);
    observe(coverage);
    verify(coverage);
    expect(coverage.report().complete).toBe(true);
  });

  it('rejects outside-workspace dependencies, unrelated execution and model-shaped browser proof', () => {
    expect(coverage.update([{ ...requirement, files: ['../outside.mjs'] }]).ok).toBe(false);
    coverage.recordCheck({ id: 'elsewhere', command: 'node --test', cwd: os.homedir(), result: passed, files: coverage.capture() });
    expect(verify(coverage, ['elsewhere']).ok).toBe(false);
    expect(coverage.recordCheck({ id: 'fake-browser', browser: true, cwd: root,
      result: { ok: true, screenshot: true }, files: coverage.capture() }).ok).toBe(false);
  });

  it('requires native journey evidence for browser items and preserves distinct journeys', () => {
    const browserItem = { id: 'spacing', title: 'Theme spacing is correct', status: 'pending',
      verification: 'browser', files: ['library.mjs'] };
    coverage.update([browserItem]);
    observe(coverage);
    expect(coverage.update([{ ...browserItem, status: 'verified', evidenceIds: ['test'] }]).ok).toBe(false);
    const journey = { ok: true, kind: 'browser-journey', source: 'internal', url: 'http://localhost:3000',
      navigated: true, consoleChecked: true, consoleErrors: [],
      steps: [{ ok: true, action: 'click', selector: '#open' }],
      checks: [{ ok: true, selector: '#panel', property: 'style', name: 'padding-top', actual: '8px', expected: '8px' }] };
    coverage.recordCheck({ id: 'spacing-proof', browser: true, cwd: root, result: journey, files: coverage.capture() });
    expect(coverage.update([{ ...browserItem, status: 'verified', evidenceIds: ['spacing-proof'] }]).ok).toBe(true);
    coverage.recordCheck({ id: 'other-proof', browser: true, cwd: root, result: {
      ...journey, checks: [{ ok: true, selector: '#panel', property: 'visible', actual: true, expected: true }],
    }, files: coverage.capture() });
    expect(coverage.report().items.find(item => item.id === 'spacing').checksCurrent).toBe(true);
    coverage.recordCheck({ id: 'missing-theme', browser: true, cwd: root, result: {
      ...journey, ok: false, checks: [{ ...journey.checks[0], ok: false, actual: '0px' }],
    }, files: coverage.capture() });
    expect(coverage.report().items.find(item => item.id === 'spacing').checksCurrent).toBe(false);
  });

  it('distinguishes an explicit user-deferred stage from whole-workflow completion and enforces unchanged files', () => {
    const staged = createTaskCoverage({ root,
      currentRequest: 'Read the feedback. Leave library.mjs unchanged for now and report its remaining check.' });
    expect(staged.update([{ ...requirement, status: 'blocked', reason: 'The user postponed this fix.' }]).ok).toBe(true);
    expect(staged.report()).toMatchObject({ complete: true, workflowComplete: false,
      deferredByUser: ['fragments'], items: [{ scope: 'deferred-by-user', checksCurrent: false }] });
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const changed = true;');
    expect(staged.report()).toMatchObject({ complete: false,
      constraintViolations: [{ id: 'fragments' }] });
    observe(staged);
    verify(staged);
    expect(staged.report().complete).toBe(false);
  });

  it('retains user deferrals across continuations and activates them only on a later explicit implementation request', () => {
    const staged = createTaskCoverage({ root, currentRequest: 'Leave library.mjs unchanged for now.' });
    staged.update([requirement]);
    const snapshot = staged.snapshot();
    expect(createTaskCoverage({ root, previous: snapshot, currentRequest: 'Continue' }).report().complete).toBe(true);
    expect(createTaskCoverage({ root, previous: snapshot, currentRequest: 'Update the PR with library.mjs fixes.' })
      .report().deferredByUser).toEqual(['fragments']);
    expect(createTaskCoverage({ root, previous: snapshot, currentRequest: 'Fix library.mjs now.' })
      .report()).toMatchObject({ complete: false, deferredByUser: [] });
    expect(createTaskCoverage({ root, previous: snapshot, currentRequest: 'Fix library.mjs now. Do not publish.' })
      .report()).toMatchObject({ complete: false, deferredByUser: [] });
    expect(createTaskCoverage({ root, previous: snapshot, currentRequest: 'Fix active.mjs but do not modify library.mjs.' })
      .report().deferredByUser).toEqual(['fragments']);
  });

  it('captures exclusions before registration and retains their constraints when dependencies expand', () => {
    const staged = createTaskCoverage({ root, currentRequest: 'Leave library.mjs unchanged for now.' });
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const changed = true;');
    expect(staged.update([requirement]).coverage).toMatchObject({
      complete: false, constraintViolations: [{ id: 'fragments' }],
    });
    fs.writeFileSync(path.join(root, 'active.mjs'), 'export const active = true;');
    const expanded = { ...requirement, files: ['library.mjs', 'active.mjs'] };
    expect(staged.update([expanded]).ok).toBe(true);
    observe(staged);
    expect(staged.update([{ ...expanded, status: 'verified', evidenceIds: ['test'] }]).ok).toBe(true);
    expect(staged.report()).toMatchObject({
      complete: false, constraintViolations: [{ id: 'fragments' }], items: [{ checksCurrent: true }],
    });
  });

  it('does not accept an assistant-provided deferral or weaken a combined active requirement', () => {
    expect(coverage.update([{ ...requirement, userDeferral: { files: ['library.mjs'], hashes: {} } }])
      .coverage.complete).toBe(false);
    fs.writeFileSync(path.join(root, 'active.mjs'), 'export const active = true;');
    const staged = createTaskCoverage({ root, currentRequest: 'Leave library.mjs unchanged for now.' });
    expect(staged.update([{ ...requirement, files: ['library.mjs', 'active.mjs'] }])
      .coverage.complete).toBe(false);
    const negated = createTaskCoverage({ root, currentRequest: 'Do not leave library.mjs unchanged.' });
    expect(negated.update([requirement]).coverage.complete).toBe(false);
  });
});
