import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { chromium, _electron } from 'playwright-core';
import { passedBrowserVerification } from '../lib/browser-verification.js';
import { createServer } from 'node:http';
import { createHash, randomInt } from 'node:crypto';

async function openGuestWindow(app, native = false) {
  await app.firstWindow();
  const created = app.waitForEvent('window');
  await app.evaluate(async ({ BrowserWindow, ipcMain }, { modulePath, native, preload }) => {
    const load = process.getBuiltinModule('module').createRequire(modulePath);
    const network = load(modulePath).createBrowserNetwork({ tracing: native });
    const win = new BrowserWindow({ show: false, webPreferences: { webviewTag: true, backgroundThrottling: false, preload } });
    win.webContents.on('did-attach-webview', (_, guest) => network.attach(win.webContents, guest));
    globalThis.fixture = { network, win };
    if (native) {
      const api = load('./browser-api.js').createBrowserApi();
      const scope = { runId: 'run', turnId: 'turn', projectId: 'a', conversationId: 'a', allowed: () => true };
      Object.assign(globalThis.fixture, { api, scope });
      ipcMain.handle('fauna:browser-read', (event, message) =>
        event.senderFrame === event.sender.mainFrame && api.receive(event.sender, network, message));
      const dialog = { showSaveDialog: async () => ({ canceled: false, filePath: globalThis.fixture.harPath }) };
      ipcMain.handle('fauna:browser-har', (event, id, action) =>
        load(modulePath).handleBrowserHar(network, BrowserWindow.fromWebContents(event.sender), dialog, event, id, action));
    }
    await win.loadURL('about:blank');
  }, { modulePath: path.resolve('lib/browser-network.js'), native, preload: native ? path.resolve('main-preload.js') : undefined });
  return created;
}

async function invoiceFixture() {
  const counters = { lookups: 0, submissions: 0 };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-invoice-')));
  const template = path.join(root, 'amount.html');
  let invoiceHits = 0;
  fs.writeFileSync(template, '<td>0</td>');
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/private') {
      res.writeHead(302, { Location: '/login' });
      return res.end();
    }
    if (url.pathname === '/login') return res.end('Sign in');
    if (url.pathname === '/charges') {
      counters.lookups++;
      res.writeHead(url.searchParams.has('fixed') ? 200 : 404);
      return res.end('150000');
    }
    if (req.method === 'POST' && url.pathname === '/invoice') {
      counters.submissions++;
      if (url.searchParams.has('fixed')) {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
          const fields = new URLSearchParams(body);
          const ok = fields.get('amount') === '150000' && fields.get('unit') === '18';
          res.writeHead(ok ? 201 : 422);
          res.end(ok ? '150,000.00' : 'Invalid amount or unit');
        });
        return;
      }
      res.writeHead(url.searchParams.has('missing') ? 404 : 422);
      return res.end('Invalid service charge');
    }
    if (url.pathname !== '/invoice') {
      res.writeHead(404);
      return res.end();
    }
    invoiceHits++;
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
    res.end(`<form method="post" action="/invoice${url.searchParams.has('missing') ? '?missing' : url.searchParams.has('fixed') ? '?fixed' : ''}">
      <input type="number" id="amount" name="amount"><input type="month" id="invoice_month" value="2026-01" required>
      <button>Submit</button></form><output id="status"></output>
      <table><tr id="invoice18">${url.searchParams.has('fixed') ? '<td>150000</td>' : fs.readFileSync(template, 'utf8')}</tr>
      <tr id="invoice19"><td>150000</td></tr></table>
      <script>
        const form = document.querySelector('form');
        setTimeout(() => {
          const unit = document.createElement('select');
          unit.id = 'unit';
          unit.name = 'unit';
          unit.add(new Option('Select unit', ''));
          unit.add(new Option('Unit 18', '18'));
          unit.onchange = async () => {
            const r = await fetch('/charges' + location.search);
            if (!r.ok) document.querySelector('#amount').value = '0';
            document.querySelector('#status').textContent = r.ok ? await r.text() : 'Unable to load service charge';
          };
          form.prepend(unit);
        }, 120);
        form.onsubmit = async event => {
          event.preventDefault();
          const r = await fetch(form.action, {method: 'POST', body: new URLSearchParams(new FormData(form))});
          if (r.status === 201) {
            const row = document.querySelector('table').insertRow();
            row.id = 'created18';
            row.insertCell().textContent = await r.text();
          }
          document.querySelector('#status').textContent = String(r.status);
        };
      </script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, counters, server, root, template, get invoiceHits() { return invoiceHits; } };
}

it.runIf(process.platform === 'darwin')('keeps invoice diagnostics on the originating guest across two projects and four tabs', async () => {
  const projects = [];
  let app;
  try {
    projects.push(await invoiceFixture());
    projects.push(await invoiceFixture());
    app = await _electron.launch({ args: [path.resolve('tests/fixtures/conversation-viewport-electron.cjs')] });
    const page = await openGuestWindow(app, true);
    const source = fs.readFileSync(new URL('../public/js/browser.js', import.meta.url), 'utf8');
    await page.addScriptTag({ content: `
      var state = { currentId: 'b' }, _isElectronRenderer = true, _browserTabsByConv = {}, _domReadyWebviews = new WeakSet();
      var conversations = { a: { projectId: 'a', _activeRunId: 'run', _activeTurnId: 'turn' }, b: { projectId: 'b' } };
      function getConv(id) { return conversations[id]; }
      function _showToast(message) { window.lastToast = message; }
      ${source.slice(source.indexOf('const _harRecordings'), source.indexOf('function _checkAntibotChallenge'))}
      ${source.slice(source.indexOf('function _getConvBrowser('), source.indexOf('function _renderTabBar('))}
      ${source.slice(source.indexOf('function _waitForDomReady'), source.indexOf('function _mapBrowserActionToExtAction'))}
      ${source.slice(source.indexOf('async function executeBrowserAction('), source.indexOf("\nif (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)"))}
    ` });
    const ids = await page.evaluate(async ([a, b]) => {
      const ids = [];
      for (const [owner, suffix, origin] of [['a', '/invoice', a], ['a', '/invoice?missing', a],
        ['b', '/invoice?fixed', b], ['b', '/private', b]]) {
        const wv = document.createElement('webview');
        const ready = new Promise(resolve => wv.addEventListener('dom-ready', resolve, { once: true }));
        wv.src = origin + suffix;
        document.body.appendChild(wv);
        await ready;
        _domReadyWebviews.add(wv);
        const id = String(wv.getWebContentsId());
        wv.id = id;
        _getConvTabs(owner).push({ id, wv });
        if (!_getConvActiveTabId(owner)) _setConvActiveTabId(id, owner);
        ids.push(id);
      }
      return ids;
    }, projects.map(project => project.origin));
    const nativeRead = args => app.evaluate(async (_, args) => {
      const { api, scope, win } = globalThis.fixture;
      return api.request(scope, { target: 'internal', ...args }, ticket => {
        void win.webContents.executeJavaScript(`handleBrowserRead(${JSON.stringify(ticket)},'a','run','turn')`);
      }, new AbortController().signal);
    }, args);
    expect(await nativeRead({ action: 'preflight' })).toMatchObject({ data: { trace: 'available', route: '/invoice' } });
    const field = await nativeRead({ action: 'inspect', selector: '#unit' });
    expect(field).toMatchObject({ ok: true, version: 1, data: { elements: [{ tag: 'select', options: 2, formMethod: 'post' }] } });
    const description = await nativeRead({ action: 'describe' });
    expect(description.ok).toBe(true);
    expect(JSON.stringify(description)).not.toContain('Unit 18');
    const ref = description.data.elements.find(el => el.tag === 'select').ref;
    expect(await nativeRead({ action: 'inspect', ref })).toMatchObject({ ok: true, data: { matched: 1 } });
    expect(await nativeRead({ action: 'trace-start' })).toMatchObject({ ok: true });
    const read = (owner, selector) => page.evaluate(([id, selector]) =>
      executeBrowserAction({ action: 'extract', selector }, id), [owner, selector]);
    expect((await read('a', '#invoice18 td')).text).toBe('0');
    expect((await read('b', '#invoice18 td')).text).toBe('150000');
    const draft = (action, selector, value) => page.evaluate(args => executeBrowserAction(args, 'a'), {
      action, selector, value, target: 'internal', __faunaDraft: { origin: projects[0].origin, id: 'recreate' },
    });
    expect(await draft('type', '#invoice_month', '2026-12')).toMatchObject({ edited: true, retained: true });
    expect(await draft('type', '#amount', '150000')).toMatchObject({ edited: true, retained: true });
    const form = await read('a', 'form');
    expect(form.matched).toBe(1);
    expect(form.elements).toEqual(expect.arrayContaining([
      expect.objectContaining({ selector: '#invoice_month', value: '2026-12', required: true }),
      expect.objectContaining({ selector: '#amount', value: '150000' }),
      expect.objectContaining({ type: 'submit' }),
    ]));
    for (const owner of ['a', 'b']) {
      const selected = await page.evaluate(id => executeBrowserAction({ action: 'select', selector: '#unit', value: '18' }, id), owner);
      expect(selected.ok).toBe(true);
      await expect.poll(async () => (await read(owner, '#status')).text).toBe(owner === 'a' ? 'Unable to load service charge' : '150000');
    }
    expect(projects.map(p => p.counters)).toEqual([{ lookups: 1, submissions: 0 }, { lookups: 1, submissions: 0 }]);
    expect((await read('a', '#amount')).elements[0].value).toBe('0');
    expect(await draft('submit', 'button')).toMatchObject({ ok: false, submitted: false });
    expect(await draft('type', '#amount', '150000')).toMatchObject({ retained: true });
    const trace = await nativeRead({ action: 'trace-read' });
    expect(trace.data.events).toContainEqual(expect.objectContaining({ method: 'GET', route: '/charges', status: 404 }));
    const har = await nativeRead({ action: 'trace-har' });
    expect(har.data.log.entries).toContainEqual(expect.objectContaining({
      request: expect.objectContaining({ url: 'https://app.invalid/charges' }),
      response: expect.objectContaining({ status: 404 }),
    }));
    expect(passedBrowserVerification(har)).toBe(false);
    expect(await draft('submit', 'button')).toMatchObject({ ok: true, submitted: true });
    expect(await draft('submit', 'button')).toMatchObject({ ok: false });
    for (const [index, status] of [[0, '422'], [1, '404']]) {
      if (index) await page.evaluate(async id => {
        _setConvActiveTabId(id, 'a');
        await executeBrowserAction({ action: 'click', selector: 'button' }, 'a');
      }, ids[index]);
      await expect.poll(async () => (await read('a', '#status')).text).toBe(status);
      if (index === 0) {
        const end = await nativeRead({ action: 'trace-stop', cursor: trace.nextCursor });
        expect(end.data.events).toContainEqual(expect.objectContaining({ method: 'POST', route: '/invoice', status: 422 }));
        await page.evaluate(() => getActiveWebview('a').executeJavaScript(
          'document.querySelector("#unit").replaceWith(document.querySelector("#unit").cloneNode(true))'));
        expect(await nativeRead({ action: 'inspect', ref })).toMatchObject({ ok: false, code: 'stale_ref' });
      }
    }
    const history = await app.evaluate((_, ids) => ids.map(id => {
      const { network, win } = globalThis.fixture;
      return network.read(win.webContents, Number(id)).requests.map(r => [r.method, new URL(r.url).pathname, r.status]);
    }), ids);
    expect(history[0]).toContainEqual(['GET', '/charges', 404]);
    expect(history[0]).toContainEqual(['POST', '/invoice', 422]);
    expect(history[1]).toContainEqual(['POST', '/invoice', 404]);
    expect(history[2].some(([, path]) => path === '/charges' || path === '/invoice')).toBe(false);
    expect(history[3]).toContainEqual(['GET', '/private', 302]);
    expect(await nativeRead({ action: 'describe' })).toMatchObject({ ok: false, code: 'target_changed' });
    await page.evaluate(id => _setConvActiveTabId(id, 'a'), ids[0]);
    const { root, template, origin } = projects[0];
    const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const review = async (version, expected = 150000) => {
      const file = path.join(root, 'browser-operations.json');
      fs.writeFileSync(file, JSON.stringify([{ id: 'amount', version, role: 'public', reviewed: true, reviewer: 'fixture',
        expires: new Date(Date.now() + 60000).toISOString(), workspace: root, projectId: 'a', origin,
        path: '/invoice', selector: '#invoice18 td', expected, source: 'amount.html', sha256: hash(template) }]));
      await app.evaluate((_, { root, digest }) => {
        process.env.FAUNA_BROWSER_REGISTRY = '1';
        process.env.FAUNA_BROWSER_REGISTRY_SHA256 = digest;
        Object.assign(globalThis.fixture.scope, { workspace: root, configDir: root });
      }, { root, digest: hash(file) });
    };
    await review(1);
    const compare = version => nativeRead({ action: 'read-operation', operation: 'amount', version });
    expect((await nativeRead({ action: 'operations' })).data.items).toEqual([{ id: 'amount', version: 1 }]);
    expect(await compare(1)).toMatchObject({ ok: true, data: { matches: false } });
    const hitsBefore = projects[0].invoiceHits;
    const harPath = path.join(root, 'invoice.har');
    await app.evaluate((_, file) => { globalThis.fixture.harPath = file; }, harPath);
    await page.evaluate(async () => {
      document.body.insertAdjacentHTML('beforeend', '<button id="bp-har"><i></i></button>');
      state.currentId = 'a';
      await browserToggleHar();
    });
    expect(await page.locator('#bp-har').getAttribute('aria-pressed')).toBe('true');
    fs.writeFileSync(template, '<td>150000</td>');
    expect(await compare(1)).toMatchObject({ ok: false, code: 'invalid_registry' });
    await page.evaluate(url => getActiveWebview('a').loadURL(url), origin + '/invoice');
    expect(projects[0].invoiceHits).toBe(hitsBefore + 1);
    await page.evaluate(() => browserToggleHar());
    expect(await page.locator('#bp-har').getAttribute('aria-pressed')).toBe('false');
    const saved = JSON.parse(fs.readFileSync(harPath, 'utf8'));
    expect(saved.log.entries).toContainEqual(expect.objectContaining({
      request: expect.objectContaining({ url: 'https://app.invalid/invoice' }),
      response: expect.objectContaining({ status: 200 }), _cached: false,
    }));
    expect(JSON.stringify(saved)).not.toContain(origin);
    await review(2);
    expect(await compare(1)).toMatchObject({ ok: false, code: 'operation_unavailable' });
    expect(await compare(2)).toMatchObject({ ok: true, data: { matches: true } });
    expect((await read('a', '#invoice18 td')).text).toBe('150000');
    const freshAmount = randomInt(150001, 999999);
    fs.writeFileSync(template, `<td>${freshAmount}</td>`);
    await review(3, freshAmount);
    expect(await compare(3)).toMatchObject({ ok: true, data: { matches: false } });
    await page.evaluate(url => getActiveWebview('a').loadURL(url), origin + '/invoice');
    expect(projects[0].invoiceHits).toBe(hitsBefore + 2);
    expect(await compare(3)).toMatchObject({ ok: true, data: { matches: true } });
    expect((await read('a', '#invoice18 td')).text).toBe(String(freshAmount));
    if (process.env.FAUNA_BROWSER_BENCH === '1') {
      await expect.poll(async () => (await nativeRead({ action: 'inspect', selector: '#unit' })).ok).toBe(true);
      const samples = { legacy: [], native: [] };
      for (let i = 0; i < 30; i++) {
        for (const kind of i % 2 ? ['legacy','native'] : ['native','legacy']) {
          const start = performance.now();
          const result = kind === 'native' ? await nativeRead({ action: 'inspect', selector: '#unit' })
            : await page.evaluate(() => executeBrowserAction({ action: 'snapshot', selector: '#unit' }, 'a'));
          samples[kind].push({ ms: performance.now() - start, bytes: Buffer.byteLength(JSON.stringify(result)) });
          expect(result.ok).toBe(true);
        }
      }
      for (const [kind, values] of Object.entries(samples)) {
        const metric = key => values.map(v => v[key]).sort((a, b) => a - b);
        console.log('Diagnostic benchmark', kind, { medianMs: metric('ms')[14], p95Ms: metric('ms')[28], medianBytes: metric('bytes')[14] });
      }
    }
    await page.evaluate(id => _setConvActiveTabId(id, 'a'), ids[1]);
    const switched = await page.evaluate(async ids => {
      const pending = executeBrowserAction({ action: 'extract', selector: '#invoice18 td' }, 'a');
      _setConvActiveTabId(ids[0], 'a');
      _setConvActiveTabId(ids[1], 'a');
      return pending;
    }, ids);
    expect(switched).toMatchObject({ ok: false, code: 'target_changed' });
    const stale = await page.evaluate(async () => {
      const pending = executeBrowserAction({ action: 'snapshot', selector: '#late' }, 'a');
      await getActiveWebview('a').executeJavaScript(`history.pushState({}, '', '/other'); document.body.innerHTML = '<button id="late">Wrong page</button>'`);
      return pending;
    });
    expect(stale).toMatchObject({ ok: false, code: 'target_changed' });
    expect(JSON.stringify(stale)).not.toContain('Wrong page');
    expect(projects.map(p => p.counters.submissions)).toEqual([2, 0]);
    const create = (action, selector, value) => page.evaluate(args => executeBrowserAction(args, 'b'), {
      action, selector, value, target: 'internal', __faunaDraft: { origin: projects[1].origin, id: 'corrected' },
    });
    expect(await create('select', '#unit', '18')).toMatchObject({ edited: true, selectedLabel: 'Unit 18' });
    expect(await create('type', '#invoice_month', '2026-12')).toMatchObject({ retained: true });
    expect(await create('type', '#amount', '150000')).toMatchObject({ retained: true });
    expect(await create('submit', 'button')).toMatchObject({ submitted: true });
    expect((await read('b', '#created18 td')).text).toBe('150,000.00');
    expect(projects.map(p => p.counters.submissions)).toEqual([2, 1]);
  } finally {
    await app?.close();
    for (const { server, root } of projects) {
      server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}, 30000);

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
    const page = await openGuestWindow(app);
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
    expect(invalidFixture).toMatchObject({ ok: false, failedStep: 2, checks: [{ actual: '0px', expected: '6px' }] });
    expect(invalidFixture.snapshot).toMatchObject({ matched: 1, elements: [
      { selector: '#marker', x: expect.any(Number), y: expect.any(Number), width: 32, height: 32 },
    ] });
    expect(passedBrowserVerification(invalidFixture)).toBe(false);
    const fixedFixture = await sandbox._verifyBrowserJourney({ ...journey, url: journey.url + '?themed' }, 'a');
    expect(fixedFixture, JSON.stringify(fixedFixture)).toMatchObject({ ok: true, consoleChecked: true });
    expect(passedBrowserVerification(fixedFixture)).toBe(true);
    expect(fixedFixture).not.toHaveProperty('failedStep');
    const invoice = await sandbox._verifyBrowserJourney({ url: journey.url, steps: [
      { action: 'wait', selector: '#unit', property: 'visible' },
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
    const evaluate = js => run({ action: 'eval', js });
    expect(await evaluate('document.title;')).toMatchObject({ ok: true, result: 'Theme verification fixture' });
    expect(await evaluate('const el = document.querySelector("#marker"); return { width: el.offsetWidth };'))
      .toMatchObject({ ok: true, result: '{"width":32}' });
    expect(await evaluate('window.attempts = 0; throw new TypeError("missing peer");'))
      .toMatchObject({ ok: false, code: 'evaluation_exception', exception: 'TypeError', error: 'missing peer' });
    expect(await evaluate('(() => { window.attempts++; throw new SyntaxError("at runtime"); })()'))
      .toMatchObject({ ok: false, exception: 'SyntaxError' });
    expect(await evaluate('window.attempts')).toMatchObject({ ok: true, result: '1' });
    expect(await evaluate('void 0')).toMatchObject({ ok: false, code: 'no_return' });
    expect(await evaluate('')).toMatchObject({ ok: false, code: 'missing_js' });
    const snapshot = await run({ action: 'snapshot' });
    expect(JSON.stringify(snapshot)).not.toContain('private');
    const unit = snapshot.elements.find(el => el.selector === '#unit');
    expect(unit.options.map(o => o.value)).toEqual(['0', '150000']);
    await run({ action: 'snapshot', selector: '#amount' });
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
