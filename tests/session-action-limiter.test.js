import { describe, expect, it } from 'vitest';
import { SessionActionLimiter, formatActionLimit } from '../server/lib/session-action-limiter.js';

describe('SessionActionLimiter', () => {
  it('counts pending reservations before admitting parallel work', () => {
    const limiter = new SessionActionLimiter({ maxActions: 2, now: () => 1000 });
    const first = limiter.reserve('session');
    const second = limiter.reserve('session');
    const blocked = limiter.reserve('session');
    expect(first.admitted).toBe(true);
    expect(second.admitted).toBe(true);
    expect(blocked).toMatchObject({ admitted: false, limit: { used: 0, pending: 2, max: 2 } });
    first.reservation.record();
    second.reservation.release();
    expect(limiter.getLimit('session')).toBeNull();
  });

  it('expires recorded actions over the sliding window', () => {
    let now = 1000;
    const limiter = new SessionActionLimiter({ maxActions: 1, windowMs: 500, now: () => now });
    limiter.reserve('session').reservation.record();
    expect(limiter.getLimit('session')).toMatchObject({ used: 1, pending: 0 });
    now = 1501;
    expect(limiter.getLimit('session')).toBeNull();
  });

  it('supports bounded and unlimited user grants', () => {
    const limiter = new SessionActionLimiter({ maxActions: 1, now: () => 1000 });
    limiter.reserve('session').reservation.record();
    expect(limiter.reserve('session').admitted).toBe(false);
    limiter.allowMore('session');
    expect(limiter.reserve('session').admitted).toBe(true);
    limiter.allowUnlimited('session');
    expect(limiter.getLimit('session')).toBeNull();
  });

  it('formats an actionable refusal', () => {
    expect(formatActionLimit({ used: 60, pending: 0, max: 60, windowMinutes: 60, retryAfterSeconds: 30 }))
      .toContain('explicitly allow more actions');
  });
});