import * as cheerio from 'cheerio';
import config from '../config.js';
import log from '../logger.js';
import { fetchUrl } from '../net/fetcher.js';
import { loadRobots } from '../net/fetcher.js';
import { sitemapsFrom } from '../net/robots.js';
import { resolveLink, isSameSite, normalizeUrl } from '../util/url.js';
import { htmlToText } from '../util/text.js';

/**
 * Pages worth having, in priority order. Fetching eight named pages beats
 * crawling five hundred: these are where companies actually put the facts, and
 * a bounded fetch list keeps cost and politeness predictable.
 */
const WANTED = [
  { paths: ['/'], label: 'home', priority: 100 },
  { paths: ['/about', '/about-us', '/about-us/', '/company', '/who-we-are', '/our-story'], label: 'about', priority: 90 },
  { paths: ['/contact', '/contact-us', '/get-in-touch'], label: 'contact', priority: 80 },
  { paths: ['/team', '/our-team', '/leadership', '/management', '/people', '/founders'], label: 'team', priority: 70 },
  { paths: ['/careers', '/jobs', '/join-us', '/work-with-us'], label: 'careers', priority: 60 },
  { paths: ['/privacy', '/privacy-policy', '/legal', '/imprint', '/impressum'], label: 'legal', priority: 50 },
  { paths: ['/services', '/products', '/solutions', '/what-we-do'], label: 'offering', priority: 40 },
];

const LINK_HINTS = [
  { re: /\b(about|company|who we are|our story)\b/i, label: 'about', priority: 90 },
  { re: /\b(contact|get in touch|reach us)\b/i, label: 'contact', priority: 80 },
  { re: /\b(team|leadership|management|our people|founders)\b/i, label: 'team', priority: 70 },
  { re: /\b(careers?|jobs?|join us|hiring|work with us)\b/i, label: 'careers', priority: 60 },
  { re: /\b(imprint|impressum|legal notice|privacy)\b/i, label: 'legal', priority: 50 },
  { re: /\b(services|products|solutions|what we do)\b/i, label: 'offering', priority: 40 },
];

/**
 * Fetch a small, targeted set of pages for one domain.
 * Returns { pages: [{url, label, html, text, status}], fetched, homepage }.
 */
export async function collectSite(domain, { maxPages = config.fetch.maxPagesPerCompany } = {}) {
  const origin = `https://${domain}`;
  const pages = [];
  const seen = new Set();
  let fetched = 0;

  const home = await fetchUrl(origin);
  fetched += home.fromCache ? 0 : 1;

  if (!home.body || home.status >= 400) {
    // A surprising number of company sites answer only on www, and small or
    // older sites are still http-only. Try both before giving up.
    for (const fallback of [`https://www.${domain}`, `http://${domain}`, `http://www.${domain}`]) {
      const res = await fetchUrl(fallback);
      fetched += res.fromCache ? 0 : 1;
      if (res.body && res.status < 400) {
        pages.push(toPage(res, 'home'));
        seen.add(normalizeUrl(res.finalUrl || res.url));
        break;
      }
    }
  } else {
    pages.push(toPage(home, 'home'));
    seen.add(normalizeUrl(home.finalUrl || home.url));
  }

  if (pages.length === 0) {
    return { pages: [], fetched, homepage: null, reachable: false };
  }

  const homepage = pages[0];
  const base = homepage.finalUrl || homepage.url;

  // Candidates from the homepage's own navigation beat guessed paths, because
  // they are the paths this site actually uses.
  const candidates = new Map();
  for (const link of discoverLinks(homepage.html, base)) {
    if (!candidates.has(link.url) || candidates.get(link.url).priority < link.priority) {
      candidates.set(link.url, link);
    }
  }

  for (const group of WANTED) {
    if (group.label === 'home') continue;
    for (const path of group.paths) {
      const url = normalizeUrl(`${base.replace(/\/$/, '')}${path}`);
      if (url && !candidates.has(url)) {
        candidates.set(url, { url, label: group.label, priority: group.priority - 5 });
      }
    }
  }

  const ordered = [...candidates.values()]
    .filter((c) => !seen.has(c.url) && isSameSite(c.url, base))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, Math.max(0, maxPages - pages.length));

  for (const candidate of ordered) {
    const res = await fetchUrl(candidate.url);
    if (!res.fromCache) fetched += 1;
    if (res.skipped || !res.body || res.status >= 400) continue;
    const finalUrl = normalizeUrl(res.finalUrl || res.url);
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);
    pages.push(toPage(res, candidate.label));
  }

  log.debug('site collected', { domain, pages: pages.length, fetched });
  return { pages, fetched, homepage, reachable: true };
}

function toPage(res, label) {
  return {
    url: res.url,
    finalUrl: res.finalUrl || res.url,
    label,
    status: res.status,
    html: res.body,
    text: htmlToText(res.body),
    fromCache: !!res.fromCache,
  };
}

/** Interesting internal links from a page's navigation and footer. */
export function discoverLinks(html, base) {
  if (!html) return [];
  const $ = cheerio.load(html);
  const found = [];

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const url = resolveLink(base, href);
    if (!url || !isSameSite(url, base)) return;
    const label = `${$(el).text()} ${$(el).attr('title') || ''} ${href}`;
    for (const hint of LINK_HINTS) {
      if (hint.re.test(label)) {
        found.push({ url, label: hint.label, priority: hint.priority });
        break;
      }
    }
  });

  return found;
}

/**
 * Sitemap discovery. Used to find the site's real page names when its
 * navigation is JavaScript-rendered and the HTML has no usable links.
 */
export async function discoverFromSitemap(domain, { limit = 200 } = {}) {
  const robots = await loadRobots(domain);
  const listed = sitemapsFrom(robots);
  const roots = listed.length ? listed : [`https://${domain}/sitemap.xml`];
  const urls = [];

  for (const root of roots.slice(0, 3)) {
    const res = await fetchUrl(root);
    if (!res.body) continue;
    const $ = cheerio.load(res.body, { xmlMode: true });

    const nested = $('sitemap > loc')
      .map((_, el) => $(el).text().trim())
      .get()
      .slice(0, 3);
    for (const child of nested) {
      const childRes = await fetchUrl(child);
      if (!childRes.body) continue;
      const $child = cheerio.load(childRes.body, { xmlMode: true });
      urls.push(...$child('url > loc').map((_, el) => $child(el).text().trim()).get());
      if (urls.length >= limit) break;
    }

    urls.push(...$('url > loc').map((_, el) => $(el).text().trim()).get());
    if (urls.length >= limit) break;
  }

  return [...new Set(urls.map(normalizeUrl).filter(Boolean))].slice(0, limit);
}
