import fs from 'node:fs';
import path from 'node:path';
import { gitDirectories } from './source-control-providers.js';

const watchers = new Map();
const ignored = new Set(['node_modules', '.cache', '.next', '.venv', 'dist', 'vendor']);

export function watchGitRepositories(roots, notify) {
  const releases = [];
  try {
    for (const root of new Set(roots)) {
      let entry = watchers.get(root);
      if (!entry) {
        entry = { listeners: new Set(), handles: [], timer: null };
        const emit = event => {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => { for (const listener of entry.listeners) listener(event); }, 200);
        };
        const { directory, common } = gitDirectories(root);
        try {
          for (const folder of new Set([root, directory, common])) {
            const metadata = folder !== root;
            const handle = fs.watch(folder, { recursive: true }, (_event, file) => {
              const parts = String(file || '').split(/[\\/]/);
              if (metadata ? parts.some(part => part === 'objects' || part === 'logs' || part.endsWith('.lock'))
                : parts.some(part => part === '.git' || ignored.has(part))) return;
              emit({ type: 'change' });
            });
            handle.on('error', error => emit({ type: 'watch-error', message: error.message }));
            entry.handles.push(handle);
          }
        } catch (error) { for (const handle of entry.handles) handle.close(); throw error; }
        watchers.set(root, entry);
      }
      entry.listeners.add(notify);
      releases.push(() => {
        entry.listeners.delete(notify);
        if (!entry.listeners.size) {
          clearTimeout(entry.timer);
          for (const handle of entry.handles) handle.close();
          watchers.delete(root);
        }
      });
    }
  } catch (error) { for (const release of releases) release(); throw error; }
  return () => { for (const release of releases) release(); };
}
