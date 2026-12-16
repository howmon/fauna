import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const exec = promisify(execFile);
const OWNER = 'fauna-factory-git-v1';
const TRAILER = 'Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>';
const split = value => value.split('\0').filter(Boolean);
const slug = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64).replace(/-$/, '');

async function exists(file) {
  try { return await fs.lstat(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function regularDirectory(file) {
  const stat = await exists(file);
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`Expected an owned directory, not a symlink: ${file}`);
}

function secretPath(file) {
  return file.split('/').some(part => {
    const name = part.toLowerCase();
    if (/^\.env(?:rc)?(?:\.|$)/.test(name)) return !/\.(example|sample|template)$/.test(name);
    return /^(?:\.ssh|\.aws|keys?|credentials?|secrets?)(?:[._-].*)?$/.test(name)
      || /^(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.dockercfg)$/.test(name)
      || /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519)(?:\.|$)/.test(name)
      || /\.(?:key|pem|p12|pfx|jks|keystore|kdbx)$/.test(name)
      || /^service[-_]account.*\.json$/.test(name);
  });
}

function secretBytes(bytes) {
  return /-----BEGIN (?:(?:[A-Z0-9]+ )*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----|(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|(?:AKIA|ASIA)[A-Z0-9]{16})/.test(bytes.toString('utf8'));
}

/**
 * Isolated, resumable feature clones. The supplied remote is the caller's
 * explicit approval; no remote or working tree is inferred from process.cwd().
 * Metadata lives beside the checkout and is never included in feature commits.
 * prepare() returns { id, title, checkout, branch, baseSha, remote }; publish()
 * returns { sha, files, branch }, with files relative to the original base.
 * head()/remoteHead() return a SHA (null for an absent remote branch).
 * changedFiles()/diff() include nonignored untracked work; fingerprint() hashes
 * all tracked and nonignored untracked bytes plus HEAD/index/mode changes.
 */
export function createFactoryGit({ directory } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) throw new Error('A factory directory is required');
  const root = path.resolve(directory);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15' });

  async function git(cwd, args, { signal, codes = [0] } = {}) {
    signal?.throwIfAborted();
    try {
      const { stdout } = await exec('git', [
        '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
        '-c', 'core.quotePath=false', ...args,
      ], { cwd, env, signal, timeout: 120_000, killSignal: 'SIGKILL', maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' });
      return stdout;
    } catch (error) {
      if (codes.includes(error.code)) return error.stdout || '';
      if (signal?.aborted) throw signal.reason || error;
      throw new Error(`Factory git ${args[0]} failed: ${error.stderr?.trim() || error.message}`, { cause: error });
    }
  }

  async function approvedRemote(remote, signal) {
    if (typeof remote !== 'string' || !remote || /[\0\r\n]/.test(remote)) throw new Error('An explicit approved remote is required');
    if (path.isAbsolute(remote)) {
      await regularDirectory(remote);
      let bare;
      try {
        bare = (await git(remote, ['--git-dir', remote, 'rev-parse', '--is-bare-repository'], { signal })).trim();
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error('A local remote must be an absolute bare repository', { cause: error });
      }
      if (bare !== 'true') {
        throw new Error('A local remote must be an absolute bare repository');
      }
      return fs.realpath(remote);
    }
    if (/\s/.test(remote) || remote.startsWith('-')) throw new Error('Invalid remote');
    if (/^(https|ssh):\/\//.test(remote)) {
      let url;
      try { url = new URL(remote); } catch { throw new Error('Invalid remote URL'); }
      if (!url.hostname || !url.pathname || url.pathname === '/' || url.password || url.search || url.hash
        || (url.protocol === 'https:' && url.username)
        || (url.protocol === 'ssh:' && url.username && !/^[a-zA-Z0-9._-]+$/.test(url.username))) {
        throw new Error('Remote must not contain embedded credentials, query strings, or fragments');
      }
      return remote;
    }
    if (!remote.includes('://') && /^(?:[a-zA-Z0-9._-]+@)?[a-zA-Z0-9][a-zA-Z0-9.-]*:[^:\s]+$/.test(remote)) return remote;
    throw new Error('Remote must be HTTPS, SSH, SCP-style SSH, or an absolute local bare repository without embedded credentials');
  }

  async function save(slot, manifest) {
    const file = path.join(slot, `.manifest-${randomUUID()}`);
    try {
      await fs.writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await fs.rename(file, path.join(slot, 'manifest.json'));
    } finally {
      await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  async function load(slot) {
    await regularDirectory(slot);
    const file = path.join(slot, 'manifest.json');
    const stat = await exists(file);
    if (!stat?.isFile() || stat.isSymbolicLink()) throw new Error('Factory directory collision: missing owned manifest');
    let manifest;
    try { manifest = JSON.parse(await fs.readFile(file, 'utf8')); } catch { throw new Error('Invalid factory ownership manifest'); }
    if (manifest.owner !== OWNER) throw new Error('Factory directory is not owned by this factory');
    return manifest;
  }

  async function safeParents(checkout, file) {
    const parts = file.split('/');
    if (path.isAbsolute(file) || parts.some(part => part === '..' || part === '.git' || !part)) {
      throw new Error(`Unsafe factory file path: ${file}`);
    }
    let parent = checkout;
    for (const part of parts.slice(0, -1)) {
      parent = path.join(parent, part);
      const stat = await exists(parent);
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`Symlink or non-directory parent cannot be published: ${file}`);
    }
  }

  async function locked(slot, operation) {
    const lock = path.join(slot, '.factory-lock');
    let handle;
    try { handle = await fs.open(lock, 'wx', 0o600); } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Factory feature is busy or has an interrupted operation lock; preserve it for inspection');
      throw error;
    }
    try { return await operation(); } finally {
      await handle.close();
      await fs.unlink(lock);
    }
  }

  function featureOf(slot, manifest) {
    return { id: manifest.id, title: manifest.title, checkout: path.join(slot, 'checkout'), branch: manifest.branch, baseSha: manifest.baseSha, remote: manifest.remote };
  }

  function slotForFeature(feature) {
    if (!feature || typeof feature.checkout !== 'string') throw new Error('An owned factory feature is required');
    const checkout = path.resolve(feature.checkout);
    const slot = path.dirname(checkout);
    if (path.dirname(slot) !== root || path.basename(checkout) !== 'checkout') throw new Error('Checkout is outside the owned factory directory');
    return { slot, checkout };
  }

  async function isolatedCheckout(checkout, signal) {
    await regularDirectory(checkout);
    await regularDirectory(path.join(checkout, '.git'));
    if (await fs.realpath(checkout) !== checkout
      || (await git(checkout, ['rev-parse', '--absolute-git-dir'], { signal })).trim() !== path.join(checkout, '.git')
      || path.resolve(checkout, (await git(checkout, ['rev-parse', '--git-common-dir'], { signal })).trim()) !== path.join(checkout, '.git')
      || (await git(checkout, ['rev-parse', '--show-toplevel'], { signal })).trim() !== checkout) {
      throw new Error('Checkout no longer uses its isolated owned Git directory');
    }
  }

  async function owned(feature, signal) {
    const { slot, checkout } = slotForFeature(feature);
    const manifest = await load(slot);
    for (const field of ['branch', 'baseSha', 'remote']) {
      if (feature[field] !== manifest[field]) throw new Error(`Factory ownership mismatch: ${field}`);
    }
    await isolatedCheckout(checkout, signal);
    if ((await git(checkout, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, codes: [1] })).trim() !== manifest.branch) {
      throw new Error('Factory branch is no longer current or owned');
    }
    if ((await git(checkout, ['remote', 'get-url', 'origin'], { signal })).trim() !== manifest.remote) {
      throw new Error('Factory remote no longer matches the approved remote');
    }
    await approvedRemote(manifest.remote, signal);
    await git(checkout, ['merge-base', '--is-ancestor', manifest.baseSha, 'HEAD'], { signal });
    if (manifest.publishedSha) await git(checkout, ['merge-base', '--is-ancestor', manifest.publishedSha, 'HEAD'], { signal });
    return { slot, checkout, manifest };
  }

  async function remoteSha(checkout, remote, branch, signal) {
    const output = await git(checkout, ['ls-remote', '--heads', '--', remote, `refs/heads/${branch}`], { signal });
    const rows = output.trim().split('\n').filter(Boolean);
    if (!rows.length) return null;
    const [sha, ref] = rows[0].split(/\s+/);
    if (rows.length !== 1 || ref !== `refs/heads/${branch}` || !/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Invalid remote branch response');
    return sha;
  }

  async function filesIn(checkout, baseSha, signal) {
    const results = await Promise.all([
      git(checkout, ['diff', '--name-only', '--no-renames', '-z', baseSha, '--'], { signal }),
      git(checkout, ['diff', '--cached', '--name-only', '--no-renames', '-z', baseSha, '--'], { signal }),
      git(checkout, ['ls-files', '--others', '--exclude-standard', '-z'], { signal }),
    ]);
    return [...new Set(results.flatMap(split))].sort();
  }

  async function checkChanges(checkout, manifest, signal) {
    const files = await filesIn(checkout, manifest.baseSha, signal);
    const modes = new Map();
    for (const args of [
      ['ls-tree', '-r', '-z', manifest.baseSha],
      ['ls-tree', '-r', '-z', 'HEAD'],
      ['ls-files', '--stage', '-z'],
    ]) {
      for (const entry of split(await git(checkout, args, { signal }))) {
        const tab = entry.indexOf('\t');
        const name = entry.slice(tab + 1);
        const mode = entry.slice(0, 6);
        if (mode === '120000' || mode === '160000') modes.set(name, mode);
      }
    }
    for (const file of files) {
      await safeParents(checkout, file);
      if (secretPath(file)) throw new Error(`Secret or credential file cannot be published: ${file}`);
      if (modes.has(file)) throw new Error(`Symlink or submodule changes cannot be published: ${file}`);
      const target = path.join(checkout, file);
      const stat = await exists(target);
      if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error(`Symlink, submodule, or non-regular file cannot be published: ${file}`);
      if (stat && secretBytes(await fs.readFile(target, { signal }))) throw new Error(`Secret content cannot be published: ${file}`);
    }
    return files;
  }

  async function checkHistory(checkout, manifest, signal) {
    const start = manifest.publishedSha || manifest.baseSha;
    const commits = (await git(checkout, ['rev-list', `${start}..HEAD`], { signal })).trim().split('\n').filter(Boolean);
    for (const sha of commits) {
      const files = [...new Set(split(await git(checkout, [
        'diff-tree', '--root', '-r', '-m', '--no-commit-id', '--name-only', '--no-renames', '-z', sha,
      ], { signal })))];
      for (const file of files) {
        if (secretPath(file)) throw new Error(`Secret or credential file in unpublished history: ${file}`);
        const entry = await git(checkout, ['ls-tree', '-z', sha, '--', file], { signal });
        if (!entry) continue;
        if (entry.startsWith('120000') || entry.startsWith('160000')) throw new Error(`Symlink or submodule in unpublished history: ${file}`);
        const bytes = await git(checkout, ['show', `${sha}:${file}`], { signal });
        if (secretBytes(Buffer.from(bytes))) throw new Error(`Secret content in unpublished history: ${file}`);
      }
    }
  }

  async function prepare({ id, title, remote, baseBranch, signal } = {}) {
    signal?.throwIfAborted();
    if (typeof id !== 'string' || !id.trim() || id.length > 200 || !slug(id)) throw new Error('A valid feature id is required');
    if (typeof title !== 'string' || !title.trim() || title.length > 500 || /[\0\r\n]/.test(title)) throw new Error('A valid feature title is required');
    if (typeof baseBranch !== 'string' || !baseBranch || baseBranch.startsWith('-') || baseBranch.startsWith('refs/')) throw new Error('A valid short base branch is required');
    const branch = `factory/${slug(id)}-${slug(title) || 'feature'}`;
    await git(process.cwd(), ['check-ref-format', `refs/heads/${baseBranch}`], { signal });
    remote = await approvedRemote(remote, signal);
    await fs.mkdir(root, { recursive: true });
    if (await fs.realpath(root) !== root) throw new Error('Factory directory must not use symlinks');
    const slot = path.join(root, slug(id));
    try {
      await fs.mkdir(slot);
      await save(slot, { owner: OWNER, id, title, remote, baseBranch, branch, baseSha: null, publishedSha: null, pendingSha: null, ready: false });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await regularDirectory(slot);
    return locked(slot, async () => {
      const manifest = await load(slot);
      if (['id', 'title', 'remote', 'baseBranch', 'branch'].some(key => manifest[key] !== ({ id, title, remote, baseBranch, branch })[key])) {
        throw new Error('Factory idempotency collision: feature id, title, remote, or base branch differs');
      }
      const checkout = path.join(slot, 'checkout');
      if (manifest.ready) {
        const feature = featureOf(slot, manifest);
        await owned(feature, signal);
        return feature;
      }
      if (await remoteSha(root, remote, branch, signal)) throw new Error('Remote factory branch collision before first publication');
      if (!await exists(checkout)) {
        await git(slot, ['clone', '--no-local', '--no-checkout', '--no-tags', '--single-branch', '--branch', baseBranch, '--', remote, checkout], { signal });
      }
      await isolatedCheckout(checkout, signal);
      if ((await git(checkout, ['remote', 'get-url', 'origin'], { signal })).trim() !== remote) throw new Error('Clone remote ownership mismatch');
      if (!manifest.baseSha) {
        manifest.baseSha = (await git(checkout, ['rev-parse', '--verify', `refs/remotes/origin/${baseBranch}^{commit}`], { signal })).trim();
        await save(slot, manifest);
      }
      const current = (await git(checkout, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, codes: [1] })).trim();
      if (current !== branch) {
        // A no-checkout clone has index deletions; require its initial HEAD and
        // no materialized worktree before completing an interrupted preparation.
        if ((await git(checkout, ['rev-parse', 'HEAD'], { signal })).trim() !== manifest.baseSha
          || (await fs.readdir(checkout)).some(name => name !== '.git')) throw new Error('Interrupted clone contains unowned work; refusing to overwrite it');
        await git(checkout, ['checkout', '-b', branch, manifest.baseSha], { signal });
      }
      manifest.ready = true;
      await save(slot, manifest);
      const feature = featureOf(slot, manifest);
      await owned(feature, signal);
      return feature;
    });
  }

  async function head(feature, { signal } = {}) {
    const { checkout } = await owned(feature, signal);
    return (await git(checkout, ['rev-parse', 'HEAD'], { signal })).trim();
  }

  async function remoteHead(feature, { signal } = {}) {
    const { checkout, manifest } = await owned(feature, signal);
    return remoteSha(checkout, manifest.remote, manifest.branch, signal);
  }

  async function changedFiles(feature, { signal } = {}) {
    const { checkout, manifest } = await owned(feature, signal);
    return filesIn(checkout, manifest.baseSha, signal);
  }

  async function diff(feature, { signal } = {}) {
    const { checkout, manifest } = await owned(feature, signal);
    let output = await git(checkout, ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', manifest.baseSha, '--'], { signal });
    for (const file of split(await git(checkout, ['ls-files', '--others', '--exclude-standard', '-z'], { signal }))) {
      await safeParents(checkout, file);
      output += await git(checkout, ['diff', '--no-index', '--binary', '--no-ext-diff', '--no-textconv', '--', '/dev/null', file], { signal, codes: [1] });
    }
    return output;
  }

  async function fingerprint(feature, { signal } = {}) {
    const { checkout } = await owned(feature, signal);
    const hash = createHash('sha256');
    hash.update(await git(checkout, ['rev-parse', 'HEAD'], { signal }));
    hash.update(await git(checkout, ['ls-files', '--stage', '-z'], { signal }));
    const files = [...new Set(split(await git(checkout, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { signal })))].sort();
    for (const file of files) {
      signal?.throwIfAborted();
      await safeParents(checkout, file);
      const stat = await exists(path.join(checkout, file));
      hash.update(JSON.stringify([file, stat ? stat.mode & 0o170777 : null]));
      if (stat?.isFile()) {
        const bytes = await fs.readFile(path.join(checkout, file), { signal });
        hash.update(`${bytes.length}:`);
        hash.update(bytes);
      } else if (stat?.isSymbolicLink()) hash.update(await fs.readlink(path.join(checkout, file)));
      hash.update('\0');
    }
    return hash.digest('hex');
  }

  async function publish(feature, { signal } = {}) {
    signal?.throwIfAborted();
    const { slot: featureSlot } = slotForFeature(feature);
    return locked(featureSlot, async () => {
      const { checkout, slot, manifest } = await owned(feature, signal);
      const remote = await remoteSha(checkout, manifest.remote, manifest.branch, signal);
      const expected = manifest.publishedSha || null;
      if (remote !== expected && !(manifest.pendingSha && remote === manifest.pendingSha)) {
        throw new Error(expected ? 'Remote factory branch divergence detected' : 'Remote branch collision before first publication');
      }
      let files = await checkChanges(checkout, manifest, signal);
      await checkHistory(checkout, manifest, signal);
      if (!files.length && !manifest.publishedSha) throw new Error('No changes to publish for initial feature');
      await git(checkout, ['add', '--all', '--', '.'], { signal });
      // Re-check the staged snapshot, including private-key content, before committing.
      files = await checkChanges(checkout, manifest, signal);
      for (const file of files) {
        const staged = await git(checkout, ['ls-files', '--stage', '--', file], { signal });
        if (staged) {
          const bytes = await git(checkout, ['show', `:${file}`], { signal });
          if (secretBytes(Buffer.from(bytes))) throw new Error(`Secret content cannot be published: ${file}`);
        }
      }
      if ((await git(checkout, ['diff', '--cached', '--name-only', '-z'], { signal })).length) {
        await git(checkout, [
          '-c', 'user.name=Fauna Factory', '-c', 'user.email=factory@fauna.local',
          'commit', '--no-verify', '-m', `${manifest.title}\n\n${TRAILER}`,
        ], { signal });
      }
      const sha = (await git(checkout, ['rev-parse', 'HEAD'], { signal })).trim();
      if (!manifest.publishedSha && !manifest.pendingSha && sha === manifest.baseSha) throw new Error('No changes to publish for initial feature');
      await owned(feature, signal);
      if (await remoteSha(checkout, manifest.remote, manifest.branch, signal) !== remote) throw new Error('Remote factory branch divergence detected before push');
      if (sha !== remote) {
        manifest.pendingSha = sha;
        await save(slot, manifest);
        await git(checkout, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--', manifest.remote, `${sha}:refs/heads/${manifest.branch}`], { signal });
      }
      if (await remoteSha(checkout, manifest.remote, manifest.branch, signal) !== sha) throw new Error('Published remote SHA verification failed');
      manifest.publishedSha = sha;
      manifest.pendingSha = null;
      await save(slot, manifest);
      return {
        sha,
        files: split(await git(checkout, ['diff', '--name-only', '--no-renames', '-z', manifest.baseSha, sha, '--'], { signal })).sort(),
        branch: manifest.branch,
      };
    });
  }

  return { prepare, publish, head, remoteHead, changedFiles, diff, fingerprint };
}
