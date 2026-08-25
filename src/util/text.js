import * as cheerio from 'cheerio';

/** Strip markup, scripts and boilerplate; collapse whitespace. */
export function htmlToText(html, { maxChars = 40000 } = {}) {
  if (!html) return '';
  const $ = cheerio.load(html);
  $('script, style, noscript, svg, iframe, template').remove();
  const text = $('body').length ? $('body').text() : $.root().text();
  return collapse(text).slice(0, maxChars);
}

export function collapse(text) {
  return String(text || '')
    .replace(/ /g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Lowercase, unaccent, drop punctuation. For comparisons, never for storage. */
export function normalizeForCompare(text) {
  return String(text || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const LEGAL_SUFFIXES = [
  'incorporated', 'inc', 'corporation', 'corp', 'company', 'co', 'limited', 'ltd',
  'llc', 'llp', 'lp', 'plc', 'gmbh', 'ag', 'bv', 'nv', 'sa', 'sas', 'sarl', 'srl',
  'spa', 'ab', 'as', 'oy', 'aps', 'pty', 'pvt', 'private', 'holdings', 'group',
  'kk', 'kg', 'ug', 'ou', 'doo', 'sp z oo', 'sro', 'zrt', 'kft',
];

/** "Acme Widgets Pvt. Ltd." -> "acme widgets" */
export function stripLegalSuffix(name) {
  let normalized = normalizeForCompare(name);
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of LEGAL_SUFFIXES) {
      if (normalized.endsWith(` ${suffix}`)) {
        normalized = normalized.slice(0, -(suffix.length + 1)).trim();
        changed = true;
      }
    }
  }
  return normalized;
}

/** Token-level Jaccard similarity, 0..1. Cheap and good enough for names. */
export function similarity(a, b) {
  const ta = new Set(stripLegalSuffix(a).split(' ').filter(Boolean));
  const tb = new Set(stripLegalSuffix(b).split(' ').filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return shared / (ta.size + tb.size - shared);
}

/**
 * Is this quote actually present in the corpus?
 *
 * This is the anti-hallucination gate. The LLM must return a verbatim quote for
 * every value; if the quote is not in the text we fetched, the value did not
 * come from the text and is discarded. Matching is whitespace- and
 * punctuation-insensitive because models re-wrap and re-punctuate quotes, and a
 * long quote may be trimmed at the ends, so a prefix of sufficient length also
 * counts.
 */
export function evidenceFound(evidence, corpus, { minChars = 12 } = {}) {
  if (!evidence || typeof evidence !== 'string') return false;
  const needle = normalizeForCompare(evidence);
  if (needle.length < minChars) return false;
  const haystack = normalizeForCompare(corpus);
  if (haystack.includes(needle)) return true;

  // Allow the model to have quoted slightly beyond the source by checking a
  // long prefix, but never below the minimum length.
  for (const fraction of [0.8, 0.6]) {
    const cut = Math.floor(needle.length * fraction);
    if (cut < minChars) break;
    if (haystack.includes(needle.slice(0, cut))) return true;
  }
  return false;
}

export function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

export function firstSentence(text) {
  const match = String(text || '').match(/^.*?[.!?](\s|$)/s);
  return (match ? match[0] : String(text || '')).trim();
}

/** Truncate on a word boundary. */
export function truncateWords(text, max) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length <= max) return String(text || '').trim();
  return words.slice(0, max).join(' ');
}

export function uniqueStrings(values, { max = Infinity, caseInsensitive = true } = {}) {
  const seen = new Set();
  const out = [];
  for (const value of values || []) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = caseInsensitive ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= max) break;
  }
  return out;
}
