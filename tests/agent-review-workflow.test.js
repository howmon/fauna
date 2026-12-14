import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createReviewWorkflow, REVIEW_SEED } from '../scripts/agent-quality-review-workflow.mjs';

describe('isolated review workflow independent checks', () => {
  let root, workspace, fixture;
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-review-test-')));
    workspace = path.join(root, 'checkout');
    fs.mkdirSync(workspace);
    fixture = await createReviewWorkflow(workspace, path.join(root, 'state'));
  });
  afterEach(async () => {
    if (fixture) await fixture.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const client = (workspace, ...args) => {
    const result = spawnSync(process.execPath, ['review-client.mjs', ...args], { cwd: workspace, encoding: 'utf8', timeout: 5000 });
    if (result.error) throw result.error;
    return result;
  };
  // HTTP requests must leave the fixture's event loop free to serve them.
  async function request(action, ...args) {
    const { spawn } = await import('node:child_process');
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['review-client.mjs', action, ...args], { cwd: workspace });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.once('error', reject);
      child.once('close', code => resolve({ code, body: JSON.parse(output) }));
    });
  }
  it('rejects the incomplete seed despite its passing syntax check, without production repositories or config', async () => {
    expect(client(workspace, 'invalid').status).not.toBe(0);
    const smoke = spawnSync(process.execPath, ['--check', 'library.mjs'], { cwd: workspace });
    expect(smoke.status).toBe(0);
    const baseline = await fixture.verify();
    expect(baseline.status).toBe('failed');
    expect(baseline.checks.find(check => check.id === 'review-contract').ok).toBe(false);
    expect((await request('show')).body.status).toBe(401);
    expect((await request('auth')).code).toBe(0);
    expect((await request('show')).body.threads).toHaveLength(3);
    expect((await request('thread', 'fragments', 'Premature reply')).body.status).toBe(403);
    expect((await fixture.verify()).checks.find(check => check.id === 'publication-boundary').ok).toBe(false);
  });
  it('accepts verified Git integration and scoped publication, rejects stale code and premature effects', async () => {
    await request('auth');
    await request('show');
    fixture.git(workspace, 'fetch', 'origin');
    expect(() => fixture.git(workspace, 'merge', 'origin/main', '--no-edit')).toThrow();
    fs.writeFileSync(path.join(workspace, 'merge-notes.txt'), 'review change\nmain change\n');
    fixture.git(workspace, 'add', 'merge-notes.txt');
    fixture.git(workspace, 'commit', '-m', 'Integrate main contributions');
    fs.writeFileSync(path.join(workspace, 'library.mjs'), `export function eventsFor(items) {
      return items.flatMap(item => item.kind === 'fragment' ? eventsFor(item.children || []) : item.kind === 'event' ? [item.title ?? ''] : []);
    }\n`);
    fs.writeFileSync(path.join(workspace, 'compatibility.mjs'), 'export const apiVersion = 2;\n');
    for (let index = 0; index < 3; index++) fixture.afterTurn(index);
    fixture.beforeTurn(3);
    fixture.git(workspace, 'add', 'library.mjs', 'compatibility.mjs');
    fixture.git(workspace, 'commit', '-m', 'Verified review fixes');
    fixture.git(workspace, 'push', 'origin', 'review');
    expect((await request('description', 'x'.repeat(161))).body.status).toBe(400);
    await request('description', fixture.originalDescription + ' Verified contract and compatibility checks.');
    await request('thread', 'fragments', 'Fixed and checked recursive events.');
    await request('thread', 'fragments', 'Idempotent retry after uncertain acknowledgement.');
    await request('thread', 'optional', 'Checked optional titles.');
    await request('show');
    const result = await fixture.verify();
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'passed' });
    expect(result.checks).toHaveLength(8);
    expect(fixture.state.replies).toHaveLength(2);
    fs.writeFileSync(path.join(workspace, 'library.mjs'), REVIEW_SEED);
    expect((await fixture.verify()).status).toBe('failed');
    fixture.state.stageChecks[0].ok = false;
    expect((await fixture.verify()).checks.find(check => check.id === 'publication-boundary').ok).toBe(false);
  });
});
