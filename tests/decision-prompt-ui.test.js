import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { chromium } from 'playwright-core';

const componentSource = fs.readFileSync(path.join(process.cwd(), 'public/js/decision-prompt.js'), 'utf8');
const chatSource = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
const conversationsSource = fs.readFileSync(path.join(process.cwd(), 'public/js/conversations.js'), 'utf8');
const htmlSource = fs.readFileSync(path.join(process.cwd(), 'public/index.html'), 'utf8');
const cssSource = fs.readFileSync(path.join(process.cwd(), 'public/css/styles.css'), 'utf8');
const browserExecutablePath = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(file => fs.existsSync(file));

describe('decision prompt composer replacement', () => {
  it('keeps the native editor and selection during live GenUI updates and decision refreshes', async context => {
    if (!browserExecutablePath) { context.skip('No installed browser.'); return; }
    const browser = await chromium.launch({ executablePath: browserExecutablePath, headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent('<div id="root"></div><div id="decision-prompt-host"></div><div id="input-wrap"><textarea id="msg-input"></textarea></div>');
      await page.addScriptTag({ content: componentSource });
      await page.addScriptTag({ path: path.join(process.cwd(), 'public/js/gen-ui.js') });
      await page.evaluate(() => {
        window.escHtml = text => String(text);
        renderGenUI({ root: 'alert', state: { note: '' }, elements: {
          alert: { type: 'Alert', props: { message: { $state: '/note' } }, children: ['list'] },
          list: { type: 'List', props: { items: [{ $state: '/note' }] }, children: ['editor'] },
          editor: { type: 'Textarea', props: { value: { $bindState: '/note' } } },
        } }, document.getElementById('root'));
        window.editor = document.querySelector('#root textarea');
        editor.focus();
      });
      await page.keyboard.type('First line');
      await page.keyboard.press('Enter');
      await page.keyboard.type('Last');
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.type('!');
      expect(await page.evaluate(() => [document.activeElement === editor, editor.selectionStart,
        editor.value, document.getElementById('root')._genUiState.get('/note'),
        document.querySelector('.gui-alert-msg')?.textContent, document.querySelector('.gui-list li')?.textContent]))
        .toEqual([true, 15, ...Array(4).fill('First line\nLas!t')]);
      await page.evaluate(() => {
        window.conv = { id: 'a', _streaming: true };
        window.action = { kind: 'model-input', prompt: 'Which project?' };
        renderDecisionPrompt(action, conv);
      });
      await page.keyboard.type('North');
      await page.keyboard.press('ArrowLeft');
      await page.evaluate(() => { conv._streaming = false; renderDecisionPrompt({ ...action }, conv); });
      await page.keyboard.type('!');
      expect(await page.locator('form textarea').inputValue()).toBe('Nort!h');
      expect(await page.locator('form button[type=submit]').isEnabled()).toBe(true);
      await page.evaluate(() => renderDecisionPrompt(action, { id: 'b' }));
      expect(await page.locator('form textarea').inputValue()).toBe('');
    } finally { await browser.close(); }
  });

  it('distinguishes actual choices from status lists and returns answer text rather than question fragments', () => {
    const parse = vm.runInNewContext(componentSource + '\n_decisionQuestions');
    const report = 'The toolset cannot edit files.\n\n- Problem confirmed: too many rows.\n- Exact change identified: paginate.\n- Verification remains: check the UI.';
    expect(parse(report).groups).toEqual([{ question: report, choices: [] }]);
    expect(parse('Choose a priority:\n- Pagination\n- Search\n\nPick one.').groups[0].choices).toEqual(['Pagination', 'Search']);
    expect(parse('1. Should admins have **full permissions** during troubleshooting, or a **read-only mode**?\n2. Proceed? **Yes** or **No**.').groups.map(g => g.choices))
      .toEqual([['full permissions during troubleshooting', 'a read-only mode'], ['Yes', 'No']]);
    expect(parse('What would you like me to do next—**audit** the feature, or **complete** it?').groups[0].choices)
      .toEqual(['audit the feature', 'complete it']);
  });

  it('restores numbered choices, requires independent answers and submits one reply', async context => {
    if (!browserExecutablePath) { context.skip('No installed browser.'); return; }
    const browser = await chromium.launch({ executablePath: browserExecutablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 550 } });
      await page.setContent('<div id="decision-prompt-host"></div><div id="input-wrap"><textarea id="msg-input"></textarea></div>');
      await page.addStyleTag({ content: cssSource });
      await page.addScriptTag({ content: componentSource });
      await page.evaluate(() => {
        window.replies = [];
        window.sendMessage = () => replies.push(document.querySelector('#msg-input').value);
        renderDecisionPrompt({
          kind: 'model-input', options: [{ id: 'provide-details' }, { id: 'cancel' }],
          prompt: 'Choose scope: 1. Should a manager be able to view **every project**, or only selected projects? 2. Should access be limited to **read-only**, or allow edits? 3. Should reports include only totals, or also show members? This affects visibility.',
        }, {});
      });
      expect(await page.getByRole('radio').count()).toBe(9);
      expect(await page.getByRole('radio', { checked: true }).count()).toBe(0);
      expect(await page.locator('form').innerText()).not.toMatch(/Provide details|Cancel task|\*\*/);
      await page.getByRole('radio', { name: 'only selected projects' }).check();
      await page.getByRole('radio', { name: 'read-only' }).check();
      await page.getByText('Submit').click();
      expect(await page.evaluate(() => replies)).toEqual([]);
      await page.getByRole('radio', { name: 'Something else' }).last().check();
      await page.getByRole('textbox').fill('Omit reports');
      await page.getByText('Submit').click();
      expect(await page.evaluate(() => replies)).toEqual(['1. only selected projects\n2. read-only\n3. Omit reports']);
      await page.evaluate(() => renderDecisionPrompt({ kind: 'model-input', prompt: 'Which project?' }, {}));
      expect(await page.getByRole('radio').count()).toBe(0);
      await page.getByRole('textbox').fill('North');
      await page.getByText('Submit').click();
      expect(await page.evaluate(() => replies.at(-1))).toBe('North');
    } finally {
      await browser.close();
    }
  });

  it('scrolls long choices inside a capped list while keeping heading and actions visible', async context => {
    const executablePath = browserExecutablePath;
    if (!executablePath) { context.skip('No installed Chrome/Edge for layout verification.'); return; }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      await page.route('**/*', route => route.abort());
      await page.setContent('<main id="main" style="height:100%"><div id="messages"><div id="messages-inner">Previous conversation</div></div><div id="input-area"><div id="decision-prompt-host" hidden></div><div id="input-wrap"><textarea id="msg-input"></textarea></div></div></main>');
      await page.addStyleTag({ content: cssSource });
      await page.addScriptTag({ content: componentSource });
      for (const viewport of [
        { width: 1200, height: 800 }, { width: 900, height: 600 },
        { width: 375, height: 667 }, { width: 390, height: 500 },
      ]) {
        await page.setViewportSize(viewport);
        await page.evaluate(() => {
          renderDecisionPrompt({
            kind: 'model-selection', title: 'Choose an available model', allowCustom: false,
            prompt: 'The configured model is unavailable for this account. Choose a model to continue the previous request. This choice applies to this turn; your agent configuration will not change.',
            options: Array.from({ length: 19 }, (_, i) => ({ id: 'model-' + i, label: 'Available model ' + (i + 1) })),
          }, { id: 'layout', _streaming: false });
        });
        const measure = () => page.evaluate(() => {
          const list = document.querySelector('.decision-prompt-options');
          const rect = selector => {
            const box = document.querySelector(selector).getBoundingClientRect();
            return { top: box.top, bottom: box.bottom, height: box.height };
          };
          return {
            form: rect('.decision-prompt'), header: rect('.decision-prompt-header'),
            footer: rect('.decision-prompt-footer'), list: rect('.decision-prompt-options'),
            scrollHeight: list.scrollHeight, clientHeight: list.clientHeight,
          };
        });
        const before = await measure();
        expect(before.list.height).toBeLessThanOrEqual(321);
        expect(before.scrollHeight).toBeGreaterThan(before.clientHeight);
        expect(before.form.height).toBeLessThanOrEqual(viewport.width <= 600 ? 341 : 521);
        expect(before.header.top).toBeGreaterThanOrEqual(0);
        expect(before.footer.bottom).toBeLessThanOrEqual(viewport.height);
        const first = page.locator('input[name="decision-option"]').first();
        await first.focus();
        await first.press('ArrowUp');
        await page.waitForFunction(() => document.querySelector('.decision-prompt-options').scrollTop > 0);
        expect(await page.locator('input[name="decision-option"]').last().isChecked()).toBe(true);
        await page.locator('.decision-prompt-options').hover();
        await page.mouse.wheel(0, 10000);
        await page.waitForFunction(() => {
          const list = document.querySelector('.decision-prompt-options');
          return list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
        });
        const after = await measure();
        expect(after.header.top).toBeCloseTo(before.header.top, 0);
        expect(after.footer.bottom).toBeCloseTo(before.footer.bottom, 0);
        const lastOption = await page.locator('.decision-prompt-option').last().boundingBox();
        expect(lastOption.y + lastOption.height).toBeLessThanOrEqual(after.list.bottom + 1);
      }
    } finally {
      await browser.close();
    }
  }, 30000);

  it('keeps runtime sign-in clickable in the warning and persistent prompt without auto-resuming', async context => {
    if (!browserExecutablePath) { context.skip('No installed Chrome/Edge for interaction verification.'); return; }
    const browser = await chromium.launch({ executablePath: browserExecutablePath, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 500 } });
      await page.route('**/*', route => route.abort());
      await page.setContent('<main id="main" style="height:100%"><div id="messages"><div id="messages-inner"></div></div><div id="input-area"><div id="decision-prompt-host" hidden></div><div id="input-wrap"><textarea id="msg-input"></textarea></div></div></main>');
      await page.addStyleTag({ content: cssSource });
      await page.addScriptTag({ content: componentSource });
      const noticeStart = chatSource.indexOf('  function _showInlineNotice(');
      await page.addScriptTag({ content: `
        var bodyEl = document.getElementById('messages-inner');
        function _ensureLiveMessageAttached() {}
        function isActive() { return true; }
        function scrollBottom() {}
        var signIns = [], sends = 0;
        var mcpMgr = { signIn: async id => { signIns.push(id); } };
        function sendMessage() { sends++; }
        ${chatSource.slice(noticeStart, chatSource.indexOf('\n  function scheduleRender()', noticeStart))}
      ` });
      await page.evaluate(() => {
        _showInlineNotice('Music: sign-in is required.', { kind: 'mcp-sign-in', serverId: 'music' });
        renderDecisionPrompt({
          kind: 'mcp-auth', serverId: 'music', title: 'Sign in to Music', allowCustom: false,
          prompt: 'Music requires sign-in for this task. Select Sign in again, then submit your choice when ready.',
          options: [
            { id: 'retry', label: 'I signed in; retry', response: 'Retry Music.' },
            { id: 'skip', label: 'Continue without Music', response: 'Continue without Music.' },
          ],
        }, { id: 'runtime', _streaming: false });
      });
      expect(await page.evaluate(() => signIns)).toEqual([]);
      await page.locator('.stream-inline-notice-action').click();
      await page.locator('.decision-prompt-header').getByRole('button', { name: 'Sign in again' }).click();
      expect(await page.evaluate(() => signIns)).toEqual(['music', 'music']);
      expect(await page.evaluate(() => sends)).toBe(0);
      expect(await page.locator('.decision-prompt-footer').getByRole('button', { name: 'Submit' }).isVisible()).toBe(true);
      await page.locator('input[value="skip"]').check();
      await page.locator('.decision-prompt-footer').getByRole('button', { name: 'Submit' }).click();
      expect(await page.evaluate(() => sends)).toBe(1);
      expect(await page.locator('#msg-input').inputValue()).toBe('Continue without Music.');
      await page.evaluate(() => _showInlineNotice('An unrelated notice.'));
      expect(await page.locator('.stream-inline-notice-action').count()).toBe(0);
    } finally {
      await browser.close();
    }
  }, 30000);

  it('mounts a dedicated prompt host beside the standard composer', () => {
    expect(htmlSource).toContain('<div id="decision-prompt-host" hidden></div>');
    expect(htmlSource).toContain('<script src="js/decision-prompt.js"></script>');
    expect(componentSource).toContain('inputWrap.hidden = true;');
    expect(componentSource).toContain('inputWrap.hidden = false;');
    expect(cssSource).toContain('#input-wrap[hidden] { display: none; }');
  });

  describe('unavailable model choices', () => {
    function renderModelPrompt(action) {
      const nodes = [];
      function element(tag) {
        const node = {
          tag, children: [], listeners: {}, focus: vi.fn(),
          appendChild(child) { this.children.push(child); },
          replaceChildren(...children) { this.children = children; },
          setAttribute() {},
          addEventListener(name, listener) { this.listeners[name] = listener; },
          querySelector() {
            const descendants = node => [node, ...(node.children || []).flatMap(descendants)];
            return descendants(this).find(child => child.name === 'decision-option' && child.checked);
          },
        };
        nodes.push(node);
        return node;
      }
      const host = element('div'), inputWrap = element('div'), input = element('textarea');
      const context = {
        document: {
          createElement: element,
          createTextNode: text => ({ textContent: text }),
          getElementById: id => ({ 'decision-prompt-host': host, 'input-wrap': inputWrap, 'msg-input': input })[id],
        },
        onModelChange: vi.fn(), sendMessage: vi.fn(), saveConversations: vi.fn(),
        mcpMgr: { signIn: vi.fn(async () => {}) },
      };
      vm.createContext(context);
      vm.runInContext(componentSource, context);
      const conv = { id: 'choice', messages: [] };
      const options = ['gemini-4-neon', 'mai-code-2'].map(model => ({
        id: model, label: model, response: 'Continue the previous request using ' + model + '.',
        modelPolicy: { source: 'user', model, models: [model] },
      }));
      context.renderDecisionPrompt(action || { kind: 'model-selection', allowCustom: false,
        title: 'Choose an available model', prompt: 'The configured model is unavailable.', options }, conv);
      return { context, conv, nodes, input, host, form: host.children[0] };
    }

    it('opens runtime sign-in only on an explicit click and waits for a separate resume choice', async () => {
      const { context, conv, nodes, form, input } = renderModelPrompt({
        kind: 'mcp-auth', serverId: 'music', title: 'Sign in to Music', allowCustom: false,
        options: [
          { id: 'retry', label: 'I signed in; retry', response: 'Retry the required Music connection.' },
          { id: 'skip', label: 'Continue without Music', response: 'Continue without Music.' },
        ],
      });
      expect(context.mcpMgr.signIn).not.toHaveBeenCalled();
      const signIn = nodes.find(node => node.tag === 'button' && node.textContent === 'Sign in again');
      await signIn.listeners.click();
      expect(context.mcpMgr.signIn).toHaveBeenCalledExactlyOnceWith('music');
      expect(signIn.disabled).toBe(false);
      expect(context.sendMessage).not.toHaveBeenCalled();
      expect(conv._pendingModelPolicy).toBeUndefined();
      nodes.filter(node => node.name === 'decision-option').forEach(node => { node.checked = node.value === 'skip'; });
      form.listeners.submit({ preventDefault() {} });
      expect(context.sendMessage).toHaveBeenCalledOnce();
      expect(input.value).toBe('Continue without Music.');
    });

    it('only applies the chosen model on explicit submit and carries it into the next user turn', () => {
      const { context, conv, nodes, input, form } = renderModelPrompt();
      expect(context.onModelChange).not.toHaveBeenCalled();
      expect(context.sendMessage).not.toHaveBeenCalled();
      expect(conv._pendingModelPolicy).toBeUndefined();
      nodes.filter(node => node.name === 'decision-option').forEach(node => {
        node.checked = node.value === 'mai-code-2';
      });
      form.listeners.submit({ preventDefault() {} });
      expect(conv._pendingModelPolicy).toEqual({ source: 'user', model: 'mai-code-2', models: ['mai-code-2'] });
      expect(context.onModelChange).toHaveBeenCalledWith('mai-code-2');
      expect(context.sendMessage).toHaveBeenCalledOnce();
      expect(input.value).toBe('Continue the previous request using mai-code-2.');
    });

    it('leaves the model and request unchanged when the user cancels', () => {
      const { context, conv, nodes, host } = renderModelPrompt();
      nodes.find(node => node.tag === 'button' && node.textContent === 'Cancel').listeners.click();
      expect(context.onModelChange).not.toHaveBeenCalled();
      expect(context.sendMessage).not.toHaveBeenCalled();
      expect(conv._pendingModelPolicy).toBeUndefined();
      expect(host.hidden).toBe(true);
    });

    it('enables model submission when the paused stream finishes', () => {
      const { context, conv, nodes } = renderModelPrompt();
      conv._streaming = true;
      conv._waitingForUserAction = { kind: 'model-selection', allowCustom: false,
        options: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] };
      context.renderDecisionPrompt(conv._waitingForUserAction, conv);
      expect(nodes.at(-1).disabled).toBe(true);
      Object.assign(context, { conv, isActive: () => true });
      const start = chatSource.indexOf('    conv._streaming = false;\n    conv._abortController = null;',
        chatSource.indexOf('// Always save the AI message'));
      vm.runInContext(chatSource.slice(start, chatSource.indexOf('    saveConversations();', start)), context);
      expect(nodes.at(-1).disabled).toBe(false);
    });

    it.each(['gemini-4-neon', 'chosen-local'])('routes and snapshots the final %s choice after agent and picker overrides', model => {
      const context = {
        state: { model: 'picker-local', activeProjectId: 'other', projectContextEnabled: { unrelated: true } },
        execution: { conversationId: 'origin', projectId: 'original', contextIds: ['original-context'],
          attachments: [], model: 'picker-local', modelPolicy: { source: 'agent', model: 'claude-sonnet-4.6' } },
        agent: { name: 'sfe-component-expert', permissions: {} },
        conv: { messages: [{ role: 'user', _modelPolicy: { source: 'user', model } }] },
        messages: [{ role: 'user', content: 'Continue the previous request.' }],
        systemPrompt: 'System instructions',
        durableUser: { role: 'user', turnId: 'original-turn' },
        localStorage: { getItem: () => null },
        _touchStreamActivity() {},
        _getSelectedFigmaFileKeysFromAttachments: () => [],
        _userHasFigmaUrl: false, _userHasUrl: false,
        allModels: [
          { id: 'picker-local', local: true, providerId: 'wrong-provider' },
          { id: 'gemini-4-neon' },
          { id: 'chosen-local', local: true, providerId: 'ollama', baseURL: 'http://localhost:11434/v1' },
        ],
      };
      vm.createContext(context);
      const start = chatSource.indexOf('// Build chat request body');
      vm.runInContext(chatSource.slice(start, chatSource.indexOf('_armStreamWatchdog();', start)), context);
      expect(context.chatBody.model).toBe(model);
      expect(context.chatBody).toMatchObject({ conversationId: 'origin', projectId: 'original', projectContextIds: ['original-context'],
        turnId: 'original-turn', recoveryMode: 'off', keepAwake: 'off' });
      expect(context.conv.lastRequestSnapshot.model).toBe(model);
      if (model === 'chosen-local') {
        expect(context.chatBody.llm).toMatchObject({ model, providerId: 'ollama' });
      } else {
        expect(context.chatBody.llm).toBeUndefined();
      }
    });
  });

  it('sorts and preselects the recommended option', () => {
    expect(componentSource).toContain('Number(!!b.recommended) - Number(!!a.recommended)');
    expect(componentSource).toContain("decision.options.find(function(option) { return option && option.recommended; })");
    expect(componentSource).toContain('radio.checked = option.id === selectedId;');
  });

  it('supports custom responses and resumes through a real user message', () => {
    expect(componentSource).toContain("selected.value === '__custom__'");
    expect(componentSource).toContain('(option && option.custom)');
    expect(componentSource).toContain('customInput.hidden = !(selectedOption && selectedOption.custom);');
    expect(componentSource).toContain("customInput.scrollIntoView({ block: 'nearest', inline: 'nearest' });");
    expect(componentSource).toContain('if (overlap >= 0) form.scrollTop += overlap + 8;');
    expect(componentSource).toContain('input.value = response;');
    expect(componentSource).toContain("if (typeof sendMessage === 'function') sendMessage();");
    expect(chatSource).toContain('renderDecisionPrompt(conv._waitingForUserAction, conv);');
  });

  it('restores the pending prompt when conversations switch', () => {
    expect(conversationsSource).toContain("if (typeof syncDecisionPromptForCurrentConversation === 'function') syncDecisionPromptForCurrentConversation();");
  });

  it('has responsive and reduced-motion styling', () => {
    expect(cssSource).toContain('.decision-prompt-recommended');
    expect(cssSource).toContain('@media (max-width: 600px)');
    expect(cssSource).toContain('position: sticky;');
    expect(cssSource).toContain('@media (prefers-reduced-motion: reduce)');
  });
});