import config from '../config.js';
import { fetchJson } from '../net/fetcher.js';
import { observation } from './observation.js';
import { similarity, stripLegalSuffix } from '../util/text.js';
import { normalizeDate } from './structured.js';

/**
 * Company registries are the layer most enrichment pipelines skip, and they are
 * the closest thing to ground truth for a private company: incorporation date,
 * registered address, legal name and officers, filed by the company itself
 * under legal obligation.
 *
 * OpenCorporates aggregates a large number of national registers behind one
 * API. Without a token it still answers but is aggressively rate limited, so a
 * missing key degrades to "no registry data" rather than failing the job.
 */
export async function collectRegistry(domain, { companyName, jurisdiction = null } = {}) {
  if (!companyName) return { observations: [], facts: {}, skipped: 'no company name yet' };

  const params = new URLSearchParams({ q: companyName, per_page: '5', order: 'score' });
  if (jurisdiction) params.set('jurisdiction_code', jurisdiction);
  if (config.sources.openCorporatesToken) {
    params.set('api_token', config.sources.openCorporatesToken);
  }

  const res = await fetchJson(
    `https://api.opencorporates.com/v0.4/companies/search?${params.toString()}`,
    { ttlDays: 90 },
  );

  if (!res.json?.results?.companies?.length) {
    return { observations: [], facts: {}, skipped: res.status === 401 ? 'registry auth required' : null };
  }

  // Registry search is fuzzy. Only accept a match that is clearly the same
  // name; a wrong registry match is worse than no registry match, because it
  // looks authoritative.
  const candidates = res.json.results.companies
    .map((entry) => entry.company)
    .filter(Boolean)
    .map((company) => ({ company, score: similarity(company.name, companyName) }))
    .sort((a, b) => b.score - a.score);

  const best = candidates[0];
  if (!best || best.score < 0.75) {
    return {
      observations: [],
      facts: { registry_candidates: candidates.length },
      skipped: `no confident registry match (best ${best ? best.score.toFixed(2) : 'n/a'})`,
    };
  }

  // An exact-looking match that ties with a second, different company is
  // ambiguous — two real companies share the name. Do not pick one.
  if (candidates[1] && candidates[1].score >= best.score - 0.02) {
    const a = stripLegalSuffix(best.company.name);
    const b = stripLegalSuffix(candidates[1].company.name);
    if (a === b && best.company.jurisdiction_code !== candidates[1].company.jurisdiction_code) {
      return {
        observations: [],
        facts: { registry_ambiguous: true },
        skipped: 'ambiguous registry match across jurisdictions',
      };
    }
  }

  const company = best.company;
  const sourceUrl = company.opencorporates_url || 'https://opencorporates.com';
  const out = [];
  const push = (field, value, method, evidence) => {
    if (value === null || value === undefined || value === '') return;
    out.push(
      observation({
        field,
        value,
        sourceUrl,
        sourceType: 'registry',
        method: `deterministic:${method}`,
        evidence,
        collector: 'registry',
      }),
    );
  };

  push('name_variations', [company.name], 'opencorporates.name', `Registry name: ${company.name}`);

  const incorporated = normalizeDate(company.incorporation_date);
  if (incorporated) {
    push(
      'start_date',
      incorporated,
      'opencorporates.incorporation_date',
      `Incorporated ${company.incorporation_date} (${company.jurisdiction_code})`,
    );
  }

  if (company.registered_address_in_full) {
    push(
      'hq_address',
      { formatted: company.registered_address_in_full, country: company.registered_address?.country ?? null },
      'opencorporates.registered_address',
      company.registered_address_in_full,
    );
  }

  const previousNames = (company.previous_names || [])
    .map((entry) => entry.company_name)
    .filter(Boolean);
  if (previousNames.length) {
    push('name_variations', previousNames, 'opencorporates.previous_names', previousNames.join(', '));
  }

  return {
    observations: out,
    facts: {
      registry_match: company.name,
      registry_score: Number(best.score.toFixed(2)),
      jurisdiction: company.jurisdiction_code,
      company_number: company.company_number,
      registry_status: company.current_status,
    },
  };
}
