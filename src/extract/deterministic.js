import { observation } from '../collect/observation.js';
import { normalizeForCompare, truncateWords, wordCount, uniqueStrings, collapse } from '../util/text.js';

/**
 * Rules that produce fields from what the collectors already found, without a
 * model. Anything expressible here should never be sent to an LLM: it is
 * cheaper, faster, deterministic and auditable.
 */
export function deriveObservations({ observations, facts, domain, methodology }) {
  const out = [];
  const byField = index(observations);

  // --- website is known by construction -------------------------------------
  out.push(
    observation({
      field: 'website',
      value: `https://${domain}`,
      sourceUrl: `https://${domain}`,
      sourceType: facts.site_reachable ? 'official_structured' : 'inference',
      method: 'deterministic:canonical_domain',
      evidence: facts.site_reachable
        ? 'Homepage responded at this domain'
        : 'Domain supplied as input; site not reachable at collection time',
      confidence: facts.site_reachable ? 0.99 : 0.6,
      collector: 'derived',
    }),
  );

  // --- short description from the site's own meta description ---------------
  // A meta description is written by the company about itself, which makes it a
  // better starting point than anything a model invents.
  const rawDescriptions = byField.get('_raw_description') || [];
  const bestDescription = rawDescriptions
    .map((obs) => collapse(String(obs.value)))
    .filter((text) => wordCount(text) >= 5 && wordCount(text) <= 60)
    .sort((a, b) => wordCount(b) - wordCount(a))[0];

  if (bestDescription) {
    const nameObs = (byField.get('company_name') || [])[0];
    const startsWithName =
      nameObs &&
      normalizeForCompare(bestDescription).startsWith(normalizeForCompare(String(nameObs.value)));

    // The methodology forbids opening with the company name. Rather than
    // discard an otherwise good description, strip the leading name.
    let text = bestDescription;
    if (startsWithName) {
      const nameLength = String(nameObs.value).length;
      text = collapse(bestDescription.slice(nameLength).replace(/^[\s,:–—-]+(is|are|was)?\s*/i, ''));
    }
    if (text && wordCount(text) >= 5) {
      const spec = methodology.fields.short_description;
      out.push(
        observation({
          field: 'short_description',
          value: truncateWords(text, spec?.maxWords ?? 28),
          sourceUrl: rawDescriptions[0].sourceUrl,
          sourceType: 'official_structured',
          method: 'deterministic:meta_description',
          evidence: bestDescription.slice(0, 300),
          confidence: startsWithName ? 0.72 : 0.8,
          collector: 'derived',
        }),
      );
    }
  }

  // --- locations implied by the headquarters address ------------------------
  const address = (byField.get('hq_address') || [])[0];
  if (address?.value) {
    const locality = address.value.locality || null;
    const region = address.value.region || null;
    const label = [locality, region].filter(Boolean).join(', ');
    if (label) {
      out.push(
        observation({
          field: 'locations',
          value: [label],
          sourceUrl: address.sourceUrl,
          sourceType: 'inference',
          method: 'deterministic:from_hq_address',
          evidence: address.value.formatted,
          collector: 'derived',
        }),
      );
    }
  }

  // --- keywords from technologies actually named ----------------------------
  const tech = (byField.get('tech_signals') || []).flatMap((obs) => obs.value || []);
  if (tech.length >= 3) {
    out.push(
      observation({
        field: 'keywords',
        value: uniqueStrings(tech, { max: 10 }),
        sourceUrl: (byField.get('tech_signals') || [])[0]?.sourceUrl,
        sourceType: 'inference',
        method: 'deterministic:from_tech_signals',
        evidence: `Technologies named by the company: ${tech.slice(0, 8).join(', ')}`,
        confidence: 0.6,
        collector: 'derived',
      }),
    );
  }

  return out;
}

/**
 * Cross-check a stated founding date against the two independent lower bounds
 * we can measure: when the domain was registered, and when the site was first
 * archived.
 *
 * These are bounds on ONLINE presence, not on the company's existence. An old
 * company with a young domain is completely normal, so that direction is only
 * noted. The suspicious direction is the other one: a company claiming to be
 * founded years AFTER its own domain was already registered and archived.
 */
export function corroborateStartDate({ startDate, domainRegistered, firstArchived }) {
  if (!startDate) return null;

  const year = (value) => (value ? Number(String(value).slice(0, 4)) : null);
  const founded = year(startDate);
  const registered = year(domainRegistered);
  const archived = year(firstArchived);
  if (!founded) return null;

  const notes = [];
  let adjustment = 0;

  const onlineFirst = [registered, archived].filter(Boolean).sort((a, b) => a - b)[0];

  if (onlineFirst && founded > onlineFirst + 1) {
    notes.push(
      `stated founding year ${founded} is later than the first online presence (${onlineFirst})`,
    );
    adjustment -= 0.25;
  } else if (onlineFirst && founded <= onlineFirst && onlineFirst - founded <= 3) {
    notes.push(`founding year ${founded} is consistent with first online presence ${onlineFirst}`);
    adjustment += 0.08;
  } else if (onlineFirst && founded < onlineFirst - 3) {
    notes.push(
      `company predates its web presence by ${onlineFirst - founded} years, which is common for established firms`,
    );
  }

  const thisYear = new Date().getUTCFullYear();
  if (founded > thisYear) {
    notes.push(`founding year ${founded} is in the future`);
    adjustment -= 0.6;
  }

  return { notes, adjustment, founded, domainRegisteredYear: registered, firstArchivedYear: archived };
}

/** Signals a company may be dormant or the domain parked. */
export function livenessSignals({ facts, corpus, observations }) {
  const signals = [];
  if (!facts.site_reachable) signals.push('website did not respond');
  if (facts.pages_fetched <= 1) signals.push('only one page could be fetched');
  if (!observations.some((o) => o.field === '_domain_receives_mail')) {
    signals.push('domain has no MX records — it cannot receive email');
  }
  if (corpus.text.length < 500) signals.push('very little text on the site');
  if (/domain (is )?for sale|buy this domain|parked (free )?courtesy/i.test(corpus.text)) {
    signals.push('domain appears to be parked or for sale');
  }
  if (facts.registry_status && /dissolved|liquidat|struck off|inactive/i.test(facts.registry_status)) {
    signals.push(`registry status: ${facts.registry_status}`);
  }
  return signals;
}

function index(observations) {
  const map = new Map();
  for (const obs of observations) {
    if (!map.has(obs.field)) map.set(obs.field, []);
    map.get(obs.field).push(obs);
  }
  return map;
}
