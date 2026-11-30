export const FACTORY_DEFAULTS = Object.freeze({
  enabled: false, paused: false, sourceId: '__rootpath__', remote: '', baseBranch: '',
  goals: '', exclusions: '', researchHours: 168, developmentHours: 168,
  selectionMode: 'automatic', gradingModels: [], implementationModel: '', testerModel: '',
  selectThreshold: 75, discardThreshold: 50, maxIdeas: 10, maxQueuedIdeas: 50,
  maxRepairCycles: 5, maxNoProgressCycles: 2, dailyTokens: 200000,
  maxCallTokens: 8000, maxRunMinutes: 30, verifyCommand: '', setupCommand: '', devCommand: '', devPort: 5173,
  allowScripts: false, allowPush: false, browser: false,
});

export function factoryConfig(input = {}) {
  const config = { ...FACTORY_DEFAULTS, ...input };
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(FACTORY_DEFAULTS, key)) throw new Error('Unknown Factory setting: ' + key);
  }
  for (const key of ['enabled', 'paused', 'allowScripts', 'allowPush', 'browser']) {
    if (typeof config[key] !== 'boolean') throw new Error(key + ' must be a boolean');
  }
  for (const key of ['sourceId', 'remote', 'baseBranch', 'goals', 'exclusions',
    'implementationModel', 'testerModel', 'verifyCommand', 'setupCommand', 'devCommand']) {
    if (typeof config[key] !== 'string' || config[key].length > 4000) throw new Error('Invalid ' + key);
    config[key] = config[key].trim();
  }
  for (const [key, min, max] of [
    ['researchHours', 1, 8760], ['developmentHours', 1, 8760],
    ['selectThreshold', 0, 100], ['discardThreshold', 0, 100],
    ['maxIdeas', 1, 10], ['maxQueuedIdeas', 1, 50], ['maxRepairCycles', 1, 20],
    ['maxNoProgressCycles', 1, 10], ['dailyTokens', 1000, 10000000],
    ['maxCallTokens', 1000, 16000], ['maxRunMinutes', 1, 120], ['devPort', 1024, 65535],
  ]) {
    if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error('Invalid ' + key);
  }
  if (config.discardThreshold >= config.selectThreshold) throw new Error('Discard threshold must be below selection threshold');
  if (!['automatic', 'approval'].includes(config.selectionMode)) throw new Error('Invalid selection mode');
  if (!Array.isArray(config.gradingModels) || config.gradingModels.some(m => typeof m !== 'string' || !m.trim())) {
    throw new Error('Grading models must be model IDs');
  }
  if (new Set(config.gradingModels).size !== config.gradingModels.length) throw new Error('Grading models must be distinct');
  if (config.enabled && (config.gradingModels.length < 2 || config.gradingModels.length > 5
    || !config.implementationModel || !config.testerModel || !config.remote || !config.baseBranch)) {
    throw new Error('Factory requires a remote, base branch, two to five distinct graders, implementation model and tester model');
  }
  if (config.enabled && (!config.allowScripts || !config.allowPush || !config.verifyCommand)) {
    throw new Error('Enable requires explicit repository-script and feature-branch-push consent and a verification command');
  }
  return config;
}

export const GRADE_WEIGHTS = Object.freeze({
  value: 0.25, demand: 0.20, fit: 0.20, differentiation: 0.10, feasibility: 0.15, safety: 0.10,
});

export function parseFactoryJson(text) {
  if (typeof text !== 'string') throw new Error('Expected JSON text');
  return JSON.parse(text.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, ''));
}

export function gradeIdea(grades, models, config, evidenceIds) {
  if (grades.length !== models.length || new Set(models).size !== models.length || models.length < 2) {
    throw new Error('Every distinct grader must return a result');
  }
  const scored = models.map(model => {
    const grade = grades.find(g => g.model === model);
    if (!grade || typeof grade.rationale !== 'string' || !grade.rationale.trim()
      || typeof grade.criticalRisk !== 'boolean' || !Array.isArray(grade.evidenceIds)
      || !grade.evidenceIds.length || grade.evidenceIds.some(id => !evidenceIds.includes(id))) {
      throw new Error('Invalid grade or unsupported evidence: ' + model);
    }
    let score = 0;
    for (const [dimension, weight] of Object.entries(GRADE_WEIGHTS)) {
      const value = grade.scores?.[dimension];
      if (!Number.isInteger(value) || value < 0 || value > 10) throw new Error('Invalid grade dimension: ' + dimension);
      score += value * weight * 10;
    }
    return { ...grade, score };
  });
  const average = scored.reduce((sum, grade) => sum + grade.score, 0) / scored.length;
  const spread = Math.max(...scored.map(g => g.score)) - Math.min(...scored.map(g => g.score));
  const status = scored.some(g => g.criticalRisk) || spread > 25 ? 'held'
    : average >= config.selectThreshold ? 'eligible'
      : average < config.discardThreshold ? 'discarded' : 'held';
  return { grades: scored, average, spread, status };
}

export function validateTestReport(report, acceptance, evidence, sha) {
  if (!report || report.sha !== sha || !Array.isArray(report.criteria)
    || report.criteria.length !== acceptance.length) throw new Error('Tester report is missing criteria or uses a stale commit');
  const seen = new Set();
  for (const result of report.criteria) {
    if (seen.has(result.id) || !acceptance.some(a => a.id === result.id)
      || !['pass', 'fail', 'blocked', 'unverified'].includes(result.status)
      || typeof result.observed !== 'string' || !result.observed.trim()
      || !Array.isArray(result.evidenceIds) || !result.evidenceIds.length
      || result.evidenceIds.some(id => !evidence.some(e => e.id === id && e.sha === sha
        && (result.status !== 'pass' || e.ok)))) {
      throw new Error('Invalid criterion or evidence: ' + result.id);
    }
    seen.add(result.id);
  }
  return { ...report, ok: report.criteria.every(c => c.status === 'pass') };
}
