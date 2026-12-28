import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

describe('chat plan continuation UI contract', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'public/js/chat.js'), 'utf8');
  const conversationsSource = fs.readFileSync(path.join(process.cwd(), 'public/js/conversations.js'), 'utf8');

  it('routes a background stream’s usage, working directory and delayed Figma feedback to its owner', () => {
    const shell = fs.readFileSync(path.join(process.cwd(), 'public/js/shell.js'), 'utf8');
    const figma = fs.readFileSync(path.join(process.cwd(), 'public/js/figma.js'), 'utf8');
    const chats = { a: { id: 'a', projectId: 'A' }, b: { id: 'b', projectId: 'B' } };
    const callbacks = [];
    const ctx = vm.createContext({
      state: { currentId: 'b', activeProjectId: 'B' }, getConv: id => chats[id],
      convId: 'a', convId2: 'a', owner: chats.a, execution: { projectId: 'A', cwd: '/A' },
      evt: { type: 'token_usage', total: 123 }, isActive: () => false, renderTokenUsageBar: vi.fn(),
      _convCwd: { b: '/B' }, d: { cwd: '/A/subdir' }, exitCode: 0,
      sendDirectMessage: vi.fn(), setTimeout: fn => callbacks.push(fn),
    });
    vm.runInContext(source.slice(source.indexOf("if (evt.type === 'token_usage')"), source.indexOf("if (evt.type === 'context_compacted')")), ctx);
    const cwd = shell.indexOf('// Auto-track CWD');
    vm.runInContext(shell.slice(cwd, shell.indexOf('resultEl.className', cwd)), ctx);
    vm.runInContext(figma.slice(figma.indexOf('function _autoFeedFigmaResult('), figma.indexOf('function toggleFigmaSetup(')), ctx);
    ctx._autoFeedFigmaResult('', true, 'result', 'a');
    ctx.state.currentId = 'quick';
    callbacks.shift()();
    expect(ctx.sendDirectMessage).toHaveBeenCalledWith(expect.stringContaining('result'), expect.objectContaining({ targetConvId: 'a' }));
    expect(chats.a.tokenUsage.total).toBe(123);
    expect(chats.b.tokenUsage).toBeUndefined();
    expect(ctx.renderTokenUsageBar).not.toHaveBeenCalled();
    expect(ctx._convCwd).toEqual({ a: '/A/subdir', b: '/B' });
    ctx._autoFeedFigmaResult('', true, 'late', 'a');
    delete chats.a;
    callbacks.shift()();
    expect(ctx.sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it('does not authorize unfinished-plan execution from a status question', () => {
    const context = {};
    const end = source.indexOf('// Keywords that suggest');
    vm.runInNewContext(source.slice(0, end), context);
    expect(context.classifyTurnIntent('where are we?')).toBe('status');
    expect(context.classifyTurnIntent('where are we in the implementation plan')).toBe('status');
    expect(context.classifyTurnIntent('where are we in the security fixes')).toBe('status');
    expect(context.classifyTurnIntent('where are we with the upgrade and run tests')).toBe('execute');
    expect(context.classifyTurnIntent('whats pending?')).toBe('status');
    expect(context.classifyTurnIntent('where are we in the plan? run the tests')).toBe('execute');
    expect(context.classifyTurnIntent('what is left?')).toBe('status');
    expect(context.classifyTurnIntent('continue')).toBe('continue');
    expect(context.classifyTurnIntent('Resume remediation phase execution')).toBe('execute');
    expect(context.classifyTurnIntent('make it all API backed')).toBe('execute');
    expect(context.classifyTurnIntent('proceed, ignore the failed tool calls')).toBe('continue');
    expect(context.classifyTurnIntent('ignore the failed tool calls and proceed')).toBe('continue');
    expect(context.classifyTurnIntent('Resume universal GenUI implementation')).toBe('execute');
    expect(context.classifyTurnIntent('[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.')).toBe('continue');
    expect(context.classifyTurnIntent('run the focused tests')).toBe('execute');
    expect(context.turnAllowsPlanContinuation('status')).toBe(false);
    expect(context.turnAllowsPlanContinuation('continue')).toBe(true);
    expect(source).toContain('turnAllowsPlanContinuation(conv._activeTurnIntent)');
  });

  it('keeps plans across explicit continuations but not unrelated requests or automatic follow-ups', () => {
    const bar = fs.readFileSync(path.join(process.cwd(), 'public/js/file-edits-bar.js'), 'utf8');
    const plan = { items: [{ title: 'Verify tenant filters' }] };
    const conv = { messages: [{ role: 'assistant', plan, turnId: 'old' }] };
    const ctx = vm.createContext({ conv, state: { currentId: conv.id }, updateTodoBar: vi.fn(), clearTodoBar: vi.fn(), getUncompletedTodos: () => ['Verify tenant filters'] });
    vm.runInContext(bar.slice(bar.indexOf('function restoreTodoBar'), bar.indexOf('window.restoreTodoBar =')), ctx);
    for (const intent of ['continue', 'execute']) {
      conv.messages.push({ role: 'user', turnIntent: intent, turnId: intent });
      ctx.turnIntent = intent;
      ctx.apiContent = 'request';
      vm.runInContext(source.slice(source.indexOf('// Inject uncompleted todos'), source.indexOf('// Inject current date/time')), ctx);
      expect(ctx.apiContent.includes('Verify tenant filters')).toBe(intent === 'continue');
      ctx.restoreTodoBar(conv);
    }
    expect(ctx.updateTodoBar).toHaveBeenCalledExactlyOnceWith(plan, false);
    expect(ctx.clearTodoBar).toHaveBeenCalledTimes(1);
    conv._chainMode = 'replace';
    conv._activeTurnId = 'execute';
    vm.runInContext(source.slice(source.indexOf('var _isChainContinuation ='), source.indexOf('function _ensureLiveMessageAttached')), ctx);
    expect(ctx._currentPlan).toBeNull();
  });

  it('surfaces depth exhaustion while preserving the incomplete plan', () => {
    expect(source).toContain('var _planStillIncompleteAtLimit');
    expect(source).toContain('the automatic continuation limit was reached while the plan still has incomplete steps');
    expect(source).toContain('conv._depthLimitNotified = true;');
  });

  it('reconciles automatic continuations into one canonical assistant turn', () => {
    const context = {};
    const start = conversationsSource.indexOf('function _canonicalAssistantContent');
    const end = conversationsSource.indexOf('function _serializeConversationForStorage', start);
    vm.runInNewContext(conversationsSource.slice(start, end), context);
    const conv = { messages: [
      { role: 'user', content: 'Implement it', turnId: 'turn-1' },
      { role: 'assistant', turnId: 'turn-1', processDurationSeconds: 2, activity: [{ callId: 'a', label: 'Edit' }], content: '```reasoning-summary\n- Start\n```\n\nFirst progress.\n\n```artifact-ref:code:/tmp/a.js\n```' },
      { role: 'user', content: '[System: continue]', _isAutoFeed: true, turnId: 'turn-1' },
      { role: 'assistant', turnId: 'turn-1', processDurationSeconds: 3, activity: [{ callId: 'a', label: 'Edit' }, { callId: 'b', label: 'Test' }], content: '```reasoning-summary\n- Finish\n```\n\nLatest result.\n\nThe user now asks:\n\ninternal prompt text' },
    ] };
    expect(context.reconcileConversationContinuations(conv)).toBe(true);
    expect(conv.messages).toHaveLength(2);
    expect(conv.messages[1].content).toBe('Latest result.\n\n```artifact-ref:code:/tmp/a.js\n```');
    expect(conv.messages[1].activity.map(entry => entry.callId)).toEqual(['a', 'b']);
    expect(conv.messages[1].processDurationSeconds).toBe(5);
    expect(conv.messages[1].turnId).toBe('turn-1');
  });

  it('does not collapse browser evidence as a retry continuation', () => {
    const context = {};
    const start = conversationsSource.indexOf('function _canonicalAssistantContent');
    const end = conversationsSource.indexOf('function _serializeConversationForStorage', start);
    vm.runInNewContext(conversationsSource.slice(start, end), context);
    const conv = { messages: [
      { role: 'assistant', content: 'Inspect the page.' },
      { role: 'user', content: 'Browser snapshot evidence', _isBrowserFeed: true },
      { role: 'assistant', content: 'The page contains the expected result.' },
    ] };
    expect(context.reconcileConversationContinuations(conv)).toBe(false);
    expect(conv.messages).toHaveLength(3);
  });

  it('assigns stable turn ids and upserts chained assistant responses', () => {
    expect(source).toContain('conv._activeTurnId = userMsg.turnId;');
    expect(source).toContain('turnId: conv._activeTurnId || null');
    expect(source).toContain('commitAssistantConversationTurn(conv, aiMsg, _isChainContinuation)');
    expect(source).toContain('buffer = _canonicalAssistantContent(buffer);');
  });

  it('carries summary anchors and compaction outcomes across renderer requests', () => {
    expect(source).toContain('contextSummaryAnchor: conv.contextSummaryAnchor || null');
    expect(source).toContain('_ccConv.contextSummaryAnchor = evt.anchor || null;');
    expect(source).toContain('_csConv.contextCompaction = evt.compaction');
  });

  it('carries summaries through repeated compaction and preserves messages arriving in flight', async () => {
    const requests = [];
    let resolveSummary;
    const context = {
      state: { model: 'test', currentId: null },
      dbg() {}, saveConversations() {},
      fetch: async (_url, options) => {
        requests.push(JSON.parse(options.body));
        return { ok: true, json: () => new Promise(resolve => { resolveSummary = resolve; }) };
      },
    };
    vm.createContext(context);
    const start = source.indexOf('var SUMMARIZE_THRESHOLD =');
    const end = source.indexOf('// Codex-parity: live token-usage', start);
    vm.runInContext(source.slice(start, end), context);
    const messages = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'Initial message ' + i + 'x'.repeat(3000),
    }));
    const conv = { id: 'test', messages, contextSummary: 'Original goal: preserve evidence.' };
    const first = context.maybeCompressConversation(conv);
    await new Promise(resolve => setImmediate(resolve));
    conv.messages.push({ role: 'user', content: 'New instruction while compaction is running.' });
    resolveSummary({ summary: 'Evidence saved; browser check pending.' });
    await first;
    expect(conv.messages).toHaveLength(7);
    expect(conv.messages.at(-1).content).toContain('New instruction');
    expect(conv.archivedMessages).toHaveLength(6);
    expect(requests[0].previousSummary).toBe('Original goal: preserve evidence.');

    conv.messages.push(...Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'Later message ' + i + 'x'.repeat(3000),
    })));
    const second = context.maybeCompressConversation(conv);
    await new Promise(resolve => setImmediate(resolve));
    resolveSummary({ summary: 'Evidence saved; browser now verified.' });
    await second;
    expect(requests[1].previousSummary).toBe('Evidence saved; browser check pending.');
    expect(conv.contextSummary).toBe('Evidence saved; browser now verified.');
    expect(conv.messages).toHaveLength(6);
  });

  it('does not overwrite a newer summary delivered during client compaction', async () => {
    let resolveSummary;
    const context = {
      state: { model: 'test', currentId: null }, dbg() {}, saveConversations() {},
      fetch: async () => ({ ok: true, json: () => new Promise(resolve => { resolveSummary = resolve; }) }),
    };
    vm.createContext(context);
    const start = source.indexOf('var SUMMARIZE_THRESHOLD =');
    vm.runInContext(source.slice(start, source.indexOf('// Codex-parity: live token-usage', start)), context);
    const conv = {
      id: 'test', contextSummary: 'Old summary',
      messages: Array.from({ length: 12 }, () => ({ role: 'user', content: 'x'.repeat(3000) })),
    };
    const compacting = context.maybeCompressConversation(conv);
    await new Promise(resolve => setImmediate(resolve));
    conv.contextSummary = 'Newer server summary with verified evidence';
    conv.contextSummaryUpdatedAt = Date.now() + 1000;
    resolveSummary({ summary: 'Older client summary' });
    await compacting;
    expect(conv.contextSummary).toBe('Newer server summary with verified evidence');
    expect(conv.messages).toHaveLength(12);
    expect(conv.archivedMessages).toBeUndefined();
  });
});