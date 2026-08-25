import fs from 'node:fs';
import path from 'node:path';

// Minimal .env loader so the repo has no dotenv dependency. Real environment
// variables always win over the file.
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv(path.resolve(process.cwd(), '.env'));

const num = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
};

const bool = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
};

const str = (key, fallback) => process.env[key] || fallback;

export const config = {
  dataDir: path.resolve(str('DATA_DIR', './data')),
  dbPath: path.resolve(str('DB_PATH', './data/hub.db')),

  llm: {
    provider: str('LLM_PROVIDER', 'openai'),
    model: str('LLM_MODEL', 'gpt-4o-mini'),
    openaiKey: str('OPENAI_API_KEY', ''),
    anthropicKey: str('ANTHROPIC_API_KEY', ''),
    disabled: bool('DISABLE_LLM', false),
    maxInputChars: num('LLM_MAX_INPUT_CHARS', 60000),
  },

  fetch: {
    userAgent: str('USER_AGENT', 'AutomationHub/1.0 (+mailto:data@example.com)'),
    timeoutMs: num('FETCH_TIMEOUT_MS', 20000),
    hostRateLimitMs: num('HOST_RATE_LIMIT_MS', 1500),
    maxPagesPerCompany: num('MAX_PAGES_PER_COMPANY', 10),
    respectRobots: bool('RESPECT_ROBOTS', true),
    cacheTtlDays: num('CACHE_TTL_DAYS', 30),
    maxBodyBytes: num('MAX_BODY_BYTES', 3_000_000),
  },

  worker: {
    concurrency: num('WORKER_CONCURRENCY', 4),
    maxAttempts: num('JOB_MAX_ATTEMPTS', 4),
    backoffBaseMs: num('JOB_BACKOFF_BASE_MS', 5000),
    pollIntervalMs: num('WORKER_POLL_INTERVAL_MS', 1000),
    leaseMs: num('JOB_LEASE_MS', 300000),
  },

  quality: {
    reviewThreshold: num('REVIEW_THRESHOLD', 0.7),
    methodologyVersion: str('METHODOLOGY_VERSION', 'v1'),
  },

  sources: {
    openCorporatesToken: str('OPENCORPORATES_API_TOKEN', ''),
  },

  server: {
    port: num('PORT', 10000),
    corsOrigins: str('CORS_ORIGINS', '*'),
    apiToken: str('API_TOKEN', ''),
  },

  logLevel: str('LOG_LEVEL', 'info'),
};

export default config;
