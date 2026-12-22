import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import express from 'express';
import { Marked } from 'marked';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAgentSandboxFileRoutes } from '../server/routes/agent-sandbox-files.js';

const markdownSource = fs.readFileSync(new URL('../public/js/markdown.js', import.meta.url), 'utf8');
const artifactSource = fs.readFileSync(new URL('../public/js/artifacts.js', import.meta.url), 'utf8');
const previewSource = artifactSource.slice(
  artifactSource.indexOf('async function previewFilePath('),
  artifactSource.indexOf('// Called from code-block Preview buttons')
);
const pathCheckSource = artifactSource.slice(
  artifactSource.indexOf('function isLikelyArtifactPath('),
  artifactSource.indexOf('function fileIcon(')
);
function escHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
function markdownHarness() {
  const context = {
    marked: new Marked(), URL, escHtml, dbg() {},
    window: { faunaApp: { showFileContextMenu: vi.fn() } },
    document: { addEventListener: vi.fn() }, previewFilePath: vi.fn(),
  };
  vm.runInNewContext(markdownSource, context);
  return context;
}

describe('local Markdown file links', () => {
  it.each([
    ['/Users/example/Life%20Insight/ROADMAP.md#L1', '/Users/example/Life Insight/ROADMAP.md'],
    ['file:///Users/example/Life%20Insight/ROADMAP.md', '/Users/example/Life Insight/ROADMAP.md'],
    ['/tmp/notes.md:10:2', '/tmp/notes.md'],
    ['C:\\Work\\ROADMAP.md:10', 'C:\\Work\\ROADMAP.md'],
    ['file:///C:/Work/ROADMAP.md#L10', 'C:/Work/ROADMAP.md'],
    ['/tmp/notes%23L10', '/tmp/notes#L10'],
  ])('normalizes %s without turning it into an HTTP resource', (href, expected) => {
    const context = markdownHarness();
    expect(context.localMarkdownFilePath(href)).toBe(expected);
    const html = context.marked.parse(`[Roadmap](<${href}>)`);
    expect(html).toContain(`data-local-file-path="${escHtml(expected)}"`);
    expect(html).toContain('href="#"');
  });

  it.each(['https://example.test/a.md', '/api/read-file', '/vendor/a.js', '#section', './README.md', '//example.test/a.md', 'file://remote/share/a.md', '/tmp/%ZZ.md'])(
    'leaves external, app, relative and malformed links outside local-file routing: %s',
    href => {
      const context = markdownHarness();
      expect(context.localMarkdownFilePath(href)).toBeNull();
      expect(context.marked.parse(`[Link](<${href}>)`)).not.toContain('data-local-file-path');
    }
  );

  it('handles the shipped legacy Marked link callback as well as the token API', () => {
    const context = markdownHarness();
    let renderer;
    context.marked = { setOptions() {}, use(options) { renderer = options.renderer; } };
    vm.runInNewContext(markdownSource, context);
    expect(renderer.link('/tmp/Roadmap.md', 'Read roadmap', '<strong>Roadmap</strong>'))
      .toContain('data-local-file-path="/tmp/Roadmap.md" title="Read roadmap"><strong>Roadmap</strong>');
    expect(renderer.link('https://example.test', null, 'External')).toBe(false);
  });

  it.each(['click', 'auxclick'])('routes %s to the preview and prevents document navigation', type => {
    const context = markdownHarness();
    const event = {
      type, button: type === 'auxclick' ? 1 : 0, preventDefault: vi.fn(),
      target: { closest: () => ({ getAttribute: () => '/tmp/Life Insight/ROADMAP.md' }) },
    };
    context.openMarkdownFileLink(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(context.previewFilePath).toHaveBeenCalledExactlyOnceWith('/tmp/Life Insight/ROADMAP.md');
  });

  it('opens native file actions on right-click', () => {
    const context = markdownHarness();
    const event = {
      preventDefault: vi.fn(),
      target: { closest: () => ({ getAttribute: () => '/tmp/Life Insight/ROADMAP.md' }) },
    };
    context.showMarkdownFileContextMenu(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(context.window.faunaApp.showFileContextMenu).toHaveBeenCalledExactlyOnceWith('/tmp/Life Insight/ROADMAP.md');
  });

  it('exposes native Open, Show in Finder, and Copy Path actions', () => {
    const mainSource = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
    const preloadSource = fs.readFileSync(new URL('../main-preload.js', import.meta.url), 'utf8');
    expect(preloadSource).toContain("showFileContextMenu: (filePath) => ipcRenderer.invoke('file:show-context-menu', filePath)");
    expect(mainSource).toContain("ipcMain.handle('file:show-context-menu'");
    expect(mainSource).toContain("label: IS_MAC ? 'Show in Finder' : 'Show in Folder'");
    expect(mainSource).toContain("label: 'Copy Path'");
  });
});

describe('bounded asynchronous file previews', () => {
  let directory, server, origin, roadmapPath;
  const content = '# Roadmap\n' + '- [ ] Work item\n'.repeat(620);
  beforeAll(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-file-preview-'));
    fs.mkdirSync(path.join(directory, 'Life Insight'));
    roadmapPath = path.join(directory, 'Life Insight', 'ROADMAP.md');
    fs.writeFileSync(roadmapPath, content);
    fs.writeFileSync(path.join(directory, 'empty.md'), '');
    fs.writeFileSync(path.join(directory, 'large.md'), Buffer.alloc(1024 * 1024 + 1, 'a'));
    const app = express();
    app.use(express.json());
    registerAgentSandboxFileRoutes(app);
    app.get('/', (_req, res) => res.type('html').send('<div id="chat"></div><div id="preview"></div><div id="status"></div><button id="responsive">Check</button>'));
    server = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
  });
  async function read(body) {
    const response = await fetch(origin + '/api/read-file', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  it('reads the complete space-containing Markdown file beyond the old 500-line cutoff', async () => {
    const { status, data } = await read({ path: roadmapPath, maxBytes: 1024 * 1024 });
    expect(status).toBe(200);
    expect(data.content).toBe(content);
    expect(data.bytes).toBe(Buffer.byteLength(content));
    const legacy = await read({ path: roadmapPath, encoding: 'base64' });
    expect(Buffer.from(legacy.data.content, 'base64').toString('utf8')).toBe(content);
  });

  it('preserves empty files and rejects oversize files rather than returning truncated success', async () => {
    expect((await read({ path: path.join(directory, 'empty.md'), maxBytes: 1 })).data.content).toBe('');
    expect((await read({ path: roadmapPath, maxBytes: Buffer.byteLength(content) })).status).toBe(200);
    const oversized = await read({ path: path.join(directory, 'large.md'), maxBytes: 1024 * 1024 });
    expect(oversized.status).toBe(413);
    expect(oversized.data.error).toContain('external editor');
    expect(oversized.data).not.toHaveProperty('content');
  });

  it('reports missing files and rejects invalid read budgets', async () => {
    const missing = await read({ path: path.join(directory, 'missing.md'), maxBytes: 1024 });
    expect(missing.status).toBe(404);
    expect(missing.data.error).toContain('ENOENT');
    for (const maxBytes of [0, -1, 1.5, '100', 1024 * 1024 + 1]) {
      expect((await read({ path: roadmapPath, maxBytes })).status).toBe(400);
    }
  });

  it('opens empty previews and visibly reports read errors without running a shell', async () => {
    const context = {
      state: { currentId: 'a' },
      fetch: vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, content: '' }) }),
      AbortSignal, showToast: vi.fn(), addArtifact: vi.fn(() => 'preview-id'), openArtifact: vi.fn(),
    };
    vm.runInNewContext(pathCheckSource + previewSource, context);
    await context.previewFilePath('/tmp/empty.md');
    expect(context.fetch).toHaveBeenCalledExactlyOnceWith('/api/read-file', expect.objectContaining({
      body: JSON.stringify({ path: '/tmp/empty.md', maxBytes: 1024 * 1024 }),
    }));
    expect(context.addArtifact).toHaveBeenCalledWith(expect.objectContaining({ type: 'markdown', content: '' }));
    expect(context.openArtifact).toHaveBeenCalledWith('preview-id');
    context.fetch.mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'File unavailable' }) });
    await context.previewFilePath('/tmp/missing.md');
    expect(context.showToast).toHaveBeenCalledWith('Could not preview file: File unavailable');
    expect(context.openArtifact).toHaveBeenCalledTimes(1);
    const delayed = context.previewFilePath('/tmp/empty.md');
    context.state.currentId = 'b';
    await delayed;
    expect(context.addArtifact).toHaveBeenCalledTimes(1);
  });

  it('clicks a real local link in Chromium without leaving the app or freezing the renderer', async test => {
    const executablePath = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    ].find(candidate => fs.existsSync(candidate));
    if (!executablePath) { test.skip('No installed Chrome/Edge for file-preview verification.'); return; }
    const browser = await chromium.launch({ executablePath, headless: true });
    try {
      const page = await browser.newPage();
      const requests = [];
      page.on('request', request => requests.push({ method: request.method(), url: request.url() }));
      await page.goto(origin + '/');
      await page.addScriptTag({ path: path.join(process.cwd(), 'node_modules/marked/lib/marked.umd.js') });
      await page.addScriptTag({ content: `
        ${escHtml.toString()}
        function dbg() {}
        var state = { currentId: 'a' };
        var previewSpec, clickedAt, previewDuration;
        function addArtifact(spec) { previewSpec = spec; return 'preview'; }
        function openArtifact() {
          document.getElementById('preview').innerHTML = renderMarkdown(previewSpec.content);
          previewDuration = performance.now() - clickedAt;
        }
        function showToast(message) { document.getElementById('status').textContent = message; }
        document.getElementById('responsive').onclick = function() { this.textContent = 'Responsive'; };
        ${markdownSource}
        ${pathCheckSource}
        ${previewSource}
      ` });
      await page.evaluate(href => {
        document.getElementById('chat').innerHTML = renderMarkdown('[Roadmap](<' + href + '>)');
        clickedAt = performance.now();
      }, encodeURI(roadmapPath));
      await page.click('#chat a');
      await page.waitForFunction(() => document.querySelector('#preview h1')?.textContent === 'Roadmap');
      expect(page.url()).toBe(origin + '/');
      expect(await page.locator('#preview li').count()).toBe(620);
      const duration = await page.evaluate(() => previewDuration);
      expect(duration).toBeLessThan(1000);
      await page.click('#responsive');
      expect(await page.locator('#responsive').textContent()).toBe('Responsive');
      await page.evaluate(href => {
        document.getElementById('chat').innerHTML = renderMarkdown('[Missing](<' + href + '>)');
      }, path.join(directory, 'missing.md'));
      await page.click('#chat a');
      await page.waitForFunction(() => document.getElementById('status').textContent.includes('ENOENT'));
      expect(page.url()).toBe(origin + '/');
      expect(requests.filter(request => request.method === 'POST').every(request => request.url === origin + '/api/read-file')).toBe(true);
      expect(requests.some(request => request.url.includes('ROADMAP.md'))).toBe(false);
      console.info(`File-preview browser check: ${Buffer.byteLength(content)} bytes, 620 items, ${duration.toFixed(1)} ms, no document navigation.`);
    } finally {
      await browser.close();
    }
  }, 30000);
});
