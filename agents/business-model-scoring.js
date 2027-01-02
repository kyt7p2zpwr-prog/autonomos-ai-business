export const BUSINESS_MODEL_TYPES = [
  "software_or_api", "digital_assets", "content", "licensing", "subscription",
  "services", "affiliate_or_commission", "marketplace", "advertising",
  "partnerships", "other_legal_models",
];

const WEIGHTS = {
  demand: 20,
  evidence_quality: 20,
  delivery_readiness: 15,
  margin_potential: 15,
  distribution_access: 10,
  legal_clarity: 10,
  cost_efficiency: 10,
};

function validRating(value) {
  return Number.isFinite(value) && value >= 0 && value <= 5;
}

/**
 * Scores only structured opportunity evidence linked to stored research rows.
 * Each item must include sourceEvidenceIds that resolve to research_evidence
 * records for the same business. This proves provenance linkage, not that a
 * source independently proves demand; agent ratings remain analytical inputs.
 */
export function scoreBusinessModels(opportunities = [], validEvidenceIds = new Set()) {
  const assessments = new Map(BUSINESS_MODEL_TYPES.map(type => [type, []]));
  for (const opportunity of opportunities) {
    const evidence = Array.isArray(opportunity?.evidence) ? opportunity.evidence : [];
    for (const item of evidence) {
      const model = item?.revenueModel || item?.model;
      const sourceIds = Array.isArray(item?.sourceEvidenceIds) ? item.sourceEvidenceIds : [];
      const hasStoredSource = sourceIds.some(id => validEvidenceIds.has(id));
      if (!hasStoredSource || !assessments.has(model) || !item?.metrics || typeof item.metrics !== "object") continue;
      const metrics = {};
      for (const key of Object.keys(WEIGHTS)) {
        if (validRating(item.metrics[key])) metrics[key] = item.metrics[key];
      }
      if (Object.keys(metrics).length) assessments.get(model).push(metrics);
    }
  }

  return BUSINESS_MODEL_TYPES.map(model => {
    const rows = assessments.get(model);
    const totals = {};
    for (const key of Object.keys(WEIGHTS)) {
      const values = rows.map(row => row[key]).filter(validRating);
      if (values.length) totals[key] = values.reduce((sum, value) => sum + value, 0) / values.length;
    }
    const available = Object.keys(totals);
    const weightAvailable = available.reduce((sum, key) => sum + WEIGHTS[key], 0);
    const weighted = available.reduce((sum, key) => sum + totals[key] * WEIGHTS[key], 0);
    const coverage = available.length / Object.keys(WEIGHTS).length;
    const sufficientlySupported = available.length >= 4 && coverage >= 0.55;
    return {
      model,
      score: sufficientlySupported && weightAvailable > 0
        ? Math.round((weighted / weightAvailable) * 20 * 100) / 100
        : null,
      evidenceCount: rows.length,
      dimensionsCovered: available.length,
      coverage: Math.round(coverage * 100),
      confidence: sufficientlySupported ? (coverage >= 0.85 ? "medium" : "low") : "insufficient",
      metrics: totals,
      status: sufficientlySupported ? "scored" : "insufficient_evidence",
    };
  }).sort((a, b) => {
    if (a.score === null && b.score === null) return a.model.localeCompare(b.model);
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  });
}
