import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FaunaBrowserManager } from '../server/browser/browser-manager.js';

const temporaryDirectories = [];

afterEach(() => {
  temporaryDirectories.splice(0).forEach(directory => fs.rmSync(directory, { recursive: true, force: true }));
});

describe('FaunaBrowserManager lifecycle', () => {
  it('uses a Fauna-owned profile instead of a personal browser profile', () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-browser-manager-'));
    temporaryDirectories.push(stateDir);
    const manager = new FaunaBrowserManager({ stateDir });
    expect(manager.profileDir).toBe(path.join(stateDir, 'profile'));
    expect(fs.existsSync(manager.profileDir)).toBe(true);
    expect(manager.profileDir).not.toContain('Microsoft Edge');
  });

  it('closes owned context and browser and clears tab state', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-browser-manager-'));
    temporaryDirectories.push(stateDir);
    const manager = new FaunaBrowserManager({ stateDir });
    const context = { close: vi.fn(async () => {}) };
    const browser = { close: vi.fn(async () => {}) };
    manager.context = context;
    manager.browser = browser;
    manager.page = {};
    manager.tabs.set(1, { id: 1 });
    manager.tabPages.set(1, {});

    await manager.close();

    expect(context.close).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(manager.browser).toBeNull();
    expect(manager.tabs.size).toBe(0);
    expect(manager.tabPages.size).toBe(0);
  });
});