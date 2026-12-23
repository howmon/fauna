export const DEFAULT_ACTION_LIMIT = 60;
export const DEFAULT_ACTION_WINDOW_MS = 60 * 60 * 1000;

export class SessionActionLimiter {
  constructor({ maxActions = DEFAULT_ACTION_LIMIT, windowMs = DEFAULT_ACTION_WINDOW_MS, now = Date.now } = {}) {
    this.maxActions = maxActions;
    this.windowMs = windowMs;
    this.now = now;
    this.timestamps = new Map();
    this.pending = new Map();
    this.unlimited = new Set();
    this.grants = new Map();
  }

  _recent(session) {
    const cutoff = this.now() - this.windowMs;
    const recent = (this.timestamps.get(session) || []).filter(timestamp => timestamp > cutoff);
    if (recent.length) this.timestamps.set(session, recent);
    else this.timestamps.delete(session);
    return recent;
  }

  getLimit(session) {
    if (!session || this.unlimited.has(session)) return null;
    const recent = this._recent(session);
    const pending = this.pending.get(session) || 0;
    if (recent.length + pending < this.maxActions) return null;
    return {
      used: recent.length,
      pending,
      max: this.maxActions,
      windowMinutes: Math.round(this.windowMs / 60000),
      retryAfterSeconds: recent.length >= this.maxActions
        ? Math.max(1, Math.ceil((recent[0] + this.windowMs - this.now()) / 1000))
        : null,
    };
  }

  checkpoint(session) {
    return this._recent(session).slice();
  }

  restoreUsage(session, timestamps) {
    if (!Array.isArray(timestamps) || !timestamps.every(Number.isFinite)) throw new Error('Invalid action budget');
    this.timestamps.set(session, [...timestamps, ...this._recent(session)].sort((a, b) => a - b));
    this._recent(session);
  }

  reserve(session) {
    const limit = this.getLimit(session);
    if (limit) return { admitted: false, limit, reservation: null };
    if (!session || this.unlimited.has(session)) {
      return { admitted: true, limit: null, reservation: inertReservation() };
    }
    const grant = this.grants.get(session) || 0;
    this.pending.set(session, (this.pending.get(session) || 0) + 1);
    let settled = false;
    const settle = (record) => {
      if (settled) return;
      settled = true;
      if ((this.grants.get(session) || 0) !== grant) return;
      const pending = Math.max(0, (this.pending.get(session) || 1) - 1);
      if (pending) this.pending.set(session, pending);
      else this.pending.delete(session);
      if (record) {
        const recent = this._recent(session);
        recent.push(this.now());
        this.timestamps.set(session, recent);
      }
    };
    return {
      admitted: true,
      limit: null,
      reservation: {
        record: () => settle(true),
        release: () => settle(false),
      },
    };
  }

  allowMore(session) {
    if (!session) return;
    this.grants.set(session, (this.grants.get(session) || 0) + 1);
    this.timestamps.delete(session);
    this.pending.delete(session);
  }

  allowUnlimited(session) {
    if (!session) return;
    this.unlimited.add(session);
    this.allowMore(session);
  }
}

function inertReservation() {
  return { record() {}, release() {} };
}

export function formatActionLimit(limit) {
  const retry = limit.retryAfterSeconds
    ? ` Retry after ${limit.retryAfterSeconds} seconds,`
    : '';
  return `This session used ${limit.used} of ${limit.max} substantive actions in the last ${limit.windowMinutes} minutes and has ${limit.pending} pending.${retry} or explicitly allow more actions.`;
}