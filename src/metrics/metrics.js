import { getDb } from '../db/index.js';
import { loadMethodology } from '../methodology/index.js';
import { cacheStats } from '../store/pageCache.js';
import { queueStats } from '../queue/queue.js';
import { countCompanies } from '../store/companies.js';
import { reviewQueueSize } from '../store/fields.js';

/**
 * Four numbers matter, and they are all queries rather than dashboards:
 *
 *   fill rate per field      — is the field automatable at all?
 *   collector success rate   — which sources are actually earning their keep?
 *   cost per company         — what does a record cost to produce?
 *   human override rate      — which fields is the methodology getting wrong?
 *
 * The last one is the most valuable and the most often missing. It is a ranked
 * bug list for the extraction rules, written by the people using the data.
 */
export function fillRates() {
  const methodology = loadMethodology();
  const db = getDb();
  const total = countCompanies();
  if (!total) return { total: 0, fields: [] };

  const rows = db
    .prepare(
      `SELECT field,
              COUNT(*) AS present,
              AVG(confidence) AS avg_confidence,
              SUM(CASE WHEN needs_review = 1 AND reviewed = 0 THEN 1 ELSE 0 END) AS in_review
         FROM company_fields
        WHERE is_current = 1 AND value_json IS NOT NULL AND value_json != 'null'
        GROUP BY field`,
    )
    .all();

  const byField = new Map(rows.map((row) => [row.field, row]));

  const fields = Object.entries(methodology.fields).map(([field, spec]) => {
    const row = byField.get(field);
    const present = row?.present ?? 0;
    return {
      field,
      tier: spec.tier,
      present,
      total,
      fill_rate: Number((present / total).toFixed(3)),
      avg_confidence: row?.avg_confidence ? Number(row.avg_confidence.toFixed(3)) : 0,
      in_review: row?.in_review ?? 0,
    };
  });

  fields.sort((a, b) => a.fill_rate - b.fill_rate);
  return { total, fields };
}

export function collectorPerformance() {
  return getDb()
    .prepare(
      `SELECT collector,
              COUNT(*) AS runs,
              SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN status = 'empty' THEN 1 ELSE 0 END) AS empty,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
              SUM(observations) AS observations,
              AVG(duration_ms) AS avg_ms
         FROM collection_runs
        GROUP BY collector
        ORDER BY observations DESC`,
    )
    .all()
    .map((row) => ({
      ...row,
      success_rate: row.runs ? Number((row.ok / row.runs).toFixed(3)) : 0,
      avg_ms: row.avg_ms ? Math.round(row.avg_ms) : 0,
      observations_per_run: row.runs ? Number((row.observations / row.runs).toFixed(2)) : 0,
    }));
}

export function costMetrics() {
  const db = getDb();
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS calls,
              COALESCE(SUM(cost_usd), 0) AS cost_usd,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures,
              AVG(duration_ms) AS avg_ms
         FROM llm_calls`,
    )
    .get();

  const enriched = db
    .prepare(`SELECT COUNT(*) AS n FROM companies WHERE last_enriched_at IS NOT NULL`)
    .get().n;

  return {
    ...totals,
    cost_usd: Number((totals.cost_usd || 0).toFixed(4)),
    avg_ms: totals.avg_ms ? Math.round(totals.avg_ms) : 0,
    companies_enriched: enriched,
    cost_per_company: enriched ? Number(((totals.cost_usd || 0) / enriched).toFixed(4)) : 0,
  };
}

/**
 * Override rate: of the fields a human looked at, how often was the machine
 * value wrong? Sort descending and you have your work queue for the next
 * methodology revision.
 */
export function overrideRates() {
  return getDb()
    .prepare(
      `SELECT field,
              COUNT(*) AS reviewed,
              SUM(CASE WHEN decision = 'accepted' THEN 1 ELSE 0 END) AS accepted,
              SUM(CASE WHEN decision = 'corrected' THEN 1 ELSE 0 END) AS corrected,
              SUM(CASE WHEN decision = 'rejected' THEN 1 ELSE 0 END) AS rejected,
              AVG(machine_confidence) AS avg_machine_confidence
         FROM field_reviews
        GROUP BY field`,
    )
    .all()
    .map((row) => ({
      ...row,
      override_rate: row.reviewed
        ? Number(((row.corrected + row.rejected) / row.reviewed).toFixed(3))
        : 0,
      avg_machine_confidence: row.avg_machine_confidence
        ? Number(row.avg_machine_confidence.toFixed(3))
        : null,
    }))
    .sort((a, b) => b.override_rate - a.override_rate);
}

/**
 * Is the confidence score honest? Bucket reviewed fields by the confidence the
 * machine claimed, and compare with how often a human accepted the value. A
 * well-calibrated 0.9 bucket should be accepted about 90% of the time. If the
 * buckets are flat, the score is decoration and the review threshold is
 * meaningless.
 */
export function calibration() {
  const rows = getDb()
    .prepare(
      `SELECT machine_confidence AS confidence, decision
         FROM field_reviews
        WHERE machine_confidence IS NOT NULL`,
    )
    .all();

  const buckets = new Map();
  for (const row of rows) {
    const bucket = Math.min(0.9, Math.floor(row.confidence * 10) / 10);
    if (!buckets.has(bucket)) buckets.set(bucket, { accepted: 0, total: 0 });
    const entry = buckets.get(bucket);
    entry.total += 1;
    if (row.decision === 'accepted') entry.accepted += 1;
  }

  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, entry]) => ({
      confidence_bucket: `${bucket.toFixed(1)}-${(bucket + 0.1).toFixed(1)}`,
      reviewed: entry.total,
      accepted: entry.accepted,
      observed_accuracy: Number((entry.accepted / entry.total).toFixed(3)),
      claimed: Number((bucket + 0.05).toFixed(2)),
      gap: Number((entry.accepted / entry.total - (bucket + 0.05)).toFixed(3)),
    }));
}

export function snapshot() {
  return {
    generated_at: new Date().toISOString(),
    companies: countCompanies(),
    review_queue: reviewQueueSize(),
    queue: queueStats(),
    cache: cacheStats(),
    cost: costMetrics(),
    fill_rates: fillRates(),
    collectors: collectorPerformance(),
    overrides: overrideRates(),
    calibration: calibration(),
  };
}
