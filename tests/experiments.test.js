import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { experiment } from '../server/lib/experiments.js';
import { testRunRegistry } from '../server/lib/test-run-registry.js';

const trial = {
  action: 'run', hypothesis: 'The amount should be 150000', command: 'node bench.js',
  patch: '--- a/value\n+++ b/value\n@@ -1 +1 @@\n-0\n+150000\n',
};

describe.skipIf(process.platform === 'win32')('controlled experiments', () => {
  let dir, root, options;
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-trials-')));
    root = path.join(dir, 'repo');
    fs.mkdirSync(root);
    options = { root, configDir: dir, shellBin: '/bin/sh', writable: true, context: { projectId: 'one' } };
    git('init', '-q');
    fs.writeFileSync(path.join(root, 'value'), '0\n');
    fs.writeFileSync(path.join(root, 'bench.js'), `
      const fs = require('node:fs');
      const amount = Number(fs.readFileSync('value'));
      fs.writeFileSync('generated', 'scratch');
      console.log(process.cwd(), amount);
      if (!amount) process.exitCode = 1;
      if (process.argv[2]) setTimeout(() => {}, 5000);
    `);
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    fs.writeFileSync(path.join(root, 'value'), 'unsaved\n');
  });
  afterEach(() => {
    try {
      expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1);
      expect(fs.readFileSync(path.join(root, 'value'), 'utf8')).toBe('unsaved\n');
      expect(fs.existsSync(path.join(root, 'generated'))).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('persists independent trial measurements without promoting the candidate', async () => {
    const result = await experiment(trial, options);
    expect(result).toMatchObject({ ok: true, experiment: {
      baseline: { status: 'failed', exitCode: 1 }, candidate: { status: 'passed', exitCode: 0 },
    } });
    const { id, baseline, candidate } = result.experiment;
    expect(baseline.stdout).toContain('/baseline 0');
    expect(candidate.stdout).toContain('/candidate 150000');
    expect(await experiment({ action: 'get', id }, options)).toEqual(result);
    expect(await experiment({ action: 'list' }, { ...options, context: { projectId: 'two' } })).toEqual({ ok: true, items: [] });
  });

  it.each([['timeoutMs', 120, 'timeout'], ['memoryMiB', 1, 'memory'], ['outputBytes', 5, 'output']])(
    'terminates the baseline on %s and prevents the next launch', async (key, value, reason) => {
      const result = await experiment({ ...trial, command: 'node bench.js wait', [key]: value }, options);
      expect(result).toMatchObject({ ok: false, experiment: { status: 'stopped', baseline: { reason } } });
      expect(result.experiment.candidate).toBeUndefined();
    });

  it('rejects overlap, propagates cancellation and releases the experiment slot', async () => {
    const controller = new AbortController();
    const pending = experiment({ ...trial, command: 'node bench.js wait' }, { ...options, signal: controller.signal });
    await expect(experiment(trial, options)).rejects.toThrow('Another experiment');
    const deadline = Date.now() + 3000;
    while (!(await testRunRegistry.list()).activeCount && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, experiment: { baseline: { reason: 'cancelled' } } });
    expect((await experiment(trial, options)).ok).toBe(true);
  });

  it('retains baseline evidence on invalid patches and rejects unsupported runs', async () => {
    await expect(experiment({ ...trial, patch: 'bad' }, options)).resolves.toMatchObject({
      ok: false, experiment: { status: 'error', baseline: { exitCode: 1 } },
    });
    await expect(experiment(trial, { ...options, writable: false })).rejects.toThrow('writable');
    await expect(experiment({ ...trial, memoryMiB: 10000 }, options)).rejects.toThrow('memoryMiB');
    await expect(experiment({ ...trial, command: 'node bench.js && echo ok' }, options)).rejects.toThrow('direct');
  });
});
