import { describe, expect, it } from 'vitest';
import { buildToolActivityDescriptor, buildToolActivityResult } from '../server/routes/chat.js';

describe('structured chat tool activity descriptors', () => {
  it('reports the failed journey step and exception classes without leaking page data', () => {
    const result = buildToolActivityResult('fauna_browser', { action: 'verify', steps: [{ action: 'click' }, { action: 'wait' }] },
      { ok: false, code: 'journey_failed', failedStep: 2, exception: 'TypeError', error: 'PRIVATE',
        consoleErrors: ['Uncaught ReferenceError: PRIVATE'] });
    expect(result.browserResult).toMatchObject({ failedStep: 2, action: 'wait', errorTypes: ['TypeError', 'ReferenceError'] });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
  });

  it('preserves timeout, signal and test diagnostics instead of a generic tool failure', () => {
    const shell = result => buildToolActivityResult('fauna_shell_exec', {}, { ok: false, exitCode: 130, ...result });
    expect(shell({ timedOut: true, signal: 'SIGTERM' }).summary).toContain('timed out');
    expect(shell({ signal: 'SIGINT' }).summary).toContain('SIGINT');
    const failure = buildToolActivityResult('fauna_test_results', {}, { ok: false, exitCode: 1,
      failures: [{ name: 'missing translation', message: 'AssertionError' }], raw: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890' });
    expect(failure.summary).toContain('missing translation');
    expect(failure.output).toContain('AssertionError');
    expect(failure.output).not.toContain('ghp_');
  });

  it('describes file reads with exact line ranges', () => {
    expect(buildToolActivityDescriptor('fauna_read_file', {
      path: '/repo/public/js/chat.js', startLine: 1400, endLine: 1485,
    })).toMatchObject({
      kind: 'read', label: 'Read chat.js, lines 1400 to 1485',
      path: '/repo/public/js/chat.js', name: 'chat.js', startLine: 1400, endLine: 1485,
    });
  });

  it('describes regex searches without exposing unrelated arguments', () => {
    const activity = buildToolActivityDescriptor('fauna_grep', {
      query: 'updateActivityStepDetail\\(', isRegexp: true,
      includePattern: 'public/js/**', cwd: '/repo', secret: 'do-not-expose',
    });
    expect(activity).toMatchObject({
      kind: 'search', label: 'Searched for regex', query: 'updateActivityStepDetail\\(',
      queryType: 'regex', include: 'public/js/**', scope: '/repo',
    });
    expect(activity).not.toHaveProperty('secret');
  });

  it('describes ranked workspace searches and summarizes cache reuse', () => {
    expect(buildToolActivityDescriptor('fauna_workspace_search', {
      query: 'activity duration lifecycle', cwd: '/tmp/project',
    })).toMatchObject({
      kind: 'search', label: 'Searched workspace concepts',
      query: 'activity duration lifecycle', queryType: 'semantic', scope: '/tmp/project',
    });
    expect(buildToolActivityResult('fauna_workspace_search', {}, {
      ok: true, count: 4, cache: { hit: true },
    })).toEqual({ status: 'completed', summary: '4 ranked results · index cache hit' });
  });

  it('summarizes multi-file patches with additions, deletions, and hunks', () => {
    const patch = `*** Begin Patch
*** Update File: /repo/a.js
@@ function a
-old
+new
+extra
*** Add File: /repo/b.js
+first
+second
*** End Patch`;
    expect(buildToolActivityDescriptor('fauna_apply_patch', { patch })).toMatchObject({
      kind: 'edit', label: 'Edited 2 files', files: [
        { name: 'a.js', operation: 'update', additions: 2, deletions: 1, hunks: 1 },
        { name: 'b.js', operation: 'add', additions: 2, deletions: 0, hunks: 0 },
      ],
    });
  });

  it('keeps shell command and cwd as typed fields', () => {
    expect(buildToolActivityDescriptor('fauna_shell_exec', {
      command: 'npm test', cwd: '/repo', token: 'hidden',
    })).toMatchObject({ kind: 'shell', label: 'Shell command', command: 'npm test', cwd: '/repo' });
    expect(buildToolActivityDescriptor('fauna_test_results', { command: 'php artisan test tests/AmountTest.php' }))
      .toMatchObject({ kind: 'shell', label: 'Test command', command: 'php artisan test tests/AmountTest.php' });
  });

  it('redacts secrets from displayed shell commands', () => {
    const token = 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890';
    const activity = buildToolActivityDescriptor('fauna_shell_exec', { command: `curl -H "Authorization: Bearer ${token}" example.com` });
    expect(activity.command).toMatch(/Bearer \[REDACTED:[A-Z_]+\]/);
    expect(activity.command).not.toContain(token);
  });

  it('summarizes results without forwarding raw tool content', () => {
    expect(buildToolActivityResult('fauna_grep', {}, JSON.stringify({
      ok: true, count: 15, filesScanned: 42, matches: [{ text: 'private source content' }],
    }))).toEqual({ status: 'completed', summary: '15 results · 42 files scanned' });
    expect(buildToolActivityResult('fauna_read_file', { startLine: 10, endLine: 20 }, JSON.stringify({
      ok: true, bytes: 1200, totalLines: 80, content: 'private source content', truncated: false,
    }))).toEqual({ status: 'completed', summary: '11 lines · 1,200 bytes' });
  });
  it('retains observed absolute source paths and generated media paths without leaking file contents', () => {
    expect(buildToolActivityResult('fauna_file_search', {}, {
      ok: true, root: '/projects/book', files: ['manuscript.md'], count: 1,
    })).toMatchObject({ paths: ['/projects/book/manuscript.md'] });
    expect(buildToolActivityResult('fauna_read_file', {}, {
      ok: true, path: '/projects/book/manuscript.md', totalLines: 5, content: 'PRIVATE_MANUSCRIPT',
    })).toMatchObject({ paths: ['/projects/book/manuscript.md'] });
    const result = buildToolActivityResult('fauna_speak', {}, JSON.stringify({
      ok: true, path: '/cache/chapter1.mp3', url: '/api/kokoro-audio/chapter1.mp3', text: 'PRIVATE_MANUSCRIPT',
    }));
    expect(result).toMatchObject({ status: 'completed', artifacts: [{ kind: 'audio', path: '/cache/chapter1.mp3' }] });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_MANUSCRIPT');
    expect(buildToolActivityResult('fauna_speak', {}, { ok: false, error: 'Synthesis failed', path: '/cache/stale.mp3' }))
      .not.toHaveProperty('artifacts');
    expect(buildToolActivityResult('fauna_podcast', {}, { ok: true, url: '/api/kokoro-audio/missing.mp3' }))
      .toMatchObject({ status: 'failed' });
  });
  it('reports evaluation causes and layout measurements without exposing page data', () => {
    const evaluate = result => buildToolActivityResult('fauna_browser', { action: 'evaluate' }, result);
    const failure = evaluate({ ok: false, code: 'evaluation_exception', exception: 'ReferenceError', error: 'PRIVATE' });
    expect(failure.summary).toContain('ReferenceError');
    expect(JSON.stringify(failure)).not.toContain('PRIVATE');
    expect(evaluate({ ok: true, result: '(undefined)' }).browserResult.code).toBe('no_return');
    expect(evaluate({ ok: true, result: 'ERROR: PRIVATE' }).summary).not.toContain('PRIVATE');
    expect(buildToolActivityResult('fauna_browser', { action: 'verify' }, {
      ok: false, code: 'dom_mismatch', checks: [{ property: 'rect', name: 'left', matched: 1, actual: 100, expected: 395, ok: false }],
    }).summary).toContain('left was 100px, expected 395px');
  });

  it('records browser failure shape without form values, URL parameters, raw DOM or console content', () => {
    const args = { action: 'verify', url: 'https://example.test/?secret=PRIVATE', steps: [
      { action: 'type', selector: '#password', text: 'PRIVATE' },
      { action: 'assert', selector: '[data-value="PRIVATE"]', property: 'text', expected: 'PRIVATE' },
    ] };
    const activity = buildToolActivityDescriptor('fauna_browser', args);
    const result = buildToolActivityResult('fauna_browser', args, {
      ok: false, code: 'dom_mismatch', consoleErrors: ['PRIVATE'], error: 'PRIVATE',
      checks: [{ ok: false, matched: 2, visible: true, property: 'text', actual: 'PRIVATE' }],
    });
    expect(activity.browser.steps[0]).toEqual({ action: 'type', selector: '#password' });
    expect(result.browserResult).toMatchObject({ code: 'dom_mismatch', consoleErrors: 1, checks: [{ matched: 2, ok: false }] });
    expect(JSON.stringify({ activity, result })).not.toContain('PRIVATE');
  });

  it('emits live-web evidence only for successful readable HTTP page extraction, not navigation or screenshots', () => {
    const result = { ok: true, url: 'https://www.cnn.com/', text: 'Current coverage. https://www.cnn.com/world' };
    expect(buildToolActivityResult('fauna_browser', { action: 'extract' }, JSON.stringify(result))).toMatchObject({
      status: 'completed', webEvidence: { url: 'https://www.cnn.com/', urls: ['https://www.cnn.com/', 'https://www.cnn.com/world'] },
    });
    for (const action of ['navigate', 'screenshot']) {
      expect(buildToolActivityResult('fauna_browser', { action }, result)).not.toHaveProperty('webEvidence');
    }
    for (const invalid of [
      { ...result, ok: false, error: 'Browser busy' },
      { ...result, text: '' },
      { ...result, url: 'file:///private/news.html' },
      { ...result, url: 'about:blank' },
      { ...result, text: '\n\n### Page links: none found' },
    ]) {
      expect(buildToolActivityResult('fauna_browser', { action: 'extract' }, invalid)).not.toHaveProperty('webEvidence');
    }
  });

  it('clamps read counts and refuses unconfirmed patch success', () => {
    expect(buildToolActivityResult('fauna_read_file', { startLine: 90, endLine: 200 }, JSON.stringify({
      ok: true, bytes: 1200, totalLines: 100, content: '', truncated: false,
    }))).toEqual({ status: 'completed', summary: '11 lines · 1,200 bytes' });
    expect(buildToolActivityDescriptor('fauna_apply_patch', { patch: '*** Update File: a.js\n+new' }))
      .toMatchObject({ kind: 'edit', label: 'Applying patch', files: [] });
    expect(buildToolActivityResult('fauna_apply_patch', { patch: '*** Update File: a.js' }, 'not-json'))
      .toEqual({ status: 'failed', summary: 'Patch result was not confirmed' });
  });

  it('describes diagnostics using its command and workspace scope', () => {
    expect(buildToolActivityDescriptor('fauna_diagnostics', {
      command: 'npm run typecheck', cwd: '/repo',
    })).toMatchObject({
      kind: 'diagnostics', label: 'Checked diagnostics', command: 'npm run typecheck', scope: '/repo',
    });
  });

  it('summarizes in-process language diagnostics', () => {
    expect(buildToolActivityResult('fauna_language_diagnostics', {}, {
      ok: true, count: 3, engine: 'typescript-language-service', diagnostics: [],
    })).toEqual({ status: 'completed', summary: '3 language diagnostics · typescript-language-service' });
  });
});