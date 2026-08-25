import log from '../logger.js';
import { observation } from '../collect/observation.js';
import { allowedValues, fieldSpec } from '../methodology/index.js';
import { complete, llmAvailable } from './provider.js';
import { buildExtractionPrompt, parseJsonResponse } from './prompt.js';
import { evidenceFound, normalizeForCompare, wordCount, truncateWords, uniqueStrings } from '../util/text.js';
import { normalizeDate } from '../collect/structured.js';

/**
 * LLM extraction over the collected corpus.
 *
 * Everything the model returns goes through `verifyClaim` before it becomes an
 * observation. That gate is the reason this pipeline can put a model in front
 * of a database without poisoning it: a claim with no locatable evidence is
 * dropped and counted, not stored.
 */
export async function extractWithLlm(methodology, corpus, { domain, companyId = null, knownName = null } = {}) {
  if (!llmAvailable()) {
    return { observations: [], skipped: 'llm unavailable or disabled', stats: {} };
  }
  if (!corpus.documents.length) {
    return { observations: [], skipped: 'empty corpus — nothing to read', stats: {} };
  }

  const { system, user } = buildExtractionPrompt(methodology, corpus, { domain, knownName });
  const response = await complete({
    system,
    user,
    purpose: 'extract',
    companyId,
    maxTokens: 2500,
  });

  const parsed = parseJsonResponse(response.text);
  if (!parsed || typeof parsed !== 'object') {
    log.warn('llm returned unparseable json', { domain, sample: response.text?.slice(0, 200) });
    return { observations: [], skipped: 'unparseable model output', stats: { costUsd: response.costUsd } };
  }

  const fields = parsed.fields && typeof parsed.fields === 'object' ? parsed.fields : parsed;
  const evidence = parsed.evidence && typeof parsed.evidence === 'object' ? parsed.evidence : {};

  const observations = [];
  const stats = {
    proposed: 0,
    accepted: 0,
    rejectedNoEvidence: 0,
    rejectedUnverifiable: 0,
    rejectedInvalid: 0,
    costUsd: response.costUsd,
    rejected: [],
  };

  for (const [field, rawValue] of Object.entries(fields)) {
    const spec = fieldSpec(methodology, field);
    if (!spec || !spec.methods.includes('llm')) continue;
    if (rawValue === null || rawValue === undefined || rawValue === '') continue;

    stats.proposed += 1;
    const claim = evidence[field];
    const verdict = verifyClaim({
      methodology,
      field,
      value: rawValue,
      claim,
      corpus,
      knownName,
    });

    if (!verdict.ok) {
      stats[verdict.bucket] += 1;
      stats.rejected.push({ field, reason: verdict.reason });
      log.debug('llm claim rejected', { domain, field, reason: verdict.reason });
      continue;
    }

    stats.accepted += 1;
    observations.push(
      observation({
        field,
        value: verdict.value,
        sourceUrl: verdict.sourceUrl,
        sourceType: 'llm_inference',
        method: 'llm',
        evidence: verdict.evidence,
        collector: 'llm',
      }),
    );
  }

  log.info('llm extraction', { domain, ...omit(stats, ['rejected']) });
  return { observations, stats };
}

/**
 * The evidence gate.
 *
 * A claim survives only if:
 *   - it names a quote,
 *   - that quote is actually present in the corpus,
 *   - and the value itself satisfies the field's declared shape and rules.
 */
export function verifyClaim({ methodology, field, value, claim, corpus, knownName = null }) {
  const spec = fieldSpec(methodology, field);

  if (!claim || typeof claim !== 'object' || !claim.quote) {
    return { ok: false, bucket: 'rejectedNoEvidence', reason: 'no evidence quote supplied' };
  }

  // Prefer checking against the document the model named; fall back to the full
  // corpus, since models sometimes cite the right text with the wrong doc id.
  const cited = claim.source ? corpus.byId?.[claim.source] : null;
  const haystack = cited?.text || corpus.text;
  const inCited = evidenceFound(claim.quote, haystack);
  const inCorpus = inCited || evidenceFound(claim.quote, corpus.text);

  if (!inCorpus) {
    return {
      ok: false,
      bucket: 'rejectedUnverifiable',
      reason: 'evidence quote not found in the fetched text',
    };
  }

  const coerced = coerceValue(methodology, field, value, { knownName });
  if (coerced.error) {
    return { ok: false, bucket: 'rejectedInvalid', reason: coerced.error };
  }

  // The value should be traceable to the quote it cites. For short scalar
  // fields the value's own words ought to appear in the quote; descriptions and
  // classifications are summaries, so this is only applied where it makes sense.
  if (['string', 'date', 'url'].includes(spec.type) && !spec.prompt?.includes('sentence')) {
    const needle = normalizeForCompare(String(coerced.value?.formatted ?? coerced.value));
    const quote = normalizeForCompare(claim.quote);
    const tokens = needle.split(' ').filter((t) => t.length > 2);
    const overlap = tokens.filter((token) => quote.includes(token)).length;
    if (tokens.length > 0 && overlap === 0) {
      return {
        ok: false,
        bucket: 'rejectedUnverifiable',
        reason: 'value does not appear in its own supporting quote',
      };
    }
  }

  return {
    ok: true,
    value: coerced.value,
    evidence: String(claim.quote).slice(0, 400),
    sourceUrl: cited?.url || corpus.documents[0]?.url || null,
  };
}

/** Shape, clamp and sanity-check a value against its field spec. */
export function coerceValue(methodology, field, value, { knownName = null } = {}) {
  const spec = fieldSpec(methodology, field);
  if (!spec) return { error: `unknown field ${field}` };

  switch (spec.type) {
    case 'string[]': {
      const list = uniqueStrings(Array.isArray(value) ? value : [value], {
        max: spec.maxItems ?? 20,
      });
      if (!list.length) return { error: 'empty list' };
      const allowed = allowedValues(methodology, field);
      if (allowed) {
        const filtered = list.filter((item) =>
          allowed.some((option) => option.toLowerCase() === String(item).toLowerCase()),
        );
        if (!filtered.length) return { error: 'no values from the allowed list' };
        return { value: filtered };
      }
      return { value: list };
    }

    case 'enum': {
      const allowed = allowedValues(methodology, field);
      const match = allowed?.find(
        (option) => option.toLowerCase() === String(value).trim().toLowerCase(),
      );
      if (!match) return { error: `"${value}" is not an allowed value` };
      return { value: match };
    }

    case 'date': {
      const normalized = normalizeDate(value);
      if (!normalized) return { error: `"${value}" is not a usable date` };
      const year = Number(String(normalized).slice(0, 4));
      const thisYear = new Date().getUTCFullYear();
      if (year < 1600 || year > thisYear) return { error: `year ${year} is implausible` };
      return { value: normalized };
    }

    case 'url': {
      const text = String(value).trim();
      if (!/^https?:\/\//i.test(text)) return { error: 'not an absolute url' };
      return { value: text };
    }

    case 'address': {
      if (typeof value === 'string') {
        const text = value.trim();
        if (text.length < 8) return { error: 'address too short to be real' };
        return { value: { formatted: text } };
      }
      if (typeof value === 'object' && value) {
        const formatted =
          value.formatted ||
          [value.street, value.locality, value.region, value.postal_code, value.country]
            .filter(Boolean)
            .join(', ');
        if (!formatted || formatted.length < 8) return { error: 'address too short to be real' };
        return { value: { ...value, formatted } };
      }
      return { error: 'address is neither a string nor an object' };
    }

    case 'object': {
      if (typeof value !== 'object' || Array.isArray(value)) return { error: 'expected an object' };
      return { value };
    }

    default: {
      let text = String(value).trim();
      if (!text) return { error: 'empty string' };

      if (spec.maxWords && wordCount(text) > spec.maxWords) {
        text = truncateWords(text, spec.maxWords);
      }
      if (spec.mustStartWith && !text.toLowerCase().startsWith(spec.mustStartWith.toLowerCase())) {
        return { error: `must start with "${spec.mustStartWith}"` };
      }
      if (spec.mustNotStartWithCompanyName && knownName) {
        const start = normalizeForCompare(text).slice(0, normalizeForCompare(knownName).length);
        if (start && start === normalizeForCompare(knownName)) {
          return { error: 'starts with the company name' };
        }
      }
      return { value: text };
    }
  }
}

function omit(object, keys) {
  const out = { ...object };
  for (const key of keys) delete out[key];
  return out;
}
