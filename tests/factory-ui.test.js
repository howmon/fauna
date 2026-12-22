import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { factoryConfig } from '../lib/factory-policy.js';

it('opens project configuration at Factory settings and preserves graders and daily frequencies on save', async () => {
  const data = {
    config: factoryConfig(), models: [{ id: 'one' }, { id: 'two' }, { id: 'three' }],
    revision: 0, ideas: [], features: [], events: [], usage: { tokens: 0, day: '' },
  };
  let submit, change;
  let selected = ['one', 'three'];
  const fields = [
    { dataset: { setting: 'enabled' }, type: 'checkbox', checked: false },
    { dataset: { setting: 'dailyTokens' }, type: 'number', value: '150000' },
    { dataset: { setting: 'verifyCommand' }, type: 'textarea', value: 'npm test' },
    { dataset: { setting: 'researchHours', number: '' }, type: 'select-one', value: String(24 / 5) },
    { dataset: { setting: 'developmentHours', number: '' }, type: 'select-one', value: String(24 / 7) },
  ];
  const form = {
    addEventListener: (name, handler) => { if (name === 'submit') submit = handler; else if (name === 'change') change = handler; },
    requestSubmit: vi.fn(() => submit({ preventDefault: vi.fn() })),
  };
  const button = { focus: vi.fn(), dataset: { action: 'close' } };
  const enable = { focus: vi.fn() };
  const statusMessage = { textContent: '', setAttribute: vi.fn(), scrollIntoView: vi.fn() };
  let host;
  const document = {
    activeElement: button,
    body: { appendChild: element => { host = element; } },
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    getElementById: id => id === 'factory-message' ? statusMessage : host || null,
    createElement: () => ({
      innerHTML: '', contains: () => false, addEventListener: vi.fn(), remove: () => { host = null; },
      querySelector: selector => selector === 'form' ? form : selector === '[data-setting="enabled"]' ? enable : button,
      querySelectorAll: selector => selector === '[data-setting]' ? fields : selected.map(value => ({ value })),
    }),
  };
  const fetch = vi.fn(async (_url, options) => {
    if (options.method === 'PATCH') {
      Object.assign(data.config, JSON.parse(options.body).config);
      data.revision++;
    }
    return { ok: true, json: async () => structuredClone(data) };
  });
  const context = { window: {}, document, fetch, _projSpSetFactoryEnabled: vi.fn(), _activeProject: () => ({ id: 'p' }) };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/factory.js', import.meta.url), 'utf8'), context);
  vm.runInNewContext(projectsSource.slice(projectsSource.indexOf('function openProjectFactorySettings('),
    projectsSource.indexOf('function _renderSettingsTab(')), context);
  await context.openProjectFactorySettings();
  expect(enable.focus).toHaveBeenCalledOnce();
  expect(context._projSpSetFactoryEnabled).toHaveBeenLastCalledWith('p', false);
  fields[0].checked = true;
  change({ target: fields[0] });
  await vi.waitFor(() => expect(form.requestSubmit).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(context._projSpSetFactoryEnabled).toHaveBeenLastCalledWith('p', true));
  const first = JSON.parse(fetch.mock.calls.find(([, options]) => options.method === 'PATCH')[1].body);
  expect(first).toEqual({ revision: 0, config: {
    enabled: true, dailyTokens: 150000, verifyCommand: 'npm test', gradingModels: ['one', 'three'],
    researchHours: 24 / 5, developmentHours: 24 / 7,
  } });
  selected = ['three'];
  fields[0].checked = false;
  fetch.mockClear();
  await submit({ preventDefault: vi.fn() });
  const second = JSON.parse(fetch.mock.calls.find(([, options]) => options.method === 'PATCH')[1].body);
  expect(second.config.gradingModels).toEqual(['three']);
  expect(second.revision).toBe(1);
  expect(context._projSpSetFactoryEnabled).toHaveBeenLastCalledWith('p', false);
  let resolveRefresh;
  const respond = fetch.getMockImplementation();
  fetch.mockImplementation((url, options) => options.method === 'GET'
    ? new Promise(resolve => { resolveRefresh = resolve; }) : respond(url, options));
  fields[0].checked = true;
  context._projSpSetFactoryEnabled.mockClear();
  const saving = submit({ preventDefault: vi.fn() });
  await vi.waitFor(() => {
    expect(context._projSpSetFactoryEnabled).toHaveBeenLastCalledWith('p', true);
    expect(resolveRefresh).toBeTypeOf('function');
  });
  resolveRefresh({ ok: true, json: async () => structuredClone(data) });
  await saving;
  fetch.mockImplementation(respond);
  await context.window.openFactory('p');
  expect(host.innerHTML).not.toContain('<details class="factory-settings" open>');
  await context.openProjectFactorySettings();
  expect(host.innerHTML).toContain('<details class="factory-settings" open>');
  expect(host.innerHTML).toContain('Generate setup from repository');
  expect(host.innerHTML).toContain('Generated project setup');
  expect(host.innerHTML).toContain('Ideas per research run');
  expect(host.innerHTML).toContain('0 / 150000 · 150000 remaining');
  expect(host.innerHTML).toContain('data-setting="verifyCommand" class="factory-command" spellcheck="false" readonly');
  expect(host.innerHTML).toContain('Connect this project to GitHub in project settings');
  expect(enable.focus).toHaveBeenCalledTimes(2);
  const inlineHost = host;
  await context.window.renderFactory('p', inlineHost);
  expect(inlineHost.innerHTML).toContain('class="factory-dialog factory-inline"');
  expect(inlineHost.innerHTML).not.toContain('kb-modal-backdrop');
  expect(inlineHost.innerHTML).not.toContain('aria-modal="true"');
  context.window.unmountFactory();
  expect(inlineHost.innerHTML).toBe('');
});

const projectsSource = fs.readFileSync(new URL('../public/js/projects.js', import.meta.url), 'utf8');

function assistedSetup() {
  const data = {
    config: factoryConfig({ goals: 'My manual goals', verifyCommand: 'npm test' }), models: [{ id: 'one' }],
    revision: 0, ideas: [], features: [], events: [], usage: { tokens: 0, day: '' },
  };
  const result = {
    model: 'one', revision: 2, rationale: 'Use existing project scripts.', sources: ['package.json'],
    suggestions: { goals: 'Agent goals', exclusions: 'Do not change authentication', setupCommand: 'npm ci', verifyCommand: 'npm run verify' },
  };
  const fields = Object.fromEntries(Object.entries(data.config).map(([key, value]) => [key, {
    dataset: { setting: key }, type: typeof value === 'boolean' ? 'checkbox' : typeof value === 'number' ? 'number' : 'text',
    value: String(value), checked: value === true, focus: vi.fn(),
  }]));
  const panel = { hidden: true, innerHTML: '', scrollIntoView: vi.fn() };
  const message = { textContent: '', setAttribute: vi.fn(), scrollIntoView: vi.fn() };
  const save = { disabled: false };
  const buttons = {};
  const button = action => buttons[action] ||= { dataset: { action }, disabled: false, focus: vi.fn() };
  let submit, click, mounted, selected = ['exclusions', 'setupCommand'];
  const form = { addEventListener: (name, handler) => { if (name === 'submit') submit = handler; }, requestSubmit: vi.fn() };
  const host = {
    innerHTML: '', contains: () => false,
    addEventListener: (_name, handler) => { click = handler; },
    remove: () => { mounted = null; },
    querySelector: selector => {
      if (selector === 'form') return form;
      if (selector === '#factory-setup-model') return { value: 'one' };
      if (selector === '#factory-suggestions') return panel;
      if (selector === '[form="factory-settings"]') return save;
      if (selector === '#factory-suggestion-title') return { focus: vi.fn() };
      const setting = selector.match(/^\[data-setting="([^"]+)"\]$/);
      if (setting) return fields[setting[1]];
      const action = selector.match(/^\[data-action="([^"]+)"\]/)?.[1];
      return button(action || 'close');
    },
    querySelectorAll: selector => selector === '[data-setting]' ? Object.values(fields)
      : selector === '[data-suggestion]:checked' ? selected.map(key => ({ dataset: { suggestion: key } })) : [],
  };
  const document = {
    activeElement: button('close'),
    body: { appendChild: element => { mounted = element; } }, createElement: () => host,
    getElementById: id => id === 'factory-host' ? mounted : id === 'factory-message' ? message : null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  };
  const fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/suggestions')) {
      data.revision = result.revision;
      return { ok: true, json: async () => structuredClone(result) };
    }
    if (options.method === 'PATCH') {
      Object.assign(data.config, JSON.parse(options.body).config);
      data.revision++;
    }
    return { ok: true, json: async () => structuredClone(data) };
  });
  const context = { window: {}, document, fetch, AbortController };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/factory.js', import.meta.url), 'utf8'), context);
  return {
    context, fetch, fields, panel, message, save, result,
    action: action => click({ target: { closest: () => button(action) } }),
    submit: () => submit({ preventDefault: vi.fn() }),
    select: keys => { selected = keys; },
  };
}

describe('agent-assisted Factory setup', () => {
  it('reviews and applies only selected fields without enabling, approving, saving or losing existing edits', async () => {
    const s = assistedSetup();
    await s.context.window.openFactory('p', { settings: true });
    await s.action('suggest-settings');
    expect(s.fields.exclusions.value).toBe('');
    expect(s.fields.goals.value).toBe('My manual goals');
    expect(s.panel.innerHTML).toContain('data-suggestion="goals"><span>');
    expect(s.panel.innerHTML).toContain('data-suggestion="exclusions" checked');
    await s.action('apply-suggestions');
    expect(s.fields.exclusions.value).toBe('Do not change authentication');
    expect(s.fields.setupCommand.value).toBe('npm ci');
    expect(s.fields.verifyCommand.value).toBe('npm test');
    expect(s.fields.goals.value).toBe('My manual goals');
    expect(s.fields.enabled.checked).toBe(false);
    expect(s.fields.allowScripts.checked).toBe(false);
    expect(s.fields.allowPush.checked).toBe(false);
    expect(s.fetch.mock.calls.some(([, options]) => options.method === 'PATCH')).toBe(false);
    await s.submit();
    const patch = JSON.parse(s.fetch.mock.calls.find(([, options]) => options.method === 'PATCH')[1].body);
    expect(patch.revision).toBe(2);
    expect(patch.config).toMatchObject({ goals: 'My manual goals', setupCommand: 'npm ci', enabled: false, allowScripts: false });
  });

  it('does not partially apply suggestions when a selected field was edited after review', async () => {
    const s = assistedSetup();
    await s.context.window.openFactory('p');
    await s.action('suggest-settings');
    s.fields.exclusions.value = 'Newer user edit';
    await s.action('apply-suggestions');
    expect(s.fields.setupCommand.value).toBe('');
    expect(s.fields.exclusions.value).toBe('Newer user edit');
    expect(s.message.textContent).toContain('changed after review');
    s.select(['setupCommand']);
    await s.action('apply-suggestions');
    expect(s.fields.setupCommand.value).toBe('npm ci');
  });

  it('surfaces provider errors and keeps unsaved settings saveable after token accounting changed the revision', async () => {
    const s = assistedSetup();
    await s.context.window.openFactory('p');
    s.fetch.mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ error: 'Provider offline', revision: 1 }) });
    await s.action('suggest-settings');
    expect(s.message.textContent).toBe('Provider offline');
    expect(s.save.disabled).toBe(false);
    expect(s.fields.goals.value).toBe('My manual goals');
    await s.submit();
    const patch = JSON.parse(s.fetch.mock.calls.find(([, options]) => options.method === 'PATCH')[1].body);
    expect(patch.revision).toBe(1);
  });

  it('cancels on close and ignores a late result after another project was opened', async () => {
    const s = assistedSetup();
    await s.context.window.openFactory('p');
    let resolveSuggestion;
    s.fetch.mockImplementationOnce(() => new Promise(resolve => { resolveSuggestion = resolve; }));
    const pending = s.action('suggest-settings');
    expect(s.save.disabled).toBe(true);
    const signal = s.fetch.mock.calls.at(-1)[1].signal;
    await s.action('close');
    expect(signal.aborted).toBe(true);
    await s.context.window.openFactory('other');
    resolveSuggestion({ ok: true, json: async () => structuredClone(s.result) });
    await pending;
    expect(s.fields.exclusions.value).toBe('');
    expect(s.panel.innerHTML).not.toContain('Review agent suggestions');
  });
});

it('downloads the complete retained Factory activity log as JSON', async () => {
  const data = {
    config: factoryConfig(), models: [], revision: 7, ideas: [], features: [], usage: { tokens: 0, day: '' },
    events: [
      { id: 'evt-old', at: 1, type: 'factory.enabled' },
      { id: 'evt-new', at: 2, type: 'research.completed', ideaId: 'idea-1' },
    ],
  };
  let clickHandler;
  const button = { dataset: { action: 'download-log' }, disabled: false, focus: vi.fn() };
  const form = { addEventListener: vi.fn() };
  const host = {
    innerHTML: '', contains: () => false,
    addEventListener: (_name, handler) => { clickHandler = handler; }, remove: vi.fn(),
    querySelector: selector => selector === 'form' ? form : button,
    querySelectorAll: () => [],
  };
  const link = { click: vi.fn() };
  const body = { appendChild: vi.fn(), removeChild: vi.fn() };
  const status = { textContent: '', setAttribute: vi.fn() };
  const createObjectURL = vi.fn(() => 'blob:factory-log');
  const revokeObjectURL = vi.fn();
  const context = {
    window: {}, Blob, URL: { createObjectURL, revokeObjectURL }, setTimeout: callback => callback(),
    document: {
      activeElement: button, body, createElement: tag => tag === 'a' ? link : host,
      getElementById: id => id === 'factory-message' ? status : null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    },
    fetch: vi.fn(async () => ({ ok: true, json: async () => structuredClone(data) })),
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/factory.js', import.meta.url), 'utf8'), context);
  await context.window.openFactory('Project / Alpha');
  await clickHandler({ target: { closest: () => button } });
  const exported = JSON.parse(await createObjectURL.mock.calls[0][0].text());
  expect(exported).toMatchObject({
    format: 'fauna.factory-log.v1', projectId: 'Project / Alpha', revision: 7, events: data.events,
  });
  expect(link.download).toMatch(/^fauna-factory-Project-Alpha-.*\.json$/);
  expect(link.click).toHaveBeenCalledOnce();
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:factory-log');
  expect(button.disabled).toBe(false);
  expect(status.textContent).toBe('Factory log downloaded.');
});

it('refreshes Factory activity from project-scoped realtime events and closes the stream on unmount', async () => {
  const data = {
    config: factoryConfig(), models: [], revision: 1, ideas: [], features: [], usage: { tokens: 0, day: '' },
    events: [{ id: 'evt-1', at: 1, type: 'research.started' }],
  };
  let source;
  class EventSource {
    constructor(url) { this.url = url; this.close = vi.fn(); source = this; }
  }
  const button = { dataset: { action: 'refresh' }, focus: vi.fn() };
  const form = { addEventListener: vi.fn() };
  const host = {
    innerHTML: '', contains: () => false, classList: { add: vi.fn(), remove: vi.fn() },
    addEventListener: vi.fn(), removeEventListener: vi.fn(), remove: vi.fn(),
    querySelector: selector => selector === 'form' ? form : button, querySelectorAll: () => [],
  };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => structuredClone(data) }));
  const context = {
    window: { EventSource, faunaStreamUrl: path => 'http://stream.test' + path }, EventSource,
    document: {
      activeElement: button, body: {}, getElementById: () => null,
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    },
    fetch, setTimeout, clearTimeout,
  };
  vm.runInNewContext(fs.readFileSync(new URL('../public/js/factory.js', import.meta.url), 'utf8'), context);
  await context.window.renderFactory('project-1', host);
  expect(source.url).toBe('http://stream.test/api/board/stream');
  source.onmessage({ data: JSON.stringify({ type: 'factory.updated', projectId: 'other', revision: 2 }) });
  await new Promise(resolve => setTimeout(resolve, 150));
  expect(fetch).toHaveBeenCalledTimes(1);
  data.revision = 2;
  data.events.push({ id: 'evt-2', at: 2, type: 'idea.created' });
  source.onmessage({ data: JSON.stringify({ type: 'factory.updated', projectId: 'project-1', revision: 2 }) });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(host.innerHTML).toContain('idea.created');
  context.window.unmountFactory();
  expect(source.close).toHaveBeenCalledOnce();
});

function sidebar() {
  let entry;
  const body = {
    set innerHTML(value) {
      this.markup = value;
      entry = { hidden: true, addEventListener: (_name, handler) => { entry.click = handler; } };
    },
  };
  const context = {
    state: { activeProjectId: 'p', projSidebarPanelOpen: true },
    document: { getElementById: id => id === 'proj-sp-project-body' ? body : id === 'proj-sp-factory' ? entry : null },
    window: { openProjHubInline: vi.fn() }, AbortController, console: { warn: vi.fn() },
    _projEsc: value => String(value), _getProjectTaskMetrics: () => null,
    fetch: vi.fn(async () => ({ ok: true, json: async () => ({ enabled: true }) })),
  };
  vm.createContext(context);
  vm.runInContext(projectsSource.slice(projectsSource.indexOf('var _projSpFactoryRequest ='),
    projectsSource.indexOf('var _PROJ_SP_CHAT_MIN =')), context);
  return { context, get entry() { return entry; } };
}

describe('Factory project sidebar', () => {
  it('mounts Factory into the project hub body', () => {
    const body = { innerHTML: 'old' };
    const renderFactory = vi.fn();
    const context = {
      state: { projectHubTab: 'factory' },
      document: { getElementById: id => id === 'project-hub-body' ? body : null },
      window: { renderFactory },
    };
    vm.createContext(context);
    vm.runInContext(projectsSource.slice(projectsSource.indexOf('function _renderProjectHubBody('),
      projectsSource.indexOf('// ── Files Tab')), context);
    context._renderProjectHubBody({ id: 'p' });
    expect(body.innerHTML).toBe('');
    expect(renderFactory).toHaveBeenCalledWith('p', body);
  });

  it.each([true, false])('only shows enabled projects (enabled=%s) and opens the right panel', async enabled => {
    const s = sidebar();
    s.context.fetch.mockResolvedValue({ ok: true, json: async () => ({ enabled }) });
    await s.context._projSpRenderProjectSection({ id: 'p' });
    expect(s.context.fetch.mock.calls[0][0]).toBe('/api/projects/p/factory/status');
    expect(s.entry.hidden).toBe(!enabled);
    if (enabled) {
      s.entry.click();
      expect(s.context.window.openProjHubInline).toHaveBeenCalledWith('factory');
    }
  });

  it('ignores stale requests after switching projects and binds the shortcut to the new project', async () => {
    const s = sidebar();
    let resolveOld;
    s.context.fetch.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    const old = s.context._projSpRenderProjectSection({ id: 'p' });
    s.context.state.activeProjectId = 'other';
    s.context.fetch.mockResolvedValue({ ok: true, json: async () => ({ enabled: false }) });
    await s.context._projSpRenderProjectSection({ id: 'other' });
    expect(s.context.fetch.mock.calls[0][1].signal.aborted).toBe(true);
    resolveOld({ ok: true, json: async () => ({ enabled: true }) });
    await old;
    expect(s.entry.hidden).toBe(true);
    s.context._projSpSetFactoryEnabled('p', true);
    expect(s.entry.hidden).toBe(true);
    s.context._projSpSetFactoryEnabled('other', true);
    s.entry.click();
    expect(s.context.window.openProjHubInline).toHaveBeenCalledWith('factory');
  });

  it('updates immediately on configuration changes without letting an older response undo them', async () => {
    const s = sidebar();
    let resolveStatus;
    s.context.fetch.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
    const pending = s.context._projSpRenderProjectSection({ id: 'p' });
    s.context._projSpSetFactoryEnabled('p', true);
    expect(s.entry.hidden).toBe(false);
    resolveStatus({ ok: true, json: async () => ({ enabled: false }) });
    await pending;
    expect(s.entry.hidden).toBe(false);
    s.context._projSpSetFactoryEnabled('p', false);
    expect(s.entry.hidden).toBe(true);
  });

  it('keeps unavailable status hidden and reports errors rather than treating them as disabled', async () => {
    const s = sidebar();
    s.context.fetch.mockResolvedValue({ ok: false, status: 503 });
    await s.context._projSpRenderProjectSection({ id: 'p' });
    expect(s.entry.hidden).toBe(true);
    expect(s.context.console.warn).toHaveBeenCalledWith('[projects] Factory availability failed:', 'HTTP 503');
  });

  it('refreshes project navigation when the active project changes', async () => {
    const s = sidebar();
    const c = s.context;
    const project = { id: 'other' };
    Object.assign(c, {
      _projFileSearchState: {}, _refreshProject: vi.fn(), localStorage: { setItem: vi.fn() },
      _activeProject: () => project,
    });
    for (const name of ['renderProjectSwitcher', 'renderProjectSidebarList', 'renderProjectContextBar',
      'updateProjectIndicator', '_projSpRenderConvs', '_projSpLoadTree']) c[name] = vi.fn();
    c._projSpRenderProjectSection = vi.fn();
    vm.runInContext(projectsSource.slice(projectsSource.indexOf('var _projectVisits ='),
      projectsSource.indexOf('function _projectActivityTime(')), c);
    c.fetch.mockResolvedValue({ ok: true });
    vm.runInContext(projectsSource.slice(projectsSource.indexOf('async function setActiveProject('),
      projectsSource.indexOf('function clearActiveProject(')), c);
    await c.setActiveProject('other', { navigate: false });
    expect(c._projSpRenderProjectSection).toHaveBeenCalledWith(project);
  });
});
