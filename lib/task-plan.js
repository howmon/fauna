import { findCycle } from './ticket-plan.js';

export function planFrontier(items) {
  const completed = new Set(items.filter(item => item.status === 'completed').map(item => item.id));
  const ready = [];
  const blocked = [];
  for (const item of items) {
    if (completed.has(item.id) || item.status === 'cancelled') continue;
    const waitingFor = (item.dependsOn || []).filter(id => !completed.has(id));
    if (waitingFor.length) blocked.push({ id: item.id, waitingFor });
    else ready.push(item.id);
  }

  return { ready, blocked };
}

export function planRecovery(items, failures, coverage, revision) {
  const reusable = coverage?.shadowAssessment?.outcomes
    .filter(item => item.status === 'satisfied' && item.reason === 'current_check')
    .map(item => ({ id: item.id, evidenceIds: item.evidenceIds })) || [];
  const failedChecks = [...failures.values()].map(({ kind, callId, failedAt, attempts, check }) => ({
    kind, callId, attempts, ...check,
    next: failedAt !== revision ? 'recheck' : attempts > 1 ? 'change_approach' : 'diagnose',
  }));
  return {
    ...planFrontier(items),
    failedChecks,
    reusable,
    pendingRequirements: coverage?.unresolved || [],
    next: 'Call IDs are references only. Do not retrieve expired output. Diagnose failures, then rerun the original checks in their working directory after fixes. Never repeat mutations or execute redacted or incomplete commands. Preserve step IDs and prerequisites and continue remaining work.',
  };
}

export function validatePlanDependencies(items, previous) {
  const byId = new Map(items.map(item => [item.id, item]));
  if (byId.size !== items.length) return 'Plan contains duplicate step IDs.';
  if (previous?.some(item => item.dependsOn?.length)) {
    for (const prior of previous) {
      const item = byId.get(prior.id);
      if (item?.title !== prior.title) return `Keep step ${prior.id} and its original title in the active plan.`;
      if (item.dependsOn === undefined && prior.dependsOn) item.dependsOn = prior.dependsOn.slice();
      if (prior.dependsOn?.some(id => !item.dependsOn?.includes(id))) {
        return `Do not remove a prerequisite of step ${prior.id}.`;
      }
    }
  }
  const graph = new Map();
  for (const item of items) {
    const dependencies = item.dependsOn || [];
    if (new Set(dependencies).size !== dependencies.length) return `Step ${item.id} has duplicate prerequisites.`;
    for (const id of dependencies) {
      if (id === item.id) return `Step ${id} cannot depend on itself.`;
      if (!byId.has(id)) return `Step ${item.id} has unknown prerequisite ${id}.`;
    }
    graph.set(item.id, dependencies);
  }
  const cycle = findCycle(graph);
  if (cycle) return `Plan dependency cycle: ${cycle.join(' -> ')}.`;
  for (const item of items) {
    if (item.status === 'cancelled') continue;
    for (const id of graph.get(item.id)) {
      const status = byId.get(id).status;
      if (status === 'cancelled' || (item.status !== 'not-started' && status !== 'completed')) {
        return `Step ${item.id} requires completed prerequisite ${id} (currently ${status}).`;
      }
    }
  }
  return null;
}
