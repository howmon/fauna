import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFactoryManager } from '../factory-manager.js';
import { factoryConfig, gradeIdea, validateTestReport } from '../lib/factory-policy.js';
import { createFactoryRuntime, fetchFactoryPage } from '../lib/factory-runtime.js';
import { registerFactoryRoutes } from '../server/routes/factory.js';

const cleanup = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); vi.restoreAllMocks(); });
const settings = {
  enabled: true, gradingModels: ['one', 'two'], implementationModel: 'one', testerModel: 'two',
  remote: 'https://example.com/repo.git', baseBranch: 'main', verifyCommand: 'npm test',
  allowScripts: true, allowPush: true,
};
function grade(model, value = 8) {
  return { model, scores: { value, demand: value, fit: value, differentiation: value, feasibility: value, safety: value },
    rationale: 'Evidence-backed benefit', evidenceIds: ['source-1'], criticalRisk: false };
}
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-factory-'));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const p = { id: 'p', name: 'Project', kanban: { autopilot: true }, backlog: [] };
  let time = Date.UTC(2026, 10, 30);
  const projects = {
    get: id => id === p.id ? p : null, all: () => [p], resolveRoot: () => ({ root: directory }),
    addCard: vi.fn((_id, card) => { const c = { ...card, id: 'card', projectId: p.id }; p.backlog.push(c); return c; }),
    card: (_id, id) => p.backlog.find(c => c.id === id),
    transition: vi.fn((_id, id, column) => { projects.card('p', id).column = column; }),
    complete: vi.fn((_id, id) => { projects.card('p', id).column = 'done'; }),
    rework: vi.fn((_id, id, _pending, blocked) => {
      Object.assign(projects.card('p', id), { column: 'todo', assignee: blocked ? 'human' : 'ai' });
    }),
    block: vi.fn(),
  };
  const git = {
    prepare: vi.fn(async () => ({ checkout: directory, branch: 'factory/feature', baseSha: 'base' })),
    publish: vi.fn(async () => ({ sha: 'candidate', files: ['feature.js'] })),
    head: vi.fn(async () => 'candidate'), remoteHead: vi.fn(async () => 'candidate'),
    fingerprint: vi.fn(async () => 'unchanged'),
  };
  const runtime = {
    models: vi.fn(async () => [{ id: 'one', tools: true }, { id: 'two', tools: true }]),
    brief: vi.fn(async () => ({ description: 'A project' })),
    search: vi.fn(async query => Array.from({ length: 5 }, (_, i) => ({ url: 'https://domain' + (i % 3) + '.com/' + query + '/' + i }))),
    fetch: vi.fn(async url => ({ url, title: 'Source', content: 'Evidence' })),
    call: vi.fn(async ({ role, model }) => ({ tokens: 100, value: role === 'research-plan'
      ? { queries: ['user pain', 'competitor gaps', 'keyword intent'] }
      : role === 'ideas' ? { ideas: [
        { title: 'Promising idea', problem: 'Unmet need', body: 'Implement useful behavior', acceptance: ['Output is correct'], evidenceIds: ['source-1'] },
      ] } : grade(model) })),
    implement: vi.fn(async () => {}),
    test: vi.fn(async () => ({
      report: { sha: 'candidate', criteria: [{ id: 'AC-1', status: 'pass', observed: 'Correct output', evidenceIds: ['check'] }] },
      evidence: [{ id: 'check', sha: 'candidate', ok: true }], mechanical: { ok: true },
    })),
  };
  const manager = createFactoryManager({ directory, projects, git, runtime, now: () => time });
  return { manager, directory, projects, git, runtime, p, advance: ms => { time += ms; } };
}
async function selected(f) {
  await f.manager.configure('p', settings, 0);
  await f.manager.research('p');
  return f.manager.admit('p');
}

describe('Factory grading and configuration', () => {
  it('averages distinct complete model scores and preserves the threshold boundaries', () => {
    const config = factoryConfig();
    expect(gradeIdea([grade('one', 7), grade('two', 9)], ['one', 'two'], config, ['source-1']).average).toBeCloseTo(80);
    expect(gradeIdea([grade('one', 7), grade('two', 8)], ['one', 'two'], config, ['source-1']).status).toBe('eligible');
    expect(gradeIdea([grade('one', 5), grade('two', 5)], ['one', 'two'], config, ['source-1']).status).toBe('held');
    expect(gradeIdea([grade('one', 4), grade('two', 4)], ['one', 'two'], config, ['source-1']).status).toBe('discarded');
    expect(gradeIdea([grade('one', 5), grade('two', 9)], ['one', 'two'], config, ['source-1']).status).toBe('held');
  });
  it('rejects duplicate/missing graders, invalid dimensions, invented sources and unsafe enablement', () => {
    expect(() => factoryConfig({ ...settings, gradingModels: ['one', 'one'] })).toThrow(/distinct/);
    expect(() => factoryConfig({ ...settings, allowPush: false })).toThrow(/consent/);
    expect(() => gradeIdea([grade('one')], ['one', 'two'], factoryConfig(), ['source-1'])).toThrow(/Every/);
    expect(() => gradeIdea([grade('one', NaN), grade('two')], ['one', 'two'], factoryConfig(), ['source-1'])).toThrow(/dimension/);
    expect(() => gradeIdea([grade('one'), grade('two')], ['one', 'two'], factoryConfig(), [])).toThrow(/evidence/);
  });
  it('requires all acceptance IDs and actual same-commit evidence', () => {
    const criterion = { id: 'AC-1', status: 'pass', observed: 'works', evidenceIds: ['e'] };
    expect(() => validateTestReport({ sha: 'old', criteria: [criterion] }, [{ id: 'AC-1' }], [], 'new')).toThrow(/stale/);
    expect(() => validateTestReport({ sha: 'new', criteria: [criterion] }, [{ id: 'AC-1' }], [], 'new')).toThrow(/evidence/);
    expect(() => validateTestReport({ sha: 'new', criteria: [] }, [{ id: 'AC-1' }], [], 'new')).toThrow(/missing/);
  });
});

describe('Factory lifecycle', () => {
  it('is inert when disabled and rejects stale settings writes', async () => {
    const f = fixture();
    await f.manager.tick();
    expect(f.runtime.call).not.toHaveBeenCalled();
    expect(f.git.prepare).not.toHaveBeenCalled();
    await f.manager.configure('p', settings, 0);
    await expect(f.manager.configure('p', settings, 0)).rejects.toThrow(/changed/);
  });
  it('researches, grades, admits once, publishes, independently verifies and completes', async () => {
    const f = fixture();
    const feature = await selected(f);
    expect(feature.state).toBe('queued');
    expect(f.runtime.search).toHaveBeenCalledTimes(3);
    expect(f.runtime.call.mock.calls.filter(([r]) => r.role === 'grade').map(([r]) => r.model)).toEqual(['one', 'two']);
    await expect(f.manager.admit('p')).rejects.toThrow(/active/);
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.projects.complete).toHaveBeenCalledOnce();
    expect(f.manager.get('p').features[0].state).toBe('completed');
    expect(f.git.remoteHead).toHaveBeenCalled();
    expect(f.manager.get('p').usage.tokens).toBe(400);
  });
  it('returns pending alignment items to Kanban and tests the repaired feature again', async () => {
    const f = fixture();
    await selected(f);
    f.runtime.test.mockResolvedValueOnce({
      report: { sha: 'candidate', criteria: [{ id: 'AC-1', status: 'fail', observed: 'Output is wrong', evidenceIds: ['failed-check'] }] },
      evidence: [{ id: 'failed-check', sha: 'candidate', ok: false }], mechanical: { ok: false },
    });
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.manager.get('p').features[0].state).toBe('rework_pending');
    expect(f.projects.rework).toHaveBeenCalledWith('p', 'card', [expect.objectContaining({ observed: 'Output is wrong' })], false);
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.runtime.test).toHaveBeenCalledTimes(2);
    expect(f.projects.complete).toHaveBeenCalledOnce();
    expect(f.manager.get('p').features[0].pending).toEqual([]);
  });
  it('blocks stale reports, remote divergence and tester mutation instead of claiming Done', async () => {
    for (const failure of ['sha', 'remote', 'mutation']) {
      const f = fixture();
      await selected(f);
      if (failure === 'sha') f.runtime.test.mockResolvedValueOnce({ report: { sha: 'old', criteria: [] }, evidence: [] });
      if (failure === 'remote') f.git.remoteHead.mockResolvedValue('different');
      if (failure === 'mutation') f.git.fingerprint.mockResolvedValueOnce('before').mockResolvedValue('after');
      await f.manager.execute('p', f.p.backlog[0]);
      expect(f.manager.get('p').features[0].state).toBe('blocked');
      expect(f.projects.complete).not.toHaveBeenCalled();
    }
  });
  it('respects approval, development cadence, locks, pause, budgets and recovery', async () => {
    const f = fixture();
    await f.manager.configure('p', { ...settings, selectionMode: 'approval' }, 0);
    await f.manager.research('p');
    expect(await f.manager.admit('p')).toBeNull();
    const idea = f.manager.get('p').ideas[0];
    f.manager.decision('p', idea.id, 'approve');
    const feature = await f.manager.admit('p');
    f.manager.control('p', 'pause');
    expect(f.manager.canRun('p', f.p.backlog[0])).toBe(false);
    f.manager.control('p', 'resume');
    f.p.backlog[0].lockedByUser = true;
    expect(f.manager.canRun('p', f.p.backlog[0])).toBe(false);
    f.p.backlog[0].lockedByUser = false;
    f.manager.control('p', 'cancel', feature.id);
    expect(await f.manager.admit('p')).toBeNull();
    f.advance(168 * 3600000);
    expect(await f.manager.admit('p')).toBeTruthy();
  });
  it('does not trust model-supplied approval or pass previous grader opinions to a new panel', async () => {
    const f = fixture();
    const original = f.runtime.call.getMockImplementation();
    f.runtime.call.mockImplementation(async request => {
      const response = await original(request);
      if (request.role === 'ideas') response.value.ideas[0].approved = true;
      return response;
    });
    await f.manager.configure('p', { ...settings, selectionMode: 'approval' }, 0);
    await f.manager.research('p');
    const idea = f.manager.get('p').ideas[0];
    expect(idea.approved).toBe(false);
    expect(await f.manager.admit('p')).toBeNull();
    f.runtime.call.mockClear();
    await f.manager.regrade('p', idea.id);
    for (const [request] of f.runtime.call.mock.calls) {
      expect(request.input.idea).not.toHaveProperty('grades');
      expect(request.input.idea).not.toHaveProperty('average');
    }
  });
  it('holds a missing grader and pauses repeated failing repairs without marking success', async () => {
    const f = fixture();
    await f.manager.configure('p', { ...settings, maxRepairCycles: 1 }, 0);
    await f.manager.research('p');
    await f.manager.admit('p');
    f.runtime.test.mockResolvedValue({
      report: { sha: 'candidate', criteria: [{ id: 'AC-1', status: 'fail', observed: 'Wrong', evidenceIds: ['check'] }] },
      evidence: [{ id: 'check', sha: 'candidate', ok: true }], mechanical: { ok: true },
    });
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.manager.get('p').features[0].state).toBe('paused');
    expect(f.projects.complete).not.toHaveBeenCalled();
  });
  it('reserves tokens before model calls and records blocked research on exhaustion', async () => {
    const f = fixture();
    await f.manager.configure('p', { ...settings, dailyTokens: 1000 }, 0);
    await expect(f.manager.research('p')).rejects.toThrow(/budget/);
    expect(f.runtime.call).not.toHaveBeenCalled();
    expect(f.manager.get('p').research.state).toBe('blocked');
  });
  it('restores discarded ideas and re-grades with all current models before admission', async () => {
    const f = fixture();
    await f.manager.configure('p', settings, 0);
    await f.manager.research('p');
    const idea = f.manager.get('p').ideas[0];
    f.manager.decision('p', idea.id, 'discard');
    f.manager.decision('p', idea.id, 'restore');
    expect(await f.manager.admit('p')).toBeNull();
    const revised = await f.manager.regrade('p', idea.id);
    expect(revised.status).toBe('eligible');
    expect(revised.history).toHaveLength(1);
    expect(await f.manager.admit('p')).toBeTruthy();
  });
  it('requeues mechanical failures even when the model incorrectly claims every criterion passed', async () => {
    const f = fixture();
    await selected(f);
    const result = await f.runtime.test();
    f.runtime.test.mockResolvedValueOnce({ ...result, mechanical: { ok: false, exitCode: 1 } });
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.manager.get('p').features[0].state).toBe('rework_pending');
    expect(f.manager.get('p').features[0].pending[0].observed).toContain('mechanical verification failed');
    expect(f.projects.complete).not.toHaveBeenCalled();
  });
  it('cancels a locked feature without overriding the human lock or resurrecting it', async () => {
    const f = fixture();
    const feature = await selected(f);
    f.p.backlog[0].lockedByUser = true;
    f.manager.control('p', 'cancel', feature.id);
    expect(f.manager.get('p').features[0].state).toBe('cancelled');
    expect(f.projects.rework).not.toHaveBeenCalled();
  });
  it('recovers the card link after an interrupted admission without creating another branch or card', async () => {
    const f = fixture();
    const feature = await selected(f);
    const state = f.manager.get('p');
    state.features[0].state = 'preparing';
    delete state.features[0].cardId;
    fs.writeFileSync(path.join(f.directory, 'p', 'state.json'), JSON.stringify(state));
    await f.manager.tick();
    expect(f.manager.get('p').features[0]).toMatchObject({ state: 'blocked', cardId: 'card' });
    f.manager.control('p', 'resume', feature.id);
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.manager.get('p').features[0].state).toBe('completed');
    expect(f.git.prepare).toHaveBeenCalledOnce();
    expect(f.p.backlog).toHaveLength(1);
  });
  it('does not steal a live process lock or spend tokens from a competing operation', async () => {
    const f = fixture();
    await f.manager.configure('p', settings, 0);
    const lock = path.join(f.directory, 'p', 'owner.json');
    const contents = JSON.stringify({ pid: process.pid, token: 'other-owner' });
    fs.writeFileSync(lock, contents);
    await expect(f.manager.research('p')).rejects.toThrow(/owned/);
    expect(fs.readFileSync(lock, 'utf8')).toBe(contents);
    expect(f.runtime.call).not.toHaveBeenCalled();
  });
});

describe('Factory API', () => {
  it('returns real errors for disabled work and stale settings while exposing model discovery failures', async () => {
    const f = fixture();
    const app = express();
    app.use(express.json());
    registerFactoryRoutes(app, { factory: f.manager, models: async () => { throw new Error('Offline'); } });
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/api/projects/p/factory';
    try {
      const status = await fetch(url).then(r => r.json());
      expect(status.modelError).toContain('Offline');
      const disabled = await fetch(url + '/research', { method: 'POST' });
      expect(disabled.status).toBe(400);
      expect((await disabled.json()).error).toContain('disabled');
      await f.manager.configure('p', settings, 0);
      const stale = await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: settings, revision: 0 }) });
      expect(stale.status).toBe(409);
      expect((await stale.json()).error).toContain('changed');
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
});

describe('Factory scoped agent tools', () => {
  it('turns an actual failed owned-preview journey into repair findings and stops its preview process', async () => {
    const f = fixture();
    const port = await new Promise(resolve => {
      const probe = net.createServer();
      probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
    });
    const invocation = (id, name, args) => ({ tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    const ask = vi.fn()
      .mockResolvedValueOnce(invocation('preview', 'preview', {}))
      .mockResolvedValueOnce(invocation('journey', 'browser', { action: 'verify',
        steps: [{ action: 'click', selector: '#calculate' }, { action: 'assert', selector: '#result', property: 'text', expected: '2' }] }))
      .mockResolvedValueOnce({ content: JSON.stringify({ sha: 'candidate', criteria: [
        { id: 'AC-1', status: 'pass', observed: 'Model incorrectly claims success', evidenceIds: ['evidence-1'] },
      ] }) });
    const runtime = createFactoryRuntime({ browser: async args => ({
      ok: false, kind: 'browser-journey', source: 'internal', navigated: true, url: args.url,
      error: 'DOM outcome did not match: #result', checks: [{ selector: '#result', actual: '1', expected: '2', ok: false }],
    }) });
    const result = await runtime.test({
      feature: { id: 'feature', title: 'Calculation UI', checkout: f.directory, publishedSha: 'candidate',
        files: ['view.html'], acceptance: [{ id: 'AC-1', text: 'Correct result' }] },
      card: { body: '', projectId: 'p' },
      config: { ...settings, browser: true, maxRunMinutes: 1, devPort: port, verifyCommand: 'node -e \"process.exit(0)\"',
        devCommand: 'node -e \"require(\\\"node:http\\\").createServer((_q,r)=>r.end(\\\"Preview\\\")).listen(process.env.PORT,\\\"127.0.0.1\\\")\"' },
      signal: new AbortController().signal, ensure: () => {}, call: ask,
    });
    expect(result.report.criteria[0].status).toBe('fail');
    expect(result.report.criteria[0].observed).toContain('browser journey failed');
    expect(result.evidence.at(-1).ok).toBe(false);
    await expect(fetch('http://127.0.0.1:' + port)).rejects.toThrow();
  }, 10000);
  it('denies tester write tools and records a separate run with real mechanical output', async () => {
    const f = fixture();
    const report = { sha: 'candidate', criteria: [] };
    const ask = vi.fn()
      .mockResolvedValueOnce({ tool_calls: [{ id: 'write', type: 'function', function: { name: 'write_file', arguments: '{"path":"escape.txt","content":"bad"}' } }] })
      .mockResolvedValueOnce({ content: JSON.stringify(report) });
    const runtime = createFactoryRuntime({ getClient: vi.fn(), models: vi.fn(), resolveRoot: vi.fn() });
    const result = await runtime.test({
      feature: { id: 'feature', title: 'Backend calculation', checkout: f.directory, publishedSha: 'candidate', acceptance: [], files: ['feature.js'] },
      card: { body: '', projectId: 'p' }, config: { ...settings, maxRunMinutes: 1, verifyCommand: 'node -e \"process.exit(0)\"' },
      signal: new AbortController().signal, ensure: () => {}, call: ask,
    });
    expect(result.mechanical.ok).toBe(true);
    expect(fs.existsSync(path.join(f.directory, 'escape.txt'))).toBe(false);
    expect(ask.mock.calls[1][0].messages.find(m => m.role === 'tool').content).toContain('not allowed');
  });
  it('rejects non-public research destinations before fetching', async () => {
    for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://192.168.1.1/', 'file:///etc/passwd']) {
      await expect(fetchFactoryPage(url, new AbortController().signal)).rejects.toThrow();
    }
  });
  it('rejects secret files, symlinks and path escapes from implementation tools', async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.directory, '.env.local'), 'private');
    fs.symlinkSync(os.tmpdir(), path.join(f.directory, 'outside'));
    const ask = vi.fn()
      .mockResolvedValueOnce({ tool_calls: [
        { id: 'secret', function: { name: 'read_file', arguments: '{"path":".env.local"}' } },
        { id: 'link', function: { name: 'list_files', arguments: '{"path":"outside"}' } },
        { id: 'escape', function: { name: 'write_file', arguments: '{"path":"../escape","content":"bad"}' } },
      ] })
      .mockResolvedValueOnce({ content: '{"summary":"Stopped safely"}' });
    const runtime = createFactoryRuntime({});
    await runtime.implement({ feature: { id: 'f', checkout: f.directory, acceptance: [] },
      card: {}, config: settings, signal: new AbortController().signal, ensure: () => {}, call: ask });
    const outputs = ask.mock.calls[1][0].messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
    expect(outputs).toHaveLength(3);
    expect(outputs.every(o => o.ok === false && o.error)).toBe(true);
    expect(outputs[0].error).toContain('Restricted');
    expect(outputs[1].error).toContain('Symlinks');
    expect(outputs[2].error).toContain('escapes');
  });
});
