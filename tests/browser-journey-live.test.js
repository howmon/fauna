import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { passedBrowserVerification } from '../lib/browser-verification.js';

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
    const wv = { getURL: () => page.url() }, tab = { wv, consoleLogs: [] };
    page.on('console', message => { if (message.type() === 'error') tab.consoleLogs.push({ level: 'error', text: message.text() }); });
    page.on('pageerror', error => tab.consoleLogs.push({ level: 'error', text: error.message }));
    const sandbox = vm.createContext({
      getActiveWebview: () => wv, _getConvTabs: () => [tab], openBrowserPane() {}, getConv: () => ({}),
      wvExec: async (_wv, code) => page.evaluate(code), setTimeout, Date,
      executeBrowserAction: async action => {
        if (action.action === 'navigate') await page.goto(action.url);
        else if (action.action === 'click') await page.locator(action.selector).click();
        else if (action.action === 'select') await page.locator(action.selector).selectOption(action.value);
        else throw new Error('Unsupported fixture action');
        return { ok: true };
      },
    });
    const source = fs.readFileSync(new URL('../public/js/browser.js', import.meta.url), 'utf8');
    const start = source.indexOf('var _browserJourneys =');
    const end = source.indexOf("\nif (typeof window !== 'undefined' && window.faunaApp?.onBrowserTool)", start);
    vm.runInContext(source.slice(start, end), sandbox);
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
  } finally {
    if (browser) await browser.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);
