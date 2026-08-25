import express from 'express';
import config from '../config.js';
import log from '../logger.js';
import { migrate } from '../db/index.js';
import { enqueue, getJob, queueStats, deadLetters, requeueDead } from '../queue/queue.js';
import { enrichCompany } from '../pipeline/enrich.js';
import { resolveCompany, listCompanies, getCompanyByDomain } from '../store/companies.js';
import {
  buildRecord,
  getFieldHistory,
  reviewQueue,
  reviewQueueSize,
  recordReview,
  getFields,
} from '../store/fields.js';
import { snapshot } from '../metrics/metrics.js';
import { canonicalDomain } from '../util/url.js';
import { loadMethodology, listVersions } from '../methodology/index.js';

export function createServer() {
  migrate();
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', config.server.corsOrigins);
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    return next();
  });

  // Bearer auth, only when a token is configured.
  app.use('/api', (req, res, next) => {
    if (!config.server.apiToken) return next();
    const header = req.get('authorization') || '';
    const token = header.replace(/^Bearer\s+/i, '');
    if (token !== config.server.apiToken) return res.status(401).json({ error: 'unauthorized' });
    return next();
  });

  app.get('/healthz', (req, res) => {
    res.json({ ok: true, version: config.quality.methodologyVersion, queue: queueStats() });
  });

  // ---- enrichment ---------------------------------------------------------

  /**
   * Submit a company. Returns 202 and a job id: enrichment involves real
   * fetching and takes far longer than an HTTP request should be held open.
   */
  app.post('/api/companies/enrich', (req, res) => {
    const { name = null, website = null, domain = null, priority = 0 } = req.body || {};
    if (!name && !website && !domain) {
      return res.status(400).json({ error: 'supply at least one of: name, website, domain' });
    }
    const key = canonicalDomain(domain || website) || `name:${String(name).toLowerCase()}`;
    const { job, deduped } = enqueue({
      type: 'enrich',
      payload: { name, website, domain },
      priority,
      dedupeKey: `enrich:${key}`,
    });
    return res.status(202).json({ job_id: job.id, status: job.status, deduped });
  });

  /** Bulk submit. The queue, not the request, does the work. */
  app.post('/api/companies/enrich/batch', (req, res) => {
    const rows = Array.isArray(req.body?.companies) ? req.body.companies : null;
    if (!rows) return res.status(400).json({ error: 'body must be { companies: [...] }' });
    if (rows.length > 5000) return res.status(400).json({ error: 'batch limit is 5000 rows' });

    const jobs = [];
    let deduped = 0;
    for (const row of rows) {
      if (!row?.name && !row?.website && !row?.domain) continue;
      const key = canonicalDomain(row.domain || row.website) || `name:${String(row.name).toLowerCase()}`;
      const result = enqueue({
        type: 'enrich',
        payload: { name: row.name ?? null, website: row.website ?? null, domain: row.domain ?? null },
        dedupeKey: `enrich:${key}`,
      });
      if (result.deduped) deduped += 1;
      jobs.push(result.job.id);
    }
    return res.status(202).json({ queued: jobs.length, deduped, job_ids: jobs.slice(0, 100) });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ error: 'job not found' });
    return res.json({
      id: job.id,
      type: job.type,
      status: job.status,
      attempts: job.attempts,
      max_attempts: job.max_attempts,
      run_at: job.run_at,
      last_error: job.last_error,
      result: job.result,
    });
  });

  app.get('/api/jobs', (req, res) => {
    res.json({ stats: queueStats(), dead_letters: deadLetters({ limit: 20 }) });
  });

  app.post('/api/jobs/requeue-dead', (req, res) => {
    res.json({ requeued: requeueDead({ limit: Number(req.body?.limit) || 100 }) });
  });

  // ---- records ------------------------------------------------------------

  app.get('/api/companies', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const offset = Number(req.query.offset) || 0;
    const companies = listCompanies({ limit, offset });
    res.json({
      companies: companies.map((company) =>
        buildRecord(company, { includeProvenance: req.query.provenance === 'true' }),
      ),
      limit,
      offset,
    });
  });

  app.get('/api/companies/:domain', (req, res) => {
    const domain = canonicalDomain(req.params.domain) || req.params.domain;
    const company = resolveCompany(domain);
    if (!company) return res.status(404).json({ error: 'company not found', domain });
    return res.json(buildRecord(company, { includeProvenance: req.query.provenance !== 'false' }));
  });

  /** Field-level history: what this cell has been, and when it changed. */
  app.get('/api/companies/:domain/history/:field', (req, res) => {
    const domain = canonicalDomain(req.params.domain) || req.params.domain;
    const company = resolveCompany(domain);
    if (!company) return res.status(404).json({ error: 'company not found' });
    return res.json({
      domain: company.domain,
      field: req.params.field,
      history: getFieldHistory(company.id, req.params.field),
    });
  });

  // ---- review -------------------------------------------------------------

  /**
   * The review queue is where the pipeline pays for itself. A researcher gets a
   * pre-filled value, the evidence behind it, and the competing options — which
   * is several times faster than starting from an empty cell.
   */
  app.get('/api/review/queue', (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    res.json({
      size: reviewQueueSize(),
      items: reviewQueue({ limit, offset: Number(req.query.offset) || 0, field: req.query.field ?? null }),
    });
  });

  app.post('/api/review/:domain/:field', (req, res) => {
    const { decision, value = null, reviewer = null, note = null } = req.body || {};
    if (!['accepted', 'corrected', 'rejected'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be accepted, corrected or rejected' });
    }
    if (decision === 'corrected' && (value === null || value === undefined)) {
      return res.status(400).json({ error: 'a corrected decision needs a value' });
    }
    const domain = canonicalDomain(req.params.domain) || req.params.domain;
    const company = resolveCompany(domain);
    if (!company) return res.status(404).json({ error: 'company not found' });

    const updated = recordReview(company.id, req.params.field, {
      decision,
      value,
      reviewer,
      note,
      methodologyVersion: config.quality.methodologyVersion,
    });
    return res.json({ domain: company.domain, field: req.params.field, decision, current: updated });
  });

  // ---- introspection ------------------------------------------------------

  app.get('/api/metrics', (req, res) => res.json(snapshot()));

  app.get('/api/methodology', (req, res) => {
    const version = req.query.version || config.quality.methodologyVersion;
    try {
      return res.json({ available: listVersions(), methodology: loadMethodology(version) });
    } catch (err) {
      return res.status(404).json({ error: String(err.message) });
    }
  });

  // ---- compatibility ------------------------------------------------------

  /**
   * The original ScraperX endpoint, kept so existing callers do not break.
   * It runs the pipeline inline, which is slow by design — new integrations
   * should POST /api/companies/enrich and poll the job instead.
   */
  app.post('/enrich', async (req, res) => {
    const raw = req.body?.raw || req.body || {};
    const input = {
      name: raw.company_name || raw.name || null,
      website: raw.website || raw.url || null,
    };
    if (!input.name && !input.website) {
      return res.status(400).json({ error: 'supply company_name or website' });
    }
    try {
      const result = await enrichCompany(input, { includeProvenance: true });
      if (!result.ok) {
        return res.status(422).json({ error: result.reason, needs_human: true, stages: result.stages });
      }
      return res.json({ ...result.record, source_citation: result.record.website ?? null });
    } catch (err) {
      log.error('inline enrich failed', { err: String(err?.message || err) });
      return res.status(500).json({ error: String(err?.message || err) });
    }
  });

  app.use((req, res) => res.status(404).json({ error: 'not found', path: req.path }));

  app.use((err, req, res, _next) => {
    log.error('unhandled api error', { err: String(err?.message || err), path: req.path });
    res.status(500).json({ error: 'internal error' });
  });

  return app;
}

export function startServer({ port = config.server.port } = {}) {
  const app = createServer();
  const server = app.listen(port, () => {
    log.info('api listening', { port, methodology: config.quality.methodologyVersion });
  });
  return server;
}

export { getCompanyByDomain, getFields };
