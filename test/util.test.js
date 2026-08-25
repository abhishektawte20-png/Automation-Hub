import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { canonicalDomain, registrableDomain, normalizeUrl, looksLikeCompanySite, domainToWords } from '../src/util/url.js';
import { evidenceFound, similarity, stripLegalSuffix, truncateWords, htmlToText } from '../src/util/text.js';
import { parseCsv, toCompanyInput } from '../src/util/csv.js';
import { parseRobots, isAllowed } from '../src/net/robots.js';
import { isFetchBlocked, socialNetworkFor, isFreeEmailDomain } from '../src/net/policy.js';

test('canonicalDomain strips scheme, www and path', () => {
  assert.equal(canonicalDomain('https://www.Acme.com/about?x=1'), 'acme.com');
  assert.equal(canonicalDomain('acme.co.uk'), 'acme.co.uk');
  assert.equal(canonicalDomain('not a domain'), null);
});

test('registrableDomain understands multi-part public suffixes', () => {
  assert.equal(registrableDomain('shop.acme.co.uk'), 'acme.co.uk');
  assert.equal(registrableDomain('www.acme.com'), 'acme.com');
  assert.equal(registrableDomain('careers.acme.com.au'), 'acme.com.au');
});

test('normalizeUrl removes tracking parameters', () => {
  const url = normalizeUrl('https://acme.com/page/?utm_source=x&id=7&fbclid=abc');
  assert.ok(url.includes('id=7'));
  assert.ok(!url.includes('utm_source'));
  assert.ok(!url.includes('fbclid'));
});

test('platform hosts are not company websites', () => {
  assert.equal(looksLikeCompanySite('https://linkedin.com/company/acme'), false);
  assert.equal(looksLikeCompanySite('https://acme-widgets.com'), true);
});

test('domainToWords splits hyphenated labels', () => {
  assert.equal(domainToWords('northwind-analytics.example'), 'northwind analytics');
});

test('stripLegalSuffix removes stacked legal forms', () => {
  assert.equal(stripLegalSuffix('Acme Widgets Pvt. Ltd.'), 'acme widgets');
  assert.equal(stripLegalSuffix('Northwind Analytics Limited'), 'northwind analytics');
});

test('similarity ignores legal suffixes and case', () => {
  assert.ok(similarity('Acme Widgets Ltd', 'ACME WIDGETS') > 0.9);
  assert.ok(similarity('Acme Widgets', 'Globex Corporation') < 0.2);
});

test('evidenceFound accepts requoted whitespace and punctuation', () => {
  const corpus = 'Northwind Analytics was founded in 2014 in Leeds by former fleet planners.';
  assert.equal(evidenceFound('founded in 2014 in Leeds', corpus), true);
  assert.equal(evidenceFound('founded  in 2014, in Leeds!', corpus), true);
});

test('evidenceFound rejects a quote that is not in the corpus', () => {
  const corpus = 'Northwind Analytics builds forecasting software.';
  assert.equal(evidenceFound('was founded in 1992 by Jane Smith', corpus), false);
});

test('evidenceFound rejects quotes too short to mean anything', () => {
  assert.equal(evidenceFound('2014', 'founded in 2014'), false);
});

test('htmlToText drops scripts and styles', () => {
  const text = htmlToText('<body><script>var a=1</script><p>Hello</p><style>p{}</style></body>');
  assert.equal(text.includes('var a'), false);
  assert.ok(text.includes('Hello'));
});

test('truncateWords cuts on word boundaries', () => {
  assert.equal(truncateWords('one two three four', 2), 'one two');
  assert.equal(truncateWords('one two', 5), 'one two');
});

test('parseCsv handles quoted commas and newlines', () => {
  const rows = parseCsv('name,website\n"Acme, Inc.",acme.com\n"Multi\nline",b.com\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].name, 'Acme, Inc.');
  assert.equal(rows[1].name, 'Multi\nline');
});

test('toCompanyInput accepts the usual header spellings', () => {
  assert.deepEqual(toCompanyInput({ company_name: 'Acme', url: 'acme.com' }), {
    name: 'Acme',
    website: 'acme.com',
  });
});

test('robots.txt: longest match wins and Allow beats Disallow', () => {
  const robots = `User-agent: *
Disallow: /private
Allow: /private/public
Crawl-delay: 2`;
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/private/x').allowed, false);
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/private/public/y').allowed, true);
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/open').allowed, true);
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/private').crawlDelay, 2);
});

test('robots.txt: a named agent group overrides the wildcard group', () => {
  const robots = `User-agent: *
Disallow: /

User-agent: automationhub
Disallow: /admin`;
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/about').allowed, true);
  assert.equal(isAllowed(robots, 'AutomationHub/1.0', 'https://a.com/admin').allowed, false);
  assert.equal(isAllowed(robots, 'SomeOtherBot/1.0', 'https://a.com/about').allowed, false);
});

test('robots.txt: wildcards and end anchors', () => {
  const robots = `User-agent: *
Disallow: /*.pdf$`;
  assert.equal(isAllowed(robots, 'x', 'https://a.com/files/report.pdf').allowed, false);
  assert.equal(isAllowed(robots, 'x', 'https://a.com/files/report.pdf.html').allowed, true);
});

test('robots.txt: sitemaps are collected', () => {
  const parsed = parseRobots('Sitemap: https://a.com/sitemap.xml\nUser-agent: *\nDisallow:');
  assert.deepEqual(parsed.sitemaps, ['https://a.com/sitemap.xml']);
});

test('the never-fetch list blocks the hosts that ban crawlers', () => {
  assert.equal(isFetchBlocked('https://www.linkedin.com/in/someone').blocked, true);
  assert.equal(isFetchBlocked('https://acme.com/team').blocked, false);
});

test('social networks are recognised without being fetched', () => {
  assert.equal(socialNetworkFor('https://www.linkedin.com/company/acme'), 'linkedin');
  assert.equal(socialNetworkFor('https://x.com/acme'), 'twitter');
  assert.equal(socialNetworkFor('https://acme.com'), null);
});

test('free mail hosts are never company domains', () => {
  assert.equal(isFreeEmailDomain('gmail.com'), true);
  assert.equal(isFreeEmailDomain('northwind-analytics.example'), false);
});
