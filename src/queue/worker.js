import config from '../config.js';
import log from '../logger.js';
import { claim, complete, fail, newWorkerId } from './queue.js';
import { enrichCompany } from '../pipeline/enrich.js';

/**
 * Job handlers. A handler either returns a result or throws. Throwing a
 * `permanent` error skips the retries — there is no point retrying a company
 * whose name simply cannot be resolved to a website.
 */
export const handlers = {
  async enrich(payload) {
    const result = await enrichCompany(
      { name: payload.name ?? null, website: payload.website ?? null, domain: payload.domain ?? null },
      {
        methodologyVersion: payload.methodologyVersion,
        skipLlm: payload.skipLlm,
        fromCacheOnly: payload.fromCacheOnly,
        includeProvenance: false,
      },
    );

    if (!result.ok) {
      const error = new Error(result.reason || 'enrichment failed');
      // Needs a human, not another attempt.
      error.permanent = true;
      throw error;
    }

    return {
      domain: result.domain,
      fields: Object.keys(result.record || {}).length,
      fillRate: result.fillRate,
      flagged: result.stages?.verify?.flaggedForReview ?? 0,
      durationMs: result.durationMs,
    };
  },

  async reextract(payload) {
    return handlers.enrich({ ...payload, fromCacheOnly: true });
  },
};

/**
 * Run one job if one is due. Returns true when work was done, so the loop can
 * poll lazily when the queue is empty and run flat out when it is not.
 */
export async function runOnce(workerId, { types = null } = {}) {
  const job = claim(workerId, { types });
  if (!job) return false;

  const handler = handlers[job.type];
  if (!handler) {
    fail(job.id, new Error(`no handler for job type "${job.type}"`), { retryable: false });
    return true;
  }

  const started = Date.now();
  try {
    const result = await handler(job.payload);
    complete(job.id, result);
    log.info('job done', { id: job.id, type: job.type, ms: Date.now() - started });
  } catch (err) {
    fail(job.id, err, { retryable: !err.permanent });
    log.warn('job failed', {
      id: job.id,
      type: job.type,
      attempt: job.attempts,
      permanent: !!err.permanent,
      err: String(err?.message || err),
    });
  }
  return true;
}

/**
 * Start a pool of concurrent workers. Companies are independent of each other,
 * so concurrency is free throughput — the per-host rate limiter in the fetcher
 * keeps politeness intact even when twenty jobs run at once.
 */
export function startWorkerPool({ concurrency = config.worker.concurrency, types = null } = {}) {
  const workerId = newWorkerId();
  let running = true;
  const loops = [];

  log.info('worker pool starting', { workerId, concurrency });

  for (let i = 0; i < concurrency; i++) {
    loops.push(
      (async () => {
        while (running) {
          let didWork = false;
          try {
            didWork = await runOnce(`${workerId}-${i}`, { types });
          } catch (err) {
            log.error('worker loop error', { err: String(err?.message || err) });
          }
          if (!didWork) await sleep(config.worker.pollIntervalMs);
        }
      })(),
    );
  }

  const stop = async () => {
    running = false;
    await Promise.all(loops);
    log.info('worker pool stopped', { workerId });
  };

  return { workerId, stop };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
