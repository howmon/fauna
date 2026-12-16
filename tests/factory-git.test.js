import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createFactoryGit } from '../lib/factory-git.js';

const exec = promisify(execFile);
const TEST_ROOT = path.resolve('.factory-git-test-artifacts');
let fixture;
let original;
let remote;
let directory;
let factory;
let input;
let baseSha;

async function git(cwd, ...args) {
  const { stdout } = await exec('git', [
    ...(cwd === remote ? ['--git-dir', remote] : []),
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=Factory Test', '-c', 'user.email=factory-test@example.test',
    ...args,
  ], { cwd, timeout: 20_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return stdout.trim();
}

async function write(checkout, file, content) {
  const target = path.join(checkout, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

beforeEach(async () => {
  await fs.mkdir(TEST_ROOT, { recursive: true });
  fixture = await fs.mkdtemp(path.join(TEST_ROOT, 'case-'));
  original = path.join(fixture, 'original');
  remote = path.join(fixture, 'approved.git');
  directory = path.join(fixture, 'features');
  await fs.mkdir(original);
  await git(original, 'init', '-b', 'main');
  await write(original, 'app.txt', 'base\n');
  await write(original, 'folder/nested.txt', 'nested\n');
  await write(original, '.gitignore', 'build/\nignored.log\n');
  await git(original, 'add', '.');
  await git(original, 'commit', '-m', 'Initial');
  baseSha = await git(original, 'rev-parse', 'HEAD');
  await git(fixture, 'clone', '--bare', '--no-local', original, remote);
  await git(original, 'remote', 'add', 'origin', remote);
  await write(original, 'app.txt', 'original staged\n');
  await git(original, 'add', 'app.txt');
  await write(original, 'app.txt', 'original dirty\n');
  await write(original, 'personal.txt', 'untouched untracked\n');
  factory = createFactoryGit({ directory });
  input = { id: 'Task/42', title: 'Improve app', remote, baseBranch: 'main' };
}, 20_000);

afterEach(async () => {
  if (fixture) await fs.rm(fixture, { recursive: true, force: true });
  await fs.rmdir(TEST_ROOT).catch(error => { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; });
});

describe('isolated factory Git', () => {
  it('clones the fetched base, publishes actual changes, and preserves the original dirty checkout', async () => {
    const originalStatus = await git(original, 'status', '--porcelain=v1');
    const originalIndex = await git(original, 'show', ':app.txt');
    const feature = await factory.prepare(input);
    expect(feature).toMatchObject({ branch: 'factory/task-42-improve-app', baseSha, remote });
    expect(feature.checkout).toBe(path.join(directory, 'task-42', 'checkout'));
    expect(await fs.readFile(path.join(feature.checkout, 'app.txt'), 'utf8')).toBe('base\n');
    expect(await factory.remoteHead(feature)).toBeNull();
    await write(feature.checkout, 'app.txt', 'improved\n');
    await write(feature.checkout, 'new file.txt', 'new content\n');
    await fs.unlink(path.join(feature.checkout, 'folder/nested.txt'));
    await write(feature.checkout, 'build/generated.txt', 'generated\n');
    expect(await factory.changedFiles(feature)).toEqual(['app.txt', 'folder/nested.txt', 'new file.txt']);
    const patch = await factory.diff(feature);
    expect(patch).toContain('+improved');
    expect(patch).toContain('+new content');
    const result = await factory.publish(feature);
    expect(result).toEqual({ sha: await factory.head(feature), files: ['app.txt', 'folder/nested.txt', 'new file.txt'], branch: feature.branch });
    expect(await factory.remoteHead(feature)).toBe(result.sha);
    expect(await git(remote, 'show', `${result.sha}:app.txt`)).toBe('improved');
    expect(await git(remote, 'show', `${result.sha}:new file.txt`)).toBe('new content');
    expect(await git(feature.checkout, 'log', '-1', '--format=%B')).toContain('Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>');
    expect(await git(feature.checkout, 'ls-files', 'build')).toBe('');
    expect(await git(original, 'status', '--porcelain=v1')).toBe(originalStatus);
    expect(await git(original, 'show', ':app.txt')).toBe(originalIndex);
    expect(await git(original, 'rev-parse', 'HEAD')).toBe(baseSha);
    expect(await fs.readFile(path.join(original, 'app.txt'), 'utf8')).toBe('original dirty\n');
    expect(await fs.readFile(path.join(original, 'personal.txt'), 'utf8')).toBe('untouched untracked\n');
  }, 20_000);

  it('resumes across instances, retries publication without new commits, and supports rework', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'app.txt', 'first\n');
    const resumed = await createFactoryGit({ directory }).prepare(input);
    expect(resumed).toEqual(feature);
    const first = await factory.publish(resumed);
    expect(await createFactoryGit({ directory }).publish(resumed)).toEqual(first);
    await write(feature.checkout, 'app.txt', 'second\n');
    const second = await factory.publish(feature);
    expect(second.sha).not.toBe(first.sha);
    expect(await git(feature.checkout, 'rev-parse', `${second.sha}^`)).toBe(first.sha);
    expect(await factory.publish(feature)).toEqual(second);
  }, 20_000);

  it('uses the fetched explicit base branch instead of the remote default or original HEAD', async () => {
    const updater = path.join(fixture, 'updater');
    await git(fixture, 'clone', remote, updater);
    await git(updater, 'checkout', '-b', 'release');
    await write(updater, 'app.txt', 'release base\n');
    await git(updater, 'add', '.');
    await git(updater, 'commit', '-m', 'Release base');
    await git(updater, 'push', 'origin', 'release');
    const releaseSha = await git(updater, 'rev-parse', 'HEAD');
    const feature = await factory.prepare({ ...input, baseBranch: 'release' });
    expect(feature.baseSha).toBe(releaseSha);
    expect(await factory.head(feature)).toBe(releaseSha);
    expect(await fs.readFile(path.join(feature.checkout, 'app.txt'), 'utf8')).toBe('release base\n');
    expect(await git(original, 'rev-parse', 'HEAD')).toBe(baseSha);
  });

  it('resumes an interrupted prepare with the existing owned branch without losing work', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'app.txt', 'preserve interrupted work\n');
    const manifestFile = path.join(path.dirname(feature.checkout), 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    manifest.ready = false;
    await fs.writeFile(manifestFile, JSON.stringify(manifest));
    expect(await createFactoryGit({ directory }).prepare(input)).toEqual(feature);
    expect(await fs.readFile(path.join(feature.checkout, 'app.txt'), 'utf8')).toBe('preserve interrupted work\n');
  });

  it('reconciles an interrupted push confirmation using its persistent pending SHA', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'app.txt', 'published\n');
    const first = await factory.publish(feature);
    const manifestFile = path.join(path.dirname(feature.checkout), 'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    manifest.pendingSha = first.sha;
    manifest.publishedSha = null;
    await fs.writeFile(manifestFile, JSON.stringify(manifest));
    const restarted = createFactoryGit({ directory });
    expect(await restarted.publish(await restarted.prepare(input))).toEqual(first);
  });

  it('fingerprints tracked and untracked nonignored bytes, index state, modes, and deletions', async () => {
    const feature = await factory.prepare(input);
    const clean = await factory.fingerprint(feature);
    await write(feature.checkout, 'build/generated.txt', 'ignored');
    expect(await factory.fingerprint(feature)).toBe(clean);
    await write(feature.checkout, 'app.txt', 'changed');
    const tracked = await factory.fingerprint(feature);
    expect(tracked).not.toBe(clean);
    await git(feature.checkout, 'add', 'app.txt');
    expect(await factory.fingerprint(feature)).not.toBe(tracked);
    await git(feature.checkout, 'reset', 'HEAD', '--', 'app.txt');
    await write(feature.checkout, 'untracked.txt', 'one');
    const untracked = await factory.fingerprint(feature);
    expect(untracked).not.toBe(tracked);
    await write(feature.checkout, 'untracked.txt', 'two');
    expect(await factory.fingerprint(feature)).not.toBe(untracked);
    await write(feature.checkout, 'app.txt', 'base\n');
    await fs.unlink(path.join(feature.checkout, 'untracked.txt'));
    expect(await factory.fingerprint(feature)).toBe(clean);
    await fs.chmod(path.join(feature.checkout, 'app.txt'), 0o755);
    expect(await factory.fingerprint(feature)).not.toBe(clean);
    await fs.chmod(path.join(feature.checkout, 'app.txt'), 0o644);
    await fs.unlink(path.join(feature.checkout, 'app.txt'));
    expect(await factory.fingerprint(feature)).not.toBe(clean);
  });

  it('refuses initial empty publication without creating a remote branch', async () => {
    const feature = await factory.prepare(input);
    await expect(factory.publish(feature)).rejects.toThrow(/no changes/i);
    expect(await factory.head(feature)).toBe(baseSha);
    expect(await factory.remoteHead(feature)).toBeNull();
  });

  it('rejects remote divergence and never overwrites the other publisher', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'app.txt', 'first\n');
    const first = await factory.publish(feature);
    const other = path.join(fixture, 'other');
    await git(fixture, 'clone', '--branch', feature.branch, remote, other);
    await write(other, 'other.txt', 'external\n');
    await git(other, 'add', '.');
    await git(other, 'commit', '-m', 'Other publisher');
    await git(other, 'push', 'origin', feature.branch);
    const external = await git(other, 'rev-parse', 'HEAD');
    await write(feature.checkout, 'app.txt', 'rework\n');
    await expect(factory.publish(feature)).rejects.toThrow(/divergence/i);
    expect(await factory.head(feature)).toBe(first.sha);
    expect(await factory.remoteHead(feature)).toBe(external);
    await git(remote, 'update-ref', '-d', `refs/heads/${feature.branch}`);
    await expect(factory.publish(feature)).rejects.toThrow(/divergence/i);
  });

  it('rejects a first-publication branch collision even when the SHA matches', async () => {
    const feature = await factory.prepare(input);
    await git(remote, 'update-ref', `refs/heads/${feature.branch}`, baseSha);
    await write(feature.checkout, 'app.txt', 'change\n');
    await expect(factory.publish(feature)).rejects.toThrow(/collision/i);
    expect(await factory.head(feature)).toBe(baseSha);
  });

  it('rejects preparation against an already existing remote factory branch', async () => {
    await git(remote, 'update-ref', 'refs/heads/factory/task-42-improve-app', baseSha);
    await expect(factory.prepare(input)).rejects.toThrow(/collision/i);
    await expect(fs.stat(path.join(directory, 'task-42', 'checkout'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('detects sanitized id, metadata, foreign directory, and ownership collisions', async () => {
    const feature = await factory.prepare(input);
    for (const change of [{ id: 'Task:42' }, { title: 'Different title' }, { baseBranch: 'other' }]) {
      await expect(factory.prepare({ ...input, ...change })).rejects.toThrow(/collision/i);
    }
    await expect(factory.head({ ...feature, checkout: original })).rejects.toThrow(/outside/i);
    await expect(factory.publish({ ...feature, branch: 'main' })).rejects.toThrow(/ownership/i);
    await fs.mkdir(path.join(directory, 'foreign'));
    await expect(factory.prepare({ ...input, id: 'foreign' })).rejects.toThrow(/manifest/i);
  });

  it('fails safely for symlink feature directories and unexpected branches/remotes', async () => {
    const feature = await factory.prepare(input);
    await fs.symlink(original, path.join(directory, 'linked'));
    await expect(factory.prepare({ ...input, id: 'linked' })).rejects.toThrow(/symlink/i);
    await expect(fs.stat(path.join(original, '.factory-lock'))).rejects.toMatchObject({ code: 'ENOENT' });
    await git(feature.checkout, 'checkout', '-b', 'not-owned');
    await expect(factory.publish(feature)).rejects.toThrow(/branch/i);
    await git(feature.checkout, 'checkout', feature.branch);
    await git(feature.checkout, 'remote', 'set-url', 'origin', original);
    await expect(factory.publish(feature)).rejects.toThrow(/remote/i);
  });

  it('refuses a checkout redirected to the original worktree before staging or committing', async () => {
    const feature = await factory.prepare(input);
    await git(feature.checkout, 'config', 'core.worktree', original);
    await expect(factory.publish(feature)).rejects.toThrow(/isolated/i);
    expect(await fs.readFile(path.join(original, 'app.txt'), 'utf8')).toBe('original dirty\n');
    expect(await git(original, 'show', ':app.txt')).toBe('original staged');
  });

  it('pushes to the explicit approved remote rather than a configured origin push URL', async () => {
    const feature = await factory.prepare(input);
    const unapproved = path.join(fixture, 'unapproved.git');
    await git(fixture, 'clone', '--bare', '--no-local', remote, unapproved);
    await git(feature.checkout, 'remote', 'set-url', '--push', 'origin', unapproved);
    await write(feature.checkout, 'app.txt', 'approved only\n');
    const published = await factory.publish(feature);
    expect(await factory.remoteHead(feature)).toBe(published.sha);
    expect(await git(fixture, '--git-dir', unapproved, 'for-each-ref', '--format=%(refname)', 'refs/heads/factory/')).toBe('');
  });

  it('publishes only the feature branch even when followTags is configured', async () => {
    const feature = await factory.prepare(input);
    await git(feature.checkout, 'config', 'push.followTags', 'true');
    await git(feature.checkout, 'tag', '-a', 'do-not-publish', '-m', 'Local only');
    await write(feature.checkout, 'app.txt', 'branch only\n');
    await factory.publish(feature);
    expect(await git(remote, 'for-each-ref', '--format=%(refname)', 'refs/tags/')).toBe('');
  });

  it.each(['../main', 'main:bad', '-main', 'refs/heads/main', 'main\nbad', 'main..bad'])('rejects invalid base ref %j', async baseBranch => {
    await expect(factory.prepare({ ...input, baseBranch })).rejects.toThrow();
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    'https://token@example.test/repo.git',
    'https://user:password@example.test/repo.git',
    'ssh://git:password@example.test/repo.git',
    'https://example.test/repo.git?token=secret',
    'file:///somewhere/repo.git',
    'ext::arbitrary command',
    '--upload-pack=bad',
    'relative/repo.git',
  ])('rejects unapproved remote syntax %j before creating a checkout', async badRemote => {
    await expect(factory.prepare({ ...input, remote: badRemote })).rejects.toThrow(/remote|credentials/i);
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a non-bare local remote and missing base branch without modifying the source', async () => {
    await expect(factory.prepare({ ...input, remote: original })).rejects.toThrow(/bare/i);
    await expect(factory.prepare({ ...input, baseBranch: 'missing' })).rejects.toThrow(/branch/i);
    expect(await git(original, 'rev-parse', 'HEAD')).toBe(baseSha);
  });

  it.each(['.env', '.env.production', 'nested/.env.local', 'private.pem', 'tls.key', '.aws/credentials', 'credentials.json', '.npmrc', 'keys/signing.txt'])('rejects untracked secret file %s without committing it', async file => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'app.txt', 'safe change\n');
    await write(feature.checkout, file, 'sensitive\n');
    await expect(factory.publish(feature)).rejects.toThrow(/secret|credential/i);
    expect(await factory.head(feature)).toBe(baseSha);
    expect(await factory.remoteHead(feature)).toBeNull();
    expect(await fs.readFile(path.join(feature.checkout, file), 'utf8')).toBe('sensitive\n');
  });

  it('allows example env templates and ignores generated files, including ignored secrets', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, '.gitignore', 'build/\nignored.log\n.env.local\n');
    await write(feature.checkout, '.env.example', 'URL=https://example.test\n');
    await write(feature.checkout, '.env.production.template', 'URL=\n');
    await write(feature.checkout, '.env.local', 'secret ignored\n');
    await write(feature.checkout, 'build/generated.pem', 'ignored\n');
    const result = await factory.publish(feature);
    expect(result.files).toEqual(['.env.example', '.env.production.template', '.gitignore']);
  });

  it('rejects secret contents even in innocuous filenames or precommitted changes', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, 'innocent.txt', '-----BEGIN RSA PRIVATE KEY-----\nprivate\n');
    await expect(factory.publish(feature)).rejects.toThrow(/secret content/i);
    await git(feature.checkout, 'add', '.');
    await git(feature.checkout, 'commit', '-m', 'Sneaked in');
    await expect(factory.publish(feature)).rejects.toThrow(/secret content/i);
    expect(await factory.remoteHead(feature)).toBeNull();
  });

  it('rejects secrets hidden in earlier unpublished commits even after deletion', async () => {
    const feature = await factory.prepare(input);
    await write(feature.checkout, '.env', 'PRIVATE=value\n');
    await git(feature.checkout, 'add', '.');
    await git(feature.checkout, 'commit', '-m', 'Sensitive');
    await git(feature.checkout, 'rm', '.env');
    await write(feature.checkout, 'app.txt', 'safe final tree\n');
    await git(feature.checkout, 'add', '.');
    await git(feature.checkout, 'commit', '-m', 'Remove sensitive file');
    await expect(factory.publish(feature)).rejects.toThrow(/secret.*history/i);
    expect(await factory.remoteHead(feature)).toBeNull();
  });

  it('rejects new, staged, and deleted tracked symlinks', async () => {
    const feature = await factory.prepare(input);
    await fs.symlink(path.join(original, 'personal.txt'), path.join(feature.checkout, 'linked.txt'));
    await expect(factory.publish(feature)).rejects.toThrow(/symlink/i);
    await git(feature.checkout, 'add', 'linked.txt');
    await expect(factory.publish(feature)).rejects.toThrow(/symlink/i);
    await git(feature.checkout, 'commit', '-m', 'Symlink');
    await fs.unlink(path.join(feature.checkout, 'linked.txt'));
    await expect(factory.publish(feature)).rejects.toThrow(/symlink/i);
    expect(await fs.readFile(path.join(original, 'personal.txt'), 'utf8')).toBe('untouched untracked\n');
  });

  it('does not read or publish files through a symlink replacing a tracked directory', async () => {
    const feature = await factory.prepare(input);
    await fs.unlink(path.join(feature.checkout, 'folder/nested.txt'));
    await fs.rmdir(path.join(feature.checkout, 'folder'));
    await fs.symlink(original, path.join(feature.checkout, 'folder'));
    await expect(factory.publish(feature)).rejects.toThrow(/symlink/i);
    await expect(factory.fingerprint(feature)).rejects.toThrow(/symlink/i);
    expect(await factory.remoteHead(feature)).toBeNull();
  });

  it('rejects submodule changes without initializing or following them', async () => {
    const feature = await factory.prepare(input);
    await git(feature.checkout, 'update-index', '--add', '--cacheinfo', `160000,${baseSha},dependency`);
    await expect(factory.publish(feature)).rejects.toThrow(/submodule/i);
    expect(await factory.remoteHead(feature)).toBeNull();
  });

  it('aborts before mutation and honors inherited Git directory isolation', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(factory.prepare({ ...input, signal: controller.signal })).rejects.toThrow();
    await expect(fs.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    const previous = process.env.GIT_WORK_TREE;
    process.env.GIT_WORK_TREE = original;
    try {
      const isolated = createFactoryGit({ directory });
      const feature = await isolated.prepare(input);
      await write(feature.checkout, 'app.txt', 'isolated\n');
      await expect(isolated.publish(feature, { signal: controller.signal })).rejects.toThrow();
      await isolated.publish(feature);
      expect(await fs.readFile(path.join(original, 'app.txt'), 'utf8')).toBe('original dirty\n');
    } finally {
      if (previous === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = previous;
    }
  });
});
