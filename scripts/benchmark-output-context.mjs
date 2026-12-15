import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';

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
      schema: 1, passed: true, fixture: { sources: 201, rawBytes }, searches, partialPages,
      firstCorpusSearchMs: timings[0], repeatedCorpusSearchMs: timings.slice(1, 4), largeTailSearchMs: timings[4],
      modelReplyBytes: replyBytes, replyToStoredByteRatio: replyBytes / rawBytes,
      mainEventLoopP95Ms: delay.percentile(95) / 1e6, mainEventLoopMaxMs: delay.max / 1e6,
      baselineRss, peakRss, finalRss: process.memoryUsage().rss,
      limitations: 'Synthetic local cache workload, including seeding. OS disk caches are not flushed. RSS includes worker threads, not the complete Electron app. Reply bytes are not model tokens or an end-to-end agent accuracy score.',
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
