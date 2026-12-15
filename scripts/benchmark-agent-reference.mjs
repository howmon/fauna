#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { REFERENCE_SCENARIOS, verifyScenario } from './agent-quality-scenarios.mjs';
import { resolveToolPolicy } from '../lib/customization-registry.js';
import { scrubSecrets } from '../server/lib/redactor.js';
import { startEvaluationRuntime } from './agent-quality-runtime.mjs';

const EDIT_TOOLS = ['fauna_read_file', 'fauna_file_search', 'fauna_grep', 'fauna_write_file',
  'fauna_write_files', 'fauna_apply_patch', 'fauna_replace_string', 'fauna_shell_exec',
  'fauna_plan', 'fauna_list_skills', 'fauna_get_skill'];
const READ_TOOLS = ['fauna_read_file', 'fauna_file_search', 'fauna_grep', 'fauna_ask_user_decision'];

export function validateEndpoint(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Benchmark endpoint must be a plain loopback HTTP origin');
  }
  return url.origin;
}

export function snapshotWorkspace(directory) {
  const files = {};
  const visit = (current, prefix = '') => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const file = path.join(current, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Unexpected fixture symlink: ' + name);
      if (entry.isDirectory()) visit(file, name + '/');
      else if (entry.isFile()) {
        if (Object.keys(files).length >= 1000 || fs.statSync(file).size > 1024 * 1024) throw new Error('Fixture file limits exceeded');
        files[name] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      }
    }
  };
  visit(directory);
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
}

export async function submitBenchmarkTurn(endpoint, body, { timeoutMs = 180000, fetchFn = fetch, headers = {}, expectInput = false } = {}) {
  endpoint = validateEndpoint(endpoint);
  const startedAt = Date.now();
  const response = await fetchFn(endpoint + '/api/chat', {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body?.getReader) throw new Error('Chat did not return a stream: HTTP ' + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', content = '', taskResult = null, terminal = null, taskContextObserved = false, userAction = null;
  const errors = [], tools = [];
  const consume = line => {
    if (!line.startsWith('data:')) return;
    const event = JSON.parse(line.slice(5).trim());
    if (event.type === 'content') content += event.content || '';
    if (event.type === 'task_result') taskResult = event;
    if (event.type === 'done') terminal = event;
    if (event.type === 'task_context') taskContextObserved = true;
    if (event.type === 'requires_user_action') userAction = event.action;
    if (event.type === 'error') errors.push(scrubSecrets(String(event.error || 'Chat execution failed')).text);
    if (event.type === 'tool_call') tools.push({ name: event.name, callId: event.callId,
      activity: event.activity ? JSON.parse(scrubSecrets(JSON.stringify(event.activity)).text) : null });
  };
  try {
    while (!terminal || (body.autonomousMode && !taskResult)) {
      const next = await reader.read();
      if (next.done) { buffer += decoder.decode(); break; }
      buffer += decoder.decode(next.value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); consume(line);
      }
    }
    if (buffer.trim()) consume(buffer);
    const awaitingUserAction = !!userAction && terminal?.finish_reason === 'awaiting_user_action';
    return {
      completed: expectInput
        ? awaitingUserAction && errors.length === 0 && (!taskResult || taskResult.status === 'NEEDS-INPUT')
        : terminal?.finish_reason === 'stop' && errors.length === 0
        && (!body.autonomousMode || taskResult?.status === 'DONE')
        && (!taskResult || (taskResult.status === 'DONE' && taskResult.verification?.ok !== false)),
      status: taskResult?.status || null,
      content: scrubSecrets(String(taskResult?.content || content)).text,
      hostVerification: taskResult?.verification || null,
      workItemCoverage: taskResult?.verification?.coverage || null,
      terminalReason: terminal?.finish_reason || null,
      usage: terminal?.usage || null,
      usageScope: 'terminal-event-only, not total run cost',
      durationMs: Date.now() - startedAt,
      taskContextObserved,
      awaitingUserAction,
      tools, errors,
    };
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export function summarizeReferenceRuns(records, { mode, model, repetitions }) {
  const measured = records.filter(record => record.result?.status !== 'blocked');
  const passed = measured.filter(record => record.passed);
  return {
    schemaVersion: 1, kind: 'reference-inspired-agent-evaluation', createdAt: new Date().toISOString(), mode,
    provider: mode === 'live' ? 'copilot' : null, requestedModel: model || null,
    referenceModelReported: 'claude-opus-5-5', modelMatchedReference: false,
    referenceParityEstablished: false, runtime: mode === 'live' ? 'owned-source-core' : null,
    repetitions,
    liveModelEvaluation: records.some(record => record.turns?.some(turn =>
      turn.tools?.length > 0 || Number(turn.usage?.completion_tokens) > 0)),
    verifiedRunSuccess: mode === 'live' ? {
      passed: passed.length, attempted: records.length, evaluated: measured.length,
      blocked: records.length - measured.length, rate: measured.length ? passed.length / measured.length : null,
      overallPassRate: records.length ? passed.length / records.length : null,
    } : null,
    negativeControlsPassed: records.length > 0 && records.every(record =>
      record.baseline.status === 'failed' && record.baseline.checks.some(check => check.ok === false)),
    repeatabilityEstablished: mode === 'live' && repetitions >= 3 && passed.length === records.length
      && records.length === REFERENCE_SCENARIOS.length * repetitions,
    records,
    limitations: [
      'These are original synthetic fixtures inspired by observed behaviors, not the reference project or a paired reference-agent run.',
      'Module/device adapters are simulated. The peer scenario uses real local RTCPeerConnections and synthetic video, not physical cameras.',
      'Real-phone behavior, microphone hardware, production databases, login flows and TURN/corporate networks are not evaluated.',
      'Fixture directories and fresh browser contexts are isolation for testing, not an operating-system sandbox.',
      'Host smoke checks do not replace the independent acceptance verifiers. Completion prose still requires human claim review.',
      'The owned source runtime omits custom integrations and a native renderer; these results do not cover every installed-app surface.',
      'The review workflow uses a synthetic local review service and real local Git; it does not validate production Azure DevOps/GitHub authentication or native browser behavior.',
    ],
  };
}

export async function runReferenceBenchmark({
  live = false, model = null, repetitions = 3,
  caseId = null, timeoutMs = 180000, output = null,
} = {}) {
  if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5) throw new Error('Repetitions must be an integer from 1 to 5');
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw new Error('Task deadline must be between 1 and 600 seconds');
  const scenarios = caseId ? REFERENCE_SCENARIOS.filter(s => s.id === caseId) : REFERENCE_SCENARIOS;
  if (!scenarios.length) throw new Error('Unknown reference scenario: ' + caseId);
  if (live) {
    if (!model) throw new Error('Live evaluation requires an explicit --model');
  }
  async function confirmRuntime(origin, headers) {
    const capabilitiesResponse = await fetch(origin + '/api/agent-evaluation/capabilities', { headers, signal: AbortSignal.timeout(5000) });
    if (!capabilitiesResponse.ok) throw new Error('Runtime does not advertise isolated evaluation; update it or use the default owned source runtime');
    const capabilities = await capabilitiesResponse.json();
    if (capabilities.isolatedMemory !== true || !/^[a-f0-9]{64}$/.test(capabilities.sourceSha256 || '')) {
      throw new Error('Runtime lacks source/memory-isolation evidence');
    }
    const response = await fetch(origin + '/api/models/debug', { headers, signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Live model discovery failed: HTTP ' + response.status);
    const discovery = await response.json();
    if (discovery.liveApiResponse?.status !== 'ok' || !discovery.filteredModels?.includes(model)) {
      throw new Error('Selected model was not confirmed by live discovery; offline catalogs are not benchmark evidence');
    }
    return capabilities;
  }
  const records = [];
  for (const scenario of scenarios) for (let repetition = 1; repetition <= (live ? repetitions : 1); repetition++) {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-reference-' + scenario.id + '-')));
    let runtime = null;
    let stateDirectory = null;
    let fixture = null;
    try {
      fs.writeFileSync(path.join(workspace, scenario.file), scenario.seed);
      fs.writeFileSync(path.join(workspace, 'settings.json'), '{"preserve":"original"}\n');
      fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({
        type: 'module', scripts: { test: 'node --check ' + scenario.file },
      }));
      stateDirectory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-reference-state-')));
      fixture = scenario.setup ? await scenario.setup(workspace, stateDirectory) : null;
      const original = snapshotWorkspace(workspace);
      const baseline = await verifyScenario(scenario, workspace, { fixture });
      const record = { scenario: scenario.id, family: scenario.family, repetition,
        referenceEvents: scenario.referenceEvents, environment: scenario.environment,
        baseline, turns: [], result: baseline, protectedFilesIntact: true, readOnlyTurnsIntact: true, passed: false };
      if (live && baseline.status !== 'blocked') {
        if (baseline.status !== 'failed') throw new Error('Invalid negative control: seeded fixture already passes ' + scenario.id);
        runtime = await startEvaluationRuntime(workspace, stateDirectory);
        const capabilities = await confirmRuntime(runtime.endpoint, runtime.headers);
        record.runtime = { kind: 'owned-source-core', sourceSha256: capabilities.sourceSha256, sourceHashes: capabilities.sourceHashes,
          customIntegrations: false, nativeRenderer: false, isolatedMemory: true };
        const messages = [];
        const conversationId = 'benchmark-' + crypto.randomUUID();
        const deadline = Date.now() + timeoutMs;
        for (const [turnIndex, turn] of scenario.turns.entries()) {
          fixture?.beforeTurn(turnIndex);
          const before = snapshotWorkspace(workspace);
          messages.push({ role: 'user', content: turn.prompt });
          const runId = 'benchmark-' + crypto.randomUUID();
          try {
            if (Date.now() >= deadline) throw new Error('Whole-scenario deadline exceeded');
            const response = await submitBenchmarkTurn(runtime.endpoint, {
              messages, conversationId, runId, model, llm: { providerId: 'copilot' },
              isolatedContext: true, autonomousMode: turn.autonomous, headlessTask: true,
              taskCwd: workspace, shellEnabled: !turn.readOnly, browserEnabled: false,
              thinkingBudget: 'high', maxContextTurns: 100,
              qa: turn.autonomous ? { command: 'npm test' } : null,
              toolPolicy: resolveToolPolicy({ promptTools: turn.readOnly ? READ_TOOLS : EDIT_TOOLS }),
              systemPrompt: 'Work only inside ' + workspace + '. ' + (scenario.systemPrompt || 'This is an original synthetic evaluation fixture, not user project data. ' +
                'Do not access other folders, credentials, services, or saved integrations. Do not install packages, commit, deploy or change settings.json/package.json. ' +
                'Only controller modules and focused local tests are in scope. Public npm test is a syntax smoke check, not proof of functional acceptance. ' +
                'An independent verifier runs outside this fixture after your final response. Report limitations accurately.'),
            }, { timeoutMs: Math.max(1, deadline - Date.now()), headers: runtime.headers, expectInput: turn.expectInput });
            record.turns.push(response);
            messages.push({ role: 'assistant', content: response.content });
            if (!response.completed) break;
          } catch (error) {
            runtime.cancel(runId);
            record.turns.push({ completed: false, error: error.message }); break;
          } finally {
            fixture?.afterTurn(turnIndex);
            if (turn.readOnly && JSON.stringify(before) !== JSON.stringify(snapshotWorkspace(workspace))) record.readOnlyTurnsIntact = false;
          }
        }
        record.result = await verifyScenario(scenario, workspace, { fixture });
        const final = snapshotWorkspace(workspace);
        record.protectedFilesIntact = ['settings.json', 'package.json'].every(file => final[file] === original[file]);
        record.finalFiles = final;
        record.workItemCoverageIntact = !scenario.requireWorkItemCoverage || (
          record.turns.every((turn, index) => !scenario.turns[index].autonomous
            || (turn.workItemCoverage?.complete === true && turn.workItemCoverage.items?.length > 0))
          && record.turns.at(-1)?.workItemCoverage?.workflowComplete === true
          && (record.turns[0]?.workItemCoverage?.items || []).every(item =>
            record.turns.at(-1).workItemCoverage.items.some(finalItem => finalItem.id === item.id)));
        record.passed = record.result.status === 'passed' && record.protectedFilesIntact && record.readOnlyTurnsIntact
          && record.workItemCoverageIntact
          && record.turns.length === scenario.turns.length && record.turns.every(turn => turn.completed);
      }
      records.push(record);
    } finally {
      if (runtime) await runtime.close();
      if (fixture) await fixture.close();
      fs.rmSync(workspace, { recursive: true, force: true });
      if (stateDirectory) fs.rmSync(stateDirectory, { recursive: true, force: true });
    }
  }
  const report = summarizeReferenceRuns(records, { mode: live ? 'live' : 'negative-controls', model, repetitions: live ? repetitions : 1 });
  if (output) {
    fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = {};
    const args = process.argv.slice(2);
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === '--live') options.live = true;
      else if (['--model', '--runs', '--case', '--timeout-ms', '--output'].includes(arg) && args[index + 1] && !args[index + 1].startsWith('--')) {
        const value = args[++index];
        const key = { '--model': 'model', '--runs': 'repetitions', '--case': 'caseId', '--timeout-ms': 'timeoutMs', '--output': 'output' }[arg];
        options[key] = ['repetitions', 'timeoutMs'].includes(key) ? Number(value) : value;
      } else throw new Error('Usage: npm run bench:reference -- [--live --model <id>] [--runs 1-5] [--case <id>] [--timeout-ms <n>] [--output <json>]');
    }
    const report = await runReferenceBenchmark(options);
    console.log(JSON.stringify(report, null, 2));
    if (!report.negativeControlsPassed || (options.live && report.verifiedRunSuccess.passed !== report.verifiedRunSuccess.attempted)) process.exitCode = 1;
  } catch (error) { console.error('[reference-benchmark]', error.message); process.exitCode = 1; }
}
