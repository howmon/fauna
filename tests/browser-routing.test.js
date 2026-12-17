import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isUiChange, passedBrowserVerification } from '../lib/browser-verification.js';
import { resolveBrowserExtensionRoot } from '../lib/verification-command.js';

const source = fs.readFileSync(path.join(process.cwd(), 'public/js/browser.js'), 'utf8');
const chatSource = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
const shellSource = fs.readFileSync(path.join(process.cwd(), 'public/js/shell.js'), 'utf8');
const mainSource = fs.readFileSync(path.join(process.cwd(), 'main.js'), 'utf8');
const preloadSource = fs.readFileSync(path.join(process.cwd(), 'main-preload.js'), 'utf8');
const serverSource = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');

it('does not turn explicitly excluded UI work into mandatory browser verification', () => {
  expect(isUiChange('Fix mesh.mjs. Keep this a controller module: no UI, dependencies or settings changes.', ['mesh.mjs'])).toBe(false);
  expect(isUiChange('Implement a non-UI controller without a frontend. Do not modify the layout.', ['controller.js'])).toBe(false);
  expect(isUiChange('Fix the controller, no UI changes.', ['public/components/player.tsx'])).toBe(true);
  expect(isUiChange('No UI libraries; implement a dashboard.', ['controller.js'])).toBe(true);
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
    function journeyHarness({ consoleError = false, missing = false, noWebview = false, themed = true } = {}) {
      const outcome = { innerText: 'Before', textContent: 'Before', getClientRects: () => [1],
        getAttribute: name => name === 'role' ? 'status' : null,
        getBoundingClientRect: () => ({ width: 32.25, height: 32 }) };
      const button = {
        tagName: 'BUTTON', scrollIntoView() {}, focus() {}, getClientRects: () => [1], getAttribute: () => null,
        click() { outcome.innerText = 'After'; if (consoleError) tab.consoleLogs.push({ level: 'error', text: 'UI crashed' }); },
      };
      const select = {
        tagName: 'SELECT', value: 'Open', disabled: false, readOnly: false,
        options: [{ value: 'Open', text: 'Open', selected: true }, { value: 'Closed', text: 'Closed', selected: false }],
        scrollIntoView() {}, getClientRects: () => [1], getAttribute: () => null,
        dispatchEvent(event) {
          const selected = this.options.find(option => option.selected);
          if (selected) this.value = selected.value;
          if (event.type === 'change') outcome.innerText = this.value;
        },
      };
      const domContext = vm.createContext({
        document: {
          querySelector: selector => selector === '#submit' && !missing ? button : selector === '#status' ? select : null,
          querySelectorAll: selector => selector === '#outcome' ? [outcome] : [],
        },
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
      const tab = { wv, consoleLogs: [] };
      const context = vm.createContext({
        _normalizeBrowserAction: action => ({ target: 'internal', ...action }),
        getActiveWebview: () => noWebview ? null : wv,
        _getConvTabs: () => [tab], openBrowserPane() {},
        browserNavigateTo: next => { url = next; listeners.get('did-stop-loading')?.(); },
        wvExec: async (_wv, code) => vm.runInContext(code, domContext),
        _extConnectedBrowsers: [], getConv: () => ({}),
        state: { playwrightMCPEnabled: true },
        _executeBrowserActionViaPlaywright: () => { throw new Error('External browser must not run'); },
        setTimeout: fn => { queueMicrotask(fn); return 1; },
        clearTimeout() {}, setInterval: () => 1, clearInterval() {},
        Date, console,
      });
      const start = source.indexOf('async function executeBrowserAction(action)');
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

    it('selects form values inside the internal browser journey', async () => {
      const evidence = await journeyHarness()({ ...journey, steps: [
        { action: 'select', selector: '#status', value: 'Closed' },
        { action: 'assert', selector: '#outcome', property: 'text', expected: 'Closed' },
      ] });
      expect(evidence).toMatchObject({ ok: true, checks: [{ actual: 'Closed', ok: true }] });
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
    expect(source).toContain('Internal target owns the visible Fauna webview for the entire action chain.');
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