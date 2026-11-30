import fs from 'node:fs';
import vm from 'node:vm';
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
      'kb-board-grid': { innerHTML: '' },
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
