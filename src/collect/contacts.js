import * as cheerio from 'cheerio';
import { observation } from './observation.js';
import { isFreeEmailDomain, socialNetworkFor } from '../net/policy.js';
import { registrableDomain, resolveLink } from '../util/url.js';
import { normalizeForCompare, uniqueStrings } from '../util/text.js';

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;

/** Mailboxes that belong to a function, not a person. */
const ROLE_LOCAL_PARTS = new Set([
  'info', 'contact', 'hello', 'hi', 'sales', 'support', 'help', 'admin', 'office',
  'enquiries', 'inquiries', 'enquiry', 'team', 'mail', 'email', 'press', 'media',
  'marketing', 'careers', 'jobs', 'hr', 'recruitment', 'legal', 'privacy', 'dpo',
  'billing', 'accounts', 'finance', 'invoice', 'orders', 'service', 'customerservice',
  'noreply', 'no-reply', 'donotreply', 'webmaster', 'postmaster', 'abuse', 'security',
  'partners', 'business', 'bd', 'general', 'reception', 'booking', 'bookings',
]);

export function extractEmails(html, text = '') {
  const found = new Set();
  if (html) {
    const $ = cheerio.load(html);
    $('a[href^="mailto:"]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const address = href.replace(/^mailto:/i, '').split('?')[0].trim();
      if (address) found.add(address.toLowerCase());
    });
  }
  for (const source of [text, html || '']) {
    for (const match of String(source).matchAll(EMAIL_RE)) {
      found.add(match[0].toLowerCase());
    }
  }
  return [...found].filter((email) => {
    // Filter out image filenames and tracking pixels that look like addresses.
    if (/\.(png|jpe?g|gif|svg|webp|css|js)$/i.test(email)) return false;
    if (email.includes('..')) return false;
    if (/^\d+@/.test(email)) return false;
    return true;
  });
}

/** Emails on the company's own domain, excluding free mail hosts. */
export function ownDomainEmails(emails, domain) {
  const registrable = registrableDomain(domain);
  return emails.filter((email) => {
    const host = email.split('@')[1];
    if (!host || isFreeEmailDomain(host)) return false;
    return registrableDomain(host) === registrable;
  });
}

/**
 * Infer the company's email format.
 *
 * With a known person name the inference is direct and reliable: match the
 * local part against that person's first and last name. Without one we fall
 * back to structure, which distinguishes {first}.{last} from {first}_{last} but
 * cannot tell {first}{last} from a single-token username — so that case returns
 * a lower confidence and lands in review.
 */
export function inferEmailPattern(emails, domain, personNames = []) {
  const candidates = ownDomainEmails(emails, domain).filter((email) => {
    const local = email.split('@')[0];
    return !ROLE_LOCAL_PARTS.has(local.replace(/[._-]/g, ''));
  });
  if (!candidates.length) return null;

  const host = candidates[0].split('@')[1];
  const people = personNames
    .map((name) => normalizeForCompare(name).split(' ').filter(Boolean))
    .filter((tokens) => tokens.length >= 2);

  for (const email of candidates) {
    const local = email.split('@')[0].toLowerCase();
    for (const tokens of people) {
      const first = tokens[0];
      const last = tokens[tokens.length - 1];
      const pattern = matchAgainstName(local, first, last);
      if (pattern) {
        return {
          pattern: `${pattern}@${host}`,
          confidence: 0.92,
          evidence: `${email} matches ${first} ${last}`,
          basis: 'name_match',
        };
      }
    }
  }

  // Structural fallback.
  for (const email of candidates) {
    const local = email.split('@')[0].toLowerCase();
    if (/^[a-z]+\.[a-z]+$/.test(local)) {
      return { pattern: `{first}.{last}@${host}`, confidence: 0.7, evidence: email, basis: 'structure' };
    }
    if (/^[a-z]+_[a-z]+$/.test(local)) {
      return { pattern: `{first}_{last}@${host}`, confidence: 0.7, evidence: email, basis: 'structure' };
    }
    if (/^[a-z]+-[a-z]+$/.test(local)) {
      return { pattern: `{first}-{last}@${host}`, confidence: 0.65, evidence: email, basis: 'structure' };
    }
  }

  const simple = candidates.find((email) => /^[a-z]{2,}$/.test(email.split('@')[0]));
  if (simple) {
    return {
      pattern: `{first}@${host}`,
      confidence: 0.5,
      evidence: simple,
      basis: 'structure_ambiguous',
    };
  }
  return null;
}

function matchAgainstName(local, first, last) {
  const f = first[0];
  const l = last[0];
  const candidates = [
    [`${first}.${last}`, '{first}.{last}'],
    [`${first}_${last}`, '{first}_{last}'],
    [`${first}-${last}`, '{first}-{last}'],
    [`${first}${last}`, '{first}{last}'],
    [`${f}${last}`, '{f}{last}'],
    [`${f}.${last}`, '{f}.{last}'],
    [`${first}${l}`, '{first}{l}'],
    [`${first}.${l}`, '{first}.{l}'],
    [`${last}${f}`, '{last}{f}'],
    [`${last}.${first}`, '{last}.{first}'],
    [first, '{first}'],
    [last, '{last}'],
  ];
  for (const [literal, pattern] of candidates) {
    if (local === literal) return pattern;
  }
  return null;
}

/** Emails, phones and social links across every fetched page. */
export function collectContacts(pages, domain, { personNames = [] } = {}) {
  const out = [];
  const allEmails = new Set();
  const socials = {};
  const phones = new Set();
  let evidenceUrl = null;

  for (const page of pages) {
    const emails = extractEmails(page.html, page.text);
    if (emails.length && !evidenceUrl) evidenceUrl = page.finalUrl || page.url;
    for (const email of emails) allEmails.add(email);

    if (page.html) {
      const $ = cheerio.load(page.html);
      $('a[href]').each((_, el) => {
        const href = $(el).attr('href') || '';
        if (/^tel:/i.test(href)) {
          const phone = href.replace(/^tel:/i, '').trim();
          if (phone.replace(/\D/g, '').length >= 7) phones.add(phone);
        }
        const url = resolveLink(page.finalUrl || page.url, href);
        const network = url ? socialNetworkFor(url) : null;
        if (network && !socials[network]) socials[network] = url;
      });
    }
  }

  if (Object.keys(socials).length) {
    out.push(
      observation({
        field: 'social_handles',
        value: socials,
        sourceUrl: evidenceUrl || `https://${domain}`,
        sourceType: 'official_structured',
        method: 'deterministic:links.social',
        evidence: Object.values(socials).join(' '),
        collector: 'contacts',
      }),
    );
  }

  const emails = [...allEmails];
  const own = ownDomainEmails(emails, domain);
  if (own.length) {
    out.push(
      observation({
        field: '_emails',
        value: uniqueStrings(own, { max: 25 }),
        sourceUrl: evidenceUrl,
        sourceType: 'official_text',
        method: 'deterministic:mailto',
        evidence: own.slice(0, 5).join(', '),
        collector: 'contacts',
      }),
    );
  }

  const inferred = inferEmailPattern(emails, domain, personNames);
  if (inferred) {
    out.push(
      observation({
        field: 'email_pattern',
        value: inferred.pattern,
        sourceUrl: evidenceUrl,
        sourceType: inferred.basis === 'name_match' ? 'official_text' : 'inference',
        method: `deterministic:email_pattern.${inferred.basis}`,
        evidence: inferred.evidence,
        confidence: inferred.confidence,
        collector: 'contacts',
      }),
    );
  }

  if (phones.size) {
    out.push(
      observation({
        field: '_phones',
        value: [...phones].slice(0, 10),
        sourceUrl: evidenceUrl,
        sourceType: 'official_text',
        method: 'deterministic:tel',
        evidence: [...phones].slice(0, 3).join(', '),
        collector: 'contacts',
      }),
    );
  }

  return out;
}
