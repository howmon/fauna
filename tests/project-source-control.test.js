import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGitHubRoutes } from '../server/routes/github.js';
import { beginGitOperation, runGit, gitOperation, answerGitPrompt, cancelGitOperation, redactGit } from '../server/lib/git-operations.js';
import { gitDirectories, identifyGitRemote } from '../server/lib/source-control-providers.js';

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec('git', ['-C', cwd, ...args], {
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
})).stdout.trim();

describe('Project source control with configured Git remotes', () => {
  let dir, repo, peer, remote, server, url, project;
  async function request(route = '', body, sourceId = '__root') {
    const response = await fetch(url.replace(/__root$/, encodeURIComponent(sourceId)) + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, data: await response.json() };
  }
  async function identity(cwd) {
    await git(cwd, 'config', 'user.name', 'Fixture');
    await git(cwd, 'config', 'user.email', 'fixture@example.test');
  }
  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'fauna-source-control-')));
    repo = path.join(dir, 'checkout');
    peer = path.join(dir, 'peer');
    remote = path.join(dir, 'remote.git');
    await fs.mkdir(repo);
    await git(repo, 'init', '-b', 'main');
    await identity(repo);
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'original\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'Initial fixture');
    await git(dir, 'init', '--bare', '--initial-branch=main', remote);
    await git(repo, 'remote', 'add', 'origin', remote);
    await git(repo, 'push', '-u', 'origin', 'main');
    await git(dir, 'clone', remote, peer);
    await identity(peer);
    project = { id: 'p', rootPath: repo, sources: [] };
    const app = express();
    app.use(express.json());
    registerGitHubRoutes(app, {
      getProject: id => id === 'p' ? project : null,
      updateProject: (_id, patch) => Object.assign(project, patch),
      getGitHubAccountMeta: id => id === 'linked' ? { login: 'fixture' } : null,
      getGitHubAccountToken: id => id === 'linked' ? 'fixture-token' : null,
      resolveProjectSourceRoot: (_id, sourceId) => {
        if (sourceId !== 'clone') throw new Error('Unknown fixture source');
        return { root: peer };
      },
    });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}/api/projects/p/github/__root`;
  });
  afterEach(async () => {
    server?.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('fetches incoming commits without a GitHub account, then fast-forwards using the configured upstream', async () => {
    await fs.writeFile(path.join(peer, 'incoming.txt'), 'remote work\n');
    await git(peer, 'add', '.');
    await git(peer, 'commit', '-m', 'Incoming remote change');
    await git(peer, 'push');
    expect((await request('/status')).data.status.behind).toBe(0);
    expect((await request('/fetch', {})).status).toBe(200);
    expect((await request('/status')).data.status).toMatchObject({ branch: 'main', upstream: 'origin/main', behind: 1 });
    const history = (await request('/history')).data;
    expect(history.incoming.map(commit => commit.subject)).toEqual(['Incoming remote change']);
    expect(history.outgoing).toEqual([]);
    expect((await request('/pull', {})).status).toBe(200);
    expect(await fs.readFile(path.join(repo, 'incoming.txt'), 'utf8')).toBe('remote work\n');
  });

  it('creates, switches and publishes a new branch and reports outgoing commits before push', async () => {
    expect((await request('/branches', { name: 'feature/example', checkout: true })).status).toBe(200);
    expect((await request('/branches')).data.local).toContainEqual(expect.objectContaining({ name: 'main', current: false }));
    await fs.writeFile(path.join(repo, 'feature.txt'), 'feature\n');
    expect((await request('/commit', { message: 'New feature', files: ['feature.txt'] })).status).toBe(200);
    const pushed = await request('/push', {});
    expect(pushed.status).toBe(200);
    expect(pushed.data.status).toMatchObject({ branch: 'feature/example', upstream: 'origin/feature/example', ahead: 0 });
    await fs.writeFile(path.join(repo, 'feature.txt'), 'second feature\n');
    await request('/commit', { message: 'Outgoing feature', files: ['feature.txt'] });
    expect((await request('/history')).data.outgoing.map(commit => commit.subject)).toEqual(['Outgoing feature']);
    expect((await request('/checkout', { name: 'main' })).status).toBe(200);
    expect((await request('/status')).data.status.branch).toBe('main');
  });

  it('commits only selected files and preserves unrelated staged changes', async () => {
    await fs.writeFile(path.join(repo, 'selected.txt'), 'selected\n');
    await fs.writeFile(path.join(repo, 'unrelated.txt'), 'keep staged\n');
    await git(repo, 'add', 'unrelated.txt');
    const result = await request('/commit', { message: 'Selected change', files: ['selected.txt'] });
    expect(result.status).toBe(200);
    expect(await git(repo, 'show', '--pretty=', '--name-only', 'HEAD')).toBe('selected.txt');
    expect(await git(repo, 'diff', '--cached', '--name-only')).toBe('unrelated.txt');
    await fs.writeFile(path.join(repo, 'unstaged.txt'), 'not staged\n');
    expect((await request('/commit', { message: 'Staged change', stageAll: false })).status).toBe(200);
    expect(await git(repo, 'show', '--pretty=', '--name-only', 'HEAD')).toBe('unrelated.txt');
    expect((await request('/status')).data.status.files).toContainEqual(expect.objectContaining({ path: 'unstaged.txt', untracked: true }));
  });

  it('refuses overwriting dirty files and never treats checkout of a filename as restoring it', async () => {
    await git(repo, 'switch', '-c', 'other');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'other branch\n');
    await git(repo, 'commit', '-am', 'Other branch');
    await git(repo, 'switch', 'main');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'unsaved work\n');
    expect((await request('/checkout', { name: 'other' })).status).toBe(500);
    expect((await request('/checkout', { name: 'tracked.txt' })).status).toBe(400);
    expect(await fs.readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('unsaved work\n');
    expect(await git(repo, 'branch', '--show-current')).toBe('main');
    expect((await request('/branches', { name: '--orphan' })).status).toBe(400);
    expect((await request('/branches', { name: 'bad..name' })).status).toBe(400);
  });

  it('uses the tracked destination rather than assuming the remote branch has the local branch name', async () => {
    await git(repo, 'switch', '-c', 'local-name', '--track', 'origin/main');
    await fs.writeFile(path.join(repo, 'mapped.txt'), 'mapped remote\n');
    await request('/commit', { message: 'Mapped destination', files: ['mapped.txt'] });
    expect((await request('/sync', {})).status).toBe(200);
    expect(await git(dir, '--git-dir=' + remote, 'log', '-1', '--format=%s', 'main')).toBe('Mapped destination');
    expect((await request('/status')).data.status).toMatchObject({ branch: 'local-name', ahead: 0 });
  });

  it('shows empty history for an unborn repository and reports missing remotes explicitly', async () => {
    const empty = path.join(dir, 'empty');
    await fs.mkdir(empty);
    await git(empty, 'init', '-b', 'main');
    project.rootPath = empty;
    expect((await request('/history')).data).toMatchObject({ recent: [], incoming: [], outgoing: [] });
    const fetched = await request('/fetch', {});
    expect(fetched.status).toBe(400);
    expect(fetched.data.error).toContain('No Git remote');
    await identity(empty);
    await fs.writeFile(path.join(empty, 'first.txt'), 'first change\n');
    expect((await request('/stage', { files: ['first.txt'] })).status).toBe(200);
    expect((await request('/unstage', { files: ['first.txt'] })).status).toBe(200);
    expect(await fs.readFile(path.join(empty, 'first.txt'), 'utf8')).toBe('first change\n');
    expect((await request('/commit', { message: 'First commit', stageAll: true })).status).toBe(200);
    expect((await request('/history')).data.recent.map(commit => commit.subject)).toEqual(['First commit']);
  });

  it('refuses divergent pulls without rebasing, merging or overwriting local work', async () => {
    await fs.writeFile(path.join(peer, 'remote.txt'), 'remote\n');
    await git(peer, 'add', '.');
    await git(peer, 'commit', '-m', 'Remote divergence');
    await git(peer, 'push');
    await fs.writeFile(path.join(repo, 'local.txt'), 'local\n');
    await request('/commit', { message: 'Local divergence', stageAll: true });
    const before = await git(repo, 'rev-parse', 'HEAD');
    const pull = await request('/pull', {});
    expect(pull.status).toBe(500);
    expect(pull.data.stderr).toMatch(/fast-forward/i);
    expect(await git(repo, 'rev-parse', 'HEAD')).toBe(before);
    expect((await request('/history')).data).toMatchObject({
      incoming: [expect.objectContaining({ subject: 'Remote divergence' })],
      outgoing: [expect.objectContaining({ subject: 'Local divergence' })],
    });
  });

  it('exposes synced remote checkouts alongside local project folders', async () => {
    project.sources = [
      { id: 'clone', type: 'git', url: 'https://dev.azure.com/fixture/repository', syncedAt: '2026-01-01' },
      { id: 'unsynced', type: 'git', url: 'https://example.test/not-cloned' },
    ];
    const listing = await (await fetch(url.replace(/\/__root$/, ''))).json();
    expect(listing.targets.map(item => item.sourceId)).toEqual(['__root', 'clone']);
    expect((await request('/status', undefined, 'clone')).data.status).toMatchObject({ isRepo: true, branch: 'main' });
  });

  it('retains the linked GitHub credential flow without requiring native credentials', async () => {
    project.githubIntegrations = { __root: { accountId: 'linked', repo: 'fixture/repository' } };
    await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/fixture/repository.git');
    await git(repo, 'config', 'url.' + remote + '.insteadOf', 'https://github.com/fixture/repository.git');
    await fs.writeFile(path.join(peer, 'linked.txt'), 'linked remote\n');
    await git(peer, 'add', '.');
    await git(peer, 'commit', '-m', 'Linked account change');
    await git(peer, 'push');
    expect((await request('/fetch', {})).status).toBe(200);
    expect((await request('/history')).data.incoming).toContainEqual(expect.objectContaining({ subject: 'Linked account change' }));
    expect((await request('/pull', {})).status).toBe(200);
    await fs.writeFile(path.join(repo, 'linked.txt'), 'updated linked remote\n');
    await request('/commit', { message: 'Linked account push', stageAll: true });
    expect((await request('/push', {})).status).toBe(200);
    expect(await git(dir, '--git-dir=' + remote, 'log', '-1', '--format=%s', 'main')).toBe('Linked account push');
    await request('/branches', { name: 'linked-publish', checkout: true });
    expect((await request('/push', {})).data.status.upstream).toBe('origin/linked-publish');
    expect(await git(repo, 'config', '--get', 'remote.origin.url')).toBe('https://github.com/fixture/repository.git');
    expect(await git(repo, 'config', '--local', '--list')).not.toContain('fixture-token');
    await git(repo, 'config', 'remote.origin.pushurl', 'https://example.invalid/unrelated.git');
    expect((await request('/push', {})).status).toBe(409);
  });

  it('discovers nested repositories and requires explicit approval for enclosing repositories', async () => {
    project.rootPath = dir;
    let listing = await (await fetch(url.replace(/\/__root$/, ''))).json();
    expect(listing.targets).toEqual(expect.arrayContaining([
      expect.objectContaining({ cwd: repo, sourceId: '__root::' + Buffer.from('checkout').toString('base64url'), providerId: 'git' }),
      expect.objectContaining({ cwd: peer, providerId: 'git' }),
    ]));
    const subfolder = path.join(repo, 'subfolder');
    await fs.mkdir(subfolder);
    project.rootPath = subfolder;
    listing = await (await fetch(url.replace(/\/__root$/, ''))).json();
    expect(listing.targets[0]).toMatchObject({ cwd: repo, requiresTrust: true });
    await fs.writeFile(path.join(repo, 'approval.txt'), 'enclosing repository\n');
    expect((await request('/stage', { files: ['approval.txt'] })).status).toBe(409);
    expect((await request('/trust', { confirmed: true })).status).toBe(200);
    expect(project.sourceControl.trustedRoots).toContain(repo);
    expect((await request('/stage', { files: ['approval.txt'] })).status).toBe(200);
  });

  it('reports unsupported source control without offering Git initialization', async () => {
    const other = path.join(repo, 'legacy');
    await fs.mkdir(path.join(other, '$tf'), { recursive: true });
    project.rootPath = other;
    const listing = await (await fetch(url.replace(/\/__root$/, ''))).json();
    expect(listing.targets).toHaveLength(1);
    expect(listing.targets[0]).toMatchObject({ unsupported: 'TFVC', isGitRepo: false });
    expect((await request('/init', {})).status).toBe(501);
  });

  it('identifies remote hosting without an account link or network request and omits embedded credentials', async () => {
    await git(repo, 'remote', 'set-url', 'origin', 'https://fixture-secret@github.com/example/project.git?token=fixture-query#fragment');
    await git(repo, 'remote', 'add', 'azure', 'git@ssh.dev.azure.com:v3/organization/team/project');
    const status = (await request('/status')).data.status;
    expect(status.remoteDetails).toContainEqual(expect.objectContaining({ name: 'origin', provider: 'github', label: 'GitHub',
      repository: 'example/project', webUrl: 'https://github.com/example/project' }));
    expect(status.remoteDetails).toContainEqual(expect.objectContaining({ name: 'azure', provider: 'azure-devops', label: 'Azure DevOps',
      webUrl: 'https://dev.azure.com/organization/team/_git/project' }));
    expect(JSON.stringify(status.remoteDetails)).not.toMatch(/fixture-secret|fixture-query|fragment/);
  });

  it('reports a missing checkout instead of silently showing an empty source-control pane', async () => {
    project.rootPath = path.join(dir, 'missing-checkout');
    const listing = await (await fetch(url.replace(/\/__root$/, ''))).json();
    expect(listing.targets).toHaveLength(1);
    expect(listing.targets[0]).toMatchObject({ sourceId: '__root', unavailable: true, cwd: project.rootPath });
    expect(listing.targets[0].error).toContain('Folder not found');
    expect((await request('/init', {})).status).toBe(409);
    await expect(fs.stat(project.rootPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sets remotes and upstreams, rejects executable transports, and opts in to noninteractive background fetch', async () => {
    for (const bad of ['ext::echo unsafe', 'https://user:password@example.invalid/repo', '-upload-pack=bad']) {
      expect((await request('/remotes', { name: 'bad', url: bad })).status).toBe(400);
    }
    expect((await request('/remotes', { name: 'backup', url: remote })).status).toBe(200);
    expect((await request('/remotes')).data.remotes).toContainEqual({ name: 'backup', url: remote });
    expect((await request('/fetch', { remote: 'backup' })).status).toBe(200);
    expect((await request('/tracking', { remote: 'backup', branch: 'main' })).status).toBe(200);
    expect((await request('/status')).data.status.upstream).toBe('backup/main');
    expect((await request('/fetch', { background: true, interactive: false })).status).toBe(403);
    expect((await request('/preferences', { autoFetch: true })).status).toBe(200);
    expect(project.sourceControl.repositories.__root.autoFetch).toBe(true);
    expect((await request('/fetch', { background: true, interactive: false })).data.skipped).toBe(true);
  });

  describe('Git remote host identification', () => {
    it.each(['', 'https://['])('reports an unidentifiable remote rather than inventing a local repository for %j', url => {
      expect(identifyGitRemote(url)).toMatchObject({ label: 'Unrecognized Git remote', repository: null,
        error: 'The configured Git remote URL could not be identified.' });
    });

    it.each([
      ['git@github.com:owner/repository.git', 'github', 'https://github.com/owner/repository'],
      ['https://organization@dev.azure.com/organization/team/_git/repository', 'azure-devops', 'https://dev.azure.com/organization/team/_git/repository'],
      ['ssh://git@ssh.dev.azure.com/v3/organization/team/repository', 'azure-devops', 'https://dev.azure.com/organization/team/_git/repository'],
      ['https://organization.visualstudio.com/DefaultCollection/team/_git/repository', 'azure-devops', 'https://organization.visualstudio.com/DefaultCollection/team/_git/repository'],
      ['git@gitlab.com:group/subgroup/repository.git', 'gitlab', 'https://gitlab.com/group/subgroup/repository'],
      ['ssh://git@bitbucket.org/team/repository.git', 'bitbucket', 'https://bitbucket.org/team/repository'],
      ['ssh://git@code.example.test/team/repository.git', 'git', null],
      ['/tmp/local-repository.git', 'local', null],
    ])('recognizes %s offline', (url, provider, webUrl) => {
      expect(identifyGitRemote(url)).toMatchObject({ provider, webUrl });
    });
  });

  it('preserves staged content when discarding unstaged edits and does not report failed discards as success', async () => {
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'staged version\n');
    await git(repo, 'add', 'tracked.txt');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'unstaged version\n');
    expect((await request('/discard', { files: ['tracked.txt'] })).status).toBe(200);
    expect(await fs.readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('staged version\n');
    expect(await git(repo, 'show', ':tracked.txt')).toBe('staged version');
    expect((await request('/discard', { files: ['tracked.txt'] })).status).toBe(400);
    await fs.writeFile(path.join(repo, 'untracked.txt'), 'delete only this\n');
    expect((await request('/discard', { files: ['untracked.txt'] })).status).toBe(200);
    await expect(fs.stat(path.join(repo, 'untracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('previews untracked files and stages individual fresh hunks without accepting arbitrary patches', async () => {
    const lines = Array.from({ length: 30 }, (_, index) => 'line ' + index);
    await fs.writeFile(path.join(repo, 'tracked.txt'), lines.join('\n') + '\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-m', 'Multiline fixture');
    lines[1] = 'first change';
    lines[27] = 'second change';
    await fs.writeFile(path.join(repo, 'tracked.txt'), lines.join('\n') + '\n');
    let diff = (await request('/diff?path=tracked.txt')).data;
    expect(diff.hunks).toHaveLength(2);
    expect((await request('/hunk', { path: 'tracked.txt', hunk: 1, fingerprint: diff.fingerprint })).status).toBe(200);
    expect(await git(repo, 'diff', '--cached')).toContain('+second change');
    expect(await git(repo, 'diff', '--cached')).not.toContain('+first change');
    expect((await request('/hunk', { path: 'tracked.txt', hunk: 0, fingerprint: diff.fingerprint })).status).toBe(409);
    diff = (await request('/diff?path=tracked.txt&staged=1')).data;
    expect((await request('/hunk', { path: 'tracked.txt', staged: true, hunk: 0, fingerprint: diff.fingerprint })).status).toBe(200);
    expect(await git(repo, 'diff', '--cached')).toBe('');
    await fs.writeFile(path.join(repo, 'new.txt'), 'new preview\n');
    expect((await request('/diff?path=new.txt')).data.diff).toContain('+new preview');
    await fs.symlink(dir, path.join(repo, 'escape'));
    expect((await request('/diff?path=escape/anything')).status).toBe(400);
  });

  it('reviews conflicts, rejects stale resolutions and completes or aborts a merge explicitly', async () => {
    await git(repo, 'switch', '-c', 'conflicting');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'theirs\n');
    await git(repo, 'commit', '-am', 'Other side');
    await git(repo, 'switch', 'main');
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'ours\n');
    await git(repo, 'commit', '-am', 'Current side');
    await expect(git(repo, 'merge', 'conflicting')).rejects.toThrow();
    expect((await request('/status')).data.status).toMatchObject({ merging: true });
    expect((await request('/merge/continue', {})).status).toBe(409);
    const state = (await request('/conflict?path=tracked.txt')).data;
    expect(state).toMatchObject({ base: 'original\n', ours: 'ours\n', theirs: 'theirs\n' });
    expect((await request('/resolve', { path: 'tracked.txt', choice: 'ours', fingerprint: 'stale' })).status).toBe(409);
    expect((await request('/resolve', { path: 'tracked.txt', choice: 'edited', content: state.working, fingerprint: state.fingerprint })).status).toBe(400);
    expect((await request('/resolve', { path: 'tracked.txt', choice: 'edited', content: 'merged\n', fingerprint: state.fingerprint })).status).toBe(200);
    expect((await request('/merge/continue', {})).status).toBe(200);
    expect((await request('/status')).data.status.merging).toBe(false);
    await git(repo, 'switch', '-c', 'abort-fixture', 'HEAD~1');
    await expect(git(repo, 'merge', 'conflicting')).rejects.toThrow();
    expect((await request('/merge/abort', {})).status).toBe(200);
    expect(await fs.readFile(path.join(repo, 'tracked.txt'), 'utf8')).toBe('ours\n');
  });

  it('shares operation locks with linked worktrees and finds their actual Git metadata', async () => {
    const worktree = path.join(dir, 'worktree');
    await git(repo, 'worktree', 'add', '-b', 'worktree-branch', worktree);
    project.sources = [{ id: 'worktree', type: 'local', path: worktree }];
    const metadata = gitDirectories(worktree);
    await fs.mkdir(path.join(metadata.directory, 'rebase-merge'));
    expect((await request('/status', undefined, 'worktree')).data.status.rebasing).toBe(true);
    await fs.rmdir(path.join(metadata.directory, 'rebase-merge'));
    let release;
    const pending = beginGitOperation(repo, 'fixture', false, () => new Promise(resolve => { release = resolve; }));
    try {
      await vi.waitFor(() => expect(release).toBeTypeOf('function'));
      expect((await request('/stage', { files: ['tracked.txt'] }, 'worktree')).status).toBe(409);
    } finally { release?.(); await pending; }
  });

  it('answers Askpass prompts locally without storing credentials and cancels pending authentication', async () => {
    const config = await fs.readFile(path.join(repo, '.git', 'config'), 'utf8');
    let result;
    const credentials = () => runGit(repo, ['-c', 'credential.helper=', 'credential', 'fill'],
      { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }, 'protocol=https\nhost=fixture.invalid\n\n');
    let pending = beginGitOperation(repo, 'authentication fixture', true, async () => { result = await credentials(); });
    try {
      await vi.waitFor(() => expect(gitOperation(repo)?.prompt?.secret).toBe(false), { timeout: 5000 });
      let prompt = gitOperation(repo).prompt;
      expect((await request('/operation/answer', { promptId: prompt.id, password: 'fixture-user' })).status).toBe(200);
      await vi.waitFor(() => expect(gitOperation(repo)?.prompt?.secret).toBe(true), { timeout: 5000 });
      prompt = gitOperation(repo).prompt;
      expect(answerGitPrompt(repo, prompt.id, 'fixture-password')).toBe(true);
      await pending;
      expect(result.ok).toBe(true);
      expect(result.stdout).toContain('password=fixture-password');
      expect(await fs.readFile(path.join(repo, '.git', 'config'), 'utf8')).toBe(config);
      pending = beginGitOperation(repo, 'cancel fixture', true, async () => { result = await credentials(); });
      await vi.waitFor(() => expect(gitOperation(repo)?.prompt).toBeTruthy(), { timeout: 5000 });
      expect(cancelGitOperation(repo, gitOperation(repo).id)).toBe(true);
      await pending;
      expect(result).toMatchObject({ ok: false, stderr: 'Git operation cancelled.' });
    } finally {
      const active = gitOperation(repo);
      if (active) cancelGitOperation(repo, active.id);
      await pending;
    }
    expect(redactGit('Authorization: Basic Zml4dHVyZTpwYXNzd29yZA==')).not.toContain('Zml4dHVyZ');
  });

  it('does not inherit desktop Askpass prompts for noninteractive work and rejects cross-origin credential answers', async () => {
    const helper = path.join(dir, 'external-askpass');
    const marker = path.join(repo, 'unexpected-prompt');
    await fs.writeFile(helper, '#!/bin/sh\nprintf prompted > "' + marker + '"\nprintf fixture\n', { mode: 0o755 });
    vi.stubEnv('GIT_ASKPASS', helper);
    try {
      const result = await runGit(repo, ['-c', 'credential.helper=', 'credential', 'fill'],
        { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' }, 'protocol=https\nhost=fixture.invalid\n\n');
      expect(result.ok).toBe(false);
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      const denied = await fetch(url + '/operation/answer', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://other.invalid' }, body: '{}' });
      expect(denied.status).toBe(403);
    } finally { vi.unstubAllEnvs(); }
  });

  it('cancels a running hook and rejects conflicting requests from a second client', async () => {
    await fs.writeFile(path.join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nprintf running > .git/hook-running\nsleep 30\n', { mode: 0o755 });
    await fs.writeFile(path.join(repo, 'tracked.txt'), 'commit candidate\n');
    const pending = request('/commit', { message: 'Cancelled fixture', stageAll: true });
    try {
      await vi.waitFor(() => expect(gitOperation(repo)?.action).toBe('commit'), { timeout: 5000 });
      await vi.waitFor(async () => expect(await fs.readFile(path.join(repo, '.git', 'hook-running'), 'utf8')).toBe('running'), { timeout: 5000 });
      const busy = await request('/stage', { files: ['tracked.txt'] });
      expect(busy.status).toBe(409);
      expect((await request('/operation/cancel', { operationId: busy.data.operation.id })).status).toBe(200);
      expect((await pending).data.error).toContain('cancelled');
      expect(await git(repo, 'log', '-1', '--format=%s')).toBe('Initial fixture');
    } finally {
      const active = gitOperation(repo);
      if (active) cancelGitOperation(repo, active.id);
      await pending;
    }
  });

  it('streams external Git metadata changes with alternate-loopback CORS', async () => {
    const controller = new AbortController();
    const response = await fetch(url.replace(/\/__root$/, '/events'), { signal: controller.signal, headers: { Origin: 'http://localhost:3000' } });
    const reader = response.body.getReader();
    try {
      expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready');
      await git(repo, 'switch', '-c', 'external-change');
      const event = await reader.read();
      expect(new TextDecoder().decode(event.value)).toContain('event: change');
    } finally { await reader.cancel(); controller.abort(); }
  });
});
