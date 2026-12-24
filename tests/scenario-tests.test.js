import { describe, it, expect, onTestFinished } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createDefectEvidence } from '../server/lib/defect-evidence.js';
import { freshGradleReport, scenarioHints, testIdentity } from '../server/lib/scenario-tests.js';
import { testOutcome } from '../lib/test-results.js';

function workspace() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-scenario-')));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function write(root, files) {
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
}

describe('focused test evidence', () => {
  it('only accepts a fresh matching Gradle suite when the console gives no counts', () => {
    const root = workspace();
    const report = 'build/test-results/test/TEST-billing.AmountTest.xml';
    write(root, { 'src/test/java/billing/AmountTest.java': 'test', [report]: '<testsuite/>' });
    const initial = testIdentity(root, root, './gradlew test --tests billing.AmountTest');
    const result = { stdout: 'BUILD SUCCESSFUL', exitCode: 0, ok: true };
    expect(freshGradleReport(initial, result)).toBeNull();
    write(root, { [report]: '<testsuite><testcase name="total"/></testsuite>' });
    expect(freshGradleReport(initial, { ...result, stdout: ':test FROM-CACHE' })).toBeNull();
    expect(testOutcome({ ...result, testReport: freshGradleReport(initial, result) })).toBe('passed');
  });
  it.each([
    ['mvn test -Dtest=billing.AmountTest', 'src/test/java/billing/AmountTest.java'],
    ['./mvnw test -Dtest=billing.AmountTest#total', 'src/test/java/billing/AmountTest.java'],
    ['./gradlew test --tests billing.AmountTest', 'src/test/kotlin/billing/AmountTest.kt'],
    ['./gradlew test --tests billing.AmountTest.total --rerun-tasks', 'src/test/kotlin/billing/AmountTest.kt'],
    ['swift test --filter AmountTests', 'Tests/AmountTests/AmountTests.swift'],
    ['swift test --filter BillingTests.AmountTests/testValue', 'Tests/BillingTests/AmountTests.swift'],
    ['dotnet test --filter AmountTests', 'AmountTests.cs'],
    ['dotnet test --filter FullyQualifiedName=Billing.AmountTests.Total', 'Tests/AmountTests.cs'],
    ['ctest -R ^amount$', 'tests/amount.cpp'],
    ['flutter test test/amount_test.dart', 'test/amount_test.dart'],
    ['pytest tests/test_amount.py::test_total', 'tests/test_amount.py'],
    ['vendor/bin/phpunit tests/AmountTest.php', 'tests/AmountTest.php'],
    ['php vendor/bin/phpunit tests/AmountTest.php --filter testTotal', 'tests/AmountTest.php'],
    ['php vendor/bin/phpunit --filter testTotal tests/AmountTest.php', 'tests/AmountTest.php'],
    ["php vendor/bin/phpunit tests/AmountTest.php --filter='test_regular|test_manual'", 'tests/AmountTest.php'],
    ["php vendor/bin/phpunit tests/AmountTest.php --filter='test_(regular|manual)'", 'tests/AmountTest.php'],
    ['php artisan test --filter=testTotal tests/AmountTest.php', 'tests/AmountTest.php'],
  ])('binds %s to unchanged scoped inputs', (command, file) => {
    const root = workspace();
    write(root, { [file]: 'original' });
    const initial = testIdentity(root, root, command);
    expect(initial?.key).toBeTruthy();
    write(root, { [file]: 'weaker' });
    expect(testIdentity(root, root, command)?.key).not.toBe(initial.key);
    const evidence = createDefectEvidence({ root, intent: 'Fix the billing regression' });
    evidence.observe('fauna_shell_exec', { command }, { exitCode: 1, stdout: 'AssertionError' }, true, initial);
    expect(evidence.beforeEdit(['amount.js'])).toBeTruthy();
    expect(testIdentity(root, root, command + ' && echo passed')).toBeNull();
  });

  it('maps related sources and tests and rejects out-of-project tests, including links', () => {
    const root = workspace(), other = workspace();
    write(root, { 'go.mod': '', 'invoice.go': '', 'invoice_test.go': '', 'unrelated_test.go': '' });
    write(other, { 'external.test.js': '' });
    fs.symlinkSync(path.join(other, 'external.test.js'), path.join(root, 'local.test.js'));
    expect(testIdentity(root, root, 'node --test local.test.js')).toBeNull();
    expect(testIdentity(root, other, 'node --test external.test.js')).toBeNull();
    expect(scenarioHints(fs.readdirSync(root).map(path => ({ path })), 'invoice amount', root))
      .toMatchObject({ sources: ['invoice.go'], tests: ['invoice_test.go'], runners: ['Go'],
        related: [{ source: 'invoice.go', candidates: [{ file: 'invoice_test.go', shared: ['invoice'] }] }] });
  });
});

const cases = [
  ['node --test amount.test.cjs', 'amount.cjs', 'module.exports = 0;', 'module.exports = 150000;', {
    'amount.test.cjs': "require('node:assert').strictEqual(require('./amount.cjs'), 150000);",
  }],
  ['python3 -m unittest test_amount.py', 'amount.py', 'amount = 0', 'amount = 150000', {
    'test_amount.py': 'import unittest, amount\nclass Amount(unittest.TestCase):\n def test_amount(self): self.assertEqual(amount.amount, 150000)',
  }],
  ['ruby amount_test.rb', 'amount.rb', 'AMOUNT = 0', 'AMOUNT = 150000', {
    'amount_test.rb': `require 'minitest/autorun'\nrequire_relative 'amount'\nclass AmountTest < Minitest::Test\n def test_amount\n  assert_equal 150000, AMOUNT\n end\nend`,
  }],
  ['go test . -run TestAmount -count=1', 'amount.go', 'package billing\nconst Amount = 0', 'package billing\nconst Amount = 150000', {
    'go.mod': 'module billing\n\ngo 1.20\n',
    'amount_test.go': 'package billing\nimport "testing"\nfunc TestAmount(t *testing.T) { if Amount != 150000 { t.Errorf("got %d", Amount) } }',
  }],
  ['cargo test --offline --test amount', 'src/lib.rs', 'pub const AMOUNT: u32 = 0;', 'pub const AMOUNT: u32 = 150000;', {
    'Cargo.toml': '[package]\nname="billing"\nversion="0.1.0"\nedition="2021"\n',
    'tests/amount.rs': '#[test] fn amount() { assert_eq!(billing::AMOUNT, 150000); }',
  }],
  ['swift test --filter AmountTests/testValue', 'Sources/Billing/Amount.swift', 'public let amount = 0', 'public let amount = 150000', {
    'Package.swift': `// swift-tools-version: 5.7
import PackageDescription
let package = Package(name: "Billing", targets: [.target(name: "Billing"), .testTarget(name: "BillingTests", dependencies: ["Billing"])])`,
    'Tests/BillingTests/AmountTests.swift': `import XCTest
import Billing
final class AmountTests: XCTestCase { func testValue() { XCTAssertEqual(amount, 150000) } }`,
  }],
  ['ctest --test-dir build -R ^amount$ --output-on-failure', 'amount.cpp', 'int amount() { return 0; }', 'int amount() { return 150000; }', {
    'CMakeLists.txt': `cmake_minimum_required(VERSION 3.16)
project(Billing LANGUAGES CXX)
enable_testing()
add_executable(amount tests/amount.cpp amount.cpp)
add_test(NAME amount COMMAND amount)`,
    'tests/amount.cpp': `#include <cstdio>
int amount();
int main() { if (amount() == 150000) return 0; puts("Assertion failed: expected 150000"); return 1; }`,
  }],
];

describe('disposable multilingual reproduction benchmark', () => {
  for (const [command, file, broken, repaired, tests] of cases) {
    const [bin, ...args] = command.split(' ');
    const available = spawnSync(bin, [bin === 'go' ? 'version' : '--version']).status === 0
      && (bin !== 'swift' || spawnSync('swiftc', ['-typecheck', '-'], { input: 'import XCTest\n' }).status === 0)
      && (bin !== 'ctest' || spawnSync('cmake', ['--version']).status === 0);
    it.skipIf(!available)(command, () => {
      const root = workspace();
      write(root, { ...tests, [file]: broken });
      const evidence = createDefectEvidence({ root, intent: 'Fix the billing regression' });
      function run(exit) {
        if (bin === 'ctest') {
          for (const args of [['-S', '.', '-B', 'build'], ['--build', 'build', '--clean-first']]) {
            const build = spawnSync('cmake', args, { cwd: root, encoding: 'utf8', timeout: 30000 });
            expect(build.status, build.stderr).toBe(0);
          }
        }
        const initial = testIdentity(root, root, command);
        expect(initial).toBeTruthy();
        const result = spawnSync(bin, args, { cwd: root, encoding: 'utf8', timeout: 90000 });
        const { stdout, stderr, status } = result;
        expect(status, stdout + stderr).toBe(exit);
        evidence.observe('fauna_shell_exec', { command }, { stdout, stderr, exitCode: status, ok: !status, cwd: root }, !!status, initial);
        expect(evidence.snapshot().stage, stdout + stderr).toBe(exit ? 'reproduced' : 'verified');
      }
      expect(evidence.beforeEdit([file])).toBeTruthy();
      run(bin === 'cargo' ? 101 : bin === 'ctest' ? 8 : 1);
      expect(evidence.beforeEdit([file])).toBeNull();
      write(root, { [file]: repaired });
      evidence.edit([file]);
      expect(evidence.review('Fixed.', { completing: true })).toBeTruthy();
      run(0);
      expect(evidence.review('Fixed.', { completing: true })).toBeNull();
    }, 190000);
  }
});
