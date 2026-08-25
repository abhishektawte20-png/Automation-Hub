import { tierWeight } from '../methodology/index.js';

/**
 * Confidence model.
 *
 * A score is built from four things, in descending order of importance:
 *   1. The tier of the source. A government registry is not a blog.
 *   2. Whether independent sources agree. Two tiers agreeing is the strongest
 *      signal available short of a human.
 *   3. Whether any source disagrees. A conflict is a much bigger negative than
 *      agreement is a positive, because a conflict means at least one source is
 *      wrong and we do not know which.
 *   4. Age. A fact read from a ten-year-old archive snapshot is worth less.
 *
 * The number is a decision aid for routing to review, not a probability. It is
 * calibrated against the golden set (`hub eval`), which is what makes the
 * threshold meaningful.
 */
export function scoreObservation(methodology, obs) {
  if (typeof obs.confidence === 'number') return clamp(obs.confidence);
  return clamp(tierWeight(methodology, obs.sourceType));
}

export function scoreGroup(methodology, { winner, agreeing, conflicting, domain, ageDays = 0 }) {
  const c = methodology.confidence;
  let score = scoreObservation(methodology, winner);

  // Independent agreement: only count distinct source TYPES, so three pages of
  // one website do not masquerade as three sources.
  const agreeingTiers = new Set(agreeing.map((o) => o.sourceType));
  agreeingTiers.delete(winner.sourceType);
  if (agreeingTiers.size > 0) {
    score += Math.min(agreeingTiers.size * c.agreementBonus, c.maxAgreementBonus);
  }

  if (conflicting.length > 0) {
    // Weight the penalty by how credible the dissenting source is: a registry
    // disagreeing matters far more than a directory disagreeing.
    const strongestDissent = Math.max(
      ...conflicting.map((o) => tierWeight(methodology, o.sourceType)),
    );
    score -= c.conflictPenalty * strongestDissent;
  }

  if (domain && winner.sourceUrl && isOnDomain(winner.sourceUrl, domain)) {
    score += c.officialDomainBonus;
  }

  if (ageDays > 365) {
    const years = ageDays / 365;
    score -= Math.min(years * c.staleSourcePenaltyPerYear, c.maxStalePenalty);
  }

  return clamp(score);
}

function isOnDomain(url, domain) {
  try {
    return new URL(url).hostname.replace(/^www\./, '').endsWith(domain);
  } catch {
    return false;
  }
}

export function clamp(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, Number(value.toFixed(4))));
}
