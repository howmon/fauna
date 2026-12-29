import fs from 'node:fs';
import path from 'node:path';
import { chromium, _electron } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const read = file => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const ui = read('public/js/ui.js');
const messageRenderer = ui.slice(ui.indexOf('function createMessageEl('), ui.indexOf('function sendButtonAction('));
const scrollController = ui.slice(ui.indexOf('var _userScrolledUp = false;'), ui.indexOf('// ── Copy & Regen'));
let browser;

async function fixture({ count = 1000, virtual = true, existingPage } = {}) {
  const page = existingPage || await browser.newPage({ viewport: { width: 1000, height: 800 } });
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
    var _promptHistIdx = -1, _promptHistDraft = '';
    function escHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]); }
    function dbg() {}
    function showToast() {}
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
    var hljs = { getLanguage: () => true, highlight: value => ({value:escHtml(value)}) };
    ${scrollController}
    document.dispatchEvent(new Event('DOMContentLoaded'));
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

  it('branches from the latest saved message even when the sidebar is stale or a save is in flight', async () => {
    const { page, errors } = await fixture({ count: 4 });
    try {
      await page.evaluate(() => {
        window.requests = [];
        window.notices = [];
        window.showToast = text => notices.push(text);
        window.saveConversations = () => {};
        const source = getConv('one');
        document.body.insertAdjacentHTML('afterbegin', _convRowHtml(source));
        let saved = structuredClone(source);
        window.fetch = async (url, opts) => {
          requests.push(opts.method);
          if (opts.method === 'PUT') {
            await new Promise(resolve => { window.finishSave = resolve; });
            saved = JSON.parse(opts.body);
            return Response.json({ ok: true });
          }
          const index = JSON.parse(opts.body || '{}').messageIndex;
          const messages = saved.messages.slice(0, index == null ? undefined : index + 1);
          return Response.json({ conversation: { ...saved, id: 'branch', messages } });
        };
        _syncConvToServer('one');
      });
      const button = page.getByTitle('Branch conversation');
      await page.locator('.conv-item').hover({ timeout: 1200 });
      await button.click({ timeout: 1200 });
      expect(await page.evaluate(() => requests)).toEqual(['PUT']);
      await page.evaluate(() => finishSave());
      await page.waitForFunction(() => notices.length > 0, null, { timeout: 1200 });
      expect(await page.evaluate(() => notices)).toEqual(['Conversation branched']);
      expect(await page.evaluate(() => getConv('branch').messages.length)).toBe(4);
      await page.evaluate(() => {
        getConv('one').messages = [];
        loadConversation('two');
      });
      await button.click({ timeout: 1200 });
      await page.waitForFunction(() => state.currentId === 'branch', null, { timeout: 1200 });
      expect(await page.evaluate(() => getConv('branch').messages.length)).toBe(4);
      expect(await page.evaluate(() => requests)).toEqual(['PUT', 'POST', 'POST']);
      await page.evaluate(async () => {
        window.fetch = async (url, opts) => {
          requests.push(opts.method);
          return new Response(null, { status: 413 });
        };
        _syncConvToServer('two');
        await forkConversation('two');
      });
      expect(await page.evaluate(() => notices.at(-1))).toContain('413');
      expect(await page.evaluate(() => requests)).toEqual(['PUT', 'POST', 'POST', 'PUT']);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('excludes ten minutes asleep from the watchdog without disabling detection of actual stalls', async () => {
    const page = await browser.newPage();
    try {
      await page.clock.install();
      const chat = read('public/js/chat.js');
      await page.addScriptTag({ content: `
        var conv = { _streaming: true };
        var state = { conversations: [conv] };
        window.faunaApp = { onChatSuspend(fn) { window.suspend = fn; }, onChatWake(fn) { window.wake = fn; } };
        var runController = new AbortController();
        var _stallWarnTimer, _stallAbortTimer, _lastStreamActivityAt, _stalledByWatchdog;
        function _showInlineNotice() {}
        function _ensureStreamingStatus() {}
        ${chat.slice(chat.indexOf('function _clearStreamWatchdog('), chat.indexOf('function _setLiveToolOutputOpen('))}
        ${read('public/js/chat-recovery.js')}
        conv._touchChatWatchdog = _touchStreamActivity;
        _touchStreamActivity();
        suspend();
      ` });
      await page.clock.fastForward(600000);
      expect(await page.evaluate(() => runController.signal.aborted)).toBe(false);
      await page.evaluate(() => { wake(); wake(); });
      await page.clock.fastForward(181000);
      expect(await page.evaluate(() => runController.signal.aborted)).toBe(true);
    } finally { await page.close(); }
  });

  it('rejoins a saved chat across repeated wake notifications and commits the original turn once', async () => {
    const { page, errors } = await fixture({ count: 3 });
    try {
      await page.addScriptTag({ content: read('public/js/chat-recovery.js') });
      await page.evaluate(() => {
        window.saveConversations = window._syncConvToServer = () => {};
        const conv = getConv('one');
        Object.assign(conv.messages.at(-1), { turnId: 't', chatRunId: 'r' });
        window.requests = [];
        window.fetch = async url => {
          if (url === '/api/conversations/two/kanban') return Response.json([]);
          requests.push(url);
          return Response.json({ id: 'r', turnId: 't', conversationId: 'one', cursor: requests.length,
            status: requests.length === 1 ? 'running' : 'completed', content: requests.length === 1 ? 'In progress' : 'All done' });
        };
        restoreForegroundChats();
        restoreForegroundChats();
      });
      await page.waitForFunction(() => getConv('one')._attachedChat?.cursor === 1);
      await page.evaluate(() => {
        loadConversation('two');
        wakeForegroundChats();
        wakeForegroundChats();
      });
      await page.waitForFunction(() => !getConv('one')._streaming);
      const result = await page.evaluate(() => {
        restoreForegroundChats();
        return { requests, current: state.currentId, messages: getConv('one').messages.slice(3) };
      });
      expect(result.current).toBe('two');
      expect(result.requests).toHaveLength(2);
      expect(result.requests.every(url => url.startsWith('/api/agent-runs/r/chat-view?'))).toBe(true);
      expect(result.messages).toEqual([expect.objectContaining({ turnId: 't', role: 'assistant', content: 'All done' })]);
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'keeps drafts, delayed attachments and artifacts with the owning project across quick chat switches (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    const { page, errors } = await fixture({ count: 2, existingPage: application ? await application.firstWindow() : undefined });
    try {
      await page.evaluate(() => Object.defineProperty(window, 'localStorage', { value: { getItem: () => null } }) && true);
      await page.addScriptTag({ content: read('public/js/artifacts.js') });
      await page.addScriptTag({ content: ui.slice(ui.indexOf('async function _processSingleAttachment('), ui.indexOf('function removeAttachment(')) });
      const result = await page.evaluate(async () => {
        window.saveConversations = () => {};
        window.renderAttachBar = () => {};
        window.renderArtifactTabs = () => {};
        window._queueArtifactSnapshotObject = () => {};
        window.setActiveProject = id => { state.activeProjectId = id; };
        const input = document.createElement('textarea');
        input.id = 'msg-input';
        document.body.appendChild(input);
        getConv('one').projectId = state.activeProjectId = 'A';
        getConv('two').projectId = 'B';
        state.conversations.push({ id: 'quick', messages: [], model: 'test' });
        state.pendingAttachments = [];
        state.projects = [{ id: 'A', sources: [{ type: 'local', path: '/A' }] }];
        state.projectContextEnabled = { original: true };
        input.value = 'Draft A';
        const execution = captureExecution(getConv('one'), []);
        let resolve;
        window._normalizeImageAttachment = () => new Promise(done => { resolve = done; });
        const reading = handleFiles([{ name: 'a.png', type: 'image/png' }]);
        loadConversation('two');
        input.value = 'Draft B';
        addAttachment({ type: 'file', name: 'b.txt' });
        loadConversation('quick');
        const quick = captureExecution(getConv('quick'), state.pendingAttachments);
        resolve({ name: 'a.png', type: 'image' });
        await reading;
        addArtifact({ type: 'text', title: 'Output A', content: 'example', convId: 'one' });
        const snapshot = () => [input.value, state.pendingAttachments.map(a => a.name), state.artifacts.map(a => a.title)];
        const empty = snapshot();
        loadConversation('two');
        const b = snapshot();
        loadConversation('one');
        return { empty, b, a: snapshot(), quick, execution };
      });
      expect(result.execution).toMatchObject({ conversationId: 'one', projectId: 'A', cwd: '/A', contextIds: ['original'] });
      expect(result.quick).toMatchObject({ projectId: null, attachments: [], contextIds: [], cwd: '' });
      expect(result.empty).toEqual(['', [], []]);
      expect(result.b).toEqual(['Draft B', ['b.txt'], []]);
      expect(result.a).toEqual(['Draft A', ['a.png'], ['Output A']]);
      expect(errors).toEqual([]);
    } finally {
      if (application) await application.close();
      else await page.close();
    }
  });

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'keeps Copy and Retry in reach when hovering midway through a long user message (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    const { page, errors } = await fixture({ count: 2, existingPage: application ? await application.firstWindow() : undefined });
    try {
      await page.addScriptTag({ content: ui.slice(ui.indexOf('function copyMsg('), ui.indexOf('function regenMsg(')) });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
        window.showToast = () => {};
        const row = document.querySelector('.msg.user');
        row.querySelector('.msg-body').innerText = 'A long prompt\n'.repeat(100) + 'Last line';
      });
      await settle(page);
      const row = page.locator('.msg.user').first();
      await row.evaluate(el => el.scrollIntoView({ block: 'center' }));
      await settle(page);
      await row.locator('.msg-body').hover();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.msg.user .msg-actions')).opacity === '1');
      const visibleActions = await row.evaluate(el => [...el.querySelectorAll('.msg-action-btn')].filter(button => {
        const rect = button.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button;
      }).map(button => button.textContent));
      expect(visibleActions).toEqual(['Copy', 'Retry']);
      await row.getByRole('button', { name: 'Copy', exact: true }).click();
      expect(await page.evaluate(() => window.copied)).toBe('A long prompt\n'.repeat(100) + 'Last line');
      expect(errors).toEqual([]);
    } finally {
      if (application) await application.close();
      else await page.close();
    }
  });

  it('pages saved observations as plain text and keeps the open source through a trace refresh', async () => {
    const { page, errors } = await fixture({ count: 2 });
    try {
      await page.addScriptTag({ content: read('public/js/runs.js') });
      await page.evaluate(async () => {
        document.body.insertAdjacentHTML('beforeend', '<div id="run-trace"></div>');
        window.fetch = async url => ({ ok: true, json: async () => {
          if (url.endsWith('/events')) return [{ id: 4, type: 'evidence.stored' }];
          if (url === '/api/agent-runs/r/evidence/4?offset=0') return { content: '<b>test</b>', hasMore: true, nextOffset: 11 };
          if (url === '/api/agent-runs/r/evidence/4?offset=11') return { content: 'last page', hasMore: false };
          return { run: { id: 'r', status: 'completed' } };
        } });
        await openRunTrace('r');
      });
      await page.getByText('evidence.stored').click();
      await page.getByText('View saved output').click();
      expect(await page.locator('#run-trace').innerText()).toContain('<b>test</b>');
      await page.evaluate(() => openRunTrace('r', true));
      await page.getByText('Next page').click();
      expect(await page.locator('#run-trace').innerText()).toContain('last page');
      expect(errors).toEqual([]);
    } finally { await page.close(); }
  });

  it('routes a hidden permission request to its own Runs entry without approving on navigation', async () => {
    const { page, errors } = await fixture({ count: 2 });
    try {
      const chat = read('public/js/chat.js');
      await page.addScriptTag({ content: read('public/js/runs.js') });
      await page.addScriptTag({ content: `
        document.body.insertAdjacentHTML('beforeend', '<div id="runs-list"></div><div id="runs-summary"></div><div id="run-trace"></div>');
        var conv = getConv('one'), posted = [];
        function isActive() { return state.currentId === conv.id; }
        var run = { id: 'owner-run', status: 'paused', conversationId: conv.id, projectId: 'project-one', kind: 'chat',
          pause: { type: 'approval', id: 'ask', status: 'pending', expiresAt: Date.now() + 60000,
            payload: { toolName: 'fauna_browser', args: { action: 'evaluate', script: 'document.title' } } } };
        window.fetch = async (url, options) => {
          if (options?.method === 'POST') {
            posted.push({ url, ...JSON.parse(options.body) });
            run.status = 'running';
          }
          return { ok: true, json: async () => url.endsWith('/events') ? [] : url.endsWith('/analytics') ? {}
            : url.endsWith('/agent-runs') ? [run] : { run } };
        };
        function handlePermission(evt) {
          ${chat.slice(chat.indexOf("if (evt.type === 'tool_permission_resolved' &&"),
            chat.indexOf("if (evt.type === 'context_compacting')"))}
        }
        loadConversation('two');
        handlePermission({ type: 'tool_permission_request', callId: 'ask', durable: true, name: 'fauna_browser' });
      ` });
      expect(await page.evaluate(() => typeof conv._deferPermission)).toBe('function');
      expect(await page.locator('[data-act="allow"]').count()).toBe(0);
      await page.evaluate(() => renderRunsPage());
      await page.getByText('Needs approval').click();
      expect(await page.locator('#run-trace').innerText()).toContain('project-one');
      expect(await page.evaluate(() => posted)).toEqual([]);
      await page.getByText('Allow once').click();
      expect(await page.evaluate(() => posted)).toEqual([
        { url: '/api/agent-runs/owner-run/pauses/ask/resolve', decision: 'allow' },
      ]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('restores queued text in order after reload without persisting attachments, permissions or automatic execution', async () => {
    const page = await browser.newPage();
    const chat = read('public/js/chat.js');
    const initialize = async () => {
      await page.unrouteAll();
      await page.route('http://localhost/queue', route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
      await page.goto('http://localhost/queue');
      await fixture({ count: 2, existingPage: page });
      await page.addScriptTag({ content: `
        ${chat.slice(0, chat.indexOf('async function gatherSystemContext('))}
        ${chat.slice(chat.indexOf('async function sendMessage('), chat.indexOf('async function runMultiChipComposition('))}
        document.body.insertAdjacentHTML('beforeend', '<div id="message-queue"></div><textarea id="msg-input"></textarea>');
        var input = document.getElementById('msg-input');
        function _hasActiveConversationWork() { return true; }
        function resizeTextarea() {}
        function clearAttachments() { state.pendingAttachments = []; }
        function saveConversations() {}
        function bumpConvToTop() {}
        async function gatherSystemContext() { return ''; }
        async function _buildLiveBrowserAttachmentContext() { return ''; }
        function streamResponse(conv, execution, item) {
          window.dispatched = [conv.id, execution.model, item.text, item.queueId];
        }
        state.pendingAttachments = [];
        loadConversation('one');
      ` });
    };
    try {
      await initialize();
      const data = await page.evaluate(async () => {
        getConv('one')._streaming = true;
        document.getElementById('sys-prompt-input').value = 'private prompt';
        input.value = 'First';
        await sendMessage();
        state.pendingAttachments = [{ type: 'image', name: 'invoice.png', base64: 'private bytes' }];
        input.value = 'Second';
        await sendMessage();
        return JSON.stringify(localStorage);
      });
      expect(data).toContain('invoice.png');
      expect(data).not.toContain('private');
      await initialize();
      expect(await page.locator('#message-queue > div').allTextContents()).toEqual([
        expect.stringContaining('Paused · First'), expect.stringContaining('Reattach before sending · Second'),
      ]);
      await page.evaluate(() => loadConversation('two'));
      expect(await page.locator('#message-queue > div').count()).toBe(0);
      await page.evaluate(() => loadConversation('one'));
      await page.getByText('Move to draft').click();
      expect(await page.locator('#msg-input').inputValue()).toBe('Second');
      const queueId = await page.evaluate(() => {
        state.model = 'current-model';
        return getConv('one')._messageQueue[0].queueId;
      });
      await page.getByText('Resume queue').click();
      await page.waitForFunction(() => window.dispatched, null, { timeout: 3000 });
      expect(await page.evaluate(() => window.dispatched)).toEqual(['one', 'current-model', 'First', queueId]);
      expect(await page.locator('#msg-input').inputValue()).toBe('Second');
      // The stub never acknowledged admission. The queued item must still be recoverable.
      await initialize();
      await page.getByText('Remove', { exact: true }).click();
      await initialize();
      expect(await page.locator('#message-queue > div').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'queues Enter during a long run and steers without starting a second stream (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    const { page, errors } = await fixture({ count: 2, existingPage: application ? await application.firstWindow() : undefined });
    try {
      const chat = read('public/js/chat.js');
      await page.addScriptTag({ content: `
        ${ui.slice(ui.indexOf('function _hasActiveConversationWork('), ui.indexOf('function setBusy('))}
        ${chat.slice(0, chat.indexOf('async function gatherSystemContext('))}
        ${chat.slice(chat.indexOf('async function sendMessage('), chat.indexOf('async function runMultiChipComposition('))}
        document.body.insertAdjacentHTML('beforeend', '<div id="message-queue"></div><textarea id="msg-input"></textarea>');
        var input = document.getElementById('msg-input'), sent = [];
        ${ui.slice(ui.indexOf("input.addEventListener('keydown', e => {"), ui.indexOf('function handlePromptHistory('))}
        function saveConversations() {}
        function bumpConvToTop() {}
        function resizeTextarea() {}
        function clearAttachments() { state.pendingAttachments = []; }
        function showToast() {}
        async function gatherSystemContext() { return ''; }
        function streamResponse(conv) {
          sent.push([conv.id, conv.messages.at(-1)._displayText]);
          return new Promise(resolve => window.finish = resolve);
        }
        window.fetch = async (url, options) => {
          if (!options.body) return { ok: true, json: async () => ({ run: {
            id: 'run-a', conversationId: 'one', status: 'completed', controls: [{ ...control, status: 'applied' }]
          } }) };
          window.control = { url, ...JSON.parse(options.body) };
          if (!window.firstSteer) {
            window.firstSteer = control.payload.clientId;
            throw new TypeError('Lost steering receipt');
          }
          return { ok: true };
        };
        Object.assign(getConv('one'), { _streaming: true, _streamingStart: Date.now()-120000, _activeRunId: 'run-a' });
        state.pendingAttachments = [];
      ` });
      const input = page.locator('#msg-input');
      for (const text of ['Next task', 'Use totals', 'Last task']) {
        await input.fill(text);
        await input.press('Enter');
      }
      expect(await input.inputValue()).toBe('');
      expect(await page.locator('#message-queue > div').count()).toBe(3);
      const row = page.locator('#message-queue > div').nth(1);
      const contrast = await row.evaluate(el => {
        const ctx = document.createElement('canvas').getContext('2d');
        function luminance(color) {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
          if (a !== 255) throw new Error('Expected an opaque queue button');
          return [r, g, b].reduce((sum, channel, i) => {
            const c = channel / 255;
            return sum + [0.2126, 0.7152, 0.0722][i] * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
          }, 0);
        }
        const ratios = [];
        for (const theme of ['light', 'dark']) {
          for (const preset of ['cyber', 'minimal', 'ember', 'violet', 'clean']) {
            Object.assign(document.documentElement.dataset, { theme, preset });
            for (const button of el.querySelectorAll('button')) {
              const style = getComputedStyle(button);
              const a = luminance(style.color), b = luminance(style.backgroundColor);
              ratios.push((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05));
            }
          }
        }
        return Math.min(...ratios);
      });
      expect(contrast).toBeGreaterThanOrEqual(4.5);
      const steer = row.getByRole('button', { name: 'Steer' });
      await row.getByRole('button', { name: 'Remove' }).focus();
      await page.keyboard.press('Shift+Tab');
      expect(await steer.evaluate(b => b === document.activeElement && getComputedStyle(b).outlineStyle === 'solid')).toBe(true);
      await page.keyboard.press('Enter');
      await page.locator('#message-queue > div').nth(1).getByText('Steer', { exact: true }).click();
      expect(await page.evaluate(() => control.payload.clientId === firstSteer)).toBe(true);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => window.control)).toMatchObject({
        url: '/api/agent-runs/run-a/controls', action: 'steer', payload: { text: 'Use totals' },
      });
      await page.evaluate(async () => {
        const conv = getConv('one');
        await reconcileMessageSteers(conv, 'run-a', () => true);
        if (conv._messageQueue.length !== 2) throw new Error('Applied steering was not recovered');
        applyMessageSteer(conv, control.payload);
        loadConversation('two');
        conv._streaming = false;
        scheduleMessageQueue(conv);
      });
      await input.fill('Unsent draft B');
      await page.waitForFunction(() => sent.length === 1, null, { timeout: 3000 });
      expect(await page.evaluate(() => sent)).toEqual([['one', 'Next task']]);
      await page.evaluate(() => finish());
      await page.waitForFunction(() => sent.length === 2, null, { timeout: 3000 });
      expect(await page.evaluate(() => sent)).toEqual([['one', 'Next task'], ['one', 'Last task']]);
      expect(await page.evaluate(() => getConv('one').messages.filter(m => m.content === 'Use totals').length)).toBe(1);
      expect(await input.inputValue()).toBe('Unsent draft B');
      expect(await page.evaluate(async () => {
        const conv = getConv('one');
        conv._messageQueue = [{ steerRunId: 'run-a', steerId: 'missing', text: 'Unconfirmed', attachments: [] }];
        window.fetch = async () => ({ ok: false, status: 503 });
        await reconcileMessageSteers(conv, 'run-a', () => true);
        return [conv._queuePaused, conv._messageQueue.length];
      })).toEqual([true, 1]);
      expect(errors).toEqual([]);
    } finally {
      if (application) await application.close();
      else await page.close();
    }
  });

  it('retries an earlier user message with its own attachments without replacing history or the draft', async () => {
    const { page, errors } = await fixture({ count: 4 });
    try {
      const chat = read('public/js/chat.js');
      await page.addScriptTag({ content: `
        ${ui.slice(ui.indexOf('function _hasActiveConversationWork('), ui.indexOf('function setBusy('))}
        ${chat.slice(0, chat.indexOf('async function gatherSystemContext('))}
        ${chat.slice(chat.indexOf('async function sendMessage('), chat.indexOf('async function runMultiChipComposition('))}
        async function gatherSystemContext() { return ''; }
        function saveConversations() {}
        function bumpConvToTop() {}
        function streamResponse(conv) { window.sent = conv.messages.at(-1); }
      ` });
      await page.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', '<textarea id="msg-input">Unsent draft</textarea>');
        state.pendingAttachments = [{ type: 'file', name: 'draft.txt' }];
        const original = getConv('one').messages[0];
        original._displayText = 'Check this\nplease\n\n```\n// File: a.txt\nhello\n```';
        original.content = original._displayText + '\n\n[Current date and time: yesterday]';
        original.attachments = [{ type: 'file', name: 'a.txt', content: 'hello' }];
        loadConversation('two');
        loadConversation('one');
      });
      const first = page.locator('.msg.user').first();
      await first.hover();
      await first.getByRole('button', { name: 'Retry' }).click();
      await page.waitForFunction(() => window.sent, null, { timeout: 2000 });
      const result = await page.evaluate(() => ({
        sent: window.sent, pending: state.pendingAttachments, history: getConv('one').messages.map(m => m.role),
      }));
      expect(result.history).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
      expect(result.sent.content).toMatch(/^Check this\nplease\n\n```\n\/\/ File: a.txt/);
      expect(result.sent.content.match(/\/\/ File:/g)).toHaveLength(1);
      expect(result.sent.content).not.toContain('yesterday');
      expect(result.sent.attachments.map(a => a.name)).toEqual(['a.txt']);
      expect(result.pending.map(a => a.name)).toEqual(['draft.txt']);
      expect(await page.inputValue('#msg-input')).toBe('Unsent draft');
      expect(await page.locator('.msg.ai').getByText('Retry').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'keeps the project file menu usable during streaming chat scrolls (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    const { page, errors } = await fixture({ count: 8, existingPage: application ? await application.firstWindow() : undefined });
    try {
      await page.addScriptTag({ content: read('public/js/projects.js') });
      await page.evaluate(() => {
        document.body.insertAdjacentHTML('beforeend', `<div id="proj-sp-tree" style="position:fixed;top:0;left:0;width:200px;height:100px;overflow:auto;z-index:10">
          <div class="proj-file-row proj-tree-dir-row" data-dir-path="docs">docs</div>
          <div class="proj-file-row" data-file-path="file.js">file.js</div><div style="height:400px"></div></div>`);
        _treeBindContextMenu(_projSidebarTreeState);
        window._treeCopyRelPath = path => { window.copiedPath = path; };
        getConv('one')._streaming = true;
        forceScrollBottom();
      });
      await settle(page);
      const menu = page.locator('.proj-ctx-menu');
      await page.locator('[data-dir-path="docs"]').click({ button: 'right' });
      await settle(page);
      expect(await menu.isVisible()).toBe(true);
      const moved = await page.evaluate(() => {
        const messages = document.getElementById('messages');
        const before = messages.scrollTop;
        getConvInner('one').insertAdjacentHTML('beforeend', '<div data-streaming-live="1" style="height:300px">Agent output</div>');
        scrollBottom();
        return messages.scrollTop > before;
      });
      await settle(page);
      expect(moved).toBe(true);
      expect(await menu.isVisible()).toBe(true);
      await menu.getByText('Copy Relative Path').click();
      expect(await page.evaluate(() => window.copiedPath)).toBe('docs');
      expect(await menu.count()).toBe(0);
      await page.locator('[data-file-path="file.js"]').click({ button: 'right' });
      await settle(page);
      expect(await menu.isVisible()).toBe(true);
      await page.locator('#proj-sp-tree').evaluate(tree => { tree.scrollTop = 40; });
      await settle(page);
      expect(await menu.count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      if (application) await application.close();
      else await page.close();
    }
  });

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'lets small upward wheel gestures escape the streaming bottom and keeps the reading position (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    let page;
    try {
      const current = await fixture({ count: 300, existingPage: application ? await application.firstWindow() : undefined });
      page = current.page;
      await page.evaluate(() => {
        const live = createMessageEl('ai');
        live.id = 'scroll-live';
        live.dataset.streamingLive = '1';
        live.querySelector('.msg-body').textContent = 'Streaming reply';
        getConvInner('one').appendChild(live);
        forceScrollBottom();
      });
      await settle(page);
      const bottom = await page.locator('#messages').evaluate(el => el.scrollTop);
      await page.locator('#messages').hover();
      await page.mouse.wheel(0, -12);
      await page.waitForTimeout(100);
      await settle(page);
      const reading = await page.locator('#messages').evaluate(el => el.scrollTop);
      expect(bottom - reading).toBeGreaterThan(6);
      expect(await page.evaluate(() => {
        faunaConversationViewport.savePosition('one');
        forceScrollBottom();
        return faunaConversationViewport.restorePosition('one');
      })).toBe(true);
      await settle(page);
      expect(await page.locator('#messages').evaluate((el, top) => Math.abs(el.scrollTop - top), reading)).toBeLessThan(2);
      for (let index = 0; index < 6; index++) {
        await page.evaluate(() => {
          document.querySelector('#scroll-live .msg-body').textContent += '\n\n' + 'More streamed text. '.repeat(15);
          scrollBottom();
          faunaConversationViewport.refresh();
        });
        await settle(page);
      }
      expect(await page.locator('#messages').evaluate((el, top) => Math.abs(el.scrollTop - top), reading)).toBeLessThan(2);
      await page.mouse.wheel(0, 10000);
      await page.waitForTimeout(100);
      await settle(page);
      await page.evaluate(() => {
        document.querySelector('#scroll-live .msg-body').textContent += '\n\n' + 'Follow again. '.repeat(30);
        scrollBottom();
      });
      await settle(page);
      expect(await page.locator('#messages').evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
      expect(current.errors).toEqual([]);
    } finally {
      if (application) await application.close();
      else if (page) await page.close();
    }
  }, 30000);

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

  it.each(['chromium', ...(process.platform === 'darwin' ? ['electron'] : [])])(
    'expands a compacted live response with Show full and restores its state (%s)', async engine => {
    const application = engine === 'electron' ? await _electron.launch({
      args: [path.join(process.cwd(), 'tests/fixtures/conversation-viewport-electron.cjs')],
    }) : null;
    let page;
    try {
      const current = await fixture({ count: 30, existingPage: application ? await application.firstWindow() : undefined });
      page = current.page;
      const paragraphs = Array.from({ length: 236 }, (_, index) =>
        'Response line ' + index + ': ' + 'Full response text remains available. '.repeat(3));
      const example = '```json\n' + JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8], null, 2) + '\n```';
      const source = [paragraphs[0], '---', example, '---', ...paragraphs.slice(1)].join('\n\n');
      await page.evaluate(content => {
        const message = { role: 'assistant', content };
        getConv('one').messages.push(message);
        const row = createMessageEl('ai');
        row.querySelector('.msg-body').innerHTML = renderMarkdown(content);
        getConvInner('one').appendChild(row);
        extractAndRenderGenUI(content, row, true);
        wrapInActivityDetails(row);
        compactProcessClusters(row);
        compactLongAssistantMessage(row, content);
        trackConversationMessageDOM('one', message, row);
        forceScrollBottom();
      }, source);
      await settle(page);
      expect(await page.locator('.long-response-content').isVisible()).toBe(false);
      expect(await page.locator('.long-response-details').evaluate(el =>
        el.parentElement.querySelectorAll(':scope > hr, :scope > .cot-block').length)).toBe(0);
      expect(await page.locator('.long-response-details').evaluate(disclosure => disclosure.getBoundingClientRect().height)).toBeLessThan(100);
      await page.locator('.long-response-action').click();
      await settle(page);
      expect(await page.locator('.long-response-details').getAttribute('data-expanded')).toBe('1');
      expect(await page.locator('.long-response-toggle').getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('.long-response-content').isVisible()).toBe(true);
      expect(await page.locator('.long-response-content').evaluate(content => content.getBoundingClientRect().height)).toBeGreaterThan(100);
      expect(await page.locator('.long-response-content').textContent()).toContain('Response line 235:');
      expect(await page.locator('.long-response-content > hr + .cot-block + hr').count()).toBe(1);
      expect(await page.locator('.long-response-toggle').evaluate(button =>
        button.getAttribute('aria-controls') === button.parentElement.querySelector('.long-response-content').id)).toBe(true);
      await page.locator('.long-response-toggle').press('Space');
      expect(await page.locator('.long-response-content').isVisible()).toBe(false);
      await page.locator('.long-response-toggle').press('Enter');
      expect(await page.locator('.long-response-content').isVisible()).toBe(true);
      await page.evaluate(() => loadConversation('two'));
      await settle(page);
      expect(await page.locator('[data-conv-messages="one"]').count()).toBe(0);
      await page.evaluate(() => loadConversation('one'));
      await settle(page);
      expect(await page.locator('.long-response-toggle').getAttribute('aria-expanded')).toBe('true');
      expect(await page.locator('.long-response-content').isVisible()).toBe(true);
      expect(await page.locator('.long-response-content > hr').count()).toBe(2);
      expect(current.errors).toEqual([]);
    } finally {
      if (page) await page.close();
      if (application) await application.close();
    }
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
