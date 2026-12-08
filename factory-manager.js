import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { saveJsonAtomic } from './server/lib/json-store.js';
import { FACTORY_SUGGESTION_FIELDS, factoryConfig, gradeIdea, validateFactoryGrade, validateFactorySuggestions, validateTestReport } from './lib/factory-policy.js';

const terminal = new Set(['completed', 'cancelled']);
const uid = prefix => prefix + '-' + crypto.randomUUID();
const clone = value => structuredClone(value);
const compactSource = (source, maxChars) => ({
  id: source.id, url: source.url, title: source.title, query: source.query,
  content: String(source.content || '').slice(0, maxChars),
});
const gradingProposal = idea => ({
  title: idea.title, problem: idea.problem, body: idea.body, acceptance: idea.acceptance,
  evidenceIds: idea.evidenceIds, sources: idea.sources.map(source => compactSource(source, 800)),
});
const gradingBackoff = attempts => Math.min(24 * 3600000, 5 * 60000 * (2 ** Math.max(0, attempts - 1)));

function blockIdeaGrading(idea, error, now) {
  const attempts = (idea.gradingAttempts || 0) + 1;
  const budgetBlocked = /daily token budget exhausted/i.test(error.message);
  Object.assign(idea, {
    status: 'grading_blocked', error: error.message, approved: false,
    gradingAttempts: attempts, gradingRetryAt: budgetBlocked ? null : now() + gradingBackoff(attempts),
  });
}

function withProjectRepositoryDefaults(state, project) {
  const result = clone(state);
  const integrations = project?.githubIntegrations;
  if (!integrations || typeof integrations !== 'object') return result;
  const configuredKey = result.config.sourceId === '__rootpath__' ? '__root' : result.config.sourceId;
  const entry = integrations[configuredKey]
    ? [configuredKey, integrations[configuredKey]]
    : integrations.__root
      ? ['__root', integrations.__root]
      : Object.entries(integrations).find(([, link]) => link?.repo);
  if (!entry) return result;
  const [sourceId, link] = entry;
  if (!result.config.remote && link?.repo) {
    result.config.remote = /^https?:\/\//i.test(link.repo)
      ? link.repo
      : `https://github.com/${String(link.repo).replace(/^\/+|\.git$/g, '')}.git`;
  }
  if (!result.config.baseBranch && link?.defaultBranch) result.config.baseBranch = link.defaultBranch;
  if ((!result.config.sourceId || result.config.sourceId === '__rootpath__') && sourceId !== '__root') {
    result.config.sourceId = sourceId;
  }
  result.repositoryDefaults = {
    source: 'github-integration',
    sourceId: sourceId === '__root' ? '__rootpath__' : sourceId,
    repo: link?.repo || '',
    defaultBranch: link?.defaultBranch || '',
  };
  return result;
}

function deriveProjectSetup(project, config, rootPath) {
  const derived = { ...config };
  if (!derived.goals) derived.goals = project?.description?.trim()
    || `Continuously improve ${project?.name || 'this project'} with evidence-backed, verified features.`;
  if (!derived.exclusions) derived.exclusions = 'Avoid unrelated rewrites, breaking changes, secrets, dependency churn, and work outside the selected feature acceptance criteria.';
  if (!rootPath || !fs.existsSync(rootPath)) return derived;
  const gitDirectory = path.join(rootPath, '.git');
  if (fs.existsSync(gitDirectory)) {
    try {
      const gitConfig = fs.readFileSync(path.join(gitDirectory, 'config'), 'utf8');
      const originSection = gitConfig.match(/\[remote\s+"origin"\]([\s\S]*?)(?=\n\[|$)/);
      const originUrl = originSection?.[1]?.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim();
      if (!derived.remote && originUrl) derived.remote = originUrl;
      const head = fs.readFileSync(path.join(gitDirectory, 'HEAD'), 'utf8').trim();
      if (!derived.baseBranch && head.startsWith('ref: refs/heads/')) derived.baseBranch = head.slice('ref: refs/heads/'.length);
    } catch (_) { /* incomplete Git metadata is handled by final config validation */ }
  }
  const packagePath = path.join(rootPath, 'package.json');
  if (fs.existsSync(packagePath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
      const scripts = pkg?.scripts || {};
      const runner = fs.existsSync(path.join(rootPath, 'pnpm-lock.yaml')) ? 'pnpm'
        : fs.existsSync(path.join(rootPath, 'yarn.lock')) ? 'yarn' : 'npm';
      if (!derived.setupCommand) derived.setupCommand = runner === 'pnpm' ? 'pnpm install --frozen-lockfile'
        : runner === 'yarn' ? 'yarn install --frozen-lockfile'
          : fs.existsSync(path.join(rootPath, 'package-lock.json')) ? 'npm ci' : 'npm install';
      if (!derived.verifyCommand) {
        const verifyScript = ['verify', 'test', 'check', 'lint', 'build'].find(name => typeof scripts[name] === 'string' && scripts[name].trim());
        if (verifyScript) derived.verifyCommand = runner === 'npm' && verifyScript === 'test' ? 'npm test' : `${runner} run ${verifyScript}`;
      }
      if (!derived.devCommand) {
        const devScript = ['dev', 'start', 'serve', 'preview'].find(name => typeof scripts[name] === 'string' && scripts[name].trim());
        if (devScript) derived.devCommand = runner === 'npm' && devScript === 'start' ? 'npm start' : `${runner} run ${devScript}`;
      }
    } catch (_) { /* invalid package metadata remains a later verification blocker */ }
  } else if (fs.existsSync(path.join(rootPath, 'pyproject.toml'))) {
    if (!derived.setupCommand) derived.setupCommand = 'python3 -m pip install -e .';
    if (!derived.verifyCommand && fs.existsSync(path.join(rootPath, 'tests'))) derived.verifyCommand = 'pytest -q';
  }
  if (!derived.verifyCommand && fs.existsSync(gitDirectory)) derived.verifyCommand = 'git diff --check';
  return derived;
}

export function createFactoryManager({ directory, projects, git, runtime, emit = () => {}, now = Date.now }) {
  const active = new Map();
  const idPath = id => {
    if (!/^[\w-]{1,120}$/.test(id)) throw new Error('Invalid project ID');
    return path.join(directory, id);
  };
  function read(id) {
    const file = path.join(idPath(id), 'state.json');
    if (!fs.existsSync(file)) return {
      revision: 0, config: factoryConfig(), ideas: [], features: [], events: [],
      usage: { day: '', tokens: 0 }, nextResearchAt: null, nextAdmissionAt: null,
    };
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  function write(id, state, type, detail = {}) {
    state.revision++;
    state.events.push({ id: uid('evt'), at: now(), type, ...detail });
    state.events = state.events.slice(-300);
    saveJsonAtomic(path.join(idPath(id), 'state.json'), state);
    emit({ type: 'factory.updated', projectId: id, revision: state.revision });
  }
  function project(id) {
    const result = projects.get(id);
    if (!result) throw new Error('Project not found');
    return result;
  }
  function assertRunning(id, signal) {
    signal?.throwIfAborted();
    const state = read(id);
    if (!state.config.enabled || state.config.paused) throw new Error('Factory is disabled or paused');
    project(id);
    return state;
  }
  function mutateFeature(id, featureId, patch, type = 'feature.updated') {
    const state = read(id);
    const feature = state.features.find(f => f.id === featureId);
    if (!feature) throw new Error('Feature not found');
    Object.assign(feature, patch, { updatedAt: now() });
    write(id, state, type, { featureId });
    return clone(feature);
  }
  async function exclusive(id, fn) {
    if (active.has(id)) throw new Error('A Factory operation is already running');
    const dir = idPath(id);
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, 'owner.json');
    if (fs.existsSync(lock)) {
      const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
      try {
        process.kill(owner.pid, 0);
        throw new Error('Factory is owned by a running process');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      fs.unlinkSync(lock);
    }
    const token = uid('lease');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
    const controller = new AbortController();
    const config = read(id).config;
    const timeout = setTimeout(() => controller.abort(new Error('Factory stage time limit reached')), config.maxRunMinutes * 60000);
    active.set(id, controller);
    try { return await fn(controller.signal); }
    finally {
      clearTimeout(timeout);
      active.delete(id);
      if (JSON.parse(fs.readFileSync(lock, 'utf8')).token === token) fs.unlinkSync(lock);
    }
  }
  async function call(id, signal, request, ensure = () => assertRunning(id, signal)) {
    const state = ensure();
    const day = new Date(now()).toISOString().slice(0, 10);
    if (state.usage.day !== day) state.usage = { day, tokens: 0 };
    // Reserve conservatively before the call; unknown usage is never free.
    const reserve = Math.ceil(JSON.stringify(request).length / 2) + state.config.maxCallTokens;
    if (state.usage.tokens + reserve > state.config.dailyTokens) throw new Error('Factory daily token budget exhausted');
    state.usage.tokens += reserve;
    write(id, state, 'model.reserved', { model: request.model, tokens: reserve });
    const result = await runtime.call({ ...request, maxTokens: state.config.maxCallTokens, signal });
    ensure();
    if (!Number.isFinite(result.tokens) || result.tokens < 0) throw new Error('Model returned no token usage; reservation retained');
    const updated = read(id);
    updated.usage.tokens += result.tokens - reserve;
    write(id, updated, 'model.completed', { model: request.model, tokens: result.tokens });
    return result.value;
  }
  async function gradeWithRetry(id, signal, brief, idea, model) {
    const evidenceIds = idea.sources.map(source => source.id);
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      const input = { brief, idea: gradingProposal(idea), allowedEvidenceIds: evidenceIds };
      if (lastError) {
        input.correction = 'Your previous response was rejected: ' + lastError.message
          + '. Return a complete grade using one or more allowedEvidenceIds exactly as provided.';
      }
      const grade = { ...await call(id, signal, { model, role: 'grade', input }), model };
      try {
        validateFactoryGrade(grade, model, evidenceIds);
        return grade;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }
  async function suggestSettings(id, { model, config = {}, revision } = {}, externalSignal) {
    const p = project(id);
    if (typeof model !== 'string' || !model || model.length > 300) throw new Error('Select an available setup model');
    if (!config || typeof config !== 'object' || Array.isArray(config)
      || Object.keys(config).some(key => !['sourceId', ...FACTORY_SUGGESTION_FIELDS].includes(key))) {
      throw new Error('Invalid Factory setup draft');
    }
    let initialConfig;
    return exclusive(id, async stageSignal => {
      const signal = AbortSignal.any([stageSignal, AbortSignal.timeout(90000), ...(externalSignal ? [externalSignal] : [])]);
      const ensure = () => { signal.throwIfAborted(); project(id); return read(id); };
      const state = ensure();
      if (revision !== state.revision) throw new Error('Factory settings changed; reload before requesting suggestions');
      initialConfig = JSON.stringify(state.config);
      const draft = factoryConfig({ ...state.config, ...config, enabled: false });
      const available = await runtime.models();
      ensure();
      if (!available.some(availableModel => availableModel.id === model)) throw new Error('Select an available setup model');
      const brief = await runtime.setupBrief(p, draft);
      ensure();
      const result = await call(id, signal, { model, role: 'settings', input: brief }, ensure);
      const sources = ['project', ...brief.files.filter(file => typeof file.content === 'string').map(file => file.path)];
      return { ...validateFactorySuggestions(result, sources), model, revision: read(id).revision };
    }).catch(error => {
      const latest = read(id);
      if (initialConfig !== undefined && JSON.stringify(latest.config) === initialConfig) error.factoryRevision = latest.revision;
      throw error;
    });
  }
  async function configure(id, patch, revision) {
    const p = project(id);
    return exclusive(id, async () => {
      const state = read(id);
      if (revision !== state.revision) throw new Error('Factory settings changed; reload before saving');
      let draft = { ...state.config, ...patch };
      if (draft.enabled) {
        draft = withProjectRepositoryDefaults({ config: draft }, p).config;
        const resolved = projects.resolveRoot(id, draft.sourceId);
        const rootPath = typeof resolved === 'string' ? resolved : resolved?.root || resolved?.rootPath;
        draft = deriveProjectSetup(p, draft, rootPath);
        const models = (await runtime.models()).filter(model => model?.tools);
        if (!draft.implementationModel) draft.implementationModel = models[0]?.id || '';
        if (!draft.testerModel) draft.testerModel = models.find(model => model.id !== draft.implementationModel)?.id || models[0]?.id || '';
        if (!Array.isArray(draft.gradingModels) || draft.gradingModels.length < 2) {
          draft.gradingModels = models.slice(0, Math.min(3, models.length)).map(model => model.id);
        }
        draft.allowScripts = true;
        draft.allowPush = true;
        draft.browser = true;
        draft.paused = false;
      }
      const config = factoryConfig(draft);
      if (config.enabled) {
        const models = await runtime.models();
        const wanted = [...config.gradingModels, config.implementationModel, config.testerModel];
        if (wanted.some(model => !models.some(m => m.id === model && m.tools))) throw new Error('Every selected model must be available and tool-capable');
        projects.resolveRoot(id, config.sourceId);
      }
      if (read(id).revision !== revision) throw new Error('Factory settings changed; reload before saving');
      if (state.features.some(f => !terminal.has(f.state))
        && ['remote', 'baseBranch', 'sourceId', 'verifyCommand', 'setupCommand', 'devCommand', 'devPort',
          'implementationModel', 'testerModel', 'allowScripts', 'allowPush', 'browser'].some(key => config[key] !== state.config[key])) {
        throw new Error('Cancel the active feature before changing its repository, models, commands or permissions');
      }
      state.config = config;
      write(id, state, 'config.updated');
      return read(id);
    });
  }
  async function research(id) {
    return exclusive(id, async signal => {
      const state = assertRunning(id, signal);
      if (state.ideas.filter(i => !['discarded', 'delivered'].includes(i.status)).length >= state.config.maxQueuedIdeas) {
        throw new Error('Factory idea queue is full');
      }
      const cycleId = uid('research');
      state.nextResearchAt = now() + state.config.researchHours * 3600000;
      state.research = { id: cycleId, state: 'running', startedAt: now() };
      write(id, state, 'research.started');
      try {
        const brief = await runtime.brief(project(id), state.config);
        const plan = await call(id, signal, {
          model: state.config.implementationModel, role: 'research-plan',
          input: { brief, goals: state.config.goals, exclusions: state.config.exclusions },
        });
        if (!Array.isArray(plan.queries) || plan.queries.length < 3) throw new Error('Research needs at least three query clusters');
        const sources = [];
        const coverageErrors = [];
        const queries = plan.queries.slice(0, 6);
        for (const query of queries) {
          assertRunning(id, signal);
          if (typeof query !== 'string' || query.length > 300) throw new Error('Invalid research query');
          const results = await runtime.search(query, signal, { browser: state.config.browser });
          for (const result of results.slice(0, 3)) {
            if (sources.length >= 18 || sources.some(s => s.url === result.url)) continue;
            try {
              const page = await runtime.fetch(result.url, signal);
              sources.push({ id: 'source-' + (sources.length + 1), query, ...page, fetchedAt: now() });
            } catch (error) {
              signal.throwIfAborted();
              console.warn('[factory] research coverage gap:', result.url, error.message);
              coverageErrors.push({ url: result.url, error: error.message });
            }
          }
        }
        if (sources.length < 5 || new Set(sources.map(s => new URL(s.url).hostname.replace(/^www\./, ''))).size < 3) {
          throw new Error('Insufficient research: need five sources across three distinct hostnames');
        }
        const generated = await call(id, signal, {
          model: state.config.implementationModel, role: 'ideas',
          input: { brief, sources: sources.map(source => compactSource(source, 1200)), goals: state.config.goals,
            exclusions: state.config.exclusions, existing: read(id).ideas.slice(-20)
              .map(i => ({ title: i.title, problem: String(i.problem || '').slice(0, 300) })), limit: state.config.maxIdeas },
        });
        if (!Array.isArray(generated.ideas) || !generated.ideas.length) throw new Error('Research produced no ideas');
        for (const candidate of generated.ideas.slice(0, state.config.maxIdeas)) {
          const current = assertRunning(id, signal);
          if (current.ideas.filter(i => !['discarded', 'delivered'].includes(i.status)).length >= current.config.maxQueuedIdeas) break;
          if (typeof candidate.title !== 'string' || !candidate.title.trim() || candidate.title.length > 200
            || typeof candidate.problem !== 'string' || !candidate.problem.trim()
            || typeof candidate.body !== 'string' || !candidate.body.trim() || candidate.body.length > 4000
            || !Array.isArray(candidate.acceptance) || !candidate.acceptance.length || candidate.acceptance.length > 20
            || candidate.acceptance.some(a => typeof a !== 'string' || !a.trim() || a.length > 1000)
            || candidate.acceptance.join('\n').length > 3600
            || !Array.isArray(candidate.evidenceIds) || !candidate.evidenceIds.length
            || candidate.evidenceIds.some(e => !sources.some(s => s.id === e))) throw new Error('Invalid evidence-backed idea');
          const key = candidate.title.toLowerCase().replace(/[^a-z0-9]/g, '');
          if (current.ideas.some(i => i.key === key)) continue;
          const evidenceIds = [...new Set(candidate.evidenceIds)].slice(0, 5);
          const idea = { id: uid('idea'), title: candidate.title, problem: candidate.problem, body: candidate.body,
            evidenceIds, key, sources: sources.filter(s => evidenceIds.includes(s.id)), queries, cycleId,
            createdAt: now(), status: 'grading', approved: false,
            acceptance: candidate.acceptance.map((text, i) => ({ id: 'AC-' + (i + 1), text })) };
          current.ideas.push(idea);
          write(id, current, 'idea.created', { ideaId: idea.id });
          try {
            const grades = [];
            for (const model of current.config.gradingModels) {
              grades.push(await gradeWithRetry(id, signal, brief, idea, model));
            }
            const graded = gradeIdea(grades, current.config.gradingModels, current.config, idea.sources.map(s => s.id));
            const latest = read(id);
            Object.assign(latest.ideas.find(i => i.id === idea.id), graded, {
              gradedAt: now(), error: null, gradingAttempts: 0, gradingRetryAt: null,
            });
            write(id, latest, 'idea.graded', { ideaId: idea.id });
          } catch (error) {
            const latest = read(id);
            blockIdeaGrading(latest.ideas.find(i => i.id === idea.id), error, now);
            write(id, latest, 'idea.blocked', { ideaId: idea.id, error: error.message });
            throw error;
          }
        }
        const latest = read(id);
        latest.research = { ...latest.research, state: 'completed', sources, queries, coverageErrors, finishedAt: now() };
        write(id, latest, 'research.completed');
      } catch (error) {
        const latest = read(id);
        latest.research = { ...latest.research, state: 'blocked', error: error.message };
        write(id, latest, 'research.blocked', { error: error.message });
        throw error;
      }
      return read(id);
    });
  }
  async function admit(id, ideaId, manual = false) {
    return exclusive(id, async signal => {
      const state = assertRunning(id, signal);
      const p = project(id);
      if (!p.kanban?.autopilot) throw new Error('Enable Kanban autopilot before starting Factory development');
      if (state.features.some(f => !terminal.has(f.state))) throw new Error('A Factory feature is already active');
      if (!manual && state.nextAdmissionAt > now()) return null;
      const eligible = state.ideas.filter(i => i.status === 'eligible' && (!ideaId || i.id === ideaId)
        && i.average >= state.config.selectThreshold
        && JSON.stringify((i.grades || []).map(g => g.model)) === JSON.stringify(state.config.gradingModels)
        && (state.config.selectionMode !== 'approval' || i.approved));
      eligible.sort((a, b) => b.average - a.average || a.createdAt - b.createdAt);
      const idea = eligible[0];
      if (!idea) {
        if (manual) throw new Error('No eligible approved idea matches the current grading settings; approve or re-grade an idea first');
        return null;
      }
      if (now() - idea.gradedAt > 30 * 86400000) throw new Error('Idea evidence has expired; research again');
      if ((p.backlog || []).length >= 500) throw new Error('Kanban board is full');
      const feature = { id: uid('feature'), ideaId: idea.id, title: idea.title,
        acceptance: clone(idea.acceptance), acceptanceRevision: uid('acceptance'),
        state: 'preparing', repairs: 0, noProgress: 0, reports: [], createdAt: now(),
        config: clone(state.config) };
      state.features.push(feature);
      idea.status = 'selected';
      state.nextAdmissionAt = now() + state.config.developmentHours * 3600000;
      write(id, state, 'feature.selected', { featureId: feature.id, manual });
      try {
        const prepared = await git.prepare({ id: feature.id, title: idea.title, remote: state.config.remote,
          baseBranch: state.config.baseBranch, signal });
        assertRunning(id, signal);
        const execution = mutateFeature(id, feature.id, prepared);
        const card = projects.addCard(id, {
          title: idea.title, body: idea.body, acceptance: idea.acceptance.map(a => a.id + ': ' + a.text).join('\n'),
          column: 'todo', assignee: 'ai', priority: 'p2', source: 'factory',
          score: idea.average, factory: { featureId: feature.id, checkout: execution.checkout },
          model: state.config.implementationModel, verifyCommand: state.config.verifyCommand,
        });
        if (!card) throw new Error('Cannot create Factory work item');
        mutateFeature(id, feature.id, { cardId: card.id, state: 'queued' });
      } catch (error) {
        if (read(id).features.find(f => f.id === feature.id)?.state !== 'cancelled') {
          mutateFeature(id, feature.id, { state: 'blocked', error: error.message });
        }
        throw error;
      }
      return read(id).features.find(f => f.id === feature.id);
    });
  }
  function canRun(id, card) {
    if (!card.factory) return true;
    const state = read(id);
    const feature = state.features.find(f => f.id === card.factory.featureId);
    return !!(state.config.enabled && !state.config.paused && !active.has(id)
      && feature && ['queued', 'rework_pending'].includes(feature.state)
      && feature.cardId === card.id && !card.lockedByUser && card.assignee !== 'human' && !card.claimedBy?.startsWith('user:'));
  }
  async function execute(id, card) {
    if (!canRun(id, card)) throw new Error('Factory card is not runnable');
    return exclusive(id, async signal => {
      let feature = read(id).features.find(f => f.id === card.factory.featureId);
      const config = feature.config;
      const ensure = () => {
        assertRunning(id, signal);
        const currentCard = projects.card(id, card.id);
        if (!currentCard || currentCard.lockedByUser || currentCard.assignee === 'human' || currentCard.claimedBy?.startsWith('user:')) {
          throw new Error('Factory card was locked, removed or assigned to a human');
        }
        if (currentCard.acceptance !== feature.acceptance.map(a => a.id + ': ' + a.text).join('\n')) {
          throw new Error('Acceptance criteria changed; cancel and admit a revised idea');
        }
      };
      const ask = request => { ensure(); return call(id, signal, request); };
      try {
        ensure();
        feature = mutateFeature(id, feature.id, { state: 'implementing', error: null });
        await runtime.implement({ feature, card, config, signal, call: ask, ensure });
        ensure();
        const published = await git.publish(feature, { signal });
        feature = mutateFeature(id, feature.id, { publishedSha: published.sha, files: published.files, state: 'testing' });
        projects.transition(id, card.id, 'review');
        const fingerprint = await git.fingerprint(feature);
        const result = await runtime.test({ feature, card, config, signal, call: ask, ensure });
        ensure();
        if (fingerprint !== await git.fingerprint(feature) || await git.head(feature) !== published.sha) {
          throw new Error('Tester changed the candidate checkout; independent evidence invalidated');
        }
        const report = validateTestReport(result.report, feature.acceptance, result.evidence, published.sha);
        if (!result.mechanical?.ok) {
          if (result.mechanical?.timedOut || result.mechanical?.exitCode === 127) {
            throw new Error('Independent verifier environment failed or timed out; resolve it before resuming');
          }
          report.ok = false;
          if (report.criteria.every(c => c.status === 'pass')) {
            report.criteria[0] = { ...report.criteria[0], status: 'fail',
              observed: 'Required mechanical verification failed; fix the recorded check output before completing.' };
          }
        }
        const reports = [...feature.reports, { ...report, evidence: result.evidence, at: now() }];
        if (report.ok) {
          if (await git.remoteHead(feature) !== published.sha) throw new Error('Remote branch changed after testing');
          ensure();
          feature = mutateFeature(id, feature.id, { reports, state: 'verified', verifiedSha: published.sha,
            pending: [], pendingSignature: null, error: null });
          projects.complete(id, card.id, feature);
          mutateFeature(id, feature.id, { state: 'completed' }, 'feature.completed');
          const completed = read(id);
          completed.ideas.find(i => i.id === feature.ideaId).status = 'delivered';
          write(id, completed, 'idea.delivered', { ideaId: feature.ideaId });
        } else {
          const pending = report.criteria.filter(c => c.status !== 'pass');
          const signature = JSON.stringify(pending.map(c => [c.id, c.observed]));
          const noProgress = feature.pendingSignature === signature ? feature.noProgress + 1 : 0;
          const repairs = feature.repairs + 1;
          const state = pending.some(c => ['blocked', 'unverified'].includes(c.status)) ? 'blocked'
            : repairs >= config.maxRepairCycles || noProgress >= config.maxNoProgressCycles ? 'paused' : 'rework_pending';
          feature = mutateFeature(id, feature.id, { reports, pending, pendingSignature: signature, repairs, noProgress, state });
          projects.rework(id, card.id, pending, state !== 'rework_pending');
        }
      } catch (error) {
        const latest = read(id).features.find(f => f.id === feature.id);
        if (latest?.state !== 'cancelled') {
          mutateFeature(id, feature.id, { state: signal.aborted ? 'paused' : 'blocked', error: error.message });
          projects.block(id, card.id, error.message);
        }
        console.warn('[factory] feature blocked:', error.message);
      }
    });
  }
  function decision(id, ideaId, action) {
    project(id);
    if (active.has(id)) throw new Error('Wait for the current Factory operation before changing an idea');
    const state = read(id);
    const idea = state.ideas.find(i => i.id === ideaId);
    if (!idea) throw new Error('Idea not found');
    if (action === 'approve' && idea.status === 'eligible') idea.approved = true;
    else if (action === 'discard' && ['eligible', 'held', 'grading_blocked'].includes(idea.status)) idea.status = 'discarded';
    else if (action === 'restore' && idea.status === 'discarded') { idea.status = 'held'; idea.approved = false; }
    else throw new Error('Decision is not valid for this idea');
    write(id, state, 'idea.decision', { ideaId, action });
  }
  async function regrade(id, ideaId) {
    return exclusive(id, async signal => {
      const state = assertRunning(id, signal);
      const idea = state.ideas.find(i => i.id === ideaId);
      if (!idea || ['selected', 'delivered'].includes(idea.status)) throw new Error('Idea cannot be re-graded');
      const brief = await runtime.brief(project(id), state.config);
      try {
        const grades = [];
        for (const model of state.config.gradingModels) {
          grades.push(await gradeWithRetry(id, signal, brief, idea, model));
        }
        const result = gradeIdea(grades, state.config.gradingModels, state.config, idea.sources.map(s => s.id));
        const latest = read(id);
        const updated = latest.ideas.find(i => i.id === ideaId);
        updated.history = [...(updated.history || []), { grades: updated.grades, average: updated.average, gradedAt: updated.gradedAt }].slice(-10);
        Object.assign(updated, result, {
          gradedAt: now(), approved: false, error: null, gradingAttempts: 0, gradingRetryAt: null,
        });
        write(id, latest, 'idea.regraded', { ideaId });
        return updated;
      } catch (error) {
        const latest = read(id);
        blockIdeaGrading(latest.ideas.find(i => i.id === ideaId), error, now);
        write(id, latest, 'idea.blocked', { ideaId, error: error.message });
        throw error;
      }
    });
  }
  function control(id, action, featureId) {
    project(id);
    const state = read(id);
    if (!['pause', 'resume', 'cancel', 'disable'].includes(action)) throw new Error('Invalid Factory control');
    if (action === 'resume' && active.has(id)) throw new Error('Wait for the current operation to stop');
    if (featureId) {
      const feature = state.features.find(f => f.id === featureId);
      if (!feature || terminal.has(feature.state)) throw new Error('No active feature found');
      if (action === 'resume' && (!feature.cardId || !feature.checkout)) {
        throw new Error('Feature preparation did not finish. Cancel it and start the idea again.');
      }
      if (action === 'resume') state.config.paused = false;
      feature.state = action === 'cancel' ? 'cancelled' : action === 'resume' ? 'queued' : 'paused';
      if (action === 'resume') { feature.repairs = 0; feature.noProgress = 0; feature.error = null; }
      if (feature.cardId) {
        const card = projects.card(id, feature.cardId);
        if (action === 'resume' && (!card || card.lockedByUser || card.claimedBy?.startsWith('user:'))) {
          throw new Error('Unlock the Factory card before resuming');
        }
      }
      if (action === 'cancel') {
        const idea = state.ideas.find(i => i.id === feature.ideaId);
        if (idea) idea.status = 'eligible';
      }
    } else {
      if (action === 'cancel') throw new Error('Select a feature to cancel');
      state.config.paused = action !== 'resume';
      if (action === 'disable') state.config.enabled = false;
    }
    write(id, state, 'control.' + action, { featureId });
    if (action !== 'resume') active.get(id)?.abort(new Error('Factory ' + action));
    if (featureId) {
      const feature = state.features.find(f => f.id === featureId);
      const card = feature.cardId && projects.card(id, feature.cardId);
      if (card && !card.lockedByUser && !card.claimedBy?.startsWith('user:')) {
        projects.rework(id, feature.cardId, feature.pending || [], action !== 'resume');
      }
    }
  }
  async function tick() {
    for (const p of projects.all()) {
      try {
        const state = read(p.id);
        if (!state.config.enabled || state.config.paused || active.has(p.id)) continue;
        const activeFeature = state.features.find(f => !terminal.has(f.state));
        if (activeFeature) {
          if (['implementing', 'testing', 'preparing', 'verified'].includes(activeFeature.state)) {
            await exclusive(p.id, async () => {
              const linkedCard = activeFeature.cardId ? projects.card(p.id, activeFeature.cardId)
                : (project(p.id).backlog || []).find(card => card.factory?.featureId === activeFeature.id);
              mutateFeature(p.id, activeFeature.id, { state: 'blocked', cardId: linkedCard?.id || activeFeature.cardId,
                error: 'Interrupted operation; inspect branch and resume explicitly' });
              if (linkedCard) projects.block(p.id, linkedCard.id, 'Interrupted Factory operation');
            });
          }
          continue;
        }
        const blockedIdea = state.ideas.find(idea => idea.status === 'grading_blocked'
          && idea.gradingRetryAt != null && idea.gradingRetryAt <= now());
        if (blockedIdea) await regrade(p.id, blockedIdea.id);
        if (!state.nextResearchAt || state.nextResearchAt <= now()) {
          await research(p.id);
        }
        if (!state.nextAdmissionAt || state.nextAdmissionAt <= now()) await admit(p.id);
      } catch (error) {
        console.warn('[factory] scheduled operation failed:', error.message);
      }
    }
  }
  function kickstart(id) {
    const state = read(id);
    if (!state.config.enabled || state.config.paused || active.has(id)
      || (state.nextResearchAt && state.nextResearchAt > now())) return false;
    queueMicrotask(() => research(id).catch(error => console.warn('[factory] initial research failed:', error.message)));
    return true;
  }
  return {
    get: id => { const p = project(id); return withProjectRepositoryDefaults(read(id), p); }, configure, suggestSettings, research, admit, canRun, execute, decision, regrade, control, tick,
    kickstart,
    stop: () => { for (const controller of active.values()) controller.abort(new Error('Factory shutting down')); },
    isActive: id => active.has(id),
  };
}
