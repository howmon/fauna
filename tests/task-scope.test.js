import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalDirectory, createScopedScratch, pathWithinRoot, resolveTaskScope } from '../server/lib/task-scope.js';

const temporaryPaths = [];

afterEach(async () => {
  await Promise.all(temporaryPaths.splice(0).map(value => fs.rm(value, { recursive: true, force: true })));
});

async function temporaryDirectory(prefix = 'fauna-scope-') {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryPaths.push(value);
  return value;
}

describe('task scope', () => {
  it('prefers and canonicalizes an explicit directory', async () => {
    const explicit = await temporaryDirectory();
    const project = await temporaryDirectory();
    const scope = await resolveTaskScope({ explicitCwd: explicit, projectRoot: project, conversationId: 'conv-1' });
    expect(scope.root).toBe(await fs.realpath(explicit));
    expect(scope.source).toBe('explicit');
    expect(scope.writable).toBe(true);
  });

  it('rejects files and packaged asar paths before execution', async () => {
    const root = await temporaryDirectory();
    const file = path.join(root, 'file.txt');
    await fs.writeFile(file, 'x');
    await expect(canonicalDirectory(file)).rejects.toMatchObject({ code: 'scope_not_directory' });
    await expect(canonicalDirectory(path.join(root, 'app.asar'))).rejects.toMatchObject({ code: 'scope_packaged_resource' });
  });

  it('requires an explicit destination for unscoped writes', async () => {
    await expect(resolveTaskScope({ readOnly: false })).rejects.toMatchObject({ code: 'scope_selection_required' });
    const scope = await resolveTaskScope({ readOnly: true });
    expect(scope.root).toBe(await fs.realpath(os.homedir()));
  });

  it('authorizes canonical multi-root scope and scoped scratch paths', async () => {
    const first = await temporaryDirectory();
    const second = await temporaryDirectory();
    const scope = await resolveTaskScope({
      projectRoot: first,
      authorizedRoots: [second],
      conversationId: 'conv-2',
    });
    expect(scope.roots).toEqual([await fs.realpath(first), await fs.realpath(second)]);
    expect(pathWithinRoot(path.join(scope.root, 'src'), scope.root)).toBe(true);
    expect(pathWithinRoot(second, scope.root)).toBe(false);
    const scratch = await createScopedScratch(scope);
    temporaryPaths.push(scratch.root);
    expect(scratch.owner).toBe('conv-2');
  });
});
