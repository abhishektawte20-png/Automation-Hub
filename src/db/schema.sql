-- Automation Hub schema.
--
-- Two ideas drive the design:
--   1. Provenance lives on the FIELD, not the record. Every cell can answer
--      "where did this come from, how, and how sure are we".
--   2. Nothing is overwritten. A new value for a field inserts a new row and
--      demotes the old one, so field history is queryable.

CREATE TABLE IF NOT EXISTS companies (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  domain              TEXT    NOT NULL UNIQUE,   -- canonical key, e.g. "acme.com"
  canonical_name      TEXT,
  status              TEXT    NOT NULL DEFAULT 'active', -- active | merged | dead
  merged_into_domain  TEXT,
  resolution_confidence REAL,
  input_name          TEXT,
  input_website       TEXT,
  methodology_version TEXT,
  first_seen_at       TEXT    NOT NULL,
  last_enriched_at    TEXT,
  last_error          TEXT
);

CREATE INDEX IF NOT EXISTS idx_companies_status ON companies(status);
CREATE INDEX IF NOT EXISTS idx_companies_enriched ON companies(last_enriched_at);

-- One row per (company, field, version-of-the-truth). is_current = 1 marks the
-- value currently served. Superseded rows stay for history.
CREATE TABLE IF NOT EXISTS company_fields (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id          INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  field               TEXT    NOT NULL,
  value_json          TEXT,                       -- JSON-encoded; NULL means "known absent"
  confidence          REAL    NOT NULL DEFAULT 0,
  source_url          TEXT,
  source_type         TEXT,                       -- key into methodology.sourceTiers
  method              TEXT,                       -- deterministic:<rule> | llm | human | inference
  evidence            TEXT,                       -- verbatim quote supporting the value
  needs_review        INTEGER NOT NULL DEFAULT 0,
  reviewed            INTEGER NOT NULL DEFAULT 0,
  conflict_json       TEXT,                       -- competing observations, if any
  methodology_version TEXT,
  extracted_at        TEXT    NOT NULL,
  is_current          INTEGER NOT NULL DEFAULT 1
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_fields_current
  ON company_fields(company_id, field) WHERE is_current = 1;
CREATE INDEX IF NOT EXISTS idx_fields_review
  ON company_fields(needs_review, reviewed) WHERE is_current = 1;
CREATE INDEX IF NOT EXISTS idx_fields_company ON company_fields(company_id, field);

-- Every human correction. The override rate per field is the single best
-- signal for what to fix next in the methodology.
CREATE TABLE IF NOT EXISTS field_reviews (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id          INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  field               TEXT    NOT NULL,
  machine_value_json  TEXT,
  human_value_json    TEXT,
  decision            TEXT    NOT NULL,           -- accepted | corrected | rejected
  reviewer            TEXT,
  note                TEXT,
  machine_confidence  REAL,
  methodology_version TEXT,
  created_at          TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_reviews_field ON field_reviews(field, decision);

-- Raw fetched pages. Never evicted: when the methodology changes we re-extract
-- from here instead of re-crawling the web.
CREATE TABLE IF NOT EXISTS page_cache (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  url_hash      TEXT    NOT NULL UNIQUE,
  url           TEXT    NOT NULL,
  final_url     TEXT,
  status        INTEGER,
  content_type  TEXT,
  body          TEXT,
  error         TEXT,
  bytes         INTEGER,
  fetched_at    TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cache_url ON page_cache(url);
CREATE INDEX IF NOT EXISTS idx_cache_fetched ON page_cache(fetched_at);

-- Which collector ran, for which company, and whether it produced anything.
-- Drives the per-source success-rate metric.
CREATE TABLE IF NOT EXISTS collection_runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id     INTEGER REFERENCES companies(id) ON DELETE CASCADE,
  collector      TEXT    NOT NULL,
  status         TEXT    NOT NULL,               -- ok | empty | error | skipped
  observations   INTEGER NOT NULL DEFAULT 0,
  pages_fetched  INTEGER NOT NULL DEFAULT 0,
  error          TEXT,
  duration_ms    INTEGER,
  created_at     TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_collector ON collection_runs(collector, status);

-- Token and cost accounting, so "cost per enriched company" is a query.
CREATE TABLE IF NOT EXISTS llm_calls (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id        INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  provider          TEXT,
  model             TEXT,
  purpose           TEXT,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  cost_usd          REAL,
  duration_ms       INTEGER,
  ok                INTEGER NOT NULL DEFAULT 1,
  error             TEXT,
  created_at        TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_llm_company ON llm_calls(company_id);

-- Durable job queue. Leases let a crashed worker's job be retried without
-- duplicating in-flight work.
CREATE TABLE IF NOT EXISTS jobs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  type          TEXT    NOT NULL,
  payload_json  TEXT    NOT NULL,
  dedupe_key    TEXT,
  status        TEXT    NOT NULL DEFAULT 'pending', -- pending|running|done|failed|dead
  priority      INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 4,
  run_at        TEXT    NOT NULL,
  lease_until   TEXT,
  worker_id     TEXT,
  last_error    TEXT,
  result_json   TEXT,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_claim ON jobs(status, run_at, priority);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedupe
  ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('pending','running');

-- Host-level crawl politeness state, shared across worker processes.
CREATE TABLE IF NOT EXISTS host_state (
  host           TEXT PRIMARY KEY,
  last_fetch_at  TEXT,
  robots_body    TEXT,
  robots_fetched_at TEXT,
  blocked_until  TEXT,
  failures       INTEGER NOT NULL DEFAULT 0
);
