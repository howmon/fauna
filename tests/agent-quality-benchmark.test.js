import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { summarizeAgentQualityResults } from '../scripts/benchmark-agent-quality.mjs';

function report(status = 'passed') {
  return { success: true, testResults: [
    'task-requirements.test.js', 'chat-lifecycle-hooks-route.test.js', 'task-runner-chat-parity.test.js',
  ].map(name => ({ name: path.resolve('tests', name), assertionResults: [
    { fullName: 'core behavior', status, failureMessages: status === 'failed' ? ['Verifier rejected completion'] : [] },
  ] })) };
}

describe('agent quality regression report', () => {
  it('reports actual executable checks without representing them as live-model evaluation', () => {
    const result = summarizeAgentQualityResults(report());
    expect(result).toMatchObject({ passed: true, liveModelEvaluation: false, checks: { total: 3, passed: 3 } });
    expect(result.families).toHaveLength(3);
  });

  it.each(['failed', 'pending', 'skipped'])('does not pass a gate with %s checks', status => {
    const result = summarizeAgentQualityResults(report(status));
    expect(result.passed).toBe(false);
    if (status === 'failed') expect(result.families[0].failures[0].messages).toEqual(['Verifier rejected completion']);
  });

  it('rejects an incomplete selection even when the selected tests passed', () => {
    const input = report();
    input.testResults.pop();
    expect(summarizeAgentQualityResults(input).passed).toBe(false);
    expect(summarizeAgentQualityResults({ success: true, testResults: [] }).passed).toBe(false);
  });

  it('surfaces malformed runner evidence rather than returning a passing default', () => {
    expect(() => summarizeAgentQualityResults({ success: true })).toThrow('testResults is required');
    expect(() => summarizeAgentQualityResults({ success: true, testResults: [{}] })).toThrow('each suite needs a name');
  });
});
