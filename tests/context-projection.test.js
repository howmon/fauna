import { describe, expect, it } from 'vitest';
import {
  compactLiveToolContext,
  createSummaryAnchor,
  projectMessagesAfterSummaryAnchor,
  projectStoredMessages,
  shouldSkipFailedCompaction,
  shouldStartBackgroundCompaction,
} from '../server/lib/context-projection.js';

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