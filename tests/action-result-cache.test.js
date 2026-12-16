import { describe, expect, it, vi } from 'vitest';
import { ActionResultCache, canonicalActionKey } from '../server/lib/action-result-cache.js';

describe('action result cache', () => {
  it('canonicalizes equivalent argument objects', () => {
    expect(canonicalActionKey('read', { path: '/a', range: { end: 2, start: 1 } }))
      .toBe(canonicalActionKey('read', { range: { start: 1, end: 2 }, path: '/a' }));
  });

  it('reuses results only within the current project revision', () => {
    const cache = new ActionResultCache();
    cache.set('project-a', 'read', { path: '/a' }, 'first');

    expect(cache.get('project-a', 'read', { path: '/a' })).toBe('first');
    expect(cache.get('project-b', 'read', { path: '/a' })).toBeNull();

    cache.invalidate('project-a', 'write');
    expect(cache.get('project-a', 'read', { path: '/a' })).toBeNull();
    expect(cache.snapshot('project-a').map(event => event.status)).toEqual([
      'completed', 'reused', 'invalidated',
    ]);
  });

  it('expires stale entries', () => {
    vi.useFakeTimers();
    const cache = new ActionResultCache({ ttlMs: 100 });
    cache.set('project-a', 'read', {}, 'value');
    vi.advanceTimersByTime(101);
    expect(cache.get('project-a', 'read', {})).toBeNull();
    vi.useRealTimers();
  });
});