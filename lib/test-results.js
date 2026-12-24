import { SaxesParser } from 'saxes';

function reportCases(text) {
  const cases = [];
  const add = (source, name, status, message = '') => cases.push({ source, name, status, message });
  if (/^<(?:\?xml|testsuites?\b|TestRun\b)/.test(text)) {
    const parser = new SaxesParser({ xmlns: true });
    let current;
    parser.on('opentag', tag => {
      const attr = key => tag.attributes[key]?.value;
      if (tag.local === 'testcase') {
        current = { name: attr('name'), status: 'passed' };
      } else if (current && ['failure', 'error', 'skipped'].includes(tag.local)) {
        current.status = tag.local === 'failure' ? 'failed' : tag.local;
        current.message = attr('message');
      } else if (tag.local === 'UnitTestResult') {
        const outcome = attr('outcome');
        add('trx', attr('testName'), outcome === 'Passed' ? 'passed' : outcome === 'Failed' ? 'failed' : 'skipped');
      }
    });
    parser.on('closetag', tag => {
      if (tag.local === 'testcase' && current) {
        add('junit', current.name, current.status, current.message);
        current = null;
      }
    });
    try { parser.write(text).close(); }
    catch (error) { return [{ source: 'xml', name: 'Invalid report', status: 'error', message: error.message }]; }
  } else if (text.startsWith('{')) {
    try {
      const report = JSON.parse(text);
      if (Array.isArray(report.testResults)) {
        for (const suite of report.testResults) {
          if (!Array.isArray(suite?.assertionResults)) continue;
          for (const item of suite.assertionResults) {
            if (item?.status) add('json', item.fullName || item.title, item.status, item.failureMessages?.[0]);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Some runners emit a stream of individual JSON events instead of one report.
      for (const line of text.split('\n')) {
        let event;
        try { event = JSON.parse(line); }
        catch (parseError) {
          if (!(parseError instanceof SyntaxError)) throw parseError;
          return [];
        }
        if (event?.Test && ['pass', 'fail', 'skip'].includes(event.Action)) {
          add('go-json', event.Test, event.Action === 'fail' ? 'failed' : event.Action === 'pass' ? 'passed' : 'skipped');
        }
      }
    }
  } else if (/^(?:TAP version \d+|(?:not )?ok \d+|1\.\.\d+)/m.test(text)) {
    for (const [, failed, name] of text.matchAll(/^(not )?ok \d+\b[ \t]*(.*)$/gm)) {
      add('tap', name, /#\s*(?:SKIP|TODO)\b/i.test(name) ? 'skipped' : failed ? 'failed' : 'passed');
    }
  }
  return cases;
}

export function parseTestResults(output = '') {
  const text = String(output || '').replace(/\x1b\[[\d;]*m/g, '').trim();
  const cases = reportCases(text);
  if (cases.length) {
    const failures = cases.filter(c => c.status === 'failed');
    const errors = cases.filter(c => c.status === 'error');
    return { failures, errors, summary: { failed: failures.length, total: cases.length,
      passed: cases.every(c => c.status === 'passed') } };
  }
  const failures = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m = line.match(/^\s*(?:×|FAIL|✕)\s+(.+?)\s*(?:\d+ms)?\s*$/);
    if (m) {
      failures.push({ name: m[1].trim(), message: (lines[i + 1] || '').trim(), source: 'js-test' });
      continue;
    }
    m = line.match(/^FAILED\s+(.+?)\s+-\s+(.+)$/);
    if (m) failures.push({ name: m[1].trim(), message: m[2].trim(), source: 'pytest' });
    m = line.match(/^--- FAIL:\s+(.+?)\s+\((.*?)\)$/);
    if (m) failures.push({ name: m[1].trim(), duration: m[2], source: 'go-test' });
  }
  const summary = {
    failed: failures.length,
    passed: !failures.length && !/\b0 passed\b/i.test(text) && /\bpassed\b/i.test(text),
  };
  return { failures, summary };
}

export function testOutcome(result) {
  if (!Number.isInteger(result?.exitCode) || result.killed || result.timedOut || result.signal || result.reused) return 'runner-error';
  const text = `${result.stdout || ''}\n${result.stderr || ''}`.replace(/\x1b\[[\d;]*m/g, '');
  const report = parseTestResults(result.testReport || result.stdout || result.stderr);
  if (report.errors?.length || /\b(?:no tests (?:found|ran|executed|to run|were found)|no matching tests|no test matches|no test files|failed to compile|compilation failure|PHP Fatal error|ModuleNotFoundError)\b/i.test(text)) return 'runner-error';
  if (result.exitCode !== 0) {
    const assertion = /AssertionError|AssertionFailedError|ERR_ASSERTION|assertion failed|Expected:|E\s+assert\b|Failed asserting that\b|assertion `[^`]+` failed|Assert\.\w+\(\) Failure|XCTAssert\w* failed|Expectation failed:|^Failure:|^\s*\d+\) Failure:/im;
    if (/build failed/i.test(text) && !report.failures.length && !/tests? completed, [1-9]\d* failed|there were failing tests/i.test(text)) return 'runner-error';
    return assertion.test(text) || report.failures.some(f => ['junit', 'trx', 'json', 'go-test', 'go-json'].includes(f.source)
      || (f.source === 'tap' && !/testCodeFailure|ERR_TEST_FAILURE/.test(text))) ? 'assertion' : 'runner-error';
  }
  if (!result.ok || result.stdoutTruncated || result.stderrTruncated || report.failures.length
    || /\b(?:0 passed|tests 0|[1-9]\d* skipped|skipped:?\s+[1-9]\d*|ran 0 tests|running 0 tests|0 runs|tests run: 0|[1-9]\d* failed|failures:\s*[1-9]\d*)\b/i.test(text)) return 'inconclusive';
  if (report.summary.total) return report.summary.passed ? 'passed' : 'inconclusive';
  if (/100% tests passed, 0 tests failed out of [1-9]\d*|Test run with [1-9]\d* tests?.* passed|Executed [1-9]\d* tests?, with 0 failures|[1-9]\d* test completed/i.test(text)) return 'passed';
  if (/\bexecuted 0 tests\b/i.test(text)) return 'inconclusive';
  const passed = /\b(?:[1-9]\d* passed|pass [1-9]\d*|[1-9]\d* runs?, [1-9]\d* assertions?|ran [1-9]\d* tests?|tests run: [1-9]\d*|passed:\s*[1-9]\d*|executed [1-9]\d* tests?|[1-9]\d* tests completed|[1-9]\d* examples?, 0 failures|tests?:\s*[1-9]\d* successful|[1-9]\d* tests?, [1-9]\d* assertions?|all tests passed)\b|^ok[ \t]+\S+|^PASS[ \t]*$/im;
  return passed.test(text) ? 'passed' : 'inconclusive';
}

export async function runTestResults(opts = {}) {
  if (typeof opts.runShell !== 'function') return { ok: false, error: 'runShell is not available in this context.' };
  const command = opts.command || 'npm test';
  const output = await opts.runShell({
    command,
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs || 180000,
    reason: 'structured test results',
    ...(opts.structured ? { structured: true } : {}),
  });
  if (opts.structured) {
    const result = JSON.parse(output);
    const text = [result.stdout, result.stderr].filter(Boolean).join('\n');
    return { ...result, command, ok: result.ok === true && result.exitCode === 0 && !result.timedOut && !result.killed,
      raw: text.slice(-12000), ...parseTestResults(text) };
  }
  const parsed = parseTestResults(output);
  return { ok: true, command, raw: String(output || '').slice(-12000), ...parsed };
}