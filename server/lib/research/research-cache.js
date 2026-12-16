import crypto from 'node:crypto';

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key]) ]));
}

export function researchCacheKey(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(stable(parts))).digest('hex');
}

export class ResearchCache {
  constructor({ maxEntries = 200 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.inflight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false, reason: 'absent' };
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return { hit: false, reason: 'stale' };
    }
    return { hit: true, value: entry.value, fetchedAt: entry.fetchedAt, expiresAt: entry.expiresAt };
  }

  set(key, value, ttlMs) {
    const fetchedAt = Date.now();
    this.entries.set(key, { value, fetchedAt, expiresAt: fetchedAt + ttlMs });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }

  async coalesce(key, operation, { signal = null } = {}) {
    const cached = this.get(key);
    if (cached.hit) return { ...cached, cache: 'hit' };
    let flight = this.inflight.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, subscribers: new Set(), promise: null };
      flight.promise = Promise.resolve()
        .then(() => operation(controller.signal))
        .finally(() => {
          if (this.inflight.get(key) === flight) this.inflight.delete(key);
        });
      this.inflight.set(key, flight);
    }
    const subscriber = Symbol('research-subscriber');
    flight.subscribers.add(subscriber);
    const abort = () => {
      flight.subscribers.delete(subscriber);
      if (!flight.subscribers.size) {
        if (this.inflight.get(key) === flight) this.inflight.delete(key);
        flight.controller.abort(new Error('All research subscribers cancelled'));
      }
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) throw signal.reason || new Error('Research cancelled');
      const value = await Promise.race([
        flight.promise,
        signal ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason || new Error('Research cancelled')), { once: true })) : new Promise(() => {}),
      ]);
      return { hit: false, value, cache: 'miss', missReason: cached.reason };
    } finally {
      signal?.removeEventListener?.('abort', abort);
      flight.subscribers.delete(subscriber);
    }
  }
}
