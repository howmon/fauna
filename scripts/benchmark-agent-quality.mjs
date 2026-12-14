#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITES = [
  'tests/task-requirements.test.js',
  'tests/chat-lifecycle-hooks-route.test.js',
  'tests/task-runner-chat-parity.test.js',
];

export function summarizeAgentQualityResults(result) {
  if (!Array.isArray(result?.testResults)) throw new Error('Invalid Vitest report: testResults is required');
  const families = result.testResults.map(suite => {
    if (typeof suite.name !== 'string' || !Array.isArray(suite.assertionResults)) {
      throw new Error('Invalid Vitest report: each suite needs a name and assertionResults');
    }
    const checks = suite.assertionResults;
    const failed = checks.filter(check => check.status === 'failed');
    return {
      suite: path.relative(ROOT, suite.name).split(path.sep).join('/'),
      total: checks.length,
      passed: checks.filter(check => check.status === 'passed').length,
      failed: failed.length,
      skipped: checks.filter(check => check.status !== 'passed' && check.status !== 'failed').length,
      failures: failed.map(check => ({
        name: check.fullName || check.title,
        messages: check.failureMessages,
      })),
    };
  });
  const total = families.reduce((count, family) => count + family.total, 0);
  const passed = families.reduce((count, family) => count + family.passed, 0);
  return {
    schemaVersion: 1,
    kind: 'deterministic-core-regression',
    liveModelEvaluation: false,
    passed: result.success === true && total > 0 && passed === total
      && SUITES.every(suite => families.some(family => family.suite === suite && family.total > 0)),
    checks: { total, passed, failed: families.reduce((count, family) => count + family.failed, 0),
      skipped: families.reduce((count, family) => count + family.skipped, 0) },
    families,
    limitations: [
      'Providers are mocked; fixtures exercise real task/context routing, file edits, shell checks and stream handling.',
      'This gate is not a live-model success rate or proof of parity with another agent.',
      'Real-device testing, long-horizon task benchmarks and held-out provider comparisons remain separate.',
    ],
  };
}

export function runAgentQualityBenchmarks({ output } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-agent-quality-'));
  const reportFile = path.join(directory, 'vitest.json');
  try {
    const run = spawnSync(process.execPath, [
      path.join(ROOT, 'node_modules/vitest/vitest.mjs'), 'run', ...SUITES,
      '--reporter=json', '--outputFile', reportFile,
    ], { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
    if (run.error) throw new Error('Agent quality checks could not run: ' + run.error.message);
    if (!fs.existsSync(reportFile)) {
      throw new Error('Agent quality checks produced no report: ' + (run.stderr || run.stdout).slice(-4000));
    }
    const report = summarizeAgentQualityResults(JSON.parse(fs.readFileSync(reportFile, 'utf8')));
    report.passed = report.passed && run.status === 0;
    report.runner = { exitCode: run.status, signal: run.signal };
    if (output) {
      const destination = path.resolve(output);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, JSON.stringify(report, null, 2) + '\n');
    }
    return report;
  } finally {
    fs.rmSync(reportFile, { force: true });
    fs.rmdirSync(directory);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--output' || !args[1])) {
      throw new Error('Usage: npm run bench:agent -- [--output <report.json>]');
    }
    const report = runAgentQualityBenchmarks({ output: args[1] });
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  } catch (error) {
    console.error('[agent-quality]', error.message);
    process.exitCode = 1;
  }
}
