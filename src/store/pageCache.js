import crypto from 'node:crypto';
import { getDb, nowIso, bind } from '../db/index.js';
import config from '../config.js';

const hash = (url) => crypto.createHash('sha256').update(url).digest('hex');

/**
 * The page cache is append-and-refresh, never evicted. Re-extraction after a
 * methodology change reads from here, which turns a re-crawl of the whole book
 * of companies into a local batch job.
 */
export function getCachedPage(url) {
  const row = getDb().prepare('SELECT * FROM page_cache WHERE url_hash = ?').get(hash(url));
  return row ?? null;
}

export function isFresh(row, ttlDays = config.fetch.cacheTtlDays) {
  if (!row) return false;
  const age = Date.now() - new Date(row.fetched_at).getTime();
  return age < ttlDays * 24 * 60 * 60 * 1000;
}

export function putPage({ url, finalUrl, status, contentType, body, error = null }) {
  const db = getDb();
  const bytes = body ? Buffer.byteLength(body, 'utf8') : 0;
  db.prepare(
    `INSERT INTO page_cache (url_hash, url, final_url, status, content_type, body, error, bytes, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(url_hash) DO UPDATE SET
       final_url = excluded.final_url,
       status = excluded.status,
       content_type = excluded.content_type,
       body = excluded.body,
       error = excluded.error,
       bytes = excluded.bytes,
       fetched_at = excluded.fetched_at`,
  ).run(
    hash(url),
    url,
    bind(finalUrl),
    bind(status),
    bind(contentType),
    bind(body),
    bind(error),
    bytes,
    nowIso(),
  );
  return getCachedPage(url);
}

/**
 * All cached pages for a host — the corpus a re-extraction run reads.
 *
 * URLs are normalised without a trailing slash, so a homepage is stored as
 * "https://acme.com" rather than "https://acme.com/". Matching only on
 * "https://acme.com/%" would therefore silently drop the single most important
 * page, so the bare origin is matched explicitly. Shortest URL first puts the
 * homepage at the front, which is what the collectors expect.
 */
export function pagesForHost(host) {
  return getDb()
    .prepare(
      `SELECT * FROM page_cache
        WHERE (url LIKE ? OR url LIKE ? OR url IN (?, ?, ?, ?))
          AND status = 200 AND body IS NOT NULL
        ORDER BY LENGTH(url) ASC`,
    )
    .all(
      `https://${host}/%`,
      `http://${host}/%`,
      `https://${host}`,
      `http://${host}`,
      `https://www.${host}`,
      `http://www.${host}`,
    );
}

export function cacheStats() {
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS pages,
              COALESCE(SUM(bytes), 0) AS bytes,
              SUM(CASE WHEN status = 200 THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errors
         FROM page_cache`,
    )
    .get();
}
