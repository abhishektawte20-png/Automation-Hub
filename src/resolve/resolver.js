import log from '../logger.js';
import { fetchUrl } from '../net/fetcher.js';
import { extractStructured } from '../collect/structured.js';
import { htmlToText, similarity, stripLegalSuffix } from '../util/text.js';
import {
  canonicalDomain,
  normalizeUrl,
  looksLikeCompanySite,
  domainToWords,
  registrableDomain,
} from '../util/url.js';

/**
 * Entity resolution.
 *
 * This is the step that decides which company everything downstream is about.
 * It is also the step most pipelines under-build: resolve to the wrong company
 * and every field after it is confidently, invisibly wrong. So it returns a
 * confidence of its own, and refuses rather than guesses when a name has no
 * website attached.
 *
 * Input can be a website, a name, or both. Output is a canonical domain.
 */
export async function resolve({ website = null, name = null, domain = null } = {}) {
  const trace = [];

  // --- 1. an explicit domain or website wins outright ----------------------
  const direct = domain || website;
  if (direct) {
    const canonical = canonicalDomain(direct);
    if (!canonical) {
      return fail('input website could not be parsed', { website, name });
    }
    if (!looksLikeCompanySite(canonical)) {
      return fail(
        `"${canonical}" is a platform or aggregator, not a company's own site`,
        { website, name },
      );
    }

    const check = await verifyDomain(canonical, name);
    trace.push(...check.trace);

    if (!check.reachable) {
      // Unreachable is not disqualifying: sites go down, and the registry and
      // DNS collectors can still work. But confidence drops and the record is
      // flagged.
      return {
        ok: true,
        domain: canonical,
        confidence: 0.55,
        canonicalName: name || null,
        reason: 'website supplied but not reachable at collection time',
        trace,
      };
    }

    let confidence = 0.9;
    if (name && check.siteName) {
      const agreement = similarity(name, check.siteName);
      confidence = agreement >= 0.6 ? 0.97 : agreement >= 0.3 ? 0.8 : 0.62;
      trace.push({
        step: 'name_agreement',
        supplied: name,
        onSite: check.siteName,
        score: Number(agreement.toFixed(2)),
      });
    }

    return {
      ok: true,
      domain: canonical,
      confidence,
      canonicalName: check.siteName || name || null,
      trace,
    };
  }

  // --- 2. name only --------------------------------------------------------
  if (name) {
    const guesses = domainGuessesFor(name);
    trace.push({ step: 'guess_domains', guesses });

    for (const guess of guesses) {
      const check = await verifyDomain(guess, name);
      trace.push(...check.trace);
      if (!check.reachable || !check.siteName) continue;

      const agreement = similarity(name, check.siteName);
      if (agreement >= 0.7) {
        return {
          ok: true,
          domain: guess,
          confidence: 0.78, // never as trusted as a supplied website
          canonicalName: check.siteName,
          reason: `guessed domain "${guess}" matches the supplied name (${agreement.toFixed(2)})`,
          trace,
        };
      }
    }

    // Deliberate refusal. Searching the open web for a company name is where
    // wrong-company errors come from; a human picking the right domain once is
    // cheaper than a silently wrong record propagating through the database.
    return fail(
      'name supplied with no website, and no confident domain guess. Supply a website, or resolve this one by hand.',
      { website, name },
      trace,
    );
  }

  return fail('neither a name nor a website was supplied', { website, name });
}

function fail(reason, input, trace = []) {
  log.debug('resolution failed', { reason, ...input });
  return { ok: false, domain: null, confidence: 0, reason, trace, needsHuman: true };
}

/** Fetch the homepage and read back the name the site claims for itself. */
async function verifyDomain(domain, expectedName) {
  const trace = [];
  const url = normalizeUrl(`https://${domain}`);
  const res = await fetchUrl(url);

  if (!res.body || res.status >= 400 || res.skipped) {
    trace.push({ step: 'fetch', domain, status: res.status, ok: false, reason: res.reason });
    return { reachable: false, siteName: null, trace };
  }

  const page = {
    url,
    finalUrl: res.finalUrl || url,
    label: 'home',
    html: res.body,
    text: htmlToText(res.body),
  };

  // A redirect to a different registrable domain usually means the company was
  // acquired or rebranded. Follow it: that is the live entity.
  const landedDomain = canonicalDomain(page.finalUrl);
  if (landedDomain && registrableDomain(landedDomain) !== registrableDomain(domain)) {
    trace.push({ step: 'redirect', from: domain, to: landedDomain });
  }

  const structured = extractStructured(page, domain);
  const nameObs = structured.filter((o) => o.field === 'company_name');
  const preferred =
    nameObs.find((o) => o.method === 'deterministic:jsonld.name') ||
    nameObs.find((o) => o.method === 'deterministic:og.site_name') ||
    nameObs[0];

  trace.push({
    step: 'fetch',
    domain,
    status: res.status,
    ok: true,
    siteName: preferred?.value ?? null,
    expectedName: expectedName ?? null,
  });

  return {
    reachable: true,
    siteName: preferred?.value ?? null,
    redirectedTo: landedDomain !== domain ? landedDomain : null,
    trace,
  };
}

/**
 * Domain guesses from a company name. Intentionally conservative: a handful of
 * obvious constructions, each of which must then pass the name-agreement check.
 */
export function domainGuessesFor(name) {
  const base = stripLegalSuffix(name).replace(/\s+/g, '');
  const hyphenated = stripLegalSuffix(name).replace(/\s+/g, '-');
  if (!base || base.length < 3) return [];

  const stems = [...new Set([base, hyphenated].filter((s) => s.length >= 3 && s.length <= 40))];
  const tlds = ['com', 'io', 'co', 'net', 'org'];
  const guesses = [];
  for (const stem of stems) {
    for (const tld of tlds) guesses.push(`${stem}.${tld}`);
  }
  return guesses.slice(0, 8);
}

/**
 * Does a domain plausibly belong to a company of this name? Used to catch a
 * spreadsheet row whose name and website disagree.
 */
export function nameDomainAgreement(name, domain) {
  return similarity(name, domainToWords(domain));
}
