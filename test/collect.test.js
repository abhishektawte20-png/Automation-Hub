import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { extractStructured, normalizeDate, formatAddress } from '../src/collect/structured.js';
import { collectPeople } from '../src/collect/people.js';
import { collectContacts, extractEmails, inferEmailPattern, ownDomainEmails } from '../src/collect/contacts.js';
import { collectCareers } from '../src/collect/careers.js';
import { observation, isMeaningful, groupByField } from '../src/collect/observation.js';
import { fixturePages, DOMAIN } from './fixtures/site.js';

const pages = fixturePages();
const home = pages[0];
const byField = (list, field) => list.filter((o) => o.field === field);

test('JSON-LD gives the name, legal name, founding date and address', () => {
  const found = extractStructured(home, DOMAIN);

  assert.equal(byField(found, 'company_name')[0].value, 'Northwind Analytics');
  assert.equal(byField(found, 'start_date')[0].value, '2014-03-11');
  assert.ok(byField(found, 'name_variations').some((o) => o.value.includes('Northwind Analytics Ltd')));

  const address = byField(found, 'hq_address')[0].value;
  assert.equal(address.locality, 'Leeds');
  assert.equal(address.postal_code, 'LS11 5QN');
  assert.ok(address.formatted.includes('27 Water Lane'));
});

test('sameAs and outbound links become social handles', () => {
  const handles = byField(extractStructured(home, DOMAIN), 'social_handles')[0].value;
  assert.equal(handles.linkedin, 'https://www.linkedin.com/company/northwind-analytics');
  assert.equal(handles.twitter, 'https://x.com/northwinddata');
  assert.equal(handles.github, 'https://github.com/northwind-analytics');
});

test('every structured observation carries its evidence and source', () => {
  for (const obs of extractStructured(home, DOMAIN)) {
    assert.ok(obs.sourceUrl, `${obs.field} has no source url`);
    assert.ok(obs.sourceType, `${obs.field} has no source type`);
    assert.ok(obs.method.startsWith('deterministic:'), `${obs.field} is not marked deterministic`);
  }
});

test('normalizeDate accepts real dates and rejects junk', () => {
  assert.equal(normalizeDate('2014-03-11'), '2014-03-11');
  assert.equal(normalizeDate('2014'), '2014');
  assert.equal(normalizeDate('sometime in the nineties'), null);
  assert.equal(normalizeDate('3024'), null);
});

test('formatAddress builds a formatted line from parts', () => {
  const address = formatAddress({
    streetAddress: '1 High Street',
    addressLocality: 'York',
    postalCode: 'YO1 1AA',
  });
  assert.equal(address.formatted, '1 High Street, York, YO1 1AA');
});

test('the most senior person wins, with a published profile link', () => {
  const { observations, people } = collectPeople(pages, { domain: DOMAIN });

  assert.equal(byField(observations, 'c_level_name')[0].value, 'Priya Raghunathan');
  assert.equal(byField(observations, 'c_level_title')[0].value, 'Chief Executive Officer');
  assert.equal(
    byField(observations, 'c_level_linkedin')[0].value,
    'https://www.linkedin.com/in/priya-raghunathan',
  );
  assert.ok(people.length >= 3);
});

test('emails are found in both mailto links and body text', () => {
  const emails = extractEmails(pages[3].html, pages[3].text);
  assert.ok(emails.includes('info@northwind-analytics.example'));
  assert.ok(emails.includes('priya.raghunathan@northwind-analytics.example'));
});

test('only emails on the company domain count', () => {
  const own = ownDomainEmails(
    ['a@northwind-analytics.example', 'someone@gmail.com', 'b@other.com'],
    DOMAIN,
  );
  assert.deepEqual(own, ['a@northwind-analytics.example']);
});

test('email pattern is derived by matching a known person, not by guessing', () => {
  const inferred = inferEmailPattern(
    ['info@northwind-analytics.example', 'priya.raghunathan@northwind-analytics.example'],
    DOMAIN,
    ['Priya Raghunathan'],
  );
  assert.equal(inferred.pattern, '{first}.{last}@northwind-analytics.example');
  assert.equal(inferred.basis, 'name_match');
  assert.ok(inferred.confidence > 0.9);
});

test('a role mailbox alone yields no pattern', () => {
  assert.equal(inferEmailPattern(['info@acme.com', 'sales@acme.com'], 'acme.com', []), null);
});

test('structural inference is used when no person is known, at lower confidence', () => {
  const inferred = inferEmailPattern(['jane.doe@acme.com'], 'acme.com', []);
  assert.equal(inferred.pattern, '{first}.{last}@acme.com');
  assert.equal(inferred.basis, 'structure');
  assert.ok(inferred.confidence < 0.8);
});

test('contacts collect socials, phones and the email pattern together', () => {
  const found = collectContacts(pages, DOMAIN, { personNames: ['Priya Raghunathan'] });
  assert.ok(byField(found, 'social_handles').length);
  assert.ok(byField(found, 'email_pattern').length);
  assert.ok(byField(found, '_phones')[0].value[0].includes('+44'));
});

test('careers pages yield the stack and the real office locations', () => {
  const { observations } = collectCareers(pages);
  const tech = byField(observations, 'tech_signals')[0].value;
  assert.ok(tech.includes('Python'));
  assert.ok(tech.includes('Kubernetes'));

  const locations = byField(observations, 'locations')[0].value;
  assert.ok(locations.some((l) => l.includes('Leeds')));
  assert.ok(locations.some((l) => l.includes('Amsterdam')));
});

test('observations with empty values are not claims', () => {
  assert.equal(isMeaningful(observation({ field: 'a', value: '', sourceType: 'x', method: 'y' })), false);
  assert.equal(isMeaningful(observation({ field: 'a', value: [], sourceType: 'x', method: 'y' })), false);
  assert.equal(isMeaningful(observation({ field: 'a', value: 'ok', sourceType: 'x', method: 'y' })), true);
});

test('groupByField drops the meaningless ones while grouping', () => {
  const grouped = groupByField([
    observation({ field: 'a', value: '1', sourceType: 'x', method: 'y' }),
    observation({ field: 'a', value: '2', sourceType: 'x', method: 'y' }),
    observation({ field: 'b', value: null, sourceType: 'x', method: 'y' }),
  ]);
  assert.equal(grouped.get('a').length, 2);
  assert.equal(grouped.has('b'), false);
});
