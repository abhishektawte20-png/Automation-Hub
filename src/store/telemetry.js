import { getDb, nowIso, bind } from '../db/index.js';

export function recordCollectionRun({
  companyId,
  collector,
  status,
  observations = 0,
  pagesFetched = 0,
  error = null,
  durationMs = 0,
}) {
  getDb()
    .prepare(
      `INSERT INTO collection_runs
         (company_id, collector, status, observations, pages_fetched, error, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bind(companyId),
      collector,
      status,
      observations,
      pagesFetched,
      bind(error ? String(error).slice(0, 500) : null),
      durationMs,
      nowIso(),
    );
}

export function recordLlmCall({
  companyId = null,
  provider,
  model,
  purpose,
  promptTokens = 0,
  completionTokens = 0,
  costUsd = 0,
  durationMs = 0,
  ok = true,
  error = null,
}) {
  getDb()
    .prepare(
      `INSERT INTO llm_calls
         (company_id, provider, model, purpose, prompt_tokens, completion_tokens,
          cost_usd, duration_ms, ok, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      bind(companyId),
      bind(provider),
      bind(model),
      bind(purpose),
      promptTokens,
      completionTokens,
      costUsd,
      durationMs,
      bind(ok),
      bind(error ? String(error).slice(0, 500) : null),
      nowIso(),
    );
}

export function getHostState(host) {
  return getDb().prepare('SELECT * FROM host_state WHERE host = ?').get(host) ?? null;
}

export function touchHost(host, patch = {}) {
  const db = getDb();
  db.prepare('INSERT INTO host_state (host) VALUES (?) ON CONFLICT(host) DO NOTHING').run(host);
  const allowed = ['last_fetch_at', 'robots_body', 'robots_fetched_at', 'blocked_until', 'failures'];
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.includes(key)) continue;
    db.prepare(`UPDATE host_state SET ${key} = ? WHERE host = ?`).run(bind(value), host);
  }
  return getHostState(host);
}
