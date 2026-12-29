import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';

it.skipIf(!fs.existsSync(chromium.executablePath()))('highlights only the bridge target without intercepting input or tinting snapshots', async () => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<body style="margin:0;background:white"><input style="position:fixed;left:0;top:0"></body>');
  });
  const sockets = new WebSocketServer({ server });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-bridge-'));
  let context;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const host = `127.0.0.1:${server.address().port}`;
    fs.cpSync('browser-extension', dir, { recursive: true });
    const worker = path.join(dir, 'background.js');
    fs.writeFileSync(worker, fs.readFileSync(worker, 'utf8').replaceAll('localhost:3737', host));
    const connection = once(sockets, 'connection');
    context = await chromium.launchPersistentContext('', {
      executablePath: chromium.executablePath(), headless: true, viewport: { width: 640, height: 480 },
      args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
    });
    const [socket] = await connection;
    let id = 0;
    async function command(action, tabId) {
      socket.send(JSON.stringify({ id: ++id, action, tabId, type: 'cmd' }));
      for (;;) {
        const [data] = await once(socket, 'message');
        const result = JSON.parse(data);
        if (result.type === 'result' && result.id === id) return result;
      }
    }
    const first = context.pages()[0];
    await first.goto(`http://${host}/first`);
    const second = await context.newPage();
    await second.goto(`http://${host}/second`);
    const tabs = (await command('tab:list')).tabs;
    const overlay = 'html > div[aria-hidden="true"]';
    expect(await first.locator(overlay).count()).toBe(0);
    for (const page of [first, second]) {
      const tab = tabs.find(t => t.url === page.url());
      expect((await command('extract', tab.id)).ok).toBe(true);
      await page.locator(overlay).waitFor();
    }
    await first.locator(overlay).waitFor({ state: 'detached' });
    await second.mouse.click(4, 5);
    await second.keyboard.type('hello');
    expect(await second.inputValue('input')).toBe('hello');
    const pixel = async (bytes, left) => [...await sharp(bytes).extract({ left, top: 240, width: 1, height: 1 }).removeAlpha().raw().toBuffer()];
    const screen = await second.screenshot();
    expect((await pixel(screen, 0))[0]).toBeLessThan(230);
    expect(await pixel(screen, 320)).toEqual([255, 255, 255]);
    const snapshot = await command('snapshot', tabs.find(t => t.url === second.url()).id);
    expect((await pixel(Buffer.from(snapshot.base64, 'base64'), 0))[0]).toBeGreaterThan(245);
    await second.locator(overlay).waitFor();
    await command('task:end');
    await second.locator(overlay).waitFor({ state: 'detached' });
    await command('extract', tabs.find(t => t.url === second.url()).id);
    await second.reload();
    await second.locator(overlay).waitFor();
    await second.emulateMedia({ reducedMotion: 'reduce' });
    expect(await second.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true);
    const edge = () => second.screenshot({ clip: { x: 0, y: 100, width: 32, height: 300 } });
    const still = await edge();
    expect((await pixel(still, 0))[0]).toBeLessThan(230);
    await second.waitForTimeout(300);
    expect((await edge()).equals(still)).toBe(true);
    await second.locator(overlay).waitFor({ state: 'detached', timeout: 6000 });
  } finally {
    await context?.close();
    sockets.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
