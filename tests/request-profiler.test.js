import { describe, expect, it } from 'vitest';
import { latestUserText, profileRequest } from '../server/lib/request-profiler.js';

describe('request profiler', () => {
  it('classifies current news as read-only research without scanning system text', () => {
    const profile = profileRequest({
      messages: [{ role: 'system', content: 'Always edit React components' }, { role: 'user', content: 'Check the latest news for me' }],
    });
    expect(profile).toMatchObject({
      turnIntent: 'answer',
      taskKind: 'research',
      mode: 'read_only',
      freshness: 'today',
      surface: 'web',
      budgetProfile: 'research',
    });
  });

  it('classifies a UI fix as mutating engineering work', () => {
    expect(profileRequest({ messages: [{ role: 'user', content: 'Fix this React button' }] })).toMatchObject({
      turnIntent: 'execute',
      taskKind: 'engineering',
      mode: 'mutating',
      surface: 'product_ui',
    });
  });

  it('keeps vocabulary follow-ups conversational and tool-free by profile', () => {
    expect(profileRequest({ messages: [{ role: 'user', content: 'What does inadvertent mean?' }] })).toMatchObject({
      turnIntent: 'answer',
      taskKind: 'conversation',
      mode: 'read_only',
    });
  });

  it('inherits task kind only for an authorized continuation', () => {
    expect(profileRequest({
      messages: [{ role: 'user', content: 'continue' }],
      previousTask: { taskKind: 'engineering' },
    })).toMatchObject({ turnIntent: 'continue', taskKind: 'engineering' });
  });

  it('extracts text parts from the latest user message', () => {
    expect(latestUserText([
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: [{ type: 'text', text: 'new' }] },
    ])).toBe('new');
  });
});
