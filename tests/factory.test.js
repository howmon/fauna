import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFactoryManager } from '../factory-manager.js';
import { factoryConfig, gradeIdea, parseFactoryJson, validateTestReport } from '../lib/factory-policy.js';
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
  it('parses JSON wrapped in model prose or Markdown without accepting malformed output', () => {
    expect(parseFactoryJson('I’ll generate the research plan now.\n```json\n{"queries":["pain", "gaps"]}\n```'))
      .toEqual({ queries: ['pain', 'gaps'] });
    expect(parseFactoryJson('Result: {"ideas":[{"body":"Keep {nested} text and \\"quotes\\""}]} Thanks.'))
      .toEqual({ ideas: [{ body: 'Keep {nested} text and "quotes"' }] });
    expect(parseFactoryJson('[{"score":8}]')).toEqual([{ score: 8 }]);
    expect(() => parseFactoryJson('I’ll generate it, but this is not JSON')).toThrow(/did not contain valid JSON/);
    expect(() => parseFactoryJson('prefix {"queries":["unfinished"]')).toThrow(/did not contain valid JSON/);
  });

  it('turns a bare enable request into a runnable autonomous configuration', async () => {
    const f = fixture();
    f.p.githubIntegrations = {
      __root: { accountId: 'account', repo: 'owner/repository', defaultBranch: 'main' },
    };
    fs.writeFileSync(path.join(f.directory, 'package.json'), JSON.stringify({
      scripts: { test: 'node --test', dev: 'vite' },
    }));
    fs.writeFileSync(path.join(f.directory, 'package-lock.json'), '{}');

    const state = await f.manager.configure('p', { enabled: true }, 0);

    expect(state.config).toMatchObject({
      enabled: true,
      paused: false,
      remote: 'https://github.com/owner/repository.git',
      baseBranch: 'main',
      implementationModel: 'one',
      testerModel: 'two',
      gradingModels: ['one', 'two'],
      setupCommand: 'npm ci',
      verifyCommand: 'npm test',
      devCommand: 'npm run dev',
      allowScripts: true,
      allowPush: true,
      browser: true,
    });
    expect(state.config.goals).toContain('Project');
    expect(state.config.exclusions).toContain('unrelated rewrites');
  });

  it('uses local Git metadata and a minimum verifier when no GitHub link or test script exists', async () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.directory, '.git'));
    fs.writeFileSync(path.join(f.directory, '.git', 'config'), '[remote "origin"]\n  url = git@github.com:owner/local.git\n');
    fs.writeFileSync(path.join(f.directory, '.git', 'HEAD'), 'ref: refs/heads/develop\n');

    const state = await f.manager.configure('p', { enabled: true }, 0);

    expect(state.config).toMatchObject({
      enabled: true,
      remote: 'git@github.com:owner/local.git',
      baseBranch: 'develop',
      verifyCommand: 'git diff --check',
    });
  });

  it('fills empty repository settings from the project GitHub connection', () => {
    const f = fixture();
    f.p.githubIntegrations = {
      __root: { accountId: 'account', repo: 'owner/repository', defaultBranch: 'trunk' },
    };

    expect(f.manager.get('p')).toMatchObject({
      config: {
        sourceId: '__rootpath__',
        remote: 'https://github.com/owner/repository.git',
        baseBranch: 'trunk',
      },
      repositoryDefaults: {
        source: 'github-integration',
        sourceId: '__rootpath__',
        repo: 'owner/repository',
        defaultBranch: 'trunk',
      },
    });
  });

  it('does not overwrite explicit Factory repository settings', async () => {
    const f = fixture();
    f.p.githubIntegrations = {
      __root: { accountId: 'account', repo: 'owner/repository', defaultBranch: 'trunk' },
    };
    await f.manager.configure('p', {
      remote: 'https://example.com/approved.git', baseBranch: 'release',
    }, 0);

    expect(f.manager.get('p').config).toMatchObject({
      remote: 'https://example.com/approved.git', baseBranch: 'release',
    });
  });

  it('accepts fractional intervals for daily rates while retaining finite interval and integer budget bounds', () => {
    expect(factoryConfig({ researchHours: 24 / 5, developmentHours: 24 / 7 })).toMatchObject({
      researchHours: 24 / 5, developmentHours: 24 / 7,
    });
    for (const value of [NaN, Infinity, 0, 0.5, 8761, '12']) {
      expect(() => factoryConfig({ researchHours: value })).toThrow(/researchHours/);
      expect(() => factoryConfig({ developmentHours: value })).toThrow(/developmentHours/);
    }
    expect(() => factoryConfig({ dailyTokens: 1000.5 })).toThrow(/dailyTokens/);
  });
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
  it('queues initial research immediately after enablement', async () => {
    const f = fixture();
    await f.manager.configure('p', settings, 0);

    expect(f.manager.kickstart('p')).toBe(true);
    await vi.waitFor(() => expect(f.runtime.call).toHaveBeenCalledWith(expect.objectContaining({ role: 'research-plan' })));
    expect(f.manager.kickstart('p')).toBe(false);
  });

  it('spaces 5/day research and 7/day feature starts correctly, without rounding to whole hours', async () => {
    const f = fixture();
    await f.manager.configure('p', { ...settings, researchHours: 24 / 5, developmentHours: 24 / 7 }, 0);
    await f.manager.research('p');
    let state = f.manager.get('p');
    expect(state.nextResearchAt - state.research.startedAt).toBe(86400000 / 5);
    const feature = await f.manager.admit('p');
    state = f.manager.get('p');
    expect(Math.abs(state.nextAdmissionAt - feature.createdAt - 86400000 / 7)).toBeLessThan(1);
    f.manager.control('p', 'cancel', feature.id);
    f.advance(86400000 / 7 - 1);
    expect(await f.manager.admit('p')).toBeNull();
    f.advance(2);
    expect(await f.manager.admit('p')).toBeTruthy();
  });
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
    expect(f.runtime.search.mock.calls.every(([, , options]) => options.browser === true)).toBe(true);
    expect(f.runtime.call.mock.calls.filter(([r]) => r.role === 'grade').map(([r]) => r.model)).toEqual(['one', 'two']);
    await expect(f.manager.admit('p')).rejects.toThrow(/active/);
    await f.manager.execute('p', f.p.backlog[0]);
    expect(f.projects.complete).toHaveBeenCalledOnce();
    expect(f.manager.get('p').features[0].state).toBe('completed');
    expect(f.git.remoteHead).toHaveBeenCalled();
    expect(f.manager.get('p').usage.tokens).toBe(400);
  });
  it('bounds and compacts evidence before idea synthesis and grading', async () => {
    const f = fixture();
    f.runtime.fetch.mockImplementation(async url => ({ url, title: 'Source', content: 'x'.repeat(5000) }));
    await f.manager.configure('p', settings, 0);
    await f.manager.research('p');
    const ideas = f.runtime.call.mock.calls.find(([request]) => request.role === 'ideas')[0];
    const gradeRequest = f.runtime.call.mock.calls.find(([request]) => request.role === 'grade')[0];
    expect(ideas.input.sources.length).toBeLessThanOrEqual(18);
    expect(ideas.input.sources.every(source => source.content.length <= 1200)).toBe(true);
    expect(gradeRequest.input.idea.sources.every(source => source.content.length <= 800)).toBe(true);
    expect(gradeRequest.input.idea.evidenceIds.length).toBeLessThanOrEqual(5);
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
  it('retries only a malformed grader with explicit allowed evidence', async () => {
    const f = fixture();
    const original = f.runtime.call.getMockImplementation();
    let malformed = true;
    f.runtime.call.mockImplementation(async request => {
      if (request.role === 'grade' && request.model === 'one' && malformed) {
        malformed = false;
        return { tokens: 100, value: { ...grade('one'), evidenceIds: ['unsupported'] } };
      }
      return original(request);
    });
    await f.manager.configure('p', settings, 0);
    await f.manager.research('p');
    const gradeCalls = f.runtime.call.mock.calls.filter(([request]) => request.role === 'grade').map(([request]) => request);
    expect(gradeCalls.map(request => request.model)).toEqual(['one', 'one', 'two']);
    expect(gradeCalls[1].input).toMatchObject({ allowedEvidenceIds: ['source-1'] });
    expect(gradeCalls[1].input.correction).toContain('unsupported evidence');
    expect(f.manager.get('p').ideas[0].status).toBe('eligible');
  });
  it('automatically recovers blocked grading with bounded scheduler backoff', async () => {
    const f = fixture();
    const original = f.runtime.call.getMockImplementation();
    let invalid = true;
    f.runtime.call.mockImplementation(async request => request.role === 'grade' && request.model === 'one' && invalid
      ? { tokens: 100, value: { ...grade('one'), evidenceIds: ['unsupported'] } }
      : original(request));
    await f.manager.configure('p', settings, 0);
    await expect(f.manager.research('p')).rejects.toThrow(/unsupported evidence/);
    const blocked = f.manager.get('p').ideas[0];
    expect(blocked).toMatchObject({ status: 'grading_blocked', gradingAttempts: 1 });
    expect(blocked.gradingRetryAt).toBeGreaterThan(blocked.createdAt);
    const callsBefore = f.runtime.call.mock.calls.length;
    await f.manager.tick();
    expect(f.runtime.call).toHaveBeenCalledTimes(callsBefore);
    invalid = false;
    f.advance(5 * 60000);
    await f.manager.tick();
    expect(f.manager.get('p').ideas[0]).toMatchObject({
      status: 'selected', gradingAttempts: 0, gradingRetryAt: null, error: null,
    });
    expect(f.manager.get('p').features[0].state).toBe('queued');
  });
  it('does not automatically retry grading that was blocked by the daily token budget', async () => {
    const f = fixture();
    await f.manager.configure('p', settings, 0);
    await f.manager.research('p');
    const revision = f.manager.get('p').revision;
    await f.manager.configure('p', { dailyTokens: 1000, maxCallTokens: 1000 }, revision);
    await expect(f.manager.regrade('p', f.manager.get('p').ideas[0].id)).rejects.toThrow(/budget exhausted/);
    const blocked = f.manager.get('p').ideas[0];
    expect(blocked).toMatchObject({ status: 'grading_blocked', gradingRetryAt: null });
    const callsBefore = f.runtime.call.mock.calls.length;
    f.advance(24 * 3600000);
    await f.manager.tick();
    expect(f.runtime.call).toHaveBeenCalledTimes(callsBefore);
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
  it('kickstarts Factory after a successful enable patch', async () => {
    const f = fixture();
    f.p.githubIntegrations = { __root: { repo: 'owner/repository', defaultBranch: 'main' } };
    fs.writeFileSync(path.join(f.directory, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const kickstart = vi.spyOn(f.manager, 'kickstart').mockReturnValue(true);
    const app = express();
    app.use(express.json());
    registerFactoryRoutes(app, { factory: f.manager, models: f.runtime.models });
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    try {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/projects/p/factory', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision: 0, config: { enabled: true } }),
      });
      expect(response.status).toBe(200);
      expect((await response.json()).config.enabled).toBe(true);
      expect(kickstart).toHaveBeenCalledOnce();
      expect(kickstart).toHaveBeenCalledWith('p');
    } finally { await new Promise(resolve => server.close(resolve)); }
  });

  it('returns reviewable setup drafts and preserves the save revision even when a model request fails', async () => {
    const f = fixture();
    f.runtime.setupBrief = vi.fn(async () => ({ files: [{ path: 'package.json', content: '{"scripts":{"test":"vitest"}}' }] }));
    f.runtime.call.mockResolvedValueOnce({ tokens: 80, value: {
      suggestions: { goals: 'Improve reliability', verifyCommand: 'npm test' },
      rationale: 'Use the existing test script.', sources: ['package.json'],
    } }).mockRejectedValueOnce(new Error('Provider unavailable'));
    const app = express();
    app.use(express.json());
    registerFactoryRoutes(app, { factory: f.manager, models: f.runtime.models });
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/api/projects/p/factory';
    const post = (suffix, body, method = 'POST') => fetch(url + suffix, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    try {
      const response = await post('/suggestions', { model: 'one', revision: 0, config: { goals: 'My draft' } });
      expect(response.status).toBe(200);
      const draft = await response.json();
      expect(draft.suggestions.verifyCommand).toBe('npm test');
      expect(f.runtime.setupBrief.mock.calls[0][1].goals).toBe('My draft');
      expect(f.runtime.call.mock.calls[0][0]).toMatchObject({ model: 'one', role: 'settings' });
      expect(f.runtime.call.mock.calls[0][0].tools).toBeUndefined();
      expect(f.manager.get('p').config).toEqual(factoryConfig());
      expect(f.manager.get('p').usage.tokens).toBe(80);
      const failed = await post('/suggestions', { model: 'one', revision: draft.revision });
      expect(failed.status).toBe(400);
      const error = await failed.json();
      expect(error.error).toContain('Provider unavailable');
      expect(error.revision).toBeGreaterThan(draft.revision);
      const saved = await post('', { revision: error.revision, config: { goals: 'My reviewed goals' } }, 'PATCH');
      expect(saved.status).toBe(200);
      expect((await saved.json()).config).toMatchObject({ enabled: false, allowScripts: false, allowPush: false, goals: 'My reviewed goals' });
      expect(f.git.prepare).not.toHaveBeenCalled();
      expect(f.runtime.implement).not.toHaveBeenCalled();
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
  it('exposes enabled and paused projects without model discovery and reports missing projects', async () => {
    const f = fixture();
    const app = express();
    const models = vi.fn(async () => { throw new Error('Offline'); });
    registerFactoryRoutes(app, { factory: f.manager, models });
    const server = await new Promise(resolve => {
      const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    });
    const url = 'http://127.0.0.1:' + server.address().port + '/api/projects/p/factory/status';
    try {
      expect(await fetch(url).then(r => r.json())).toEqual({ enabled: false });
      await f.manager.configure('p', settings, 0);
      expect(await fetch(url).then(r => r.json())).toEqual({ enabled: true });
      f.manager.control('p', 'pause');
      expect(await fetch(url).then(r => r.json())).toEqual({ enabled: true });
      f.manager.control('p', 'disable');
      expect(await fetch(url).then(r => r.json())).toEqual({ enabled: false });
      const missing = await fetch(url.replace('/projects/p/', '/projects/missing/'));
      expect(missing.status).toBe(404);
      expect((await missing.json()).error).toMatch(/not found/i);
      expect(models).not.toHaveBeenCalled();
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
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

describe('Factory setup suggestions', () => {
  it.each([
    { suggestions: { enabled: true }, rationale: 'Enable it', sources: ['project'] },
    { suggestions: { devPort: 80 }, rationale: 'Use a port', sources: ['project'] },
    { suggestions: { goals: 'A goal' }, rationale: 'Claimed file', sources: ['unread.txt'] },
  ])('rejects unsafe fields, invalid ports and unsupported evidence without changing configuration', async report => {
    const f = fixture();
    f.runtime.setupBrief = vi.fn(async () => ({ files: [] }));
    f.runtime.call.mockResolvedValue({ tokens: 20, value: report });
    await expect(f.manager.suggestSettings('p', { model: 'one', revision: 0 })).rejects.toThrow();
    expect(f.manager.get('p').config).toEqual(factoryConfig());
    expect(f.manager.isActive('p')).toBe(false);
  });

  it('rejects stale drafts, permission changes and exhausted budgets before calling a model', async () => {
    const f = fixture();
    f.runtime.setupBrief = vi.fn(async () => ({ files: [] }));
    await expect(f.manager.suggestSettings('p', { model: 'one', revision: 0, config: { allowScripts: true } })).rejects.toThrow(/draft/);
    await f.manager.configure('p', { dailyTokens: 1000, maxCallTokens: 1000 }, 0);
    const stale = f.manager.suggestSettings('p', { model: 'one', revision: 0 });
    await expect(stale).rejects.toThrow(/changed/);
    await expect(stale).rejects.not.toHaveProperty('factoryRevision');
    await expect(f.manager.suggestSettings('p', { model: 'one', revision: 1 })).rejects.toThrow(/budget exhausted/);
    expect(f.runtime.call).not.toHaveBeenCalled();
  });

  it('cancels a setup request, releases its lease and keeps the conservative token reservation', async () => {
    const f = fixture();
    f.runtime.setupBrief = vi.fn(async () => ({ files: [] }));
    let started;
    const ready = new Promise(resolve => { started = resolve; });
    f.runtime.call.mockImplementation(({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      started();
    }));
    const controller = new AbortController();
    const pending = f.manager.suggestSettings('p', { model: 'one', revision: 0 }, controller.signal);
    await ready;
    controller.abort(new Error('Cancelled setup'));
    await expect(pending).rejects.toThrow('Cancelled setup');
    expect(f.manager.isActive('p')).toBe(false);
    expect(fs.existsSync(path.join(f.directory, 'p', 'owner.json'))).toBe(false);
    expect(f.manager.get('p').usage.tokens).toBeGreaterThan(0);
    expect(f.manager.get('p').config.enabled).toBe(false);
  });

  it('reads bounded project setup evidence without reading secrets, following symlinks, or running scripts', async () => {
    const f = fixture();
    const marker = path.join(f.directory, 'should-not-run.txt');
    fs.writeFileSync(path.join(f.directory, 'README.md'), 'Project goals\n' + 'x'.repeat(25000));
    fs.writeFileSync(path.join(f.directory, 'package.json'), JSON.stringify({ scripts: {
      setup: 'node -e "require(\'node:fs\').writeFileSync(\'should-not-run.txt\',\'bad\')"',
      test: 'vitest run',
    } }));
    fs.writeFileSync(path.join(f.directory, '.env'), 'PRIVATE_VALUE=not-for-models');
    fs.writeFileSync(path.join(f.directory, 'credentials.json'), '{"private":"not-for-models"}');
    const runtime = createFactoryRuntime({ resolveRoot: () => ({ root: f.directory }) });
    const brief = await runtime.setupBrief(f.p, factoryConfig());
    expect(brief.files.map(file => file.path)).toEqual(['README.md', 'package.json']);
    expect(brief.files[0].content).toHaveLength(12000);
    expect(brief.files[0].truncated).toBe(true);
    expect(JSON.stringify(brief)).not.toContain('not-for-models');
    expect(fs.existsSync(marker)).toBe(false);
    fs.unlinkSync(path.join(f.directory, 'README.md'));
    fs.symlinkSync(os.tmpdir(), path.join(f.directory, 'README.md'));
    await expect(runtime.setupBrief(f.p, factoryConfig())).rejects.toThrow(/Symlinks/);
  });
});

describe('Factory scoped agent tools', () => {
  it('uses an inactive temporary web-extension tab for enabled research search', async () => {
    const browser = vi.fn(async args => {
      if (args.action === 'tab:new') return { ok: true, tabId: 42 };
      if (args.action === 'extract') return { ok: true, links: Array.from({ length: 6 }, (_, index) => ({
        href: 'https://source' + index + '.example/research',
      })) };
      return { ok: true };
    });
    const runtime = createFactoryRuntime({ browser });
    const results = await runtime.search('educator credential pain', new AbortController().signal, { browser: true });
    expect(results).toHaveLength(6);
    expect(browser.mock.calls.map(([args]) => args)).toEqual([
      expect.objectContaining({ target: 'extension', action: 'tab:new', active: false }),
      expect.objectContaining({ target: 'extension', action: 'extract', tabId: 42 }),
      expect.objectContaining({ target: 'extension', action: 'tab:close', tabId: 42 }),
    ]);
  });
  it('falls back to the internal browser when no web extension is connected', async () => {
    const browser = vi.fn(async args => {
      if (args.target === 'extension') return { ok: false, error: 'Browser extension not connected' };
      if (args.action === 'navigate') return { ok: true, url: args.url };
      return { ok: true, text: Array.from({ length: 5 }, (_, index) =>
        '[Result ' + index + '] → https://internal' + index + '.example/research').join('\n') };
    });
    const runtime = createFactoryRuntime({ browser });
    const results = await runtime.search('educator credential pain', new AbortController().signal, { browser: true });
    expect(results).toHaveLength(5);
    expect(browser.mock.calls.map(([args]) => args)).toEqual([
      expect.objectContaining({ target: 'extension', action: 'tab:new', active: false }),
      expect.objectContaining({ action: 'navigate' }),
      expect.objectContaining({ action: 'extract' }),
    ]);
  });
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
