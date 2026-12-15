import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { chromium, _electron } from 'playwright-core';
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
    document: { activeElement: null, addEventListener: vi.fn(), removeEventListener: vi.fn(), getElementById: id => id === 'gh-section-p' ? host : null },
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
  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'preserves changes-list and workspace scrolling during unchanged and in-flight status refreshes (%s)', async engine => {
    const executablePath = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ].find(file => fs.existsSync(file));
    if (engine === 'chromium' && !executablePath) throw new Error('Chrome/Edge is required to verify Source Control scrolling.');
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : await chromium.launch({ executablePath, headless: true });
    try {
      const page = engine === 'electron' ? await application.firstWindow() : await application.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => route.abort());
      await page.setContent('<main id="workspace-host"></main>');
      await page.addStyleTag({ content: fs.readFileSync(new URL('../public/css/styles.css', import.meta.url), 'utf8') +
        '\nbody{display:block}#workspace-host{height:400px;overflow:auto}' });
      const item = target();
      item.status.files = Array.from({ length: 100 }, (_, index) => ({
        path: 'src/file-' + index + '.js', unstaged: true, indexStatus: ' ', workStatus: 'M',
      }));
      item.status.dirty = item.status.files.length;
      await page.evaluate(target => {
        window.state = { projects: [{ id: 'p' }], activeProjectId: 'p', projectHubTab: 'git' };
        window.fixtureTarget = target;
        window.fetch = async url => {
          if (url.endsWith('/github') && window.holdRefresh) {
            await new Promise(resolve => window.finishRefresh = resolve);
          }
          const result = url.endsWith('/history')
            ? { recent: [], incoming: [], outgoing: [], limit: 20 }
            : { targets: [window.fixtureTarget], orphans: [] };
          return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
        };
      }, item);
      await page.addScriptTag({ content: source });
      await page.evaluate(() => {
        _ensureGitStream = () => {};
        _ensureGitHubSectionPolling = () => {};
        _ghHistoryOpen['p|__root|settings'] = true;
        document.getElementById('workspace-host').innerHTML = _renderGitHubSection({ id: 'p' }, true);
      });
      await page.waitForFunction(() => _ghTargetsCache.p && !_ghRefreshing.p);
      await page.locator('.gh-files-list').hover();
      await page.mouse.wheel(0, 400);
      await page.waitForTimeout(100);
      const reading = await page.locator('.gh-files-list').evaluate(list => {
        window.previousList = list;
        return list.scrollTop;
      });
      expect(reading).toBeGreaterThan(100);
      await page.evaluate(() => _refreshGitHubSection('p'));
      expect(await page.locator('.gh-files-list').evaluate(list => list.scrollTop)).toBeCloseTo(reading, 0);
      expect(await page.locator('.gh-files-list').evaluate(list => list === window.previousList)).toBe(true);

      await page.evaluate(() => {
        window.holdRefresh = true;
        fixtureTarget.status.files.push({ path: 'new-file.js', untracked: true, indexStatus: '?', workStatus: '?' });
        fixtureTarget.status.dirty++;
        window.pendingRefresh = _refreshGitHubSection('p');
      });
      await page.mouse.wheel(0, 250);
      await page.waitForTimeout(100);
      const latestReading = await page.locator('.gh-files-list').evaluate(list => list.scrollTop);
      expect(latestReading).toBeGreaterThan(reading);
      const workspaceTop = await page.locator('#workspace-host').evaluate(host => {
        host.scrollTop = 90;
        return host.scrollTop;
      });
      expect(workspaceTop).toBeGreaterThan(0);
      await page.evaluate(async () => {
        window.holdRefresh = false;
        window.finishRefresh();
        await window.pendingRefresh;
      });
      expect(await page.locator('.gh-files-list').evaluate(list => list.scrollTop)).toBeCloseTo(latestReading, 0);
      expect(await page.locator('#workspace-host').evaluate(host => host.scrollTop)).toBeCloseTo(workspaceTop, 0);
      expect(await page.getByRole('button', { name: 'new-file.js', exact: true }).count()).toBe(1);
      await page.evaluate(async () => {
        fixtureTarget.status.files = fixtureTarget.status.files.slice(0, 2);
        fixtureTarget.status.dirty = 2;
        await _refreshGitHubSection('p');
      });
      expect(await page.locator('.gh-files-list').evaluate(list => list.scrollTop)).toBe(0);
      expect(await page.locator('.gh-file-row').count()).toBe(2);
      expect(errors).toEqual([]);
    } finally { await application.close(); }
  }, 30000);

  it('switches one repository workspace at a time without mixing drafts or making Git requests', () => {
    const { context, body } = setup();
    const first = target(), second = { ...target(), sourceId: 'other', cwd: '/fixture/other', label: 'Other checkout' };
    second.status = { ...second.status, files: [{ ...second.status.files[0], path: 'other-only.txt' }] };
    context._ghTargetsCache.p = { targets: [first, second] };
    context._ghCommitDrafts['p|__root'] = 'First draft';
    context._ghCommitDrafts['p|other'] = 'Second draft';
    body.innerHTML = context._renderGitTargetsBody('p', true);
    expect(body.innerHTML.match(/data-git-source=/g)).toHaveLength(1);
    expect(body.innerHTML).toContain('First draft');
    expect(body.innerHTML).not.toContain('other-only.txt');
    context._selectGitRepository('p', 'other');
    expect(body.innerHTML.match(/data-git-source=/g)).toHaveLength(1);
    expect(body.innerHTML).toContain('Second draft');
    expect(body.innerHTML).toContain('other-only.txt');
    expect(body.innerHTML).not.toContain('First draft');
    context._selectGitRepository('p', '__root');
    expect(body.innerHTML).toContain('First draft');
    expect(body.innerHTML).not.toContain('Second draft');
    expect(context.fetch).not.toHaveBeenCalled();
    const before = body.innerHTML;
    context._selectGitRepository('p', 'removed');
    expect(body.innerHTML).toBe(before);
    expect(context._showToast).toHaveBeenLastCalledWith(expect.stringContaining('no longer available'), true);
    context._ghActiveTargets.p = 'removed';
    expect(context._renderGitTargetsBody('p', true)).toContain('First draft');
    expect(context._ghActiveTargets.p).toBe('__root');
  });

  it('preserves disclosure state when switching workspaces', () => {
    const { context, host, body } = setup();
    context._ghTargetsCache.p = { targets: [target(), { ...target(), sourceId: 'other' }] };
    host.querySelectorAll = () => [{ getAttribute: () => 'p|__root|settings', open: true }];
    context._selectGitRepository('p', 'other');
    expect(context._ghHistoryOpen['p|__root|settings']).toBe(true);
    host.querySelectorAll = () => [];
    context._selectGitRepository('p', '__root');
    expect(body.innerHTML).toContain('data-git-history="p|__root|settings" open');
  });

  it('keeps clean workspaces quiet without presenting unavailable status as clean', () => {
    const { context } = setup();
    const clean = { ...target(), status: { isRepo: true, branch: 'main', dirty: 0, files: [] }, history: { ...history(), incoming: [] } };
    const html = context._renderGitTargetRow(clean, true);
    expect(html).toContain('No uncommitted changes');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('gh-status-pill');
    expect(html).not.toContain('Incoming commits (0)');
    expect(html).not.toContain('Outgoing commits (0)');
    expect(html).toContain('<summary>History</summary>');
    const unavailable = context._renderGitTargetRow({ ...clean, status: null }, true);
    expect(unavailable).toContain('Git status unavailable');
    expect(unavailable).toContain('fieldset class="gh-repository-controls" disabled');
    expect(unavailable).not.toContain('No uncommitted changes');
    context._ghCommitDrafts['p|__root'] = 'Uncommitted draft';
    expect(context._renderGitTargetRow(clean, true)).toContain('Uncommitted draft');
  });

  it('stages only eligible files belonging to the selected repository', async () => {
    const { context } = setup();
    const item = target();
    item.sourceId = 'other';
    item.status.files = [
      { path: 'already-staged', staged: true },
      { path: 'modified', staged: true, unstaged: true },
      { path: 'new-file', untracked: true },
      { path: 'unresolved', conflicted: true, unstaged: true },
    ];
    context._ghTargetsCache.p = { targets: [target(), item] };
    context.gitBulkOp = vi.fn(async () => true);
    await context.stageGitChanges('p', 'other');
    expect(context.gitBulkOp).toHaveBeenCalledExactlyOnceWith('p', 'other', 'stage', ['modified', 'new-file']);
  });

  it('keeps repository selection stable while a native dropdown is focused', async () => {
    const { context, host, body } = setup();
    context.document.activeElement = { tagName: 'SELECT' };
    host.contains = () => true;
    body.innerHTML = 'open selector';
    await context._refreshGitHubSection('p');
    expect(body.innerHTML).toBe('open selector');
  });

  it('keeps the workspace focused at desktop and narrow widths, with secondary controls available on demand', async test => {
    const executablePath = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ].find(file => fs.existsSync(file));
    if (!executablePath) { test.skip('No installed Chrome/Edge for layout verification.'); return; }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      await page.route('**/*', route => route.abort());
      await page.setContent('<div id="fixture"><aside>Projects</aside><main id="workspace-host"></main></div>');
      await page.addStyleTag({ content: fs.readFileSync(new URL('../public/css/styles.css', import.meta.url), 'utf8') +
        '\nhtml,body{height:100%;margin:0}#fixture{display:grid;grid-template-columns:264px minmax(0,1fr);width:100%;height:100dvh}#workspace-host{min-width:0;overflow:auto}#fixture aside{padding:24px}@media(max-width:600px){#fixture{grid-template-columns:minmax(0,1fr)}#fixture aside{display:none}}' });
      const clean = { ...target(), status: { isRepo: true, branch: 'main', dirty: 0, files: [], upstream: 'origin/main', remotes: ['origin'] } };
      const changed = { ...target(), sourceId: 'other', cwd: '/fixture/second-checkout', label: 'Second checkout' };
      changed.status = { ...changed.status, remotes: ['origin'], upstream: 'origin/main', dirty: 9, files: [
        ...changed.status.files,
        ...Array.from({ length: 8 }, (_, i) => ({ path: 'src/long-component-name-' + i + '.js', unstaged: true, indexStatus: ' ', workStatus: 'M' })),
      ] };
      await page.evaluate(targets => {
        window.state = { projects: [{ id: 'p' }], activeProjectId: 'p', projectHubTab: 'git' };
        window.fixtureTargets = targets;
        window.fixtureRequests = [];
        window.fetch = async (url, opts = {}) => {
          window.fixtureRequests.push({ url, body: opts.body });
          const result = url.endsWith('/history')
            ? { upstream: 'origin/main', recent: [], incoming: [], outgoing: [], limit: 20 }
            : { targets: window.fixtureTargets, orphans: [] };
          return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
        };
      }, [clean, changed]);
      await page.addScriptTag({ content: source });
      await page.evaluate(() => {
        _ensureGitStream = () => {};
        _ensureGitHubSectionPolling = () => {};
        document.getElementById('workspace-host').innerHTML = _renderGitHubSection({ id: 'p' }, true);
      });
      await page.locator('.gh-clean-state').waitFor();
      for (const viewport of [{ width: 768, height: 868 }, { width: 1280, height: 850 }, { width: 390, height: 700 }]) {
        await page.setViewportSize(viewport);
        await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('__root');
        expect(await page.locator('[data-git-source]').count()).toBe(1);
        expect(await page.getByRole('textbox', { name: /Commit message/ }).count()).toBe(0);
        expect(await page.getByRole('button', { name: 'Fetch', exact: true }).isVisible()).toBe(false);
        expect(await page.getByRole('button', { name: 'Commit all changes', exact: true }).count()).toBe(0);
        expect(await page.getByText('Configured Git credentials', { exact: true }).isVisible()).toBe(false);
        await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('other');
        const draft = page.getByRole('textbox', { name: /Commit message/ });
        await draft.fill('Preserve the selected repository draft');
        expect(await page.locator('.gh-selection-actions').isVisible()).toBe(false);
        const selectedFile = page.getByRole('checkbox', { name: "Select author's file.txt", exact: true });
        await selectedFile.check();
        expect(await page.getByLabel('Actions for selected files', { exact: true }).isVisible()).toBe(true);
        await selectedFile.uncheck();
        expect(await page.locator('.gh-selection-actions').isVisible()).toBe(false);
        expect(await page.locator('.gh-op-btn-primary:visible').count()).toBe(1);
        expect(await page.getByRole('button', { name: 'Commit all changes', exact: true }).isVisible()).toBe(false);
        const submit = page.getByRole('button', { name: 'Commit staged (1)', exact: true });
        expect(await submit.isEnabled()).toBe(true);
        const commitBox = await submit.boundingBox();
        expect(commitBox.y + commitBox.height).toBeLessThanOrEqual(viewport.height);
        const overflow = await page.evaluate(() => {
          const host = document.getElementById('workspace-host');
          return host.scrollWidth - host.clientWidth;
        });
        expect(overflow).toBeLessThanOrEqual(1);
        await page.locator('.gh-workspace .gh-actions-menu').first().locator('summary').click();
        expect(await page.getByRole('button', { name: 'Fetch', exact: true }).isVisible()).toBe(true);
        await page.locator('.gh-workspace .gh-actions-menu').first().locator('summary').press('Escape');
        expect(await page.getByRole('button', { name: 'Fetch', exact: true }).isVisible()).toBe(false);
        await page.getByText('Repository settings', { exact: true }).click();
        expect(await page.getByText('Configured Git credentials', { exact: true }).isVisible()).toBe(true);
        await page.evaluate(() => _refreshGitHubSection('p'));
        expect(await draft.inputValue()).toBe('Preserve the selected repository draft');
        await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('__root');
        await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('other');
        expect(await page.getByRole('textbox', { name: /Commit message/ }).inputValue()).toBe('Preserve the selected repository draft');
        const settingsOpen = await page.locator('.gh-repository-settings').evaluate(node => node.open);
        if (settingsOpen) await page.getByText('Repository settings', { exact: true }).click();
      }
      await page.getByRole('button', { name: 'Stage all', exact: true }).click();
      await page.waitForFunction(() => fixtureRequests.some(request => request.url.endsWith('/stage')));
      const stage = await page.evaluate(() => fixtureRequests.find(request => request.url.endsWith('/stage')));
      expect(stage.url).toContain('/other/stage');
      expect(JSON.parse(stage.body).files).toHaveLength(8);
    } finally {
      await browser.close();
    }
  }, 30000);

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
