import { describe, expect, it } from 'vitest';
import {
  compactLiveToolContext,
  projectLiveContext,
  createSummaryAnchor,
  projectMessagesAfterSummaryAnchor,
  projectStoredMessages,
  shouldSkipFailedCompaction,
  shouldStartBackgroundCompaction,
} from '../server/lib/context-projection.js';
import { coverageContext, createTurnRecovery } from '../server/lib/turn-recovery.js';

describe('model-only turn projection', () => {
  it('keeps pending decisions intact even when a normal result would be archived', async () => {
    const prompt = { role: 'tool', tool_call_id: 'approval', content: 'review details\n'.repeat(500) + 'Allow once?' };
    const projection = await projectLiveContext([prompt], {
      keys: new Map(), saved: new Map(), pendingActions: new WeakSet([prompt]), maxToolTokens: 100,
      save: () => { throw new Error('Unexpected archival'); },
    });
    expect(projection.messages).toEqual([prompt]);
    expect(projection.compacted).toBe(0);
  });

  it('preserves changing failures and tool IDs, saves only once, and never mutates the transcript', async () => {
    const results = ['TypeError: wrong origin', 'Expected PDF, received HTML', 'Expected PDF, received HTML'];
    const messages = results.flatMap((error, i) => [
      { role: 'assistant', tool_calls: [{ id: String(i), function: { name: 'test' } }] },
      { role: 'tool', tool_call_id: String(i), content: 'log\n'.repeat(2500) + error },
    ]);
    const original = structuredClone(messages);
    const saved = new Map();
    const originals = [];
    const options = { keys: new Map(results.map((_, i) => [messages[i * 2 + 1], 'same command'])),
      saved, maxToolTokens: 600, save: async text => String(originals.push(text)) };
    const first = await projectLiveContext(messages, options);
    const second = await projectLiveContext(messages, options);
    expect(first.messages).toEqual(second.messages);
    expect(messages).toEqual(original);
    expect(originals).toEqual([original[1].content, original[5].content]);
    expect(first.messages[1].content).toContain(results[0]);
    expect(first.messages[3]).toMatchObject({ tool_call_id: '1', content: expect.stringContaining('see tool call 2') });
    expect(first.messages[5].content).toContain(results[2]);
    expect(first.afterTokens).toBeLessThanOrEqual(600);
    const retryCache = new Map();
    const failed = await projectLiveContext(messages, { ...options, saved: retryCache, save: async () => null });
    expect(failed.messages[1]).toEqual(original[1]);
    expect(failed.messages[5]).toEqual(original[5]);
    expect(failed.compacted).toBe(0);
    const recovered = await projectLiveContext(messages, { ...options, saved: retryCache });
    expect(recovered.messages[1].content).toContain('fauna_retrieve_output');
    const page = messages[1];
    const retrieval = await projectLiveContext([page], { ...options, saved: new Map(),
      keys: new Map([[page, 'fauna_retrieve_output|{}']]), save: () => { throw new Error('Nested page storage'); } });
    expect(retrieval.messages[0].content).toContain('repeat this retrieval');
  });

  it('separates fresh observations from retry credit across tool formats', () => {
    const recovery = createTurnRecovery();
    expect(recovery.reject('CHECK', 'Verify', '')).toBe(true);
    expect(recovery.observe('lookup:1', '{"data":{"a":1,"b":2},"timestamp":12}')).toBe(true);
    expect(recovery.observe('lookup:2', '{"data":{"b":2,"a":1},"timestamp":13}')).toBe(false);
    expect(recovery.observe('lookup:1', '{"data":{"a":3}}')).toBe(false);
    expect(recovery.observe('search', '{"results":[],"count":0}')).toBe(false);
    expect(recovery.observe('read', '{"content":"new evidence"}')).toBe(true);
    expect(recovery.observe('shell', 'exit=0\n--- stdout ---\nnew evidence\n')).toBe(false);
    expect(recovery.observe('probe', '{"ok":false,"stdout":"failure"}')).toBe(false);
    expect(recovery.count('CHECK')).toBe(1);
  });

  it('limits hopping between guards, not real progress, and keeps findings without replaying promises', async () => {
    const recovery = createTurnRecovery();
    recovery.progress('first read');
    const draft = "I'll fix it now. Error: upload failed at app.js:52.";
    for (const reason of ['DEFECT', 'NO_MUTATION', 'PLAN']) {
      expect(recovery.reject(reason, 'Act', draft)).toBe(true);
      const messages = await recovery.project();
      expect(messages[0].content).not.toContain("I'll");
      expect(messages[0].content.match(/app.js:52/g)).toHaveLength(1);
      expect(JSON.parse(messages[1].content).retry).toBe(reason);
    }
    expect(recovery.progress('first read')).toBe(false);
    expect(recovery.reject('BROWSER', 'Check', draft)).toBe(false);
    recovery.progress('actual edit');
    expect(recovery.reject('BROWSER', 'Check', draft)).toBe(true);
    const long = 'Assertion failed at upload.js:52\n' + 'xyz'.repeat(1000);
    recovery.reject('BROWSER', 'Check', long);
    const messages = await recovery.project(async text => { expect(text).toBe(long); return 'draft-hash'; });
    expect(messages[0].content).toContain('draft-hash');
    expect(messages[0].content).toContain('Unverified');
    expect(messages[0].content.length).toBeLessThan(1000);
    expect(recovery.reject('BROWSER', 'Check', draft)).toBe(false);
  });

  it('retains deferred file constraints, failed checks and current verification targets', () => {
    const report = coverageContext({ revision: 2, unresolved: ['pdf'], deferredByUser: ['ui'],
      constraintViolations: [{ id: 'ui', reason: 'modified' }],
      items: [{ id: 'pdf', verification: 'browser', missingFiles: ['a.pdf'] },
        { id: 'ui', userDeferral: { files: ['style.css'], quote: 'Keep CSS unchanged' } }],
      checks: [{ id: 'old', revision: 1, ok: true }, { id: 'new', revision: 2, ok: false, kind: 'browser' }] });
    expect(report.pending).toMatchObject([{ id: 'pdf', verification: 'browser', missing: ['a.pdf'] }]);
    expect(report.deferred[0].quote).toBe('Keep CSS unchanged');
    expect(report.violations[0].id).toBe('ui');
    expect(report.checks.map(check => check[0])).toEqual(['new']);
  });
});

describe('background compaction thresholds', () => {
  it('starts at 80% with warm tool context and 90% when cold', () => {
    expect(shouldStartBackgroundCompaction({ contextTokens: 799, capacityTokens: 1000, cacheWarm: true })).toBe(false);
    expect(shouldStartBackgroundCompaction({ contextTokens: 800, capacityTokens: 1000, cacheWarm: true })).toBe(true);
    expect(shouldStartBackgroundCompaction({ contextTokens: 899, capacityTokens: 1000, cacheWarm: false })).toBe(false);
    expect(shouldStartBackgroundCompaction({ contextTokens: 900, capacityTokens: 1000, cacheWarm: false })).toBe(true);
  });
});

describe('summary anchors', () => {
  it('suppresses only a failed retry for the same anchored round', () => {
    const attemptedAnchor = createSummaryAnchor({ role: 'assistant', content: 'round output', turnId: 'turn-2' });
    expect(shouldSkipFailedCompaction({ outcome: 'failed', attemptedAnchor }, attemptedAnchor)).toBe(true);
    expect(shouldSkipFailedCompaction({ outcome: 'fallback', attemptedAnchor }, attemptedAnchor)).toBe(false);
    expect(shouldSkipFailedCompaction({ outcome: 'failed', attemptedAnchor }, {
      ...attemptedAnchor,
      turnId: 'turn-3',
    })).toBe(false);
  });

  it('keeps the original task and only messages after the covered turn', () => {
    const messages = [
      { role: 'user', content: 'Original task', turnId: 'turn-1' },
      { role: 'assistant', content: 'First pass', turnId: 'turn-1' },
      { role: 'user', content: 'continue', turnId: 'turn-2' },
      { role: 'assistant', content: 'Second pass', turnId: 'turn-2' },
      { role: 'user', content: 'finish', turnId: 'turn-3' },
    ];
    const projected = projectMessagesAfterSummaryAnchor(messages, createSummaryAnchor(messages[3]));
    expect(projected.map(message => message.content)).toEqual(['Original task', 'finish']);
  });

  it('falls back to a content digest for legacy messages without turn IDs', () => {
    const messages = [
      { role: 'user', content: 'Original task' },
      { role: 'assistant', content: 'Covered result' },
      { role: 'user', content: 'New request' },
    ];
    expect(projectMessagesAfterSummaryAnchor(messages, createSummaryAnchor(messages[1])))
      .toEqual([messages[0], messages[2]]);
  });

  it('does not drop history when an anchor cannot be reconciled', () => {
    const messages = [{ role: 'user', content: 'Keep me' }];
    expect(projectMessagesAfterSummaryAnchor(messages, { turnId: 'missing', digest: 'missing' })).toEqual(messages);
  });
});

describe('projectStoredMessages', () => {
  it('keeps UI metadata out of the model projection and bounds recent evidence', () => {
    const projected = projectStoredMessages([
      { role: 'assistant', content: 'old', turnId: 'turn-1', timestamp: 1,
        activity: [{ command: 'old command', output: 'x'.repeat(5000) }] },
      { role: 'user', content: 'continue', turnId: 'turn-2', timestamp: 2 },
      { role: 'assistant', content: 'new', turnId: 'turn-2', timestamp: 3,
        activity: Array.from({ length: 20 }, (_, index) => ({ command: `cmd ${index}`, output: 'y'.repeat(1000) })) },
    ], { recentActivityMessages: 1, maxActivityEntries: 3, maxActivityOutputChars: 40 });

    expect(projected[0]).toEqual({ role: 'assistant', content: 'old' });
    expect(projected[1]).toEqual({ role: 'user', content: 'continue' });
    expect(projected[2].content).toContain('cmd 19');
    expect(projected[2].content).not.toContain('cmd 16');
    expect(projected[2]).not.toHaveProperty('turnId');
    expect(projected[2]).not.toHaveProperty('activity');
    expect(projected[2].content.length).toBeLessThan(1200);
  });
});

describe('compactLiveToolContext', () => {
  it('limits one tool result to half of the cumulative tool budget', () => {
    const messages = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'large', function: { name: 'shell', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'large', content: `command\n${'x'.repeat(22000)}\nTests passed; exit code 0` },
    ];

    const result = compactLiveToolContext(messages, {
      maxToolTokens: 8000,
      keepRecent: 6,
      compactedResultChars: 12000,
    });
    expect(result.beforeTokens).toBeLessThan(8000);
    expect(result.compacted).toBe(1);
    expect(result.afterTokens).toBeLessThanOrEqual(4000);
    expect(messages[1].content).toContain('Tests passed; exit code 0');
  });

  it('preserves protocol pairs while compacting older results under a cumulative budget', () => {
    const messages = [{ role: 'system', content: 'system' }];
    for (let index = 0; index < 12; index++) {
      const id = `call-${index}`;
      messages.push({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'shell', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: id,
        content: `command ${index}\n${'x'.repeat(5000)}\n${index === 2 ? 'Tests failed; exit code 1' : 'Tests passed; exit code 0'}` });
    }

    const result = compactLiveToolContext(messages, { maxToolTokens: 5000, keepRecent: 3, compactedResultChars: 500 });
    const toolMessages = messages.filter(message => message.role === 'tool');
    expect(result.compacted).toBeGreaterThan(0);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(toolMessages).toHaveLength(12);
    expect(toolMessages[2].content).toContain('Tests failed; exit code 1');
    expect(toolMessages.at(-1).content).toContain('x'.repeat(1000));
    expect(toolMessages[0].tool_call_id).toBe('call-0');
  });

  it('stays within budget for a transcript-scale 164-result run', () => {
    const messages = [];
    for (let index = 0; index < 164; index++) {
      const id = `call-${index}`;
      messages.push({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'shell', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: id,
        content: `command ${index}\n${'output '.repeat(2800)}\nTests passed; exit code 0` });
    }

    const result = compactLiveToolContext(messages, { maxToolTokens: 16000, keepRecent: 6 });
    expect(result.beforeTokens).toBeGreaterThan(800000);
    expect(result.afterTokens).toBeLessThanOrEqual(16000);
    expect(result.compacted).toBeGreaterThan(150);
    expect(messages.at(-1).content).toContain('output '.repeat(100));
    expect(messages.filter(message => message.role === 'tool')).toHaveLength(164);

    for (let index = 164; index < 180; index++) {
      const id = `call-${index}`;
      messages.push({ role: 'assistant', content: '', tool_calls: [{ id, function: { name: 'shell', arguments: '{}' } }] });
      messages.push({ role: 'tool', tool_call_id: id,
        content: `command ${index}\n${'new output '.repeat(2200)}\nTests passed; exit code 0` });
    }
    const nextRound = compactLiveToolContext(messages, { maxToolTokens: 16000, keepRecent: 6 });
    expect(nextRound.afterTokens).toBeLessThanOrEqual(16000);
    expect(messages.filter(message => message.role === 'tool')).toHaveLength(180);
  });
});