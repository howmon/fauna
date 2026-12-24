import { describe, it, expect, vi } from 'vitest';

import { parseTestResults, runTestResults, testOutcome } from '../lib/test-results.js';
import { executeSelfTool } from '../self-tools.js';

describe('test results parser', () => {
  it.each([
    ['Gradle', 'org.opentest4j.AssertionFailedError\n1 test completed, 1 failed\nBUILD FAILED', '1 test completed\nBUILD SUCCESSFUL'],
    ['Maven', 'org.opentest4j.AssertionFailedError: expected 150000', 'Tests run: 1, Failures: 0, Errors: 0, Skipped: 0'],
    ['.NET', 'Assert.Equal() Failure: Values differ', 'Passed! - Failed: 0, Passed: 1, Skipped: 0, Total: 1'],
    ['Dart', 'Expected: <150000>\nActual: <0>', '00:01 +1: All tests passed!'],
    ['PHPUnit', 'Failed asserting that 0 is identical to 150000.', 'OK (1 test, 1 assertion)'],
    ['Swift Testing', 'Expectation failed: amount == 150000', 'Executed 0 tests\nTest run with 1 test passed after 0.001 seconds.'],
  ])('recognizes %s assertions and successful execution', (_runner, failure, success) => {
    expect(testOutcome({ exitCode: 1, stdout: failure })).toBe('assertion');
    expect(testOutcome({ exitCode: 0, ok: true, stdout: success })).toBe('passed');
  });

  it.each(['BUILD SUCCESSFUL in 1s\n1 actionable task: 1 up-to-date', 'No tests were found!!!',
    'Tests run: 1, Failures: 0, Errors: 0, Skipped: 1', 'No test matches the given testcase filter'])(
    'does not accept build-only or empty output: %s', stdout => {
      expect(testOutcome({ exitCode: 0, stdout, ok: true })).not.toBe('passed');
    });
  it.each([
    ['junit', '<testsuite><testcase name="amount"><failure message="0"/></testcase></testsuite>'],
    ['trx', '<TestRun xmlns="urn:trx"><Results><UnitTestResult testName="amount" outcome="Failed"/></Results></TestRun>'],
    ['json', JSON.stringify({ testResults: [{ assertionResults: [{ fullName: 'amount', status: 'failed' }] }] })],
    ['go-json', '{"Action":"run","Test":"amount"}\n{"Action":"fail","Test":"amount"}'],
    ['tap', 'TAP version 13\nnot ok 1 - amount\n1..1'],
  ])('recognizes %s records but never promotes them to a successful replay', (source, stdout) => {
    expect(parseTestResults(stdout).failures[0]).toMatchObject({ source, name: expect.stringContaining('amount') });
    expect(testOutcome({ exitCode: 1, stdout })).toBe('assertion');
    expect(testOutcome({ exitCode: 0, ok: true, stdout })).not.toBe('passed');
  });

  it.each(['<testsuite><testcase name="x"><error/></testcase></testsuite>', '<testsuite>', 'No tests executed',
    'TAP version 13\nok 1 - skipped # SKIP', 'running 0 tests', 'ok pkg (cached) [no tests to run]', 'unrecognized output'])(
    'does not count missing or invalid evidence: %s', stdout => {
      expect(testOutcome({ stdout, exitCode: 0, ok: true })).not.toBe('passed');
      expect(testOutcome({ stdout, exitCode: 1, ok: false })).not.toBe('assertion');
    });
  it('extracts Vitest-style failures', () => {
    const parsed = parseTestResults([
      ' FAIL  tests/example.test.js > feature > handles edge case',
      'AssertionError: expected true to be false',
      ' Test Files  1 failed | 2 passed (3)',
    ].join('\n'));

    expect(parsed.failures).toEqual([
      { name: 'tests/example.test.js > feature > handles edge case', message: 'AssertionError: expected true to be false', source: 'js-test' },
    ]);
    expect(parsed.summary.failed).toBe(1);
  });

  it('extracts pytest failures', () => {
    const parsed = parseTestResults('FAILED tests/test_api.py::test_auth - AssertionError: denied');

    expect(parsed.failures).toEqual([
      { name: 'tests/test_api.py::test_auth', message: 'AssertionError: denied', source: 'pytest' },
    ]);
  });

  it('extracts go test failures', () => {
    const parsed = parseTestResults('--- FAIL: TestWidget (0.12s)');

    expect(parsed.failures).toEqual([
      { name: 'TestWidget', duration: '0.12s', source: 'go-test' },
    ]);
  });

  it('runs a command through runShell and parses the output', async () => {
    const runShell = vi.fn(async () => 'FAILED tests/test_api.py::test_auth - AssertionError: denied');

    const result = await runTestResults({ command: 'pytest', cwd: '/tmp/project', runShell });

    expect(runShell).toHaveBeenCalledWith({
      command: 'pytest',
      cwd: '/tmp/project',
      timeoutMs: 180000,
      reason: 'structured test results',
    });
    expect(result.ok).toBe(true);
    expect(result.failures[0].name).toBe('tests/test_api.py::test_auth');
  });

  it('is exposed through fauna_test_results for supplied output', async () => {
    const raw = await executeSelfTool('fauna_test_results', {
      output: 'FAILED tests/test_api.py::test_auth - AssertionError: denied',
    });
    const result = JSON.parse(raw);

    expect(result.ok).toBe(true);
    expect(result.failures[0].source).toBe('pytest');
  });
});