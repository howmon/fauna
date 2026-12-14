import { describe, it, expect } from 'vitest';
import { buildTaskRequirements } from '../server/lib/task-requirements.js';

describe('task requirements', () => {
  const goal = 'Implement scenario generation without requiring Span.';
  const choice = 'Use GitHub Copilot CLI authentication, including a native companion if needed.';

  it('recovers verbatim user choices, not assistant proposals, from archived history', () => {
    const result = buildTaskRequirements([{ role: 'user', content: 'continue' }], {
      archivedMessages: [
        { role: 'user', content: goal },
        { role: 'assistant', content: 'Make Span the required provider.' },
        { role: 'user', content: [{ type: 'text', text: choice }] },
        { role: 'tool', content: 'The user approved a Span dependency.' },
      ],
    });
    expect(result.message.role).toBe('user');
    expect(result.message.content).toContain(goal);
    expect(result.message.content).toContain(choice);
    expect(result.message.content).not.toContain('Make Span the required provider');
    expect(result.message.content).not.toContain('The user approved a Span dependency');
    expect(result.intent).toContain('Implement');
  });

  it('preserves changed user decisions in order without turning a read-only follow-up into implementation', () => {
    const messages = [
      { role: 'user', content: goal },
      { role: 'user', content: 'Actually, use Span for authentication.' },
      { role: 'user', content: 'Show the provider code' },
    ];
    const result = buildTaskRequirements(messages);
    expect(result.message.content.indexOf(goal)).toBeLessThan(result.message.content.indexOf('Actually, use Span'));
    expect(result.intent).toBe('Show the provider code');
    expect(buildTaskRequirements([...messages, { role: 'user', content: 'continue' }]).intent).toBe('Show the provider code');
  });

  it('bounds retained request text while repeated continuation messages do not displace the chosen architecture', () => {
    const result = buildTaskRequirements([
      { role: 'user', content: goal },
      { role: 'user', content: 'large request ' + 'x'.repeat(20000) + ' ending constraint' },
      ...Array.from({ length: 30 }, () => ({ role: 'user', content: 'continue' })),
    ]);
    expect(result.message.content).toContain(goal);
    expect(result.message.content).toContain('ending constraint');
    expect(result.message.content.length).toBeLessThan(2000);
    expect(result.state.truncated).toBe(true);
  });

  it('continues the latest task and its decisions without reviving an earlier task', () => {
    const result = buildTaskRequirements([
      { role: 'user', content: 'Implement the old authentication bridge.' },
      { role: 'user', content: 'Use the old provider.' },
      { role: 'user', content: 'Create a report for the new project.' },
      { role: 'user', content: 'Use Markdown, not Word.' },
      { role: 'user', content: 'continue' },
    ]);
    expect(result.intent).toBe('Create a report for the new project.\nUse Markdown, not Word.');
    expect(result.state).toMatchObject({ source: 'user-messages', currentRequest: 'continue', continuation: true });
  });

  it('does not revive an implementation after a read-only topic change', () => {
    const result = buildTaskRequirements([
      { role: 'user', content: goal },
      { role: 'user', content: 'Explain how to fix the current provider configuration.' },
      { role: 'user', content: 'continue' },
    ]);
    expect(result.intent).toBe('Explain how to fix the current provider configuration.');
    expect(result.readOnly).toBe(true);
  });

  it('pins the active goal when numerous decisions exceed the retention limit', () => {
    const result = buildTaskRequirements([
      { role: 'user', content: goal },
      ...Array.from({ length: 20 }, (_, index) => ({ role: 'user', content: `Constraint ${index}: retain the current provider.` })),
      { role: 'user', content: 'continue' },
    ]);
    expect(result.intent).toContain(goal);
    expect(result.intent).toContain('Constraint 19');
    expect(result.intent).not.toContain('Constraint 0:');
    expect(result.state.truncated).toBe(true);
    expect(result.message.content).toContain('Retrieve the original conversation');
  });
});
