import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isUiChange } from '../../lib/browser-verification.js';

async function walk(root, relative, output, links, maxEntries) {
  if (output.size >= maxEntries) return false;
  const full = path.join(root, relative);
  let entries;
  try { entries = await fs.readdir(full, { withFileTypes: true }); }
  catch (_) { return false; }
  for (const entry of entries) {
    if (output.size >= maxEntries) return false;
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const rel = path.join(relative, entry.name);
    const target = path.join(root, rel);
    const stat = await fs.lstat(target);
    if (stat.isDirectory()) {
      if (!await walk(root, rel, output, links, maxEntries)) return false;
      continue;
    }
    const link = stat.isSymbolicLink() ? await fs.readlink(target).catch(() => null) : null;
    if (link) links.set(rel, path.relative(root, path.resolve(path.dirname(target), link)));
    output.set(rel, `${stat.mode}:${stat.size}:${stat.mtimeMs}:${link || ''}`);
  }
  return true;
}

export async function snapshotWorkspace(root, { maxEntries = 20_000 } = {}) {
  const entries = new Map();
  const links = new Map();
  const complete = await walk(root, '', entries, links, maxEntries);
  const digest = crypto.createHash('sha256');
  for (const [file, value] of [...entries].sort(([left], [right]) => left.localeCompare(right))) digest.update(`${file}\0${value}\n`);
  return { root, entries, links, complete, revision: digest.digest('hex') };
}

function removedPreviewAlias(before, after, changedFiles, created, journey) {
  if (!before?.complete || !after?.complete || changedFiles.length !== 1) return false;
  const [file] = changedFiles;
  const target = before.links.get(file);
  if (!target || !created.has(path.resolve(before.root, file)) || after.entries.has(file)
    || !after.entries.has(target) || after.links.has(target)) return false;
  const start = journey.startUrl || journey.url;
  if (!URL.canParse(start)) return false;
  const url = new URL(start);
  if (url.protocol === 'file:') return pathToFileURL(path.resolve(before.root, file)).href === url.href;
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && url.pathname !== '/' && `/${file.split(path.sep).map(encodeURIComponent).join('/')}`.endsWith(url.pathname);
}

// Only additions can be rolled back without rechecking existing source. A
// changed or removed baseline path permanently retires this checkpoint.
export function advanceBrowserCheckpoint(checkpoint, before, after, files, created) {
  if (!checkpoint || !before?.complete || !after?.complete || before.root !== after.root
    || checkpoint.revision !== before.revision) return null;
  const { baseline, evidence } = checkpoint;
  if (before.revision === baseline.revision && removedPreviewAlias(before, after, files, created, evidence)) {
    return { baseline: after, revision: after.revision, evidence };
  }
  if (files.some(file => baseline.entries.has(file))) return null;
  return { baseline, revision: after.revision, evidence };
}

export function observeWorkspaceEffect(before, after) {
  if (!before?.complete || !after?.complete || before?.root !== after?.root) {
    return { effect: 'unknown', changedFiles: [], reason: 'incomplete_observation' };
  }
  const files = new Set([...before.entries.keys(), ...after.entries.keys()]);
  const changedFiles = [...files].filter(file => before.entries.get(file) !== after.entries.get(file)).sort();
  return {
    effect: changedFiles.length ? 'workspace_write' : 'none',
    changedFiles,
    revisionBefore: before.revision,
    revisionAfter: after.revision,
  };
}

export function deriveValidationRequirements({ observedEffect, explicitBrowser = false } = {}) {
  const files = observedEffect?.changedFiles || [];
  const uiFiles = files.filter(file => isUiChange('', [file]));
  const executableFiles = files.filter(file => !/\.(?:md|txt|rst|adoc)$/i.test(file));
  return {
    qa: executableFiles.length ? { kind: 'qa', status: 'required', affectedFiles: executableFiles, reason: 'executable_workspace_changed' } : { kind: 'qa', status: 'not_applicable', affectedFiles: files, reason: files.length ? 'documentation_only' : 'no_workspace_change' },
    browser: explicitBrowser || uiFiles.length
      ? { kind: 'browser', status: 'required', affectedFiles: uiFiles, reason: explicitBrowser ? 'explicit_request' : 'observed_ui_change' }
      : { kind: 'browser', status: 'not_applicable', affectedFiles: [], reason: 'no_observed_ui_change' },
  };
}
