import crypto from 'node:crypto';

const TERMINAL = new Set(['completed', 'failed']);

export function createTurnLedger({ runStore, runId }) {
  if (!runStore || !runId) return null;

  function append(type, data) {
    return runStore.append(runId, type, { schemaVersion: 2, ...data });
  }

  function reserve({ toolName, args, intendedEffect = 'none', idempotencyKey = null }) {
    const actionId = `act-${crypto.randomBytes(8).toString('hex')}`;
    const record = {
      actionId,
      toolName,
      args,
      idempotencyKey: idempotencyKey || crypto.createHash('sha256').update(`${toolName}|${JSON.stringify(args || {})}`).digest('hex'),
      state: 'reserved',
      intendedEffect,
      at: Date.now(),
    };
    append('action.reserved', record);
    return record;
  }

  function start(record) {
    const next = { ...record, state: 'started', startedAt: Date.now() };
    append('action.started', next);
    return next;
  }

  function settle(record, state, detail = {}) {
    if (!TERMINAL.has(state)) throw new Error(`Invalid terminal action state: ${state}`);
    const next = { ...record, ...detail, state, completedAt: Date.now() };
    append(`action.${state}`, next);
    return next;
  }

  function recover() {
    const events = runStore.events(runId, { limit: 5000 }).filter(event => event.type.startsWith('action.'));
    const actions = new Map();
    for (const event of events) actions.set(event.data.actionId, event.data);
    return [...actions.values()].map(action => action.state === 'started'
      ? { ...action, state: 'unknown', reconciliation: 'required' }
      : action);
  }

  return { append, reserve, start, settle, recover };
}
