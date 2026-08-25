import { isNonCompanyHost } from '../net/policy.js';

/**
 * Multi-part public suffixes we care about. A full Public Suffix List would be
 * a dependency and a monthly update; this covers the cases that actually break
 * naive "last two labels" logic for company domains.
 */
const MULTI_PART_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz',
  'co.za', 'org.za', 'net.za',
  'com.br', 'net.br', 'org.br',
  'com.sg', 'com.my', 'com.hk', 'com.tw', 'com.cn', 'com.mx', 'com.ar',
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp',
  'co.kr', 'or.kr',
  'com.tr', 'com.ua', 'com.pl', 'com.es', 'com.pt', 'com.co', 'com.ph',
  'co.il', 'co.id', 'co.th', 'com.vn', 'com.sa', 'com.eg', 'com.ng',
]);

export function normalizeUrl(input) {
  if (!input) return null;
  let text = String(input).trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = `https://${text.replace(/^\/+/, '')}`;
  try {
    const url = new URL(text);
    url.hash = '';
    // Strip tracking parameters, which fragment the cache for no benefit.
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|mc_cid|mc_eid|ref|source)/i.test(key)) url.searchParams.delete(key);
    }
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.toString();
  } catch {
    return null;
  }
}

export function hostOf(input) {
  const normalized = normalizeUrl(input);
  if (!normalized) return null;
  try {
    return new URL(normalized).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** Strip a leading www. and lowercase. This is the company's canonical key. */
export function canonicalDomain(input) {
  const host = hostOf(input);
  if (!host) return null;
  const clean = host.replace(/^www\./, '');
  if (!clean.includes('.')) return null;
  return clean;
}

/** apex domain: "shop.acme.co.uk" -> "acme.co.uk" */
export function registrableDomain(input) {
  const domain = canonicalDomain(input);
  if (!domain) return null;
  const parts = domain.split('.');
  if (parts.length <= 2) return domain;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join('.');
  return lastTwo;
}

export function isSameSite(a, b) {
  const da = registrableDomain(a);
  const db = registrableDomain(b);
  return !!da && da === db;
}

export function originOf(input) {
  const normalized = normalizeUrl(input);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin;
  } catch {
    return null;
  }
}

export function resolveLink(base, href) {
  if (!href) return null;
  try {
    const url = new URL(href, base);
    if (!/^https?:$/.test(url.protocol)) return null;
    return normalizeUrl(url.toString());
  } catch {
    return null;
  }
}

/** Would this URL be a plausible company homepage? */
export function looksLikeCompanySite(input) {
  const host = hostOf(input);
  if (!host) return false;
  if (isNonCompanyHost(host)) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  return host.includes('.');
}

/** "acme-widgets.co.uk" -> "acme widgets", used for name/domain agreement. */
export function domainToWords(domain) {
  const registrable = registrableDomain(domain);
  if (!registrable) return '';
  const label = registrable.split('.')[0];
  return label.replace(/[-_]+/g, ' ').trim();
}
