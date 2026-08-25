#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import config from '../src/config.js';
import log from '../src/logger.js';
import { migrate, closeDb } from '../src/db/index.js';
import { startServer } from '../src/api/server.js';
import { startWorkerPool, runOnce } from '../src/queue/worker.js';
import { enqueue, queueStats, newWorkerId, deadLetters, requeueDead } from '../src/queue/queue.js';
import { enrichCompany } from '../src/pipeline/enrich.js';
import { companiesNeedingBackfill, listCompanies, resolveCompany } from '../src/store/companies.js';
import { buildRecord, reviewQueue } from '../src/store/fields.js';
import { snapshot, fillRates, collectorPerformance, overrideRates, costMetrics, calibration } from '../src/metrics/metrics.js';
import { runEval } from '../src/eval/golden.js';
import { measureCeiling } from '../src/eval/ceiling.js';
import { loadMethodology, listVersions } from '../src/methodology/index.js';
import { canonicalDomain } from '../src/util/url.js';
import { parseCsv, toCompanyInput } from '../src/util/csv.js';

const [, , command, ...rest] = process.argv;
const flags = parseFlags(rest);

const COMMANDS = {
  migrate: cmdMigrate,
  serve: cmdServe,
  worker: cmdWorker,
  enrich: cmdEnrich,
  import: cmdImport,
  backfill: cmdBackfill,
  ceiling: cmdCeiling,
  eval: cmdEval,
  metrics: cmdMetrics,
  review: cmdReview,
  show: cmdShow,
  jobs: cmdJobs,
  methodology: cmdMethodology,
  help: cmdHelp,
};

const run = COMMANDS[command] || cmdHelp;
run()
  .then(() => {
    if (!['serve', 'worker'].includes(command)) closeDb();
  })
  .catch((err) => {
    log.error('command failed', { command, err: String(err?.stack || err) });
    process.exitCode = 1;
    closeDb();
  });

// ---------------------------------------------------------------------------

async function cmdMigrate() {
  migrate();
  out({ ok: true, database: config.dbPath });
}

async function cmdServe() {
  const server = startServer({ port: Number(flags.port) || config.server.port });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function cmdWorker() {
  migrate();
  if (flags.once) {
    const did = await runOnce(newWorkerId());
    out({ ranJob: did, queue: queueStats() });
    return;
  }
  const pool = startWorkerPool({ concurrency: Number(flags.concurrency) || config.worker.concurrency });
  const shutdown = async () => {
    await pool.stop();
    closeDb();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/** Enrich one company right now, printing the full report. */
async function cmdEnrich() {
  migrate();
  const target = flags._[0];
  if (!target && !flags.name) {
    fatal('usage: hub enrich <domain-or-url> [--name "Company Name"] [--no-llm] [--cache-only]');
  }
  const result = await enrichCompany(
    {
      website: target && /\./.test(target) ? target : null,
      name: flags.name || (target && !/\./.test(target) ? target : null),
    },
    { skipLlm: !!flags['no-llm'], fromCacheOnly: !!flags['cache-only'] },
  );
  out(result);
}

/**
 * Import a CSV of companies onto the queue. Expects a header row containing at
 * least one of: name, company, company_name, website, url, domain.
 */
async function cmdImport() {
  migrate();
  const file = flags._[0];
  if (!file) fatal('usage: hub import <file.csv> [--limit N] [--priority N]');
  if (!fs.existsSync(file)) fatal(`no such file: ${file}`);

  const rows = parseCsv(fs.readFileSync(path.resolve(file), 'utf8'));
  const limit = Number(flags.limit) || rows.length;
  let queued = 0;
  let deduped = 0;
  let skipped = 0;

  for (const row of rows.slice(0, limit)) {
    const { name, website } = toCompanyInput(row);
    if (!name && !website) {
      skipped += 1;
      continue;
    }
    const key = canonicalDomain(website) || `name:${String(name).toLowerCase()}`;
    const result = enqueue({
      type: 'enrich',
      payload: { name, website },
      priority: Number(flags.priority) || 0,
      dedupeKey: `enrich:${key}`,
    });
    if (result.deduped) deduped += 1;
    else queued += 1;
  }

  out({ file, rows: rows.length, queued, deduped, skipped, queue: queueStats() });
}

/**
 * Re-run companies whose stored data predates the current methodology version.
 * With --cache-only this touches no network at all: it re-extracts from cached
 * pages, which is the whole point of never evicting the cache.
 */
async function cmdBackfill() {
  migrate();
  const methodology = loadMethodology();
  const stale = companiesNeedingBackfill(methodology.version, Number(flags.limit) || 1000);

  if (flags['dry-run']) {
    out({
      methodology: methodology.version,
      stale: stale.length,
      sample: stale.slice(0, 20).map((c) => c.domain),
    });
    return;
  }

  let queued = 0;
  for (const company of stale) {
    const result = enqueue({
      type: flags['cache-only'] ? 'reextract' : 'enrich',
      payload: { domain: company.domain, methodologyVersion: methodology.version },
      priority: -1, // behind live work
      dedupeKey: `backfill:${methodology.version}:${company.domain}`,
    });
    if (!result.deduped) queued += 1;
  }
  out({ methodology: methodology.version, stale: stale.length, queued, mode: flags['cache-only'] ? 'cache-only' : 'full' });
}

/**
 * Measure the collection ceiling: of the fields you want, how many are present
 * anywhere in the text we can actually fetch? Run this BEFORE tuning prompts.
 */
async function cmdCeiling() {
  migrate();
  const file = flags._[0];
  if (!file) fatal('usage: hub ceiling <domains.csv|domains.txt> [--limit N]');
  const result = await measureCeiling(file, { limit: Number(flags.limit) || 50 });
  out(result);
}

async function cmdEval() {
  migrate();
  const result = await runEval({
    file: flags.file || undefined,
    limit: Number(flags.limit) || null,
    skipLlm: !!flags['no-llm'],
    fromCacheOnly: !!flags['cache-only'],
  });
  if (flags.out) {
    fs.writeFileSync(flags.out, JSON.stringify(result, null, 2));
    log.info('eval written', { file: flags.out });
  }
  out(flags.verbose ? result : { ...result, companies_detail: undefined });
}

async function cmdMetrics() {
  migrate();
  if (flags.fill) return out(fillRates());
  if (flags.collectors) return out(collectorPerformance());
  if (flags.overrides) return out(overrideRates());
  if (flags.cost) return out(costMetrics());
  if (flags.calibration) return out(calibration());
  return out(snapshot());
}

async function cmdReview() {
  migrate();
  out(reviewQueue({ limit: Number(flags.limit) || 25, field: flags.field ?? null }));
}

async function cmdShow() {
  migrate();
  const target = flags._[0];
  if (!target) fatal('usage: hub show <domain>');
  const company = resolveCompany(canonicalDomain(target) || target);
  if (!company) fatal(`no record for ${target}`);
  out(buildRecord(company, { includeProvenance: flags['no-provenance'] !== true }));
}

async function cmdJobs() {
  migrate();
  if (flags['requeue-dead']) return out({ requeued: requeueDead({ limit: Number(flags.limit) || 100 }) });
  return out({ stats: queueStats(), dead_letters: deadLetters({ limit: Number(flags.limit) || 20 }) });
}

async function cmdMethodology() {
  const version = flags._[0] || config.quality.methodologyVersion;
  out({ available: listVersions(), methodology: loadMethodology(version) });
}

async function cmdHelp() {
  process.stdout.write(`
Automation Hub — company enrichment pipeline

  hub migrate                          create or update the database
  hub serve [--port N]                 start the API
  hub worker [--concurrency N] [--once] run jobs from the queue

  hub enrich <domain> [--name "X"]     enrich one company now and print the report
      --no-llm                         deterministic collection only
      --cache-only                     re-extract from cached pages, no network

  hub import <file.csv> [--limit N]    queue a CSV of companies
  hub backfill [--cache-only]          re-run companies behind the current methodology
      --dry-run                        list what would be re-run

  hub ceiling <domains.csv> [--limit N] measure how much of the schema is even
                                        present in fetchable text (run this first)

  hub eval [--no-llm] [--limit N]      run the golden set and report precision/recall
      --out results.json               also write the full report
      --verbose                        include per-company detail

  hub metrics [--fill|--collectors|--overrides|--cost|--calibration]
  hub review [--field X] [--limit N]   show the human review queue
  hub show <domain> [--no-provenance]  print one stored record
  hub jobs [--requeue-dead]            queue stats and dead letters
  hub methodology [version]            print the active methodology

Environment is read from .env — see .env.example.
`);
}

// ---------------------------------------------------------------------------

function parseFlags(argv) {
  const parsed = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        parsed[key] = next;
        i += 1;
      } else {
        parsed[key] = true;
      }
    } else {
      parsed._.push(arg);
    }
  }
  return parsed;
}

function out(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fatal(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
