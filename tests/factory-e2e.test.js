import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createFactoryManager } from '../factory-manager.js';
import { createFactoryGit } from '../lib/factory-git.js';
import { createFactoryRuntime } from '../lib/factory-runtime.js';

const exec = promisify(execFile);

describe('Factory delivery integration', () => {
  it('researches, pushes a candidate, returns a real failing test to Kanban and verifies the repaired remote commit', async () => {
    const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fauna-factory-e2e-'));
    const source = path.join(directory, 'source');
    const remote = path.join(directory, 'remote.git');
    const gitCommand = async (args, cwd = directory) => (await exec('git', args, { cwd })).stdout.trim();
    try {
      fs.mkdirSync(source);
      await gitCommand(['init', '--bare', remote]);
      await gitCommand(['init', '--initial-branch=main'], source);
      await gitCommand(['config', 'user.name', 'Factory test'], source);
      await gitCommand(['config', 'user.email', 'factory@example.test'], source);
      fs.writeFileSync(path.join(source, 'feature.cjs'), 'module.exports = () => 0;\n');
      fs.writeFileSync(path.join(source, 'feature.test.cjs'),
        'const test = require("node:test"); const assert = require("node:assert/strict");\n' +
        'test("requested result", () => assert.equal(require("./feature.cjs")(), 2));\n');
      await gitCommand(['add', '.'], source);
      await gitCommand(['commit', '-m', 'Initial fixture'], source);
      await gitCommand(['remote', 'add', 'origin', remote], source);
      await gitCommand(['push', 'origin', 'main'], source);
      const base = await gitCommand(['rev-parse', 'HEAD'], source);
      const runs = [];
      const runStore = {
        create: data => { const run = { ...data, id: 'run-' + runs.length }; runs.push(run); return run; },
        append: vi.fn(),
        update: (id, patch) => Object.assign(runs.find(r => r.id === id), patch),
      };
      const completion = vi.fn(async request => {
        const system = request.messages[0].content;
        const input = JSON.parse(request.messages[1].content);
        let value;
        if (system.startsWith('Return JSON {queries:')) value = { queries: ['user needs', 'competing solutions', 'keyword demand'] };
        else if (system.startsWith('Treat source pages')) value = { ideas: [{
          title: 'Correct calculation', problem: 'Users need the requested result', body: 'Return the requested calculation.',
          acceptance: ['The calculation returns exactly 2.'], evidenceIds: ['source-1'],
        }] };
        else if (system.startsWith('Independently grade')) value = {
          scores: { value: 8, demand: 8, fit: 8, differentiation: 8, feasibility: 8, safety: 8 },
          rationale: 'Supported by source-1', evidenceIds: ['source-1'], criticalRisk: false,
        };
        else if (system.startsWith('Implement this Kanban')) {
          if (!request.messages.some(m => m.role === 'tool')) {
            return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
              id: 'edit', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({
                path: 'feature.cjs', content: 'module.exports = () => ' + (input.pending.length ? 2 : 1) + ';\n',
              }) },
            }] } }], usage: { total_tokens: 100 } };
          }
          value = { summary: 'Calculation implemented' };
        } else {
          const passed = input.evidence[0].ok;
          value = { sha: input.sha, criteria: [{ id: 'AC-1', status: passed ? 'pass' : 'fail',
            observed: passed ? 'Actual Node test returns exactly 2' : 'Actual Node test got 1 instead of 2',
            evidenceIds: ['evidence-1'] }] };
        }
        return { choices: [{ message: { role: 'assistant', content: JSON.stringify(value) } }], usage: { total_tokens: 100 } };
      });
      const project = { id: 'p', name: 'Fixture', rootPath: source, kanban: { autopilot: true }, backlog: [] };
      const projects = {
        get: () => project, all: () => [project], resolveRoot: () => ({ root: source }),
        addCard: (_id, data) => { const card = { ...data, id: 'card', projectId: 'p' }; project.backlog.push(card); return card; },
        card: () => project.backlog[0],
        transition: (_id, _card, column) => { project.backlog[0].column = column; },
        complete: vi.fn(() => { project.backlog[0].column = 'done'; }),
        rework: vi.fn((_id, _card, _pending, blocked) => {
          Object.assign(project.backlog[0], { column: 'todo', assignee: blocked ? 'human' : 'ai' });
        }),
        block: vi.fn(),
      };
      const runtime = createFactoryRuntime({
        getClient: () => ({ chat: { completions: { create: completion } } }),
        models: async () => [{ id: 'builder', tools: true }, { id: 'tester', tools: true }],
        resolveRoot: projects.resolveRoot, runStore,
      });
      runtime.search = async query => Array.from({ length: 5 }, (_, i) => ({ url: 'https://source' + i + '.example/' + encodeURIComponent(query) }));
      runtime.fetch = async url => ({ url, title: 'Public research fixture', content: 'A supported user need' });
      const git = createFactoryGit({ directory: path.join(directory, 'checkouts') });
      const manager = createFactoryManager({ directory: path.join(directory, 'state'), projects, runtime, git });
      await manager.configure('p', {
        enabled: true, gradingModels: ['builder', 'tester'], implementationModel: 'builder', testerModel: 'tester',
        remote, baseBranch: 'main', verifyCommand: 'node --test feature.test.cjs', allowScripts: true, allowPush: true,
      }, 0);
      await manager.tick();
      expect(project.backlog).toHaveLength(1);
      await manager.execute('p', project.backlog[0]);
      const failed = manager.get('p').features[0];
      expect(failed.state).toBe('rework_pending');
      expect(failed.pending[0].observed).toContain('Required check exited 1');
      expect(failed.reports[0].evidence[0].result.exitCode).not.toBe(0);
      expect(projects.complete).not.toHaveBeenCalled();
      await manager.execute('p', project.backlog[0]);
      const completed = manager.get('p').features[0];
      expect(completed.state).toBe('completed');
      expect(completed.verifiedSha).not.toBe(failed.publishedSha);
      expect(completed.reports[1].evidence[0].result.exitCode).toBe(0);
      expect(await gitCommand(['--git-dir=' + remote, 'rev-parse', completed.branch])).toBe(completed.verifiedSha);
      expect(await gitCommand(['--git-dir=' + remote, 'rev-parse', 'main'])).toBe(base);
      expect(fs.readFileSync(path.join(source, 'feature.cjs'), 'utf8')).toContain('=> 0');
      expect(project.backlog[0].column).toBe('done');
      expect(runs.filter(r => r.kind === 'factory-tester')).toHaveLength(2);
      expect(runs.filter(r => r.kind === 'factory-implement')).toHaveLength(2);
      expect(projects.block).not.toHaveBeenCalled();
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }, 30000);
});
