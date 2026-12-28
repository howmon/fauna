import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function isElectronProject(root) {
  const manifest = path.join(root, 'package.json');
  if (!stat(manifest)?.isFile()) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return !!(pkg.devDependencies?.['electron-builder'] || pkg.dependencies?.['electron-builder']
      || Object.values(pkg.scripts || {}).some(script => /\belectron-builder\b/.test(script)));
  } catch (error) {
    console.warn('[chat] Cannot identify Electron project:', error.message);
    return false;
  }
}

export function appBuildRequest(text) {
  const request = String(text || '').trim();
  if (!/^(?:(?:please|can you|could you|would you) )?(?:pull|fetch|sync|update|build|package|compile)\b/i.test(request)
    || !/\b(?:build|package|compile)\b[^.!?\n]*\.app[.! ]*$/i.test(request)
    || /\b(?:fix|implement|modify|edit|install|publish|deploy|tests?|testing|lint|release|plan|explain|without|don't|do not)\b/i.test(request)) return null;
  const branch = request.match(/\bfrom\s+([\w./-]+)\s+branch\b|\bbranch\s+([\w./-]+)/i);
  if (/\b(?:pull|fetch|sync|update)\b/i.test(request) && !branch) return null;
  return { branch: branch?.[1] || branch?.[2] || null };
}

export function isPackagingCommand(command) {
  return /(?:^|\n|&&)\s*(?:[A-Z_]+=[\w.-]+\s+)*(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|package|dist)(?::[\w-]+)?|(?:npx\s+|(?:\.\/)?node_modules\/\.bin\/)?electron-builder)(?:\s+[\w.=:/-]+)*\s*$/i.test(command);
}

function stat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

// Electron packaging replaces the archive even when the executable is unchanged.
export function appBundles(root) {
  const bundles = new Map();
  const dist = path.join(root, 'dist');
  if (!stat(dist)?.isDirectory()) return bundles;
  const children = fs.readdirSync(dist, { withFileTypes: true });
  const dirs = children.filter(entry => entry.isDirectory() && /^mac(?:-|$)/.test(entry.name));
  for (const dir of [dist, ...dirs.map(entry => path.join(dist, entry.name))]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.endsWith('.app')) continue;
      const app = path.join(dir, entry.name);
      const contents = path.join(app, 'Contents');
      const binaries = path.join(contents, 'MacOS');
      const resources = path.join(contents, 'Resources');
      if (![contents, binaries, resources].every(file => stat(file)?.isDirectory())) continue;
      const archive = stat(path.join(resources, 'app.asar'));
      if (!archive?.isFile() || !archive.size) continue;
      const executable = fs.readdirSync(binaries).some(name => {
        const binary = stat(path.join(binaries, name));
        return binary?.isFile() && binary.size && (binary.mode & 0o111);
      });
      if (executable) bundles.set(app, `${archive.ino}:${archive.size}:${archive.ctimeMs}`);
    }
  }
  return bundles;
}

export async function verifyAppBuild(root, request, before, remote) {
  const fresh = [...appBundles(root)].filter(([app, stamp]) => before.get(app) !== stamp);
  if (fresh.length !== 1) return null;
  const [[app, stamp]] = fresh;
  const { branch } = request;
  const commit = branch && await matchingCommit(root, remote, branch);
  if (branch && !commit) return null;
  return { root, app, stamp, branch, commit, remote };
}

async function matchingCommit(root, remote, branch) {
  if (!remote) return null;
  const { stdout } = await run('git', ['rev-parse', 'HEAD', `refs/remotes/${remote}/${branch}`, 'FETCH_HEAD'],
    { cwd: root, timeout: 5000 });
  const [head, tracking, fetched] = stdout.trim().split('\n');
  return head && head === tracking && head === fetched ? head : null;
}

export async function currentAppBuild(root, receipt) {
  try {
    if (!receipt?.stamp || appBundles(root).get(receipt.app) !== receipt.stamp) return false;
    return !receipt.branch || (!!receipt.commit && receipt.commit === await matchingCommit(root, receipt.remote, receipt.branch));
  } catch (error) {
    console.warn('[chat] Cannot recheck app bundle:', error.message);
    return false;
  }
}
