import crypto from 'node:crypto';

const CORE_NAMES = new Set([
  'fauna_tool_search', 'fauna_retrieve_output', 'fauna_ask_user_decision',
  'fauna_research_sources', 'fauna_plan', 'fauna_substep',
]);

function normalizedDefinition(definition) {
  const fn = definition?.function || definition || {};
  return {
    name: fn.name || '',
    summary: fn.description || '',
    schema: fn.parameters || { type: 'object', properties: {} },
  };
}

function defaultEffect(name) {
  if (/fetch|search|read|get|list|recall|diagnostic|status|sources/.test(name)) return 'read';
  if (/browser|mouse|keyboard/.test(name)) return 'ui_interaction';
  if (/write|patch|replace|rename|create|delete|apply/.test(name)) return 'workspace_write';
  if (/send|publish|deploy|comment|notification/.test(name)) return 'external_write';
  return 'none';
}

export function descriptorFromTool(definition, metadata = {}) {
  const tool = normalizedDefinition(definition);
  return Object.freeze({
    name: tool.name,
    summary: tool.summary,
    schemaRef: metadata.schemaRef || tool.name,
    schemaVersion: crypto.createHash('sha256').update(JSON.stringify(tool.schema)).digest('hex').slice(0, 16),
    cluster: metadata.cluster || 'custom',
    aliases: Object.freeze(metadata.aliases || []),
    deferred: metadata.deferred ?? !CORE_NAMES.has(tool.name),
    parallelSafe: metadata.parallelSafe ?? defaultEffect(tool.name) === 'read',
    effect: metadata.effect || defaultEffect(tool.name),
    resultKind: metadata.resultKind || 'structured',
    cachePolicy: metadata.cachePolicy || (defaultEffect(tool.name) === 'read' ? 'fresh' : 'none'),
    permissionPolicy: metadata.permissionPolicy || 'tool',
    definition,
  });
}

export class ToolCatalog {
  constructor(definitions = [], metadata = {}) {
    this.descriptors = definitions
      .map(definition => descriptorFromTool(definition, metadata[normalizedDefinition(definition).name] || {}))
      .filter(descriptor => descriptor.name);
    this.byName = new Map(this.descriptors.map(descriptor => [descriptor.name, descriptor]));
    this.version = crypto.createHash('sha256').update(this.descriptors.map(item => `${item.name}:${item.schemaVersion}:${item.summary}`).join('\n')).digest('hex').slice(0, 16);
  }

  visible(policyAllows = () => true) {
    return this.descriptors.filter(descriptor => policyAllows(descriptor.name, descriptor));
  }

  core(policyAllows = () => true) {
    return this.visible(policyAllows).filter(descriptor => !descriptor.deferred);
  }

  definitions(names, policyAllows = () => true) {
    const wanted = new Set(names || []);
    return this.visible(policyAllows).filter(item => wanted.has(item.name)).map(item => item.definition);
  }
}
