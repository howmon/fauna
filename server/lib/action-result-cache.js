function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonicalize(value[key])]),
  );
}

export function canonicalActionKey(toolName, args = {}) {
  return `${String(toolName)}|${JSON.stringify(canonicalize(args))}`;
}

export class ActionResultCache {
  constructor({ maxEntries = 300, maxLedgerEntries = 1000, ttlMs = 10 * 60 * 1000 } = {}) {
    this.maxEntries = maxEntries;
    this.maxLedgerEntries = maxLedgerEntries;
    this.ttlMs = ttlMs;
    this.entries = new Map();
    this.revisions = new Map();
    this.ledger = [];
  }

  revision(scope) {
    return this.revisions.get(String(scope)) || 0;
  }

  get(scope, toolName, args) {
    const normalizedScope = String(scope);
    const key = canonicalActionKey(toolName, args);
    const entry = this.entries.get(`${normalizedScope}|${key}`);
    if (!entry || entry.revision !== this.revision(normalizedScope) || Date.now() - entry.createdAt > this.ttlMs) {
      if (entry) this.entries.delete(`${normalizedScope}|${key}`);
      return null;
    }
    this.record(normalizedScope, { toolName, key, status: 'reused', revision: entry.revision });
    return entry.value;
  }

  set(scope, toolName, args, value) {
    const normalizedScope = String(scope);
    const key = canonicalActionKey(toolName, args);
    this.entries.set(`${normalizedScope}|${key}`, {
      value,
      revision: this.revision(normalizedScope),
      createdAt: Date.now(),
    });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
    this.record(normalizedScope, { toolName, key, status: 'completed', revision: this.revision(normalizedScope) });
  }

  invalidate(scope, reason = 'mutation') {
    const normalizedScope = String(scope);
    const revision = this.revision(normalizedScope) + 1;
    this.revisions.set(normalizedScope, revision);
    for (const key of this.entries.keys()) {
      if (key.startsWith(`${normalizedScope}|`)) this.entries.delete(key);
    }
    this.record(normalizedScope, { status: 'invalidated', reason, revision });
    return revision;
  }

  record(scope, event) {
    this.ledger.push({ scope: String(scope), at: Date.now(), ...event });
    if (this.ledger.length > this.maxLedgerEntries) {
      this.ledger.splice(0, this.ledger.length - this.maxLedgerEntries);
    }
  }

  snapshot(scope) {
    return this.ledger.filter(event => event.scope === String(scope)).map(event => ({ ...event }));
  }
}
