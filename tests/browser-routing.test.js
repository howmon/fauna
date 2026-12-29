import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isUiChange, passedBrowserVerification } from '../lib/browser-verification.js';
import { createDefectEvidence } from '../server/lib/defect-evidence.js';
import { resolveBrowserExtensionRoot } from '../lib/verification-command.js';

const source = fs.readFileSync(path.join(process.cwd(), 'public/js/browser.js'), 'utf8');
const chatSource = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
const shellSource = fs.readFileSync(path.join(process.cwd(), 'public/js/shell.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8');

it('distinguishes application storage logs from disk capacity questions', async () => {
  const fetch = vi.fn(async () => ({ json: async () => ({ stdout: '72% used' }) }));
  const context = vm.createContext({ fetch, window: {}, sysCtx: {}, state: {} });
  vm.runInContext(chatSource.slice(0, chatSource.indexOf('// ── Suggested next steps')), context);
  expect(await context.gatherSystemContext('check the storage log and see why i got the 404 i have now')).toBe('');
  expect(fetch).not.toHaveBeenCalled();
  expect(await context.gatherSystemContext('How much storage is left?')).toContain('72% used');
});

it.each(['switch', 'reload', 'spa', 'destroy', 'guest', 'project'])('discards a pending native read after %s', async change => {
  const view = new EventTarget();
  let guest = 12;
  view.getWebContentsId = () => guest;
  const owner = { projectId: 'project-a' };
  let active = view;
  const browserNetwork = vi.fn(async () => {
    if (change === 'switch') active = new EventTarget();
    if (change === 'guest') guest++;
    if (change === 'project') owner.projectId = 'project-b';
    if (change === 'reload') view.dispatchEvent(new Event('did-navigate'));
    if (change === 'spa') view.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { isMainFrame: true }));
    if (change === 'destroy') view.dispatchEvent(new Event('destroyed'));
    return { ok: true, requests: [{ url: 'STALE' }] };
  });
  const context = vm.createContext({ window: { faunaApp: { browserNetwork } }, state: { currentId: 'two' },
    getConv: () => owner, _browserJourneys: new Map(), getActiveWebview: () => active, _waitForDomReady: async () => {} });
  vm.runInContext(source.slice(source.indexOf('function _normalizeBrowserAction('), source.indexOf('function _mapBrowserActionToExtAction'))
    + source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf('var _browserJourneys')), context);
  const result = await context.executeBrowserAction({ action: 'network' }, 'one');
  expect(browserNetwork).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ ok: false, code: 'target_changed' });
  expect(JSON.stringify(result)).not.toContain('STALE');
});

it('opens exactly one blank tab when the conversation has no browser pane yet', async () => {
  const tabs = [];
  const context = vm.createContext({
    _browserJourneys: new Map(), getActiveWebview: () => tabs[0], _getConvTabs: () => tabs,
    _getConvActiveTabId: () => tabs[0]?.id, openBrowserPane: vi.fn((url, id) => tabs.push({ id })),
  });
  vm.runInContext(source.slice(source.indexOf('function _normalizeBrowserAction('), source.indexOf('function _mapBrowserActionToExtAction'))
    + source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf('var _browserJourneys')), context);
  const run = action => context.executeBrowserAction({ action, target: 'internal' }, 'one');
  expect(await run('list-tabs')).toMatchObject({ ok: true, totalTabs: 0 });
  expect(await run('new-tab')).toMatchObject({ ok: true, tabId: 'one', totalTabs: 1, url: 'about:blank' });
  expect(await run('list-tabs')).toMatchObject({ ok: true, totalTabs: 1 });
});

it('retries only a transient screenshot failure on the original tab', async () => {
  const capturePage = vi.fn().mockRejectedValueOnce(new Error('GUEST_VIEW_MANAGER_CALL: UnknownVizError'))
    .mockResolvedValueOnce({ toDataURL: () => 'data:image/png;base64,cG5n' })
    .mockRejectedValueOnce(new Error('Permission denied'));
  const view = { capturePage, getWebContentsId: () => 12 };
  const context = vm.createContext({ setTimeout, _browserJourneys: new Map(), getActiveWebview: () => view, _waitForDomReady: async () => {} });
  vm.runInContext(source.slice(source.indexOf('function _normalizeBrowserAction('), source.indexOf('function _mapBrowserActionToExtAction'))
    + source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf('var _browserJourneys')), context);
  const capture = () => context.executeBrowserAction({ action: 'screenshot', target: 'internal' }, 'one');
  expect(await capture()).toMatchObject({ ok: true, screenshot: 'cG5n' });
  await expect(capture()).rejects.toThrow('Permission denied');
  expect(capturePage).toHaveBeenCalledTimes(3);
});

it('reads network failures from the originating tab, never the visible conversation', async () => {
  const browserNetwork = vi.fn(async () => ({ ok: true, requests: [{ status: 404 }] }));
  const tabs = { one: { id: 'a', getWebContentsId: () => 12 }, two: { id: 'b', getWebContentsId: () => 23 } };
  const context = vm.createContext({ window: { faunaApp: { browserNetwork } }, state: { currentId: 'two' },
    _browserJourneys: new Map(), getActiveWebview: id => tabs[id], _waitForDomReady: async () => {} });
  vm.runInContext(source.slice(source.indexOf('function _normalizeBrowserAction('), source.indexOf('function _mapBrowserActionToExtAction'))
    + source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf('var _browserJourneys')), context);
  expect(await context.executeBrowserAction({ action: 'network' }, 'one')).toMatchObject({ tabId: 'a', requests: [{ status: 404 }] });
  expect(browserNetwork).toHaveBeenCalledWith(12);
});
const preloadSource = fs.readFileSync(path.join(process.cwd(), 'main-preload.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');

it('does not turn explicitly excluded UI work into mandatory browser verification', () => {
  expect(isUiChange('Fix mesh.mjs. Keep this a controller module: no UI, dependencies or settings changes.', ['mesh.mjs'])).toBe(false);
  expect(isUiChange('Implement a non-UI controller without a frontend. Do not modify the layout.', ['controller.js'])).toBe(false);
  expect(isUiChange('Fix the controller, no UI changes.', ['public/components/player.tsx'])).toBe(true);
  expect(isUiChange('No UI libraries; implement a dashboard.', ['controller.js'])).toBe(true);
  expect(isUiChange('', ['resources/views/tenant/edit.blade.php'])).toBe(true);
  expect(isUiChange('', ['app/Http/Controllers/TenantController.php'])).toBe(false);
});

it('scopes extension verification from real manifests without exempting web or mixed-package changes', () => {
  const root = fs.mkdtempSync(path.join(process.cwd(), '.fauna-browser-scope-'));
  try {
    const extension = path.join(root, 'extensions', 'grader');
    const website = path.join(root, 'website');
    fs.mkdirSync(path.join(extension, 'src'), { recursive: true });
    fs.mkdirSync(website);
    fs.writeFileSync(path.join(extension, 'package.json'), '{}');
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Grader', version: '1.0', side_panel: { default_path: 'panel.html' },
    }));
    fs.writeFileSync(path.join(website, 'package.json'), '{}');
    fs.writeFileSync(path.join(website, 'manifest.json'), JSON.stringify({ name: 'Website', version: '1.0' }));
    const panel = path.join(extension, 'src', 'panel.ts');
    const page = path.join(website, 'index.html');
    expect(resolveBrowserExtensionRoot(root, [panel])).toBe(extension);
    expect(resolveBrowserExtensionRoot(extension)).toBe(extension);
    expect(resolveBrowserExtensionRoot(root, [page])).toBeNull();
    expect(resolveBrowserExtensionRoot(root, [panel, page])).toBeNull();
    expect(resolveBrowserExtensionRoot(extension, [path.join(root, 'outside.html')])).toBeNull();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('browser backend routing', () => {
  it('keeps a delayed chat browser request in its originating project after a switch', async () => {
    const state = { currentId: 'b', activeProjectId: 'project-b' };
    const pane = { classList: { add: vi.fn() }, addEventListener() {} };
    const urlBar = { value: 'https://b.test/' };
    function createView() {
      const listeners = {};
      return {
        style: {}, setAttribute() {}, getURL() { return this.url; },
        addEventListener(name, fn) { (listeners[name] ||= []).push(fn); }, removeEventListener() {},
        async loadURL(url) {
          this.url = url;
          listeners['did-navigate'].forEach(fn => fn({ url }));
          listeners['did-stop-loading'].forEach(fn => fn());
        },
      };
    }
    const visible = Object.assign(createView(), { url: urlBar.value, style: { display: 'flex' } });
    const elements = { 'browser-pane': pane, 'browser-url-input': urlBar, 'browser-page-title': {},
      'browser-webview-wrap': { appendChild() {} } };
    let finish;
    const response = new Promise(resolve => { finish = resolve; });
    const context = vm.createContext({
      state, convId: 'a', evt: { type: 'client_tool_pending', name: 'browser', callId: 'navigate-a',
        args: { action: 'navigate', url: 'https://a.test/next', convId: 'b' } },
      document: { getElementById: id => elements[id], createElement: createView },
      _browserTabsByConv: { b: { activeTabId: 'b1', tabs: [{ id: 'b1', wv: visible, url: visible.url }] } },
      _tabIdCounter: 0, _browserUA: '', _isElectronRenderer: true, _renderTabBar() {},
      _restoreBrowserPaneWidth() {}, _waitForDomReady: async () => {}, getConv: id => ({ id }),
      _normalizeBrowserAction: action => action, _browserJourneys: new Map(),
      dbg() {}, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
      fetch: async (_, opts) => finish(JSON.parse(opts.body)),
    });
    vm.runInContext(source.slice(source.indexOf('function _getConvBrowser('), source.indexOf('function _renderTabBar(')), context);
    vm.runInContext(source.slice(source.indexOf('function _initWebviewEvents('), source.indexOf('function browserGo(')), context);
    vm.runInContext(source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf('var _browserJourneys')), context);
    vm.runInContext(source.slice(source.indexOf('function _isLoginRedirect'), source.indexOf('function _readBrowserDom')), context);
    const start = chatSource.indexOf("if (evt.type === 'client_tool_pending')");
    vm.runInContext(chatSource.slice(start, chatSource.indexOf("if (evt.type === 'tool_permission_request')", start)), context);
    expect(await response).toMatchObject({ result: { ok: true, url: 'https://a.test/next' } });
    expect(visible.url).toBe('https://b.test/');
    expect(visible.style.display).toBe('flex');
    expect(context.getActiveWebview('a').style.display).toBe('none');
    expect(urlBar.value).toBe('https://b.test/');
    expect(pane.classList.add).not.toHaveBeenCalled();
    state.currentId = 'a';
    context._showConvBrowserTabs('a');
    expect(visible.style.display).toBe('none');
    expect(context.getActiveWebview('a').style.display).toBe('flex');
    expect(urlBar.value).toBe('https://a.test/next');
  });

  it('stops only the selected conversation even with other webviews mounted', () => {
    const a = { stop: vi.fn() }, b = { stop: vi.fn() };
    const context = {
      _playwrightDeferredByConv: {}, document: { querySelectorAll: () => [a, b] },
      _getConvTabs: id => [{ wv: id === 'a' ? a : b }],
    };
    vm.runInNewContext(source.slice(source.indexOf('function stopActiveBrowserWorkForCurrentConversation('),
      source.indexOf('// Send browser page/eval result')), context);
    context.stopActiveBrowserWorkForCurrentConversation('b');
    expect(a.stop).not.toHaveBeenCalled();
    expect(b.stop).toHaveBeenCalledTimes(1);
  });

  it('defaults to internal ownership and rejects conflicting target aliases', () => {
    const context = vm.createContext({});
    const start = source.indexOf('function _normalizeBrowserAction');
    const end = source.indexOf('function _mapBrowserActionToExtAction', start);
    vm.runInContext(source.slice(start, end), context);
    expect(context._normalizeBrowserAction({ action: 'navigate' }).target).toBe('internal');
    expect(context._normalizeBrowserAction({ action: 'navigate', target: 'isolated' }).target).toBe('isolated');
    expect(() => context._normalizeBrowserAction({ action: 'navigate', target: 'isolated', forceInternal: true }))
      .toThrow(/cannot combine/);
  });

  function playwrightTranslationHarness() {
    const calls = [];
    const context = vm.createContext({
      console,
      window: { confirm: vi.fn(() => true) },
      state: { currentId: 'conversation-a', activeProjectId: null },
      getConv: () => ({ id: 'conversation-a' }),
      fetch: vi.fn(async (_url, options) => {
        calls.push(JSON.parse(options.body));
        return { ok: true, status: 200, json: async () => ({ result: { ok: true } }) };
      }),
    });
    const start = source.indexOf('var _playwrightDeferredByConv = {};');
    const end = source.indexOf('async function _executeBrowserActionViaExtension', start);
    vm.runInContext(source.slice(start, end), context);
    return { calls, run: action => context._executeBrowserActionViaPlaywright(action) };
  }

  it('preserves fresh snapshot refs for menu and popover interactions', async () => {
    const harness = playwrightTranslationHarness();
    await harness.run({ action: 'click', ref: 'e17', selector: '#stale-menu', text: 'Account menu' });
    await harness.run({ action: 'select', ref: 'e23', selector: '#stale-option', label: 'Status', value: 'Open' });
    expect(harness.calls.map(call => ({ tool: call.tool, args: call.args }))).toEqual([
      { tool: 'browser_click', args: { target: 'e17', element: 'Account menu' } },
      { tool: 'browser_select_option', args: { target: 'e23', element: 'Status', values: ['Open'] } },
    ]);
  });

  it('maps multi-field forms and normalized keyboard actions to Playwright MCP', async () => {
    const harness = playwrightTranslationHarness();
    await harness.run({ action: 'fill-form', fields: [
      { name: 'Email', type: 'textbox', ref: 'e4', value: 'person@example.com' },
      { name: 'Remember me', type: 'checkbox', selector: '#remember', value: true },
    ] });
    await harness.run({ action: 'keyboard', key: 'Escape' });
    expect(harness.calls.map(call => ({ tool: call.tool, args: call.args }))).toEqual([
      { tool: 'browser_fill_form', args: { fields: [
        { name: 'Email', type: 'textbox', target: 'e4', value: 'person@example.com' },
        { name: 'Remember me', type: 'checkbox', target: '#remember', value: 'true' },
      ] } },
      { tool: 'browser_press_key', args: { key: 'Escape' } },
    ]);
  });

  it.each([
    [{ id: 'desktop-chat' }, null, true],
    [{ id: 'desktop-chat', _streaming: true }, null, false],
    [{ id: 'desktop-chat' }, 'other-chat', false],
  ])('accepts authorized background browsing without interrupting desktop replies: %j, %s', async (conversation, conversationId, allowed) => {
    let handler, resolveResult;
    const reply = new Promise(resolve => { resolveResult = resolve; });
    const execute = vi.fn(async () => ({ ok: true, title: 'News' }));
    const context = vm.createContext({
      window: { faunaApp: { onBrowserTool: callback => { handler = callback; } } },
      state: { currentId: conversation.id },
      getConv: () => conversation,
      executeBrowserAction: execute,
      executeExtAction: execute,
      fetch: async (_url, options) => { resolveResult(JSON.parse(options.body).result); },
    });
    const start = source.indexOf("if (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)");
    const end = source.indexOf('// ── Site crawler', start);
    vm.runInContext(source.slice(start, end), context);
    handler({ callId: 'fixture-call', conversationId, args: { action: 'navigate', url: 'https://example.test/news' } });
    expect((await reply).ok).toBe(allowed);
    expect(execute).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) expect(execute).toHaveBeenCalledWith(expect.objectContaining({ forceInternal: true }));
  });
  it('gives extension blocks precedence over internal legacy blocks', () => {
    const functionStart = source.indexOf('function extractAndRenderBrowserActions');
    const extensionGuard = source.indexOf("container.querySelectorAll('code.language-browser-ext-action", functionStart);
    const internalRun = source.indexOf('_runBrowserActionSequence(widgets', functionStart);

    expect(functionStart).toBeGreaterThanOrEqual(0);
    expect(extensionGuard).toBeGreaterThan(functionStart);
    expect(extensionGuard).toBeLessThan(internalRun);
    expect(source.slice(extensionGuard, internalRun)).toContain('return;');
  });

  describe('executed in-app browser journeys', () => {
    function journeyHarness({ consoleError = false, missing = false, noWebview = false, themed = true, drop = null } = {}) {
      const outcome = { innerText: 'Before', textContent: 'Before', getClientRects: () => [1],
        getAttribute: name => name === 'role' ? 'status' : null,
        getBoundingClientRect: () => ({ width: 32.25, height: 32 }) };
      const button = {
        tagName: 'BUTTON', scrollIntoView() {}, focus() {}, getClientRects: () => [1], getAttribute: () => null,
        contains: target => target === button,
        click() { outcome.innerText = 'After'; if (consoleError) tab.consoleLogs.push({ level: 'error', text: 'UI crashed' }); },
      };
      const select = {
        tagName: 'SELECT', value: 'Open', disabled: false, readOnly: false,
        options: ['Open', 'Closed', 'Disabled'].map(value => ({
          value, text: value, selected: value === 'Open',
          matches: selector => selector === ':disabled' && value === 'Disabled',
        })),
        scrollIntoView() {}, getClientRects: () => [1], getAttribute: () => null,
        dispatchEvent(event) {
          const selected = this.options.find(option => option.selected);
          if (selected) this.value = selected.value;
          if (event.type === 'change') outcome.innerText = this.value;
        },
      };
      const domContext = vm.createContext({
        location: { href: 'http://localhost:3000/' },
        document: {
          addEventListener(type, listener) {
            if (type !== 'drop' || !drop) return;
            button.click();
            listener({ isTrusted: drop.trusted, target: button, dataTransfer: { files: [{
              size: drop.size, type: 'application/pdf', lastModified: 10, name: 'private.pdf',
            }] } });
          },
          removeEventListener() {},
          querySelector: selector => selector === '#submit' && !missing ? button : selector === '#status' ? select : null,
          querySelectorAll: selector => selector === '#outcome' ? [outcome] : [],
        },
        setTimeout: fn => { queueMicrotask(fn); return 1; }, clearTimeout() {},
        Event: class { constructor(type) { this.type = type; } },
        getComputedStyle: () => ({ visibility: 'visible',
          getPropertyValue: name => themed && ['padding-left', '--spacing'].includes(name) ? '6px' : '0px' }),
      });
      const listeners = new Map();
      let url = 'about:blank';
      const wv = {
        getURL: () => url,
        addEventListener: (name, fn) => listeners.set(name, fn),
        removeEventListener: name => listeners.delete(name),
      };
      const tab = { id: 'affected', wv, consoleLogs: [] };
      const context = vm.createContext({
        _normalizeBrowserAction: action => ({ target: 'internal', ...action }),
        _waitForDomReady: async () => {},
        getActiveWebview: () => noWebview ? null : wv,
        _getConvTabs: () => [tab], openBrowserPane() {},
        browserNavigateTo: next => { url = next; listeners.get('did-stop-loading')?.(); },
        wvExec: async (_wv, code) => vm.runInContext(code, domContext),
        _extConnectedBrowsers: [], getConv: () => ({}),
        state: { playwrightMCPEnabled: true },
        _executeBrowserActionViaPlaywright: () => { throw new Error('External browser must not run'); },
        setTimeout: fn => { queueMicrotask(fn); return 1; },
        clearTimeout() {}, setInterval: () => 1, clearInterval() {},
        Date, console, URL, _showToast: vi.fn(),
      });
      const start = source.indexOf('async function executeBrowserAction(');
      const end = source.indexOf("\nif (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)", start);
      vm.runInContext(source.slice(start, end), context);
      return action => context.executeBrowserAction(action);
    }

    const journey = {
      action: 'verify', url: 'http://localhost:3000',
      steps: [
        { action: 'click', selector: '#submit' },
        { action: 'assert', selector: '#outcome', property: 'text', expected: 'After' },
      ],
    };

    it('executes the click and measures its DOM outcome internally even with Playwright enabled', async () => {
      const evidence = await journeyHarness()(journey);
      expect(evidence).toMatchObject({ ok: true, source: 'internal', consoleChecked: true,
        checks: [{ actual: 'After', expected: 'After', ok: true }] });
      expect(passedBrowserVerification(evidence)).toBe(true);
    });

    it('binds the failure and replay to the reported page, tab, symptom and unchanged steps', async () => {
      const failure = await journeyHarness({ consoleError: true })(journey);
      const success = await journeyHarness()(journey);
      const options = { intent: 'Fix the "UI crashed" error at http://localhost:3000', root: process.cwd() };
      const defect = createDefectEvidence(options);
      const review = state => state.review('Fixed.', { completing: true, ui: true });
      const observe = (state, result, args = journey) => state.observe('fauna_browser', args, result, !result.ok);
      observe(defect, { ...failure, startUrl: 'http://localhost:4000' }, { ...journey, url: 'http://localhost:4000' });
      observe(defect, { ...failure, consoleErrors: ['Other error'] });
      expect(defect.beforeEdit(['view.blade.php'])).toBeTruthy();
      observe(defect, failure);
      expect(defect.beforeEdit(['view.blade.php'])).toBeNull();
      const diagnosis = 'The root cause is in view.blade.php.';
      expect(defect.review(diagnosis, { completing: true })).toBeTruthy();
      defect.observe('fauna_read_file', { path: 'view.blade.php' }, { ok: true }, false);
      expect(defect.review(diagnosis, { completing: true })).toBeNull();
      expect(defect.handoff('Please paste the console logs.', { browser: true })).toContain('already collected');
      defect.edit(['view.blade.php']);
      const resumed = createDefectEvidence({ ...options, previous: defect.snapshot() });
      observe(resumed, { ...success, tabId: 'different' });
      observe(resumed, success, { ...journey, steps: [journey.steps[0], { ...journey.steps[1], expected: 'Before' }] });
      expect(review(resumed)).toBeTruthy();
      observe(resumed, success);
      expect(review(resumed)).toBeNull();
      resumed.edit(['view.blade.php']);
      expect(review(resumed)).toBeTruthy();
      const shared = createDefectEvidence({ ...options, sharedTab: true });
      observe(shared, failure);
      shared.edit(['view.blade.php']);
      observe(shared, success);
      expect(review(shared)).toContain('attached browser tab');
    });

    it('refuses display-only verification for interactive reports and ambiguous or hidden cells', () => {
      const url = 'http://localhost:3000/invoice';
      const args = { url, action: 'verify', mode: 'display', steps: [
        { action: 'assert', selector: '.amount', property: 'text', expected: '150000' },
      ] };
      const result = { source: 'internal', kind: 'browser-journey', mode: 'display', tabId: 'a',
        url, startUrl: url, navigated: true, consoleChecked: true, consoleErrors: [], ok: false,
        steps: [{ action: 'assert', ok: false }] };
      for (const [intent, matched, visible] of [['When I select a unit it shows 0 instead of 150000', 1, true],
        ['Shows 0 instead of 150000', 2, true], ['Shows 0 instead of 150000', 1, false]]) {
        const defect = createDefectEvidence({ root: process.cwd(), intent: intent + ' ' + url, displayDefect: true });
        defect.observe('fauna_browser', args, { ...result, checks: [
          { ...args.steps[0], matched, visible, actual: '0', ok: false },
        ] }, true);
        expect(defect.beforeEdit(['invoice.php'])).toBeTruthy();
      }
    });

    it('selects form values inside the internal browser journey', async () => {
      const evidence = await journeyHarness()({ ...journey, steps: [
        { action: 'select', selector: '#status', value: 'Closed' },
        { action: 'assert', selector: '#outcome', property: 'text', expected: 'Closed' },
      ] });
      expect(evidence).toMatchObject({ ok: true, checks: [{ actual: 'Closed', ok: true }] });
      expect(passedBrowserVerification(evidence)).toBe(true);
      for (const value of ['Missing', 'Disabled']) {
        const unavailable = await journeyHarness()({ ...journey, steps: [
          { action: 'select', selector: '#status', value },
          { action: 'assert', selector: '#outcome', property: 'text', expected: 'Open' },
        ] });
        expect(unavailable.ok).toBe(false);
        expect(unavailable.error).toContain('option unavailable');
      }
    });

    it('requires a trusted drop and the same file metadata, not a click or synthetic drag', async () => {
      const action = { ...journey, steps: [{ action: 'wait-for-drop', selector: '#submit' }, journey.steps[1]] };
      const drop = { trusted: true, size: 217838 };
      const fake = await journeyHarness({ drop: { ...drop, trusted: false } })(action);
      expect(fake.ok).toBe(false);
      const failure = await journeyHarness({ drop, consoleError: true })(action);
      const success = await journeyHarness({ drop })(action);
      expect(passedBrowserVerification(success)).toBe(true);
      expect(JSON.stringify(success)).not.toContain('private.pdf');
      const defect = createDefectEvidence({ intent: 'Fix the PDF drop error', root: process.cwd() });
      defect.observe('fauna_browser', journey, await journeyHarness({ consoleError: true })(journey), true);
      expect(defect.beforeEdit(['view.blade.php'])).toBeTruthy();
      defect.observe('fauna_browser', action, failure, true);
      defect.edit(['view.blade.php']);
      defect.observe('fauna_browser', action, await journeyHarness({ drop: { ...drop, size: 42 } })(action), false);
      expect(defect.review('Fixed.', { completing: true, ui: true })).toBeTruthy();
      defect.observe('fauna_browser', action, success, false);
      expect(defect.review('Fixed.', { completing: true, ui: true })).toBeNull();
    });

    it('rejects navigation-only, failed interactions, wrong DOM outcomes and console errors', async () => {
      expect((await journeyHarness()({ ...journey, steps: [] })).ok).toBe(false);
      expect((await journeyHarness({ missing: true })(journey)).ok).toBe(false);
      expect((await journeyHarness({ consoleError: true })(journey)).ok).toBe(false);
      const bad = await journeyHarness()({ ...journey, steps: [journey.steps[0],
        { ...journey.steps[1], property: 'count', expected: 2 }] });
      expect(bad).toMatchObject({ ok: false, checks: [{ actual: 1, ok: false }] });
      expect((await journeyHarness({ noWebview: true })(journey)).ok).toBe(false);
      expect(passedBrowserVerification({ ok: true, result: 'verified screenshot' })).toBe(false);
    });

    it('measures computed spacing, theme tokens, geometry and attributes rather than trusting interaction alone', async () => {
      const action = { ...journey, steps: [journey.steps[0],
        { action: 'assert', selector: '#outcome', property: 'style', name: 'padding-left', expected: '6px' },
        { action: 'assert', selector: '#outcome', property: 'style', name: '--spacing', expected: '6px' },
        { action: 'assert', selector: '#outcome', property: 'rect', name: 'width', expected: 32 },
        { action: 'assert', selector: '#outcome', property: 'attribute', name: 'role', expected: 'status' },
      ] };
      const evidence = await journeyHarness()(action);
      expect(evidence.ok).toBe(true);
      expect(passedBrowserVerification(evidence)).toBe(true);
      const unthemed = await journeyHarness({ themed: false })(action);
      expect(unthemed).toMatchObject({ ok: false, checks: [{ actual: '0px', expected: '6px' }] });
      expect(passedBrowserVerification(unthemed)).toBe(false);
      const forged = structuredClone(evidence);
      forged.checks.find(check => check.property === 'rect').actual = 48;
      expect(passedBrowserVerification(forged)).toBe(false);
      expect((await journeyHarness()({ ...action, steps: [journey.steps[0],
        { action: 'assert', selector: '#outcome', property: 'rect', name: '__proto__', expected: 0 },
      ] })).ok).toBe(false);
    });
  });

  it('keeps native fauna_browser calls internal before backend arbitration', () => {
    expect(chatSource).toContain("Object.assign({ target: 'internal' }, ev.args || {})");
    expect(source).toContain("if (action.target === 'isolated')");
    expect(source).toContain("if (action.target === 'extension')");
    expect(source).not.toContain('var preferPlaywright =');
    expect(chatSource).toContain("executeBrowserAction(Object.assign({ target: 'internal' }, ev.args || {}), convId)");
    expect(source).toContain("{ action: 'extract', target: w.action.target }");
  });

  it('keeps internal popups in Fauna and starts isolated Playwright lazily', () => {
    const attachStart = mainSource.indexOf("win.webContents.on('did-attach-webview'");
    const attachEnd = mainSource.indexOf('\n  });', attachStart) + 6;
    const attachHandler = mainSource.slice(attachStart, attachEnd);
    expect(attachHandler).toContain("win.webContents.send('fauna:browser-popup'");
    expect(attachHandler).not.toContain('shell.openExternal');
    expect(preloadSource).toContain('onBrowserPopup(callback)');
    expect(source).toContain('window.faunaApp.onBrowserPopup(function(payload)');
    expect(serverSource).toContain("const EAGER_PLAYWRIGHT_STARTUP = process.env.FAUNA_EAGER_PLAYWRIGHT_STARTUP === '1';");
    expect(serverSource).toContain('if (EAGER_PLAYWRIGHT_STARTUP)');
  });

  it('uses a fixed public-page reader for intent-authorized research', () => {
    expect(source).toContain("action.__faunaIntentAuthorization === 'public-read'");
    expect(source).toContain('args.function = _PUBLIC_PAGE_READER');
    expect(source).toContain('Public page reading is limited to public HTTP(S) pages');
  });

  it('defers mixed browser actions until shell results settle', () => {
    expect(chatSource).toContain('var deferBrowserActions = shellBlocks > 0;');
    expect(chatSource).toContain('extractAndRenderBrowserActions(buffer, msgEl, false, convId, deferBrowserActions)');
    expect(source).toContain('function runDeferredBrowserActionsForMessage(messageEl)');
    expect(source).toContain("statusEl.textContent = 'Waiting for shell…'");
    expect(shellSource).toContain('resumedBrowserActions = runDeferredBrowserActionsForMessage');
    expect(shellSource).toContain('if (opts.autoFeed && !resumedBrowserActions)');
  });
});