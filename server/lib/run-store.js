import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { saveJsonAtomic } from './json-store.js';
import { createTurnLedger, matchesInterruptedWrite } from './turn-ledger.js';

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function safeId(value) {
  const id = String(value || '');
  if (!/^[a-zA-Z0-9_.-]+$/.test(id)) throw new Error('Invalid run id');
  return id;
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { return fallback; }
}

function readJsonl(file) {
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (_) { return []; }
  return raw.split('\n').filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line)]; } catch (_) { return []; }
  });
}

export function createRunStore({ configDir }) {
  const dir = path.join(configDir, 'runs');
  const indexFile = path.join(dir, 'index.json');
  const emitter = new EventEmitter();

  function readIndex() {
    const value = readJson(indexFile, { schema: 1, runs: [] });
    return value && Array.isArray(value.runs) ? value : { schema: 1, runs: [] };
  }

  function writeIndex(index) {
    fs.mkdirSync(dir, { recursive: true });
    saveJsonAtomic(indexFile, index);
  }

  function eventFile(runId) {
    return path.join(dir, `${safeId(runId)}.jsonl`);
  }

  function get(runId) {
    return readIndex().runs.find(run => run.id === runId) || null;
  }

  function update(runId, patch) {
    const index = readIndex();
    const position = index.runs.findIndex(run => run.id === runId);
    if (position < 0) return null;
    const current = index.runs[position];
    const nextPatch = typeof patch === 'function' ? patch(current) : patch;
    const next = { ...current, ...nextPatch, id: current.id, updatedAt: Date.now() };
    index.runs[position] = next;
    writeIndex(index);
    return next;
  }

  function create(meta = {}) {
    const now = Date.now();
    const id = safeId(meta.id || `run-${now}-${crypto.randomBytes(4).toString('hex')}`);
    if (get(id)) throw Object.assign(new Error(`Run already exists: ${id}`), { code: 'duplicate_run' });
    const run = {
      id,
      kind: meta.kind || 'chat',
      runnerPid: meta.runnerPid || null,
      status: meta.status || 'running',
      conversationId: meta.conversationId || null,
      projectId: meta.projectId || null,
      agentName: meta.agentName || null,
      parentRunId: meta.parentRunId || null,
      ownerId: meta.ownerId || null,
      model: meta.model || null,
      capabilitySnapshot: meta.capabilitySnapshot || null,
      nextEventId: 1,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      pause: null,
      controls: [],
    };
    const index = readIndex();
    index.runs.push(run);
    writeIndex(index);
    append(id, 'run.created', { run: { ...run, controls: undefined } });
    return get(id);
  }

  function append(runId, type, data = {}) {
    const run = get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const event = { id: run.nextEventId, runId, type, ts: Date.now(), data };
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(eventFile(runId), JSON.stringify(event) + '\n');
    update(runId, { nextEventId: event.id + 1 });
    emitter.emit(runId, event);
    emitter.emit('*', event);
    return event;
  }

  function events(runId, { after = 0, limit = 1000 } = {}) {
    const cursor = Math.max(0, Number(after) || 0);
    const cap = Math.max(1, Math.min(5000, Number(limit) || 1000));
    return readJsonl(eventFile(runId)).filter(event => event.id > cursor).slice(0, cap);
  }

  function list(filters = {}) {
    return readIndex().runs
      .filter(run => !filters.kind || run.kind === filters.kind)
      .filter(run => !filters.status || run.status === filters.status)
      .filter(run => !filters.conversationId || run.conversationId === filters.conversationId)
      .filter(run => !filters.projectId || run.projectId === filters.projectId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  function setStatus(runId, status, detail = {}) {
    const completedAt = TERMINAL_STATUSES.has(status) ? Date.now() : null;
    const run = update(runId, { status, completedAt, pause: status === 'paused' ? get(runId)?.pause : null });
    if (!run) return null;
    append(runId, `run.${status}`, detail);
    return get(runId);
  }

  function pause(runId, pauseRecord) {
    const pause = {
      id: pauseRecord?.id || `pause-${crypto.randomBytes(6).toString('hex')}`,
      type: pauseRecord?.type || 'approval',
      status: 'pending',
      prompt: pauseRecord?.prompt || '',
      payload: pauseRecord?.payload || null,
      createdAt: Date.now(),
      expiresAt: pauseRecord?.expiresAt || null,
      resolution: null,
    };
    update(runId, { status: 'paused', pause });
    append(runId, 'run.paused', { pause });
    return pause;
  }

  function resolvePause(runId, pauseId, resolution) {
    const run = get(runId);
    if (run?.status !== 'paused' || !run.pause || run.pause.id !== pauseId || run.pause.status !== 'pending') return null;
    if (run.pause.type === 'approval' && run.pause.payload?.toolName && (!['allow', 'deny'].includes(resolution?.decision)
      || (resolution.decision === 'allow' && run.pause.expiresAt && Date.now() >= run.pause.expiresAt))) return null;
    const pause = { ...run.pause, status: 'resolved', resolvedAt: Date.now(), resolution };
    update(runId, { status: 'running', pause });
    append(runId, 'run.resumed', { pauseId, resolution });
    return pause;
  }

  function enqueueControl(runId, action, payload = {}) {
    if (!['steer', 'queue', 'interrupt', 'cancel'].includes(action)) throw new Error('Invalid run control');
    const run = get(runId);
    if (!run) throw new Error('Run not found');
    if (payload.clientId != null) {
      if (typeof payload.clientId !== 'string' || !payload.clientId.trim()) throw new Error('Invalid control client ID');
      const prior = run.controls?.find(item => item.payload?.clientId === payload.clientId);
      if (prior) {
        if (prior.action !== action || !isDeepStrictEqual(prior.payload, payload)) {
          throw Object.assign(new Error('Control client ID already used for a different request'), { code: 'control_conflict' });
        }
        return prior;
      }
    }
    const control = { id: `ctl-${crypto.randomBytes(6).toString('hex')}`, action, payload, status: 'pending', createdAt: Date.now() };
    update(runId, run => ({ controls: [...(run.controls || []), control] }));
    append(runId, 'run.control.queued', { control });
    return control;
  }

  function takeControls(runId, actions = null) {
    const run = get(runId);
    if (!run) return [];
    const allowed = actions ? new Set(actions) : null;
    const taken = (run.controls || []).filter(item => item.status === 'pending' && (!allowed || allowed.has(item.action)));
    if (!taken.length) return [];
    const ids = new Set(taken.map(item => item.id));
    update(runId, current => ({
      controls: (current.controls || []).map(item => ids.has(item.id) ? { ...item, status: 'applied', appliedAt: Date.now() } : item),
    }));
    for (const control of taken) append(runId, 'run.control.applied', { controlId: control.id, action: control.action });
    return taken;
  }

  function subscribe(runId, listener) {
    emitter.on(runId, listener);
    return () => emitter.off(runId, listener);
  }

  function summary(runId) {
    const run = get(runId);
    if (!run) return null;
    const allEvents = events(runId, { limit: 5000 });
    const tools = allEvents.filter(event => event.type === 'tool.completed');
    const models = allEvents.filter(event => event.type === 'model.response');
    const usageEvents = allEvents.filter(event => event.type === 'token_usage');
    const cacheEvents = allEvents.filter(event => /cache/i.test(event.type));
    const effectEvents = allEvents.filter(event => event.type === 'tool.effect');
    const actionEvents = allEvents.filter(event => event.type.startsWith('action.'));
    const latestUsage = usageEvents.at(-1)?.data || {};
    return {
      run,
      eventCount: allEvents.length,
      lastEventId: allEvents.at(-1)?.id || 0,
      toolCalls: tools.length,
      toolFailures: tools.filter(event => event.data?.ok === false).length,
      modelRounds: models.length || Number(latestUsage.iterations) || 0,
      promptTokens: models.reduce((sum, event) => sum + (Number(event.data?.promptTokens) || 0), 0) || Number(latestUsage.prompt) || 0,
      completionTokens: models.reduce((sum, event) => sum + (Number(event.data?.completionTokens) || 0), 0) || Number(latestUsage.completion) || 0,
      cacheEvents: cacheEvents.length,
      effectEvents: effectEvents.length,
      actionEvents: actionEvents.length,
      validation: effectEvents.at(-1)?.data?.validation || [],
      durationMs: (run.completedAt || Date.now()) - run.createdAt,
    };
  }

  function recoverInterruptedChats() {
    for (const run of list({ kind: 'chat' })) {
      if (run.status !== 'running' && !(run.status === 'paused' && run.pause?.type === 'approval' && run.pause.payload?.toolName)) continue;
      if (!Number.isSafeInteger(run.runnerPid) || run.runnerPid <= 0) continue;
      try {
        process.kill(run.runnerPid, 0);
        continue;
      } catch (error) {
        if (error.code !== 'ESRCH') {
          console.warn('[runs] Cannot confirm runner exit:', run.id, error.message);
          continue;
        }
      }
      const ledger = createTurnLedger({ runStore: { events, append }, runId: run.id });
      const unsettled = [];
      const reconciled = [];
      for (const action of ledger.recover()) {
        if (action.state !== 'unknown') continue;
        const { actionId, toolName, intendedEffect } = action;
        if (matchesInterruptedWrite(action, run.taskScope?.root)) {
          reconciled.push({ actionId, toolName, reason: 'content_matches' });
        } else {
          unsettled.push({ actionId, toolName, intendedEffect });
        }
      }
      const interruption = { reason: 'runner_exited', unsettled, reconciled };
      update(run.id, { interruption });
      append(run.id, 'error', { type: 'error', code: 'run_interrupted', error: unsettled.length
        ? 'Run interrupted. Check the outcome of pending tools in Runs before retrying.'
        : 'Run interrupted before completion.' });
      setStatus(run.id, 'failed', { interruption });
    }
  }

  return { create, get, update, list, append, events, setStatus, pause, resolvePause, enqueueControl, takeControls, subscribe, summary, recoverInterruptedChats };
}
