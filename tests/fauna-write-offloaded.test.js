// Regression test for fauna_write_offloaded.
//
// Origin: a 30+ min Figma CSV export session where the model burned tokens
// re-running figma_execute because the offload marker read as flavor text
// and there was no way to land the bytes on disk without round-tripping
// them through context. fauna_write_offloaded fixes both — this test pins
// the contract so a future refactor can't silently break the cheap path.

import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import fsp from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import path from 'path';
import os from 'os';
import { executeSelfTool } from '../self-tools.js';
import { createRunStore } from '../server/lib/run-store.js';
import { registerAgentRunRoutes } from '../server/routes/agent-runs.js';

vi.mock('os', async importOriginal => {
  const actual = await importOriginal();
  const { mkdtemp } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const home = await mkdtemp(join(actual.default.tmpdir(), 'fauna-offload-test-'));
  return { ...actual, homedir: () => home, default: { ...actual.default, homedir: () => home } };
});

let tmpDir;
let cache;
let stashOutput;

beforeEach(async () => {
  vi.resetModules();
  cache = await import('../server/lib/tool-output-cache.js');
  stashOutput = cache.stashOutput;
  // _resolveFaunaWritePath only permits writes under $HOME or /tmp. On macOS
  // os.tmpdir() returns /var/folders/... (outside both), so anchor under HOME.
  const home = os.homedir();
  tmpDir = fs.mkdtempSync(path.join(home, '.fauna-write-offloaded-test-'));
});

afterEach(async () => {
  await cache._internal.cleanup;
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(cache._internal.CACHE_DIR, { recursive: true, force: true });
});

afterAll(() => {
  const home = os.homedir();
  if (!path.basename(home).startsWith('fauna-offload-test-')) throw new Error('Unexpected test home');
  fs.rmSync(home, { recursive: true, force: true });
});

describe('fauna_write_offloaded', () => {
  it('retains pinned evidence until the owning run releases it', async () => {
    const scope = { projectId: 'project-a', conversationId: 'conversation-a', runId: 'run-a' };
    const hash = await stashOutput('durable cited evidence', { scope, toolName: 'fauna_fetch_web', callId: 'call-a' });
    await expect(cache.pinOutput(hash, { scope, owner: 'run-a' })).resolves.toBe(true);
    await expect(cache.deleteOutputs({ scope, visibility: 'run' })).resolves.toBe(0);
    await expect(cache.retrieveOutput(hash, { scope, visibility: 'run' })).resolves.toBe('durable cited evidence');

    await expect(cache.releasePinnedOutputs('run-a')).resolves.toBe(1);
    await expect(cache.deleteOutputs({ scope, visibility: 'run' })).resolves.toBe(1);
    await expect(cache.retrieveOutput(hash, { scope, visibility: 'run' })).resolves.toBeNull();
  });

  it('writes the FULL offloaded original to disk', async () => {
    const payload = 'row,value\n' + Array.from({ length: 15000 }, (_, i) => `r${i},${i}`).join('\n');
    const hash = await stashOutput(payload);
    expect(hash).toBeTruthy();

    const outFile = path.join(tmpDir, 'out.csv');
    const raw = await executeSelfTool('fauna_write_offloaded', { hash, path: outFile });
    const res = JSON.parse(raw);

    expect(res.ok).toBe(true);
    expect(res.result.path).toBe(outFile);
    expect(res.result.bytes).toBe(Buffer.byteLength(payload));
    expect(res.source.hash).toBe(hash);
    expect(res.source.originalChars).toBe(payload.length);

    const onDisk = fs.readFileSync(outFile, 'utf8');
    expect(onDisk).toBe(payload);
  });

  it('appends when append:true and concatenates batched offloads', async () => {
    const a = 'header\n' + 'a-row\n'.repeat(100);
    const b = 'b-row\n'.repeat(100);
    const ha = await stashOutput(a);
    const hb = await stashOutput(b);
    const outFile = path.join(tmpDir, 'batched.csv');

    const r1 = JSON.parse(await executeSelfTool('fauna_write_offloaded', { hash: ha, path: outFile }));
    expect(r1.ok).toBe(true);
    const r2 = JSON.parse(await executeSelfTool('fauna_write_offloaded', { hash: hb, path: outFile, append: true }));
    expect(r2.ok).toBe(true);

    const onDisk = fs.readFileSync(outFile, 'utf8');
    expect(onDisk).toBe(a + b);
  });

  it('returns a structured error when the hash is unknown', async () => {
    const raw = await executeSelfTool('fauna_write_offloaded', {
      hash: 'deadbeefcafe',
      path: path.join(tmpDir, 'never.txt'),
    });
    const res = JSON.parse(raw);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/No offloaded output found/i);
    expect(fs.existsSync(path.join(tmpDir, 'never.txt'))).toBe(false);
  });

  it('requires both hash and path', async () => {
    const r1 = JSON.parse(await executeSelfTool('fauna_write_offloaded', { path: '/tmp/x' }));
    expect(r1.ok).toBe(false);
    const r2 = JSON.parse(await executeSelfTool('fauna_write_offloaded', { hash: 'abc123abc123' }));
    expect(r2.ok).toBe(false);
  });

  it('identical content produces a stable hash (offload dedupe)', async () => {
    const payload = 'same payload bytes\n'.repeat(50);
    const [h1, h2] = await Promise.all([stashOutput(payload), stashOutput(payload)]);
    expect(h1).toBe(h2);
    expect(await cache.retrieveOutput(h1)).toBe(payload);
  });
});

describe('asynchronous offloaded output cache', () => {
  it('publishes the hash only after an atomic write and survives module reload', async () => {
    const rename = vi.spyOn(fsp, 'rename');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const writeFile = fsp.writeFile.bind(fsp);
    vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
      await pending;
      return writeFile(...args);
    });
    let published = false;
    const saved = stashOutput('durable original').then(hash => { published = true; return hash; });
    await new Promise(resolve => setImmediate(resolve));
    expect(published).toBe(false);
    expect(rename).not.toHaveBeenCalled();
    release();
    const hash = await saved;
    expect(rename).toHaveBeenCalledOnce();
    await cache._internal.cleanup;
    vi.resetModules();
    const reopened = await import('../server/lib/tool-output-cache.js');
    expect(await reopened.retrieveOutput(hash)).toBe('durable original');
    expect(fs.readdirSync(cache._internal.CACHE_DIR)).toEqual([`${hash}.txt`]);
  });

  it('does not make persistence or retrieval wait for retention', async () => {
    const readdir = fsp.readdir.bind(fsp);
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    vi.spyOn(fsp, 'readdir').mockImplementation(async (...args) => {
      await pending;
      return readdir(...args);
    });
    try {
      const hash = await stashOutput('available before cleanup');
      expect(await cache.retrieveOutput(hash)).toBe('available before cleanup');
      expect((await cache.retrieveOutputPage(hash)).content).toBe('available before cleanup');
    } finally {
      release();
      await cache._internal.cleanup;
    }
  });

  it('removes expired and excess entries without deleting the newly persisted original', async () => {
    const dir = cache._internal.CACHE_DIR;
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 502; i++) {
      const file = path.join(dir, `${i.toString(16).padStart(12, '0')}.txt`);
      fs.writeFileSync(file, 'older output');
      const age = i === 0 ? 8 * 86400000 : 10000 + i;
      const date = new Date(Date.now() - age);
      fs.utimesSync(file, date, date);
    }
    const hash = await stashOutput('current output');
    await cache._internal.cleanup;
    expect(fs.readdirSync(dir)).toHaveLength(500);
    expect(fs.existsSync(path.join(dir, '000000000000.txt'))).toBe(false);
    expect(await cache.retrieveOutput(hash)).toBe('current output');
  });

  it('rejects persistence errors, cleans temporary files, and does not advertise a hash', async () => {
    vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    await expect(stashOutput('unsaved original')).rejects.toMatchObject({ code: 'ENOSPC' });
    expect(fs.readdirSync(cache._internal.CACHE_DIR)).toEqual([]);
  });

  it('reports background cleanup failures without losing the saved original', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fsp, 'readdir').mockRejectedValue(new Error('cleanup denied'));
    const hash = await stashOutput('saved despite cleanup failure');
    await cache._internal.cleanup;
    expect(warn).toHaveBeenCalledWith('[tool-output-cache] Cleanup failed:', 'cleanup denied');
    expect(await cache.retrieveOutput(hash)).toBe('saved despite cleanup failure');
  });

  it('distinguishes a missing original from filesystem read failure', async () => {
    expect(await cache.retrieveOutput('deadbeefcafe')).toBeNull();
    expect(await cache.retrieveOutputPage('deadbeefcafe')).toBeNull();
    const error = Object.assign(new Error('access denied'), { code: 'EACCES' });
    vi.spyOn(fsp, 'readFile').mockRejectedValue(error);
    await expect(cache.retrieveOutput('deadbeefcafe')).rejects.toMatchObject({ code: 'EACCES' });
    vi.spyOn(fsp, 'open').mockRejectedValue(error);
    await expect(cache.retrieveOutputPage('deadbeefcafe')).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('fauna_retrieve_output pagination', () => {
  it('reassembles every byte including a BOM, Unicode across page boundaries, and the final tail', async () => {
    const payload = '\ufeff' + 'a'.repeat(4090) + '\ud83d\ude00' + '\u6f22\u5b57\n'.repeat(1800) + 'FINAL-TAIL';
    const hash = await stashOutput(payload);
    let offset = 0;
    let recovered = '';
    do {
      const page = JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash, offset }));
      expect(page.ok).toBe(true);
      expect(page.offset).toBe(offset);
      expect(page.totalBytes).toBe(Buffer.byteLength(payload));
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(4096);
      expect(page.endOffset).toBe(offset + Buffer.byteLength(page.content));
      expect(page.endOffset).toBeGreaterThan(offset);
      expect(page.complete).toBe(false);
      expect(page.nextOffset).toBe(page.hasMore ? page.endOffset : null);
      recovered += page.content;
      if (!page.hasMore) break;
      offset = page.nextOffset;
    } while (true);
    expect(recovered).toBe(payload);
  });

  describe('scoped saved-output search', () => {
    const first = { projectId: 'project-a', conversationId: 'conversation-a', runId: 'run-a' };

    it('serves only the source recorded by the selected run event, including after its bytes expire', async () => {
      const runStore = createRunStore({ configDir: tmpDir });
      runStore.create({ id: first.runId, projectId: first.projectId, conversationId: first.conversationId });
      const routes = new Map();
      registerAgentRunRoutes({ get: (url, handler) => routes.set(url, handler), post() {} }, { runStore });
      const hash = await stashOutput('original text', { scope: first, callId: 'a', stepId: 1 });
      await stashOutput('original text', { scope: { ...first, runId: 'other' }, callId: 'a', stepId: 1 });
      const event = runStore.append(first.runId, 'evidence.stored', { hash, callId: 'a', stepId: 1 });
      const get = async eventId => {
        const res = { code: 200, status(code) { this.code = code; return this; }, setHeader() {}, json(body) { this.body = body; } };
        await routes.get('/api/agent-runs/:id/evidence/:eventId')({
          params: { id: first.runId, eventId }, query: { offset: '9', sourceRunId: 'other' },
        }, res);
        return res;
      };
      expect(await get(1)).toMatchObject({ code: 404 });
      expect(await get(event.id)).toMatchObject({ code: 200, body: { content: 'text', source: { scope: first } } });
      await cache.deleteOutputs({ scope: first, visibility: 'run' });
      expect(await get(event.id)).toMatchObject({ code: 410 });
    });

    it('selects the original observation across identical hashes and never falls back on a selector mismatch', async () => {
      const hash = await stashOutput('same result', { scope: first, callId: 'initial', stepId: 2 });
      await stashOutput('same result', { scope: first, callId: 'second', stepId: 3 });
      await stashOutput('same result', { scope: { ...first, runId: 'later' }, callId: 'repeat', stepId: 3 });
      const read = async selectors => JSON.parse(await executeSelfTool('fauna_retrieve_output',
        { hash, sourceRunId: first.runId, callId: 'initial', stepId: 2, ...selectors }, { outputScope: first }));
      const page = await read({});
      expect(page).toMatchObject({ ok: true, historical: true, source: { callId: 'initial', stepId: 2 } });
      const hits = await cache.searchOutputs('same result', { scope: first, visibility: 'run' });
      expect(hits.hits).toHaveLength(2);
      expect(hits.hits).toContainEqual(expect.objectContaining({
        sourceId: page.sourceId, sourceRunId: first.runId, stepId: 2, callId: 'initial',
      }));
      expect(await cache.pinOutput(hash, { scope: first, owner: first.runId, callId: 'initial', stepId: 2 })).toBe(true);
      expect(await cache.releasePinnedOutputs(first.runId)).toBe(1);
      for (const selectors of [{ stepId: 3 }, { sourceRunId: 'later' }, { callId: 'repeat', sourceId: page.sourceId }]) {
        expect(await read(selectors)).toMatchObject({ ok: false, code: 'not_found' });
      }
    });

    it('isolates identical hashes by project/conversation while allowing resumed runs and explicit project searches', async () => {
      const text = 'shared literal observation';
      const second = { ...first, conversationId: 'conversation-b', runId: 'run-b' };
      const hash = await stashOutput(text, { scope: first, toolName: 'first_tool', callId: 'call-a' });
      await stashOutput(text, { scope: second, toolName: 'second_tool', callId: 'call-b' });
      const resumed = { ...first, runId: 'run-resumed' };
      const page = await cache.retrieveOutputPage(hash, { scope: resumed });
      expect(page.content).toBe(text);
      expect(page.source).toMatchObject({ scope: first, toolName: 'first_tool', callId: 'call-a' });
      expect(await cache.retrieveOutputPage(hash, { scope: { ...first, projectId: 'foreign-project' } })).toBeNull();
      expect(await cache.retrieveOutputPage(hash, { scope: resumed, visibility: 'run' })).toBeNull();
      expect(await cache.retrieveOutputPage(hash)).toBeNull();
      const hits = await cache.searchOutputs('literal', { scope: resumed });
      expect(hits.complete).toBe(true);
      expect(hits.hits).toHaveLength(1);
      const project = await cache.searchOutputs('literal', { scope: first, visibility: 'project' });
      expect(project.hits).toHaveLength(2);
      const other = project.hits.find(hit => hit.callId === 'call-b');
      await expect(cache.retrieveOutputPage(hash, { scope: first, sourceId: other.sourceId })).rejects.toThrow(/outside/);
      expect((await cache.retrieveOutputPage(hash, { scope: first, visibility: 'project', sourceId: other.sourceId })).content).toBe(text);
      await expect(cache.retrieveOutputPage(hash, { scope: first, sourceId: '../escape' })).rejects.toThrow(/outside/);
    });

    it('finds Unicode literals across block boundaries and returns exact retrievable byte references', async () => {
      const needle = '\u6f22\u5b57-needle';
      const text = 'x'.repeat(65534) + needle + '\nend';
      const hash = await stashOutput(text, { scope: first });
      const result = await cache.searchOutputs(needle, { scope: first });
      expect(result.complete).toBe(true);
      expect(result.hits).toHaveLength(1);
      const hit = result.hits[0];
      expect(hit.matchOffset).toBe(65534);
      expect(hit.excerpt).toContain(needle);
      const page = await cache.retrieveOutputPage(hash, { scope: first, sourceId: hit.sourceId, offset: hit.offset });
      expect(page.content).toContain(needle);
      expect(Buffer.from(text).subarray(hit.offset, hit.endOffset).toString('utf8')).toBe(hit.excerpt);
      expect((await cache.searchOutputs('NEEDLE', { scope: first })).hits).toEqual([]);
    });

    it('keeps scoped pages below the chat cap even with worst-case JSON escaping in provenance and content', async () => {
      const scope = { projectId: '\0'.repeat(512), conversationId: '\0'.repeat(512), runId: '\0'.repeat(512) };
      const hash = await stashOutput('\0'.repeat(9000), { scope, toolName: '\0'.repeat(80), callId: '\0'.repeat(80) });
      const raw = await executeSelfTool('fauna_retrieve_output', { hash }, { outputScope: scope });
      expect(JSON.parse(raw).ok).toBe(true);
      expect(raw.length).toBeLessThan(40000);
    });

    it('exports the complete scoped original even though context retrieval returns only one page', async () => {
      const payload = 'row,value\n' + 'a,b\n'.repeat(20000);
      const hash = await stashOutput(payload, { scope: first, toolName: 'export_data' });
      const page = JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash }, { outputScope: first }));
      expect(page.complete).toBe(false);
      const outFile = path.join(tmpDir, 'scoped-export.csv');
      const result = JSON.parse(await executeSelfTool('fauna_write_offloaded', { hash, path: outFile }, { outputScope: first }));
      expect(result.ok).toBe(true);
      expect(fs.readFileSync(outFile, 'utf8')).toBe(payload);
      const denied = JSON.parse(await executeSelfTool('fauna_write_offloaded', {
        hash, path: path.join(tmpDir, 'foreign-export.csv'),
      }, { outputScope: { ...first, projectId: 'foreign-project' } }));
      expect(denied.ok).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, 'foreign-export.csv'))).toBe(false);
    });

    it('continues searches across result limits and resumed runs without duplicates or query/scope confusion', async () => {
      await stashOutput('needle\n'.repeat(12), { scope: first });
      let cursor;
      const positions = [];
      do {
        const result = await cache.searchOutputs('needle', { scope: { ...first, runId: `resumed-${positions.length}` }, cursor, limit: 5 });
        positions.push(...result.hits.map(hit => hit.matchOffset));
        if (result.nextCursor) {
          await expect(cache.searchOutputs('other', { scope: first, cursor: result.nextCursor })).rejects.toThrow(/cursor/);
          await expect(cache.searchOutputs('needle', { scope: { ...first, projectId: 'foreign' }, cursor: result.nextCursor })).rejects.toThrow(/cursor/);
        }
        cursor = result.nextCursor;
        if (!result.complete) expect(cursor).toBeTruthy();
      } while (cursor);
      expect(positions).toEqual(Array.from({ length: 12 }, (_, i) => i * 7));
      expect(new Set(positions).size).toBe(12);
    });

    it('exposes a byte-budget continuation rather than claiming no match in a large output', async () => {
      await stashOutput('x'.repeat(9 * 1024 * 1024) + '\nTAIL-ONLY-NEEDLE', { scope: first });
      const page = await cache.searchOutputs('TAIL-ONLY-NEEDLE', { scope: first });
      expect(page).toMatchObject({ complete: false, reason: 'byte-budget', hits: [] });
      expect(page.scannedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
      const tail = await cache.searchOutputs('TAIL-ONLY-NEEDLE', { scope: first, cursor: page.nextCursor });
      expect(tail.complete).toBe(true);
      expect(tail.hits).toHaveLength(1);
    });

    it('cancels worker searches and rejects invalid search inputs explicitly', async () => {
      await stashOutput('x'.repeat(100000), { scope: first });
      const controller = new AbortController();
      const pending = cache.searchOutputs('absent', { scope: first, signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toThrow(/cancelled/);
      await expect(cache.searchOutputs('', { scope: first })).rejects.toThrow(/query/);
      await expect(cache.searchOutputs('x'.repeat(257), { scope: first })).rejects.toThrow(/query/);
      await expect(cache.searchOutputs('x', { scope: first, visibility: 'global' })).rejects.toThrow(/scope/);
      expect((await cache.searchOutputs('absent', { scope: first })).complete).toBe(true);
    });

    it.runIf(process.platform === 'darwin')('runs saved-output search from an ASAR archive in Electron', async () => {
      const { createPackage } = await import('@electron/asar');
      const { default: electron } = await import('electron');
      const source = path.join(tmpDir, 'asar-source');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'package.json'), '{"type":"module"}');
      for (const name of ['tool-output-cache.js', 'tool-output-scope.js', 'tool-output-search-worker.js']) {
        fs.copyFileSync(path.join(process.cwd(), 'server', 'lib', name), path.join(source, name));
      }
      const archive = path.join(tmpDir, 'fixture.asar');
      await createPackage(source, archive);
      const entry = path.join(tmpDir, 'probe.cjs');
      fs.writeFileSync(entry, `
        (async () => {
          const cache = await import(${JSON.stringify(pathToFileURL(path.join(archive, 'tool-output-cache.js')).href)});
          const scope = { projectId: 'electron', conversationId: 'conversation', runId: 'run' };
          await cache.stashOutput('ELECTRON-ASAR-MARKER', { scope });
          const found = await cache.searchOutputs('ELECTRON-ASAR-MARKER', { scope });
          if (found.hits.length !== 1 || !found.complete) throw new Error('Packaged worker lost the match');
          await cache._internal.cleanup;
          console.log('PACKAGED-SEARCH-PASSED');
        })().catch(error => { console.error(error); process.exitCode = 1; });
      `);
      const { stdout } = await promisify(execFile)(electron, [entry], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: tmpDir, USERPROFILE: tmpDir }, timeout: 15000,
      });
      expect(stdout).toContain('PACKAGED-SEARCH-PASSED');
    });
  });

  it('labels whole results and EOF correctly and keeps worst-case escaped pages below the chat cap', async () => {
    const hash = await stashOutput('\0'.repeat(9000));
    const raw = await executeSelfTool('fauna_retrieve_output', { hash });
    expect(raw.length).toBeLessThan(40000);
    expect(JSON.parse(raw)).toMatchObject({
      ok: true, complete: false, hasMore: true, offset: 0, endOffset: 4096, nextOffset: 4096, totalBytes: 9000,
    });
    expect(JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash, offset: 9000 }))).toMatchObject({
      ok: true, content: '', complete: false, hasMore: false, nextOffset: null,
    });
    const small = await stashOutput('whole original');
    expect(JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash: small }))).toMatchObject({
      ok: true, content: 'whole original', complete: true, hasMore: false, nextOffset: null,
    });
  });

  it('rejects malformed ranges, non-boundary offsets, and unknown hashes explicitly', async () => {
    const hash = await stashOutput('\ud83d\ude00 original');
    for (const range of [{ offset: -1 }, { offset: 0.5 }, { offset: 9999 }, { offset: 1 },
      { limit: 0 }, { limit: 3 }, { limit: 4097 }, { limit: 4.5 }]) {
      const result = JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash, ...range }));
      expect(result.ok, JSON.stringify(range)).toBe(false);
      expect(result.error).toBeTruthy();
    }
    expect(JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash: '../escape' })).ok).toBe(false);
    expect(JSON.parse(await executeSelfTool('fauna_retrieve_output', { hash: 'deadbeefcafe' }))).toMatchObject({
      ok: false, error: expect.stringMatching(/No offloaded output found/),
    });
  });

  it('closes file handles after successful reads and range errors', async () => {
    const hash = await stashOutput('handle lifetime');
    const open = fsp.open.bind(fsp);
    const close = [];
    vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      close.push(vi.spyOn(handle, 'close'));
      return handle;
    });
    await cache.retrieveOutputPage(hash);
    await expect(cache.retrieveOutputPage(hash, { offset: 9999 })).rejects.toThrow(/offset exceeds/);
    expect(close).toHaveLength(2);
    for (const spy of close) expect(spy).toHaveBeenCalledOnce();
  });
});
