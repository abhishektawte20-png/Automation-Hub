import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import log from '../logger.js';
import { loadMethodology, fieldSpec } from '../methodology/index.js';
import { enrichCompany } from '../pipeline/enrich.js';
import { normalizeForCompare, similarity } from '../util/text.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const GOLDEN_PATH = path.resolve(here, '../../eval/golden-set.json');

/**
 * The golden set is the only thing that turns a prompt change from a guess into
 * a measurement. Hand-verify 100-200 companies once, covering the awkward cases
 * — rebrands, holding companies, non-English sites, dead domains, name
 * collisions — and re-run this on every methodology change.
 *
 * Without it, every edit to the extraction rules is a blind swap of one unknown
 * error rate for another.
 */
export function loadGoldenSet(file = GOLDEN_PATH) {
  if (!fs.existsSync(file)) {
    throw new Error(
      `No golden set at ${file}. Copy eval/golden-set.example.json and fill it with verified companies.`,
    );
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed.companies)) throw new Error('golden set must have a "companies" array');
  return parsed;
}

/**
 * Compare one produced value with the expected one. Comparison is per type:
 * exact for enums, year-level for dates, set overlap for lists, fuzzy for
 * names, containment for addresses. Strict string equality would report
 * failures that are not failures and hide the real regressions.
 */
export function compareValues(methodology, field, expected, actual) {
  const spec = fieldSpec(methodology, field) || { type: 'string' };

  if (expected === null || expected === undefined) {
    // Expecting nothing: producing nothing is correct, producing something is a
    // false positive — the error that matters most in this pipeline.
    const empty = actual === null || actual === undefined ||
      (Array.isArray(actual) && actual.length === 0) ||
      (typeof actual === 'string' && !actual.trim());
    return { match: empty, kind: empty ? 'true_negative' : 'false_positive', score: empty ? 1 : 0 };
  }

  if (actual === null || actual === undefined) {
    return { match: false, kind: 'missed', score: 0 };
  }

  switch (spec.type) {
    case 'enum':
      return exact(normalizeForCompare(expected) === normalizeForCompare(actual));

    case 'date': {
      const expectedYear = String(expected).slice(0, 4);
      const actualYear = String(actual).slice(0, 4);
      if (String(expected).length > 4 && String(actual).length > 4) {
        return exact(String(expected).slice(0, 10) === String(actual).slice(0, 10));
      }
      return exact(expectedYear === actualYear);
    }

    case 'string[]': {
      const want = new Set([].concat(expected).map(normalizeForCompare));
      const got = new Set([].concat(actual).map(normalizeForCompare));
      let hit = 0;
      for (const item of want) if (got.has(item)) hit += 1;
      const score = want.size ? hit / want.size : 0;
      return { match: score >= 0.5, kind: score >= 0.5 ? 'match' : 'partial', score: round(score) };
    }

    case 'object': {
      const want = Object.entries(expected);
      if (!want.length) return exact(true);
      let hit = 0;
      for (const [key, value] of want) {
        const got = actual?.[key];
        if (got && normalizeForCompare(String(got)).includes(normalizeForCompare(String(value)))) {
          hit += 1;
        }
      }
      const score = hit / want.length;
      return { match: score >= 0.5, kind: score >= 0.5 ? 'match' : 'partial', score: round(score) };
    }

    case 'address': {
      const want = normalizeForCompare(expected.formatted || expected);
      const got = normalizeForCompare(actual.formatted || actual);
      const contained = got.includes(want) || want.includes(got);
      const score = contained ? 1 : similarity(want, got);
      return { match: score >= 0.6, kind: score >= 0.6 ? 'match' : 'wrong', score: round(score) };
    }

    case 'url': {
      const strip = (u) => String(u).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
      return exact(strip(expected).toLowerCase() === strip(actual).toLowerCase());
    }

    default: {
      const want = normalizeForCompare(expected);
      const got = normalizeForCompare(actual);
      if (want === got) return exact(true);
      if (got.includes(want) || want.includes(got)) {
        return { match: true, kind: 'match', score: 0.9 };
      }
      const score = similarity(expected, actual);
      return { match: score >= 0.7, kind: score >= 0.7 ? 'match' : 'wrong', score: round(score) };
    }
  }
}

function exact(ok) {
  return { match: ok, kind: ok ? 'match' : 'wrong', score: ok ? 1 : 0 };
}

const round = (n) => Number(n.toFixed(3));

/**
 * Run the whole golden set and report per-field precision, recall and accuracy.
 *
 * `precision` here answers the question that actually matters for a database:
 * when the pipeline fills a field, how often is it right? A pipeline with 60%
 * fill and 98% precision is useful. One with 95% fill and 70% precision is
 * worse than useless, because someone has to re-check everything.
 */
export async function runEval({ file = GOLDEN_PATH, limit = null, skipLlm = false, fromCacheOnly = false } = {}) {
  const methodology = loadMethodology();
  const golden = loadGoldenSet(file);
  const companies = limit ? golden.companies.slice(0, limit) : golden.companies;

  const perField = new Map();
  const perCompany = [];

  for (const entry of companies) {
    const started = Date.now();
    let result;
    try {
      result = await enrichCompany(
        { name: entry.name ?? null, website: entry.website ?? null, domain: entry.domain ?? null },
        { skipLlm, fromCacheOnly, includeProvenance: true },
      );
    } catch (err) {
      log.warn('eval: enrichment threw', { entry: entry.domain || entry.name, err: String(err) });
      perCompany.push({ ...identify(entry), ok: false, error: String(err?.message || err) });
      continue;
    }

    if (!result.ok) {
      perCompany.push({ ...identify(entry), ok: false, error: result.reason });
      continue;
    }

    const comparisons = [];
    for (const [field, expected] of Object.entries(entry.expected || {})) {
      const actual = result.record?.[field] ?? null;
      const verdict = compareValues(methodology, field, expected, actual);
      comparisons.push({ field, expected, actual, ...verdict });

      if (!perField.has(field)) {
        perField.set(field, {
          field,
          checked: 0,
          matched: 0,
          missed: 0,
          wrong: 0,
          falsePositive: 0,
          trueNegative: 0,
          scoreSum: 0,
        });
      }
      const stats = perField.get(field);
      stats.checked += 1;
      stats.scoreSum += verdict.score;
      if (verdict.kind === 'match') stats.matched += 1;
      else if (verdict.kind === 'missed') stats.missed += 1;
      else if (verdict.kind === 'false_positive') stats.falsePositive += 1;
      else if (verdict.kind === 'true_negative') stats.trueNegative += 1;
      else stats.wrong += 1;
    }

    perCompany.push({
      ...identify(entry),
      ok: true,
      domain: result.domain,
      durationMs: Date.now() - started,
      fillRate: result.fillRate?.rate ?? null,
      matched: comparisons.filter((c) => c.match).length,
      checked: comparisons.length,
      failures: comparisons.filter((c) => !c.match),
    });
  }

  const fields = [...perField.values()].map((stats) => {
    // Attempted = the pipeline produced a value where one was expected.
    const attempted = stats.matched + stats.wrong;
    const expectedPresent = stats.matched + stats.wrong + stats.missed;
    return {
      field: stats.field,
      checked: stats.checked,
      accuracy: round2((stats.matched + stats.trueNegative) / stats.checked),
      precision: attempted ? round2(stats.matched / attempted) : null,
      recall: expectedPresent ? round2(stats.matched / expectedPresent) : null,
      avg_score: round2(stats.scoreSum / stats.checked),
      missed: stats.missed,
      wrong: stats.wrong,
      false_positives: stats.falsePositive,
    };
  });

  fields.sort((a, b) => (a.precision ?? 1) - (b.precision ?? 1));

  const evaluated = perCompany.filter((c) => c.ok);
  return {
    ran_at: new Date().toISOString(),
    methodology_version: methodology.version,
    mode: { skipLlm, fromCacheOnly },
    companies: {
      total: companies.length,
      evaluated: evaluated.length,
      failed: perCompany.length - evaluated.length,
    },
    overall: {
      accuracy: round2(
        fields.reduce((sum, f) => sum + f.accuracy * f.checked, 0) /
          Math.max(1, fields.reduce((sum, f) => sum + f.checked, 0)),
      ),
      avg_fill_rate: round2(
        evaluated.reduce((sum, c) => sum + (c.fillRate ?? 0), 0) / Math.max(1, evaluated.length),
      ),
    },
    fields,
    companies_detail: perCompany,
  };
}

function identify(entry) {
  return { input: entry.domain || entry.website || entry.name, note: entry.note ?? null };
}

const round2 = (n) => (Number.isFinite(n) ? Number(n.toFixed(3)) : null);
