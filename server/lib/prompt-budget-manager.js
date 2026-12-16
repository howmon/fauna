const DEFAULTS = {
  conversational: 32_000,
  research: 64_000,
  engineering: 96_000,
  autonomous: 128_000,
};

export function estimateTokens(value) {
  if (value == null) return 0;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(text.length / 4);
}

export class PromptBudgetManager {
  constructor({ contextTokens, completionReserve = 8_000, estimate = estimateTokens, resultFraction = 0.25 } = {}) {
    this.contextTokens = contextTokens || DEFAULTS.engineering;
    this.completionReserve = completionReserve;
    this.estimate = estimate;
    this.resultFraction = resultFraction;
  }

  allocate({ profile = 'engineering', system = '', schemas = [], recent = [], summary = '', evidence = [] } = {}) {
    const ceiling = Math.min(this.contextTokens, DEFAULTS[profile] || this.contextTokens);
    const fixed = {
      system: this.estimate(system),
      schemas: this.estimate(schemas),
      recent: this.estimate(recent),
      summary: this.estimate(summary),
      completionReserve: this.completionReserve,
    };
    const fixedTotal = Object.values(fixed).reduce((sum, value) => sum + value, 0);
    const evidenceBudget = Math.max(0, ceiling - fixedTotal);
    const perResult = Math.max(0, Math.floor(evidenceBudget * this.resultFraction));
    const projectedEvidence = [];
    let remaining = evidenceBudget;
    for (let index = evidence.length - 1; index >= 0; index--) {
      const item = evidence[index];
      const originalTokens = this.estimate(item);
      const allowedTokens = Math.min(originalTokens, perResult, remaining);
      if (allowedTokens <= 0) continue;
      const text = typeof item === 'string' ? item : JSON.stringify(item);
      projectedEvidence.unshift(text.slice(0, allowedTokens * 4));
      remaining -= allowedTokens;
    }
    return {
      ceiling,
      categories: { ...fixed, evidence: evidenceBudget - remaining },
      evidenceBudget,
      perResult,
      remaining,
      projectedEvidence,
      estimatedTotal: ceiling - remaining,
    };
  }
}
