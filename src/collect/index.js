import log from '../logger.js';
import { recordCollectionRun } from '../store/telemetry.js';
import { collectSite } from './website.js';
import { extractStructured } from './structured.js';
import { collectDns } from './dns.js';
import { collectRdap } from './rdap.js';
import { collectWayback } from './wayback.js';
import { collectRegistry } from './registry.js';
import { collectContacts } from './contacts.js';
import { collectPeople } from './people.js';
import { collectCareers } from './careers.js';
import { isMeaningful } from './observation.js';

/**
 * The collection stage. Deterministic only — no model is called here.
 *
 * Its output is a corpus (the text we actually fetched) plus a list of
 * observations. Extraction later works from this corpus and nothing else, which
 * is what makes the "no facts from model memory" rule enforceable.
 */
export async function collect(domain, { companyId = null, companyNameHint = null } = {}) {
  const observations = [];
  const facts = {};
  const timings = {};
  let pages = [];

  const run = async (name, fn) => {
    const started = Date.now();
    try {
      const result = (await fn()) || {};
      const produced = (result.observations || []).filter(isMeaningful);
      observations.push(...produced);
      Object.assign(facts, result.facts || {});
      timings[name] = Date.now() - started;
      recordCollectionRun({
        companyId,
        collector: name,
        status: result.skipped ? 'skipped' : produced.length ? 'ok' : 'empty',
        observations: produced.length,
        pagesFetched: result.fetched || 0,
        error: result.skipped || null,
        durationMs: timings[name],
      });
      return result;
    } catch (err) {
      timings[name] = Date.now() - started;
      log.warn('collector failed', { collector: name, domain, err: String(err?.message || err) });
      recordCollectionRun({
        companyId,
        collector: name,
        status: 'error',
        error: err?.message || String(err),
        durationMs: timings[name],
      });
      // One dead source must never fail the whole enrichment.
      return {};
    }
  };

  // --- 1. the company's own website ----------------------------------------
  const site = await run('website', async () => {
    const result = await collectSite(domain);
    pages = result.pages;
    return {
      fetched: result.fetched,
      facts: { pages_fetched: result.pages.length, site_reachable: result.reachable },
      observations: [],
      skipped: result.reachable ? null : 'site unreachable',
    };
  });

  // --- 2-5. everything derivable from the fetched pages themselves ---------
  await run('structured', () => ({
    observations: pages.flatMap((page) => extractStructured(page, domain)),
  }));

  const peopleResult = await run('people', () => collectPeople(pages, { domain }));
  const personNames = (peopleResult.people || []).map((p) => p.name);

  await run('contacts', () => ({
    observations: collectContacts(pages, domain, { personNames }),
  }));

  await run('careers', () => collectCareers(pages));

  // --- 6. infrastructure records -------------------------------------------
  await run('dns', () => collectDns(domain));
  await run('rdap', () => collectRdap(domain));
  await run('wayback', () => collectWayback(domain));

  // --- 7. registry, using the best name we now have -------------------------
  const nameForRegistry =
    bestName(observations) || companyNameHint || null;
  await run('registry', () => collectRegistry(domain, { companyName: nameForRegistry }));

  const corpus = buildCorpus(pages);

  log.info('collection complete', {
    domain,
    pages: pages.length,
    observations: observations.length,
    corpusChars: corpus.text.length,
  });

  return { observations, facts, pages, corpus, timings, reachable: !!site.facts?.site_reachable };
}

function bestName(observations) {
  const names = observations.filter((o) => o.field === 'company_name');
  const structured = names.find((o) => o.sourceType === 'official_structured');
  return (structured || names[0])?.value ?? null;
}

/**
 * The corpus is the exact text extraction is allowed to use. Each document gets
 * a stable id so an extracted value can point at the document it came from, and
 * so evidence can be checked against the right source.
 */
/**
 * Everything derivable from a set of pages, with no network access.
 *
 * Shared by the live pipeline and by cache-only re-extraction, so that a
 * methodology change re-runs exactly the same page logic over cached HTML that
 * it would have run over freshly fetched HTML.
 */
export function observeFromPages(pages, domain) {
  const structured = pages.flatMap((page) => extractStructured(page, domain));
  const { observations: people, people: peopleList } = collectPeople(pages, { domain });
  const contacts = collectContacts(pages, domain, {
    personNames: (peopleList || []).map((p) => p.name),
  });
  const careers = collectCareers(pages);

  return {
    observations: [...structured, ...people, ...contacts, ...(careers.observations || [])],
    facts: careers.facts || {},
  };
}

export function buildCorpus(pages) {
  const documents = pages
    .filter((page) => page.text && page.text.trim().length > 40)
    .map((page, index) => ({
      id: `doc${index + 1}`,
      url: page.finalUrl || page.url,
      label: page.label,
      text: page.text,
    }));

  return {
    documents,
    text: documents.map((doc) => doc.text).join('\n\n'),
    byId: Object.fromEntries(documents.map((doc) => [doc.id, doc])),
  };
}

export { collectSite, extractStructured };
