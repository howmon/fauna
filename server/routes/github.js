// ── GitHub Routes — account management + per-source git operations ────────
//
// A project can have multiple git-capable "targets":
//   • Its own rootPath (if it's a git repo) — addressed as sourceId "__root".
//   • Any local source whose `path` itself contains a `.git` directory.
//
// Each target gets its own GitHub link (account + repo + defaultBranch), so a
// project that mixes repos from different owners or accounts can commit each
// one with the right credentials.
//
// Account endpoints (global, shared across projects):
//   GET    /api/github/accounts              — list metadata
//   POST   /api/github/accounts              — add (body: { token, label? })
//   POST   /api/github/accounts/:id/test     — re-validate token
//   DELETE /api/github/accounts/:id          — remove account + token
//
// Per-project endpoints:
//   GET    /api/projects/:id/github                      — list all git targets + link state + status
//   PUT    /api/projects/:id/github/:sourceId            — set link (body: { accountId, repo, defaultBranch })
//   DELETE /api/projects/:id/github/:sourceId            — unlink
//   POST   /api/projects/:id/github/:sourceId/commit     — stage + commit (body: { message })
//   POST   /api/projects/:id/github/:sourceId/pull       — git pull
//   POST   /api/projects/:id/github/:sourceId/push       — git push
//   POST   /api/projects/:id/github/:sourceId/sync       — git pull --rebase + push
//
// SECURITY: Tokens are NEVER written to .git/config. For push/pull we set the
// URL-scoped Authorization header for the duration of the child process.
// Interactive authentication uses a temporary local Askpass broker; background
// operations cannot open authentication prompts.

import fs   from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { devNull } from 'node:os';
import { discoverSourceControl, gitDirectories, sourceControlProviders, identifyGitRemote } from '../lib/source-control-providers.js';
import { runGit as _runGit, redactGit as _redact, beginGitOperation, gitOperation, answerGitPrompt, cancelGitOperation } from '../lib/git-operations.js';
import { watchGitRepositories } from '../lib/git-watchers.js';

const ROOT_SOURCE_ID = '__root';

function _isGitRepo(cwd) {
  try {
    if (!cwd || !fs.existsSync(cwd)) return false;
    return fs.existsSync(path.join(cwd, '.git'));
  } catch (_) { return false; }
}

async function _gitStatus(cwd) {
  if (!_isGitRepo(cwd)) {
    return { isRepo: false, branch: null, ahead: 0, behind: 0, dirty: 0, files: [], rebasing: false };
  }
  const [branchR, statusR, remotesR] = await Promise.all([
    _runGit(cwd, ['branch', '--show-current']),
    // -z + NUL terminators make rename parsing unambiguous.
    _runGit(cwd, ['status', '--porcelain=v1', '--branch', '--untracked-files=all', '-z'], { GIT_OPTIONAL_LOCKS: '0' }),
    _runGit(cwd, ['remote']),
  ]);
  const branch = branchR.ok ? branchR.stdout.trim() : null;
  if (!statusR.ok) throw new Error('git status failed: ' + _redact(statusR.stderr));
  if (!remotesR.ok) throw new Error('Cannot read Git remotes: ' + _redact(remotesR.stderr));
  let ahead = 0, behind = 0, upstream = null, unborn = false;
  const files = [];
  if (statusR.ok) {
    // -z output: entries are NUL-separated. Renames split across two NULs
    // (XY old\0new). Walk the array with an index.
    const parts = statusR.stdout.split('\0').filter(Boolean);
    let i = 0;
    while (i < parts.length) {
      const entry = parts[i++];
      if (entry.startsWith('## ')) {
        upstream = entry.match(/^## .+?\.\.\.([^\s]+)/)?.[1] || null;
        unborn = /^## (?:No commits yet on|Initial commit on) /.test(entry);
        const m = entry.match(/\[(?:ahead (\d+))?(?:, )?(?:behind (\d+))?\]/);
        if (m) {
          ahead  = parseInt(m[1] || '0', 10) || 0;
          behind = parseInt(m[2] || '0', 10) || 0;
        }
        continue;
      }
      if (entry.length < 3) continue;
      const X = entry[0];
      const Y = entry[1];
      let pathPart = entry.slice(3);
      let oldPath = null;
      if (X === 'R' || X === 'C' || Y === 'R' || Y === 'C') {
        // The "from" name appears in the next NUL-segment for renames/copies.
        oldPath = parts[i++] || null;
      }
      files.push({
        path:        pathPart,
        oldPath,
        indexStatus: X,           // staged side (' ' = unstaged)
        workStatus:  Y,           // worktree side (' ' = unmodified)
        staged:      X !== ' ' && X !== '?',
        unstaged:    Y !== ' ',
        untracked:   X === '?' && Y === '?',
        conflicted:  X === 'U' || Y === 'U' || (X === 'A' && Y === 'A') || (X === 'D' && Y === 'D'),
      });
    }
  }
  // Detect an in-progress rebase so the UI can surface a Continue/Abort bar.
  const { directory } = gitDirectories(cwd);
  const rebasing = fs.existsSync(path.join(directory, 'rebase-merge')) || fs.existsSync(path.join(directory, 'rebase-apply'));
  const merging = fs.existsSync(path.join(directory, 'MERGE_HEAD'));
  const remotes = remotesR.stdout.trim().split('\n').filter(Boolean);
  const remoteDetails = await Promise.all(remotes.map(async name => {
    const remote = await _runGit(cwd, ['remote', 'get-url', name]);
    if (!remote.ok) throw new Error('Cannot read Git remote ' + name + ': ' + _redact(remote.stderr));
    return { name, ...identifyGitRemote(remote.stdout) };
  }));
  return { isRepo: true, branch, upstream, unborn, ahead, behind, dirty: files.length, files, rebasing, merging, remotes, remoteDetails };
}

async function _commitLog(cwd, range, limit = 20) {
  const r = await _runGit(cwd, ['log', '-n', String(limit), '--pretty=format:%H%x09%h%x09%an%x09%ae%x09%ad%x09%s', '--date=iso', range, '--']);
  if (!r.ok) throw new Error('git log failed: ' + _redact(r.stderr));
  return r.stdout.split('\n').filter(Boolean).map(line => {
    const [sha, short, author, email, date, ...rest] = line.split('\t');
    return { sha, short, author, email, date, subject: rest.join('\t') };
  });
}

/**
 * Enumerate ALL local folders the project knows about (rootPath + every
 * local source), tagged with whether they're git repos. Returning non-git
 * folders too lets the UI offer "Initialize git" instead of silently hiding
 * the source. Synced remote clones are resolved through the project manager.
 */
function _enumerateTargets(proj, resolveProjectSourceRoot) {
  const targets = [];
  const seen = new Set();
  const folders = (proj.rootPath ? [{ id: ROOT_SOURCE_ID, path: proj.rootPath, name: 'Project folder', type: 'local' }] : []).concat(proj.sources || []);
  for (const s of folders) {
    const folder = s.type === 'local' ? s.path
      : s.syncedAt && s.type !== 'url' && resolveProjectSourceRoot ? resolveProjectSourceRoot(proj.id, s.id).root : null;
    if (!folder) continue;
    if (!fs.existsSync(folder)) {
      if (!seen.has(folder)) targets.push({ sourceId: s.id, label: s.name || 'Project folder', cwd: folder, folder,
        kind: s.id === ROOT_SOURCE_ID ? 'root' : 'source', isGitRepo: false, providerId: null, capabilities: [],
        unavailable: true, error: 'Folder not found. Update its path in Project Configuration or Contexts.' });
      seen.add(folder);
      continue;
    }
    const root = fs.realpathSync(folder);
    const discovered = discoverSourceControl(root);
    for (const repo of discovered.length ? discovered : [{ root, providerId: null }]) {
      if (seen.has(repo.root)) continue;
      seen.add(repo.root);
      const nested = repo.root.startsWith(root + path.sep);
      targets.push({
        sourceId: nested ? s.id + '::' + Buffer.from(path.relative(root, repo.root)).toString('base64url') : s.id,
        label: (s.name || s.path || s.url || 'Repository') + (nested ? ' / ' + path.relative(root, repo.root) : ''),
        cwd: repo.root, folder: root, kind: s.id === ROOT_SOURCE_ID ? 'root' : 'source',
        providerId: repo.providerId, capabilities: repo.capabilities || [], unsupported: repo.unsupported || null,
        isGitRepo: repo.providerId === 'git',
        requiresTrust: root !== repo.root && !nested && !(proj.sourceControl?.trustedRoots || []).includes(repo.root),
      });
    }
  }
  return targets;
}

export function registerGitHubRoutes(app, deps) {
  function asyncRoute(method, route, handler) {
    app[method](route, (req, res) => {
      Promise.resolve().then(() => handler(req, res)).catch(error => {
        console.warn('[source-control] Request failed:', _redact(error.message));
        if (!res.headersSent) res.status(500).json({ error: _redact(error.message) });
      });
    });
  }
  const {
    listGitHubAccounts,
    getGitHubAccountMeta,
    addGitHubAccount,
    testGitHubAccount,
    removeGitHubAccount,
    getGitHubAccountToken,
    getProject,
    updateProject,
    resolveProjectSourceRoot,
  } = deps;
  app.use((req, _res, next) => {
    req.url = req.url.replace(/^(\/api\/projects\/[^/]+)\/source-control(?=\/|$)/, '$1/github');
    next();
  });
  app.get('/api/source-control/providers', (_req, res) => res.json({ providers: sourceControlProviders() }));
  app.get('/api/projects/:id/github/events', (req, res) => {
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const origin = req.headers.origin;
    if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    let unsubscribe, heartbeat;
    const cleanup = () => { unsubscribe?.(); clearInterval(heartbeat); };
    req.once('close', cleanup);
    try {
      const roots = _enumerateTargets(project, resolveProjectSourceRoot).filter(target => target.isGitRepo && !target.requiresTrust).map(target => target.cwd);
      unsubscribe = watchGitRepositories(roots, event => {
        res.write('event: ' + event.type + '\ndata: ' + JSON.stringify({ message: event.message ? _redact(event.message) : undefined }) + '\n\n');
      });
      res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.flushHeaders();
      res.write('event: ready\ndata: {}\n\n');
      heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20000);
    } catch (error) { cleanup(); res.status(503).json({ error: 'Live Git notifications unavailable: ' + _redact(error.message) }); }
  });

  function localUI(req) {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) return false;
    if (req.get('sec-fetch-site') === 'cross-site') return false;
    try { return !req.get('origin') || new URL(req.get('origin')).host === req.get('host'); }
    catch { return false; }
  }

  app.use('/api/projects/:id/github/:sourceId', async (req, res, next) => {
    if (req.method !== 'POST' || ['/operation/answer', '/operation/cancel', '/trust'].includes(req.path)) return next();
    try {
      const project = getProject(req.params.id);
      if (!project) return res.status(404).json({ error: 'Project not found' });
      const target = _enumerateTargets(project, resolveProjectSourceRoot).find(item => item.sourceId === req.params.sourceId);
      if (!target) return res.status(404).json({ error: 'Source not found' });
      if (target.unavailable) return res.status(409).json({ error: target.error });
      if (target.unsupported || (target.providerId && target.providerId !== 'git')) return res.status(501).json({ error: 'This source control provider is not installed: ' + (target.unsupported || target.providerId) });
      if (target.requiresTrust) return res.status(409).json({ error: 'Approve the enclosing repository before changing files outside the selected folder.', requiresTrust: true });
      const interactive = req.body?.interactive === true;
      if (interactive && !localUI(req)) return res.status(403).json({ error: 'Interactive Git authentication requires the local Fauna window.' });
      const started = await beginGitOperation(target.cwd, req.path.slice(1), interactive, () => new Promise(resolve => {
        res.once('finish', resolve);
        res.once('close', () => { if (!res.writableFinished) cancelGitOperation(target.cwd, gitOperation(target.cwd)?.id); resolve(); });
        next();
      }));
      if (!started) res.status(409).json({ error: 'Another Git operation is running for this repository.', operation: gitOperation(target.cwd) });
    } catch (error) {
      if (!res.headersSent) res.status(500).json({ error: _redact(error.message) });
      else console.warn('[source-control] Operation cleanup failed:', _redact(error.message));
    }
  });

  app.post('/api/projects/:id/github/:sourceId/trust', (req, res) => {
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const target = _enumerateTargets(project, resolveProjectSourceRoot).find(item => item.sourceId === req.params.sourceId);
    if (!target || req.body?.confirmed !== true) return res.status(400).json({ error: 'Explicit enclosing-repository approval is required.' });
    updateProject(project.id, { sourceControl: { ...project.sourceControl, trustedRoots: [...new Set([...(project.sourceControl?.trustedRoots || []), target.cwd])] } });
    res.json({ ok: true });
  });
  app.get('/api/projects/:id/github/:sourceId/operation', (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const operation = gitOperation(ctx.cwd);
    if (operation && !localUI(req)) operation.prompt = null;
    res.set('Cache-Control', 'no-store').json({ operation });
  });
  app.post('/api/projects/:id/github/:sourceId/operation/answer', (req, res) => {
    if (!localUI(req)) return res.status(403).json({ error: 'Git credentials must be entered in the local Fauna window.' });
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    if (!answerGitPrompt(ctx.cwd, req.body?.promptId, req.body?.cancel ? null : String(req.body?.password ?? ''))) return res.status(409).json({ error: 'This Git authentication prompt has expired.' });
    res.json({ ok: true });
  });
  app.post('/api/projects/:id/github/:sourceId/operation/cancel', (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    if (!cancelGitOperation(ctx.cwd, req.body?.operationId)) return res.status(409).json({ error: 'This Git operation has already finished.' });
    res.json({ ok: true });
  });

  // ── Accounts ────────────────────────────────────────────────────────────

  app.get('/api/github/accounts', (_req, res) => {
    try { res.json(listGitHubAccounts()); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  asyncRoute('post', '/api/github/accounts', async (req, res) => {
    try {
      const acct = await addGitHubAccount(req.body || {});
      res.status(201).json(acct);
    } catch (e) { res.status(400).json({ error: e.message }); }
  });

  asyncRoute('post', '/api/github/accounts/:id/test', async (req, res) => {
    try {
      const acct = await testGitHubAccount(req.params.id);
      if (!acct) return res.status(404).json({ error: 'Account not found' });
      res.json(acct);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/github/accounts/:id', (req, res) => {
    try {
      const ok = removeGitHubAccount(req.params.id);
      if (!ok) return res.status(404).json({ error: 'Account not found' });
      res.json({ ok: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ── Owner discovery + repo creation (uses the GitHub REST API) ─────────

  // List the orgs an account can publish into. The account's own user is
  // implicitly an owner (returned as { login, type:'User' }) and is always
  // appended first so the picker has a sensible default.
  asyncRoute('get', '/api/github/accounts/:id/owners', async (req, res) => {
    const acct = getGitHubAccountMeta(req.params.id);
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    const token = getGitHubAccountToken(req.params.id);
    if (!token) return res.status(400).json({ error: 'Token unavailable' });
    const owners = [{ login: acct.login, type: 'User', avatarUrl: acct.avatarUrl }];
    try {
      const r = await fetch('https://api.github.com/user/orgs?per_page=100', {
        headers: {
          'Authorization': 'Bearer ' + token,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'fauna-app',
        },
      });
      if (r.ok) {
        const orgs = await r.json();
        for (const o of (Array.isArray(orgs) ? orgs : [])) {
          owners.push({ login: o.login, type: 'Organization', avatarUrl: o.avatar_url || null });
        }
      }
      // 401/403 just means no org scope — fall through with the user only.
    } catch (e) {
      return res.status(500).json({ error: 'GitHub unreachable: ' + e.message });
    }
    res.json({ owners });
  });

  // Create a new GitHub repo under the given owner (user or org). Body:
  //   { owner?, name, description?, private?:true, autoInit?:false }
  // If `owner` is omitted or equals the account's login, the repo is created
  // under the user via POST /user/repos. Otherwise it's POST /orgs/:org/repos.
  asyncRoute('post', '/api/github/accounts/:id/repos', async (req, res) => {
    const acct = getGitHubAccountMeta(req.params.id);
    if (!acct) return res.status(404).json({ error: 'Account not found' });
    const token = getGitHubAccountToken(req.params.id);
    if (!token) return res.status(400).json({ error: 'Token unavailable' });
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Repo name is required' });
    // GitHub allows letters, digits, hyphens, underscores, periods. Reject
    // anything else up front rather than relying on the API error.
    if (!/^[A-Za-z0-9._-]+$/.test(name)) {
      return res.status(400).json({ error: 'Repo name may only contain letters, digits, "-", "_", "."' });
    }
    const owner = String(body.owner || '').trim() || acct.login;
    const isUser = owner.toLowerCase() === String(acct.login).toLowerCase();
    const url = isUser ? 'https://api.github.com/user/repos' : 'https://api.github.com/orgs/' + encodeURIComponent(owner) + '/repos';
    const payload = {
      name,
      description: String(body.description || '').slice(0, 350),
      private:     body.private !== false,                  // default to PRIVATE — safer for app-created repos
      auto_init:   body.autoInit === true,                  // off by default so we don't clobber a local repo on first push
      has_issues:  body.hasIssues !== false,
      has_wiki:    body.hasWiki !== false,
    };
    let r, data;
    try {
      r = await fetch(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'fauna-app',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      data = await r.json().catch(() => ({}));
    } catch (e) {
      return res.status(500).json({ error: 'GitHub unreachable: ' + e.message });
    }
    if (!r.ok) {
      const msg = (data && (data.message || data.errors?.[0]?.message)) || ('HTTP ' + r.status);
      return res.status(r.status === 422 ? 409 : (r.status >= 400 && r.status < 500 ? r.status : 502))
                .json({ error: msg });
    }
    res.status(201).json({
      ok: true,
      repo:          data.full_name,           // "owner/name"
      htmlUrl:       data.html_url,
      cloneUrl:      data.clone_url,
      defaultBranch: data.default_branch || null,
      private:       !!data.private,
    });
  });

  // ── Per-project: list all git targets with their link + status ──────────

  asyncRoute('get', '/api/projects/:id/github', async (req, res) => {
    try {
      const proj = getProject(req.params.id);
      if (!proj) return res.status(404).json({ error: 'Project not found' });
      const links = proj.githubIntegrations || {};
      const targets = _enumerateTargets(proj, resolveProjectSourceRoot);
      // Surface orphan links — entries that point to a source no longer
      // present — so the UI can offer to clean them up.
      const targetIds = new Set(targets.map(t => t.sourceId));
      const orphans = Object.keys(links).filter(k => !targetIds.has(k));
      const statuses = await Promise.all(targets.map(t => t.requiresTrust ? null : _gitStatus(t.cwd)));
      const enriched = targets.map((t, i) => {
        const link = links[t.sourceId] || null;
        const account = link?.accountId ? getGitHubAccountMeta(link.accountId) : null;
        const gitDir = t.isGitRepo ? gitDirectories(t.cwd).directory : null;
        const fetched = gitDir && path.join(gitDir, 'FETCH_HEAD');
        const operation = t.isGitRepo ? gitOperation(t.cwd) : null;
        if (operation && !localUI(req)) operation.prompt = null;
        return { ...t, link, account, status: statuses[i], operation,
          autoFetch: proj.sourceControl?.repositories?.[t.sourceId]?.autoFetch === true,
          lastFetched: fetched && fs.existsSync(fetched) ? fs.statSync(fetched).mtime.toISOString() : null };
      });
      res.json({
        rootPath: proj.rootPath || null,
        targets: enriched,
        orphans,
      });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PUT link / unlink for a specific source. Body: { accountId, repo, defaultBranch }
  app.put('/api/projects/:id/github/:sourceId', (req, res) => {
    try {
      const proj = getProject(req.params.id);
      if (!proj) return res.status(404).json({ error: 'Project not found' });
      const sourceId = String(req.params.sourceId || '').trim();
      if (!sourceId) return res.status(400).json({ error: 'sourceId required' });
      const targets = _enumerateTargets(proj, resolveProjectSourceRoot);
      const target = targets.find(t => t.sourceId === sourceId);
      if (!target) {
        return res.status(400).json({ error: 'Source not found (it may have been removed).' });
      }
      if (!target.isGitRepo) {
        return res.status(400).json({ error: 'Source is not a git repository — initialize it first.' });
      }
      const body = req.body || {};
      const accountId = body.accountId ? String(body.accountId).trim() : '';
      const links = { ...(proj.githubIntegrations || {}) };
      if (!accountId) {
        delete links[sourceId];
        const updated = updateProject(proj.id, { githubIntegrations: links });
        return res.json({ link: null, project: updated });
      }
      const account = getGitHubAccountMeta(accountId);
      if (!account) return res.status(400).json({ error: 'Unknown GitHub account: ' + accountId });
      const repo = String(body.repo || '').trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\.git$/i, '');
      if (!repo || !/^[^\/\s]+\/[^\/\s]+$/.test(repo)) {
        return res.status(400).json({ error: 'Repo must be in the form "owner/name".' });
      }
      links[sourceId] = {
        accountId,
        repo,
        defaultBranch: String(body.defaultBranch || '').trim() || null,
        linkedAt: new Date().toISOString(),
      };
      const updated = updateProject(proj.id, { githubIntegrations: links });
      res.json({ link: links[sourceId], project: updated });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/projects/:id/github/:sourceId', (req, res) => {
    try {
      const proj = getProject(req.params.id);
      if (!proj) return res.status(404).json({ error: 'Project not found' });
      const sourceId = String(req.params.sourceId || '').trim();
      const links = { ...(proj.githubIntegrations || {}) };
      delete links[sourceId];
      const updated = updateProject(proj.id, { githubIntegrations: links });
      res.json({ ok: true, project: updated });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Initialize a plain folder as a git repo. Body: { initialBranch?:'main' }.
  // Idempotent: returns 200 with { alreadyInitialized:true } if the folder is
  // already a repo so the UI can just re-render.
  asyncRoute('post', '/api/projects/:id/github/:sourceId/init', async (req, res) => {
    try {
      const proj = getProject(req.params.id);
      if (!proj) return res.status(404).json({ error: 'Project not found' });
      const sourceId = String(req.params.sourceId || '').trim();
      if (!sourceId) return res.status(400).json({ error: 'sourceId required' });
      const targets = _enumerateTargets(proj, resolveProjectSourceRoot);
      const target = targets.find(t => t.sourceId === sourceId);
      if (!target) return res.status(400).json({ error: 'Source not found.' });
      if (target.isGitRepo) return res.json({ ok: true, alreadyInitialized: true });
      const branch = String(req.body?.initialBranch || 'main').trim();
      if (!/^[A-Za-z0-9._\/-]+$/.test(branch)) return res.status(400).json({ error: 'Invalid branch name.' });
      const r = await _runGit(target.cwd, ['init', '-b', branch]);
      if (!r.ok) return res.status(500).json({ error: 'git init failed: ' + _redact(r.stderr || r.stdout) });
      res.json({ ok: true, alreadyInitialized: false, branch });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Linked GitHub accounts keep their existing token flow. Other providers
  // use the checkout's configured remote and credential helper.
  async function _remoteNames(cwd) {
    const result = await _runGit(cwd, ['remote']);
    if (!result.ok) throw new Error('Cannot read Git remotes: ' + _redact(result.stderr));
    return result.stdout.trim().split('\n').filter(Boolean);
  }
  const repoName = value => String(value).replace(/^git@github\.com:/i, 'https://github.com/').replace(/^https:\/\/[^/@]+@github\.com\//i, 'https://github.com/')
    .replace(/\.git\/?$/i, '').replace(/\/$/, '').toLowerCase();
  async function _resolveOpContext(req, res) {
    const local = _resolveLocalContext(req, res);
    if (!local) return null;
    const { proj, cwd } = local;
    const sourceId = String(req.params.sourceId || '').trim();
    let link = (proj.githubIntegrations || {})[sourceId], token = null;
    const branchR = await _runGit(cwd, ['branch', '--show-current']);
    if (!branchR.ok) { res.status(500).json({ error: 'Cannot read the current branch.', stderr: _redact(branchR.stderr) }); return null; }
    const branch = branchR.stdout.trim();
    const remotes = await _remoteNames(cwd);
    const remoteR = branch ? await _runGit(cwd, ['config', '--get', 'branch.' + branch + '.remote']) : null;
    const mergeR = branch ? await _runGit(cwd, ['config', '--get', 'branch.' + branch + '.merge']) : null;
    for (const result of [remoteR, mergeR]) {
      if (result && !result.ok && result.code !== 1) {
        res.status(500).json({ error: 'Cannot read branch tracking configuration.', stderr: _redact(result.stderr) }); return null;
      }
    }
    let remote = req.body?.remote || remoteR?.stdout.trim() || (remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : null);
    if (req.body?.remote && !remotes.includes(remote)) { res.status(400).json({ error: 'Choose a configured Git remote.' }); return null; }
    if (link?.accountId) {
      const cleanUrl = 'https://github.com/' + link.repo + '.git';
      const urls = await Promise.all(remotes.map(async name => ({ name, url: (await _runGit(cwd, ['config', '--get', 'remote.' + name + '.url'])).stdout.trim() })));
      const matching = urls.find(item => item.name === remote && repoName(item.url) === repoName(cleanUrl)) || urls.find(item => repoName(item.url) === repoName(cleanUrl));
      if (req.body?.remote && !urls.some(item => item.name === remote && repoName(item.url) === repoName(cleanUrl))) { link = null; token = null; }
      else {
        token = getGitHubAccountToken(link.accountId);
        if (!token) { res.status(400).json({ error: 'Stored token for the linked account is missing or unreadable.' }); return null; }
        remote = matching?.name || 'fauna-github';
        if (!matching) {
          if (remotes.includes(remote)) { res.status(409).json({ error: 'The fauna-github remote points to a different repository. Rename it before connecting this account.' }); return null; }
          const added = await _runGit(cwd, ['remote', 'add', remote, cleanUrl]);
          if (!added.ok) { res.status(500).json({ error: 'Cannot configure the linked remote.', stderr: _redact(added.stderr) }); return null; }
          remotes.push(remote);
        }
        const pushUrls = await _runGit(cwd, ['config', '--get-all', 'remote.' + remote + '.pushurl']);
        if ((pushUrls.ok && pushUrls.stdout.trim().split('\n').some(url => repoName(url) !== repoName(cleanUrl))) || (!pushUrls.ok && pushUrls.code !== 1)) {
          res.status(409).json({ error: 'The linked remote has a different push destination. Use a separate remote with configured credentials.' }); return null;
        }
      }
    }
    if (!remote || remote.startsWith('-') || (remote !== '.' && !remotes.includes(remote))) {
      res.status(400).json({ error: remotes.length ? 'Configure an upstream remote for this branch first.' : 'No Git remote configured. Add a remote to this checkout first.' }); return null;
    }
    const merge = mergeR?.stdout.trim();
    const tracked = Boolean(remoteR?.ok && mergeR?.ok && remoteR.stdout.trim() === remote);
    let remoteBranch = req.body?.remoteBranch || (tracked && merge?.startsWith('refs/heads/') ? merge.slice(11) : branch);
    if (remoteBranch) {
      const valid = await _runGit(cwd, ['check-ref-format', 'refs/heads/' + remoteBranch]);
      if (!valid.ok) { res.status(400).json({ error: 'Invalid destination branch.' }); return null; }
    }
    return { ...local, link, token, branch, remote, remoteBranch, tracked };
  }
  function _networkGit(ctx, args) {
    const auth = ctx.token ? ['-c', 'credential.helper=', '-c', 'http.https://github.com/' + ctx.link.repo + '.git.extraHeader=Authorization: Basic ' +
      Buffer.from('x-access-token:' + ctx.token).toString('base64')] : [];
    return _runGit(ctx.cwd, [...auth, ...args]);
  }

  asyncRoute('get', '/api/projects/:id/github/:sourceId/remotes', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    try {
      const remotes = await Promise.all((await _remoteNames(ctx.cwd)).map(async name => {
        const result = await _runGit(ctx.cwd, ['remote', 'get-url', name]);
        if (!result.ok) throw new Error(_redact(result.stderr));
        return { name, url: _redact(result.stdout.trim()) };
      }));
      res.json({ remotes, status: await _gitStatus(ctx.cwd) });
    } catch (error) { res.status(500).json({ error: _redact(error.message) }); }
  });
  asyncRoute('post', '/api/projects/:id/github/:sourceId/remotes', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const name = String(req.body?.name || '');
    if (!/^[\w][\w.-]*$/.test(name)) return res.status(400).json({ error: 'Use letters, numbers, dots, underscores or hyphens for the remote name.' });
    const url = String(req.body?.url || '').trim();
    if (!url || /[\u0000-\u001f]/.test(url) || /:\/\/[^/]*:[^/]*@/.test(url) || !(/^(?:https?|ssh|git|file):\/\//i.test(url) || /^[\w.-]+@[\w.-]+:[^:]/.test(url) || path.isAbsolute(url))
      || /^https?:\/\/[^/]*@/i.test(url)) return res.status(400).json({ error: 'Use an HTTPS, SSH or local remote URL without embedded credentials. Use Sign in for authentication.' });
    const result = await _runGit(ctx.cwd, ['remote', req.body?.replace ? 'set-url' : 'add', name, url]);
    if (!result.ok) return res.status(400).json({ error: 'Cannot configure remote: ' + _redact(result.stderr) });
    res.json({ ok: true });
  });
  asyncRoute('post', '/api/projects/:id/github/:sourceId/tracking', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const remote = String(req.body?.remote || ''), branch = String(req.body?.branch || '');
    if (!(await _remoteNames(ctx.cwd)).includes(remote) || !(await _runGit(ctx.cwd, ['check-ref-format', 'refs/heads/' + branch])).ok) return res.status(400).json({ error: 'Choose a remote and valid upstream branch.' });
    const result = await _runGit(ctx.cwd, ['branch', '--set-upstream-to=' + remote + '/' + branch]);
    if (!result.ok) return res.status(400).json({ error: 'Cannot set upstream. Fetch the remote branch first: ' + _redact(result.stderr) });
    res.json({ ok: true });
  });
  app.post('/api/projects/:id/github/:sourceId/preferences', (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    if (typeof req.body?.autoFetch !== 'boolean') return res.status(400).json({ error: 'autoFetch must be a boolean.' });
    const sourceControl = ctx.proj.sourceControl || {};
    updateProject(ctx.proj.id, { sourceControl: { ...sourceControl, repositories: { ...sourceControl.repositories,
      [req.params.sourceId]: { ...sourceControl.repositories?.[req.params.sourceId], autoFetch: req.body.autoFetch } } } });
    res.json({ ok: true });
  });

  // Helper: resolve { proj, target, cwd } for a LOCAL-only op (branches,
  // stage, discard, log, diff) — does not require a linked account. The
  // target must already be a git repo; non-git folders should call /init
  // first.
  function _resolveLocalContext(req, res) {
    const proj = getProject(req.params.id);
    if (!proj) { res.status(404).json({ error: 'Project not found' }); return null; }
    const sourceId = String(req.params.sourceId || '').trim();
    if (!sourceId) { res.status(400).json({ error: 'sourceId required' }); return null; }
    const targets = _enumerateTargets(proj, resolveProjectSourceRoot);
    const target = targets.find(t => t.sourceId === sourceId);
    if (!target) { res.status(400).json({ error: 'Source not found (it may have been removed).' }); return null; }
    if (target.unavailable) { res.status(409).json({ error: target.error }); return null; }
    if (target.requiresTrust) { res.status(409).json({ error: 'Approve access to the enclosing repository first.', requiresTrust: true }); return null; }
    if (!target.isGitRepo) { res.status(400).json({ error: 'Source is not a git repository — initialize it first.' }); return null; }
    return { proj, target, cwd: target.cwd };
  }

  // Reject paths that try to escape the repo cwd via .. / absolute paths /
  // shell metacharacters. The CLI also forbids paths starting with -.
  function _validatePathArg(p, cwd) {
    if (typeof p !== 'string' || !p) throw new Error('Invalid path');
    if (p.startsWith('-')) throw new Error('Invalid path');
    if (/[\u0000\n]/.test(p)) throw new Error('Invalid path');
    if (path.isAbsolute(p)) throw new Error('Path must be repo-relative');
    const resolved = path.resolve(cwd, p);
    const root = path.resolve(cwd) + path.sep;
    if (resolved !== path.resolve(cwd) && !resolved.startsWith(root)) {
      throw new Error('Path escapes repo: ' + p);
    }
    let parent = path.dirname(resolved);
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
    const actual = fs.realpathSync(parent);
    if (actual !== path.resolve(cwd) && !actual.startsWith(root)) throw new Error('Path crosses a symlink outside the repository');
    return p;
  }

  // Sanitize a single ref name (branch / remote / tag). Forbids the
  // characters git itself rejects plus shell-y ones.
  function _validateRef(ref) {
    if (typeof ref !== 'string' || !ref) throw new Error('Invalid ref');
    if (ref.startsWith('-')) throw new Error('Invalid ref');
    if (/[\s\u0000~^:?*\[\\]/.test(ref)) throw new Error('Invalid ref');
    return ref;
  }

  // Return the subset of `paths` that git considers ignored. Implemented via
  // `git check-ignore -v --no-index --` on each path: exit 0 means matched
  // (ignored), exit 1 means not matched, exit 128 is an error. We use
  // `--no-index` so the check is purely against .gitignore rules and isn't
  // affected by whether the path is tracked / in the index. Without it,
  // tracked paths report exit 1 even when an ignore rule exists, and
  // directories with trailing slashes can produce inconsistent results.
  async function _detectIgnoredPaths(cwd, paths) {
    if (!paths || !paths.length) return [];
    // Strip trailing slashes — `git status -z` reports untracked dirs as
    // `dirname/` and check-ignore can be picky about that.
    const norm = (p) => p.replace(/\/+$/, '');
    const checks = await Promise.all(paths.map(p =>
      _runGit(cwd, ['check-ignore', '--no-index', '-q', '--', norm(p)])
        .then(r => ({ p, ignored: r.code === 0 }))
    ));
    return checks.filter(c => c.ignored).map(c => c.p);
  }

  // Parse `git add`'s "The following paths are ignored …" error output to
  // recover the ignored path list when our pre-flight missed them. The error
  // format (stable across git versions) is:
  //   The following paths are ignored by one of your .gitignore files:
  //   path/one
  //   path/two
  //   hint: Use -f if you really want to add them.
  //   …
  // Lines after the header up to the first `hint:` (or blank) are paths.
  function _parseIgnoredPathsFromAddStderr(stderr) {
    const s = String(stderr || '');
    const headerRe = /paths are ignored by one of your \.gitignore files:\s*\n/i;
    const m = s.match(headerRe);
    if (!m) return [];
    const tail = s.slice(m.index + m[0].length);
    const out = [];
    for (const raw of tail.split('\n')) {
      const line = raw.trim();
      if (!line) break;
      if (/^hint:/i.test(line)) break;
      out.push(line);
    }
    return out;
  }

  // ── File-level: status detail, stage, unstage, discard, diff ────────────

  asyncRoute('get', '/api/projects/:id/github/:sourceId/status', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const status = await _gitStatus(ctx.cwd);
    res.json({ status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/stage', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const body = req.body || {};
    let paths = Array.isArray(body.files) ? body.files : [];
    try { paths = paths.map(p => _validatePathArg(String(p), cwd)); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (!paths.length) return res.status(400).json({ error: 'files[] required' });
    // Same as /commit: reject ignored paths up front with a clear,
    // machine-readable error rather than silently force-adding.
    const ignored = await _detectIgnoredPaths(cwd, paths);
    if (ignored.length) {
      return res.status(400).json({
        error: 'Selected ignored by .gitignore: ' + ignored.join(', ') + '. Unselect those files (or remove them from .gitignore) and try again.',
        ignoredPaths: ignored,
      });
    }
    const r = await _runGit(cwd, ['add', '--', ...paths]);
    if (!r.ok) {
      const fromErr = _parseIgnoredPathsFromAddStderr(r.stderr);
      if (fromErr.length) {
        return res.status(400).json({
          error: 'Selected ignored by .gitignore: ' + fromErr.join(', ') + '. Unselect those files (or remove them from .gitignore) and try again.',
          ignoredPaths: fromErr,
        });
      }
      return res.status(500).json({ error: 'git add failed: ' + (_redact(r.stderr) || 'unknown'), stderr: _redact(r.stderr) });
    }
    res.json({ ok: true, status: await _gitStatus(cwd) });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/unstage', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const body = req.body || {};
    let paths = Array.isArray(body.files) ? body.files : [];
    try { paths = paths.map(p => _validatePathArg(String(p), cwd)); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (!paths.length) return res.status(400).json({ error: 'files[] required' });
    // `git restore --staged` is the modern equivalent of `git reset HEAD --`.
    const status = await _gitStatus(cwd);
    const r = await _runGit(cwd, status.unborn ? ['rm', '--cached', '--', ...paths] : ['restore', '--staged', '--', ...paths]);
    if (!r.ok) return res.status(500).json({ error: 'git restore --staged failed', stderr: _redact(r.stderr) });
    res.json({ ok: true, status: await _gitStatus(cwd) });
  });

  // Discard unstaged changes / delete untracked files. Body: { files:[…] }
  asyncRoute('post', '/api/projects/:id/github/:sourceId/discard', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const body = req.body || {};
    let paths = Array.isArray(body.files) ? body.files : [];
    try { paths = paths.map(p => _validatePathArg(String(p), cwd)); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    if (!paths.length) return res.status(400).json({ error: 'files[] required' });
    const status = await _gitStatus(cwd);
    const selected = paths.map(file => status.files.find(entry => entry.path === file));
    if (selected.some(file => !file || file.conflicted || (!file.unstaged && !file.untracked))) return res.status(400).json({ error: 'Only unstaged changes can be discarded. Resolve conflicts or unstage staged changes first.' });
    for (const untracked of [false, true]) {
      const files = selected.filter(file => file.untracked === untracked).map(file => file.path);
      if (!files.length) continue;
      const result = await _runGit(cwd, untracked ? ['clean', '-f', '--', ...files] : ['restore', '--worktree', '--', ...files]);
      if (!result.ok) return res.status(500).json({ error: 'Discard failed: ' + _redact(result.stderr) });
    }
    res.json({ ok: true, status: await _gitStatus(cwd) });
  });

  // Diff of a single file. Query: ?path=…&staged=1
  asyncRoute('get', '/api/projects/:id/github/:sourceId/diff', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const p = String(req.query.path || '');
    if (!p) return res.status(400).json({ error: 'path required' });
    let safe;
    try { safe = _validatePathArg(p, cwd); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    try { res.json({ ok: true, ...await _fileDiff(cwd, safe, req.query.staged === '1' || req.query.staged === 'true') }); }
    catch (error) { res.status(400).json({ error: _redact(error.message) }); }
  });

  const fingerprint = text => createHash('sha256').update(text).digest('hex');
  async function _fileDiff(cwd, file, staged) {
    const status = await _gitStatus(cwd);
    const entry = status.files.find(item => item.path === file);
    const result = await _runGit(cwd, entry?.untracked ? ['diff', '--no-index', '--no-color', '--no-ext-diff', '--', devNull, file]
      : ['diff', '--no-color', '--no-ext-diff', '--no-textconv', ...(staged ? ['--cached'] : []), '--', file, ...(entry?.oldPath ? [entry.oldPath] : [])]);
    if (!result.ok && !(entry?.untracked && result.code === 1)) throw new Error('Cannot read diff: ' + _redact(result.stderr));
    const diff = result.stdout, binary = /^(?:Binary files |GIT binary patch)/m.test(diff);
    const matches = Array.from(diff.matchAll(/^@@ .*@@.*$/gm));
    const partial = !entry?.untracked && !entry?.oldPath && !entry?.conflicted && !binary
      && !/^(?:deleted file mode|new file mode)/m.test(diff);
    const header = matches.length ? diff.slice(0, matches[0].index) : '';
    const hunks = partial ? matches.map((match, index) => ({ index, patch: header + diff.slice(match.index, matches[index + 1]?.index ?? diff.length) })) : [];
    return { diff, binary, staged, hunks, fingerprint: fingerprint(diff) };
  }
  asyncRoute('post', '/api/projects/:id/github/:sourceId/hunk', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    try {
      const file = _validatePathArg(req.body?.path, ctx.cwd);
      const current = await _fileDiff(ctx.cwd, file, req.body?.staged === true);
      if (current.fingerprint !== req.body?.fingerprint) return res.status(409).json({ error: 'The file changed. Refresh the diff before staging this hunk.' });
      const hunk = Number.isInteger(req.body?.hunk) && current.hunks[req.body.hunk];
      if (!hunk) return res.status(400).json({ error: 'This change must be staged or unstaged as a whole file.' });
      const result = await _runGit(ctx.cwd, ['apply', '--cached', ...(current.staged ? ['--reverse'] : []), '--whitespace=nowarn', '-'], {}, hunk.patch);
      if (!result.ok) return res.status(409).json({ error: 'Cannot apply this hunk: ' + _redact(result.stderr) });
      res.json({ ok: true });
    } catch (error) { res.status(400).json({ error: _redact(error.message) }); }
  });
  async function _conflict(cwd, file) {
    const status = await _gitStatus(cwd);
    if (!status.files.some(item => item.path === file && item.conflicted)) throw new Error('This file no longer has an unresolved conflict.');
    const stages = await _runGit(cwd, ['ls-files', '-u', '-z', '--', file]);
    if (!stages.ok) throw new Error(_redact(stages.stderr));
    const versions = {};
    for (const [label, stage] of [['base', 1], ['ours', 2], ['theirs', 3]]) {
      if (!stages.stdout.split('\0').some(line => line.split('\t')[0].endsWith(' ' + stage))) { versions[label] = null; continue; }
      const size = await _runGit(cwd, ['cat-file', '-s', ':' + stage + ':' + file]);
      if (!size.ok) throw new Error(_redact(size.stderr));
      if (Number(size.stdout) > 1048576) throw new Error('Use an external merge tool for files larger than 1 MB.');
      const result = await _runGit(cwd, ['show', ':' + stage + ':' + file]);
      if (!result.ok) throw new Error(_redact(result.stderr));
      versions[label] = result.stdout;
    }
    const full = path.join(cwd, file);
    let working = '';
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isFile() || stat.size > 1048576) throw new Error('Use an external merge tool for symlinks or files larger than 1 MB.');
      working = fs.readFileSync(full, 'utf8');
    }
    if ([working, ...Object.values(versions)].some(value => value?.includes('\0') || value?.includes('\ufffd'))) throw new Error('Use an external merge tool for binary or non-UTF-8 conflicts.');
    return { ...versions, working, fingerprint: fingerprint(stages.stdout + '\0' + working) };
  }
  asyncRoute('get', '/api/projects/:id/github/:sourceId/conflict', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    try { res.json(await _conflict(ctx.cwd, _validatePathArg(String(req.query.path || ''), ctx.cwd))); }
    catch (error) { res.status(400).json({ error: _redact(error.message) }); }
  });
  asyncRoute('post', '/api/projects/:id/github/:sourceId/resolve', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    try {
      const file = _validatePathArg(req.body?.path, ctx.cwd);
      const current = await _conflict(ctx.cwd, file);
      if (current.fingerprint !== req.body?.fingerprint) return res.status(409).json({ error: 'The conflict changed. Reopen it before resolving.' });
      const choice = req.body?.choice;
      if (!['ours', 'theirs', 'edited'].includes(choice)) return res.status(400).json({ error: 'Choose a conflict resolution.' });
      const content = choice === 'edited' ? req.body.content : current[choice];
      if (content !== null && (typeof content !== 'string' || Buffer.byteLength(content) > 1048576 || /^(?:<{7} |={7}$|>{7} )/m.test(content))) return res.status(400).json({ error: 'Remove conflict markers and keep the result below 1 MB before staging.' });
      if (content !== null) fs.writeFileSync(path.join(ctx.cwd, file), content, { flag: fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW });
      const result = await _runGit(ctx.cwd, content === null ? ['rm', '--', file] : ['add', '--', file]);
      if (!result.ok) return res.status(400).json({ error: 'Cannot stage resolution: ' + _redact(result.stderr) });
      res.json({ ok: true });
    } catch (error) { res.status(400).json({ error: _redact(error.message) }); }
  });
  for (const action of ['continue', 'abort']) {
    asyncRoute('post', '/api/projects/:id/github/:sourceId/merge/' + action, async (req, res) => {
      const ctx = _resolveLocalContext(req, res);
      if (!ctx) return;
      const status = await _gitStatus(ctx.cwd);
      if (!status.merging || (action === 'continue' && status.files.some(file => file.conflicted))) return res.status(409).json({ error: 'Finish resolving merge conflicts before continuing, or abort the active merge.' });
      const result = await _runGit(ctx.cwd, action === 'abort' ? ['merge', '--abort'] : ['commit', '--no-edit'], { GIT_EDITOR: ':' });
      if (!result.ok) return res.status(400).json({ error: 'Cannot ' + action + ' merge: ' + _redact(result.stderr) });
      res.json({ ok: true });
    });
  }

  // Recent commit log. Query: ?limit=20
  asyncRoute('get', '/api/projects/:id/github/:sourceId/log', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 200);
    const fmt = '%H%x09%h%x09%an%x09%ae%x09%ad%x09%s';
    const r = await _runGit(ctx.cwd, ['log', '-n', String(limit), '--pretty=format:' + fmt, '--date=iso']);
    if (!r.ok) return res.status(500).json({ error: 'git log failed', stderr: _redact(r.stderr) });
    const commits = r.stdout.split('\n').filter(Boolean).map(line => {
      const [sha, short, author, email, date, ...rest] = line.split('\t');
      return { sha, short, author, email, date, subject: rest.join('\t') };
    });
    res.json({ ok: true, commits });
  });

  asyncRoute('get', '/api/projects/:id/github/:sourceId/history', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    try {
      const status = await _gitStatus(ctx.cwd);
      const [recent, incoming, outgoing] = status.unborn ? [[], [], []] : await Promise.all([
        _commitLog(ctx.cwd, 'HEAD'),
        status.upstream ? _commitLog(ctx.cwd, 'HEAD..@{upstream}') : [],
        status.upstream ? _commitLog(ctx.cwd, '@{upstream}..HEAD') : [],
      ]);
      res.json({ ok: true, upstream: status.upstream, recent, incoming, outgoing, limit: 20 });
    } catch (error) { res.status(500).json({ error: error.message }); }
  });

  // ── Branches ────────────────────────────────────────────────────────────

  asyncRoute('get', '/api/projects/:id/github/:sourceId/branches', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    // refs/heads/* (local) + refs/remotes/* (remote-tracking) with HEAD marker.
    const r = await _runGit(cwd, ['for-each-ref',
      '--format=%(HEAD)%09%(refname:short)%09%(refname)%09%(objectname:short)%09%(upstream:short)',
      'refs/heads', 'refs/remotes']);
    if (!r.ok) return res.status(500).json({ error: 'git for-each-ref failed', stderr: _redact(r.stderr) });
    const local = [];
    const remote = [];
    for (const line of r.stdout.split('\n').filter(Boolean)) {
      const [head, shortName, fullRef, sha, upstream] = line.split('\t');
      const entry = { name: shortName, ref: fullRef, sha, upstream: upstream || null, current: head === '*' };
      if (fullRef.startsWith('refs/heads/')) local.push(entry);
      else if (fullRef.startsWith('refs/remotes/')) {
        // Skip the symbolic origin/HEAD pointer; we already have the local tip.
        if (/\/HEAD$/.test(fullRef)) continue;
        remote.push(entry);
      }
    }
    res.json({ ok: true, local, remote });
  });

  // Create a new branch. Body: { name, from? (defaults to HEAD), checkout?:true }
  asyncRoute('post', '/api/projects/:id/github/:sourceId/branches', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const body = req.body || {};
    let name, from;
    try {
      name = _validateRef(String(body.name || '').trim());
      from = body.from ? _validateRef(String(body.from).trim()) : null;
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const validName = await _runGit(cwd, ['check-ref-format', '--branch', name]);
    if (!validName.ok) return res.status(400).json({ error: 'Invalid branch name.', stderr: _redact(validName.stderr) });
    const args = body.checkout === false ? ['branch', name] : ['checkout', '-b', name];
    if (from) args.push(from);
    const r = await _runGit(cwd, args);
    if (!r.ok) return res.status(500).json({ error: 'create branch failed', stderr: _redact(r.stderr) });
    res.json({ ok: true, branch: name, status: await _gitStatus(cwd) });
  });

  // Checkout / switch to an existing branch. Body: { name }
  asyncRoute('post', '/api/projects/:id/github/:sourceId/checkout', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    let name;
    try { name = _validateRef(String((req.body || {}).name || '').trim()); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const exists = await _runGit(cwd, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name]);
    if (!exists.ok) return res.status(400).json({ error: 'Choose an existing local branch, or create a branch from a remote branch.' });
    const r = await _runGit(cwd, ['switch', '--no-guess', name]);
    if (!r.ok) return res.status(500).json({ error: 'checkout failed', stderr: _redact(r.stderr) });
    res.json({ ok: true, branch: name, status: await _gitStatus(cwd) });
  });

  // Delete a local branch. Body: { name, force?:true }
  asyncRoute('post', '/api/projects/:id/github/:sourceId/branches/delete', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    let name;
    try { name = _validateRef(String((req.body || {}).name || '').trim()); }
    catch (e) { return res.status(400).json({ error: e.message }); }
    const flag = (req.body || {}).force ? '-D' : '-d';
    const r = await _runGit(cwd, ['branch', flag, name]);
    if (!r.ok) return res.status(500).json({ error: 'delete branch failed', stderr: _redact(r.stderr) });
    res.json({ ok: true, status: await _gitStatus(cwd) });
  });

  // ── Rebase ──────────────────────────────────────────────────────────────

  // Rebase onto a ref. Body: { onto } — defaults to '<linkedAccount.defaultBranch>' or upstream.
  asyncRoute('post', '/api/projects/:id/github/:sourceId/rebase', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd } = ctx;
    const body = req.body || {};
    let onto;
    try {
      const raw = String(body.onto || '').trim();
      if (!raw) return res.status(400).json({ error: 'onto required (e.g. "origin/main")' });
      onto = _validateRef(raw);
    } catch (e) { return res.status(400).json({ error: e.message }); }
    const r = await _runGit(cwd, ['rebase', onto]);
    const status = await _gitStatus(cwd);
    if (!r.ok) return res.status(500).json({ error: 'git rebase failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: _redact(r.stdout), status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/rebase/continue', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const r = await _runGit(ctx.cwd, ['rebase', '--continue'], { GIT_EDITOR: ':' });
    const status = await _gitStatus(ctx.cwd);
    if (!r.ok) return res.status(500).json({ error: 'rebase --continue failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: _redact(r.stdout), status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/rebase/abort', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const r = await _runGit(ctx.cwd, ['rebase', '--abort']);
    const status = await _gitStatus(ctx.cwd);
    if (!r.ok) return res.status(500).json({ error: 'rebase --abort failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, status });
  });

  // ── Stash ───────────────────────────────────────────────────────────────

  asyncRoute('get', '/api/projects/:id/github/:sourceId/stash', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const r = await _runGit(ctx.cwd, ['stash', 'list', '--pretty=format:%gd%x09%gs']);
    if (!r.ok) return res.status(500).json({ error: 'git stash list failed', stderr: _redact(r.stderr) });
    const entries = r.stdout.split('\n').filter(Boolean).map(line => {
      const [ref, subject] = line.split('\t');
      return { ref, subject };
    });
    res.json({ ok: true, entries });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/stash', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const msg = String((req.body || {}).message || '').trim();
    const args = ['stash', 'push', '--include-untracked'];
    if (msg) args.push('-m', msg);
    const r = await _runGit(ctx.cwd, args);
    const status = await _gitStatus(ctx.cwd);
    if (!r.ok) return res.status(500).json({ error: 'git stash push failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: r.stdout, status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/stash/pop', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const ref = (req.body || {}).ref;
    const args = ['stash', 'pop'];
    if (ref) {
      // ref looks like "stash@{0}" — git refs containing {/} are normally
      // forbidden by _validateRef, so use a narrow whitelist here instead.
      if (!/^stash@\{\d+\}$/.test(String(ref))) return res.status(400).json({ error: 'invalid stash ref' });
      args.push(String(ref));
    }
    const r = await _runGit(ctx.cwd, args);
    const status = await _gitStatus(ctx.cwd);
    if (!r.ok) return res.status(500).json({ error: 'git stash pop failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: r.stdout, status });
  });

  // ── Network ops requiring a linked account: fetch / pull / push / sync ──

  // Fetch all remotes (or upstream of current branch) using the linked token.
  asyncRoute('post', '/api/projects/:id/github/:sourceId/fetch', async (req, res) => {
    const local = _resolveLocalContext(req, res);
    if (!local) return;
    if (req.body?.background) {
      if (req.body.interactive || local.proj.sourceControl?.repositories?.[req.params.sourceId]?.autoFetch !== true) return res.status(403).json({ error: 'Enable automatic fetching for this repository first.' });
      const fetchHead = path.join(gitDirectories(local.cwd).directory, 'FETCH_HEAD');
      if (fs.existsSync(fetchHead) && Date.now() - fs.statSync(fetchHead).mtimeMs < 180000) return res.json({ ok: true, skipped: true });
    }
    const ctx = await _resolveOpContext(req, res);
    if (!ctx) return;
    const r = await _networkGit(ctx, ['fetch', '--prune', ctx.remote]);
    const status = await _gitStatus(ctx.cwd);
    if (!r.ok) return res.status(500).json({ error: 'git fetch failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: _redact(r.stdout) || _redact(r.stderr), status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/commit', async (req, res) => {
    const ctx = _resolveLocalContext(req, res);
    if (!ctx) return;
    const { cwd, proj } = ctx;
    const body = req.body || {};
    const message = String(body.message || '').trim() || 'Update from Fauna';
    let selectedPaths = null;
    // Mode 1: caller provided an explicit file selection → stage exactly
    // those files. Mode 2: no selection → stage everything (legacy behaviour).
    if (Array.isArray(body.files) && body.files.length) {
      let paths;
      try { paths = body.files.map(p => _validatePathArg(String(p), cwd)); }
      catch (e) { return res.status(400).json({ error: e.message }); }
      selectedPaths = paths;
      // Pre-flight: ask git which of the selected paths are .gitignore'd
      // and reject early with a clear, machine-readable error. We do NOT
      // pass `-f` automatically — silently force-committing node_modules
      // or build/ on the user's behalf is far worse than a clean rejection.
      const ignored = await _detectIgnoredPaths(cwd, paths);
      if (ignored.length) {
        return res.status(400).json({
          error: 'Selected ignored by .gitignore: ' + ignored.join(', ') + '. Unselect those files (or remove them from .gitignore) and try again.',
          ignoredPaths: ignored,
        });
      }
      const addR = await _runGit(cwd, ['add', '--', ...paths]);
      if (!addR.ok) {
        // Last-resort: parse git add's "paths are ignored" error and turn
        // it into the same structured 400 response the pre-flight would
        // have produced. This covers cases where check-ignore disagreed
        // with git add (case-folding, trailing-slash quirks, etc.).
        const fromErr = _parseIgnoredPathsFromAddStderr(addR.stderr);
        if (fromErr.length) {
          return res.status(400).json({
            error: 'Selected ignored by .gitignore: ' + fromErr.join(', ') + '. Unselect those files (or remove them from .gitignore) and try again.',
            ignoredPaths: fromErr,
          });
        }
        return res.status(500).json({ error: 'git add failed: ' + (_redact(addR.stderr) || 'unknown'), stderr: _redact(addR.stderr) });
      }
    } else if (body.stageAll !== false) {
      // Stage-all path: git add -A skips ignored files automatically.
      const addR = await _runGit(cwd, ['add', '-A']);
      if (!addR.ok) return res.status(500).json({ error: 'git add failed: ' + (_redact(addR.stderr) || 'unknown'), stderr: _redact(addR.stderr) });
    }
    const stagedR = await _runGit(cwd, ['diff', '--cached', '--name-only']);
    if (!stagedR.stdout.trim()) {
      return res.status(400).json({ error: 'Nothing to commit. Stage at least one file first.' });
    }
    const commitArgs = ['commit', '-m', message, ...(selectedPaths ? ['--only', '--', ...selectedPaths] : [])];
    let commitR = await _runGit(cwd, commitArgs);
    // Identity not configured? Try to repair from the linked GitHub account
    // (or a sensible default), then retry once. This is the #1 cause of 500s
    // on a fresh checkout / fresh machine and the user shouldn't have to drop
    // to a terminal to fix it.
    if (!commitR.ok && /Please tell me who you are|empty ident name|user\.(name|email)/i.test(commitR.stderr || '')) {
      const link = (proj.githubIntegrations || {})[String(req.params.sourceId || '')];
      const acct = link?.accountId ? getGitHubAccountMeta(link.accountId) : null;
      const fallbackName  = acct?.name  || acct?.login || 'Fauna User';
      const fallbackEmail = acct?.email || (acct?.login ? acct.login + '@users.noreply.github.com' : 'fauna@local');
      const setNameR  = await _runGit(cwd, ['config', 'user.name',  fallbackName]);
      const setMailR  = await _runGit(cwd, ['config', 'user.email', fallbackEmail]);
      if (setNameR.ok && setMailR.ok) {
        commitR = await _runGit(cwd, commitArgs);
      }
    }
    if (!commitR.ok) {
      const stderr = _redact(commitR.stderr) || 'unknown error';
      return res.status(500).json({ error: 'git commit failed: ' + stderr, stderr });
    }
    const status = await _gitStatus(cwd);
    res.json({ ok: true, message, commit: commitR.stdout, status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/pull', async (req, res) => {
    const ctx = await _resolveOpContext(req, res);
    if (!ctx) return;
    const { cwd, link, branch } = ctx;
    if (!branch) return res.status(400).json({ error: 'Switch to a local branch before pulling.' });
    if (!link && !ctx.tracked) return res.status(400).json({ error: 'This branch has no upstream. Push it to publish and set tracking first.' });
    const r = await _networkGit(ctx, ['pull', link ? '--no-rebase' : '--ff-only', ctx.remote, ctx.remoteBranch]);
    const status = await _gitStatus(cwd);
    if (!r.ok) return res.status(500).json({ error: 'git pull failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: _redact(r.stdout), status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/push', async (req, res) => {
    const ctx = await _resolveOpContext(req, res);
    if (!ctx) return;
    const { cwd, branch } = ctx;
    if (!branch) return res.status(400).json({ error: 'Switch to a local branch before pushing.' });
    const r = await _networkGit(ctx, ['push', '--set-upstream', ctx.remote, 'HEAD:refs/heads/' + ctx.remoteBranch]);
    const status = await _gitStatus(cwd);
    if (!r.ok) return res.status(500).json({ error: 'git push failed', stderr: _redact(r.stderr), status });
    res.json({ ok: true, stdout: _redact(r.stdout) || _redact(r.stderr), status });
  });

  asyncRoute('post', '/api/projects/:id/github/:sourceId/sync', async (req, res) => {
    const ctx = await _resolveOpContext(req, res);
    if (!ctx) return;
    const { cwd, link, branch } = ctx;
    if (!branch) return res.status(400).json({ error: 'Switch to a local branch before syncing.' });
    if (!link && !ctx.tracked) return res.status(400).json({ error: 'This branch has no upstream. Push it to publish and set tracking first.' });
    const pullR = await _networkGit(ctx, ['pull', link ? '--rebase' : '--ff-only', ctx.remote, ctx.remoteBranch]);
    if (!pullR.ok) {
      const status = await _gitStatus(cwd);
      return res.status(500).json({ error: link ? 'git pull --rebase failed' : 'git pull --ff-only failed', stderr: _redact(pullR.stderr), status });
    }
    const pushR = await _networkGit(ctx, ['push', ctx.remote, 'HEAD:refs/heads/' + ctx.remoteBranch]);
    const status = await _gitStatus(cwd);
    if (!pushR.ok) return res.status(500).json({ error: 'git push failed', stderr: _redact(pushR.stderr), status });
    res.json({
      ok: true,
      pullStdout: _redact(pullR.stdout),
      pushStdout: _redact(pushR.stdout) || _redact(pushR.stderr),
      status,
    });
  });
}
