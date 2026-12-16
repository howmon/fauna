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
    const result = this.inspect(scope, toolName, args);
    return result.hit ? result.value : null;
  }

  inspect(scope, toolName, args) {
    const normalizedScope = String(scope);
    const key = canonicalActionKey(toolName, args);
    const storageKey = `${normalizedScope}|${key}`;
    const entry = this.entries.get(storageKey);
    const revision = this.revision(normalizedScope);
    let reason = 'not_found';
    if (entry && entry.revision !== revision) reason = 'workspace_revision';
    else if (entry && Date.now() - entry.createdAt > this.ttlMs) reason = 'expired';
    if (!entry || reason !== 'not_found') {
      if (entry) this.entries.delete(storageKey);
      this.record(normalizedScope, { toolName, key, status: 'miss', reason, revision });
      return { hit: false, value: null, reason, revision };
    }
    this.record(normalizedScope, { toolName, key, status: 'reused', revision: entry.revision });
    return { hit: true, value: entry.value, reason: 'fresh', revision: entry.revision };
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
