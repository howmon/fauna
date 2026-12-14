import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(new URL('../public/js/projects.js', import.meta.url), 'utf8');
const response = (data, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => structuredClone(data) });
const target = () => ({
  _projId: 'p', sourceId: '__root', kind: 'root', label: 'Azure checkout', cwd: '/fixture/checkout', isGitRepo: true,
  status: { isRepo: true, branch: 'main', dirty: 1, files: [
    { path: "author's file.txt", indexStatus: 'M', workStatus: ' ', staged: true },
  ] },
});
const history = () => ({ upstream: 'origin/main', recent: [], incoming: [
  { sha: '123456789', short: '1234567', author: 'Fixture', subject: 'Incoming change', date: '2026-01-01' },
], outgoing: [], limit: 20 });

function setup() {
  const body = { innerHTML: '' };
  const error = { hidden: true, textContent: '' };
  const host = {
    getAttribute: () => 'true', contains: () => false,
    querySelector: selector => selector === '[data-git-targets]' ? body : selector === '[data-git-error]' ? error : null,
    querySelectorAll: () => [],
  };
  const context = {
    window: { addEventListener: vi.fn() },
    document: { activeElement: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), getElementById: () => host },
    state: { projects: [{ id: 'p' }], activeProjectId: 'p', projectHubTab: 'git' },
    fetch: vi.fn(async url => response(url.endsWith('/history') ? history() : { targets: [target()], orphans: [] })),
    setTimeout: vi.fn(), clearTimeout: vi.fn(), setInterval: vi.fn(), clearInterval: vi.fn(), AbortController,
    console: { warn: vi.fn() }, _showToast: vi.fn(),
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  context._showToast = vi.fn();
  return { context, host, body, error };
}

describe('Project Source Control UI', () => {
  it('renders the Source Control project tab without requiring a linked GitHub account', () => {
    const { context, body } = setup();
    context._ghTargetsCache.p = { targets: [target()] };
    context.document.getElementById = () => body;
    context._renderProjectHubBody({ id: 'p' });
    expect(body.innerHTML).toContain('Source Control');
    expect(body.innerHTML).toContain('Commit staged (1)');
    expect(body.innerHTML).toContain('Configured Git credentials');
    expect(body.innerHTML).toContain('Fetch');
  });

  it('loads incoming history and preserves drafts and section structure across refresh', async () => {
    const { context, host, body } = setup();
    context._ghCommitDrafts['p|__root'] = 'Keep my draft';
    await context._refreshGitHubSection('p');
    expect(body.innerHTML).toContain('Incoming change');
    expect(body.innerHTML).toContain('Keep my draft');
    expect(body.innerHTML).toContain('Incoming commits (1)');
    expect(host.innerHTML).toBeUndefined();
    expect(context.fetch).toHaveBeenCalledWith('/api/projects/p/github/__root/history');
  });

  it('does not replace a focused commit input or apply results after navigating away', async () => {
    const { context, host, body } = setup();
    context.document.activeElement = { tagName: 'TEXTAREA' };
    host.contains = () => true;
    body.innerHTML = 'existing form';
    await context._refreshGitHubSection('p');
    expect(body.innerHTML).toBe('existing form');
    let finish;
    context.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = context._refreshGitHubSection('p');
    context.document.getElementById = () => null;
    finish(response({ targets: [target()] }));
    await pending;
    expect(body.innerHTML).toBe('existing form');
  });

  it('shows refresh and history errors rather than implying there are no incoming commits', async () => {
    const { context, body, error } = setup();
    context.fetch.mockResolvedValueOnce(response({ error: 'Repository unavailable' }, false));
    await context._refreshGitHubSection('p');
    expect(error.hidden).toBe(false);
    expect(error.textContent).toContain('Repository unavailable');
    context.fetch.mockResolvedValueOnce(response({ targets: [target()] }))
      .mockResolvedValueOnce(response({ error: 'Upstream no longer exists' }, false));
    await context._refreshGitHubSection('p');
    expect(body.innerHTML).toContain('Upstream no longer exists');
    expect(body.innerHTML).not.toContain('No incoming commits');
  });

  it('refreshes a remounted section after an older section request finishes', async () => {
    const { context, host, body } = setup();
    let finish;
    context.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const oldRequest = context._refreshGitHubSection('p');
    const nextBody = { innerHTML: 'scanning' };
    const nextHost = { ...host, querySelector: selector => selector === '[data-git-targets]' ? nextBody : null };
    context.document.getElementById = () => nextHost;
    const nextRequest = context._refreshGitHubSection('p');
    finish(response({ targets: [target()] }));
    await Promise.all([oldRequest, nextRequest]);
    expect(body.innerHTML).toBe('');
    expect(nextBody.innerHTML).toContain('Incoming change');
  });

  it('keeps select-all scoped to the requested checkout', () => {
    const { context, host } = setup();
    const first = { checked: false, getAttribute: () => 'first.txt' };
    const second = { checked: false, getAttribute: () => 'second.txt' };
    host.querySelectorAll = () => [
      { getAttribute: () => '__root', querySelectorAll: () => [first] },
      { getAttribute: () => 'other', querySelectorAll: () => [second] },
    ];
    context._ghSelectAll('p', '__root', true);
    expect(first.checked).toBe(true);
    expect(second.checked).toBe(false);
    expect(Array.from(context._getGhSel('p', '__root'))).toEqual(['first.txt']);
  });

  it('round-trips quoted file and branch names through inline handlers without executing them', () => {
    const { context } = setup();
    const name = "quote');unexpected();(' & \"file";
    const item = target();
    item.status.files[0].path = name;
    const fileHtml = context._renderGitTargetRow(item, true);
    const branchHtml = context._renderBranchPopover('p', '__root', { local: [{ name }], remote: [] });
    const decode = value => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    context.gitFileOp = vi.fn();
    context.checkoutBranch = vi.fn();
    vm.runInContext(decode(fileHtml.match(/onclick="(gitFileOp[^"]+)"/)[1]), context);
    vm.runInContext(decode(branchHtml.match(/onclick="(checkoutBranch[^"]+)"/)[1]), context);
    expect(context.gitFileOp).toHaveBeenCalledWith('p', '__root', 'unstage', name);
    expect(context.checkoutBranch).toHaveBeenCalledWith('p', '__root', name);
  });

  it('sends explicit staged/all commit modes and only clears a draft after success', async () => {
    const { context } = setup();
    context._refreshGitHubSection = vi.fn();
    context._ghCommitDrafts['p|__root'] = 'Staged message';
    context.fetch.mockResolvedValueOnce(response({ ok: true }));
    expect(await context.commitProjectChanges('p', '__root', false)).toBe(true);
    expect(JSON.parse(context.fetch.mock.calls[0][1].body)).toEqual({ message: 'Staged message', stageAll: false, interactive: true });
    expect(context._ghCommitDrafts['p|__root']).toBeUndefined();
    context._ghCommitDrafts['p|__root'] = 'All message';
    context.fetch.mockResolvedValueOnce(response({ error: 'Commit failed', stderr: 'Resolve conflicts first' }, false));
    expect(await context.commitProjectChanges('p', '__root', true)).toBe(false);
    expect(JSON.parse(context.fetch.mock.calls[1][1].body)).toEqual({ message: 'All message', stageAll: true, interactive: true });
    expect(context._ghCommitDrafts['p|__root']).toBe('All message');
    expect(context._showToast).toHaveBeenLastCalledWith(expect.stringContaining('Resolve conflicts first'), true);
  });

  it('prevents duplicate operations while a Git request is in flight', async () => {
    const { context } = setup();
    context._refreshGitHubSection = vi.fn();
    let finish;
    context.fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = context.gitOp('p', '__root', 'fetch');
    expect(await context.gitOp('p', '__root', 'push')).toBe(false);
    expect(context.fetch).toHaveBeenCalledTimes(1);
    finish(response({ ok: true }));
    await pending;
    expect(context._ghBusy.p).toBeUndefined();
  });

  it('separates mixed staged and unstaged changes and opens the correct diff for each side', () => {
    const { context } = setup();
    const item = target();
    item.status.files[0].unstaged = true;
    item.status.files[0].workStatus = 'M';
    const html = context._renderGitTargetRow(item, true);
    expect(html).toContain('Staged changes (1)');
    expect(html).toContain('Changes (1)');
    expect(html).toContain(',true)');
    expect(html).toContain(',false)');
    const handlers = Array.from(html.matchAll(/onclick="(gitFileOp[^"]+)"/g), match => match[1]);
    expect(handlers.some(handler => handler.includes("'unstage'"))).toBe(true);
    expect(handlers.some(handler => handler.includes("'stage'"))).toBe(true);
    expect(handlers.filter(handler => handler.includes("'discard'"))).toHaveLength(1);
  });

  it('shows unsupported providers and enclosing-repository approval without initialization or mutation controls', () => {
    const { context } = setup();
    const unsupported = context._renderGitTargetRow({ ...target(), providerId: null, unsupported: 'TFVC', isGitRepo: false }, true);
    expect(unsupported).toContain('TFVC');
    expect(unsupported).not.toContain('Initialize git');
    const untrusted = context._renderGitTargetRow({ ...target(), requiresTrust: true }, true);
    expect(untrusted).toContain('Approve enclosing repository');
    expect(untrusted).not.toContain('Commit staged');
    const busy = context._renderGitTargetRow({ ...target(), operation: { id: 'op', action: 'push' } }, true);
    expect(busy).toContain('fieldset class="gh-repository-controls" disabled');
    expect(busy.indexOf('Cancel operation')).toBeLessThan(busy.indexOf('<fieldset'));
  });

  it('renders inferred Azure DevOps hosting without a linked account', () => {
    const { context } = setup();
    const item = target();
    item.status.upstream = 'azure/main';
    item.status.remoteDetails = [
      { name: 'origin', label: 'GitHub', repository: 'example/mirror', webUrl: 'https://github.com/example/mirror' },
      { name: 'azure', label: 'Azure DevOps', repository: 'v3/organization/team/repository', webUrl: 'https://dev.azure.com/organization/team/_git/repository' },
    ];
    const html = context._renderGitTargetRow(item, true);
    expect(html).toContain('Azure DevOps · v3/organization/team/repository');
    expect(html).toContain('href="https://dev.azure.com/organization/team/_git/repository"');
    expect(html).not.toContain('Account removed');
  });

  it('shows the unavailable folder and configuration action instead of an Initialize action', () => {
    const { context } = setup();
    const html = context._renderGitTargetRow({ ...target(), unavailable: true, error: 'Folder not found. Update its path.' }, true);
    expect(html).toContain('Folder not found');
    expect(html).toContain('Project Configuration');
    expect(html).not.toContain('Initialize git');
    expect(html).not.toContain('Commit staged');
  });

  it('uses the selected remote and keeps background fetch noninteractive', async () => {
    const { context } = setup();
    context._refreshGitHubSection = vi.fn();
    context._ghSelectedRemotes['p|__root'] = 'azure';
    context.fetch.mockResolvedValue(response({ ok: true }));
    await context.gitOp('p', '__root', 'fetch', { body: { background: true } });
    expect(JSON.parse(context.fetch.mock.calls[0][1].body)).toEqual({ background: true, interactive: false, remote: 'azure' });
    await context.gitOp('p', '__root', 'push');
    expect(JSON.parse(context.fetch.mock.calls[1][1].body)).toEqual({ interactive: true, remote: 'azure' });
  });

  it('answers each authentication prompt once, masks secrets, and disposes its polling state', async () => {
    const { context } = setup();
    const prompt = { id: 'prompt', text: 'Password for fixture.invalid', secret: true };
    context.fetch.mockImplementation(async url => response(url.endsWith('/operation') ? { operation: { id: 'op', action: 'fetch', prompt } } : { ok: true }));
    context._projPrompt = vi.fn(async () => 'fixture-password');
    const stop = context._monitorGitOperation('p', '__root', true);
    const poll = context.setTimeout.mock.calls.find(call => call[1] === 500)[0];
    await poll();
    await poll();
    expect(context._projPrompt).toHaveBeenCalledTimes(1);
    expect(context._projPrompt.mock.calls[0][0].secret).toBe(true);
    const sent = context.fetch.mock.calls.find(call => call[0].endsWith('/operation/answer'));
    expect(JSON.parse(sent[1].body)).toEqual({ promptId: 'prompt', password: 'fixture-password', cancel: false });
    expect(JSON.stringify(context._ghCommitDrafts)).not.toContain('fixture-password');
    stop();
    expect(context._ghOperationMonitors['p|__root']).toBeUndefined();
    expect(context._projPrompt.mock.calls[0][0].signal.aborted).toBe(true);
  });

  it('closes an unanswered prompt after another window completes the operation', async () => {
    const { context } = setup();
    context._refreshGitHubSection = vi.fn();
    context.fetch.mockResolvedValueOnce(response({ operation: { id: 'op', action: 'fetch', prompt: { id: 'prompt', text: 'Password', secret: true } } }))
      .mockResolvedValueOnce(response({ operation: null }));
    context._projPrompt = vi.fn(() => new Promise(() => {}));
    context._monitorGitOperation('p', '__root', false);
    const poll = context.setTimeout.mock.calls.find(call => call[1] === 500)[0];
    await poll();
    const signal = context._projPrompt.mock.calls[0][0].signal;
    expect(signal.aborted).toBe(false);
    await poll();
    expect(signal.aborted).toBe(true);
    expect(context._ghOperationMonitors['p|__root']).toBeUndefined();
  });
});
