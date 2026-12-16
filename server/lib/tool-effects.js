import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const UI_EXTENSIONS = new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.jsx', '.tsx', '.vue', '.svelte']);

async function walk(root, relative, output, maxEntries) {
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
      if (!await walk(root, rel, output, maxEntries)) return false;
      continue;
    }
    const link = stat.isSymbolicLink() ? await fs.readlink(target).catch(() => null) : null;
    output.set(rel, `${stat.mode}:${stat.size}:${stat.mtimeMs}:${link || ''}`);
  }
  return true;
}

export async function snapshotWorkspace(root, { maxEntries = 20_000 } = {}) {
  const entries = new Map();
  const complete = await walk(root, '', entries, maxEntries);
  const digest = crypto.createHash('sha256');
  for (const [file, value] of [...entries].sort(([left], [right]) => left.localeCompare(right))) digest.update(`${file}\0${value}\n`);
  return { root, entries, complete, revision: digest.digest('hex') };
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
  const uiFiles = files.filter(file => UI_EXTENSIONS.has(path.extname(file).toLowerCase()));
  const executableFiles = files.filter(file => !/\.(?:md|txt|rst|adoc)$/i.test(file));
  return {
    qa: executableFiles.length ? { kind: 'qa', status: 'required', affectedFiles: executableFiles, reason: 'executable_workspace_changed' } : { kind: 'qa', status: 'not_applicable', affectedFiles: files, reason: files.length ? 'documentation_only' : 'no_workspace_change' },
    browser: explicitBrowser || uiFiles.length
      ? { kind: 'browser', status: 'required', affectedFiles: uiFiles, reason: explicitBrowser ? 'explicit_request' : 'observed_ui_change' }
      : { kind: 'browser', status: 'not_applicable', affectedFiles: [], reason: 'no_observed_ui_change' },
  };
}
