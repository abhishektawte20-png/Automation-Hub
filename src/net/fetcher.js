import config from '../config.js';
import log from '../logger.js';
import { getCachedPage, isFresh, putPage } from '../store/pageCache.js';
import { getHostState, touchHost } from '../store/telemetry.js';
import { isAllowed } from './robots.js';
import { isFetchBlocked } from './policy.js';

const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;

// In-process serialisation per host, on top of the persisted timestamp, so that
// concurrent workers inside one process cannot burst a single host.
const hostChains = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withHostLock(host, fn) {
  const previous = hostChains.get(host) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  hostChains.set(
    host,
    next.then(
      () => {},
      () => {},
    ),
  );
  return next;
}

async function waitForHostSlot(host, extraDelayMs = 0) {
  const state = getHostState(host);
  const minGap = Math.max(config.fetch.hostRateLimitMs, extraDelayMs);
  if (state?.last_fetch_at) {
    const elapsed = Date.now() - new Date(state.last_fetch_at).getTime();
    if (elapsed < minGap) await sleep(minGap - elapsed);
  }
  touchHost(host, { last_fetch_at: new Date().toISOString() });
}

/** Raw network request. Everything else in this module wraps it. */
async function rawFetch(url, { timeoutMs = config.fetch.timeoutMs, headers = {} } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': config.fetch.userAgent,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...headers,
      },
    });

    const contentType = response.headers.get('content-type') || '';
    let body = null;
    if (/text\/|json|xml|javascript/i.test(contentType) || contentType === '') {
      const buffer = Buffer.from(await response.arrayBuffer());
      body = buffer.subarray(0, config.fetch.maxBodyBytes).toString('utf8');
    }
    return {
      status: response.status,
      finalUrl: response.url || url,
      contentType,
      body,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function loadRobots(host, scheme = 'https') {
  const state = getHostState(host);
  if (
    state?.robots_fetched_at &&
    Date.now() - new Date(state.robots_fetched_at).getTime() < ROBOTS_TTL_MS
  ) {
    return state.robots_body || '';
  }

  let body = '';
  try {
    await waitForHostSlot(host);
    const res = await rawFetch(`${scheme}://${host}/robots.txt`, { timeoutMs: 10000 });
    // 4xx means "no rules", which is permission to crawl.
    body = res.status === 200 && res.body ? res.body : '';
  } catch (err) {
    log.debug('robots fetch failed', { host, err: String(err) });
    body = '';
  }
  touchHost(host, { robots_body: body, robots_fetched_at: new Date().toISOString() });
  return body;
}

/**
 * Fetch a URL through the cache, robots.txt and the per-host rate limiter.
 *
 * Returns { url, finalUrl, status, body, contentType, fromCache, skipped }.
 * A skipped fetch is not an error: it is a recorded decision not to request.
 */
export async function fetchUrl(url, { force = false, ttlDays = config.fetch.cacheTtlDays } = {}) {
  const blocked = isFetchBlocked(url);
  if (blocked.blocked) {
    return { url, status: 0, body: null, skipped: true, reason: blocked.reason };
  }

  const cached = getCachedPage(url);
  if (!force && isFresh(cached, ttlDays)) {
    return {
      url,
      finalUrl: cached.final_url,
      status: cached.status,
      body: cached.body,
      contentType: cached.content_type,
      fromCache: true,
    };
  }

  let host;
  let scheme = 'https';
  try {
    const parsed = new URL(url);
    host = parsed.hostname;
    scheme = parsed.protocol.replace(':', '');
  } catch {
    return { url, status: 0, body: null, skipped: true, reason: 'unparseable url' };
  }

  return withHostLock(host, async () => {
    let crawlDelayMs = 0;
    if (config.fetch.respectRobots) {
      const robots = await loadRobots(host, scheme);
      const verdict = isAllowed(robots, config.fetch.userAgent, url);
      if (!verdict.allowed) {
        log.debug('robots disallowed', { url, reason: verdict.reason });
        return { url, status: 0, body: null, skipped: true, reason: 'robots.txt disallows' };
      }
      if (verdict.crawlDelay) crawlDelayMs = verdict.crawlDelay * 1000;
    }

    await waitForHostSlot(host, crawlDelayMs);

    try {
      const res = await rawFetch(url);
      putPage({
        url,
        finalUrl: res.finalUrl,
        status: res.status,
        contentType: res.contentType,
        body: res.body,
      });
      if (res.status >= 400) touchHost(host, { failures: (getHostState(host)?.failures ?? 0) + 1 });
      return { ...res, url, fromCache: false };
    } catch (err) {
      const message = String(err?.message || err);
      putPage({ url, status: 0, body: null, error: message });
      touchHost(host, { failures: (getHostState(host)?.failures ?? 0) + 1 });
      log.debug('fetch failed', { url, err: message });
      // A stale cached copy beats nothing.
      if (cached?.body) {
        return {
          url,
          finalUrl: cached.final_url,
          status: cached.status,
          body: cached.body,
          contentType: cached.content_type,
          fromCache: true,
          stale: true,
        };
      }
      return { url, status: 0, body: null, error: message };
    }
  });
}

/** Fetch several URLs sequentially per host but in parallel across hosts. */
export async function fetchAll(urls, options = {}) {
  return Promise.all(urls.map((url) => fetchUrl(url, options)));
}

export async function fetchJson(url, options = {}) {
  const res = await fetchUrl(url, options);
  if (!res.body) return { ...res, json: null };
  try {
    return { ...res, json: JSON.parse(res.body) };
  } catch {
    return { ...res, json: null };
  }
}

export { loadRobots };
