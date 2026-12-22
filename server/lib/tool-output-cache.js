// Reversible tool-output offload (headroom CCR idea).
//
// When compress-tool-output.js drops content from an oversized tool result,
// the dropped data is gone from the model's view — and a confused agent may
// re-run the command to get it back, wasting tokens. To make compression
// lossless-on-demand, we stash the FULL original to disk keyed by a short
// content hash and hand the model a retrieval pointer. If it actually needs
// the dropped rows it calls `fauna_retrieve_output(hash)`; otherwise the
// compressed view is all it ever pays for.

import fs from 'node:fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { Worker } from 'node:worker_threads';
import { OUTPUT_FILE_RE, matchesOutputScope, normalizeOutputScope, outputFileName } from './tool-output-scope.js';

const CONFIG_DIR = path.join(os.homedir(), '.config', 'fauna');
const CACHE_DIR = path.join(CONFIG_DIR, 'tool-cache');

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // prune entries older than 7 days
const MAX_ENTRIES = 500;                    // startup retention target

export const OUTPUT_PAGE_MAX_BYTES = 4096;

let cleanupPromise = null;
let cleanupRunning = false;
const protectedFiles = new Set();
const pinnedFiles = new Map();

async function prune() {
  const now = Date.now();
  const files = [];
  for (const entry of await fs.readdir(CACHE_DIR, { withFileTypes: true })) {
    if (!entry.isFile() || !OUTPUT_FILE_RE.test(entry.name)) continue;
    const full = path.join(CACHE_DIR, entry.name);
    try {
      const { mtimeMs } = await fs.stat(full);
      files.push({ full, mtime: mtimeMs });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  files.sort((a, b) => a.mtime - b.mtime);
  let retained = files.length;
  for (const file of files) {
    if (protectedFiles.has(file.full) || pinnedFiles.has(file.full)) continue;
    if (now - file.mtime <= MAX_AGE_MS && retained <= MAX_ENTRIES) continue;
    try {
      await fs.unlink(file.full);
      await fs.rm(file.full + '.json', { force: true });
      retained--;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      retained--;
    }
  }
}

function schedulePrune(file) {
  if (cleanupRunning) protectedFiles.add(file);
  if (cleanupPromise) return;
  cleanupRunning = true;
  protectedFiles.add(file);
  cleanupPromise = new Promise(resolve => setImmediate(resolve))
    .then(prune)
    .catch(error => console.warn('[tool-output-cache] Cleanup failed:', error.message))
    .finally(() => {
      cleanupRunning = false;
      protectedFiles.clear();
    });
}

function outputPath(hash, scope, observation) {
  const file = path.join(CACHE_DIR, outputFileName(hash, scope, observation));
  if (cleanupRunning) protectedFiles.add(file);
  return file;
}

/**
 * Atomically persist the original before returning its stable retrieval hash.
 * Storage failures reject; callers must not promise a recoverable original.
 * @param {string} text
 * @returns {Promise<string>}
 */
export async function stashOutput(text, { scope, toolName, callId, stepId } = {}) {
  if (typeof text !== 'string' || !text) throw new TypeError('Output must be a nonempty string.');
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
  const normalized = normalizeOutputScope(scope);
  const file = outputPath(hash, normalized, { callId, stepId });
  const temporary = `${file}.${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, file);
    if (normalized) {
      const metadata = { schema: 1, hash, scope: normalized, stepId, bytes: Buffer.byteLength(text),
        toolName: String(toolName || '').slice(0, 80), callId: String(callId || '').slice(0, 512), createdAt: Date.now() };
      await fs.writeFile(temporary, JSON.stringify(metadata), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(temporary, file + '.json');
    }
    schedulePrune(file);
    return hash;
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(cleanupError => {
      console.warn('[tool-output-cache] Temporary-file cleanup failed:', cleanupError.message);
    });
    throw error;
  }
}

export async function pinOutput(hash, { scope, owner, callId, stepId, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  if (!owner) throw new TypeError('Evidence pin owner is required.');
  const file = callId ? outputPath(hash, scope, { callId, stepId }) : await resolveOutputPath(hash, { scope, visibility: 'run' });
  if (!file) return false;
  const metadataFile = file + '.json';
  let metadata;
  try { metadata = JSON.parse(await fs.readFile(metadataFile, 'utf8')); }
  catch (_) { return false; }
  const pins = { ...(metadata.pins || {}), [String(owner)]: Date.now() + ttlMs };
  metadata = { ...metadata, pins };
  await fs.writeFile(metadataFile, JSON.stringify(metadata), { encoding: 'utf8', mode: 0o600 });
  pinnedFiles.set(file, pins);
  return true;
}

export async function releasePinnedOutputs(owner) {
  const key = String(owner || '');
  if (!key) return 0;
  let names;
  try { names = await fs.readdir(CACHE_DIR); } catch (error) { return error.code === 'ENOENT' ? 0 : Promise.reject(error); }
  let released = 0;
  for (const name of names.filter(value => value.endsWith('.txt.json'))) {
    const metadataFile = path.join(CACHE_DIR, name);
    let metadata;
    try { metadata = JSON.parse(await fs.readFile(metadataFile, 'utf8')); } catch (_) { continue; }
    if (!metadata.pins?.[key]) continue;
    const pins = { ...metadata.pins };
    delete pins[key];
    await fs.writeFile(metadataFile, JSON.stringify({ ...metadata, pins }), { encoding: 'utf8', mode: 0o600 });
    const file = metadataFile.slice(0, -5);
    if (Object.keys(pins).length) pinnedFiles.set(file, pins);
    else pinnedFiles.delete(file);
    released++;
  }
  return released;
}

export async function deleteOutputs({ scope, visibility = 'conversation' } = {}) {
  const normalized = normalizeOutputScope(scope);
  let names;
  try { names = await fs.readdir(CACHE_DIR); } catch (error) { return error.code === 'ENOENT' ? 0 : Promise.reject(error); }
  let deleted = 0;
  for (const name of names.filter(value => OUTPUT_FILE_RE.test(value) && matchesOutputScope(value, normalized, visibility))) {
    const file = path.join(CACHE_DIR, name);
    if (pinnedFiles.has(file)) continue;
    await fs.rm(file, { force: true });
    await fs.rm(file + '.json', { force: true });
    deleted++;
  }
  return deleted;
}

/**
 * Read the complete original for direct export, not model-context retrieval.
 * @param {string} hash
 * @returns {Promise<string|null>}
 */
export async function retrieveOutput(hash, options = {}) {
  const file = await resolveOutputPath(hash, options);
  if (!file) return null;
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function retrieveOutputPage(hash, { offset = 0, limit = OUTPUT_PAGE_MAX_BYTES, ...options } = {}) {
  const { sourceRunId, callId, stepId } = options;
  if ([sourceRunId, callId].some(id => id !== undefined && (typeof id !== 'string' || !id.trim()))
    || (stepId !== undefined && (!Number.isSafeInteger(stepId) || stepId < 1))) {
    throw new TypeError('Expected nonempty sourceRunId and callId strings and a positive integer stepId.');
  }
  const matches = source => (sourceRunId === undefined || source?.scope?.runId === sourceRunId)
    && (callId === undefined || source?.callId === callId)
    && (stepId === undefined || source?.stepId === stepId);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('offset must be a nonnegative byte offset.');
  if (!Number.isInteger(limit) || limit < 4 || limit > OUTPUT_PAGE_MAX_BYTES) {
    throw new RangeError(`limit must be between 4 and ${OUTPUT_PAGE_MAX_BYTES} bytes.`);
  }
  const file = await resolveOutputPath(hash, { ...options, matches });
  if (!file) return null;
  let handle;
  try {
    handle = await fs.open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const { size: totalBytes } = await handle.stat();
    if (offset > totalBytes) throw new RangeError(`offset exceeds the ${totalBytes}-byte output.`);
    const buffer = Buffer.alloc(Math.min(limit, totalBytes - offset));
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const read = await handle.read(buffer, bytesRead, buffer.length - bytesRead, offset + bytesRead);
      if (read.bytesRead === 0) throw new Error('Offloaded output ended before its recorded size.');
      bytesRead += read.bytesRead;
    }
    if (bytesRead > 0 && (buffer[0] & 0xc0) === 0x80) {
      throw new RangeError('offset must be at a UTF-8 character boundary; use the returned nextOffset.');
    }
    // Streaming decode leaves an incomplete trailing character for the next page.
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead), {
      stream: offset + bytesRead < totalBytes,
    });
    const endOffset = offset + Buffer.byteLength(content, 'utf8');
    const hasMore = endOffset < totalBytes;
    const source = options.scope ? JSON.parse(await fs.readFile(file + '.json', 'utf8')) : null;
    if (!matches(source)) return null;
    return {
      hash: hash.toLowerCase(), content, offset, endOffset, totalBytes, historical: true,
      complete: offset === 0 && !hasMore,
      hasMore, nextOffset: hasMore ? endOffset : null,
      ...(source ? { sourceId: path.basename(file, '.txt'), source } : {}),
    };
  } finally {
    await handle.close();
  }
}

async function resolveOutputPath(hash, { scope, visibility = 'conversation', sourceId, matches } = {}) {
  outputFileName(hash, scope);
  if (sourceId != null) {
    const name = `${sourceId}.txt`;
    if (!matchesOutputScope(name, scope, visibility) || !name.endsWith(`-${hash.toLowerCase()}.txt`) && name !== `${hash.toLowerCase()}.txt`) {
      throw new Error('Output source is outside the active scope or does not match the hash.');
    }
    return path.join(CACHE_DIR, name);
  }
  if (!scope) return outputPath(hash);
  let names;
  try { names = await fs.readdir(CACHE_DIR); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const candidates = names.filter(name => matchesOutputScope(name, scope, visibility) && name.endsWith(`-${hash.toLowerCase()}.txt`));
  const sources = [];
  for (const name of candidates) {
    try {
      const metadata = JSON.parse(await fs.readFile(path.join(CACHE_DIR, name + '.json'), 'utf8'));
      if (matches && !matches(metadata)) continue;
      sources.push({ name, createdAt: metadata.createdAt });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  sources.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
  if (!sources.length) return null;
  const file = path.join(CACHE_DIR, sources[0].name);
  if (cleanupRunning) protectedFiles.add(file);
  return file;
}

let activeSearches = 0;
export async function searchOutputs(query, { scope, visibility = 'conversation', hash, cursor, limit = 5, signal } = {}) {
  if (typeof query !== 'string' || !query.trim() || Buffer.byteLength(query) > 256) {
    throw new TypeError('query must be a nonempty literal of at most 256 UTF-8 bytes.');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 5) throw new RangeError('limit must be between 1 and 5.');
  const normalized = normalizeOutputScope(scope);
  matchesOutputScope('', normalized, visibility);
  if (hash != null) outputFileName(hash, normalized);
  if (cursor != null && (typeof cursor !== 'string' || cursor.length > 2048)) throw new TypeError('Invalid search cursor.');
  if (signal?.aborted) throw new Error('Output search cancelled.');
  if (activeSearches >= 2) throw new Error('Output search is busy; wait for an active search to finish.');
  activeSearches++;
  let worker;
  let timer;
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      worker = new Worker(new URL('./tool-output-search-worker.js', import.meta.url), {
        workerData: { cacheDir: CACHE_DIR, query, scope: normalized, visibility, hash: hash?.toLowerCase(), cursor, limit },
        resourceLimits: { maxOldGenerationSizeMb: 64 },
      });
      timer = setTimeout(() => reject(new Error('Output search timed out; narrow the query or select one hash.')), 2500);
      onAbort = () => reject(new Error('Output search cancelled.'));
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('message', result => result.error ? reject(new Error(result.error)) : resolve(result));
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`Output search exited before replying (${code}).`)));
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    if (worker) await worker.terminate();
    activeSearches--;
  }
}

export const _internal = { CACHE_DIR, get cleanup() { return cleanupPromise; } };
