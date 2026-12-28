import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunStore } from '../server/lib/run-store.js';
import { createTurnLedger } from '../server/lib/turn-ledger.js';

const dirs = [];

function makeStore() {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-run-store-'));
  dirs.push(configDir);
  return { configDir, store: createRunStore({ configDir }) };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('run store', () => {
  it('excludes quit, cancellation and external effects from update recovery', () => {
    const { store, configDir } = makeStore();
    for (const id of ['quit', 'stop', 'effect', 'eligible']) {
      store.create({ id, conversationId: id, turnId: 'turn', runnerPid: process.pid });
      store.update(id, { recovery: { schema: 1, mode: id === 'quit' ? 'restart' : 'quit', ready: true, fingerprint: 'ok' } });
    }
    store.append('effect', 'tool_call', { name: 'fauna_shell_exec' });
    store.enqueueControl('stop', 'cancel');
    store.prepareShutdown(false);
    for (const run of store.list()) store.update(run.id, { runnerPid: 99999999 });
    const restarted = createRunStore({ configDir });
    restarted.recoverInterruptedChats();
    expect(restarted.get('quit').status).toBe('failed');
    expect(restarted.get('stop').status).toBe('cancelled');
    expect(restarted.get('effect').status).toBe('failed');
    expect(restarted.get('eligible').status).toBe('interrupted');
    restarted.enqueueControl('eligible', 'cancel');
    expect(() => restarted.claimResume('eligible', 1, 'ok')).toThrow(/eligible/);
  });

  it('reconciles only exact scoped overwrites and never marks the interrupted run successful', () => {
    const { store, configDir } = makeStore();
    const root = fs.realpathSync(configDir);
    store.create({ id: 'write', runnerPid: 99999999 });
    store.update('write', { taskScope: { root } });
    const ledger = createTurnLedger({ runStore: store, runId: 'write' });
    fs.writeFileSync(path.join(root, 'example'), 'expected');
    const start = args => ledger.start(ledger.reserve({ toolName: 'fauna_write_file',
      intendedEffect: 'workspace_write', args: { cwd: root, path: 'example', content: 'expected', ...args } }));
    const match = start({});
    const uncertain = [start({ append: true }), start({ content: 'different' }), start({ path: 'missing' })];
    store.recoverInterruptedChats();
    const run = store.get('write');
    expect(run.status).toBe('failed');
    expect(run.interruption.reconciled.map(a => a.actionId)).toEqual([match.actionId]);
    expect(run.interruption.unsettled.map(a => a.actionId)).toEqual(uncertain.map(a => a.actionId));
    expect(fs.readFileSync(path.join(root, 'example'), 'utf8')).toBe('expected');
  });

  it('denies expired approvals and retires orphaned approval callbacks on restart', () => {
    const { store } = makeStore();
    store.create({ id: 'approval', runnerPid: 99999999 });
    const pause = store.pause('approval', { payload: { toolName: 'fauna_browser' }, expiresAt: Date.now() - 1 });
    expect(store.resolvePause('approval', pause.id, { decision: 'allow' })).toBeNull();
    expect(store.get('approval').status).toBe('paused');
    store.recoverInterruptedChats();
    expect(store.get('approval')).toMatchObject({ status: 'failed', pause: null });
    expect(store.resolvePause('approval', pause.id, { decision: 'allow' })).toBeNull();
  });

  it('reports a verified package after runner exit without claiming the whole task completed', () => {
    const { store, configDir } = makeStore();
    store.create({ id: 'built', runnerPid: 99999999 });
    store.update('built', { appBuild: { app: '/project/dist/mac-arm64/Test.app' } });
    const next = createRunStore({ configDir });
    next.recoverInterruptedChats();
    expect(next.get('built').status).toBe('failed');
    expect(next.events('built').find(e => e.type === 'error').data.error).toContain('/project/dist/mac-arm64/Test.app');
  });

  it('recovers only abandoned chats, preserving uncertain actions past the first event page', () => {
    const { store, configDir } = makeStore();
    store.create({ id: 'live', runnerPid: process.pid });
    store.create({ id: 'waiting', runnerPid: 99999999 });
    store.pause('waiting', { prompt: 'Continue?' });
    store.create({ id: 'orphan', runnerPid: 99999999 });
    const ledger = createTurnLedger({ runStore: store, runId: 'orphan' });
    const write = () => ledger.start(ledger.reserve({ toolName: 'fauna_write_file', args: { path: 'private' }, intendedEffect: 'workspace_write' }));
    const settled = write();
    fs.appendFileSync(path.join(configDir, 'runs/orphan.jsonl'), Array.from({ length: 5000 },
      (_, index) => JSON.stringify({ id: index + 4, type: 'content' }) + '\n').join(''));
    store.update('orphan', { nextEventId: 5004 });
    ledger.settle(settled, 'completed');
    const uncertain = write();
    const reopened = createRunStore({ configDir });
    reopened.recoverInterruptedChats();
    reopened.recoverInterruptedChats();
    expect(reopened.get('live').status).toBe('running');
    expect(reopened.get('waiting').status).toBe('paused');
    const recovered = reopened.get('orphan');
    expect(recovered.status).toBe('failed');
    expect(recovered.interruption.unsettled).toEqual([{ actionId: uncertain.actionId,
      toolName: 'fauna_write_file', intendedEffect: 'workspace_write' }]);
    expect(reopened.events('orphan', { after: 5003 }).filter(event => event.type === 'run.failed')).toHaveLength(1);
  });
  it('replays pending and applied control receipts across restart without reapplying a message', () => {
    const { store, configDir } = makeStore();
    store.create({ id: 'first' });
    const payload = { text: 'Use totals', clientId: 'queued-1' };
    const first = store.enqueueControl('first', 'steer', payload);
    const reopened = createRunStore({ configDir });
    expect(reopened.enqueueControl('first', 'steer', payload)).toEqual(first);
    expect(reopened.takeControls('first')).toHaveLength(1);
    expect(store.enqueueControl('first', 'steer', payload)).toMatchObject({ id: first.id, status: 'applied' });
    expect(store.takeControls('first')).toEqual([]);
    expect(store.events('first').filter(e => e.type === 'run.control.queued')).toHaveLength(1);
    expect(() => store.enqueueControl('first', 'queue', payload)).toThrow(/already used/);
    expect(() => store.enqueueControl('first', 'steer', { ...payload, text: 'Changed' })).toThrow(/already used/);
    store.create({ id: 'second' });
    expect(store.enqueueControl('second', 'steer', payload).id).not.toBe(first.id);
  });

  it('persists metadata and replays events after a cursor', () => {
    const { configDir, store } = makeStore();
    const run = store.create({ id: 'run-1', kind: 'chat', conversationId: 'conv-1' });
    store.append(run.id, 'content', { content: 'one' });
    store.append(run.id, 'content', { content: 'two' });

    const reopened = createRunStore({ configDir });
    expect(reopened.get(run.id).conversationId).toBe('conv-1');
    expect(reopened.events(run.id, { after: 1 }).map(event => event.data.content)).toEqual(['one', 'two']);
  });

  it('persists pauses and resolves them idempotently', () => {
    const { store } = makeStore();
    const run = store.create({ id: 'approval-run' });
    const pause = store.pause(run.id, { type: 'approval', prompt: 'Allow shell?' });

    expect(store.get(run.id).status).toBe('paused');
    expect(store.resolvePause(run.id, pause.id, { decision: 'allow' }).resolution.decision).toBe('allow');
    expect(store.get(run.id).status).toBe('running');
    expect(store.resolvePause(run.id, pause.id, { decision: 'deny' })).toBeNull();
  });

  it('queues controls and computes a trace summary', () => {
    const { store } = makeStore();
    const run = store.create({ id: 'controlled-run', projectId: 'project-1' });
    store.enqueueControl(run.id, 'steer', { text: 'Focus on tests' });
    expect(store.takeControls(run.id, ['steer'])).toHaveLength(1);
    expect(store.takeControls(run.id, ['steer'])).toEqual([]);

    store.append(run.id, 'model.response', { promptTokens: 20, completionTokens: 5 });
    store.append(run.id, 'tool.completed', { toolName: 'shell', ok: false });
    store.setStatus(run.id, 'completed');
    expect(store.summary(run.id)).toMatchObject({ toolCalls: 1, toolFailures: 1, promptTokens: 20, completionTokens: 5 });
  });

  it('preserves queued control order and pending pauses across restart', () => {
    const { configDir, store } = makeStore();
    const run = store.create({ id: 'restart-run' });
    store.enqueueControl(run.id, 'queue', { text: 'first' });
    store.enqueueControl(run.id, 'queue', { text: 'second' });
    const pause = store.pause(run.id, { type: 'user_action', prompt: 'Choose a path' });

    const reopened = createRunStore({ configDir });
    expect(reopened.get(run.id).pause).toMatchObject({ id: pause.id, status: 'pending', type: 'user_action' });
    expect(reopened.takeControls(run.id, ['queue']).map(control => control.payload.text)).toEqual(['first', 'second']);
  });
});