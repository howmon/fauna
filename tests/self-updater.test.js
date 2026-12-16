// Tests for lib/self-updater.js — covers the pure logic (parsing,
// state-machine transitions, path derivation). The network + spawn
// orchestration tests use real temporary files with fake network/process
// boundaries; no installed app, keychain, or release service is touched.

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn, execSync } from 'child_process';
import {
  parseGithubRepo,
  findAppBundlePath,
  compareVersions,
  selectReleaseAsset,
  selectLatestRelease,
  createSelfUpdater,
  nextUpdateState,
  INITIAL_STATE,
} from '../lib/self-updater.js';

vi.mock('child_process', () => ({ spawn: vi.fn(), execSync: vi.fn() }));

describe.runIf(process.platform === 'darwin')('macOS update orchestration', () => {
  let root, installedApp, userData;
  const bytes = Buffer.from('original synthetic installer fixture');
  const publisher = 'TESTTEAM01';

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-mac-update-'));
    installedApp = path.join(root, "installed $ app's", 'Fauna.app');
    userData = path.join(root, 'user-data');
    fs.mkdirSync(installedApp, { recursive: true });
    fs.writeFileSync(path.join(installedApp, 'original.txt'), 'original installed app');
    vi.mocked(execSync).mockReturnValue('/usr/bin/npm\n');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function updater({
    rejectSignature = false,
    stagedTeam = publisher,
    bundleId = 'com.fauna.app',
    designatedTeam = stagedTeam,
    designatedBundleId = bundleId,
  } = {}) {
    const app = {
      getPath: () => userData, getVersion: () => '2.2.5',
      getAppPath: () => path.join(installedApp, 'Contents', 'Resources', 'app.asar'),
      quit: vi.fn(),
    };
    vi.stubGlobal('fetch', vi.fn(async url => {
      if (String(url).includes('/commits/main')) return new Response(JSON.stringify({ sha: 'b'.repeat(40) }));
      if (String(url).includes('/releases?')) return new Response(JSON.stringify([{
        tag_name: 'v2.2.6', assets: [{
          name: process.arch === 'arm64' ? 'Fauna-2.2.6-arm64.dmg' : 'Fauna-2.2.6.dmg',
          browser_download_url: 'https://github.com/howmon/fauna/releases/download/v2.2.6/fixture.dmg',
          digest: 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex'),
        }],
      }]));
      return new Response(bytes);
    }));
    vi.mocked(spawn).mockImplementation((command, args, opts = {}) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.unref = vi.fn();
      queueMicrotask(() => {
        if (command === 'unzip') fs.mkdirSync(path.join(userData, 'self-update', 'fauna-main'), { recursive: true });
        if (args.includes('electron-builder')) fs.mkdirSync(path.join(opts.cwd, 'dist',
          process.arch === 'arm64' ? 'mac-arm64' : 'mac', 'Fauna.app'), { recursive: true });
        if (command === '/usr/bin/hdiutil' && args[0] === 'attach') {
          fs.mkdirSync(path.join(args[args.indexOf('-mountpoint') + 1], 'Fauna.app'), { recursive: true });
        }
        if (command === '/usr/bin/ditto') fs.cpSync(args[0], args[1], { recursive: true });
        if (command === '/usr/libexec/PlistBuddy') child.stdout.emit('data', Buffer.from(bundleId + '\n'));
        if (command === '/usr/bin/codesign' && args[0] === '-dv') {
          child.stderr.emit('data', Buffer.from('TeamIdentifier=' + (args.at(-1) === installedApp ? 'not set' : stagedTeam) + '\n'));
        }
        if (command === '/usr/bin/codesign' && args[0] === '-dr') {
          child.stderr.emit('data', Buffer.from(`designated => identifier "${designatedBundleId}" and anchor apple generic and certificate leaf[subject.OU] = "${designatedTeam}"\n`));
        }
        const failed = rejectSignature && command === '/usr/bin/codesign' && args[0] === '--verify';
        if (failed) child.stderr.emit('data', Buffer.from('signature rejected'));
        child.emit('close', failed ? 1 : 0);
      });
      return child;
    });
    return createSelfUpdater({
      app, log: () => {}, packageJson: {
        version: '2.2.5', repository: { url: 'https://github.com/howmon/fauna.git' },
        // electron-builder removes the build field from packaged metadata.
        updateBundleId: 'com.fauna.app', updateSigningTeamId: publisher,
      },
    });
  }

  it('refuses macOS Beta replacement rather than changing the TCC code identity', async () => {
    vi.stubEnv('CSC_LINK', 'synthetic certificate input that must not be forwarded');
    vi.stubEnv('CSC_KEY_PASSWORD', 'synthetic signing input');
    const update = updater();
    update.setChannel('beta');
    await update.checkForUpdates();
    const result = await update.installUpdate();
    expect(result.phase).toBe('error');
    expect(result.error).toContain('Beta auto-updates are disabled on macOS');
    expect(result.error).toContain('code-signing identity');
    expect(vi.mocked(spawn).mock.calls.some(([, args]) => args.includes('electron-builder'))).toBe(false);
    expect(vi.mocked(spawn).mock.calls.some(([, , opts]) => opts?.detached)).toBe(false);
    expect(fs.existsSync(path.join(userData, 'self-update', 'installed.json'))).toBe(false);
    expect(fs.readFileSync(path.join(installedApp, 'original.txt'), 'utf8')).toBe('original installed app');
  });

  it.each([
    { rejectSignature: true, error: 'signature rejected' },
    { bundleId: 'com.wrong.app', error: 'bundle identifier' },
  ])('does not replace the app or record a commit when local bundle verification fails: $error', async ({ error, ...options }) => {
    const update = updater(options);
    await update.checkForUpdates();
    const result = await update.installUpdate();
    expect(result.phase).toBe('error');
    expect(result.error).toContain(error);
    expect(vi.mocked(spawn).mock.calls.some(([, , opts]) => opts?.detached)).toBe(false);
    expect(fs.existsSync(path.join(userData, 'self-update', 'installed.json'))).toBe(false);
    expect(fs.readFileSync(path.join(installedApp, 'original.txt'), 'utf8')).toBe('original installed app');
  });

  it.each([true, false])('runs the generated replacement transaction only against fixtures, successful copy: %s', async success => {
    const update = updater();
    await update.checkForUpdates();
    await update.installUpdate();
    const builtApp = path.join(userData, 'self-update', 'Fauna.app');
    if (success) fs.writeFileSync(path.join(builtApp, 'new.txt'), 'updated app fixture');
    else fs.rmSync(builtApp, { recursive: true });
    const scriptPath = path.join(userData, 'self-update', 'install-stable-mac.sh');
    const { execFileSync } = await vi.importActual('child_process');
    execFileSync('/bin/zsh', ['-n', scriptPath], { stdio: 'pipe' });
    // Exercise the real copy/rollback transaction, never the app launcher.
    let controlledScript = fs.readFileSync(scriptPath, 'utf8')
      .replace(/^sleep 2$/m, ':')
      .replace(/^\s*if open .*; then$/m, '  if true; then')
      .replace(/^\s*open .*$/gm, '  :');
    if (!success) controlledScript = controlledScript.replace(/^if \/usr\/bin\/ditto .*; then$/m, 'if false; then');
    const controlledPath = scriptPath + '.fixture';
    fs.writeFileSync(controlledPath, controlledScript);
    const run = () => execFileSync('/bin/zsh', ['-f', controlledPath], { stdio: 'pipe' });
    if (success) run();
    else expect(run).toThrow();
    if (!success) expect(fs.readFileSync(scriptPath + '.log', 'utf8')).toContain('restoring the previous app');
    expect(fs.existsSync(path.join(installedApp, 'original.txt'))).toBe(!success);
    expect(fs.existsSync(path.join(installedApp, 'new.txt'))).toBe(success);
    expect(fs.existsSync(installedApp + '.update-backup')).toBe(false);
  });

  it.each([
    { designatedTeam: 'OTHERTEAM1' },
    { designatedBundleId: 'com.wrong.app' },
  ])('rejects a Stable app with a mismatched designated requirement: %j', async options => {
    const update = updater(options);
    await update.checkForUpdates();
    const result = await update.installUpdate();
    expect(result.phase).toBe('error');
    expect(result.error).toContain('designated requirement');
    expect(vi.mocked(spawn).mock.calls.some(([, , opts]) => opts?.detached)).toBe(false);
  });

  it.each([publisher, 'OTHERTEAM1'])('verifies the pinned Stable publisher when the installed Beta app is ad-hoc signed: %s', async stagedTeam => {
    const update = updater({ stagedTeam });
    await update.checkForUpdates();
    const result = await update.installUpdate();
    expect(result.phase).toBe(stagedTeam === publisher ? 'complete' : 'error');
    if (stagedTeam !== publisher) expect(result.error).toContain('expected publisher');
    expect(vi.mocked(spawn).mock.calls.some(([, args]) => args.includes('electron-builder'))).toBe(false);
    expect(vi.mocked(spawn).mock.calls.some(([, , opts]) => opts?.detached)).toBe(stagedTeam === publisher);
  });
});

describe('update channels', () => {
  it('defaults to stable, persists beta, and shares one updater per app', () => {
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'fauna-updater-'));
    const app = {
      getPath: name => name === 'userData' ? userData : userData,
      getVersion: () => '2.0.6',
      getAppPath: () => '/Applications/Fauna.app/Contents/Resources/app.asar',
    };
    const packageJson = {
      version: '2.0.6',
      repository: { url: 'https://github.com/howmon/fauna.git' },
      build: { productName: 'Fauna', appId: 'com.fauna.app' },
    };

    try {
      const first = createSelfUpdater({ app, packageJson });
      expect(first.getChannel()).toBe('stable');
      first.setChannel('beta');
      expect(first.getChannel()).toBe('beta');

      const second = createSelfUpdater({ app, packageJson });
      expect(second).toBe(first);
      expect(JSON.parse(fs.readFileSync(path.join(userData, 'self-update', 'preferences.json'), 'utf8')).channel).toBe('beta');
    } finally {
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});

describe('stable release selection', () => {
  const assets = [
    { name: 'Fauna-2.0.6-arm64.dmg' },
    { name: 'Fauna-2.0.6.dmg' },
    { name: 'Fauna.Setup.2.0.6.exe' },
    { name: 'FaunaMCP-2.0.6-arm64.dmg' },
  ];

  it('compares release versions numerically', () => {
    expect(compareVersions('2.0.10', '2.0.9')).toBe(1);
    expect(compareVersions('v2.0.6', '2.0.6')).toBe(0);
    expect(compareVersions('2.0.5', '2.0.6')).toBe(-1);
  });

  it('selects the Fauna artifact for the current mac architecture', () => {
    expect(selectReleaseAsset(assets, { platform: 'darwin', arch: 'arm64' })?.name).toBe('Fauna-2.0.6-arm64.dmg');
    expect(selectReleaseAsset(assets, { platform: 'darwin', arch: 'x64' })?.name).toBe('Fauna-2.0.6.dmg');
  });

  it('does not select a FaunaMCP artifact', () => {
    expect(selectReleaseAsset([assets[3]], { platform: 'darwin', arch: 'arm64' })).toBeNull();
  });

  it('selects the highest compatible stable release instead of trusting API order', () => {
    const releases = [
      { tag_name: 'v2.0.5', draft: false, prerelease: false, assets },
      { tag_name: 'v2.1.0-beta.1', draft: false, prerelease: true, assets },
      { tag_name: 'v2.0.7', draft: true, prerelease: false, assets },
      { tag_name: 'v2.0.6', draft: false, prerelease: false, assets },
    ];
    expect(selectLatestRelease(releases, { platform: 'darwin', arch: 'arm64' })?.tag_name).toBe('v2.0.6');
  });
});

describe('parseGithubRepo', () => {
  it('parses git+https URLs', () => {
    expect(parseGithubRepo('git+https://github.com/howmon/fauna.git')).toEqual({ owner: 'howmon', repo: 'fauna' });
  });
  it('parses bare https URLs', () => {
    expect(parseGithubRepo('https://github.com/howmon/fauna.git')).toEqual({ owner: 'howmon', repo: 'fauna' });
  });
  it('parses https without .git suffix', () => {
    expect(parseGithubRepo('https://github.com/howmon/fauna')).toEqual({ owner: 'howmon', repo: 'fauna' });
  });
  it('parses git@github.com SSH URLs', () => {
    expect(parseGithubRepo('git@github.com:howmon/fauna.git')).toEqual({ owner: 'howmon', repo: 'fauna' });
  });
  it('tolerates trailing slash / path / query', () => {
    expect(parseGithubRepo('https://github.com/howmon/fauna/')).toEqual({ owner: 'howmon', repo: 'fauna' });
    expect(parseGithubRepo('https://github.com/howmon/fauna#readme')).toEqual({ owner: 'howmon', repo: 'fauna' });
  });
  it('returns null for non-github URLs', () => {
    expect(parseGithubRepo('https://gitlab.com/owner/repo.git')).toBeNull();
    expect(parseGithubRepo('https://bitbucket.org/owner/repo')).toBeNull();
  });
  it('returns null for empty / invalid input', () => {
    expect(parseGithubRepo('')).toBeNull();
    expect(parseGithubRepo(null)).toBeNull();
    expect(parseGithubRepo(undefined)).toBeNull();
    expect(parseGithubRepo(42)).toBeNull();
  });
});

describe('findAppBundlePath', () => {
  it('returns the .app dir when given a path inside it', () => {
    expect(findAppBundlePath('/Applications/Fauna.app/Contents/Resources/app.asar')).toBe('/Applications/Fauna.app');
    expect(findAppBundlePath('/Applications/Fauna.app/Contents/MacOS/Fauna')).toBe('/Applications/Fauna.app');
  });
  it('returns the .app dir when given the .app itself', () => {
    expect(findAppBundlePath('/Applications/Fauna.app')).toBe('/Applications/Fauna.app');
  });
  it('handles user-installed paths (not /Applications)', () => {
    expect(findAppBundlePath('/Users/me/Downloads/Fauna.app/Contents/Resources/app.asar')).toBe('/Users/me/Downloads/Fauna.app');
  });
  it('returns null when not inside any .app', () => {
    expect(findAppBundlePath('/Users/me/dev/fauna/main.js')).toBeNull();
    expect(findAppBundlePath('/tmp')).toBeNull();
  });
  it('returns null on bad input', () => {
    expect(findAppBundlePath('')).toBeNull();
    expect(findAppBundlePath(null)).toBeNull();
  });
});

describe('nextUpdateState — state machine', () => {
  it('check_start sets checking + clears error', () => {
    const prev = { ...INITIAL_STATE, error: 'something old' };
    const next = nextUpdateState(prev, { type: 'check_start' });
    expect(next.checking).toBe(true);
    expect(next.error).toBeNull();
    expect(next.phase).toBe('checking');
  });

  it('check_result with NEW sha sets updateAvailable + records latestSha', () => {
    const prev = { ...INITIAL_STATE, currentSha: 'abc123' };
    const next = nextUpdateState(prev, { type: 'check_result', latestSha: 'def456' });
    expect(next.updateAvailable).toBe(true);
    expect(next.latestSha).toBe('def456');
    expect(next.phase).toBe('available');
    expect(next.message).toContain('def456'.slice(0, 7));
  });

  it('check_result with MATCHING sha leaves updateAvailable=false', () => {
    const prev = { ...INITIAL_STATE, currentSha: 'abc123' };
    const next = nextUpdateState(prev, { type: 'check_result', latestSha: 'abc123' });
    expect(next.updateAvailable).toBe(false);
    expect(next.phase).toBe('current');
    expect(next.message).toMatch(/up to date/i);
  });

  it('check_result with null sha leaves updateAvailable=false (no claim of update)', () => {
    const prev = { ...INITIAL_STATE, currentSha: 'abc123' };
    const next = nextUpdateState(prev, { type: 'check_result', latestSha: null });
    expect(next.updateAvailable).toBe(false);
  });

  it('check_error stamps the error + clears checking', () => {
    const prev = { ...INITIAL_STATE, checking: true };
    const next = nextUpdateState(prev, { type: 'check_error', message: 'HTTP 503' });
    expect(next.checking).toBe(false);
    expect(next.error).toBe('HTTP 503');
    expect(next.phase).toBe('error');
    expect(next.message).toContain('HTTP 503');
  });

  it('install_start clears logs + sets running', () => {
    const prev = { ...INITIAL_STATE, logs: [{ ts: 1, message: 'stale' }] };
    const next = nextUpdateState(prev, { type: 'install_start' });
    expect(next.running).toBe(true);
    expect(next.logs).toEqual([]);
    expect(next.phase).toBe('starting');
  });

  it('install_log appends + trims to 160 entries', () => {
    let state = nextUpdateState(INITIAL_STATE, { type: 'install_start' });
    for (let i = 0; i < 200; i++) {
      state = nextUpdateState(state, { type: 'install_log', message: `line ${i}`, phase: 'download' });
    }
    expect(state.logs.length).toBe(160);
    // Oldest 40 lines should have been dropped.
    expect(state.logs[0].message).toBe('line 40');
    expect(state.logs[state.logs.length - 1].message).toBe('line 199');
    expect(state.phase).toBe('download');
  });

  it('install_complete clears running + updates currentSha', () => {
    const prev = nextUpdateState(INITIAL_STATE, { type: 'install_start' });
    const next = nextUpdateState(prev, { type: 'install_complete', installedSha: 'fedcba' });
    expect(next.running).toBe(false);
    expect(next.phase).toBe('complete');
    expect(next.currentSha).toBe('fedcba');
    expect(next.updateAvailable).toBe(false);
  });

  it('install_error clears running + records error', () => {
    const prev = nextUpdateState(INITIAL_STATE, { type: 'install_start' });
    const next = nextUpdateState(prev, { type: 'install_error', message: 'npm install failed' });
    expect(next.running).toBe(false);
    expect(next.phase).toBe('error');
    expect(next.error).toBe('npm install failed');
  });

  it('unknown events are no-ops (defensive)', () => {
    const prev = { ...INITIAL_STATE, message: 'unchanged' };
    const next = nextUpdateState(prev, { type: 'nonsense' });
    expect(next).toEqual(prev);
  });
});

describe('INITIAL_STATE', () => {
  it('is a sane idle state', () => {
    expect(INITIAL_STATE.checking).toBe(false);
    expect(INITIAL_STATE.running).toBe(false);
    expect(INITIAL_STATE.updateAvailable).toBe(false);
    expect(INITIAL_STATE.phase).toBe('idle');
    expect(INITIAL_STATE.logs).toEqual([]);
  });
  it('is frozen so callers can\'t mutate the shared instance', () => {
    expect(Object.isFrozen(INITIAL_STATE)).toBe(true);
  });
});
