import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTaskCoverage } from '../server/lib/task-coverage.js';
import { correctedPreflight, deploymentObservation, validationCommandKeys } from '../lib/verification-command.js';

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

  it('follows an unchanged roadmap to the requested root and requires fresh, scoped heading checks', () => {
    fs.mkdirSync(path.join(root, 'docs'));
    const old = path.join(root, 'docs/plan.md');
    fs.writeFileSync(old, '## Goals\n');
    const ledger = createTaskCoverage({ root, currentRequest: 'save it in project root folder' });
    ledger.update([{ id: 'plan', title: 'Plan', verification: 'static', files: ['docs/plan.md'] },
      { ...requirement, verification: 'static' }]);
    const cite = (id, check) => ledger.update([{ id, status: 'verified', evidenceIds: [check] }]).ok;
    observe(ledger, 'old', "grep -Fq '## Goals' docs/plan.md");
    expect(cite('plan', 'old')).toBe(true);
    const finish = ledger.captureDocumentMove('mv docs/plan.md plan.md', root);
    fs.renameSync(old, path.join(root, 'plan.md'));
    expect(finish()).toBe(true);
    expect(cite('plan', 'old')).toBe(false);
    expect(observe(ledger, 'masked', "grep -Fq '## Goals' plan.md || true").ok).toBe(false);
    observe(ledger, 'new', "grep -Fq '## Goals' plan.md && test ! -e docs/plan.md");
    expect(cite('plan', 'new')).toBe(true);
    expect(cite('fragments', 'new')).toBe(false);
  });

  it('does not substitute a different document when the old one disappears', () => {
    const ledger = createTaskCoverage({ root, currentRequest: 'move it to project root' });
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs/plan.md'), 'Original');
    ledger.update([{ id: 'plan', title: 'Plan', verification: 'static', files: ['docs/plan.md'] }]);
    const finish = ledger.captureDocumentMove('mv docs/plan.md plan.md', root);
    fs.unlinkSync(path.join(root, 'docs/plan.md'));
    fs.writeFileSync(path.join(root, 'plan.md'), 'Replacement');
    expect(finish()).toBe(false);
    expect(ledger.report().items[0].missingFiles).toEqual(['docs/plan.md']);
  });

  it('compares registered claims with only fresh host citations without changing the existing decision', () => {
    observe(coverage);
    expect(verify(coverage, ['invented', 'test', 'test']).ok).toBe(true);
    expect(coverage.update([{ id: 'prior', title: 'Already fixed', kind: 'already-resolved',
      reason: 'Reported as resolved', files: ['library.mjs'] }]).ok).toBe(true);
    expect(coverage.report()).not.toHaveProperty('shadowAssessment');
    expect(coverage.report({ shadow: true })).toMatchObject({ complete: true, shadowAssessment: {
      supported: false, differsFromCoverage: true, outcomes: [
        { id: 'fragments', status: 'satisfied', evidenceIds: ['test'] },
        { id: 'prior', status: 'unknown', reason: 'missing_evidence', evidenceIds: [] },
      ],
    } });
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const value = 3;\n');
    expect(coverage.report({ shadow: true }).shadowAssessment.outcomes[0]).toMatchObject({
      status: 'unknown', reason: 'stale_evidence', evidenceIds: [],
    });
  });

  it('requires proof for already-resolved feedback and repairs mixed citations without re-execution', () => {
    const strict = createTaskCoverage({ root, enforceAssessment: true });
    const prior = { ...requirement, kind: 'already-resolved', reason: 'Already implemented' };
    expect(strict.update([prior]).coverage).toMatchObject({
      complete: false, workflowComplete: false, unresolved: [prior.id],
    });
    observe(strict);
    const cite = evidenceIds => strict.update([{ ...prior, status: 'verified', evidenceIds }]);
    expect(cite(['test', 'invented'])).toMatchObject({ ok: false, error: expect.stringContaining('only current evidence IDs: test') });
    expect(cite(['test']).coverage).toMatchObject({ complete: true, workflowComplete: true });
    const resumed = createTaskCoverage({ root, enforceAssessment: true, previous: strict.snapshot() });
    expect(resumed.report().unresolved).toEqual([prior.id]);
    observe(strict, 'retry', 'node --test library.test.mjs', { ok: false, exitCode: 1 });
    expect(strict.report({ shadow: true })).toMatchObject({ complete: false,
      shadowAssessment: { enforced: true, outcomes: [{ status: 'unknown', reason: 'stale_evidence' }] } });
  });

  it('resolves a package-qualified registration without weakening dependency or freshness checks', () => {
    const dir = path.join(root, 'server');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'feature.js'), 'module.exports = 1;');
    const ledger = createTaskCoverage({ root: dir });
    const item = { id: 'deployment-validation', title: 'Verify behavior', files: ['server/feature.js'] };
    expect(ledger.update([item]).coverage.items[0].files).toEqual(['feature.js']);
    ledger.recordCheck({ id: 'test', command: 'node --test', result: passed });
    expect(ledger.update([{ id: item.id, files: [] }])).toMatchObject({ ok: false,
      registered: [{ files: ['feature.js'], eligibleIds: ['test'] }] });
    expect(ledger.update([{ id: item.id, status: 'verified', evidenceIds: ['test'] }]).coverage.complete).toBe(true);
    fs.unlinkSync(path.join(dir, 'feature.js'));
    expect(ledger.report().complete).toBe(false);
  });

  it('recognizes the fail-fast deployment test wrapper, not masked failures or stale package scripts', () => {
    const pkg = path.join(root, 'package.json');
    const nested = path.join(root, 'server', 'package.json');
    fs.mkdirSync(path.dirname(nested));
    fs.writeFileSync(nested, JSON.stringify({ scripts: { test: 'node --test tests/*.test.js' } }));
    const wrapper = script => fs.writeFileSync(pkg, JSON.stringify({ scripts: {
      'verify:deployment': script, test: 'npm --prefix server test',
    } }));
    fs.writeFileSync(path.join(root, 'server', 'feature.js'), 'module.exports = 1;');
    coverage.update([{ ...requirement, files: ['library.mjs', 'server/feature.js'] }]);
    const check = id => observe(coverage, id, 'npm run verify:deployment', { ...passed, stdout: 'ℹ pass 35' });
    wrapper('git diff --check || npm test');
    expect(check('masked').ok).toBe(false);
    wrapper('git diff --check && node --check library.mjs && npm test');
    expect(check('suite')).toMatchObject({ kind: 'behavior', ok: true });
    expect(coverage.update([{ id: requirement.id, status: 'verified', evidenceIds: ['suite'] }]).ok).toBe(true);
    fs.writeFileSync(nested, '{}');
    expect(coverage.report().complete).toBe(false);
  });

  it('keeps command reports separate from test proof and does not cache a chain as a bare test', () => {
    const result = { ...passed, stdout: 'pm2=online pid=123\nlocal=200 public=503\nhashes=match' };
    expect(deploymentObservation('ssh host check', result)).toEqual({
      source: 'command-output', service: 'online', local: 200, public: 503, artifacts: 'match',
    });
    expect(deploymentObservation('ssh host check', { ...result, exitCode: 1 })).toBeNull();
    expect(validationCommandKeys('sha256sum library.mjs && npm test', root)).not.toEqual(validationCommandKeys('npm test', root));
    expect(correctedPreflight('sha256sum library.mjs && npm test', root, { exitCode: 1, stderr: 'Assertion failed' })).toBeNull();
  });

  it('uses focused runner evidence for behavior checks, not an empty or skipped report', () => {
    const command = 'ruby amount_test.rb';
    expect(observe(coverage, 'skipped', command, { ...passed, stdout: '0 runs, 0 assertions' }).ok).toBe(false);
    expect(observe(coverage, 'checked', command, { ...passed, stdout: '1 runs, 1 assertions, 0 failures' }))
      .toMatchObject({ ok: true, kind: 'behavior' });
  });

  it.each([
    ['db/migrate', '20261224190000_', 'add_members.rb'],
    ['app/migrations', '0004_', 'membership.py'],
    ['sql/migration', 'V2.1__', 'members.sql'],
    ['generated', '000042-', 'model.go'],
  ])('binds unique generated inputs in %s without accepting pre-generation evidence', (dir, prefix, name) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    const planned = `${dir}/${name}`;
    const actual = `${dir}/${prefix}${name}`;
    const item = { ...requirement, files: ['library.mjs', planned], generatedFiles: [planned] };
    expect(coverage.update([item]).ok).toBe(true);
    const before = coverage.capture();
    fs.writeFileSync(path.join(root, actual), 'generated');
    coverage.recordCheck({ id: 'before', command: 'node --test', result: passed, files: before });
    expect(coverage.update([{ id: item.id, status: 'verified', evidenceIds: ['before'] }]).ok).toBe(false);
    observe(coverage);
    expect(coverage.update([{ id: item.id, status: 'verified', evidenceIds: ['test'] }]).coverage.items[0].files)
      .toEqual(['library.mjs', actual]);
    fs.appendFileSync(path.join(root, actual), 'changed');
    expect(coverage.report().complete).toBe(false);
  });

  it('binds a planned migration to its generated filename before testing and pins that exact file', () => {
    const file = 'database/migrations/create_organisations_and_memberships.php';
    const actual = file.replace('/create_', '/2026_12_24_190000_create_');
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    const files = ['library.mjs', file];
    expect(coverage.update([{ ...requirement, files }]).ok).toBe(true);
    observe(coverage, 'before');
    fs.writeFileSync(path.join(root, actual), '<?php');
    coverage.invalidate();
    expect(coverage.update([{ id: requirement.id, files: ['library.mjs', actual] }]).ok).toBe(true);
    const verified = evidenceIds => coverage.update([{ id: requirement.id, status: 'verified', files, evidenceIds }]);
    expect(verified(['before']).ok).toBe(false);
    observe(coverage, 'focused', 'php artisan test --filter=OrganisationMembershipTest', { ...passed, stdout: 'Tests: 2 passed' });
    expect(verified(['focused']).coverage.complete).toBe(true);
    expect(coverage.snapshot().items[0].files).toEqual(['library.mjs', actual]);
    fs.renameSync(path.join(root, actual), path.join(root, actual.replace('190000', '200000')));
    coverage.invalidate();
    expect(coverage.report().items[0].missingFiles).toEqual([actual]);
    expect(coverage.update([{ id: requirement.id, files: ['library.mjs'] }]).ok).toBe(false);
  });

  it('does not guess between migrations or substitute for a previously existing file', () => {
    const dir = 'database/migrations';
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    const existing = `${dir}/existing.php`;
    const missing = `${dir}/missing.php`;
    fs.writeFileSync(path.join(root, existing), 'original');
    const files = ['library.mjs', existing, missing];
    expect(coverage.update([{ ...requirement, files }]).ok).toBe(true);
    fs.unlinkSync(path.join(root, existing));
    for (const name of ['190000_missing.php', '200000_missing.php', '190000_existing.php']) {
      fs.writeFileSync(path.join(root, dir, '2026_12_24_' + name), '<?php');
    }
    coverage.invalidate();
    expect(coverage.update([{ ...requirement, files }]).coverage.items[0].missingFiles).toEqual([existing, missing]);
    const resumed = createTaskCoverage({ root, previous: coverage.snapshot() });
    expect(resumed.report().items[0].missingFiles).toEqual([existing, missing]);
  });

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

  it('corrects a never-existent guessed source only after inspection and requires a fresh check', () => {
    const actual = path.join(root, 'Settings.mjs');
    fs.writeFileSync(actual, 'export const value = 1;');
    const guessed = { ...requirement, files: ['library.mjs', 'Guessed.mjs'] };
    const corrected = { ...requirement, files: ['library.mjs', 'Settings.mjs'] };
    coverage.update([guessed]);
    observe(coverage, 'old');
    expect(coverage.update([corrected]).ok).toBe(false);
    coverage.observeFile(actual);
    expect(coverage.update([corrected]).ok).toBe(true);
    expect(coverage.update([{ id: requirement.id, status: 'verified', evidenceIds: ['old'] }]).ok).toBe(false);
    observe(coverage);
    expect(coverage.update([{ id: requirement.id, status: 'verified', evidenceIds: ['test'] }]).coverage.complete).toBe(true);
    const pinned = createTaskCoverage({ root, currentRequest: 'Check Guessed.mjs' });
    pinned.update([guessed]);
    pinned.observeFile(actual);
    expect(pinned.update([corrected]).ok).toBe(false);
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
    expect(coverage.report({ shadow: true }).shadowAssessment.outcomes[1]).toMatchObject({
      id: 'duplicate', status: 'satisfied', reason: 'verified_duplicate', evidenceIds: ['test'],
    });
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
    expect(staged.report({ shadow: true }).shadowAssessment.outcomes[0].status).toBe('excluded');
    fs.writeFileSync(path.join(root, 'library.mjs'), 'export const changed = true;');
    expect(staged.report()).toMatchObject({ complete: false,
      constraintViolations: [{ id: 'fragments' }] });
    observe(staged);
    verify(staged);
    expect(staged.report().complete).toBe(false);
    expect(staged.report({ shadow: true }).shadowAssessment.outcomes[0]).toMatchObject({
      status: 'unmet', reason: 'constraint_violation', evidenceIds: [],
    });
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
