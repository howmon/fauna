import fs from 'node:fs';
import path from 'node:path';

export function resolveBrowserExtensionRoot(rootPath, files = []) {
  const root = path.resolve(rootPath || process.cwd());
  const withinRoot = target => target === root || target.startsWith(root + path.sep);
  const targets = files.length ? files.map(file => path.resolve(root, typeof file === 'string' ? file : file.path)) : [root];
  const roots = targets.map(target => {
    if (!withinRoot(target)) return null;
    let directory = target === root ? root : path.dirname(target);
    while (withinRoot(directory)) {
      const manifestPath = path.join(directory, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          return [2, 3].includes(manifest.manifest_version) && typeof manifest.name === 'string'
            && typeof manifest.version === 'string' ? directory : null;
        } catch (error) {
          console.warn('[verification] cannot inspect extension manifest:', error.message);
          return null;
        }
      }
      if (directory === root || fs.existsSync(path.join(directory, 'package.json'))) break;
      directory = path.dirname(directory);
    }
    return null;
  });
  return roots[0] && roots.every(directory => directory === roots[0]) ? roots[0] : null;
}

export function resolveVerificationRoot(rootPath, files = []) {
  const root = path.resolve(rootPath || process.cwd());
  const withinRoot = directory => {
    const relative = path.relative(root, directory);
    return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
  };
  const nearestPackage = directory => {
    while (withinRoot(directory)) {
      if (fs.existsSync(path.join(directory, 'package.json')) || fs.existsSync(path.join(directory, 'pyproject.toml'))) {
        return directory;
      }
      if (directory === root) break;
      directory = path.dirname(directory);
    }
    return root;
  };
  const packages = [];
  for (const file of files) {
    const name = typeof file === 'string' ? file : file?.path;
    if (!name) continue;
    const target = path.resolve(root, name.split(/[*?{]/, 1)[0]);
    if (!withinRoot(target)) continue;
    let directory = path.dirname(target);
    try {
      if (fs.existsSync(target) && fs.statSync(target).isDirectory()) directory = target;
    } catch (error) {
      console.warn('[verification] cannot inspect changed path:', error.message);
    }
    packages.push(nearestPackage(directory));
  }
  if (!packages.length) return root;
  let common = packages[0];
  while (!packages.every(directory => directory === common || directory.startsWith(common + path.sep))) {
    common = path.dirname(common);
  }
  return nearestPackage(common);
}

// Ignore environment setup and version probes when recognizing a retry.
// These are reports from a deployment script, not independent behavioral proof.
export function deploymentObservation(command, result) {
  if (!result?.ok || result.exitCode !== 0 || result.killed || result.timedOut
    || !/\bssh\s/.test(command)) return null;
  const output = String(result.stdout || '');
  const signals = {};
  const service = output.match(/^pm2=(online|offline|stopped|errored)\b/m);
  if (service) signals.service = service[1];
  for (const key of ['local', 'public']) {
    const status = output.match(new RegExp(`(?:^|\\s)${key}=([1-5]\\d\\d)(?=\\s|$)`));
    if (status) signals[key] = Number(status[1]);
  }
  const hashes = output.match(/^hashes=(match|mismatch)$/m);
  if (hashes) signals.artifacts = hashes[1];
  return Object.keys(signals).length ? { source: 'command-output', ...signals } : null;
}

// A failed checksum preflight short-circuits && before the runner starts.
// Only reconcile a duplicated package prefix when stderr identifies those paths.
export function correctedPreflight(command, cwd, result) {
  if (!result || result.exitCode !== 1 || result.killed || result.timedOut || result.stdout?.trim()) return null;
  const match = command.match(/^(sha256sum|shasum -a 256) ((?:[\w./-]+ )*[\w./-]+) && (npm (?:run )?test)(?: -- --runInBand)?$/);
  if (!match) return null;
  const prefix = path.basename(cwd) + '/';
  const errors = String(result.stderr || '').trim().split(/\r?\n/);
  const files = match[2].split(' ');
  if (errors.length !== files.length || !files.every((file, i) =>
    file.startsWith(prefix) && !file.split('/').some(part => !part || part === '..')
    && errors[i] === `${match[1].split(' ')[0]}: ${file}: No such file or directory`
    && !fs.existsSync(path.resolve(cwd, file)) && fs.existsSync(path.resolve(cwd, file.slice(prefix.length))))) return null;
  return `${match[1]} ${files.map(file => file.slice(prefix.length)).join(' ')} && ${match[3]}`;
}

function commandPieces(text, allowSeparators = false) {
  const pieces = text.match(/(?:[^"';&|\n]|"(?:\\.|[^"\\])*"|'[^']*')+|&&|[;&|\n]/g) || [];
  return pieces.join('') === text && (allowSeparators || !pieces.some(value => /^[;&|\n]$/.test(value))) ? pieces : [];
}

// A semicolon-separated inspection reports the last command's status, not
// whether every preceding read succeeded. Never reinterpret an assertion.
export function emptySearch(command, result) {
  if (result.exitCode !== 1 || result.stderr?.trim() || result.stderrTruncated || result.killed
    || result.timedOut || result.signal || /[<>`$\n]|\\;|(?:^|\s)#/.test(command)) return null;
  const parts = commandPieces(command.trim(), true).map(part => part.trim());
  const last = parts.at(-1);
  if (!/^(?:grep|rg)\s/.test(last) || /(?:^|\s)-(?:\w*[qs]\w*|-quiet|-silent|-files-without-match|-no-messages)\b/.test(command)) return null;
  if (!parts.slice(0, -1).every((part, i) => i % 2 ? part === ';'
    : /^(?:cat|head|tail|grep|rg)\s/.test(part) || /^sed -n '\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*' /.test(part))) return null;
  return parts.length === 1 ? 'No matches' : 'Final search: no matches. Earlier output retained; individual read statuses are unknown.';
}

// A later command or pipeline can mask PHPUnit's exit status. Attribute only
// failures to a single identifiable runner; never infer a pass from a batch.
export function failedPhpUnitInvocation(command, result) {
  if (!command.includes('phpunit') || result.killed || result.timedOut) return null;
  const output = `${result.stdout}\n${result.stderr}`;
  if (!/^(?:FAILURES|ERRORS)!?\r?$/m.test(output) || !/^Tests: \d+, .*(?:Failures|Errors): [1-9]/m.test(output)) return null;
  const runners = commandPieces(command, true).map(part => part.trim()).filter(endsWithPhpUnit);
  return runners.length === 1 ? runners[0] : null;
}

// PHPUnit filter alternation is not a shell pipeline. Only accept a direct
// runner at the end of a success chain, not a command that prints its name.
export function endsWithPhpUnit(command) {
  if (typeof command !== 'string' || !command.includes('phpunit') || /[<>`\n]|[$]\(|(?:^|\s)#/.test(command)) return false;
  const pieces = commandPieces(command);
  if (!pieces.length || !pieces.slice(0, -1).every((part, i) => i % 2 ? part === '&&'
    : /^(?:git diff --check(?: -- [\w./ -]+)?|php -l [\w./-]+\.php)$/.test(part.trim()))) return false;
  const args = pieces.at(-1).trim().match(/^(?:env\s+)?(?:\w+=[\w:./-]+\s+)*(?:php\s+)?(?:\.\/)?(?:vendor\/bin\/)?phpunit(?:\.phar)?\s+(.+)$/)?.[1];
  if (!args || /--(?:help|version|list-\S+|no-results)\b/.test(args)) return false;
  return /.+\.php(?:\s|$)/.test(args) || /^--filter(?:=|\s+)(?:'[^']+'|"[^"]+"|[\w.:\\-]+)$/.test(args);
}

export function documentCheckFiles(command) {
  if (typeof command !== 'string' || !command.includes('grep -Fq ')) return null;
  const files = [];
  for (const part of command.trim().split(/\s*&&\s*/)) {
    const heading = /^grep -Fq (?:-- )?'(#{1,6} [^'\r\n]+)' ([\w./-]+\.(?:md|mdx))$/.exec(part);
    const lint = /^php -l ([\w./-]+\.php)$/.exec(part);
    if (heading) files.push(heading[2]);
    else if (lint) files.push(lint[1]);
    else if (!/^test ! -e [\w./-]+\.(?:md|mdx)$/.test(part)) return null;
  }
  return files.some(file => /\.mdx?$/.test(file)) ? files : null;
}

export function validationCommandKeys(command, cwd, { forTimeout = false } = {}) {
  const text = String(command || '');
  // Only reuse straightforward successful command chains. Pipes, conditionals,
  // substitutions, and redirections can mask failure or merely print a command.
  if (/[<>`]|[$]\(|(?:^|\s)#/.test(text)) return [];
  const pieces = commandPieces(text);
  // Timeouts follow the suite across setup changes. Successful checks must
  // never substitute for other steps in a compound invocation.
  if (pieces.includes('&&') && !forTimeout) return [];
  const invocations = pieces.flatMap(piece => {
    const match = piece.trim().match(
      /^(?:env\s+)?(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)*((?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test(?::[\w:-]+)?|lint|typecheck|check|build)|(?:\.\/node_modules\/\.bin\/)?(?:vitest|jest|pytest|tsc|eslint)|cargo\s+test|go\s+test|mvn\s+test|gradle\s+test)\b.*)$/,
    );
    // A local build with signing or notarization disabled cannot satisfy a
    // later release build. Keep timeout tracking shared across setup changes.
    if (!forTimeout && match && match[1] !== piece.trim()
      && /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b/.test(match[1])) return [];
    return match ? [match[1]] : [];
  });
  return invocations.map(value => path.resolve(cwd) + '\n' + value.trim()
    .replace(/^(npm|pnpm|yarn|bun)\s+(?:run\s+)?/, '$1 run '));
}

// Discover existing tests without installing a runner or entering watch mode.
export function detectAutoVerifyCommand(rootPath) {
  if (!rootPath) return null;
  const pkgPath = path.join(rootPath, 'package.json');
  try {
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg.scripts || {};
      const manager = /^pnpm@/.test(pkg.packageManager || '') || fs.existsSync(path.join(rootPath, 'pnpm-lock.yaml'))
        ? 'pnpm'
        : /^yarn@/.test(pkg.packageManager || '') || fs.existsSync(path.join(rootPath, 'yarn.lock'))
          ? 'yarn'
          : /^bun@/.test(pkg.packageManager || '') || fs.existsSync(path.join(rootPath, 'bun.lock'))
            || fs.existsSync(path.join(rootPath, 'bun.lockb')) ? 'bun' : 'npm';
      for (const name of ['test:ci', 'test:unit', 'test']) {
        const script = scripts[name];
        if (typeof script !== 'string' || !script.trim() || /no test specified/i.test(script)) continue;
        if (/(?:--watch\b|(?:^|\s)watch(?:\s|$))/.test(script)) continue;
        const run = manager + ' run ' + name;
        return /\bvitest\b/.test(script) && !/\b(?:run|--run)\b/.test(script)
          ? run + (manager === 'npm' ? ' -- --run' : ' --run') : run;
      }
      if (pkg.devDependencies?.vitest || pkg.dependencies?.vitest) {
        return './node_modules/.bin/vitest run';
      }
    }
    if (fs.existsSync(path.join(rootPath, 'tests')) && fs.existsSync(path.join(rootPath, 'pyproject.toml'))) {
      return 'pytest -q';
    }
  } catch (error) {
    console.warn('[verification] cannot inspect test configuration:', error.message);
  }
  return null;
}
