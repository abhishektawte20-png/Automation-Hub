import log from '../logger.js';
import config from '../config.js';
import { loadMethodology } from '../methodology/index.js';
import { resolve } from '../resolve/resolver.js';
import { collect } from '../collect/index.js';
import { extractWithLlm } from '../extract/llm.js';
import { deriveObservations, livenessSignals } from '../extract/deterministic.js';
import { reconcile } from '../verify/reconcile.js';
import { upsertCompany, markEnriched, resolveCompany } from '../store/companies.js';
import { setField, buildRecord } from '../store/fields.js';
import { pagesForHost } from '../store/pageCache.js';
import { buildCorpus, observeFromPages } from '../collect/index.js';
import { htmlToText } from '../util/text.js';
import { canonicalDomain } from '../util/url.js';

/**
 * The pipeline. Four stages, in order, each with one job:
 *
 *   resolve  — which company is this?          (refuses rather than guesses)
 *   collect  — what does the open web say?     (deterministic, no model)
 *   extract  — what do those documents state?  (model reads, cites, or is dropped)
 *   verify   — what do we believe, and how much? (reconcile, score, route)
 *
 * The stages are separate because the failure modes are separate. Most bad
 * company data comes from collapsing them into one model call that is asked
 * both to find and to know.
 */
export async function enrichCompany(input, options = {}) {
  const started = Date.now();
  const methodology = loadMethodology(options.methodologyVersion || config.quality.methodologyVersion);
  const version = methodology.version;
  const report = { input, stages: {}, methodologyVersion: version };

  // ---- 1. resolve ---------------------------------------------------------
  // A cache-only run already knows its domain and must not touch the network,
  // so resolution is skipped rather than allowed to fail on an unreachable site.
  const resolution =
    options.fromCacheOnly && (input.domain || input.website)
      ? {
          ok: true,
          domain: canonicalDomain(input.domain || input.website),
          confidence: 1,
          canonicalName: input.name ?? null,
          reason: 'cache-only run: domain taken as given',
        }
      : await resolve(input);
  report.stages.resolve = {
    ok: resolution.ok,
    domain: resolution.domain,
    confidence: resolution.confidence,
    reason: resolution.reason,
  };

  if (!resolution.ok) {
    return {
      ...report,
      ok: false,
      needsHuman: true,
      reason: resolution.reason,
      durationMs: Date.now() - started,
    };
  }

  const domain = resolution.domain;
  const company = upsertCompany({
    domain,
    canonicalName: resolution.canonicalName,
    inputName: input.name ?? null,
    inputWebsite: input.website ?? null,
    resolutionConfidence: resolution.confidence,
    methodologyVersion: version,
  });

  try {
    // ---- 2. collect -------------------------------------------------------
    const collected = options.fromCacheOnly
      ? corpusFromCache(domain)
      : await collect(domain, { companyId: company.id, companyNameHint: input.name });

    report.stages.collect = {
      pages: collected.pages.length,
      observations: collected.observations.length,
      corpusChars: collected.corpus.text.length,
      reachable: collected.reachable,
      timings: collected.timings,
    };

    const facts = { ...collected.facts, domain };
    const knownName =
      collected.observations.find(
        (o) => o.field === 'company_name' && o.sourceType === 'official_structured',
      )?.value ||
      resolution.canonicalName ||
      input.name ||
      null;

    // ---- 3. extract -------------------------------------------------------
    const derived = deriveObservations({
      observations: collected.observations,
      facts,
      domain,
      methodology,
    });

    let llmResult = { observations: [], stats: {} };
    if (!options.skipLlm) {
      llmResult = await extractWithLlm(methodology, collected.corpus, {
        domain,
        companyId: company.id,
        knownName,
      });
    }

    report.stages.extract = {
      derived: derived.length,
      llm: llmResult.stats ?? {},
      llmSkipped: llmResult.skipped ?? null,
    };

    const allObservations = [...collected.observations, ...derived, ...llmResult.observations];

    // ---- 4. verify --------------------------------------------------------
    const resolvedFields = reconcile(methodology, allObservations, { domain, facts });

    const liveness = livenessSignals({
      facts,
      corpus: collected.corpus,
      observations: allObservations,
    });

    let stored = 0;
    let flagged = 0;
    for (const [field, entry] of Object.entries(resolvedFields)) {
      const result = setField(company.id, field, {
        value: entry.value,
        confidence: entry.confidence,
        sourceUrl: entry.sourceUrl,
        sourceType: entry.sourceType,
        method: entry.method,
        evidence: entry.evidence,
        needsReview: entry.needsReview,
        conflicts: entry.conflicts
          ? { competing: entry.conflicts, notes: entry.notes ?? null }
          : entry.notes
            ? { notes: entry.notes }
            : null,
        methodologyVersion: version,
      });
      if (result.changed) stored += 1;
      if (entry.needsReview) flagged += 1;
    }

    report.stages.verify = {
      fields: Object.keys(resolvedFields).length,
      changed: stored,
      flaggedForReview: flagged,
      liveness,
    };

    markEnriched(company.id, { methodologyVersion: version });

    const fresh = resolveCompany(domain);
    const record = buildRecord(fresh, { includeProvenance: options.includeProvenance !== false });

    log.info('enriched', {
      domain,
      fields: Object.keys(resolvedFields).length,
      flagged,
      ms: Date.now() - started,
    });

    return {
      ...report,
      ok: true,
      domain,
      companyId: company.id,
      record,
      fillRate: fillRate(methodology, resolvedFields),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    markEnriched(company.id, { methodologyVersion: version, error: String(err?.message || err) });
    throw err;
  }
}

/**
 * Re-extraction from the page cache, with no network access at all. This is how
 * a methodology change is rolled out across an existing book of companies:
 * minutes of local compute instead of days of re-crawling.
 */
function corpusFromCache(domain) {
  const rows = pagesForHost(domain);
  const pages = rows.map((row, index) => ({
    url: row.url,
    finalUrl: row.final_url || row.url,
    label: index === 0 ? 'home' : labelFromUrl(row.url),
    status: row.status,
    html: row.body,
    text: htmlToText(row.body),
    fromCache: true,
  }));

  // Re-run the same page collectors the live pipeline uses. Only the
  // network-only sources (DNS, RDAP, archive, registry) are absent, and those
  // are re-fetched on the next full run.
  const observed = observeFromPages(pages, domain);

  return {
    pages,
    observations: observed.observations,
    facts: {
      ...observed.facts,
      pages_fetched: pages.length,
      site_reachable: pages.length > 0,
      from_cache: true,
    },
    corpus: buildCorpus(pages),
    timings: {},
    reachable: pages.length > 0,
  };
}

function labelFromUrl(url) {
  const path = String(url).toLowerCase();
  if (/about|company|story/.test(path)) return 'about';
  if (/contact/.test(path)) return 'contact';
  if (/team|leadership|people/.test(path)) return 'team';
  if (/career|job/.test(path)) return 'careers';
  if (/privacy|legal|imprint/.test(path)) return 'legal';
  return 'other';
}

/** Share of deliverable fields that came back with a value. */
export function fillRate(methodology, resolvedFields) {
  const deliverable = Object.keys(methodology.fields);
  const filled = deliverable.filter((field) => {
    const entry = resolvedFields[field];
    if (!entry || entry.value === null || entry.value === undefined) return false;
    if (Array.isArray(entry.value)) return entry.value.length > 0;
    if (typeof entry.value === 'object') return Object.keys(entry.value).length > 0;
    return String(entry.value).trim().length > 0;
  });
  return {
    filled: filled.length,
    total: deliverable.length,
    rate: Number((filled.length / deliverable.length).toFixed(3)),
    missing: deliverable.filter((f) => !filled.includes(f)),
  };
}
