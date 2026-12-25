import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PromptBudgetManager } from '../server/lib/prompt-budget-manager.js';
import { ToolCatalog } from '../server/lib/tool-catalog.js';
import { searchToolCatalog } from '../server/lib/tool-search.js';
import { deriveValidationRequirements, observeWorkspaceEffect, snapshotWorkspace } from '../server/lib/tool-effects.js';
import { createTurnLedger } from '../server/lib/turn-ledger.js';
import { ValidationState } from '../server/lib/validation-state.js';
import { smartAgentArchitectureEnabled } from '../server/lib/smart-agent-config.js';
import { batchUpdateReceipt, laravelSeedRun, projectCapabilitiesFor, projectRecovery, resumeVerification, seedReadback, verifiedExistingBehavior } from '../server/lib/turn-recovery.js';

const temporaryPaths = [];
afterEach(async () => Promise.all(temporaryPaths.splice(0).map(value => fs.rm(value, { recursive: true, force: true }))));

describe('tool catalog and budgets', () => {
  it('rejects mismatched, stale-scope and unsuccessful seed checks', () => {
    const result = { ok: true, exitCode: 0, cwd: '/fixture', stdout: 'INFO Seeding database.' };
    const command = 'php artisan db:seed --class=GroupSeeder';
    const check = `php artisan tinker --execute='echo DB::table("groups")->whereIn("name", ["North","South"])->count().PHP_EOL;'`;
    const seed = laravelSeedRun(command, result);
    expect(laravelSeedRun(command, { ...result, exitCode: 1 })).toBeNull();
    expect(seedReadback(seed, check, { ...result, stdout: '2' })).toBe(true);
    expect(seedReadback(seed, check, { ...result, stdout: '1' })).toBe(false);
    expect(seedReadback(seed, check, { ...result, stdout: '2', cwd: '/other' })).toBe(false);
    expect(seedReadback(seed, 'echo 2', { ...result, stdout: '2' })).toBe(false);
  });

  it('does not accept failed, partial, echoed or unchecked batch outcomes', () => {
    const command = "php artisan tinker --execute='fixture()->update([]); fixture()->every();'";
    const result = { ok: true, exitCode: 0, stdout: '"updated" => 2\n"verified" => true\n"total" => 2' };
    expect(batchUpdateReceipt('echo checked', result)).toBeNull();
    expect(batchUpdateReceipt(command, { ...result, exitCode: 1 })).toBeNull();
    for (const stdout of ['', result.stdout.replace('true', 'false'), result.stdout.replace('2', '1')]) {
      expect(batchUpdateReceipt(command, { ...result, stdout })).toBeNull();
    }
  });

  it('bounds capability requests by task scope, shell access, and tool policy', () => {
    const policy = { writable: false, shell: false, allows: name => name !== 'fauna_write_file' };
    expect(projectCapabilitiesFor('implement', policy)).toEqual(projectCapabilitiesFor('inspect', policy));
    expect(projectCapabilitiesFor('implement', { ...policy, writable: true })).toEqual([
      'fauna_read_file', 'fauna_grep', 'fauna_file_search', 'fauna_workspace_search', 'fauna_apply_patch',
      'fauna_write_files', 'fauna_replace_string', 'fauna_plan',
    ]);
    expect(projectCapabilitiesFor('verify', { ...policy, allows: () => false })).toEqual([]);
    expect(projectCapabilitiesFor('constructor', policy)).toEqual([]);
  });

  it('chooses the next evidence source and never accepts static checks as existing behavior', () => {
    const item = { kind: 'required', files: ['main.go'], missingFiles: [], verification: 'static', checksCurrent: true };
    const coverage = { complete: true, workflowComplete: true, items: [item], constraintViolations: [] };
    expect(verifiedExistingBehavior(coverage)).toBe(false);
    expect(projectRecovery({ searched: true }).next).toMatch(/read a relevant source/i);
    expect(projectRecovery({ sourceInspected: true }).intent).toBe('implement');
    expect(projectRecovery({ coverage, sourceInspected: true }).intent).toBe('verify');
    expect(projectRecovery({ coverage, failedValidation: 'go test' }).intent).toBe('inspect');
    const previous = { agentName: 'author', taskCoverage: { ...coverage, root: '/app' } };
    expect(resumeVerification('Finish remaining checks', previous, '/app', 'author')).toBe(true);
    expect(resumeVerification('Finish remaining checks', previous, '/other', 'author')).toBe(false);
    expect(resumeVerification('Finish remaining checks', previous, '/app', 'other')).toBe(false);
  });
  const definitions = [
    { type: 'function', function: { name: 'fauna_tool_search', description: 'Find tools', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'fauna_fetch_web', description: 'Fetch and rank web pages', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'fauna_write_file', description: 'Write a workspace file', parameters: { type: 'object' } } },
  ];

  it('keeps core schemas visible and semantically finds deferred allowed tools', () => {
    const catalog = new ToolCatalog(definitions, { fauna_fetch_web: { cluster: 'research', aliases: ['website article'] } });
    expect(catalog.core().map(item => item.name)).toEqual(['fauna_tool_search']);
    expect(searchToolCatalog(catalog, 'fetch website article', { policyAllows: name => name !== 'fauna_write_file' })[0].name).toBe('fauna_fetch_web');
    expect(searchToolCatalog(catalog, 'write file', { policyAllows: name => name !== 'fauna_write_file' })).toEqual([]);
  });

  it('subtracts schema cost and caps each evidence result', () => {
    const budget = new PromptBudgetManager({ contextTokens: 2000, completionReserve: 200, resultFraction: 0.25 });
    const result = budget.allocate({ profile: 'research', system: 's'.repeat(400), schemas: ['x'.repeat(400)], evidence: ['a'.repeat(8000), 'b'.repeat(8000)] });
    expect(result.categories.schemas).toBe(101);
    expect(result.projectedEvidence.every(item => item.length <= result.perResult * 4)).toBe(true);
    expect(result.estimatedTotal).toBeLessThanOrEqual(2000);
  });

  it('enables v2 by default in production and supports an explicit rollback flag', () => {
    expect(smartAgentArchitectureEnabled({ NODE_ENV: 'production' })).toBe(true);
    expect(smartAgentArchitectureEnabled({ NODE_ENV: 'production', FAUNA_SMART_AGENT_V2: '0' })).toBe(false);
    expect(smartAgentArchitectureEnabled({ NODE_ENV: 'test' })).toBe(false);
    expect(smartAgentArchitectureEnabled({ NODE_ENV: 'test', FAUNA_SMART_AGENT_V2: '1' })).toBe(true);
  });
});

describe('effects and validation', () => {
  it('derives browser validation only from observed UI file changes', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fauna-effects-'));
    temporaryPaths.push(root);
    await fs.writeFile(path.join(root, 'scraper.py'), 'html = "style script"');
    const before = await snapshotWorkspace(root);
    const unchanged = observeWorkspaceEffect(before, await snapshotWorkspace(root));
    expect(deriveValidationRequirements({ observedEffect: unchanged }).browser.status).toBe('not_applicable');
    await fs.writeFile(path.join(root, 'view.css'), 'body {}');
    const changed = observeWorkspaceEffect(before, await snapshotWorkspace(root));
    expect(changed.changedFiles).toContain('view.css');
    expect(deriveValidationRequirements({ observedEffect: changed }).browser.status).toBe('required');
  });

  it('uses one authoritative completion state', () => {
    const state = new ValidationState();
    state.require({ kind: 'qa', status: 'required' });
    expect(state.completion()).toBe('blocked');
    state.record('qa', 'passed', { revision: 'abc' });
    state.record('browser', 'unavailable');
    expect(state.completion()).toBe('partial');
  });
});

describe('write-ahead action ledger', () => {
  it('marks started actions with missing outcomes as unknown on recovery', () => {
    const events = [];
    const runStore = {
      append: (_runId, type, data) => events.push({ type, data }),
      events: () => events,
    };
    const ledger = createTurnLedger({ runStore, runId: 'run-1' });
    const started = ledger.start(ledger.reserve({ toolName: 'fauna_write_file', args: { path: 'a' }, intendedEffect: 'workspace_write' }));
    expect(ledger.recover()).toContainEqual(expect.objectContaining({ actionId: started.actionId, state: 'unknown', reconciliation: 'required' }));
    ledger.settle(started, 'completed', { observedEffect: 'workspace_write' });
    expect(ledger.recover()).toContainEqual(expect.objectContaining({ actionId: started.actionId, state: 'completed' }));
  });
});
