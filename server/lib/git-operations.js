import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitDirectories } from './source-control-providers.js';
import { scrubSecrets } from './redactor.js';

const context = new AsyncLocalStorage();
const operations = new Map();
function terminate(child, signal) {
  try {
    if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch (error) { if (error.code !== 'ESRCH') console.warn('[source-control] Cannot stop Git:', redactGit(error.message)); }
}
const keyFor = root => existsSync(path.join(root, '.git')) ? gitDirectories(root).common : realpathSync(root);
export const redactGit = value => scrubSecrets(String(value || '').replace(/((?:https?|ssh):\/\/)[^\s/]+@/gi, '$1***@')
  .replace(/(Authorization:\s*(?:Basic|Bearer)\s+)\S+/gi, '$1[REDACTED]')).text;

export function gitOperation(root) {
  const operation = operations.get(keyFor(root));
  return operation ? { id: operation.id, action: operation.action, startedAt: operation.startedAt, prompt: operation.prompt || null } : null;
}

export function answerGitPrompt(root, id, answer) {
  const operation = operations.get(keyFor(root));
  if (!operation?.answer || operation.prompt?.id !== id) return false;
  if (answer === null) return cancelGitOperation(root, operation.id);
  operation.answer(answer);
  return true;
}

export function cancelGitOperation(root, id) {
  const operation = operations.get(keyFor(root));
  if (!operation || operation.id !== id) return false;
  operation.cancelled = true;
  operation.answer?.(null);
  for (const child of operation.children) terminate(child, 'SIGTERM');
  return true;
}

export async function beginGitOperation(root, action, interactive, callback) {
  const key = keyFor(root);
  if (operations.has(key)) return false;
  const operation = { id: randomUUID(), action, startedAt: new Date().toISOString(), children: new Set(), interactive, cancelled: false };
  operations.set(key, operation);
  let broker, folder;
  try {
    if (interactive) {
      folder = await fs.mkdtemp(path.join(os.tmpdir(), 'fauna-git-auth-'));
      const helper = path.join(folder, 'askpass.cjs');
      await fs.copyFile(new URL('./git-askpass.cjs', import.meta.url), helper);
      const launcher = path.join(folder, process.platform === 'win32' ? 'askpass.cmd' : 'askpass');
      const quote = value => "'" + value.replace(/'/g, "'\\''") + "'";
      await fs.writeFile(launcher, process.platform === 'win32' ? `@"${process.execPath}" "${helper}" %*\r\n`
        : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(helper) + ' "$@"\n', { mode: 0o700 });
      const token = randomUUID();
      broker = createServer((request, response) => {
        if (request.method !== 'POST' || request.url !== '/' + token) { response.writeHead(403).end(); return; }
        let body = '';
        request.on('data', chunk => { body += chunk; if (body.length > 8192) request.destroy(); });
        request.on('end', () => {
          let prompt;
          try { prompt = String(JSON.parse(body).prompt || ''); }
          catch { response.writeHead(400).end(); return; }
          if (operation.cancelled || operation.answer) { response.writeHead(409).end(); return; }
          operation.prompt = { id: randomUUID(), text: redactGit(prompt), secret: /password|passphrase|pin/i.test(prompt) };
          operation.answer = answer => {
            delete operation.prompt;
            delete operation.answer;
            response.writeHead(answer === null ? 401 : 200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(answer ?? '');
          };
          response.on('close', () => {
            if (!response.writableEnded) { delete operation.prompt; delete operation.answer; }
          });
        });
      });
      await new Promise((resolve, reject) => {
        broker.once('error', reject);
        broker.listen(0, '127.0.0.1', resolve);
      });
      operation.env = {
        GCM_INTERACTIVE: 'always', GIT_ASKPASS: launcher, SSH_ASKPASS: launcher, SSH_ASKPASS_REQUIRE: 'force',
        DISPLAY: process.env.DISPLAY || 'fauna:0', ELECTRON_RUN_AS_NODE: '1',
        FAUNA_GIT_ASKPASS_URL: `http://127.0.0.1:${broker.address().port}/${token}`,
      };
    }
    await context.run(operation, callback);
    return true;
  } finally {
    operation.answer?.(null);
    operations.delete(key);
    if (broker) { broker.closeAllConnections(); await new Promise(resolve => broker.close(resolve)); }
    if (folder) await fs.rm(folder, { recursive: true, force: true });
  }
}

export function runGit(cwd, args, env = {}, input) {
  const operation = context.getStore();
  if (operation?.cancelled) return Promise.resolve({ ok: false, code: -1, stdout: '', stderr: 'Git operation cancelled.' });
  return new Promise(resolve => {
    let stdout = '', stderr = '', timedOut = false, oversized = false, finished = false;
    const child = spawn('git', ['-C', cwd, ...args], {
      detached: process.platform !== 'win32',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never',
        GIT_LITERAL_PATHSPECS: '1', LC_ALL: 'C', ...operation?.env, ...env },
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    operation?.children.add(child);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    if (input !== undefined) { child.stdin.on('error', error => { if (error.code !== 'EPIPE') stderr += error.message; }); child.stdin.end(input); }
    const timer = setTimeout(() => { timedOut = true; terminate(child, 'SIGKILL'); }, operation?.interactive ? 300000 : 120000);
    const append = (chunk, output) => {
      if (oversized) return;
      if (output === 'stdout') stdout += chunk; else stderr += chunk;
      if (stdout.length + stderr.length > 8388608) { oversized = true; terminate(child, 'SIGKILL'); }
    };
    child.stdout.on('data', chunk => append(chunk, 'stdout'));
    child.stderr.on('data', chunk => append(chunk, 'stderr'));
    const finish = code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      operation?.children.delete(child);
      resolve({ ok: code === 0 && !timedOut && !oversized && !operation?.cancelled, code, stdout,
        stderr: oversized ? 'Git output exceeds the 8 MB limit. Use an external Git tool for this operation.'
          : operation?.cancelled ? 'Git operation cancelled.' : timedOut ? 'Git operation timed out.\n' + stderr.trim() : stderr.trim() });
    };
    child.on('error', error => { stderr += error.message; finish(-1); });
    child.on('close', finish);
  });
}
