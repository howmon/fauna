import fs from 'node:fs';
import vm from 'node:vm';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { sanitizeSuggestion } from '../server/routes/compose-suggest.js';

describe('sanitizeSuggestion', () => {
  it('passes through a clean single-word continuation', () => {
    expect(sanitizeSuggestion(' the database', 'connect to')).toBe(' the database');
  });

  it('keeps only the first line', () => {
    expect(sanitizeSuggestion('first part\nsecond part', 'draft')).toBe('first part');
  });

  it('strips wrapping quotes and backticks', () => {
    expect(sanitizeSuggestion('"hello world"', 'say ')).toBe('hello world');
    expect(sanitizeSuggestion('`code`', 'run ')).toBe('code');
  });

  it('drops an echoed copy of the draft', () => {
    expect(sanitizeSuggestion('connect to the server', 'connect to')).toBe(' the server');
  });

  it('rejects punctuation-only continuations', () => {
    expect(sanitizeSuggestion('...', 'hmm')).toBe('');
    expect(sanitizeSuggestion('  !? ', 'wow')).toBe('');
  });

  it('returns empty for empty/nullish input', () => {
    expect(sanitizeSuggestion('', 'x')).toBe('');
    expect(sanitizeSuggestion(null, 'x')).toBe('');
    expect(sanitizeSuggestion(undefined, 'x')).toBe('');
  });

  it('caps length at 120 chars', () => {
    const long = 'a'.repeat(300);
    expect(sanitizeSuggestion(long, 'draft').length).toBe(120);
  });

  it('removes carriage returns', () => {
    expect(sanitizeSuggestion('done\r', 'all ')).toBe('done');
  });
});

describe('composer suggestion request budget', () => {
  afterEach(() => vi.useRealTimers());

  it('sends bounded recent context without scanning old message bodies', async () => {
    vi.useFakeTimers();
    const draft = 'Draft '.repeat(1000);
    const input = { value: draft, selectionStart: draft.length, selectionEnd: draft.length };
    const oldContent = vi.fn(() => 'Old message');
    const messages = Array.from({ length: 1000 }, () => ({
      role: 'assistant', get content() { return oldContent(); },
    }));
    messages.push(
      ...['user', 'assistant', 'user', 'assistant'].map(role => ({ role, content: 'Recent context '.repeat(10000) })),
      { role: 'system', content: 'Not suggestion context' },
      { role: 'assistant', content: '   ' },
    );
    const request = vi.fn().mockResolvedValue({ json: async () => ({ suggestion: '' }) });
    const context = {
      window: {}, document: { getElementById: id => id === 'msg-input' ? input : null },
      localStorage: { getItem: () => null }, state: { currentId: 'one' },
      getConv: () => ({ messages }), fetch: request, AbortController, setTimeout, clearTimeout, Date,
    };
    vm.runInNewContext(fs.readFileSync(new URL('../public/js/ai-autocomplete.js', import.meta.url), 'utf8'), context);
    context.window.aiAutocompleteOnInput();
    await vi.advanceTimersByTimeAsync(500);
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body.text).toBe(draft.slice(-2000));
    expect(body.context.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(body.context.every(message => message.content.length <= 600)).toBe(true);
    expect(request.mock.calls[0][1].body.length).toBeLessThan(5000);
    expect(oldContent).not.toHaveBeenCalled();
  });
});
