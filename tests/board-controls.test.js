import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { chromium, _electron } from 'playwright-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const source = fs.readFileSync(new URL('../public/js/board.js', import.meta.url), 'utf8');

describe('Board model and per-project parallel controls', () => {
  let window, elements, fetch, toast, mount, keydown;
  const projects = [
    { id: 'p1', name: 'First', kanban: { concurrency: 2, autopilot: true } },
    { id: 'p2', name: 'Empty project', kanban: { concurrency: 5 } },
  ];
  const settle = async () => {
    await new Promise(resolve => setImmediate(resolve));
  };

  beforeEach(() => {
    window = {};
    elements = {
      'kb-concurrency-project': { innerHTML: '', value: '' },
      'kb-concurrency': { value: '', disabled: false },
      'kb-board-grid': { innerHTML: '', querySelectorAll: () => [] },
    };
    mount = { innerHTML: '' };
    toast = vi.fn();
    fetch = vi.fn(async url => ({
      ok: true,
      json: async () => url === '/api/projects' ? structuredClone(projects)
        : url === '/api/board' ? { items: [] }
        : { ...projects[1], kanban: { concurrency: 4 } },
    }));
    vm.runInNewContext(source, {
      window,
      document: {
        getElementById: id => elements[id] || null,
        addEventListener: (name, handler) => { if (name === 'keydown') keydown = handler; },
      },
      fetch, showToast: toast, console,
      setInterval: vi.fn(), clearInterval: vi.fn(),
    });
  });

  describe('Board scrolling and sidebar counts', () => {
      it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
        'keeps live refreshes from resetting column scrolling and updates project-scoped status tags (%s)', async engine => {
        const executablePath = [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
        ].find(file => fs.existsSync(file));
        if (engine === 'chromium' && !executablePath) throw new Error('Chrome/Edge is required to verify board scrolling.');
        const application = engine === 'electron' ? await _electron.launch({
          args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
        }) : await chromium.launch({ executablePath, headless: true });
        try {
          const page = engine === 'electron' ? await application.firstWindow() : await application.newPage();
          const errors = [];
          page.on('pageerror', error => errors.push(error.message));
          await page.route('**/*', route => route.abort());
          await page.setContent('<aside id="proj-sp-project-body"></aside><main id="board-host"></main>');
          await page.addStyleTag({ content: fs.readFileSync(new URL('../public/css/styles.css', import.meta.url), 'utf8') +
            '\nbody{display:block}#proj-sp-project-body{width:220px}#board-host{display:flex;flex-direction:column;height:430px;width:700px}' });
          await page.evaluate(() => {
            window.state = {
              activeProjectId: 'p1', projSidebarPanelOpen: true,
              projects: [{ id: 'p1', name: 'First' }, { id: 'p2', name: 'Other' }],
            };
            window.fixtureStreams = [];
            window.EventSource = class {
              constructor() { window.fixtureStreams.push(this); }
              close() {}
            };
            window.fixtureColumns = Object.fromEntries(Object.entries({
              backlog: 40, todo: 30, in_progress: 2, review: 1, done: 4, archived: 5,
            }).map(([column, count]) => [column, Array.from({ length: count }, (_, index) => ({
              id: column + '-' + index, projectId: 'p1', column, title: column + ' item ' + index,
              body: 'Details for this work item. '.repeat(5), priority: 'p1', assignee: index % 2 ? 'human' : 'ai',
            }))]));
            window.fetch = async url => {
              if (url.endsWith('/factory/status')) return new Response('{"enabled":false}');
              if (url.includes('/p2/')) return new Response(JSON.stringify({ columns: { done: [{ id: 'other' }] } }));
              if (window.holdRefresh) await new Promise(resolve => window.finishRefresh = resolve);
              return new Response(JSON.stringify({ columns: fixtureColumns, kanban: {} }));
            };
          });
          await page.addScriptTag({ content: fs.readFileSync(new URL('../public/js/projects.js', import.meta.url), 'utf8') });
          await page.addScriptTag({ content: source });
          await page.evaluate(async () => {
            await _projSpRenderProjectSection(state.projects[0]);
            renderKanbanBoard({ projectId: 'p1' }, document.getElementById('board-host'));
          });
          await page.waitForFunction(() => !_kbState.refreshInFlight && _kbState.items.length > 0);
          const backlog = page.locator('.kb-column[data-col="backlog"] .kb-col-list');
          await backlog.hover();
          await page.mouse.wheel(0, 400);
          await page.waitForTimeout(100);
          const reading = await backlog.evaluate(list => { window.previousBacklog = list; return list.scrollTop; });
          expect(reading).toBeGreaterThan(100);
          await page.evaluate(() => refreshKanbanBoard());
          await page.waitForFunction(() => !_kbState.refreshInFlight);
          expect(await backlog.evaluate(list => list.scrollTop)).toBeCloseTo(reading, 0);
          expect(await backlog.evaluate(list => list === window.previousBacklog)).toBe(true);

          await page.evaluate(() => {
            window.holdRefresh = true;
            fixtureColumns.backlog[0].title = 'Updated backlog title';
            fixtureColumns.done.push({ id: 'done-new', column: 'done', projectId: 'p1', title: 'New completion' });
            refreshKanbanBoard();
          });
          await page.mouse.wheel(0, 250);
          await page.waitForTimeout(100);
          const latestReading = await backlog.evaluate(list => list.scrollTop);
          expect(latestReading).toBeGreaterThan(reading);
          const horizontal = await page.locator('#kb-board-grid').evaluate(grid => {
            grid.scrollLeft = 100;
            return grid.scrollLeft;
          });
          expect(horizontal).toBeGreaterThan(0);
          await page.evaluate(() => { window.holdRefresh = false; window.finishRefresh(); });
          await page.waitForFunction(() => !_kbState.refreshInFlight);
          expect(await backlog.evaluate(list => list.scrollTop)).toBeCloseTo(latestReading, 0);
          expect(await page.locator('#kb-board-grid').evaluate(grid => grid.scrollLeft)).toBeCloseTo(horizontal, 0);
          expect(await page.getByText('Updated backlog title', { exact: true }).count()).toBe(1);
          const tags = page.locator('#proj-sp-board-tags');
          expect(await tags.textContent()).toContain('Ongoing 3');
          expect(await tags.textContent()).toContain('Backlog 40');
          expect(await tags.textContent()).toContain('Completed 5');
          const tagBounds = await tags.evaluate(node => ({ width: node.scrollWidth, available: node.clientWidth }));
          expect(tagBounds.width).toBeLessThanOrEqual(tagBounds.available);
          await page.evaluate(() => kbSetFilter('ai'));
          expect(await tags.textContent()).toContain('Backlog 40');
          await page.evaluate(() => refreshProjectTaskMetrics('p2', { silent: true }));
          expect(await tags.textContent()).toContain('Completed 5');
          await page.evaluate(() => {
            fixtureColumns.backlog = fixtureColumns.backlog.slice(0, 1);
            fixtureColumns.in_progress = [];
            fixtureColumns.review = [];
            refreshKanbanBoard();
          });
          await page.waitForFunction(() => !_kbState.refreshInFlight);
          expect(await backlog.evaluate(list => list.scrollTop)).toBe(0);
          expect(await tags.textContent()).toContain('Ongoing 0');
          expect(await tags.textContent()).toContain('Backlog 1');
          expect(await tags.textContent()).toContain('Completed 5');
          await page.evaluate(() => {
            fixtureColumns.done = [];
            _startProjectTaskMetricsRealtime();
            window._projectTaskMetricsEvents.onmessage({ data: JSON.stringify({ type: 'updated', projectId: 'p1' }) });
          });
          await page.waitForFunction(() => !_projectTaskMetricsInflight.p1);
          expect(await tags.textContent()).toContain('Completed 0');
          expect(errors).toEqual([]);
        } finally { await application.close(); }
      }, 30000);
  });

  it('lists projects without cards and saves only the chosen project limit', async () => {
    window.renderKanbanBoard({ scope: 'global' }, mount);
    await settle();
    expect(mount.innerHTML).toContain('id="kb-concurrency-project"');
    expect(elements['kb-concurrency-project'].innerHTML).toContain('Empty project');
    expect(elements['kb-concurrency'].value).toBe(2);
    window.kbSelectConcurrencyProject('p2');
    expect(elements['kb-concurrency'].value).toBe(5);
    await window.kbSetConcurrency('4');
    expect(fetch).toHaveBeenLastCalledWith('/api/projects/p2', expect.objectContaining({
      method: 'PATCH',
      body: JSON.stringify({ kanban: { concurrency: 4 } }),
    }));
    expect(window._kbState.projectsById.p1.kanban.concurrency).toBe(2);
    expect(elements['kb-concurrency'].value).toBe(4);
    window.refreshKanbanBoard();
    await settle();
    expect(elements['kb-concurrency-project'].value).toBe('p2');
  });

  it('does not apply an old project response or its counts after switching boards', async () => {
    let finish;
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    window.updateProjectTaskMetrics = vi.fn();
    window.renderKanbanBoard({ projectId: 'p1' }, mount);
    fetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      columns: { done: [{ id: 'new', title: 'Current project card' }] },
    }) });
    window.renderKanbanBoard({ projectId: 'p2' }, mount);
    await settle();
    expect(window._kbState.items.map(item => item.id)).toEqual(['new']);
    finish({ ok: true, json: async () => ({
      columns: { backlog: [{ id: 'old', title: 'Old project card' }] },
    }) });
    await settle();
    expect(window._kbState.items.map(item => item.id)).toEqual(['new']);
    expect(window.updateProjectTaskMetrics).toHaveBeenCalledExactlyOnceWith('p2', expect.objectContaining({ done: expect.any(Array) }));
    expect(elements['kb-board-grid'].innerHTML).not.toContain('Old project card');
    expect(window._kbState.refreshInFlight).toBe(false);
  });

  it('rejects invalid limits and restores the server value after save errors', async () => {
    window.renderKanbanBoard({ scope: 'global' }, mount);
    await settle();
    for (const invalid of ['0', '11', '2.5', 'oops']) {
      fetch.mockClear();
      window.kbSetConcurrency(invalid);
      expect(fetch).not.toHaveBeenCalled();
      expect(elements['kb-concurrency'].value).toBe(2);
    }
    fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    await window.kbSetConcurrency('3');
    expect(toast).toHaveBeenLastCalledWith('Update failed: HTTP 500', true);
    expect(elements['kb-concurrency'].value).toBe(2);
  });

  it('disables the global limit when no projects exist', async () => {
    fetch.mockImplementation(async url => ({
      ok: true, json: async () => url === '/api/projects' ? [] : { items: [] },
    }));
    window.renderKanbanBoard({ scope: 'global' }, mount);
    await settle();
    expect(elements['kb-concurrency'].disabled).toBe(true);
    fetch.mockClear();
    window.kbSetConcurrency('4');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows the actual board default rather than the chat model on inherited cards', () => {
    elements['kb-modal-host'] = { innerHTML: '' };
    window._kbState.items = [{ id: 'c1', title: 'Card', model: null, runs: [] }];
    window.openWorkItemModal('p1', 'c1');
    expect(elements['kb-modal-host'].innerHTML).toContain('data-current="mai-code-2"');
  });

  it('keeps the compact Autopilot status in sync and restores it when a toggle fails', async () => {
    elements['kb-autopilot-cb'] = { checked: false };
    elements['kb-autopilot-status'] = { textContent: '' };
    elements['kb-automation-button'] = { classList: { toggle: vi.fn() } };
    fetch.mockResolvedValue({ ok: true, json: async () => ({
      columns: {}, kanban: { autopilot: true, concurrency: 2 },
    }) });
    window.renderKanbanBoard({ projectId: 'p1' }, mount);
    await settle();
    expect(elements['kb-autopilot-status'].textContent).toBe('On');
    expect(elements['kb-autopilot-cb'].checked).toBe(true);
    fetch.mockResolvedValueOnce({ ok: false, status: 500 });
    window.kbToggleAutopilot(false);
    await settle();
    expect(elements['kb-autopilot-status'].textContent).toBe('On');
    expect(elements['kb-autopilot-cb'].checked).toBe(true);
    expect(toast).toHaveBeenLastCalledWith('Autopilot toggle failed: HTTP 500', true);
  });

  it('positions toolbar panels inside a narrow viewport and flips them when space below is limited', () => {
    window.innerWidth = 390;
    window.innerHeight = 400;
    const panel = elements['kb-actions-menu'] = { style: {} };
    window.kbPositionToolbarPanel('kb-actions-menu', {
      getBoundingClientRect: () => ({ right: 378, top: 350, bottom: 382 }),
    });
    expect(panel.style).toMatchObject({ left: '98px', top: 'auto', bottom: '58px', maxHeight: '330px' });
    window.innerWidth = 1280;
    window.innerHeight = 900;
    window.kbPositionToolbarPanel('kb-actions-menu', {
      getBoundingClientRect: () => ({ right: 1200, top: 60, bottom: 92 }),
    });
    expect(panel.style).toMatchObject({ left: '920px', top: '100px', bottom: 'auto' });
  });

  it('reflects native popover dismissal and closes the actions panel before opening Factory', async () => {
    let open = true;
    const trigger = elements['kb-more-button'] = { setAttribute: vi.fn() };
    const panel = elements['kb-actions-menu'] = {
      getAttribute: () => 'kb-more-button', matches: () => open, hidePopover: vi.fn(),
    };
    window.kbToolbarPanelToggled(panel);
    expect(trigger.setAttribute).toHaveBeenLastCalledWith('aria-expanded', 'true');
    open = false;
    window.kbToolbarPanelToggled(panel);
    expect(trigger.setAttribute).toHaveBeenLastCalledWith('aria-expanded', 'false');
    let click;
    elements['kb-factory-open'] = { addEventListener: (_name, handler) => { click = handler; } };
    window.openFactory = vi.fn();
    window.renderKanbanBoard({ projectId: 'p1' }, mount);
    await settle();
    open = true;
    click();
    expect(panel.hidePopover).toHaveBeenCalledOnce();
    expect(window.openFactory).toHaveBeenCalledWith('p1');
    expect(panel.hidePopover.mock.invocationCallOrder[0]).toBeLessThan(window.openFactory.mock.invocationCallOrder[0]);
  });

  it('marks the overflow control when archived work is shown and removes the indicator when hidden', () => {
    elements['kb-more-button'] = { classList: { toggle: vi.fn() }, setAttribute: vi.fn() };
    window.kbToggleArchived(true);
    expect(window._kbState.showArchived).toBe(true);
    expect(elements['kb-more-button'].classList.toggle).toHaveBeenLastCalledWith('has-filter', true);
    expect(elements['kb-more-button'].setAttribute).toHaveBeenLastCalledWith('aria-label', 'More board actions, archived cards shown');
    window.kbToggleArchived(false);
    expect(elements['kb-more-button'].classList.toggle).toHaveBeenLastCalledWith('has-filter', false);
  });

  it('dismisses an open panel with Escape and returns focus to its trigger without intercepting other keys', () => {
    let open = true;
    const trigger = elements['kb-more-button'] = { focus: vi.fn() };
    const panel = elements['kb-actions-menu'] = {
      getAttribute: () => 'kb-more-button', matches: () => open,
      hidePopover: vi.fn(() => { open = false; }),
    };
    keydown({ key: 'Tab' });
    expect(panel.hidePopover).not.toHaveBeenCalled();
    const event = { key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    keydown(event);
    expect(panel.hidePopover).toHaveBeenCalledOnce();
    expect(trigger.focus).toHaveBeenCalledOnce();
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
