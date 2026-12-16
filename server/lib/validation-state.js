const VALID_STATUSES = new Set(['required', 'passed', 'failed', 'unavailable', 'stale', 'not_applicable']);

export class ValidationState {
  constructor(records = []) {
    this.records = new Map(records.map(record => [record.kind, { ...record }]));
  }

  require(requirement) {
    if (!requirement?.kind || !VALID_STATUSES.has(requirement.status)) throw new Error('Invalid validation requirement');
    this.records.set(requirement.kind, { ...requirement, updatedAt: Date.now() });
    return this.get(requirement.kind);
  }

  record(kind, status, detail = {}) {
    if (!VALID_STATUSES.has(status)) throw new Error(`Invalid validation status: ${status}`);
    const current = this.records.get(kind) || { kind };
    const next = { ...current, ...detail, kind, status, updatedAt: Date.now() };
    this.records.set(kind, next);
    return { ...next };
  }

  get(kind) {
    const value = this.records.get(kind);
    return value ? { ...value } : null;
  }

  snapshot() {
    return [...this.records.values()].map(value => ({ ...value }));
  }

  completion() {
    const records = this.snapshot();
    if (records.some(record => record.status === 'failed' || record.status === 'required' || record.status === 'stale')) return 'blocked';
    if (records.some(record => record.status === 'unavailable')) return 'partial';
    return 'complete';
  }
}
