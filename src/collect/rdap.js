import { fetchJson } from '../net/fetcher.js';
import { observation } from './observation.js';
import { registrableDomain } from '../util/url.js';
import { normalizeDate } from './structured.js';

/**
 * RDAP is the machine-readable replacement for WHOIS. rdap.org redirects to the
 * authoritative registry for each TLD, so one endpoint covers most domains.
 *
 * Important: domain registration is an UPPER BOUND on the company's online
 * presence, not its founding date. A 1952 manufacturer may have registered its
 * domain in 1998. The observation is therefore filed under its own field and
 * only ever used to corroborate or contradict a stated founding date.
 */
export async function collectRdap(domain) {
  const registrable = registrableDomain(domain) || domain;
  const res = await fetchJson(`https://rdap.org/domain/${encodeURIComponent(registrable)}`, {
    ttlDays: 180,
  });
  if (!res.json) return { observations: [], facts: {} };

  const out = [];
  const facts = {};
  const events = Array.isArray(res.json.events) ? res.json.events : [];

  const registration = events.find((e) => e.eventAction === 'registration');
  if (registration?.eventDate) {
    const date = normalizeDate(registration.eventDate);
    if (date) {
      facts.domain_registered = date;
      out.push(
        observation({
          field: '_domain_registered',
          value: date,
          sourceUrl: `https://rdap.org/domain/${registrable}`,
          sourceType: 'dns',
          method: 'deterministic:rdap.registration',
          evidence: `RDAP registration event: ${registration.eventDate}`,
          collector: 'rdap',
        }),
      );
    }
  }

  const expiry = events.find((e) => e.eventAction === 'expiration');
  if (expiry?.eventDate) facts.domain_expires = normalizeDate(expiry.eventDate);

  // Registrant organisation is often redacted post-GDPR, but when present it is
  // a strong legal-name signal.
  for (const entity of res.json.entities || []) {
    const roles = entity.roles || [];
    if (!roles.includes('registrant')) continue;
    const org = vcardValue(entity.vcardArray, 'org');
    if (org) {
      out.push(
        observation({
          field: 'name_variations',
          value: [org],
          sourceUrl: `https://rdap.org/domain/${registrable}`,
          sourceType: 'registry',
          method: 'deterministic:rdap.registrant',
          evidence: `RDAP registrant org: ${org}`,
          collector: 'rdap',
        }),
      );
      facts.registrant_org = org;
    }
  }

  return { observations: out, facts };
}

function vcardValue(vcardArray, key) {
  if (!Array.isArray(vcardArray) || vcardArray.length < 2) return null;
  const entries = vcardArray[1];
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry[0] !== key) continue;
    const value = entry[3];
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.filter(Boolean).join(' ').trim();
      if (joined) return joined;
    }
  }
  return null;
}
