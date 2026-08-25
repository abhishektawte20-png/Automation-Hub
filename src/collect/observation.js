/**
 * An Observation is the atom of the whole pipeline: one claim, about one field,
 * from one source, with the evidence that supports it.
 *
 * Collectors and extractors only ever produce Observations. Nothing writes to
 * the database directly. Verification turns many Observations into one stored
 * value, which is why conflicting sources can be reconciled instead of the last
 * writer silently winning.
 */
export function observation({
  field,
  value,
  sourceUrl = null,
  sourceType,
  method,
  evidence = null,
  confidence = null,
  collector = null,
  observedAt = null,
}) {
  return {
    field,
    value,
    sourceUrl,
    sourceType,
    method,
    evidence,
    // null means "let the confidence model decide from the source tier"
    confidence,
    collector,
    observedAt: observedAt || new Date().toISOString(),
  };
}

/** Drop observations with no usable value. Absence is not a claim. */
export function isMeaningful(obs) {
  if (!obs || !obs.field) return false;
  const { value } = obs;
  if (value === null || value === undefined) return false;
  if (typeof value === 'string' && !value.trim()) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0) {
    return false;
  }
  return true;
}

export function groupByField(observations) {
  const map = new Map();
  for (const obs of observations) {
    if (!isMeaningful(obs)) continue;
    if (!map.has(obs.field)) map.set(obs.field, []);
    map.get(obs.field).push(obs);
  }
  return map;
}
