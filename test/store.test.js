import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { migrate, getDb } from '../src/db/index.js';
import { upsertCompany, getCompanyByDomain, mergeCompany, resolveCompany } from '../src/store/companies.js';
import { setField, getField, getFieldHistory, reviewQueue, recordReview, buildRecord } from '../src/store/fields.js';
import { putPage, getCachedPage, isFresh, pagesForHost } from '../src/store/pageCache.js';
import { enqueue, claim, complete, fail, getJob, queueStats, deadLetters, requeueDead, newWorkerId } from '../src/queue/queue.js';

migrate();

test('a company is keyed on its domain and upserts idempotently', () => {
  upsertCompany({ domain: 'store-a.com', canonicalName: 'Store A', inputName: 'store a' });
  upsertCompany({ domain: 'store-a.com', canonicalName: 'Store A Ltd' });

  const company = getCompanyByDomain('store-a.com');
  assert.equal(company.canonical_name, 'Store A Ltd');
  assert.equal(company.input_name, 'store a', 'the original input is preserved');
});

test('changing a value keeps the old one as history', () => {
  const company = upsertCompany({ domain: 'store-b.com' });

  setField(company.id, 'company_name', { value: 'Old Name', confidence: 0.8, sourceType: 'official_text', method: 'deterministic:test' });
  setField(company.id, 'company_name', { value: 'New Name', confidence: 0.9, sourceType: 'registry', method: 'deterministic:test' });

  assert.equal(getField(company.id, 'company_name').value, 'New Name');

  const history = getFieldHistory(company.id, 'company_name');
  assert.equal(history.length, 2);
  assert.equal(history.filter((h) => h.is_current).length, 1);
  assert.ok(history.some((h) => h.value === 'Old Name'));
});

test('re-writing the same value refreshes provenance without adding history', () => {
  const company = upsertCompany({ domain: 'store-c.com' });
  setField(company.id, 'company_name', { value: 'Same', confidence: 0.5, sourceType: 'official_text', method: 'x' });
  const result = setField(company.id, 'company_name', { value: 'Same', confidence: 0.95, sourceType: 'registry', method: 'x' });

  assert.equal(result.changed, false);
  assert.equal(getFieldHistory(company.id, 'company_name').length, 1);
  assert.equal(getField(company.id, 'company_name').confidence, 0.95);
});

test('every stored field carries its own provenance', () => {
  const company = upsertCompany({ domain: 'store-d.com' });
  setField(company.id, 'start_date', {
    value: '2014',
    confidence: 0.9,
    sourceUrl: 'https://store-d.com/about',
    sourceType: 'official_text',
    method: 'llm',
    evidence: 'founded in 2014',
  });

  const record = buildRecord(getCompanyByDomain('store-d.com'));
  assert.equal(record.start_date, '2014');
  assert.equal(record._provenance.start_date.source_url, 'https://store-d.com/about');
  assert.equal(record._provenance.start_date.evidence, 'founded in 2014');
  assert.equal(record._provenance.start_date.source_type, 'official_text');
});

test('low-confidence fields appear in the review queue, worst first', () => {
  const company = upsertCompany({ domain: 'store-e.com' });
  setField(company.id, 'c_level_name', { value: 'Maybe Person', confidence: 0.4, sourceType: 'llm_inference', method: 'llm', needsReview: true });
  setField(company.id, 'hq_address', { value: { formatted: 'somewhere' }, confidence: 0.6, sourceType: 'llm_inference', method: 'llm', needsReview: true });

  const queue = reviewQueue({ limit: 10 }).filter((item) => item.domain === 'store-e.com');
  assert.equal(queue.length, 2);
  assert.equal(queue[0].field, 'c_level_name', 'the least confident field comes first');
});

test('a human correction wins and later machine runs cannot overwrite it', () => {
  const company = upsertCompany({ domain: 'store-f.com' });
  setField(company.id, 'company_name', { value: 'Machine Guess', confidence: 0.5, sourceType: 'llm_inference', method: 'llm', needsReview: true });

  recordReview(company.id, 'company_name', { decision: 'corrected', value: 'Human Truth', reviewer: 'analyst@example.com' });
  assert.equal(getField(company.id, 'company_name').value, 'Human Truth');

  setField(company.id, 'company_name', { value: 'Machine Guess Again', confidence: 0.9, sourceType: 'registry', method: 'deterministic:test' });
  assert.equal(getField(company.id, 'company_name').value, 'Human Truth', 'human values are locked');
});

test('accepting a value clears the review flag without changing it', () => {
  const company = upsertCompany({ domain: 'store-g.com' });
  setField(company.id, 'keywords', { value: ['a'], confidence: 0.6, sourceType: 'llm_inference', method: 'llm', needsReview: true });
  recordReview(company.id, 'keywords', { decision: 'accepted', reviewer: 'analyst' });

  const field = getField(company.id, 'keywords');
  assert.deepEqual(field.value, ['a']);
  assert.equal(field.needs_review, false);
  assert.equal(field.reviewed, true);
});

test('merged companies resolve to the surviving record', () => {
  upsertCompany({ domain: 'old-brand.com' });
  upsertCompany({ domain: 'new-brand.com', canonicalName: 'New Brand' });
  mergeCompany('old-brand.com', 'new-brand.com');

  assert.equal(resolveCompany('old-brand.com').domain, 'new-brand.com');
});

test('the page cache stores bodies and reports freshness', () => {
  putPage({ url: 'https://cache-test.com/', finalUrl: 'https://cache-test.com/', status: 200, contentType: 'text/html', body: '<html>hi</html>' });

  const cached = getCachedPage('https://cache-test.com/');
  assert.equal(cached.body, '<html>hi</html>');
  assert.equal(isFresh(cached, 30), true);
  assert.equal(isFresh({ ...cached, fetched_at: '2000-01-01T00:00:00Z' }, 30), false);
  assert.equal(pagesForHost('cache-test.com').length, 1);
});

// --- queue -----------------------------------------------------------------

// Each queue test uses its own job type so that claim() cannot pick up another
// test's pending work.
test('a job can be enqueued, claimed once, and completed', () => {
  const { job } = enqueue({ type: 'test.basic', payload: { domain: 'queue-a.com' } });
  const worker = newWorkerId();

  const claimed = claim(worker, { types: ['test.basic'] });
  assert.equal(claimed.id, job.id);
  assert.equal(claimed.payload.domain, 'queue-a.com');
  assert.equal(claimed.status, 'running');

  complete(job.id, { ok: true });
  assert.equal(getJob(job.id).status, 'done');
});

test('a duplicate job is not queued twice while one is in flight', () => {
  const first = enqueue({ type: 'enrich', payload: { domain: 'dupe.com' }, dedupeKey: 'enrich:dupe.com' });
  const second = enqueue({ type: 'enrich', payload: { domain: 'dupe.com' }, dedupeKey: 'enrich:dupe.com' });

  assert.equal(second.deduped, true);
  assert.equal(second.job.id, first.job.id);
});

test('failures retry with backoff until attempts run out, then dead-letter', () => {
  const { job } = enqueue({ type: 'test.retry', payload: {}, maxAttempts: 2 });

  claim(newWorkerId(), { types: ['test.retry'] });
  const first = fail(job.id, new Error('transient'));
  assert.equal(first.status, 'pending');
  assert.ok(new Date(first.runAt).getTime() > Date.now(), 'a retry is scheduled in the future');
  assert.equal(getJob(job.id).attempts, 1);
  assert.equal(getJob(job.id).last_error, 'transient');

  // Make the retry due, then burn the final attempt.
  getDb().prepare('UPDATE jobs SET run_at = ? WHERE id = ?').run('2000-01-01T00:00:00Z', job.id);
  const second = claim(newWorkerId(), { types: ['test.retry'] });
  assert.equal(second.id, job.id);
  assert.equal(second.attempts, 2);

  const final = fail(job.id, new Error('still broken'));
  assert.equal(final.status, 'dead', 'attempts exhausted, so it dead-letters');
});

test('a permanent failure dead-letters immediately and can be requeued', () => {
  const { job } = enqueue({ type: 'test.permanent', payload: { domain: 'permanent.com' }, maxAttempts: 5 });
  claim(newWorkerId(), { types: ['test.permanent'] });
  const result = fail(job.id, new Error('cannot resolve'), { retryable: false });

  assert.equal(result.status, 'dead');
  assert.ok(deadLetters().some((d) => d.id === job.id));
  assert.ok(queueStats().dead >= 1);

  assert.ok(requeueDead({ limit: 10 }) >= 1);
  assert.equal(getJob(job.id).status, 'pending');
});

test('an expired lease returns the job to the queue', () => {
  const { job } = enqueue({ type: 'test.lease', payload: { domain: 'lease.com' } });
  const claimed = claim(newWorkerId(), { types: ['test.lease'] });
  assert.equal(claimed.id, job.id);
  assert.equal(claim(newWorkerId(), { types: ['test.lease'] }), null, 'a running job is not claimed twice');

  // Simulate a worker that died: expire the lease by hand.
  getDb().prepare('UPDATE jobs SET lease_until = ? WHERE id = ?').run('2000-01-01T00:00:00Z', job.id);

  const reclaimed = claim(newWorkerId(), { types: ['test.lease'] });
  assert.equal(reclaimed.id, job.id, 'another worker picks up the abandoned job');
});
