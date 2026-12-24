import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWriteFile } from './write-helpers.js';
import { scrubSecrets } from './redactor.js';
import { runShell } from './shell-runner.js';
import { readProcessMemory, processTreeMemory } from './test-run-registry.js';

const exec = promisify(execFile);
const hash = value => createHash('sha256').update(value).digest('hex');
const clean = text => scrubSecrets(text).text.slice(0, 2000);
const caps = { timeoutMs: 180000, memoryMiB: 1024, outputBytes: 65536 };
// A server started from a Git hook can inherit pointers to the original index.
const gitOverrides = { GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
  GIT_COMMON_DIR: undefined, GIT_OBJECT_DIRECTORY: undefined, GIT_PREFIX: undefined };
let activeId;

function validate(args) {
  if (typeof args.hypothesis !== 'string' || !args.hypothesis.trim() || args.hypothesis.length > 500)
    throw new Error('Provide a hypothesis and success criterion (up to 500 characters).');
  if (typeof args.patch !== 'string' || !args.patch.trim() || Buffer.byteLength(args.patch) > 65536)
    throw new Error('Provide a candidate unified diff up to 64 KiB.');
  if (typeof args.command !== 'string' || !args.command.trim().includes(' ') || args.command.length > 512 ||
    !/^(?:node|python3?|ruby|go|cargo|npm|pnpm|yarn|pytest|php|swift|dart|dotnet|ctest|mvn|gradle) [\w./:=@+ -]+$/.test(args.command)
    || /(?:^|[ =])\/|(?:^|[ =/])\.\.(?:\/| |$)/.test(args.command))
    throw new Error('Use one direct project-relative test or benchmark command, without shell operators.');
  const limits = { ...caps };
  for (const key of Object.keys(caps)) {
    if (args[key] === undefined) continue;
    if (!Number.isSafeInteger(args[key]) || args[key] < 1 || args[key] > caps[key])
      throw new Error(`${key} must be between 1 and ${caps[key]}`);
    limits[key] = args[key];
  }
  return limits;
}

async function measure(cwd, command, limits, { shellBin, env, signal, context }) {
  const controller = new AbortController();
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const start = performance.now();
  let peakRssBytes = 0, outputBytes = 0, stopped, timer, finished = false;
  function stop(reason) {
    if (finished || stopped) return;
    stopped = reason;
    controller.abort();
  }
  async function sample(pid) {
    try {
      const rows = await readProcessMemory();
      if (finished || combined.aborted) return;
      const { rssBytes } = processTreeMemory(rows, pid);
      peakRssBytes = Math.max(peakRssBytes, rssBytes);
      if (rssBytes > limits.memoryMiB * 1048576) stop('memory');
      else timer = setTimeout(() => sample(pid), 150);
    } catch (error) {
      stop(`monitor failed: ${error.message}`);
    }
  }
  combined.throwIfAborted();
  try {
    const result = await runShell({
      cwd, command, shellBin, env: { ...env, ...gitOverrides, PWD: cwd }, context, signal: combined,
      timeoutMs: limits.timeoutMs, maxOutputChars: 2000,
      registerChild: child => { if (child.pid) void sample(child.pid); },
      onChunk: (_, text) => {
        outputBytes += Buffer.byteLength(text);
        if (outputBytes > limits.outputBytes) stop('output');
      },
    });
    const reason = stopped || (result.timedOut ? 'timeout' : result.killed || combined.aborted ? 'cancelled' : result.signal);
    return { status: reason ? 'stopped' : result.ok ? 'passed' : 'failed', reason,
      exitCode: result.exitCode, durationMs: Math.round(performance.now() - start),
      peakRssBytes: peakRssBytes || null, outputBytes, stdout: clean(result.stdout), stderr: clean(result.stderr) };
  } finally {
    finished = true;
    clearTimeout(timer);
  }
}

export async function experiment(args, options) {
  const { root, configDir, signal, context } = options;
  const repo = fs.realpathSync(root);
  const scope = hash(JSON.stringify([repo, context.projectId, options.principal]));
  const file = path.join(configDir, 'experiments', scope, 'history.json');
  const history = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  for (const entry of history) {
    if (entry.status === 'running' && entry.id !== activeId) entry.status = 'interrupted';
  }
  if (args.action === 'list') {
    return { ok: true, items: history.map(({ baseline, candidate, ...summary }) => summary) };
  }
  if (args.action === 'get') {
    const entry = history.find(item => item.id === args.id);
    if (!entry) throw new Error('Experiment not found in this project.');
    return { ok: true, experiment: entry };
  }
  if (args.action !== 'run' || !options.writable || !options.shellBin || process.platform === 'win32')
    throw new Error('Experiments require a writable Git project and a supported POSIX shell.');
  const limits = validate(args);
  if (activeId) throw new Error('Another experiment is running. Wait for it to finish.');
  signal?.throwIfAborted();
  const entry = { id: randomUUID(), status: 'running', startedAt: Date.now(), limits,
    hypothesis: clean(args.hypothesis), command: clean(args.command), patchHash: hash(args.patch),
    conversationId: context.conversationId, runId: context.runId };
  activeId = entry.id;
  const save = () => atomicWriteFile(file, JSON.stringify([entry, ...history.slice(0, 19)]));
  const git = async (cwd, params, cleanup = false) => {
    const { stdout } = await exec('git', ['-c', 'core.hooksPath=/dev/null', ...params], {
      cwd, timeout: 30000, maxBuffer: 65536, signal: cleanup ? undefined : signal,
      env: { ...process.env, ...gitOverrides, PATH: options.env?.PATH || process.env.PATH, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  };
  let dir;
  try {
    if (fs.realpathSync(await git(repo, ['rev-parse', '--show-toplevel'])) !== repo)
      throw new Error('Select the repository root to run experiments.');
    entry.commit = await git(repo, ['rev-parse', '--verify', 'HEAD']);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-experiment-'));
    save();
    for (const phase of ['baseline', 'candidate']) {
      signal?.throwIfAborted();
      const cwd = path.join(dir, phase);
      try {
        await git(repo, ['worktree', 'add', '--detach', cwd, entry.commit]);
        if (phase === 'candidate') {
          const patch = path.join(dir, 'candidate.diff');
          fs.writeFileSync(patch, args.patch, { flag: 'wx', mode: 0o600 });
          await git(cwd, ['apply', '--index', patch]);
        }
        entry[phase] = await measure(cwd, args.command, limits, options);
        save();
      } finally {
        if (fs.existsSync(path.join(cwd, '.git')))
          await git(repo, ['worktree', 'remove', '--force', cwd], true);
      }
      if (entry[phase].status === 'stopped' || entry[phase].exitCode < 0) break;
    }
    entry.status = entry.candidate?.status || entry.baseline.status;
    if (entry.status === 'stopped') entry.reason = (entry.candidate || entry.baseline).reason;
  } catch (error) {
    entry.status = signal?.aborted ? 'cancelled' : 'error';
    entry.error = clean(error.message);
  } finally {
    activeId = null;
    try {
      if (dir) {
        fs.rmSync(path.join(dir, 'candidate.diff'), { force: true });
        fs.rmdirSync(dir);
      }
    } catch (error) {
      entry.status = 'error';
      entry.cleanupError = clean(error.message);
    }
    entry.finishedAt = Date.now();
    save();
  }
  return { ok: entry.status === 'passed', experiment: entry };
}
