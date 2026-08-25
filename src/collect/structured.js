import * as cheerio from 'cheerio';
import { observation } from './observation.js';
import { socialNetworkFor } from '../net/policy.js';
import { resolveLink, canonicalDomain } from '../util/url.js';
import { collapse, uniqueStrings } from '../util/text.js';

const ORG_TYPES = new Set([
  'Organization', 'Corporation', 'LocalBusiness', 'NGO', 'EducationalOrganization',
  'GovernmentOrganization', 'MedicalOrganization', 'SportsOrganization',
  'PerformingGroup', 'NewsMediaOrganization', 'OnlineBusiness', 'Store',
  'Restaurant', 'ProfessionalService', 'FinancialService', 'HomeAndConstructionBusiness',
  'AutomotiveBusiness', 'FoodEstablishment', 'LodgingBusiness', 'EntertainmentBusiness',
]);

/**
 * Structured data is the cheapest, most exact source there is: the company has
 * already labelled these facts for search engines. Always run this before
 * asking a model to read prose.
 */
export function extractStructured(page, domain) {
  if (!page?.html) return [];
  const $ = cheerio.load(page.html);
  const url = page.finalUrl || page.url;
  const out = [];

  const push = (field, value, method, evidence) => {
    if (value === null || value === undefined || value === '') return;
    out.push(
      observation({
        field,
        value,
        sourceUrl: url,
        sourceType: 'official_structured',
        method: `deterministic:${method}`,
        evidence: evidence ? String(evidence).slice(0, 300) : null,
        collector: 'structured',
      }),
    );
  };

  // ---- JSON-LD ------------------------------------------------------------
  for (const node of jsonLdNodes($)) {
    const types = [].concat(node['@type'] || []).map(String);
    if (!types.some((t) => ORG_TYPES.has(t.replace(/^.*\//, '')))) continue;

    push('company_name', clean(node.name), 'jsonld.name', JSON.stringify(node.name));
    push('website', clean(node.url), 'jsonld.url', JSON.stringify(node.url));

    const legal = clean(node.legalName);
    if (legal && legal !== clean(node.name)) {
      push('name_variations', [legal], 'jsonld.legalName', legal);
    }
    if (Array.isArray(node.alternateName) || typeof node.alternateName === 'string') {
      const alts = uniqueStrings([].concat(node.alternateName).map(clean), { max: 12 });
      if (alts.length) push('name_variations', alts, 'jsonld.alternateName', alts.join(', '));
    }

    const founding = clean(node.foundingDate);
    if (founding) push('start_date', normalizeDate(founding), 'jsonld.foundingDate', founding);

    const address = formatAddress(node.address);
    if (address) push('hq_address', address, 'jsonld.address', address.formatted);

    const description = clean(node.description);
    if (description) {
      push('_raw_description', description, 'jsonld.description', description);
    }

    const sameAs = uniqueStrings([].concat(node.sameAs || []).map(clean));
    const handles = handlesFrom(sameAs);
    if (Object.keys(handles).length) {
      push('social_handles', handles, 'jsonld.sameAs', sameAs.join(' '));
    }

    const employees = employeeCount(node.numberOfEmployees);
    if (employees) push('employee_count_hint', employees, 'jsonld.numberOfEmployees', employees);

    const founders = uniqueStrings(
      [].concat(node.founder || node.founders || [])
        .map((f) => (typeof f === 'string' ? f : clean(f?.name)))
        .filter(Boolean),
    );
    if (founders.length) {
      push('c_level_name', founders[0], 'jsonld.founder', founders.join(', '));
      push('c_level_title', 'Founder', 'jsonld.founder', founders.join(', '));
    }

    const emails = [].concat(node.email || []).map(clean).filter(Boolean);
    if (emails.length) push('_raw_emails', emails, 'jsonld.email', emails.join(', '));

    const keywords = typeof node.keywords === 'string'
      ? node.keywords.split(/[,;]/).map((k) => k.trim())
      : [].concat(node.keywords || []);
    const cleanKeywords = uniqueStrings(keywords, { max: 15 });
    if (cleanKeywords.length) push('keywords', cleanKeywords, 'jsonld.keywords', cleanKeywords.join(', '));
  }

  // ---- OpenGraph and meta tags -------------------------------------------
  const meta = (selector, attr = 'content') => clean($(selector).first().attr(attr));

  const ogSiteName = meta('meta[property="og:site_name"]');
  if (ogSiteName) push('company_name', ogSiteName, 'og.site_name', ogSiteName);

  const ogDescription =
    meta('meta[property="og:description"]') || meta('meta[name="description"]');
  if (ogDescription) push('_raw_description', ogDescription, 'og.description', ogDescription);

  const ogUrl = meta('meta[property="og:url"]');
  if (ogUrl && canonicalDomain(ogUrl) === domain) push('website', ogUrl, 'og.url', ogUrl);

  const metaKeywords = meta('meta[name="keywords"]');
  if (metaKeywords) {
    const list = uniqueStrings(metaKeywords.split(/[,;]/).map((k) => k.trim()), { max: 15 });
    if (list.length > 1) push('keywords', list, 'meta.keywords', metaKeywords);
  }

  // ---- outbound social links ---------------------------------------------
  const socialLinks = [];
  $('a[href]').each((_, el) => {
    const href = resolveLink(url, $(el).attr('href'));
    if (href && socialNetworkFor(href)) socialLinks.push(href);
  });
  const linkHandles = handlesFrom(socialLinks);
  if (Object.keys(linkHandles).length) {
    push('social_handles', linkHandles, 'links.social', Object.values(linkHandles).join(' '));
  }

  // ---- page title as a weak name signal -----------------------------------
  // Only the homepage title is a plausible company name. On inner pages the
  // leading segment is the section name ("Team | Acme"), which would otherwise
  // be stored as the company's name.
  const title = clean($('title').first().text());
  if (title && (page.label === 'home' || !page.label)) {
    const candidate = title.split(/[|\-–—:]/)[0].trim();
    if (candidate && candidate.length > 1 && candidate.length < 60 && !isSectionWord(candidate)) {
      out.push(
        observation({
          field: 'company_name',
          value: candidate,
          sourceUrl: url,
          sourceType: 'official_text',
          method: 'deterministic:title',
          evidence: title,
          collector: 'structured',
        }),
      );
    }
  }

  return out;
}

/** Navigation words that are a page section, never a company name. */
const SECTION_WORDS = new Set([
  'home', 'homepage', 'about', 'about us', 'contact', 'contact us', 'team',
  'our team', 'careers', 'career', 'jobs', 'blog', 'news', 'products',
  'services', 'solutions', 'privacy', 'privacy policy', 'terms', 'legal',
  'imprint', 'impressum', 'faq', 'support', 'login', 'sign in', 'pricing',
  'leadership', 'management', 'our story', 'who we are', 'what we do',
]);

function isSectionWord(text) {
  return SECTION_WORDS.has(String(text).trim().toLowerCase());
}

function jsonLdNodes($) {
  const nodes = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    if (!raw?.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return; // malformed JSON-LD is common; skip quietly
    }
    walk(parsed, nodes);
  });
  return nodes;
}

function walk(node, out, depth = 0) {
  if (!node || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out, depth + 1);
    return;
  }
  if (typeof node !== 'object') return;
  if (node['@graph']) walk(node['@graph'], out, depth + 1);
  if (node['@type']) out.push(node);
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') walk(value, out, depth + 1);
  }
}

function clean(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    if (value['@value']) return collapse(String(value['@value']));
    if (value.name) return collapse(String(value.name));
    return null;
  }
  const text = collapse(String(value));
  return text || null;
}

export function formatAddress(node) {
  if (!node) return null;
  const address = Array.isArray(node) ? node[0] : node;
  if (typeof address === 'string') {
    const text = collapse(address);
    return text ? { formatted: text } : null;
  }
  if (typeof address !== 'object') return null;

  const parts = {
    street: clean(address.streetAddress),
    locality: clean(address.addressLocality),
    region: clean(address.addressRegion),
    postal_code: clean(address.postalCode),
    country: clean(address.addressCountry),
  };
  const formatted = [parts.street, parts.locality, parts.region, parts.postal_code, parts.country]
    .filter(Boolean)
    .join(', ');
  if (!formatted) return null;
  return { ...parts, formatted };
}

function handlesFrom(urls) {
  const handles = {};
  for (const url of urls || []) {
    const network = socialNetworkFor(url);
    if (network && !handles[network]) handles[network] = url;
  }
  return handles;
}

function employeeCount(node) {
  if (!node) return null;
  if (typeof node === 'number') return String(node);
  if (typeof node === 'string') return collapse(node);
  if (typeof node === 'object') {
    if (node.value) return String(node.value);
    if (node.minValue || node.maxValue) {
      return [node.minValue, node.maxValue].filter((v) => v !== undefined).join('-');
    }
  }
  return null;
}

/** Accept ISO dates and bare years; reject anything else rather than guess. */
export function normalizeDate(input) {
  const text = String(input || '').trim();
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return iso[0];
  const yearMonth = text.match(/^(\d{4})-(\d{2})$/);
  if (yearMonth) return `${yearMonth[1]}-${yearMonth[2]}`;
  const year = text.match(/^(1[89]\d{2}|20\d{2})$/);
  if (year) return year[1];
  const parsed = Date.parse(text);
  if (!Number.isNaN(parsed)) {
    const date = new Date(parsed);
    if (date.getUTCFullYear() > 1700 && date.getUTCFullYear() <= new Date().getUTCFullYear() + 1) {
      return date.toISOString().slice(0, 10);
    }
  }
  return null;
}
