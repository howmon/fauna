function tokenize(value) {
  return String(value || '').toLowerCase().match(/[a-z0-9][a-z0-9_-]+/g) || [];
}

function scoreDescriptor(descriptor, queryTerms) {
  const name = new Set(tokenize(descriptor.name.replace(/^fauna_/, '')));
  const aliases = new Set((descriptor.aliases || []).flatMap(tokenize));
  const summary = new Set(tokenize(descriptor.summary));
  const cluster = new Set(tokenize(descriptor.cluster));
  let score = 0;
  for (const term of queryTerms) {
    if (name.has(term)) score += 8;
    if (aliases.has(term)) score += 6;
    if (cluster.has(term)) score += 4;
    if (summary.has(term)) score += 2;
  }
  return score;
}

export function searchToolCatalog(catalog, query, { limit = 5, policyAllows = () => true } = {}) {
  const terms = tokenize(query);
  if (!terms.length) return [];
  return catalog.visible(policyAllows)
    .map(descriptor => ({ descriptor, score: scoreDescriptor(descriptor, terms) }))
    .filter(result => result.score > 0)
    .sort((left, right) => right.score - left.score || left.descriptor.name.localeCompare(right.descriptor.name))
    .slice(0, Math.max(1, Math.min(10, limit)))
    .map(({ descriptor, score }) => ({ name: descriptor.name, summary: descriptor.summary, cluster: descriptor.cluster, score }));
}
