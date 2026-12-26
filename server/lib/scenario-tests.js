import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathWithinRoot } from './task-scope.js';

export const testFile = /(?:^|[/\\])(?:tests?|__tests__|spec|src[/\\]test)[/\\]|\.(?:test|spec)\.|(?:^|[/\\])test_|(?:_test|_spec|Tests?)\.(?:go|rs|rb|py|php|java|kt|cs|swift|dart|cc|cpp|cxx|c)$/i;

// A selector must resolve to real test inputs. Never use an arbitrary command
// or a report supplied by the model as the identity of a regression check.
const adapters = [
  ['Node', 'package.json', /^(?:node --test|(?:\.\/node_modules\/\.bin\/)?(?:vitest run|jest)(?: --reporter=json| --json)?) ([\w./-]+\.[cm]?[jt]sx?)$/],
  ['Python', 'pyproject.toml', /^(?:pytest|python\d* -m (?:pytest|unittest)) ([\w./-]+\.py)(?:::\w+)*$/],
  ['Laravel', 'artisan', /^php artisan test (?:--filter[= ][a-zA-Z_]\w* )?([\w./-]+\.php)(?: --filter[= ][a-zA-Z_]\w*)?(?: --testdox)?$/],
  ['PHPUnit', 'composer.json', /^(?:php )?(?:\.\/)?(?:vendor\/bin\/)?phpunit(?:\.phar)? (?:--filter[= ]\w+ )?([\w./-]+\.php)(?: --filter[= ]\w+)?$/],
  ['Ruby', 'Gemfile', /^(?:ruby(?: -Itest)?|(?:bundle exec )?rspec) ([\w./-]+\.rb)(?::\d+)?$/],
  ['Dart/Flutter', 'pubspec.yaml', /^(?:dart|flutter) test ([\w./-]+\.dart)$/],
  ['Go', 'go.mod', /^go test(?: -json)? ([\w./-]+_test\.go)(?: -run \^?Test\w+\$?)?$/],
  ['Go', 'go.mod', /^go test(?: -json)? (\.(?:\/[\w/-]+)?) -run \^?(Test\w+)\$?(?: -count=1)?$/, (dir, name, cwd) => {
    const folder = path.resolve(cwd, dir);
    if (!pathWithinRoot(folder, cwd) || !fs.existsSync(folder) || !pathWithinRoot(fs.realpathSync(folder), cwd)
      || !fs.statSync(folder).isDirectory()) return [];
    return fs.readdirSync(folder).filter(f => f.endsWith('_test.go')).map(f => path.join(dir, f));
  }],
  ['Rust', 'Cargo.toml', /^cargo test(?: --offline)? --test ([\w-]+)(?: \w+)?$/, name => [`tests/${name}.rs`]],
  ['Maven', 'pom.xml', /^(?:mvn|\.\/mvnw) test -Dtest=((?:\w+\.)*\w+)(?:#\w+)?$/, javaFiles],
  ['Gradle', 'build.gradle', /^(?:gradle|\.\/gradlew) test --tests ((?:\w+\.)*\w+Tests?)(?:\.\w+)?(?: --rerun-tasks)?$/, javaFiles],
  ['.NET', '*.csproj', /^dotnet test --filter (?:FullyQualifiedName[~=])?((?:\w+\.)*\w+Tests?)(?:\.\w+)?$/, name => {
    const file = `${name.split('.').at(-1)}.cs`;
    return [file, `Tests/${file}`, name.replaceAll('.', '/') + '.cs'];
  }],
  ['Swift', 'Package.swift', /^swift test --filter (?:(\w+)\.)?(\w+Tests?)(?:\/\w+)?$/, (module, name, cwd) => {
    if (module) return [`Tests/${module}/${name}.swift`];
    const dir = path.join(cwd, 'Tests');
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return [];
    const suites = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory());
    return [`Tests/${name}.swift`, ...suites.map(entry => `Tests/${entry.name}/${name}.swift`)];
  }],
  ['CTest', 'CMakeLists.txt', /^ctest(?: --test-dir ([\w./-]+))? -R \^?([\w-]+)\$?(?: --output-on-failure)?$/, (build, name, cwd) => {
    if (build) {
      const dir = path.resolve(cwd, build);
      if (!pathWithinRoot(dir, cwd) || !fs.existsSync(dir) || !pathWithinRoot(fs.realpathSync(dir), cwd)) return [];
    }
    return ['cpp', 'cc', 'cxx', 'c'].flatMap(ext => [`tests/${name}.${ext}`, `tests/${name}_test.${ext}`]);
  }],
];

function javaFiles(name) {
  const file = name.replaceAll('.', '/');
  return [`src/test/java/${file}.java`, `src/test/kotlin/${file}.kt`];
}

function matchRunner(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return null;
  if (/--filter[= ].*--filter[= ]/.test(command)) return null;
  // Only quoted method alternatives are one shell argument. Keep the original
  // command intact for execution and the content-bound replay identity.
  const shape = command.trim().replace(/(--filter[= ])(['"])(?:\w+(?:\|\w+)*|\w+\(\w+(?:\|\w+)+\))\2(?= |$)/, '$1method');
  for (const [name, , pattern, resolve] of adapters) {
    const match = (name === 'PHPUnit' || name === 'Laravel' ? shape : command.trim()).match(pattern);
    if (match && !match[1]?.startsWith('-') && !match[2]?.startsWith('-')) return { name, match, resolve };
  }
  return null;
}

export const isFocusedTestCommand = command => !!matchRunner(command);

export function testIdentity(root, cwd, command) {
  const runner = matchRunner(command);
  if (!runner || !root || !fs.existsSync(cwd || root)) return null;
  if (cwd && (typeof cwd !== 'string' || !path.isAbsolute(cwd))) return null;
  const dir = fs.realpathSync(cwd || root);
  const base = fs.realpathSync(root);
  if (!pathWithinRoot(dir, base) || !fs.statSync(dir).isDirectory()) return null;
  const { match, resolve, name } = runner;
  const inputs = resolve ? [...new Set(resolve(match[1], match[2], dir))] : [match[1]];
  if (!inputs.length || inputs.length > 128) return null;
  const hash = crypto.createHash('sha256').update(JSON.stringify([dir, command]));
  let count = 0, bytes = 0;
  for (const file of inputs.sort()) {
    const target = path.resolve(dir, file);
    if (!pathWithinRoot(target, base)) return null;
    if (!fs.existsSync(target)) continue;
    const real = fs.realpathSync(target);
    if (!pathWithinRoot(real, base) || !testFile.test(path.relative(base, real))) return null;
    const stat = fs.statSync(real);
    bytes += stat.size;
    if (!stat.isFile() || bytes > 8 * 1024 * 1024) return null;
    hash.update(JSON.stringify([real, stat.size])).update(fs.readFileSync(real));
    count++;
  }
  if (count > 1 && name !== 'Go') return null;
  if (!count) return null;
  const identity = { key: hash.digest('hex'), name };
  if (name === 'Gradle') {
    const report = path.join(dir, 'build/test-results/test', `TEST-${match[1]}.xml`);
    return { ...identity, report, previousReport: reportStamp(report, dir), dir };
  }
  return identity;
}

function reportStamp(report, dir) {
  if (!fs.existsSync(report) || !pathWithinRoot(fs.realpathSync(report), dir)) return null;
  const stat = fs.statSync(report, { bigint: true });
  if (!stat.isFile() || stat.size > 1_000_000n) return null;
  return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
}

// Gradle normally prints only BUILD SUCCESSFUL. Require a fresh suite report,
// not a stale result left behind by an up-to-date or cached build.
export function freshGradleReport(initial, result) {
  if (!initial?.report || !Number.isInteger(result?.exitCode) || result.timedOut || result.killed
    || result.reused || /:test\s+(?:UP-TO-DATE|FROM-CACHE|NO-SOURCE|SKIPPED)/.test(result.stdout || '')) return null;
  const stamp = reportStamp(initial.report, initial.dir);
  if (!stamp || stamp === initial.previousReport) return null;
  return fs.readFileSync(initial.report, 'utf8');
}

const binaries = {
  Node: 'node', Python: 'python3', Laravel: 'php', PHPUnit: 'php', Ruby: 'ruby',
  'Dart/Flutter': 'dart', Go: 'go', Rust: 'cargo', Maven: 'mvn', Gradle: 'gradle',
  '.NET': 'dotnet', Swift: 'swift', CTest: 'ctest',
};

export function executableOnPath(bin, searchPath) {
  return searchPath.split(path.delimiter).some(dir => {
    if (!path.isAbsolute(dir)) return false;
    const file = path.join(dir, process.platform === 'win32' ? bin + '.exe' : bin);
    try {
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
      fs.accessSync(file, fs.constants.X_OK);
      return true;
    }
    catch (error) {
      if (['EACCES', 'ENOENT', 'ENOTDIR', 'EPERM', 'ELOOP'].includes(error.code)) return false;
      throw error;
    }
  });
}

// Answer setup probes without executing compound shell strings or reading environment secrets.
export function phpTestPreflight(root, inspected, searchPath) {
  const base = fs.realpathSync(root);
  const file = path.relative(base, inspected);
  if (!/^[\w./-]+Test\.php$/i.test(file) || !pathWithinRoot(inspected, base)) return null;
  const present = relative => {
    const target = path.join(base, relative);
    return !!fs.statSync(target, { throwIfNoEntry: false })?.isFile() && pathWithinRoot(fs.realpathSync(target), base);
  };
  const phpOnPath = executableOnPath('php', searchPath);
  const phpunit = present('vendor/bin/phpunit');
  const artisan = present('artisan');
  const command = `php ${phpunit ? 'vendor/bin/phpunit' : 'artisan test'} ${file}`;
  if (!testIdentity(base, base, command)) return null;
  return { phpOnPath, phpunit, artisan, testingEnvFile: present('.env.testing'), phpunitXml: present('phpunit.xml'),
    command: phpOnPath && (phpunit || artisan) ? command : null };
}

const nameTerms = file => path.parse(file).name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]{3,}/g) || [];

export function relatedTests(entries, source) {
  const symbols = new Set(nameTerms(source).filter(term => !/^(?:controller|service|index|model|main|lib|test|spec|tests)$/.test(term)));
  if (!symbols.size) return [];
  const matches = [];
  for (const { path: file } of entries) {
    if (!testFile.test(file) || file.length > 180) continue;
    const shared = nameTerms(file).filter(term => symbols.has(term));
    if (shared.length) matches.push({ file, shared });
  }
  return matches.sort((a, b) => b.shared.length - a.shared.length || a.file.localeCompare(b.file)).slice(0, 4);
}

export function scenarioHints(entries, intent, root, searchPath = '') {
  const words = value => value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  const terms = new Set(words(intent));
  const runners = new Set();
  const sources = [], tests = [];
  const markers = new Set(entries.map(entry => path.basename(entry.path)));
  for (const item of fs.readdirSync(root, { withFileTypes: true })) if (item.isFile()) markers.add(item.name);
  for (const [name, marker] of adapters) {
    if (markers.has(marker) || (marker === '*.csproj' && [...markers].some(f => f.endsWith('.csproj')))
      || (name === 'Gradle' && markers.has('build.gradle.kts'))
      || (name === 'Python' && ['pytest.ini', 'requirements.txt', 'setup.py'].some(f => markers.has(f)))) runners.add(name);
  }
  for (const { path: file } of entries) {
    const base = path.basename(file);
    const score = words(base).filter(word => terms.has(word) && !/^(?:test|tests|spec)$/.test(word)).length;
    if (score && file.length <= 180) (testFile.test(file) ? tests : sources).push({ file, score });
  }
  const top = list => list.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file)).slice(0, 4).map(x => x.file);
  const onPath = [...new Set([...runners].map(name => binaries[name]))].filter(bin => executableOnPath(bin, searchPath));
  const selected = top(sources);
  const related = selected.map(source => ({ source, candidates: relatedTests(entries, source) }))
    .filter(link => link.candidates.length);
  return { runners: [...runners], onPath, sources: selected, tests: top(tests), related };
}
