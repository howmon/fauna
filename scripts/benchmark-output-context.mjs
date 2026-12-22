import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';

async function comparePrompts() {
  const { projectLiveContext, compactLiveToolContext, createPromptMeter } = await import('../server/lib/context-projection.js');
  const { createTurnRecovery, EDIT_ACTION } = await import('../server/lib/turn-recovery.js');
  const { estimateTokens } = await import('../server/lib/token-budget.js');
  const oldAction = '[System: The user asked for implementation/fixes, but this turn only inspected/read/audited files and made no concrete mutation. Do NOT summarize or ask to continue. Make the smallest safe edit NOW using `fauna_apply_patch`, `fauna_replace_string`, `fauna_write_file`, or another real mutation tool. After the first edit, run a focused validation. If no edit is possible, respond with BLOCKED: and the exact blocker.]';
  const fixtures = {};
  for (const [name, reads, retries] of [['normal', 0, 0], ['debugging', 2, 0], ['implementation', 1, 1],
    ['longRunning', 24, 0], ['retryHeavy', 2, 2]]) {
    const history = [{ role: 'system', content: 'Use tools and verify changes.' },
      { role: 'user', content: 'Fix PDF drop. Keep the file picker unchanged.' },
      { role: 'user', content: 'Use the native renderer, not a mock.' }];
    const keys = new Map();
    const baseline = createPromptMeter(), projected = createPromptMeter();
    const recovery = createTurnRecovery();
    const legacy = [];
    let oldGuidance = 0;
    let duplicateTokens = 0;
    let removed = 0;
    const tools = [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }];
    for (let round = 0; round <= reads + retries; round++) {
      if (round && round <= reads) {
        const id = String(round);
        const path = `upload-${Math.floor((round - 1) / 2)}.log`;
        const diagnostic = name === 'debugging' && round === 2 ? 'Expected: file drop, received: click' : 'TypeError: missing drop target';
        history.push({ role: 'assistant', tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path }) } }] },
          { role: 'tool', tool_call_id: id, content: `${path}\n` + 'dragover: accepted application/pdf\n'.repeat(55) + diagnostic });
        keys.set(history.at(-1), path);
      } else if (round > reads) {
        const draft = "I'll fix it now. Error: missing drop target at upload.js:52.";
        legacy.push({ role: 'assistant', content: draft }, { role: 'user', content: oldAction });
        assert.ok(recovery.reject('NO_MUTATION', EDIT_ACTION, draft));
      }
      const before = structuredClone(history.concat(legacy));
      compactLiveToolContext(before);
      const after = await projectLiveContext(history, { keys, maxToolTokens: 16000, saved: new Map(),
        save: async () => { throw new Error('Unexpected fixture overflow'); } });
      const correction = await recovery.project();
      const request = after.messages.concat(correction);
      assert.deepEqual(request.slice(0, 3), history.slice(0, 3));
      assert.deepEqual(request.filter(m => m.role === 'tool').map(m => m.tool_call_id), [...keys.keys()].map(m => m.tool_call_id));
      const unique = new Set();
      for (const message of keys.keys()) {
        if (unique.has(message.content)) duplicateTokens += estimateTokens(message.content);
        unique.add(message.content);
      }
      removed += after.duplicateTokens;
      if (round) assert.ok(JSON.stringify(request).includes('TypeError: missing drop target'));
      if (name === 'debugging' && round === 2) assert.ok(JSON.stringify(request).includes('received: click'));
      if (round > reads) assert.ok(JSON.stringify(request).includes('upload.js:52'));
      const row = baseline.measure(before, tools, before.at(-1)?.content === oldAction ? before.at(-1) : undefined);
      oldGuidance += row.recovery * (legacy.length / 2);
      projected.measure(request, tools, correction.at(-1));
    }
    const reduction = (before, after) => before ? Number((1 - after / before).toFixed(4)) : null;
    fixtures[name] = { before: baseline.totals.input, after: projected.totals.input,
      inputReduction: reduction(baseline.totals.input, projected.totals.input),
      guidanceReduction: reduction(oldGuidance, projected.totals.recovery),
      duplicateContentReduction: reduction(duplicateTokens, duplicateTokens - removed),
      toolReduction: reduction(baseline.totals.tools, projected.totals.tools) };
  }
  assert.equal(fixtures.normal.before, fixtures.normal.after);
  assert.equal(fixtures.debugging.before, fixtures.debugging.after);
  assert.ok(fixtures.retryHeavy.inputReduction >= 0.30, 'Retry fixture lost projected input savings');
  assert.ok(fixtures.retryHeavy.guidanceReduction >= 0.70, 'Retry guidance regression');
  assert.ok(fixtures.retryHeavy.duplicateContentReduction >= 0.50, 'Duplicate content regression');
  return fixtures;
}

if (process.env.FAUNA_OUTPUT_BENCH_CHILD !== '1') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fauna-context-bench-'));
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
        stdio: 'inherit',
        env: { ...process.env, HOME: home, USERPROFILE: home, FAUNA_OUTPUT_BENCH_CHILD: '1' },
      });
      const timer = setTimeout(() => {
        console.error('Context-output benchmark exceeded its 60-second timeout.');
        child.kill('SIGTERM');
      }, 60000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); resolve(code ?? 1); });
    });
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
} else {
  const { stashOutput, retrieveOutputPage, searchOutputs, _internal } = await import('../server/lib/tool-output-cache.js');
  const scope = { projectId: 'benchmark-project', conversationId: 'benchmark-conversation', runId: 'benchmark-run' };
  const estimatedPromptTokens = await comparePrompts();
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 10);
  let rawBytes = 0;
  let replyBytes = 0;
  const timings = [];
  let partialPages = 0;
  let searches = 0;
  async function findAll(query, options = {}) {
    const hits = [];
    let cursor;
    const started = performance.now();
    for (let page = 0; page < 128; page++) {
      const result = await searchOutputs(query, { scope, ...options, cursor });
      searches++;
      const bytes = Buffer.byteLength(JSON.stringify(result));
      replyBytes += bytes;
      assert.ok(bytes < 40000, 'Search reply exceeded the chat cap');
      assert.ok(result.scannedBytes <= 8 * 1024 * 1024, 'Search exceeded its byte budget');
      assert.ok(result.scannedFiles <= 50, 'Search exceeded its source-count budget');
      hits.push(...result.hits);
      if (result.complete) {
        assert.equal(result.nextCursor, null);
        timings.push(performance.now() - started);
        return hits;
      }
      partialPages++;
      assert.ok(result.nextCursor, 'Partial search omitted its continuation');
      cursor = result.nextCursor;
    }
    throw new Error('Search did not terminate within 128 pages');
  }
  try {
    for (let i = 0; i < 200; i++) {
      const content = `source ${i}\n` + 'ordinary log observation\n'.repeat(500)
        + (i === 173 ? '\nRARE-CORPUS-MARKER\n' : '');
      rawBytes += Buffer.byteLength(content);
      await stashOutput(content, { scope, toolName: 'benchmark_log', callId: `call-${i}` });
    }
    let large = 'x'.repeat(24 * 1024 * 1024) + '\nEND-LARGE-MARKER\n';
    rawBytes += Buffer.byteLength(large);
    const largeHash = await stashOutput(large, { scope, toolName: 'benchmark_large_log', callId: 'large' });
    large = null;
    await _internal.cleanup;
    global.gc?.();
    for (let iteration = 0; iteration < 4; iteration++) {
      const hits = await findAll('RARE-CORPUS-MARKER');
      assert.equal(hits.length, 1, 'Corpus search lost or duplicated a match');
      const exact = await retrieveOutputPage(hits[0].hash, { scope, sourceId: hits[0].sourceId, offset: hits[0].offset });
      assert.ok(exact.content.includes('RARE-CORPUS-MARKER'), 'Search reference did not retrieve the match');
    }
    const largeHits = await findAll('END-LARGE-MARKER', { hash: largeHash });
    assert.equal(largeHits.length, 1, 'Large-output pagination missed its tail');
    assert.ok(partialPages > 0, 'Fixture did not exercise partial search results');
    const foreign = { ...scope, projectId: 'foreign-project' };
    assert.equal((await searchOutputs('END-LARGE-MARKER', { scope: foreign })).hits.length, 0);
    await new Promise(resolve => setTimeout(resolve, 20));
    global.gc?.();
    const report = {
      schema: 1, passed: true, fixture: { sources: 201, rawBytes }, searches, partialPages, estimatedPromptTokens,
      firstCorpusSearchMs: timings[0], repeatedCorpusSearchMs: timings.slice(1, 4), largeTailSearchMs: timings[4],
      modelReplyBytes: replyBytes, replyToStoredByteRatio: replyBytes / rawBytes,
      mainEventLoopP95Ms: delay.percentile(95) / 1e6, mainEventLoopMaxMs: delay.max / 1e6,
      baselineRss, peakRss, finalRss: process.memoryUsage().rss,
      limitations: 'Synthetic local cache workload, including seeding. OS disk caches are not flushed. RSS includes worker threads, not the complete Electron app. Prompt comparisons use estimated inputs, a small synthetic tool schema and fixed rounds, not provider billing, completion tokens or end-to-end accuracy.',
    };
    assert.ok(report.mainEventLoopMaxMs < 250, 'Main event loop exceeded the 250 ms responsiveness budget');
    assert.ok(report.peakRss - baselineRss < 384 * 1024 * 1024, 'Fixture exceeded its 384 MiB incremental RSS budget');
    assert.ok(report.replyToStoredByteRatio < 0.01, 'Fixture returned more than 1% of stored bytes');
    const outputIndex = process.argv.indexOf('--output');
    if (outputIndex >= 0) {
      if (!process.argv[outputIndex + 1]) throw new Error('--output requires a report path');
      await fs.writeFile(path.resolve(process.argv[outputIndex + 1]), JSON.stringify(report, null, 2) + '\n');
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    clearInterval(sample);
    delay.disable();
    await _internal.cleanup;
  }
}
