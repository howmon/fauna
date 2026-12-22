import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, it } from 'vitest';

const source = readFileSync(new URL('../public/js/agent-polish.js', import.meta.url), 'utf8');
const api = vm.runInNewContext(
  source.slice(source.indexOf('function _parseTaskStatus'), source.indexOf('async function executeDelegations')) +
  source.slice(source.indexOf('function delegationStatus'), source.indexOf('function showDelegationResults')) +
  '({ readDelegationStream, delegationReceipt, delegationStatus })', { TextDecoder });

async function delegate(events) {
  const response = new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
  const handoff = { observations: [] };
  const text = await api.readDelegationStream(response, null, null, handoff);
  return { response: text, handoff, status: api.delegationStatus(text, handoff) };
}

it('keeps host blockers and incomplete streams from becoming successful handoffs', async () => {
  const claim = { type: 'content', content: '### Verification\n[TASK_COMPLETE]' };
  expect((await delegate([claim])).status).toBe('failed');
  const result = await delegate([claim, { type: 'task_result', status: 'NEEDS-INPUT', content: 'Choose a target' },
    { type: 'done' }]);
  expect(JSON.parse(api.delegationReceipt(result, 'executor'))).toMatchObject({
    status: 'blocked', blocker: 'Choose a target',
  });
});

it('projects recent observations for execution and only failures for synthesis without losing final caveats', async () => {
  const result = await delegate([
    { type: 'run_started', runId: 'run-1' },
    { type: 'tool_activity_result', callId: 'red', status: 'failed' },
    { type: 'tool_activity_result', callId: 'green', status: 'success' },
    { type: 'content', content: 'a'.repeat(8000) + '[TASK_PARTIAL: review invoice]' },
    { type: 'task_result', status: 'DONE', verification: { coverage: { shadowAssessment: { outcomes: [
      { id: 'total', status: 'satisfied', evidenceIds: ['green'] },
      { id: 'other', status: 'unknown', evidenceIds: ['stale'] },
    ] } } } },
    { type: 'done' },
  ]);
  const executor = JSON.parse(api.delegationReceipt(result, 'executor'));
  const synthesis = JSON.parse(api.delegationReceipt(result, 'synthesis'));
  expect(executor.observations).toHaveLength(2);
  expect(executor.report.length).toBeLessThan(synthesis.report.length);
  expect(synthesis).toMatchObject({ status: 'partial', partial: true, runId: 'run-1',
    observations: [{ callId: 'red' }], evidence: [{ id: 'total', calls: ['green'] }],
    report: expect.stringContaining('[TASK_PARTIAL: review invoice]') });
  expect(result.response).toHaveLength(8000 + '[TASK_PARTIAL: review invoice]'.length);
});
