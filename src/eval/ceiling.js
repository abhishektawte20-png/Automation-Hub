import fs from 'node:fs';
import path from 'node:path';
import log from '../logger.js';
import { loadMethodology } from '../methodology/index.js';
import { collect } from '../collect/index.js';
import { deriveObservations } from '../extract/deterministic.js';
import { resolve } from '../resolve/resolver.js';
import { canonicalDomain } from '../util/url.js';
import { parseCsv, toCompanyInput } from '../util/csv.js';

/**
 * The collection ceiling.
 *
 * Before tuning a single prompt, answer this: for each field you want, is the
 * answer physically present in the text you are able to fetch?
 *
 * That number is the maximum any extractor can reach. If a field's ceiling is
 * 30%, no amount of prompt engineering will get you to 80% — you need another
 * source. Teams almost always assume they have an extraction problem when they
 * have a collection problem, and spend months on the wrong one.
 *
 * Runs with no LLM at all, so it is cheap to repeat.
 */

/**
 * Signals that a field's answer is *somewhere* in the corpus. These are
 * deliberately generous: the question is "could a perfect reader find this",
 * not "did we extract it".
 */
const PRESENCE_TESTS = {
  company_name: (corpus) => corpus.text.length > 0,
  website: () => true,
  name_variations: (corpus) =>
    /\b(formerly|previously known as|trading as|d\/b\/a|doing business as|rebranded)\b/i.test(corpus.text) ||
    /\b(Ltd|Limited|LLC|Inc\.?|GmbH|Pvt\.?\s*Ltd|B\.?V\.?|S\.?A\.?|Pty)\b/.test(corpus.text),
  start_date: (corpus) =>
    /\b(founded|established|est\.?|incorporated|since|started|launched|began)\b[^.]{0,40}\b(1[89]\d{2}|20\d{2})\b/i.test(
      corpus.text,
    ),
  email_pattern: (corpus) => /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(corpus.text),
  social_handles: (corpus) =>
    /(linkedin\.com|twitter\.com|x\.com|facebook\.com|instagram\.com|youtube\.com)/i.test(corpus.text),
  short_description: (corpus) => corpus.text.length > 200,
  full_description: (corpus) => corpus.text.length > 200,
  primary_industry: (corpus) => corpus.text.length > 200,
  secondary_industries: (corpus) => corpus.text.length > 500,
  industry_slices: (corpus) => corpus.text.length > 500,
  hq_address: (corpus) =>
    /\b\d{1,5}\s+[A-Z][a-z]+\s+(Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way|Suite|Floor)\b/i.test(
      corpus.text,
    ) ||
    /\b[A-Z]{1,2}\d{1,2}[A-Z]?\s*\d[A-Z]{2}\b/.test(corpus.text) || // UK postcode
    /\b\d{5}(-\d{4})?\b/.test(corpus.text) || // US ZIP
    /\b\d{6}\b/.test(corpus.text) || // IN PIN
    /\b(headquarters|head office|registered office|our office)\b/i.test(corpus.text),
  keywords: (corpus) => corpus.text.length > 200,
  c_level_name: (corpus) =>
    /\b(CEO|Chief Executive|Founder|Co-Founder|Managing Director|President|Owner|Managing Partner)\b/i.test(
      corpus.text,
    ),
  c_level_title: (corpus) =>
    /\b(CEO|Chief Executive|Founder|Managing Director|President|CTO|COO|CFO)\b/i.test(corpus.text),
  c_level_linkedin: (corpus) => /linkedin\.com\/in\//i.test(corpus.text),
  employee_count_hint: (corpus) =>
    /\b(\d{1,3}[+,]?\s*(employees|staff|people|team members)|team of \d+|\d+\s*-\s*\d+\s*employees)\b/i.test(
      corpus.text,
    ),
  locations: (corpus) =>
    /\b(offices? in|located in|based in|headquartered in|our locations)\b/i.test(corpus.text) ||
    /[A-Z][a-z]+,\s*[A-Z]{2}\b/.test(corpus.text),
  tech_signals: (corpus) => /\b(React|Python|AWS|Azure|Java|Salesforce|SAP|Kubernetes|Node)\b/i.test(corpus.text),
};

export async function measureCeiling(file, { limit = 50 } = {}) {
  const methodology = loadMethodology();
  const targets = readTargets(file).slice(0, limit);
  if (!targets.length) throw new Error(`no usable rows in ${file}`);

  const fieldNames = Object.keys(methodology.fields);
  const tally = Object.fromEntries(
    fieldNames.map((field) => [field, { present_in_text: 0, extracted_deterministically: 0 }]),
  );

  const perCompany = [];
  let reachable = 0;

  for (const target of targets) {
    const resolution = await resolve(target);
    if (!resolution.ok) {
      perCompany.push({ input: target.website || target.name, ok: false, reason: resolution.reason });
      continue;
    }

    const domain = resolution.domain;
    let collected;
    try {
      collected = await collect(domain, { companyNameHint: target.name });
    } catch (err) {
      perCompany.push({ input: domain, ok: false, reason: String(err?.message || err) });
      continue;
    }

    if (collected.reachable) reachable += 1;

    const derived = deriveObservations({
      observations: collected.observations,
      facts: { ...collected.facts, domain },
      domain,
      methodology,
    });
    const extracted = new Set(
      [...collected.observations, ...derived]
        .filter((o) => !o.field.startsWith('_'))
        .map((o) => o.field),
    );

    const present = [];
    for (const field of fieldNames) {
      const test = PRESENCE_TESTS[field];
      const inText = test ? !!test(collected.corpus) : false;
      if (inText) {
        tally[field].present_in_text += 1;
        present.push(field);
      }
      if (extracted.has(field)) tally[field].extracted_deterministically += 1;
    }

    perCompany.push({
      input: domain,
      ok: true,
      pages: collected.pages.length,
      corpus_chars: collected.corpus.text.length,
      fields_present_in_text: present.length,
      fields_extracted_without_llm: extracted.size,
    });

    log.debug('ceiling measured', { domain, present: present.length });
  }

  const evaluated = perCompany.filter((c) => c.ok).length || 1;

  const fields = fieldNames
    .map((field) => {
      const ceiling = tally[field].present_in_text / evaluated;
      const deterministic = tally[field].extracted_deterministically / evaluated;
      return {
        field,
        tier: methodology.fields[field].tier,
        ceiling: round(ceiling),
        deterministic_fill: round(deterministic),
        // The gap between what is in the text and what rules already get is the
        // work an extractor (LLM or better rules) can still do. A small ceiling
        // with a small gap means the answer is not on the website at all: find
        // another source instead of writing another prompt.
        remaining_for_extraction: round(Math.max(0, ceiling - deterministic)),
        verdict: verdict(ceiling, deterministic),
      };
    })
    .sort((a, b) => a.ceiling - b.ceiling);

  return {
    ran_at: new Date().toISOString(),
    companies_requested: targets.length,
    companies_evaluated: evaluated,
    sites_reachable: reachable,
    note:
      'ceiling = the answer is present somewhere in the text we could fetch. ' +
      'It is the maximum any extractor can reach. Fix low ceilings with new SOURCES, ' +
      'not new prompts.',
    fields,
    companies: perCompany,
  };
}

function verdict(ceiling, deterministic) {
  if (ceiling < 0.3) return 'collection problem — the website does not carry this; add a source';
  if (ceiling - deterministic > 0.35) return 'extraction opportunity — the text has it, rules do not';
  if (deterministic >= ceiling - 0.05 && ceiling > 0.6) return 'already handled by rules — do not send to an LLM';
  return 'mixed';
}

function readTargets(file) {
  const resolved = path.resolve(file);
  if (!fs.existsSync(resolved)) throw new Error(`no such file: ${resolved}`);
  const text = fs.readFileSync(resolved, 'utf8');

  if (resolved.endsWith('.csv')) {
    return parseCsv(text).map(toCompanyInput).filter((row) => row.name || row.website);
  }

  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith('#'))
    .map((line) => ({ website: canonicalDomain(line) ? line : null, name: canonicalDomain(line) ? null : line }))
    .filter((row) => row.name || row.website);
}

const round = (n) => Number(n.toFixed(3));
