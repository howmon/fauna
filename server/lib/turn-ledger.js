import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathWithinRoot } from './task-scope.js';

const TERMINAL = new Set(['completed', 'failed']);

// Matching bytes prove the current file state, not who wrote it or whether tests passed.
export function matchesInterruptedWrite(action, root) {
  const args = action.args;
  if (action.toolName !== 'fauna_write_file' || !root || !args?.path || typeof args.path !== 'string'
    || args.append || args.backup || args.path.startsWith('~') || args.overwrite === false
    || typeof args.content !== 'string' || !args.content || (args.encoding && args.encoding !== 'utf8')
    || typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd) || typeof root !== 'string'
    || !path.isAbsolute(root) || Buffer.byteLength(args.content) > 8 * 1024 * 1024) return false;
  const target = path.resolve(args.cwd, args.path);
  if (!pathWithinRoot(target, root)) return false;
  try {
    if (fs.realpathSync(target) !== target) return false;
    const stat = fs.lstatSync(target);
    return stat.isFile() && stat.size === Buffer.byteLength(args.content)
      && fs.readFileSync(target).equals(Buffer.from(args.content));
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[ledger] Cannot reconcile interrupted write:', error.code);
    return false;
  }
}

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
    const actions = new Map();
    let after = 0;
    while (true) {
      const page = runStore.events(runId, { after, limit: 5000 });
      for (const event of page) {
        if (event.type.startsWith('action.')) actions.set(event.data.actionId, event.data);
      }
      if (page.length < 5000) break;
      after = page.at(-1).id;
    }
    return [...actions.values()].map(action => action.state === 'started'
      ? { ...action, state: 'unknown', reconciliation: 'required' }
      : action);
  }

  return { append, reserve, start, settle, recover };
}
