import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const read = file => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const ui = read('public/js/ui.js');
const messageRenderer = ui.slice(ui.indexOf('function createMessageEl('), ui.indexOf('function sendButtonAction('));
let browser;

async function fixture({ count = 1000, virtual = true } = {}) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.abort());
  await page.setContent(`
    <select id="model-select"><option value="test">Test</option></select>
    <input id="sys-prompt-input"><div id="topbar-title"></div><textarea id="chat-input"></textarea>
    <div id="messages"><div id="messages-inner"></div></div>
  `);
  await page.addStyleTag({ content: read('public/css/styles.css') +
    '\n#messages{height:620px;max-height:620px;display:block;flex:none}body{display:block}#messages-inner{max-width:820px}.find-bar{z-index:10000}' });
  await page.addScriptTag({ path: path.join(process.cwd(), 'node_modules/marked/lib/marked.umd.js') });
  await page.addScriptTag({ content: `
    var state = { currentId: null, model: 'test', activeProjectId: null, artifacts: [], conversations: [] };
    var _codePreviewRegistry = {}, _wfContentStore = {}, _convCwd = {};
    var _promptHistIdx = -1, _promptHistDraft = '', _userScrolledUp = false;
    function escHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]); }
    function dbg() {}
    function sanitizeWriteFileBlocks(value) { return value; }
    function extractAndRenderFigmaExec() {}
    function extractAndRenderShellExec() {}
    function extractAndRenderBrowserActions() {}
    function extractAndRenderSaveInstruction() {}
    function extractArtifactsFromBuffer() {}
    function wrapInChainOfThought() {}
    function _showConvBrowserTabs() {}
    function updateSysScopeHint() {}
    function renderArtifactTabs() {}
    function setBusy() {}
    function renderContextArchiveDivider() { return '<div class="msg-body">Archived context</div>'; }
    function showMessages() { document.getElementById('messages').style.display = 'block'; }
    function showEmpty() { document.getElementById('messages').style.display = 'none'; }
    function forceScrollBottom() { _userScrolledUp = false; var el = document.getElementById('messages'); el.scrollTop = el.scrollHeight; }
    function scrollBottom() { if (!_userScrolledUp) forceScrollBottom(); }
    var hljs = { getLanguage: () => true, highlight: value => ({value:escHtml(value)}) };
    document.getElementById('messages').addEventListener('scroll', function() {
      _userScrolledUp = this.scrollHeight - this.scrollTop - this.clientHeight > 80;
    });
    ${messageRenderer}
  ` });
  for (const script of ['markdown', 'writefile', 'gen-ui', ...(virtual ? ['conversation-viewport'] : []), 'conversations', 'find-in-conv']) {
    await page.addScriptTag({ content: read(`public/js/${script}.js`) });
  }
  await page.evaluate(count => {
    renderConvList = function() {};
    state.conversations = ['one', 'two'].map(id => ({
      id, title: id, model: 'test',
      messages: Array.from({ length: count }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'History ' + i + ' needle-' + i + '\n\n' +
          ('Paragraph with **formatted text**, useful details and a [link](https://example.test).\n\n').repeat(6) +
          '\n```json\n{"message":' + i + '}\n```',
      })),
    }));
    loadConversation('one');
  }, count);
  await page.waitForTimeout(100);
  return { page, errors };
}

async function settle(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function metrics(page) {
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('HeapProfiler.collectGarbage');
    await session.send('Performance.enable');
    const [{ nodes }, { metrics }] = await Promise.all([
      session.send('Memory.getDOMCounters'), session.send('Performance.getMetrics'),
    ]);
    return { nodes, heap: metrics.find(metric => metric.name === 'JSHeapUsedSize').value };
  } finally { await session.detach(); }
}

describe('conversation viewport lifecycle', () => {
  beforeAll(async () => {
    const executablePath = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ].find(candidate => fs.existsSync(candidate));
    if (!executablePath) throw new Error('Chrome/Edge is required to verify message virtualization and retained memory.');
    browser = await chromium.launch({ executablePath, headless: true });
  });
  afterAll(async () => { if (browser) await browser.close(); });

  it('bounds actual DOM and preview buffers while traversing 1,000 messages, compared with eager rendering', async () => {
    const { page, errors } = await fixture();
    const eager = await fixture({ virtual: false });
    try {
      const saved = await page.evaluate(() => JSON.stringify(state.conversations));
      expect(await page.locator('.conv-viewport-row').count()).toBeGreaterThan(0);
      expect(await page.locator('.conv-viewport-row').count()).toBeLessThan(45);
      expect(await page.evaluate(() => document.getElementById('messages').style.display)).toBe('block');
      const before = await metrics(page);
      for (let cycle = 0; cycle < 3; cycle++) {
        await page.setViewportSize({ width: cycle === 1 ? 700 : 1000, height: 800 });
        for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
          await page.evaluate(fraction => {
            const el = document.getElementById('messages');
            el.scrollTop = (el.scrollHeight - el.clientHeight) * fraction;
          }, fraction);
          await page.waitForTimeout(35);
          await settle(page);
          expect(await page.locator('.conv-viewport-row').count()).toBeLessThan(45);
          const caches = await page.evaluate(() => ({
            buffers: Object.keys(_codePreviewRegistry).length,
            buttons: document.querySelectorAll('[data-code-id]').length,
          }));
          expect(caches.buffers).toBe(caches.buttons);
        }
      }
      const after = await metrics(page);
      await eager.page.evaluate(() => {
        const inner = getConvInner('one');
        inner.replaceChildren();
        getConv('one').messages.forEach(message => _appendConversationHistoryMessage('one', message, inner));
      });
      const baseline = await metrics(eager.page);
      expect(after.nodes).toBeLessThan(baseline.nodes * 0.15);
      expect(after.heap - before.heap).toBeLessThan(3 * 1024 * 1024);
      expect(await page.evaluate(() => JSON.stringify(state.conversations))).toBe(saved);
      expect(errors).toEqual([]);
      expect(eager.errors).toEqual([]);
      console.info('Conversation memory check:', JSON.stringify({ eager: baseline, virtualBefore: before, virtualAfter: after }));
    } finally { await page.close(); await eager.page.close(); }
  }, 30000);

  it('releases idle conversation DOM, restores scroll anchors and keeps an attached background stream alive', async () => {
    const { page, errors } = await fixture({ count: 300 });
    try {
      const savedAnchor = await page.evaluate(() => {
        const result = faunaConversationViewport.search('one', 'needle-77')[0];
        const node = faunaConversationViewport.reveal(result);
        faunaConversationViewport.clearSearch();
        return { text: node.textContent, top: node.getBoundingClientRect().top };
      });
      await settle(page);
      await page.evaluate(() => loadConversation('two'));
      await settle(page);
      expect(await page.locator('[data-conv-messages]').count()).toBe(1);
      await page.evaluate(() => loadConversation('one'));
      await settle(page);
      const restored = await page.evaluate(text => {
        const node = Array.from(document.querySelectorAll('.conv-viewport-row')).find(row => row.textContent === text);
        return node && node.getBoundingClientRect().top;
      }, savedAnchor.text);
      expect(restored).toBeDefined();
      expect(Math.abs(restored - savedAnchor.top)).toBeLessThan(3);
      await page.evaluate(() => {
        const conv = getConv('one');
        conv._streaming = true;
        const live = createMessageEl('ai');
        live.dataset.streamingLive = '1';
        live.id = 'live-owned';
        getConvInner('one').appendChild(live);
        window.liveReference = live;
        loadConversation('two');
      });
      await settle(page);
      expect(await page.evaluate(() => liveReference.isConnected && liveReference === document.getElementById('live-owned'))).toBe(true);
      expect(await page.locator('[data-conv-messages="one"] .conv-viewport-row').count()).toBe(0);
      await page.evaluate(() => {
        liveReference.querySelector('.msg-body').textContent = 'Background completion';
        const message = { role: 'assistant', content: 'Background completion' };
        getConv('one').messages.push(message);
        getConv('one')._streaming = false;
        delete liveReference.dataset.streamingLive;
        trackConversationMessageDOM('one', message, liveReference);
        releaseInactiveConversationDoms();
      });
      await settle(page);
      expect(await page.locator('[data-conv-messages]').count()).toBe(1);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 30000);

  it('does not relayout conversation history for composer keystrokes, but releases cleared message selections', async () => {
    const { page, errors } = await fixture();
    try {
      await page.evaluate(() => {
        const composer = document.createElement('textarea');
        composer.id = 'msg-input';
        document.body.appendChild(composer);
        composer.focus();
      });
      await settle(page);
      await page.waitForTimeout(50);
      await page.evaluate(() => {
        window.historyLayoutReads = 0;
        const original = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = function() {
          if (this.matches('#messages, .conv-message-list, .conv-viewport-row')) historyLayoutReads++;
          return original.call(this);
        };
      });
      const draft = 'Writing in the composer should not relayout conversation history.';
      await page.locator('#msg-input').pressSequentially(draft, { delay: 5 });
      await settle(page);
      const reads = await page.evaluate(() => historyLayoutReads);
      console.info('Conversation layout reads while typing:', reads);
      expect(await page.locator('#msg-input').inputValue()).toBe(draft);
      expect(reads).toBe(0);

      await page.evaluate(() => {
        const row = faunaConversationViewport.reveal(faunaConversationViewport.search('one', 'needle-77')[0]);
        faunaConversationViewport.clearSearch();
        window.selectedRow = row;
        getSelection().selectAllChildren(row.querySelector('.msg-body'));
      });
      await settle(page);
      await page.evaluate(() => forceScrollBottom());
      await settle(page);
      expect(await page.evaluate(() => selectedRow.isConnected)).toBe(true);
      await page.evaluate(() => getSelection().removeAllRanges());
      await settle(page);
      expect(await page.evaluate(() => selectedRow.isConnected)).toBe(false);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 30000);

  it('finds recycled messages without expanding the whole DOM and preserves live control listeners', async () => {
    const { page, errors } = await fixture();
    try {
      await page.evaluate(() => findInConversation.open());
      await page.locator('.find-bar input').fill('needle-17');
      await page.waitForFunction(() => document.querySelector('mark.find-hit-active')?.textContent === 'needle-17');
      expect(await page.locator('.conv-viewport-row').count()).toBeLessThan(45);
      await page.locator('.find-bar input').press('Enter');
      await page.waitForTimeout(30);
      expect(await page.locator('.conv-viewport-row').count()).toBeLessThan(45);
      await page.evaluate(() => findInConversation.close({ restoreFocus: false }));
      expect(await page.locator('mark.find-hit').count()).toBe(0);
      await page.evaluate(() => {
        document.querySelector('.find-bar input').value = '';
        const message = { role: 'assistant', _isHTML: true, content: '<span>Control label</span><input value="Original"><button id="control-button">Update</button>' };
        getConv('one').messages.splice(20, 0, message);
        syncConversationViewport('one');
        const row = faunaConversationViewport.reveal(faunaConversationViewport.search('one', 'Original')[0]);
        row.querySelector('#control-button').onclick = () => row.querySelector('input').value = 'Clicked';
        window.controlReference = row.querySelector('#control-button');
        row.querySelector('input').focus();
      });
      await page.evaluate(() => findInConversation.open());
      await page.locator('.find-bar input').fill('Control label');
      await page.waitForTimeout(120);
      await page.evaluate(() => findInConversation.close({ restoreFocus: false }));
      await page.locator('#control-button').click();
      expect(await page.locator('#control-button').evaluate(button => button === controlReference && button.previousElementSibling.value === 'Clicked')).toBe(true);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 30000);

  it('restores interactive state and disclosure state after recycling, and pins stateful frames', async () => {
    const { page, errors } = await fixture({ count: 300 });
    try {
      await page.evaluate(() => {
        const spec = { root: 'input', state: { name: 'Initial' }, elements: { input: { type: 'Input', props: { label: 'Name', value: { $bindState: '/name' } } } } };
        const message = { role: 'assistant', content: 'Stateful form\n```gen-ui\n' + JSON.stringify(spec) + '\n```\n\n<details><summary>More</summary>Details</details>\n\n<audio controls preload="none"></audio>' };
        getConv('one').messages.splice(20, 0, message);
        syncConversationViewport('one');
        const row = faunaConversationViewport.reveal(faunaConversationViewport.search('one', 'Stateful form')[0]);
        row.querySelector('input').value = 'Remember me';
        row.querySelector('input').dispatchEvent(new Event('input'));
        row.querySelector('details').open = true;
        const audio = row.querySelector('audio');
        audio.currentTime = 12;
        audio.volume = 0.25;
        audio.muted = true;
        audio.playbackRate = 1.5;
        faunaConversationViewport.clearSearch();
        window.formMessage = message;
        forceScrollBottom();
      });
      await page.waitForTimeout(80);
      expect(await page.locator('.gui-root input').count()).toBe(0);
      await page.evaluate(() => faunaConversationViewport.reveal(faunaConversationViewport.search('one', 'Stateful form')[0]));
      expect(await page.locator('.gui-root input').inputValue()).toBe('Remember me');
      expect(await page.locator('.gui-root').evaluate(root => root.closest('.msg').querySelector('details').open)).toBe(true);
      expect(await page.locator('audio').evaluate(audio => ({
        time: audio.currentTime, volume: audio.volume, muted: audio.muted, rate: audio.playbackRate,
      }))).toEqual({ time: 12, volume: 0.25, muted: true, rate: 1.5 });
      await page.evaluate(() => {
        const row = document.querySelector('.gui-root').closest('.msg');
        const iframe = document.createElement('iframe');
        iframe.srcdoc = '<input value="Keep frame state">';
        row.appendChild(iframe);
        window.frameReference = iframe;
        faunaConversationViewport.clearSearch();
        loadConversation('two');
      });
      await settle(page);
      expect(await page.evaluate(() => frameReference.isConnected)).toBe(true);
      expect(await page.locator('[data-conv-messages="one"] .conv-viewport-row').count()).toBe(1);
      await page.evaluate(() => loadConversation('one'));
      await settle(page);
      expect(await page.evaluate(() => frameReference === document.querySelector('[data-conv-messages="one"] iframe'))).toBe(true);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  }, 30000);
});
