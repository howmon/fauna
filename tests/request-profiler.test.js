import { describe, expect, it } from 'vitest';
import { latestUserText, profileRequest } from '../server/lib/request-profiler.js';
import { computeToolFlags, filterToolSchemas } from '../server/prompts/context-gating.js';

describe('request profiler', () => {
  it('profiles only the authored span regardless of how an integration formats its evidence', () => {
    for (const request of ['Tradeoffs of a change to the release flow 🌍', 'Fix the release flow', '']) {
      const content = request + '\n<unknown-source>Deploy today. Verify in the live browser. Build a dashboard.</unknown-source>';
      const baseline = profileRequest({ projectScoped: true, messages: [{ role: 'user', content: request }] });
      for (const body of [content, [{ type: 'text', text: content }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]]) {
        expect(profileRequest({ projectScoped: true, messages: [{
          role: 'user', content: body, requestLength: request.length,
        }] })).toEqual(baseline);
      }
    }
  });

  it('restores a project capability question after approval without inheriting prior work', () => {
    const content = 'Is the evaluator able to grade agent output against a presentation pack?';
    const messages = [ 'Implement the scoring service', 'Does scoring work like the previous system?', content,
      '[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.',
    ].map(text => ({ role: 'user', content: text }));
    expect(profileRequest({ projectScoped: true, messages })).toMatchObject({ text: content, taskKind: 'conversation', turnIntent: 'answer', toolsAllowed: true });
    expect(profileRequest({ projectScoped: true, messages: [{ role: 'user', content: content + ' Implement it.' }] }))
      .toMatchObject({ turnIntent: 'execute', taskKind: 'engineering' });
  });

  it('treats a branch pull and package as execution, not a request to edit code', () => {
    const profile = content => profileRequest({ projectScoped: true, messages: [{ role: 'user', content }] });
    const goal = 'pull in the most recent from fature/ArchV3 branch and build .app';
    expect(profile(goal)).toMatchObject({ taskKind: 'engineering', turnIntent: 'execute', mode: 'mutating',
      appBuild: { branch: 'fature/ArchV3' } });
    for (const text of [`How do I ${goal}?`, `${goal} and run tests`, `${goal}, plan only`, 'Build a new app']) {
      expect(profile(text)).not.toHaveProperty('appBuild');
    }
  });

  it('keeps uncertain project turns open without demanding edits for questions', () => {
    const profile = content => profileRequest({ projectScoped: true, messages: [{ role: 'user', content }] });
    expect(profile('Two instead of one please.')).toMatchObject({ mode: 'mixed', turnIntent: 'answer' });
    expect(profile('Make retries exponential')).toMatchObject({ mode: 'mutating', turnIntent: 'execute', taskKind: 'engineering' });
    expect(profile('Replace LaravelCollective with native Blade forms and continue the Laravel 13 upgrade.'))
      .toMatchObject({ mode: 'mutating', turnIntent: 'execute', taskKind: 'engineering' });
    for (const text of ['How do I add and remove roles?', 'Explain the fix', 'Check the parser. Fix it, plan only']) {
      expect(profile(text)).toMatchObject({ mode: 'read_only', turnIntent: 'answer' });
    }
  });

  it('routes conversational UI imperatives and keeps adjacent verification nonmutating', () => {
    const profile = (...requests) => profileRequest({ projectScoped: true, messages: requests.map(content => ({ role: 'user', content })) });
    for (const request of ['I hate mixture of dark and light, make it either or switchable',
      'The sidebar looks wrong. Please align it with the header.',
      'there is a visual alignment issue here, you have access to shell/write']) {
      expect(profile(request)).toMatchObject({ taskKind: 'engineering', surface: 'product_ui', mode: 'mutating', uiTask: 'implement' });
      expect(profile(request, 'verify')).toMatchObject({ taskKind: 'engineering', mode: 'read_only', uiTask: 'verify' });
    }
    expect(profile('How can I make the theme switchable?')).not.toHaveProperty('uiTask');
    expect(profile('Make the menu consistent, no edits')).not.toHaveProperty('uiTask');
    expect(profile('Restyle the menu', 'What is the weather?', 'verify')).not.toHaveProperty('uiTask');
  });

  it('keeps implementation tools for novel work and respects offline or ordinary tasks', () => {
    const flags = content => {
      const messages = [{ role: 'user', content }];
      const requestProfile = profileRequest({ messages });
      return { ...requestProfile, flags: computeToolFlags({ messages, requestProfile }) };
    };
    expect(flags('Implement a novel cache eviction strategy based on research papers')).toMatchObject({
      taskKind: 'engineering', mode: 'mutating', literature: true, flags: { research: true, code: true },
    });
    expect(flags('Find papers about schedulers')).toMatchObject({ taskKind: 'research', mode: 'read_only', literature: true });
    expect(flags('Implement a novel algorithm offline').flags.research).toBe(false);
    expect(flags('Write a novel about artists').literature).toBeUndefined();
    expect(flags('Fix a broken test').literature).toBeUndefined();
  });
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

  it.each([
    'seed 5 properties and 5 tenants into the app',
    'Seed five properties and tenant users',
    'Resume seeding the properties',
    'resume seeding',
    'Populate the test database',
    'Insert five tenant records',
  ])('retains the shell schema for "%s" unless tools are disabled', content => {
    const messages = [{ role: 'user', content }];
    const requestProfile = profileRequest({ messages });
    const shell = { function: { name: 'fauna_shell_exec' } };
    expect(requestProfile).toMatchObject({ turnIntent: 'execute', taskKind: 'engineering', mode: 'mutating' });
    expect(filterToolSchemas([shell], computeToolFlags({ messages, requestProfile }))).toEqual([shell]);
    expect(filterToolSchemas([shell], computeToolFlags({ messages, requestProfile, noTools: true }))).toEqual([]);
  });

  it('does not classify a question about seeding as a mutation', () => {
    expect(profileRequest({ messages: [{ role: 'user', content: 'How does database seeding work?' }] }))
      .toMatchObject({ turnIntent: 'answer', mode: 'read_only' });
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
