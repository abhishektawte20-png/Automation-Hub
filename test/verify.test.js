import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadMethodology } from '../src/methodology/index.js';
import { observation } from '../src/collect/observation.js';
import { reconcile } from '../src/verify/reconcile.js';
import { scoreGroup, clamp } from '../src/verify/confidence.js';
import { corroborateStartDate } from '../src/extract/deterministic.js';
import { verifyClaim, coerceValue } from '../src/extract/llm.js';

const methodology = loadMethodology('v1');
const DOMAIN = 'acme.com';

const obs = (field, value, sourceType, extra = {}) =>
  observation({
    field,
    value,
    sourceType,
    method: extra.method || 'deterministic:test',
    sourceUrl: extra.sourceUrl || `https://${DOMAIN}/about`,
    evidence: extra.evidence || 'evidence',
    ...extra,
  });

test('a registry beats the company website on a conflicting name', () => {
  const resolved = reconcile(
    methodology,
    [
      obs('company_name', 'Acme Holdings International', 'registry'),
      obs('company_name', 'Globex Widgets', 'official_text'),
    ],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );

  assert.equal(resolved.company_name.value, 'Acme Holdings International');
  assert.equal(resolved.company_name.sourceType, 'registry');
  assert.ok(resolved.company_name.conflicts, 'the losing claim should be recorded');
  assert.equal(resolved.company_name.conflicts[0].value, 'Globex Widgets');
});

test('a conflict costs more confidence than agreement gains', () => {
  const agreed = reconcile(
    methodology,
    [obs('company_name', 'Acme Ltd', 'official_structured'), obs('company_name', 'Acme Ltd', 'registry')],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  const disputed = reconcile(
    methodology,
    [obs('company_name', 'Acme Ltd', 'official_structured'), obs('company_name', 'Zenith Corp', 'registry')],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );

  assert.ok(agreed.company_name.confidence > disputed.company_name.confidence);
  assert.ok(disputed.company_name.needsReview, 'a real conflict must reach a human');
});

test('cosmetic differences are not conflicts', () => {
  const resolved = reconcile(
    methodology,
    [
      obs('company_name', 'Acme Widgets Ltd', 'official_structured'),
      obs('company_name', 'Acme Widgets Limited', 'official_text'),
    ],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.equal(resolved.company_name.conflicts, null);
});

test('two sources stating the same founding year agree', () => {
  const resolved = reconcile(
    methodology,
    [obs('start_date', '2014-03-11', 'official_structured'), obs('start_date', '2014', 'official_text')],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.equal(resolved.start_date.conflicts, null);
});

test('list fields merge across sources instead of competing', () => {
  const resolved = reconcile(
    methodology,
    [
      obs('keywords', ['logistics', 'freight'], 'official_structured'),
      obs('keywords', ['freight', 'routing'], 'official_text'),
    ],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.deepEqual(resolved.keywords.value.sort(), ['freight', 'logistics', 'routing']);
});

test('map fields merge, with the better source winning each key', () => {
  const resolved = reconcile(
    methodology,
    [
      obs('social_handles', { linkedin: 'https://linkedin.com/company/a' }, 'official_structured'),
      obs('social_handles', { linkedin: 'https://linkedin.com/company/WRONG', twitter: 'https://x.com/a' }, 'third_party'),
    ],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.equal(resolved.social_handles.value.linkedin, 'https://linkedin.com/company/a');
  assert.equal(resolved.social_handles.value.twitter, 'https://x.com/a');
});

test('low-confidence fields are routed to review', () => {
  const resolved = reconcile(methodology, [obs('short_description', 'we do things', 'llm_inference')], {
    domain: DOMAIN,
    facts: { domain: DOMAIN },
  });
  assert.equal(resolved.short_description.needsReview, true);
});

test('an executive name from the model alone always reaches a human', () => {
  const resolved = reconcile(
    methodology,
    [obs('c_level_name', 'Jane Doe', 'llm_inference', { method: 'llm' })],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.equal(resolved.c_level_name.needsReview, true);
});

test('an email pattern on someone else\'s domain is flagged', () => {
  const resolved = reconcile(
    methodology,
    [obs('email_pattern', '{first}@gmail.com', 'official_text')],
    { domain: DOMAIN, facts: { domain: DOMAIN } },
  );
  assert.equal(resolved.email_pattern.needsReview, true);
});

test('a founding date later than the first web presence is penalised', () => {
  const check = corroborateStartDate({
    startDate: '2020',
    domainRegistered: '2005-06-01',
    firstArchived: '2006-01-01',
  });
  assert.ok(check.adjustment < 0);
  assert.ok(check.notes[0].includes('later than'));
});

test('an old company with a young domain is normal, not suspicious', () => {
  const check = corroborateStartDate({
    startDate: '1952',
    domainRegistered: '1999-01-01',
    firstArchived: '2001-01-01',
  });
  assert.ok(check.adjustment >= 0);
});

test('a founding date in the future is heavily penalised', () => {
  const future = String(new Date().getUTCFullYear() + 3);
  const check = corroborateStartDate({ startDate: future, domainRegistered: null, firstArchived: null });
  assert.ok(check.adjustment <= -0.5);
});

test('only distinct source tiers count as corroboration', () => {
  const winner = obs('company_name', 'Acme', 'official_text');
  const onePage = scoreGroup(methodology, { winner, agreeing: [winner, winner, winner], conflicting: [], domain: DOMAIN });
  const twoTiers = scoreGroup(methodology, {
    winner,
    agreeing: [winner, obs('company_name', 'Acme', 'registry')],
    conflicting: [],
    domain: DOMAIN,
  });
  assert.ok(twoTiers > onePage, 'a second independent tier should add confidence');
});

test('confidence is always a probability-shaped number', () => {
  assert.equal(clamp(5), 1);
  assert.equal(clamp(-2), 0);
  assert.equal(clamp(Number.NaN), 0);
});

// --- the evidence gate -----------------------------------------------------

const corpus = {
  text: 'Northwind Analytics was founded in 2014 in Leeds. Our CEO is Priya Raghunathan.',
  documents: [{ id: 'doc1', url: 'https://acme.com/about', label: 'about', text: 'Northwind Analytics was founded in 2014 in Leeds. Our CEO is Priya Raghunathan.' }],
  byId: {
    doc1: { id: 'doc1', url: 'https://acme.com/about', text: 'Northwind Analytics was founded in 2014 in Leeds. Our CEO is Priya Raghunathan.' },
  },
};

test('a claim with a real quote is accepted', () => {
  const verdict = verifyClaim({
    methodology,
    field: 'start_date',
    value: '2014',
    claim: { quote: 'was founded in 2014 in Leeds', source: 'doc1' },
    corpus,
  });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.value, '2014');
  assert.equal(verdict.sourceUrl, 'https://acme.com/about');
});

test('a fabricated quote is rejected', () => {
  const verdict = verifyClaim({
    methodology,
    field: 'start_date',
    value: '1998',
    claim: { quote: 'the company was established in 1998 by its founders', source: 'doc1' },
    corpus,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.bucket, 'rejectedUnverifiable');
});

test('a claim with no quote at all is rejected', () => {
  const verdict = verifyClaim({ methodology, field: 'company_name', value: 'Acme', claim: null, corpus });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.bucket, 'rejectedNoEvidence');
});

test('a real quote that does not support the value is rejected', () => {
  const verdict = verifyClaim({
    methodology,
    field: 'c_level_name',
    value: 'Tomas Lindqvist',
    claim: { quote: 'Northwind Analytics was founded in 2014 in Leeds', source: 'doc1' },
    corpus,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.bucket, 'rejectedUnverifiable');
});

test('a value outside the allowed enum is rejected', () => {
  const verdict = verifyClaim({
    methodology,
    field: 'primary_industry',
    value: 'Vibes',
    claim: { quote: 'was founded in 2014 in Leeds', source: 'doc1' },
    corpus,
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.bucket, 'rejectedInvalid');
});

test('over-long descriptions are truncated rather than thrown away', () => {
  const words = Array.from({ length: 50 }, (_, i) => `word${i}`).join(' ');
  const coerced = coerceValue(methodology, 'short_description', words);
  assert.equal(coerced.value.split(' ').length, 28);
});

test('full_description must open with the required phrase', () => {
  assert.ok(coerceValue(methodology, 'full_description', 'They make widgets.').error);
  assert.ok(!coerceValue(methodology, 'full_description', "The company's widgets are made in Leeds.").error);
});

test('a short description may not open with the company name', () => {
  const bad = coerceValue(methodology, 'short_description', 'Acme Widgets builds things', {
    knownName: 'Acme Widgets',
  });
  assert.ok(bad.error);
});

test('an implausible year is rejected even with good evidence', () => {
  assert.ok(coerceValue(methodology, 'start_date', '1500').error);
  assert.ok(coerceValue(methodology, 'start_date', '2014').value);
});
