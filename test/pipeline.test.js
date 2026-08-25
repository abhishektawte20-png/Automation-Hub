import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { migrate } from '../src/db/index.js';
import { putPage } from '../src/store/pageCache.js';
import { enrichCompany } from '../src/pipeline/enrich.js';
import { resolveCompany } from '../src/store/companies.js';
import { getFields, reviewQueue, recordReview } from '../src/store/fields.js';
import { fillRates, overrideRates, collectorPerformance } from '../src/metrics/metrics.js';
import { domainGuessesFor, nameDomainAgreement } from '../src/resolve/resolver.js';
import { compareValues } from '../src/eval/golden.js';
import { loadMethodology } from '../src/methodology/index.js';
import { PAGES, DOMAIN } from './fixtures/site.js';

migrate();

/**
 * Seed the page cache with the fixture site, then run the pipeline in
 * cache-only mode. This exercises resolve -> collect -> extract -> verify ->
 * store end to end with no network access and no LLM, which is exactly the path
 * a methodology backfill takes in production.
 */
function seedFixtureSite(domain = DOMAIN) {
  for (const page of PAGES) {
    const url = `https://${domain}${page.path === '/' ? '' : page.path}`;
    putPage({ url, finalUrl: url, status: 200, contentType: 'text/html', body: page.html });
  }
}

test('the full pipeline turns a cached site into a provenanced record', async () => {
  seedFixtureSite();
  const result = await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  assert.equal(result.ok, true);
  assert.equal(result.domain, DOMAIN);

  const record = result.record;
  assert.equal(record.company_name, 'Northwind Analytics');
  assert.equal(record.start_date, '2014-03-11');
  assert.equal(record.website, `https://${DOMAIN}`);
  assert.equal(record.c_level_name, 'Priya Raghunathan');
  assert.equal(record.c_level_title, 'Chief Executive Officer');
  assert.equal(record.email_pattern, `{first}.{last}@${DOMAIN}`);
  assert.ok(record.hq_address.formatted.includes('Leeds'));
  assert.ok(record.social_handles.linkedin.includes('northwind-analytics'));
  assert.ok(record.name_variations.includes('Northwind Analytics Ltd'));
  assert.ok(record.tech_signals.includes('Python'));
  assert.ok(record.locations.some((l) => l.includes('Leeds')));
});

test('the short description does not open with the company name', async () => {
  seedFixtureSite();
  const result = await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  const description = result.record.short_description;
  assert.ok(description, 'a description should be derived from the meta description');
  assert.ok(
    !description.toLowerCase().startsWith('northwind'),
    `description must not start with the company name, got: ${description}`,
  );
  assert.ok(description.split(/\s+/).length <= 28);
});

test('every stored field can name its source and its evidence', async () => {
  seedFixtureSite();
  const result = await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  for (const [field, provenance] of Object.entries(result.record._provenance)) {
    assert.ok(provenance.source_type, `${field} has no source type`);
    assert.ok(provenance.method, `${field} has no method`);
    assert.ok(
      typeof provenance.confidence === 'number' && provenance.confidence >= 0,
      `${field} has no usable confidence`,
    );
  }
});

test('with no LLM, nothing is filled that the site does not state', async () => {
  seedFixtureSite();
  const result = await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  // These are LLM-only fields in the methodology. Without a model they must be
  // absent, never guessed by some fallback.
  assert.equal(result.record.full_description, undefined);
  assert.equal(result.record.primary_industry, undefined);
  assert.ok(result.fillRate.missing.includes('primary_industry'));
});

test('re-running does not duplicate history when nothing changed', async () => {
  seedFixtureSite();
  await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });
  const second = await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  assert.equal(second.stages.verify.changed, 0, 'a repeat run should change nothing');
});

test('a name with no website is refused rather than guessed at', async () => {
  const result = await enrichCompany({ name: 'Some Company That Does Not Exist Anywhere' });

  assert.equal(result.ok, false);
  assert.equal(result.needsHuman, true);
  assert.match(result.reason, /website|resolve/i);
});

test('the review queue is populated and a correction sticks', async () => {
  seedFixtureSite();
  await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  const company = resolveCompany(DOMAIN);
  const queue = reviewQueue({ limit: 100 }).filter((item) => item.domain === DOMAIN);
  assert.ok(queue.length > 0, 'some fields should need a human look');

  const target = queue[0];
  recordReview(company.id, target.field, {
    decision: 'corrected',
    value: 'checked by a human',
    reviewer: 'analyst@example.com',
  });

  const fields = getFields(company.id);
  assert.equal(fields[target.field].value, 'checked by a human');
  assert.equal(fields[target.field].method, 'human');

  const overrides = overrideRates().find((row) => row.field === target.field);
  assert.ok(overrides.override_rate > 0, 'the correction shows up in the override metrics');
});

test('metrics report fill rates and collector performance', async () => {
  seedFixtureSite();
  await enrichCompany({ domain: DOMAIN }, { fromCacheOnly: true, skipLlm: true });

  const rates = fillRates();
  assert.ok(rates.total > 0);
  const name = rates.fields.find((f) => f.field === 'company_name');
  assert.ok(name.fill_rate > 0);

  const collectors = collectorPerformance();
  assert.ok(Array.isArray(collectors));
});

// --- resolution ------------------------------------------------------------

test('domain guesses are conservative', () => {
  const guesses = domainGuessesFor('Northwind Analytics Ltd');
  assert.ok(guesses.includes('northwindanalytics.com'));
  assert.ok(guesses.includes('northwind-analytics.com'));
  assert.ok(guesses.length <= 8);
});

test('name and domain agreement catches a mismatched spreadsheet row', () => {
  assert.ok(nameDomainAgreement('Northwind Analytics', 'northwind-analytics.com') > 0.9);
  assert.ok(nameDomainAgreement('Northwind Analytics', 'globex-industries.com') < 0.2);
});

// --- eval comparison -------------------------------------------------------

test('eval comparison is type-aware, not string equality', () => {
  const m = loadMethodology('v1');

  assert.equal(compareValues(m, 'start_date', '2014', '2014-03-11').match, true);
  assert.equal(compareValues(m, 'company_name', 'Acme Ltd', 'Acme Limited').match, true);
  assert.equal(compareValues(m, 'website', 'https://acme.com', 'http://www.acme.com/').match, true);
  assert.equal(compareValues(m, 'keywords', ['a', 'b'], ['a', 'c']).match, true);
  assert.equal(compareValues(m, 'keywords', ['a', 'b'], ['x', 'y']).match, false);
});

test('inventing a value where none was expected is a false positive', () => {
  const m = loadMethodology('v1');
  const verdict = compareValues(m, 'c_level_name', null, 'Someone Invented');

  assert.equal(verdict.match, false);
  assert.equal(verdict.kind, 'false_positive');
});

test('correctly staying silent is scored as a win', () => {
  const m = loadMethodology('v1');
  assert.equal(compareValues(m, 'c_level_name', null, null).kind, 'true_negative');
});
