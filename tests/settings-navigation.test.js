import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const index = read('public/index.html');
const artifacts = read('public/js/artifacts.js');
const ui = read('public/js/ui.js');
const store = read('public/js/agent-store.js');
const runs = read('public/js/runs.js');
const projects = read('public/js/projects.js');
const features = read('public/js/features.js');

describe('Project navigation', () => {
  function setup() {
    const records = Array.from({ length: 12 }, (_, i) => ({
      id: `p${i}`, name: `p${i}`, lastActiveAt: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
    }));
    const sidebar = {}, list = {};
    const elements = { 'proj-sidebar-list': sidebar, 'all-projects-page': { style: {} }, 'all-projects-list-body': list };
    const context = {
      state: { projects: structuredClone(records), conversations: [] },
      document: { getElementById: id => elements[id], addEventListener: vi.fn() },
      window: { addEventListener: vi.fn() }, localStorage: { getItem: vi.fn(), setItem: vi.fn() },
      fetch: vi.fn(async url => ({ ok: true, json: async () => structuredClone(records.find(p => url === '/api/projects/' + p.id)) })),
      console,
    };
    vm.runInNewContext(projects, context);
    context.getProjectTaskAnalyticsInlineHtml = () => '';
    return {
      context, records,
      activate: id => context.setActiveProject(id, { navigate: false }),
      sidebar: () => [...sidebar.innerHTML.matchAll(/data-proj-id="([^"]+)"/g)].map(match => match[1]),
      all: () => [...list.innerHTML.matchAll(/class="all-proj-name-text">([^<]+)/g)].map(match => match[1]),
    };
  }

  it('keeps recently activated projects above the eight-project cutoff in both lists', async () => {
    const ui = setup();
    await ui.activate('p0');
    await ui.activate('p1');
    await ui.activate('p2');
    expect(ui.sidebar()).toEqual(['p2', 'p1', 'p0', 'p11', 'p10', 'p9', 'p8', 'p7']);
    expect(ui.all().slice(0, 8)).toEqual(ui.sidebar());
  });

  it('pins delayed file context saves and every file in an upload batch to the original source', async () => {
    const { context } = setup();
    context.state.activeProjectId = 'p1';
    context._showToast = vi.fn();
    context._treeRender = vi.fn();
    context._refreshProject = vi.fn();
    context.fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ content: 'A' }) }));
    const tree = { srcId: 'src1', dirCache: {} };
    const save = context.saveFileAsContext('src1', 'note.txt');
    const upload = context._treeUploadFlatFiles(tree, '', ['a', 'b'].map(name => ({
      name, arrayBuffer: async () => new ArrayBuffer(1),
    })), false);
    context.state.activeProjectId = 'p2';
    tree.srcId = 'src2';
    await Promise.all([save, upload]);
    expect(context.fetch.mock.calls.map(([url]) => url).sort()).toEqual([
      '/api/projects/p1/contexts', '/api/projects/p1/sources/src1/file?path=note.txt',
      '/api/projects/p1/sources/src1/upload?path=a', '/api/projects/p1/sources/src1/upload?path=b',
    ]);
    expect(context._treeRender).not.toHaveBeenCalled();
  });

  it('does not apply a pending delete confirmation to a replacement tree', async () => {
    const { context } = setup();
    context.state.activeProjectId = 'p1';
    context._projConfirm = async () => true;
    context._showToast = vi.fn();
    const tree = { srcId: 'same', dirCache: {} };
    const deletion = context._treeDeleteEntry(tree, 'note.txt', false);
    context.state.activeProjectId = 'p2';
    await deletion;
    expect(context.fetch).not.toHaveBeenCalled();
    expect(context._showToast).toHaveBeenCalledWith(expect.stringContaining('Source changed'), true);
  });

  it('rejects stale project moves and clears prior workspace state on a valid move', async () => {
    const { context } = setup();
    const owner = { id: 'a', projectId: 'p1', _execution: {}, _workspace: {} };
    context.getConv = id => id === 'a' ? owner : { id };
    context._convCwd = { a: '/A', b: '/B' };
    context._showToast = context._updateMoveToProjectBtn = vi.fn();
    const overlay = { moveConvId: 'a', remove() {} };
    context.state.currentId = 'b';
    await context._linkConvToProject(null, overlay);
    expect(owner.projectId).toBe('p1');
    expect(context._showToast).toHaveBeenCalledWith(expect.stringContaining('cancelled'), true);
    context.state.currentId = 'a';
    await context._linkConvToProject(null, overlay);
    expect(owner).toEqual({ id: 'a' });
    expect(context._convCwd).toEqual({ b: '/B' });
  });

  it('keeps terminal input and recall history local to the selected session', () => {
    const { context } = setup();
    context._termSessions = ['p1', 'p2'].map(id => ({ id, projectId: id, termId: id, history: [], historyIndex: -1 }));
    context._termWriteToSession = vi.fn();
    context._termSendToSession = vi.fn();
    context.state.activeProjectId = context._termActiveId = 'p1';
    const target = { value: 'echo first' };
    context._termKeydown({ key: 'Enter', target });
    context.state.activeProjectId = context._termActiveId = 'p2';
    context._termKeydown({ key: 'ArrowUp', target, preventDefault() {} });
    expect(target.value).toBe('');
    context._termActiveId = 'p1';
    context._termKeydown({ key: 'Enter', target });
    expect(context._termSendToSession).toHaveBeenCalledExactlyOnceWith(context._termSessions[0], 'p1', 'echo first\n');
  });

  it('ranks recent chat activity alongside ISO and numeric project timestamps', () => {
    const ui = setup();
    ui.context.state.projects[1].lastActiveAt = Date.UTC(2025, 1, 1);
    ui.context.state.conversations.push({ projectId: 'p0', updatedAt: Date.UTC(2025, 2, 1) });
    ui.context.renderProjectSidebarList();
    ui.context._renderAllProjectsPage();
    expect(ui.sidebar().slice(0, 3)).toEqual(['p0', 'p1', 'p11']);
    expect(ui.all().slice(0, 8)).toEqual(ui.sidebar());
  });

  it('preserves a restored project and click order when refreshes finish out of order', async () => {
    const ui = setup();
    ui.context.state.activeProjectId = 'p0';
    const { promise, resolve } = Promise.withResolvers();
    ui.context.fetch.mockImplementationOnce(async () => ({ ok: true }))
      .mockImplementationOnce(() => promise);
    const first = ui.activate('p1');
    await ui.activate('p2');
    resolve({ ok: true, json: async () => ui.records[1] });
    await first;
    await ui.activate('p3');
    expect(ui.sidebar().slice(0, 4)).toEqual(['p3', 'p2', 'p1', 'p0']);
    expect(ui.all().slice(0, 8)).toEqual(ui.sidebar());
  });
});

describe('Telegram Settings token field', () => {
  function telegramSettings(data) {
    const nodes = new Map([
      'telegram-status', 'telegram-enabled', 'telegram-users', 'telegram-shell', 'telegram-browser',
      'telegram-token', 'telegram-token-toggle', 'telegram-token-help', 'telegram-management', 'telegram-files', 'telegram-inherit-conversation', 'telegram-save', 'telegram-disable',
    ].map(id => [id, { value: '', type: 'password', setAttribute: vi.fn() }]));
    const context = {
      document: { getElementById: id => nodes.get(id) },
      fetch: vi.fn(async () => ({ ok: true, json: async () => ({
        enabled: false, allowedUserIds: [], permissions: {}, encryptedStorage: true, ...data,
      }) })),
    };
    vm.runInNewContext(ui.slice(ui.indexOf('function updateTelegramPermissionMode()'), ui.indexOf('async function loadSettingsState()')), context);
    return { context, nodes };
  }

  it('asks for a BotFather token on first setup instead of claiming one is saved', async () => {
    const { context, nodes } = telegramSettings({});
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-token').disabled).toBe(false);
    expect(nodes.get('telegram-token').placeholder).toBe('Paste the bot token from @BotFather');
    expect(nodes.get('telegram-token-help').textContent).toContain('/newbot');
    expect(nodes.get('telegram-status').textContent).toContain('No bot token saved yet');
  });
  it('requires a desktop opt-in, saves shared mode and preserves the separate grant switches', async () => {
    const { context, nodes } = telegramSettings({ permissions: { shell: false, browser: true } });
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-inherit-conversation').checked).toBe(false);
    expect(nodes.get('telegram-shell').disabled).toBe(false);
    nodes.get('telegram-inherit-conversation').checked = true;
    context.updateTelegramPermissionMode();
    expect(nodes.get('telegram-shell').disabled).toBe(true);
    expect(nodes.get('telegram-browser').disabled).toBe(true);
    await context.saveTelegramSettings();
    const options = context.fetch.mock.calls.find(([, options]) => options?.method === 'PUT')[1];
    expect(JSON.parse(options.body).permissions).toMatchObject({ inheritConversation: true, shell: false, browser: true });
  });
  it('disables the saved bridge without submitting unsaved token or permission edits', async () => {
    const { context, nodes } = telegramSettings({ enabled: true });
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-disable').disabled).toBe(false);
    nodes.get('telegram-token').value = 'unsaved token input';
    nodes.get('telegram-files').checked = true;
    context.fetch.mockImplementation(async () => ({ ok: true, json: async () => ({
      enabled: false, running: false, allowedUserIds: ['7'], permissions: {}, encryptedStorage: true, credentialId: 'cred-test',
    }) }));
    await context.disableTelegram();
    const call = context.fetch.mock.calls.find(([url]) => url === '/api/telegram/disable');
    expect(call[1]).toEqual({ method: 'POST' });
    expect(nodes.get('telegram-enabled').checked).toBe(false);
    expect(nodes.get('telegram-disable').disabled).toBe(true);
    expect(nodes.get('telegram-save').disabled).toBe(false);
    expect(nodes.get('telegram-status').textContent).toContain('Desktop tasks continue');
  });
  it('reports disable errors and leaves the action available to retry', async () => {
    const { context, nodes } = telegramSettings({ enabled: true });
    await context.loadTelegramSettings();
    context.fetch.mockResolvedValue({ ok: false, json: async () => ({ error: 'Settings are being updated' }) });
    await context.disableTelegram();
    expect(nodes.get('telegram-status').textContent).toContain('Unable to disable Telegram: Settings are being updated');
    expect(nodes.get('telegram-disable').disabled).toBe(false);
    expect(nodes.get('telegram-save').disabled).toBe(false);
  });

  it('explains that a saved token can be kept and lets users inspect only their new input', async () => {
    const { context, nodes } = telegramSettings({ credentialId: 'cred-test' });
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-token-help').textContent).toContain('Leave this field blank to keep it');
    expect(nodes.get('telegram-token').value).toBe('');
    nodes.get('telegram-token').value = '123:fake_test_only';
    context.toggleTelegramTokenVisibility();
    expect(nodes.get('telegram-token').type).toBe('text');
    expect(nodes.get('telegram-token-toggle').setAttribute).toHaveBeenLastCalledWith('aria-label', 'Hide bot token');
    context.toggleTelegramTokenVisibility();
    expect(nodes.get('telegram-token').type).toBe('password');
  });

  it.each([{ environmentToken: true }, { encryptedStorage: false }])('disables ineffective token entry for %j', async data => {
    const { context, nodes } = telegramSettings(data);
    nodes.get('telegram-token').value = '123:fake_test_only';
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-token').disabled).toBe(true);
    expect(nodes.get('telegram-token-toggle').disabled).toBe(true);
    expect(nodes.get('telegram-token').value).toBe('');
    expect(nodes.get('telegram-token-help').textContent).toContain('FAUNA_TELEGRAM_BOT_TOKEN');
  });
  it('requires a separate explicit desktop checkbox for unattended management and saves the grant', async () => {
    const { context, nodes } = telegramSettings({});
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-management').checked).toBe(false);
    nodes.get('telegram-management').checked = true;
    await context.saveTelegramSettings();
    const options = context.fetch.mock.calls.find(([, options]) => options?.method === 'PUT')[1];
    expect(JSON.parse(options.body).permissions.management).toBe(true);
    expect(index).toContain('without per-action approval');
    expect(index).toContain('aria-describedby="telegram-management-help"');
  });
  it('keeps file delivery off until its separate desktop checkbox is enabled', async () => {
    const { context, nodes } = telegramSettings({});
    await context.loadTelegramSettings();
    expect(nodes.get('telegram-files').checked).toBe(false);
    nodes.get('telegram-files').checked = true;
    await context.saveTelegramSettings();
    const options = context.fetch.mock.calls.find(([, options]) => options?.method === 'PUT')[1];
    expect(JSON.parse(options.body).permissions).toMatchObject({ files: true, management: false, shell: false });
  });
});

function node(id, page) {
  const classes = new Set();
  return {
    id, dataset: { page }, style: {}, children: [],
    classList: {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, active) {
        if (active) classes.add(name);
        else classes.delete(name);
      },
    },
    addEventListener: vi.fn(),
    setAttribute: vi.fn(),
    appendChild(child) {
      if (child.parentNode) child.parentNode.children = child.parentNode.children.filter(item => item !== child);
      child.parentNode = this;
      this.children.push(child);
    },
  };
}

function runtime() {
  const nodes = new Map([
    'settings-panel', 'settings-content-col', 'settings-scroll', 'app-page', 'app-page-body', 'topbar-title', 'agent-store-panel',
  ].map(id => [id, node(id)]));
  const pages = ['general', 'plugins', 'mcp', 'developer'].map(page => node('page-' + page, page));
  const buttons = pages.map(page => node('button-' + page.dataset.page, page.dataset.page));
  const developerTabs = ['runs', 'dev-servers', 'health'].map(tab => {
    const button = node('tab-' + tab);
    button.dataset.developerTab = tab;
    button.classList.toggle('active', tab === 'dev-servers');
    return button;
  });
  const developerPanels = developerTabs.map(button => {
    const panel = node('developer-' + button.dataset.developerTab);
    panel.dataset.developerPanel = button.dataset.developerTab;
    panel.hidden = button.dataset.developerTab !== 'dev-servers';
    nodes.set(panel.id, panel);
    return panel;
  });
  pages.forEach(page => nodes.get('settings-content-col').appendChild(page));
  pages[1].appendChild(nodes.get('agent-store-panel'));
  nodes.get('settings-panel').appendChild(nodes.get('settings-content-col'));
  const context = {
    window: {}, settingsOpen: false,
    document: {
      getElementById: id => nodes.get(id),
      querySelector(selector) {
        if (selector === '#settings-content-col .settings-scroll') return nodes.get('settings-scroll');
        if (selector === '#settings-panel [data-developer-tab].active') return developerTabs.find(tab => tab.classList.contains('active'));
        const collection = selector.includes('.settings-page[') ? pages : buttons;
        return collection.find(item => selector.includes('data-page="' + item.dataset.page + '"'));
      },
      querySelectorAll(selector) {
        if (selector.endsWith('.settings-page')) return pages;
        if (selector.endsWith('[data-developer-tab]')) return developerTabs;
        if (selector.endsWith('[data-developer-panel]')) return developerPanels;
        return buttons;
      },
    },
    setAppRailActive: vi.fn(),
    loadSettingsState: vi.fn(),
    renderRailFeaturesPage: vi.fn(),
    renderPresetPicker: vi.fn(),
    renderBackgroundModeToggle: vi.fn(),
    renderFontPicker: vi.fn(),
    renderChromaSlider: vi.fn(),
    setInterval: vi.fn(setInterval),
    clearInterval: vi.fn(clearInterval),
    mcpMgr: { load: vi.fn() },
    mcpBuiltinInit: vi.fn(() => { context.window._mcpBuiltinInterval = 17; }),
    storeState: { open: false, view: 'browse', browseTab: 'store' },
    renderStorePanel: vi.fn(),
    loadStoreCategories: vi.fn(),
    searchStoreAgents: vi.fn(),
    loadUnreadCount: vi.fn(),
    refreshStoreAccount: vi.fn(),
    checkStoreSSOSection: vi.fn(),
    closeTasksPanelPage: vi.fn(),
    closeBoardPanelPage: vi.fn(),
    renderRunsPage: vi.fn(),
    renderHealthPage: vi.fn(),
    renderDevServersPage: vi.fn(),
    _renderDevServersList: vi.fn(),
    _hookSettingsPageLoad: vi.fn(),
  };
  context._openAppPage = vi.fn((page, title) => {
    context.window.__faunaCurrentPage = page;
    nodes.get('app-page').dataset.page = page;
    nodes.get('app-page').style.display = 'block';
    nodes.get('topbar-title').textContent = title;
    return nodes.get('app-page-body');
  });
  context.window = context;
  vm.createContext(context);
  vm.runInContext(index.slice(index.indexOf('  function openMcpServersPage()'), index.indexOf('  function mcpBuiltinInit()')), context);
  vm.runInContext(artifacts.slice(artifacts.indexOf('function openPluginsPage('), artifacts.indexOf('function openHealthPage()')), context);
  vm.runInContext(artifacts.slice(artifacts.indexOf('function openHealthPage()'), artifacts.indexOf('async function renderHealthPage()')), context);
  vm.runInContext(artifacts.slice(artifacts.indexOf('function _closeReusableAppPages('), artifacts.indexOf('function _parkReusableAppPanels()')), context);
  vm.runInContext(ui.slice(ui.indexOf('function closeSettingsPanelPage()'), ui.indexOf('window.closeSettingsPanelPage =')), context);
  vm.runInContext(store.slice(store.indexOf('function openAgentStore()'), store.indexOf('function closeAgentStore()')), context);
  vm.runInContext(runs.slice(0, runs.indexOf('async function renderRunsPage(')), context);
  vm.runInContext(projects.match(/function openPortsDashboard\(\) \{[\s\S]*?\n\}/)[0], context);
  vm.runInContext(projects.match(/function _applyDevServerSnapshot\(servers\) \{[\s\S]*?\n\}/)[0], context);
  return { context, nodes, pages, buttons, developerTabs, developerPanels };
}

describe('Settings integration navigation', () => {
  it('opens the unpacked extension saved from Browser use and preserves it on cancellation', async () => {
    const script = read('public/js/figma.js');
    const result = {};
    const button = { innerHTML: 'Download Extension' };
    const downloadDir = '/tmp/X & Y/fauna-browser-extension';
    const reply = data => ({ ok: true, json: async () => data });
    const fetch = vi.fn()
      .mockResolvedValueOnce(reply({ ok: true, downloadDir }))
      .mockResolvedValueOnce(reply({ cancelled: true }))
      .mockResolvedValueOnce(reply({ ok: true }))
      .mockResolvedValueOnce(reply({ ok: false, error: 'Folder not writable' }));
    const context = { fetch, showToast: vi.fn(), document: {
      getElementById: id => id === 'browser-ext-settings-result' ? result : null,
    } };
    vm.runInNewContext(script.slice(script.indexOf('var downloadedExtDir'), script.indexOf('function toggleSetupInstructions')), context);
    const pending = context.downloadBrowserExt(button);
    expect(button.disabled).toBe(true);
    await pending;
    expect(fetch).toHaveBeenCalledWith('/api/browser-ext/download', { method: 'POST' });
    await context.downloadBrowserExt(button);
    expect(result.textContent).toContain(downloadDir);
    await context._openExtInstallDir();
    expect(fetch).toHaveBeenCalledWith('/api/open-folder', expect.objectContaining({
      body: JSON.stringify({ folderPath: downloadDir }),
    }));
    await context.downloadBrowserExt(button);
    expect(result.textContent).toBe('Folder not writable');
    expect(button).toMatchObject({ disabled: false, innerHTML: 'Download Extension' });
  });

  it('initializes appearance and feature controls when opening or returning to General', () => {
    const { context, pages, buttons } = runtime();
    const renderers = [
      context.renderRailFeaturesPage, context.renderPresetPicker, context.renderBackgroundModeToggle,
      context.renderFontPicker, context.renderChromaSlider,
    ];
    context.openSettingsPage('general');
    renderers.forEach(render => expect(render).toHaveBeenCalledOnce());
    expect(pages[0].classList.contains('active')).toBe(true);
    expect(buttons[0].classList.contains('active')).toBe(true);
    context.switchSettingsPage('plugins', buttons[1]);
    context.switchSettingsPage('general', buttons[0]);
    renderers.forEach(render => expect(render).toHaveBeenCalledTimes(2));
  });

  it('opens MCP in Settings and stops status polling when changing settings pages', () => {
    const { context, nodes, pages, buttons } = runtime();
    nodes.get('settings-scroll').scrollTop = 250;
    context.openMcpServersPage();
    expect(nodes.get('settings-scroll').scrollTop).toBe(0);
    expect(context._openAppPage).toHaveBeenCalledWith('settings', 'Settings');
    expect(nodes.get('settings-panel').parentNode.id).toBe('app-page-body');
    expect(pages[2].parentNode.id).toBe('settings-content-col');
    expect(pages[2].classList.contains('active')).toBe(true);
    expect(buttons[2].classList.contains('active')).toBe(true);
    expect(context.setAppRailActive).toHaveBeenLastCalledWith('settings');
    expect(context.mcpMgr.load).toHaveBeenCalledOnce();
    expect(context.mcpBuiltinInit).toHaveBeenCalledOnce();
    context.switchSettingsPage('general', buttons[0]);
    expect(context.clearInterval).toHaveBeenCalledWith(17);
    expect(context.window._mcpBuiltinInterval).toBeNull();
    expect(pages[2].classList.contains('active')).toBe(false);
    expect(pages[0].classList.contains('active')).toBe(true);
  });

  it('keeps Agents and the Agent Store mounted in Settings for existing entry points', () => {
    const { context, nodes, pages, buttons } = runtime();
    nodes.get('settings-scroll').scrollTop = 250;
    const panel = context.openPluginsPage();
    expect(nodes.get('settings-scroll').scrollTop).toBe(0);
    expect(panel).toBe(nodes.get('agent-store-panel'));
    expect(panel.parentNode).toBe(pages[1]);
    expect(context._openAppPage).toHaveBeenCalledWith('settings', 'Settings');
    expect(pages[1].classList.contains('active')).toBe(true);
    expect(buttons[1].classList.contains('active')).toBe(true);
    expect(nodes.get('settings-content-col').classList.contains('plugins-active')).toBe(true);
    expect(context.renderStorePanel).toHaveBeenCalledOnce();
    expect(context.storeState.open).toBe(true);
    context.renderStorePanel.mockClear();
    context.openAgentStore();
    expect(context.renderStorePanel).toHaveBeenCalledOnce();
    expect(context.storeState.browseTab).toBe('myagents');
    expect(panel.parentNode).toBe(pages[1]);
    context.switchSettingsPage('general', buttons[0]);
    expect(context.storeState.open).toBe(false);
    expect(nodes.get('settings-content-col').classList.contains('plugins-active')).toBe(false);
  });

  it('cleans up MCP polling and Agent Store visibility when leaving Settings', () => {
    const { context, nodes } = runtime();
    context.openMcpServersPage();
    context._closeReusableAppPages('home');
    expect(context.clearInterval).toHaveBeenCalledWith(17);
    expect(context.window._mcpBuiltinInterval).toBeNull();
    expect(context.settingsOpen).toBe(false);
    expect(nodes.get('settings-panel').classList.contains('open')).toBe(false);
    context.openPluginsPage();
    expect(context.storeState.open).toBe(true);
    context._closeReusableAppPages('conversations');
    expect(context.storeState.open).toBe(false);
  });

  it('routes existing developer entry points into their matching Settings views and cleans up run polling', () => {
    vi.useFakeTimers();
    try {
      const { context, pages, buttons, developerTabs, developerPanels } = runtime();
      vm.runInContext(features.slice(features.indexOf('// Hook into the existing switchSettingsPage function'), features.indexOf('// ── Self-tool event handlers')), context);
      vi.advanceTimersByTime(100);
      context.openRunsPage();
      expect(context._openAppPage).toHaveBeenLastCalledWith('settings', 'Settings');
      expect(pages[3].classList.contains('active')).toBe(true);
      expect(buttons[3].classList.contains('active')).toBe(true);
      expect(developerPanels.map(panel => panel.hidden)).toEqual([false, true, true]);
      expect(developerTabs[0].setAttribute).toHaveBeenLastCalledWith('aria-pressed', 'true');
      expect(context.renderRunsPage).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(3000);
      expect(context.renderRunsPage).toHaveBeenLastCalledWith(true);
      context.openHealthPage();
      expect(developerPanels.map(panel => panel.hidden)).toEqual([true, true, false]);
      expect(context.renderHealthPage).toHaveBeenCalledOnce();
      expect(context._runsRefreshTimer).toBeNull();
      vi.advanceTimersByTime(3000);
      expect(context.renderRunsPage).toHaveBeenCalledTimes(2);
      context.openPortsDashboard();
      expect(developerPanels.map(panel => panel.hidden)).toEqual([true, false, true]);
      expect(context.renderDevServersPage).toHaveBeenCalledOnce();
      context.openRunsPage();
      context.switchSettingsPage('general', buttons[0]);
      expect(context._runsRefreshTimer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      context.openRunsPage();
      context.window.__faunaCurrentPage = '';
      vi.advanceTimersByTime(3000);
      expect(context._runsRefreshTimer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      context.openRunsPage();
      context._closeReusableAppPages('home');
      expect(context._runsRefreshTimer).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps developer server snapshots live only while the server view is visible', () => {
    const { context, buttons } = runtime();
    const servers = [{ status: 'running' }];
    context.openPortsDashboard();
    context._applyDevServerSnapshot(servers);
    expect(context._renderDevServersList).toHaveBeenCalledWith(servers);
    context._renderDevServersList.mockClear();
    context.openHealthPage();
    context._applyDevServerSnapshot(servers);
    expect(context._renderDevServersList).not.toHaveBeenCalled();
    context.switchSettingsPage('general', buttons[0]);
    context._applyDevServerSnapshot(servers);
    expect(context._renderDevServersList).not.toHaveBeenCalled();
  });
});
