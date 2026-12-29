import { describe, it, expect } from 'vitest';
import { buildTaskRequirements, isImplementationIntent } from '../server/lib/task-requirements.js';
import { profileRequest } from '../server/lib/request-profiler.js';

describe('task requirements', () => {
  it('does not resume the previous task for an attachment-only turn', () => {
    const result = buildTaskRequirements([
      { role: 'user', content: 'Implement the cache' },
      { role: 'assistant', content: 'Implemented.' },
      { role: 'user', content: 'Continue. Deploy it.', requestLength: 0 },
    ]);
    expect(result).toMatchObject({ intent: '', state: { continuation: false, goal: '', requirements: [] } });
  });

  it('resumes the matching phase goal without adopting unrelated implementation work', () => {
    const goal = 'Implement all eight remediation phases';
    const resume = 'Resume remediation phase execution';
    const messages = [goal, resume].map(content => ({ role: 'user', content }));
    expect(profileRequest({ messages, projectScoped: true })).toMatchObject({ turnIntent: 'execute', taskKind: 'engineering' });
    const pending = buildTaskRequirements(messages.slice(0, 1)).state;
    for (const task of [buildTaskRequirements(messages), buildTaskRequirements(messages.slice(1), null, pending)]) {
      expect(task).toMatchObject({ intent: goal, state: { continuation: true, requirements: [goal] } });
    }
    expect(buildTaskRequirements([{ role: 'user', content: 'Implement all migration phases' }, messages[1]]).intent).toBe(resume);
  });

  it('keeps repeated progress questions out of the task resumed from history', () => {
    const goal = 'Replace LaravelCollective with native Blade forms and continue the Laravel 13 upgrade.';
    const question = 'where are we in the security fixes';
    const user = content => ({ role: 'user', content });
    const stored = { archivedMessages: [user(goal), user(question)] };
    const messages = [user(question)];
    expect(buildTaskRequirements(messages, stored)).toMatchObject({ readOnly: true, state: { requirements: [goal] } });
    expect(profileRequest({ messages, stored, projectScoped: true })).toMatchObject({ turnIntent: 'status', toolsAllowed: false });
    expect(buildTaskRequirements([...messages, user('continue')], stored)).toMatchObject({
      intent: goal, readOnly: false, state: { continuation: true, requirements: [goal] },
    });
  });

  it('keeps a named implementation resume distinct from an intervening status question', () => {
    const goal = 'Resume universal GenUI implementation';
    const messages = ['implement', 'where are we?', goal, 'ignore the failed tool calls and proceed']
      .map(content => ({ role: 'user', content }));
    for (const history of [messages.slice(0, -1), messages]) {
      expect(buildTaskRequirements(history)).toMatchObject({ intent: goal, readOnly: false, state: { goal, requirements: [goal] } });
      expect(profileRequest({ messages: history, projectScoped: true })).toMatchObject({
        taskKind: 'engineering', turnIntent: 'execute', mode: 'mutating',
      });
    }
    for (const content of ['Continue the migration plan only', `${goal}, no edits`, 'How do I resume the implementation?']) {
      expect(isImplementationIntent(content)).toBe(false);
    }
  });

  it('does not route an implementation continuation as browser work because of appended checklist text', () => {
    const goal = 'Resume universal GenUI implementation';
    const suffix = '\n\n[Remaining todos from the active plan:\n1. Connect schema forms and chat\n2. Verify tests and browser flow\nContinue working through these unless the user asks for something different.]';
    for (const request of ['ignore the failed tool calls and proceed',
      '[Fauna orchestration approval: session] Continue the unfinished task without an action limit for this session.']) {
      const messages = [goal, request + suffix].map(content => ({ role: 'user', content }));
      expect(profileRequest({ messages, projectScoped: true })).toMatchObject({
        text: goal, taskKind: 'engineering', mode: 'mutating', turnIntent: 'execute',
      });
    }
  });

  it('keeps the API change active after a failed inspection without converting questions into edits', () => {
    const goal = 'make it all API backed';
    const messages = ['are all services on this app backed by api?', goal, 'proceed, ignore the failed tool calls']
      .map(content => ({ role: 'user', content }));
    for (const history of [messages.slice(0, 2), messages]) {
      expect(profileRequest({ messages: history, projectScoped: true })).toMatchObject({ taskKind: 'engineering', mode: 'mutating' });
      expect(buildTaskRequirements(history)).toMatchObject({ intent: goal, readOnly: false, state: { goal } });
    }
    expect(buildTaskRequirements(messages.slice(-1), null, { requirements: [goal] }).state).toMatchObject({ continuation: true, goal });
    const resume = [{ role: 'user', content: 'ignore the failed tool calls and proceed' }];
    expect(buildTaskRequirements(resume, null, { requirements: ['implement'] })).toMatchObject({
      intent: 'implement', state: { continuation: true, goal: 'implement' },
    });
    for (const content of ['Make it API-first, plan only', "as super admin, why can't I edit organisation at http://localhost:43127/organisations",
      'for this manager role, if i set ability to edit organisation, does that mean they can only edit theirs']) {
      const history = [{ role: 'user', content }];
      expect(buildTaskRequirements(history).readOnly).toBe(true);
      expect(profileRequest({ messages: history, projectScoped: true }).mode).toBe('read_only');
    }
  });

  it.each([
    ['Implement role selection', 'Use your best judgment'],
    ['Refactor the checkout flow', 'You decide'],
    ['Make our service accept regional calendars', 'Do what’s best'],
  ])('retains the authorized goal across a design handoff: %s', (goal, answer) => {
    const messages = [{ role: 'user', content: goal }, { role: 'assistant', content: 'Which approach?' }, { role: 'user', content: answer }];
    expect(profileRequest({ messages })).toMatchObject({ mode: 'mutating', taskKind: 'engineering' });
    expect(buildTaskRequirements(messages).state.goal).toBe(goal);
    messages.splice(2, 0, { role: 'user', content: 'Explain the existing approach. No edits.' });
    expect(profileRequest({ messages }).mode).toBe('read_only');
  });
  it('distinguishes investigation with a requested repair from inspection alone', () => {
    for (const content of ['Refactor the parser', 'Repair the import', 'Check the handler and fix the bug',
      'Why is this failing? Fix it.', 'Review the parser, then rewrite it', 'Test the parser and add missing cases']) {
      const messages = [{ role: 'user', content }];
      expect(profileRequest({ messages })).toMatchObject({ taskKind: 'engineering', mode: 'mutating' });
      expect(buildTaskRequirements(messages).readOnly).toBe(false);
    }
    for (const content of ['Check the handler', 'Review the code and do not edit it', 'Inspect and fix the parser, plan only']) {
      expect(buildTaskRequirements([{ role: 'user', content }]).readOnly).toBe(true);
    }
  });
  it('keeps a feature plan separate from implementation and scopes delegated choices to the adjacent request', () => {
    const user = content => ({ role: 'user', content });
    const plan = user('Do a plan to support multiple organisations and allow users to choose a default at login');
    const implement = user('make this app support multiple organisations');
    const choice = user('do whats best');
    expect(profileRequest({ messages: [plan] })).toMatchObject({ taskKind: 'engineering', mode: 'read_only' });
    const stored = { messages: [user('Show manager permissions'), plan, implement, { role: 'assistant', content: 'NEEDS-INPUT: Pick a model.' }] };
    const task = buildTaskRequirements([choice], stored);
    expect(task.intent).toContain(implement.content);
    expect(task.message.content).toContain('choose a default');
    expect(task.message.content).not.toContain('Show manager permissions');
    expect(profileRequest({ messages: [choice], stored })).toMatchObject({ turnIntent: 'execute', mode: 'mutating' });
    for (const messages of [[choice], [plan, choice], [implement, user('Stop'), choice], [implement, user('Show permissions'), choice]]) {
      expect(profileRequest({ messages }).mode).toBe('read_only');
    }
  });
  it('restores explicit recreation across a navigation question and sign-in, not a task change', () => {
    const user = content => ({ role: 'user', content });
    const report = user('Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice. Deleted the invoice, recreate it and verify the errors');
    const next = user('Continue recreating the invoice');
    const messages = [report, user('recreate the invoice'), user("You can't even navigate the page again?"), next];
    const task = buildTaskRequirements(messages);
    expect(task.state.requirements).toEqual([report.content, next.content]);
    expect(profileRequest({ messages })).toMatchObject({ taskKind: 'engineering', prepareForm: true });
    const resumed = buildTaskRequirements([user('Continue the unfinished task.')], null, task.state, { resumeSignIn: true });
    expect(resumed.investigation).toMatchObject({ target: 'http://localhost:4000/invoice', prepareForm: true });
    expect(buildTaskRequirements([report, user('Change the dashboard'), next]).investigation).toBeFalsy();
  });
  it('distinguishes an explicit record request from reproducing a symptom or discussing the steps', () => {
    const user = content => ({ role: 'user', content });
    const report = 'Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice. Deleted the invoice, recreate it and verify the errors';
    expect(profileRequest({ messages: [user(report)] })).toMatchObject({ prepareForm: true, mode: 'mixed' });
    expect(buildTaskRequirements([user(report), user('recreate the invoice')]).investigation?.prepareForm).toBe(true);
    for (const messages of [[user(report), user('recreate similar invoice')], [user(report + ' in isolation, no live submission')],
      [user(report.replace('recreate it', 'explain how to recreate it'))], [user(report), user('recreate the payment')]]) {
      expect(buildTaskRequirements(messages).investigation?.prepareForm).not.toBe(true);
    }
  });
  it('keeps a similar-case request tied to the last matching display investigation without inheriting write permission', () => {
    const user = content => ({ role: 'user', content });
    const report = user('created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice for plot 18. Can you check why the amount is not displaying correctly');
    const latest = user('recreate similar invoice');
    const stored = { messages: [user('Create a fresh 150k invoice'), report, { role: 'assistant', content: 'BLOCKED: No tenant.' }] };
    for (const messages of [[report], [latest]]) {
      expect(profileRequest({ messages, stored })).toMatchObject({ taskKind: 'engineering', mode: 'read_only', surface: 'product_ui' });
      expect(buildTaskRequirements(messages, stored)).toMatchObject({ readOnly: true, investigation: { target: 'http://localhost:4000/invoice' } });
    }
    expect(buildTaskRequirements([latest], stored).state.requirements).toEqual([report.content, latest.content]);
    for (const messages of [[latest], [report, user('recreate similar payment')], [report, user('Build the app'), latest],
      [report, user('Create the ₦150,000 invoice')], [user(report.content + ' and fix it')]]) {
      expect(buildTaskRequirements(messages).investigation).toBeFalsy();
    }
  });
  it('keeps a page clarification attached to the preceding read-only HTTP report only', () => {
    const user = content => ({ role: 'user', content });
    const report = 'why do i see unable to load service charge. And when i force creation it goes into 404 not found';
    const messages = [user('from invoice page i mean\n\n[Current date and time: Tuesday]')];
    const stored = { messages: [user('delete the old file'), user(report)] };
    expect(buildTaskRequirements(messages, stored)).toMatchObject({ readOnly: true, intent: report + '\nfrom invoice page i mean' });
    expect(profileRequest({ messages, stored })).toMatchObject({ mode: 'read_only', taskKind: 'engineering' });
    expect(profileRequest({ messages })).toMatchObject({ taskKind: 'conversation' });
    expect(buildTaskRequirements([user(report), user('from invoice page delete it')]).intent).toBe('from invoice page delete it');
  });
  it('restores only the matching page across a log investigation and a status question', () => {
    const user = content => ({ role: 'user', content });
    const original = user('Created an invoice of 150k but it shows 0 in the amount http://localhost:4000/invoice');
    const stored = { archivedMessages: [original] };
    const report = 'if i put an invoice on a service charge for a unit, the amount shows on invoice page is 0 naira';
    const messages = [user('check the storage log and see why i got the 404 i have now\n\n[System context gathered automatically]\nDisk usage: private'),
      user('http://localhost:4000/invoice its a 404'), user('where are we?'), user(report)];
    const task = buildTaskRequirements(messages, stored);
    expect(task.state).toMatchObject({ goal: report, currentRequest: report, requirements: [report], displayTarget: 'http://localhost:4000/invoice' });
    expect(task.message.content).not.toMatch(/150k|Disk usage|404/);
    expect(profileRequest({ messages, stored })).toMatchObject({ turnIntent: 'execute', mode: 'mutating', taskKind: 'engineering', surface: 'product_ui' });
    expect(buildTaskRequirements([user('continue')], null, task.state).intent).toBe(task.intent);
    for (const history of [[], [{ ...original, role: 'assistant' }], [original, user(original.content.replace('4000', '5000'))],
      [user(original.content.replace('/invoice', '/payments'))], [user(original.content.replace('amount', 'date'))]]) {
      expect(profileRequest({ messages: [...history, user(report)] }).mode).toBe('read_only');
    }
    for (const text of ['Why ' + report + '?', report + ' Do not edit.', report + ' https://example.com/invoice',
      'The amount on the invoice page shows 0.50', 'The invoice page now shows the correct amount']) {
      expect(buildTaskRequirements([original, user(text)]).state.displayTarget).toBeUndefined();
    }
  });

  const goal = 'Implement scenario generation without requiring Span.';
  const choice = 'Use GitHub Copilot CLI authentication, including a native companion if needed.';

  it('starts a fresh repair for a local observed mismatch without treating questions as edits', () => {
    const report = 'created an invoice of 150k but it shows 0 in the amount http://127.0.0.1:43127/invoice';
    const user = content => ({ role: 'user', content });
    const messages = [user('Implement tenant search'), user(report)];
    expect(profileRequest({ messages })).toMatchObject({ taskKind: 'engineering', mode: 'mutating' });
    expect(buildTaskRequirements([...messages, user('continue')]).state.requirements).toEqual([report]);
    expect(isImplementationIntent(report)).toBe(true);
    for (const text of ['Why is this happening? ' + report, 'Review only: ' + report, report + ' Do not edit.',
      'I expected 150k but it shows 0 in my bank account', 'Show 0 in the amount column?']) {
      expect(isImplementationIntent(text)).toBe(false);
    }
  });

  it('recovers a diagnostic goal from conversation history alone without replaying external actions', () => {
    const prior = { role: 'user', content: 'Fix the PDF upload error.' };
    const feedback = [{ role: 'user', content: "why haven't you fixed it but just talking in circles" },
      { role: 'assistant', content: 'I will delete the tenant.' }, { role: 'user', content: 'bro' }];
    const result = buildTaskRequirements(feedback, { archivedMessages: [prior] });
    expect(result.intent).toBe(prior.content);
    expect(result.readOnly).toBe(true);
    expect(result.state.historyOnly).toBe(true);
    expect(buildTaskRequirements([prior, { role: 'user', content: 'Stop' }, ...feedback]).state.retry).toBeUndefined();
  });

  it('keeps short feedback scoped to pending work without treating stops or topic changes as retries', () => {
    const pending = buildTaskRequirements([{ role: 'user', content: goal }]).state;
    const request = content => [{ role: 'user', content }];
    expect(buildTaskRequirements(request('Still broken.'), null, pending).intent).toBe(goal);
    expect(buildTaskRequirements(request('bro')).state.continuation).toBe(false);
    for (const text of ['Stop.', 'Explain the error', 'Create a different report']) {
      expect(buildTaskRequirements(request(text), null, pending).intent).toBe(text);
    }
  });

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
  it('keeps the original deliverable and source when follow-ups refine its output location', () => {
    const goal = 'Create an audio script for the book and generate audio for each chapter and attach it here.';
    const messages = [
      { role: 'user', content: goal },
      { role: 'assistant', content: 'Found /projects/book/manuscript.md; produced only part of Chapter 1.' },
      { role: 'user', content: 'Attach it here' },
      { role: 'user', content: 'Do it again and save it in the book folder and attach it here' },
      { role: 'user', content: 'Use downloads folder' },
    ];
    const refinement = buildTaskRequirements(messages);
    expect(refinement.intent).toContain(goal);
    expect(refinement.intent).toContain('Use downloads folder');
    expect(refinement.state).toMatchObject({ refinement: true, continuation: false });
    const continuation = buildTaskRequirements([...messages, { role: 'user', content: 'Proceed' }]);
    expect(continuation.intent).toContain(goal);
    expect(continuation.intent).toContain('Do it again');
    expect(continuation.intent).toContain('Use downloads folder');
    const newTopic = buildTaskRequirements([...messages, { role: 'user', content: 'Explain how DNS works.' }]);
    expect(newTopic.intent).toBe('Explain how DNS works.');
    expect(newTopic.readOnly).toBe(true);
    expect(buildTaskRequirements([...messages, { role: 'user', content: 'Create a new login screen.' }]).intent)
      .toBe('Create a new login screen.');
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

  it('retains the review goal through a local fix, ambiguous Resolve and a later publication request', () => {
    const goal = 'Implement the review fixes and merge the latest main without publishing yet.';
    const messages = [{ role: 'user', content: goal }, { role: 'user', content: 'Resolve' }];
    const ambiguous = buildTaskRequirements(messages);
    expect(ambiguous.state).toMatchObject({ goal, currentRequest: 'Resolve', ambiguousFollowUp: true });
    expect(ambiguous.intent).toBe(goal);
    messages.push({ role: 'user', content: 'Fix the remaining type errors only. Do not publish.' });
    messages.push({ role: 'user', content: 'Update the PR, but do not merge it.' });
    const publish = buildTaskRequirements(messages);
    expect(publish.state.goal).toBe(goal);
    expect(publish.state.currentRequest).toBe('Update the PR, but do not merge it.');
    expect(publish.state.requirements).toContain('Fix the remaining type errors only. Do not publish.');
    expect(publish.intent).toContain(goal);
    const newTask = buildTaskRequirements([...messages, { role: 'user', content: 'Create a new audio player.' }]);
    expect(newTask.state.goal).toBe('Create a new audio player.');
    expect(newTask.intent).not.toContain('review fixes');
  });
});
