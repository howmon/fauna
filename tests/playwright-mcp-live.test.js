import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import express from 'express';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { registerPlaywrightMcpRoutes } from '../server/routes/playwright-mcp.js';

const runLive = process.env.FAUNA_LIVE_BROWSER === '1';
let server;
let baseUrl;
let runtimeDir;
let handles;

beforeAll(async () => {
  if (!runLive) return;
  runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-playwright-live-'));
  const app = express();
  app.get('/fixture', (_req, res) => {
    res.type('html').send(`<!doctype html><title>Fauna browser fixture</title>
      <label>Email <input id="email" /></label>
      <label>Status <select id="status"><option>Open</option><option>Closed</option></select></label>
      <button id="menu" aria-haspopup="menu">Actions</button>
      <div id="popover" role="menu" hidden><button id="apply" role="menuitem">Apply</button></div>
      <output id="result">Pending</output>
      <script>
        document.querySelector('#menu').onclick = () => { document.querySelector('#popover').hidden = false; };
        document.querySelector('#apply').onclick = () => {
          document.querySelector('#result').textContent = document.querySelector('#email').value + ':' + document.querySelector('#status').value;
        };
      </script>`);
  });
  handles = registerPlaywrightMcpRoutes(app, {
    express,
    require: createRequire(import.meta.url),
    runtimeDir,
  });
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  if (!runLive) return;
  await handles.cleanup();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(runtimeDir, { recursive: true, force: true });
});

it.runIf(runLive)('drives a real scoped Playwright MCP session', async () => {
  const call = async (tool, args = {}) => {
    const response = await fetch(`${baseUrl}/api/playwright-mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'live-conversation', tool, args, deferMs: 60_000 }),
    });
    const body = await response.json();
    expect(response.status, body.error).toBe(200);
    return body;
  };

  const navigated = await call('browser_navigate', { url: `${baseUrl}/fixture` });
  expect(navigated._fauna).toMatchObject({ sessionId: 'live-conversation', mutating: true });
  const snapshot = await call('browser_snapshot');
  expect(snapshot._fauna.page).toMatchObject({ url: `${baseUrl}/fixture`, title: 'Fauna browser fixture' });
  expect(snapshot._fauna.references.length).toBeGreaterThan(0);
  expect(snapshot.content.some(item => item.type === 'text' && item.text.includes('Actions'))).toBe(true);

  await call('browser_fill_form', { fields: [
    { name: 'Email', type: 'textbox', target: '#email', value: 'person@example.com' },
    { name: 'Status', type: 'combobox', target: '#status', value: 'Closed' },
  ] });
  await call('browser_click', { element: 'Actions menu', target: '#menu' });
  const opened = await call('browser_snapshot');
  expect(opened.content.some(item => item.type === 'text' && item.text.includes('Apply'))).toBe(true);
  await call('browser_click', { element: 'Apply menu item', target: '#apply' });
  const completed = await call('browser_snapshot');
  expect(completed.content.some(item => item.type === 'text' && item.text.includes('person@example.com:Closed'))).toBe(true);
});