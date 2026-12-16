#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(new URL('..', import.meta.url).pathname);
const runs = Math.max(1, Number(process.env.FAUNA_SMART_BENCH_RUNS) || 20);
const samples = [];

for (let index = 0; index < runs; index++) {
  const startedAt = performance.now();
  const result = spawnSync(process.execPath, [
    path.join(root, 'node_modules', 'vitest', 'vitest.mjs'),
    'run', 'tests/chat-lifecycle-hooks-route.test.js',
    '-t', 'completes news research through native tools',
    '--reporter=dot',
  ], { cwd: root, env: { ...process.env, FAUNA_SMART_AGENT_V2: '1' }, encoding: 'utf8' });
  const elapsedMs = performance.now() - startedAt;
  samples.push(elapsedMs);
  if (result.status !== 0) {
    process.stderr.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
    process.exit(result.status || 1);
  }
}

samples.sort((left, right) => left - right);
const percentile = value => samples[Math.min(samples.length - 1, Math.ceil(samples.length * value) - 1)];
const report = {
  schemaVersion: 1,
  fixture: 'smart-news-route-replay',
  runs,
  hardware: { platform: process.platform, arch: process.arch, node: process.version },
  medianMs: percentile(0.5),
  p95Ms: percentile(0.95),
  minMs: samples[0],
  maxMs: samples.at(-1),
  recordedAt: new Date().toISOString(),
};
fs.mkdirSync(path.join(root, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(root, 'artifacts', 'bench-agent-smart.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report, null, 2));
