import fs from 'node:fs';
import path from 'node:path';

const providers = new Map();

export function identifyGitRemote(value) {
  const raw = String(value || '').trim();
  const unidentified = { provider: 'git', label: 'Unrecognized Git remote', host: null, repository: null, url: null, webUrl: null,
    error: 'The configured Git remote URL could not be identified.' };
  if (!raw) return unidentified;
  let url;
  const scp = !/^[A-Za-z]:[\\/]/.test(raw) && raw.match(/^(?:[^/@:\s]+@)?([^/:\s]+):(.+)$/);
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : scp ? 'ssh://' + scp[1] + '/' + scp[2] : 'file://' + path.resolve(raw));
  } catch (error) {
    if (error.code !== 'ERR_INVALID_URL') throw error;
    return unidentified;
  }
  url.username = ''; url.password = ''; url.search = ''; url.hash = '';
  const host = url.hostname.toLowerCase(), repository = url.pathname.replace(/^\/|\/$/g, '').replace(/\.git$/i, '');
  const result = { provider: 'git', label: host || 'Local Git', host: host || null, repository, url: url.href, webUrl: null };
  if (url.protocol === 'file:') return { ...result, provider: 'local', label: 'Local Git', host: null, repository: path.basename(repository) };
  if (host === 'github.com') return { ...result, provider: 'github', label: 'GitHub', webUrl: 'https://github.com/' + repository };
  if (host === 'gitlab.com') return { ...result, provider: 'gitlab', label: 'GitLab', webUrl: 'https://gitlab.com/' + repository };
  if (host === 'bitbucket.org') return { ...result, provider: 'bitbucket', label: 'Bitbucket', webUrl: 'https://bitbucket.org/' + repository };
  if (host === 'ssh.dev.azure.com') {
    const parts = repository.split('/');
    return { ...result, provider: 'azure-devops', label: 'Azure DevOps', webUrl: parts.length === 4 && parts[0] === 'v3'
      ? 'https://dev.azure.com/' + parts[1] + '/' + parts[2] + '/_git/' + parts[3] : null };
  }
  if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) {
    return { ...result, provider: 'azure-devops', label: 'Azure DevOps', webUrl: 'https://' + host + '/' + repository };
  }
  return result;
}

export function registerSourceControlProvider(provider) {
  if (!provider.id || typeof provider.detect !== 'function') throw new Error('A source control provider needs an id and detect function');
  if (providers.has(provider.id)) throw new Error('Source control provider already registered: ' + provider.id);
  providers.set(provider.id, provider);
  return () => providers.delete(provider.id);
}

export function sourceControlProviders() {
  return Array.from(providers.values(), ({ id, label, capabilities }) => ({ id, label, capabilities }));
}

export function detectSourceControl(folder) {
  for (const [marker, label] of [['.hg', 'Mercurial'], ['.svn', 'Subversion'], ['$tf', 'TFVC'], ['.p4config', 'Perforce']]) {
    if (!fs.existsSync(path.join(folder, '.git')) && fs.existsSync(path.join(folder, marker))) {
      const installed = Array.from(providers.values()).find(provider => provider.id !== 'git' && provider.detect(folder));
      return installed ? { providerId: installed.id, root: installed.detect(folder), capabilities: installed.capabilities }
        : { providerId: null, unsupported: label, root: folder };
    }
  }
  for (const provider of providers.values()) {
    const root = provider.detect(folder);
    if (root) return { providerId: provider.id, root, capabilities: provider.capabilities };
  }
  return null;
}

registerSourceControlProvider({
  id: 'git', label: 'Git', capabilities: ['status', 'branches', 'commit', 'diff', 'stage', 'remotes', 'history'],
  detect(folder) {
    let current = path.resolve(folder);
    while (true) {
      if (fs.existsSync(path.join(current, '.git'))) return fs.realpathSync(current);
      if (['.hg', '.svn', '$tf', '.p4config'].some(marker => fs.existsSync(path.join(current, marker)))) return null;
      if (path.dirname(current) === current) return null;
      current = path.dirname(current);
    }
  },
});

export function discoverSourceControl(folder) {
  if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) return [];
  const found = [];
  const seen = new Set();
  let scanned = 0;
  const skipped = new Set(['.git', '.hg', '.svn', '$tf', 'node_modules', '.cache', '.venv', 'dist', '.next', 'vendor']);
  function visit(current, depth) {
    if (++scanned > 200 || found.length >= 50) return;
    const detected = detectSourceControl(current);
    if (detected && !seen.has(detected.root)) {
      seen.add(detected.root);
      found.push(detected);
    }
    if (detected?.unsupported) return;
    if (depth === 2) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory() && !skipped.has(entry.name)) visit(path.join(current, entry.name), depth + 1);
    }
  }
  visit(path.resolve(folder), 0);
  return found;
}

export function gitDirectories(root) {
  const marker = path.join(root, '.git');
  const stat = fs.statSync(marker);
  const directory = stat.isDirectory() ? marker : path.resolve(root, fs.readFileSync(marker, 'utf8').replace(/^gitdir:\s*/, '').trim());
  const commonFile = path.join(directory, 'commondir');
  const common = fs.existsSync(commonFile) ? path.resolve(directory, fs.readFileSync(commonFile, 'utf8').trim()) : directory;
  return { directory: fs.realpathSync(directory), common: fs.realpathSync(common) };
}
