import crypto from 'node:crypto';
import config from '../config.js';
import log from '../logger.js';
import { getDb, nowIso, bind, transaction } from '../db/index.js';

/**
 * A durable job queue in SQLite.
 *
 * Enrichment takes 30-90 seconds per company once real fetching is involved,
 * which is far too long to hold an HTTP request open. Jobs also fail for
 * boring, transient reasons — a slow site, a rate limit — so they need retries
 * with backoff and somewhere for permanent failures to land.
 *
 * Claiming uses a lease rather than a lock: if a worker dies mid-job, the lease
 * expires and another worker picks the job up, instead of it being stuck in
 * "running" forever.
 */
export function enqueue({
  type,
  payload = {},
  priority = 0,
  runAt = null,
  dedupeKey = null,
  maxAttempts = config.worker.maxAttempts,
}) {
  const db = getDb();
  const ts = nowIso();

  // Dedupe keys stop a spreadsheet imported twice from enriching everything
  // twice while the first pass is still running.
  if (dedupeKey) {
    const existing = db
      .prepare(`SELECT * FROM jobs WHERE dedupe_key = ? AND status IN ('pending','running')`)
      .get(dedupeKey);
    if (existing) return { job: existing, deduped: true };
  }

  const info = db
    .prepare(
      `INSERT INTO jobs (type, payload_json, dedupe_key, status, priority, attempts,
                         max_attempts, run_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, 0, ?, ?, ?, ?)`,
    )
    .run(
      type,
      JSON.stringify(payload),
      bind(dedupeKey),
      priority,
      maxAttempts,
      runAt || ts,
      ts,
      ts,
    );

  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(info.lastInsertRowid);
  log.debug('job enqueued', { id: job.id, type });
  return { job, deduped: false };
}

/** Atomically take the next due job. Returns null when there is nothing to do. */
export function claim(workerId, { types = null } = {}) {
  const now = nowIso();
  const leaseUntil = new Date(Date.now() + config.worker.leaseMs).toISOString();

  return transaction((db) => {
    // Reclaim jobs whose worker died before we look for new work.
    db.prepare(
      `UPDATE jobs SET status = 'pending', worker_id = NULL, lease_until = NULL, updated_at = ?
        WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ?`,
    ).run(now, now);

    const typeFilter = types?.length
      ? `AND type IN (${types.map(() => '?').join(',')})`
      : '';
    const job = db
      .prepare(
        `SELECT * FROM jobs
          WHERE status = 'pending' AND run_at <= ? ${typeFilter}
          ORDER BY priority DESC, run_at ASC, id ASC
          LIMIT 1`,
      )
      .get(now, ...(types || []));

    if (!job) return null;

    db.prepare(
      `UPDATE jobs
          SET status = 'running', attempts = attempts + 1, worker_id = ?,
              lease_until = ?, updated_at = ?
        WHERE id = ?`,
    ).run(workerId, leaseUntil, now, job.id);

    // Return the row as it now stands, not the pre-update snapshot.
    return {
      ...job,
      status: 'running',
      attempts: job.attempts + 1,
      worker_id: workerId,
      lease_until: leaseUntil,
      payload: JSON.parse(job.payload_json),
    };
  });
}

export function complete(jobId, result = null) {
  getDb()
    .prepare(
      `UPDATE jobs SET status = 'done', result_json = ?, lease_until = NULL, updated_at = ?
        WHERE id = ?`,
    )
    .run(result ? JSON.stringify(result).slice(0, 20000) : null, nowIso(), jobId);
}

/**
 * Record a failure. Retries back off exponentially with jitter; once attempts
 * are exhausted the job becomes 'dead' rather than disappearing, so the
 * dead-letter list is a real queue somebody can look at.
 */
export function fail(jobId, error, { retryable = true } = {}) {
  const db = getDb();
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) return null;

  const message = String(error?.message || error).slice(0, 1000);
  const exhausted = job.attempts >= job.max_attempts;

  if (!retryable || exhausted) {
    db.prepare(
      `UPDATE jobs SET status = 'dead', last_error = ?, lease_until = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(message, nowIso(), jobId);
    log.warn('job dead-lettered', { id: jobId, attempts: job.attempts, error: message });
    return { status: 'dead' };
  }

  const base = config.worker.backoffBaseMs * 2 ** (job.attempts - 1);
  const jitter = Math.floor(Math.random() * Math.min(base, 30000));
  const runAt = new Date(Date.now() + base + jitter).toISOString();

  db.prepare(
    `UPDATE jobs SET status = 'pending', last_error = ?, run_at = ?, lease_until = NULL,
                     worker_id = NULL, updated_at = ?
      WHERE id = ?`,
  ).run(message, runAt, nowIso(), jobId);

  log.info('job scheduled for retry', { id: jobId, attempt: job.attempts, runAt });
  return { status: 'pending', runAt };
}

export function getJob(jobId) {
  const job = getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
  if (!job) return null;
  return {
    ...job,
    payload: safeParse(job.payload_json),
    result: safeParse(job.result_json),
  };
}

export function queueStats() {
  const rows = getDb().prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all();
  const stats = { pending: 0, running: 0, done: 0, failed: 0, dead: 0 };
  for (const row of rows) stats[row.status] = row.n;
  return stats;
}

export function deadLetters({ limit = 50 } = {}) {
  return getDb()
    .prepare(`SELECT * FROM jobs WHERE status = 'dead' ORDER BY updated_at DESC LIMIT ?`)
    .all(limit)
    .map((job) => ({ ...job, payload: safeParse(job.payload_json) }));
}

/** Put dead jobs back on the queue, e.g. after fixing the cause. */
export function requeueDead({ limit = 100 } = {}) {
  const db = getDb();
  const jobs = db
    .prepare(`SELECT id FROM jobs WHERE status = 'dead' ORDER BY updated_at ASC LIMIT ?`)
    .all(limit);
  for (const job of jobs) {
    db.prepare(
      `UPDATE jobs SET status = 'pending', attempts = 0, run_at = ?, last_error = NULL, updated_at = ?
        WHERE id = ?`,
    ).run(nowIso(), nowIso(), job.id);
  }
  return jobs.length;
}

export function newWorkerId() {
  return `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function safeParse(json) {
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}
