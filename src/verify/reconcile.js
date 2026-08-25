import { groupByField } from '../collect/observation.js';
import { fieldSpec, thresholdFor, tierWeight } from '../methodology/index.js';
import { normalizeForCompare, similarity, uniqueStrings } from '../util/text.js';
import { scoreGroup, scoreObservation } from './confidence.js';
import { corroborateStartDate } from '../extract/deterministic.js';

/**
 * Turn many observations into one stored value per field.
 *
 * This is where "the last writer wins" is replaced by an explicit decision that
 * can be inspected afterwards: which sources agreed, which disagreed, why this
 * value was chosen, and whether a human needs to look.
 */
export function reconcile(methodology, observations, { domain, facts = {} } = {}) {
  const grouped = groupByField(observations);
  const resolved = {};

  for (const [field, group] of grouped) {
    // Internal fields (underscore-prefixed) are working state for other rules,
    // not part of the delivered record.
    if (field.startsWith('_')) continue;
    const spec = fieldSpec(methodology, field);
    if (!spec) continue;

    resolved[field] =
      spec.type === 'string[]' || spec.type === 'object'
        ? mergeCollection(methodology, field, group, { domain })
        : pickScalar(methodology, field, group, { domain });
  }

  applyCrossFieldChecks(methodology, resolved, { grouped, facts });

  for (const [field, entry] of Object.entries(resolved)) {
    const threshold = thresholdFor(methodology, field);
    entry.needsReview = entry.confidence < threshold || entry.forceReview === true;
    entry.threshold = threshold;
  }

  return resolved;
}

/**
 * Scalar fields: one value must win. Candidates are bucketed by normalised
 * value so that "Acme Ltd" and "acme ltd." are treated as the same claim.
 */
function pickScalar(methodology, field, group, { domain }) {
  const buckets = new Map();

  for (const obs of group) {
    const key = bucketKey(field, obs.value);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(obs);
  }

  const ranked = [...buckets.entries()]
    .map(([key, members]) => {
      const best = members
        .slice()
        .sort((a, b) => scoreObservation(methodology, b) - scoreObservation(methodology, a))[0];
      const distinctTiers = new Set(members.map((m) => m.sourceType)).size;
      return {
        key,
        members,
        best,
        // Ranking weight: source quality first, corroboration as a tiebreak.
        weight: scoreObservation(methodology, best) + (distinctTiers - 1) * 0.05,
      };
    })
    .sort((a, b) => b.weight - a.weight);

  const winner = ranked[0];
  const losers = ranked.slice(1);

  // Near-duplicates (a name with and without "Ltd") are not real conflicts.
  const realConflicts = losers.filter((other) => !isNearDuplicate(field, winner.best.value, other.best.value));

  const confidence = scoreGroup(methodology, {
    winner: winner.best,
    agreeing: winner.members,
    conflicting: realConflicts.map((entry) => entry.best),
    domain,
  });

  return {
    value: winner.best.value,
    confidence,
    sourceUrl: winner.best.sourceUrl,
    sourceType: winner.best.sourceType,
    method: winner.best.method,
    evidence: winner.best.evidence,
    supportingSources: uniqueStrings(winner.members.map((m) => m.sourceType)),
    conflicts: realConflicts.length
      ? realConflicts.map((entry) => ({
          value: entry.best.value,
          source_type: entry.best.sourceType,
          source_url: entry.best.sourceUrl,
          method: entry.best.method,
          evidence: entry.best.evidence,
        }))
      : null,
  };
}

/**
 * List and map fields: sources add to each other rather than compete. A social
 * handle found by one collector and a second found by another are both true.
 */
function mergeCollection(methodology, field, group, { domain }) {
  const spec = fieldSpec(methodology, field);
  const ordered = group
    .slice()
    .sort((a, b) => scoreObservation(methodology, b) - scoreObservation(methodology, a));

  let value;
  if (spec.type === 'object') {
    value = {};
    for (const obs of ordered) {
      if (!obs.value || typeof obs.value !== 'object') continue;
      for (const [key, entry] of Object.entries(obs.value)) {
        if (value[key] === undefined) value[key] = entry;
      }
    }
  } else {
    value = uniqueStrings(
      ordered.flatMap((obs) => (Array.isArray(obs.value) ? obs.value : [obs.value])),
      { max: spec.maxItems ?? 25 },
    );
  }

  const best = ordered[0];
  const distinctTiers = new Set(ordered.map((o) => o.sourceType));
  const confidence = scoreGroup(methodology, {
    winner: best,
    agreeing: ordered,
    conflicting: [],
    domain,
  });

  return {
    value,
    // Merged collections are as good as their best contributor, with a small
    // discount when the whole list rests on one weak source.
    confidence: distinctTiers.size === 1 && tierWeight(methodology, best.sourceType) < 0.6
      ? Math.max(0, confidence - 0.05)
      : confidence,
    sourceUrl: best.sourceUrl,
    sourceType: best.sourceType,
    method: best.method,
    evidence: best.evidence,
    supportingSources: [...distinctTiers],
    conflicts: null,
  };
}

/** Checks that only make sense once several fields are known. */
function applyCrossFieldChecks(methodology, resolved, { grouped, facts }) {
  // --- founding date against domain age and archive history ----------------
  const domainRegistered = firstValue(grouped, '_domain_registered');
  const firstArchived = firstValue(grouped, '_first_archived');
  const startDate = resolved.start_date;

  if (startDate) {
    const check = corroborateStartDate({
      startDate: startDate.value,
      domainRegistered,
      firstArchived,
    });
    if (check) {
      startDate.confidence = Math.max(0, Math.min(1, startDate.confidence + check.adjustment));
      startDate.notes = check.notes;
      if (check.adjustment < 0) startDate.forceReview = true;
    }
  }

  // --- a company name that looks nothing like its own domain ---------------
  if (resolved.company_name && facts.domain) {
    const agreement = similarity(String(resolved.company_name.value), facts.domain.split('.')[0]);
    if (agreement < 0.2) {
      resolved.company_name.notes = [
        ...(resolved.company_name.notes || []),
        'name and domain have little in common — verify this is the right company',
      ];
      resolved.company_name.confidence = Math.max(0, resolved.company_name.confidence - 0.08);
    }
  }

  // --- an executive name must not have come from thin air -------------------
  // If the only support for c_level_name is the model, hold it at review level
  // regardless of score: this field does the most damage when wrong.
  if (resolved.c_level_name && resolved.c_level_name.sourceType === 'llm_inference') {
    resolved.c_level_name.forceReview = true;
    resolved.c_level_name.notes = [
      ...(resolved.c_level_name.notes || []),
      'executive name rests on model extraction alone',
    ];
  }

  // --- email pattern must be on the company's own domain --------------------
  if (resolved.email_pattern && facts.domain) {
    const patternHost = String(resolved.email_pattern.value).split('@')[1] || '';
    if (patternHost && !patternHost.endsWith(facts.domain.replace(/^www\./, ''))) {
      resolved.email_pattern.forceReview = true;
      resolved.email_pattern.notes = [
        ...(resolved.email_pattern.notes || []),
        `pattern host "${patternHost}" is not the company's domain`,
      ];
    }
  }

  // --- descriptions should not restate the name -----------------------------
  if (resolved.short_description && resolved.company_name) {
    const description = normalizeForCompare(String(resolved.short_description.value));
    const name = normalizeForCompare(String(resolved.company_name.value));
    if (name && description.startsWith(name)) {
      resolved.short_description.confidence = Math.max(
        0,
        resolved.short_description.confidence - 0.15,
      );
      resolved.short_description.notes = [
        ...(resolved.short_description.notes || []),
        'description opens with the company name, against methodology',
      ];
    }
  }
}

function firstValue(grouped, field) {
  const group = grouped.get(field);
  return group?.length ? group[0].value : null;
}

function bucketKey(field, value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'object') {
    return normalizeForCompare(value.formatted || JSON.stringify(value));
  }
  return normalizeForCompare(String(value));
}

/**
 * Two claims that differ only cosmetically are the same claim. Without this,
 * "Acme Ltd" versus "Acme Limited" would register as a conflict and push a
 * perfectly good field into the review queue.
 */
function isNearDuplicate(field, a, b) {
  if (a === null || b === null) return false;

  if (typeof a === 'object' || typeof b === 'object') {
    const textA = normalizeForCompare(a?.formatted || JSON.stringify(a));
    const textB = normalizeForCompare(b?.formatted || JSON.stringify(b));
    return textA.includes(textB) || textB.includes(textA);
  }

  const textA = String(a);
  const textB = String(b);

  if (field === 'start_date') {
    // Same year from two sources is agreement, not conflict.
    return textA.slice(0, 4) === textB.slice(0, 4);
  }

  const normA = normalizeForCompare(textA);
  const normB = normalizeForCompare(textB);
  if (normA === normB) return true;
  if (normA.includes(normB) || normB.includes(normA)) return true;
  return similarity(textA, textB) >= 0.8;
}
