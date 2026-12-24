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
  ['Laravel', 'artisan', /^php artisan test ([\w./-]+\.php)(?: --filter[= ][a-zA-Z_]\w*)?$/],
  ['PHPUnit', 'composer.json', /^(?:\.\/)?(?:vendor\/bin\/)?phpunit ([\w./-]+\.php)(?: --filter[= ]\w+)?$/],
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
  ['Maven', 'pom.xml', /^mvn test -Dtest=([\w.]+)(?:#\w+)?$/, javaFiles],
  ['Gradle', 'build.gradle', /^(?:gradle|\.\/gradlew) test --tests ([\w.]+)$/, javaFiles],
  ['.NET', '*.csproj', /^dotnet test --filter (?:FullyQualifiedName~)?([\w.]+Tests?)$/, name => [`${name.split('.').at(-1)}.cs`]],
  ['Swift', 'Package.swift', /^swift test --filter (\w+Tests?)(?:\/\w+)?$/, name => [`Tests/${name}/${name}.swift`, `Tests/${name}.swift`]],
  ['CTest', 'CMakeLists.txt', /^ctest -R \^?(\w+)\$?$/, name => ['cpp', 'cc', 'cxx', 'c'].map(ext => `tests/${name}.${ext}`)],
];

function javaFiles(name) {
  const file = name.replaceAll('.', '/');
  return [`src/test/java/${file}.java`, `src/test/kotlin/${file}.kt`];
}

function matchRunner(command) {
  if (typeof command !== 'string' || /[\r\n]/.test(command)) return null;
  for (const [name, , pattern, resolve] of adapters) {
    const match = command.trim().match(pattern);
    if (match && !match[1].startsWith('-')) return { name, match, resolve };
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
  const inputs = resolve ? resolve(match[1], match[2], dir) : [match[1]];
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
  return count ? { key: hash.digest('hex'), name } : null;
}

const binaries = {
  Node: 'node', Python: 'python3', Laravel: 'php', PHPUnit: 'php', Ruby: 'ruby',
  'Dart/Flutter': 'dart', Go: 'go', Rust: 'cargo', Maven: 'mvn', Gradle: 'gradle',
  '.NET': 'dotnet', Swift: 'swift', CTest: 'ctest',
};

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
  const onPath = [...new Set([...runners].map(name => binaries[name]))].filter(bin =>
    searchPath.split(path.delimiter).some(dir => {
      if (!path.isAbsolute(dir)) return false;
      const file = path.join(dir, process.platform === 'win32' ? bin + '.exe' : bin);
      return fs.existsSync(file) && fs.statSync(file, { throwIfNoEntry: false })?.isFile();
    }));
  const selected = top(sources);
  const related = selected.map(source => ({ source, candidates: relatedTests(entries, source) }))
    .filter(link => link.candidates.length);
  return { runners: [...runners], onPath, sources: selected, tests: top(tests), related };
}
