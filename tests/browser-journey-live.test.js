import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { chromium, _electron } from 'playwright-core';
import { passedBrowserVerification } from '../lib/browser-verification.js';
import { createServer } from 'node:http';

it.runIf(process.platform === 'darwin')('captures guest HTTP failures and login redirects without URL secrets or cross-window access', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/invoice') res.writeHead(302, { Location: '/login?token=PRIVATE' });
    else if (req.url.startsWith('/missing')) res.writeHead(404);
    else res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<body>test</body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let app;
  try {
    app = await _electron.launch({ args: [path.resolve('tests/fixtures/conversation-viewport-electron.cjs')] });
    await app.firstWindow();
    const created = app.waitForEvent('window');
    await app.evaluate(async ({ BrowserWindow }, modulePath) => {
      const load = process.getBuiltinModule('module').createRequire(modulePath);
      const network = load(modulePath).createBrowserNetwork();
      const win = new BrowserWindow({ show: false, webPreferences: { webviewTag: true } });
      win.webContents.on('did-attach-webview', (_, wc) => network.attach(win.webContents, wc));
      globalThis.fixture = { network, win };
      await win.loadURL('about:blank');
    }, path.resolve('lib/browser-network.js'));
    const page = await created;
    const id = await page.evaluate(async origin => {
      const guest = document.createElement('webview');
      const loaded = new Promise(resolve => guest.addEventListener('did-finish-load', resolve, { once: true }));
      guest.src = origin + '/invoice';
      document.body.appendChild(guest);
      await loaded;
      await guest.executeJavaScript("fetch('/missing?token=PRIVATE').then(r => r.text())");
      await guest.executeJavaScript("Promise.all(Array.from({length: 20}, (_, i) => fetch('/ok/' + i).then(r => r.text())))");
      return guest.getWebContentsId();
    }, `http://127.0.0.1:${server.address().port}`);
    const result = await app.evaluate((_, id) => {
      const { network, win } = globalThis.fixture;
      return [network.read(win.webContents, id), network.read(null, id)];
    }, id);
    expect(result[0].requests.map(entry => entry.status)).not.toContain(200);
    expect(result[0].requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 302, signIn: true }),
      expect.objectContaining({ status: 404, method: 'GET', url: expect.stringMatching(/\/missing$/) }),
    ]));
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(result[1].ok).toBe(false);
  } finally {
    await app?.close();
    server.close();
  }
}, 20000);

it.runIf(process.platform === 'darwin')('waits for an attached Electron guest and a delayed invoice control', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-electron-dom-'));
  let app;
  try {
    const file = path.join(root, 'invoice.html');
    fs.writeFileSync(file, `<output id="amount">0</output><script>
      setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<select id="unit"><option>0</option></select>'), 250);
      setTimeout(() => {
        document.querySelector('#unit').add(new Option('North', '150000'));
        document.querySelector('#unit').onchange = event => document.querySelector('#amount').textContent = event.target.value;
      }, 650);
    </script>`);
    app = await _electron.launch({ args: [path.resolve('tests/fixtures/conversation-viewport-electron.cjs')] });
    await app.firstWindow();
    const created = app.waitForEvent('window');
    await app.evaluate(async ({ BrowserWindow }, url) => {
      const win = new BrowserWindow({ show: false, webPreferences: { webviewTag: true, backgroundThrottling: false } });
      await win.loadURL(url);
    }, pathToFileURL(file).href);
    const page = await created;
    const source = fs.readFileSync(new URL('../public/js/browser.js', import.meta.url), 'utf8');
    await page.addScriptTag({ content: `
      var _domReadyWebviews = new WeakSet(), state = { currentId: 'one' };
      var wv = document.createElement('webview'), tab = { id: 'invoice', wv, consoleLogs: [] };
      function getActiveWebview() { return wv; }
      function getConv() { return {}; }
      function _getConvTabs() { return [tab]; }
      function openBrowserPane() {}
      function _ensureBrowserTab() {}
      ${source.slice(source.indexOf('function browserNavigateTo('), source.indexOf('function browserGo('))}
      wv.addEventListener('dom-ready', () => _domReadyWebviews.add(wv));
      wv.addEventListener('did-start-loading', () => _domReadyWebviews.delete(wv));
      ${source.slice(source.indexOf('function _waitForDomReady'), source.indexOf('function _mapBrowserActionToExtAction'))}
      ${source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf("\nif (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)"))}
    ` });
    const result = await page.evaluate(async url => {
      document.body.insertAdjacentHTML('beforeend', '<input id="browser-url-input">');
      wv.src = 'about:blank';
      document.body.appendChild(wv);
      return executeBrowserAction({ action: 'verify', url, steps: [
        { action: 'select', selector: '#unit', value: 'North' },
        { action: 'assert', selector: '#amount', property: 'text', expected: '150000' },
      ] }, 'one');
    }, pathToFileURL(file).href);
    expect(passedBrowserVerification(result), JSON.stringify(result)).toBe(true);
  } finally {
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('runs Fauna journey code against a real rendered theme fixture, detecting missing providers before accepting the fix', async context => {
  const executablePath = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(file => fs.existsSync(file));
  if (!executablePath) { context.skip('No installed Chrome/Edge; native Electron browser behavior is not evaluated by this harness.'); return; }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-journey-live-'));
  let browser;
  try {
    const file = path.join(root, 'fixture.html');
    fs.writeFileSync(file, `<!doctype html><meta charset="utf-8"><title>Theme verification fixture</title>
      <style>body[data-themed]{--spacing:6px}#marker{box-sizing:border-box;width:32px;height:32px;padding:var(--spacing,0px)}</style>
      <button id="submit">Run</button><div id="marker" role="status">Before</div>
      <select id="unit" onchange="document.querySelector('#amount').textContent=this.value"><option>0</option><option>150000</option></select>
      <output id="amount">0</output>
      <script>if(location.search==='?themed')document.body.dataset.themed='true';
      document.querySelector('#submit').onclick=()=>document.querySelector('#marker').textContent='After';</script>`);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    const wv = { getURL: () => page.url() }, tab = { id: 'live', wv, consoleLogs: [] };
    page.on('console', message => { if (message.type() === 'error') tab.consoleLogs.push({ level: 'error', text: message.text() }); });
    page.on('pageerror', error => tab.consoleLogs.push({ level: 'error', text: error.message }));
    const sandbox = vm.createContext({
      getActiveWebview: () => wv, _getConvTabs: () => [tab], openBrowserPane() {}, getConv: () => ({}),
      wvExec: async (_wv, code) => page.evaluate(code), setTimeout, Date, URL,
      _waitForDomReady: async () => {},
      _normalizeBrowserAction: action => ({ target: 'internal', ...action }),
      executeBrowserAction: async action => {
        if (action.action === 'navigate') await page.goto(action.url);
        else if (action.action === 'click') await page.locator(action.selector).click();
        else if (action.action === 'select') return sandbox._selectBrowserOption(wv, action);
        else throw new Error('Unsupported fixture action');
        return { ok: true };
      },
    });
    const source = fs.readFileSync(new URL('../public/js/browser.js', import.meta.url), 'utf8');
    const start = source.indexOf('var _browserJourneys =');
    const end = source.indexOf("\nif (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)", start);
    vm.runInContext(source.slice(start, end), sandbox);
    vm.runInContext(source.slice(source.indexOf('async function executeBrowserAction('), start)
      .replace('async function executeBrowserAction(', 'async function internalAction('), sandbox);
    const journey = {
      action: 'verify', url: pathToFileURL(file).href, steps: [
        { action: 'click', selector: '#submit' },
        { action: 'assert', selector: '#marker', property: 'style', name: 'padding-left', expected: '6px' },
        { action: 'assert', selector: '#marker', property: 'style', name: '--spacing', expected: '6px' },
        { action: 'assert', selector: '#marker', property: 'rect', name: 'width', expected: 32 },
        { action: 'assert', selector: '#marker', property: 'text', expected: 'After' },
      ],
    };
    const first = sandbox._verifyBrowserJourney(journey, 'a');
    const duplicate = await sandbox._verifyBrowserJourney(journey, 'a');
    expect(duplicate.error).toContain('Another browser journey');
    const independent = await sandbox._verifyBrowserJourney({ ...journey, steps: [] }, 'b');
    expect(independent.error).toContain('journey steps');
    const invalidFixture = await first;
    expect(invalidFixture).toMatchObject({ ok: false, checks: [{ actual: '0px', expected: '6px' }] });
    expect(passedBrowserVerification(invalidFixture)).toBe(false);
    const fixedFixture = await sandbox._verifyBrowserJourney({ ...journey, url: journey.url + '?themed' }, 'a');
    expect(fixedFixture, JSON.stringify(fixedFixture)).toMatchObject({ ok: true, consoleChecked: true });
    expect(passedBrowserVerification(fixedFixture)).toBe(true);
    const invoice = await sandbox._verifyBrowserJourney({ url: journey.url, steps: [
      { action: 'select', selector: '#unit', value: '150000' },
      { action: 'assert', selector: '#amount', property: 'text', expected: '150000' },
    ] }, 'a');
    expect(passedBrowserVerification(invoice)).toBe(true);
    invoice.checks[0].actual = '0';
    expect(passedBrowserVerification(invoice)).toBe(false);
    const display = { url: journey.url, mode: 'display', steps: [
      { action: 'assert', selector: '#amount', property: 'text', expected: '0' },
    ] };
    const observed = await sandbox._verifyBrowserJourney(display, 'a');
    expect(await sandbox._verifyBrowserJourney({ ...display, steps: [
      { action: 'assert', selector: '#amount', property: 'visible', expected: true },
    ] }, 'a')).toMatchObject({ ok: false, code: 'invalid_display_assertion' });
    expect(passedBrowserVerification(observed)).toBe(false);
    expect(passedBrowserVerification(observed, { allowDisplay: true })).toBe(true);
    await page.evaluate(() => {
      document.body.insertAdjacentHTML('beforeend', `<input type="password" value="private">
        <button role="combobox" aria-controls="units" id="custom">Unit</button>
        <div id="units"></div>`);
      document.querySelector('#custom').onclick = () => setTimeout(() => {
        document.querySelector('#units').innerHTML = '<div role="option">North</div>';
        document.querySelector('[role=option]').onclick = () => document.querySelector('#amount').textContent = '150000';
      }, 250);
    });
    const run = action => sandbox.internalAction(action, 'a');
    const snapshot = await run({ action: 'snapshot' });
    expect(JSON.stringify(snapshot)).not.toContain('private');
    const unit = snapshot.elements.find(el => el.selector === '#unit');
    expect(unit.options.map(o => o.value)).toEqual(['0', '150000']);
    expect((await run({ action: 'select', ref: unit.ref, value: '150000' })).ok).toBe(true);
    await page.evaluate(() => {
      const el = document.querySelector('#unit');
      el.replaceWith(el.cloneNode(true));
      document.querySelector('#amount').textContent = '0';
    });
    expect(await run({ action: 'select', ref: unit.ref, value: '150000' })).toMatchObject({
      ok: false, code: 'stale_ref', snapshot: { ok: true },
    });
    expect(await page.locator('#amount').innerText()).toBe('0');
    expect((await run({ action: 'select', selector: '#custom', value: 'North' })).ok).toBe(true);
    expect((await run({ action: 'extract', selector: '#amount' })).text).toBe('150000');
    sandbox.executeBrowserAction = async () => ({ ok: true });
    wv.getURL = () => 'http://localhost/login';
    expect(await sandbox._verifyBrowserJourney({ ...display, url: 'http://localhost/invoice' }, 'a'))
      .toMatchObject({ ok: false, code: 'authentication_required', checks: [] });
  } finally {
    if (browser) await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
