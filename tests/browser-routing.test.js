import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { isUiChange, passedBrowserVerification } from '../lib/browser-verification.js';
import { resolveBrowserExtensionRoot } from '../lib/verification-command.js';

const source = fs.readFileSync(path.join(process.cwd(), 'public/js/browser.js'), 'utf8');
const chatSource = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
const shellSource = fs.readFileSync(path.join(process.cwd(), 'public/js/shell.js'), 'utf8');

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
      const domContext = vm.createContext({
        document: {
          querySelector: selector => selector === '#submit' && !missing ? button : null,
          querySelectorAll: selector => selector === '#outcome' ? [outcome] : [],
        },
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
        _normalizeBrowserAction: action => action,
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
    expect(chatSource).toContain("Object.assign({}, ev.args || {}, { forceInternal: true })");
    expect(source).toContain("var explicitlyIsolated = action.target === 'isolated'");
    expect(source).toContain("var preferPlaywright = explicitlyIsolated || (!action.forceInternal && !isLocalUrl");
    expect(source).toContain("Isolated browser action failed; it was not retried in the in-app or extension browser");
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