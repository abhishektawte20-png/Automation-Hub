/**
 * Crawl policy.
 *
 * Some sources are worth more than the trouble they cause. Crawling LinkedIn
 * breaks its terms of service, gets IP ranges and accounts banned quickly, and
 * has been litigated. The pipeline therefore never issues a request to these
 * hosts. Profile URLs still reach the database, but only when the company
 * publishes the link itself — see collectors/socials.js.
 */
export const NEVER_FETCH = [
  'linkedin.com',
  'www.linkedin.com',
  'facebook.com',
  'www.facebook.com',
  'instagram.com',
  'www.instagram.com',
  'x.com',
  'twitter.com',
  'crunchbase.com',
  'www.crunchbase.com',
  'zoominfo.com',
  'www.zoominfo.com',
  'apollo.io',
  'glassdoor.com',
  'www.glassdoor.com',
];

/** Hosts whose links we still record as social handles without fetching them. */
export const SOCIAL_HOSTS = {
  'linkedin.com': 'linkedin',
  'twitter.com': 'twitter',
  'x.com': 'twitter',
  'facebook.com': 'facebook',
  'instagram.com': 'instagram',
  'youtube.com': 'youtube',
  'github.com': 'github',
  'tiktok.com': 'tiktok',
  'medium.com': 'medium',
  'threads.net': 'threads',
  'bsky.app': 'bluesky',
  'mastodon.social': 'mastodon',
};

/** Free email hosts — never treated as a company's own domain. */
export const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'hotmail.com',
  'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com',
  'mail.com', 'gmx.com', 'gmx.de', 'protonmail.com', 'proton.me', 'yandex.ru',
  'zoho.com', 'qq.com', '163.com', '126.com', 'rediffmail.com',
]);

/** Hosts that are never a company's own website (aggregators, platforms). */
export const NON_COMPANY_HOSTS = new Set([
  ...Object.keys(SOCIAL_HOSTS),
  'wikipedia.org', 'en.wikipedia.org', 'bloomberg.com', 'reuters.com',
  'sites.google.com', 'wordpress.com', 'blogspot.com', 'wixsite.com',
  'godaddysites.com', 'squarespace.com', 'weebly.com', 'shopify.com',
  'amazon.com', 'indeed.com', 'bing.com', 'google.com',
]);

function registrableSuffixMatch(host, blocked) {
  return host === blocked || host.endsWith(`.${blocked}`);
}

export function isFetchBlocked(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return { blocked: true, reason: 'unparseable url' };
  }
  for (const blocked of NEVER_FETCH) {
    if (registrableSuffixMatch(host, blocked)) {
      return {
        blocked: true,
        reason: `${blocked} is on the never-fetch list (terms of service / ban risk)`,
      };
    }
  }
  return { blocked: false };
}

export function socialNetworkFor(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  for (const [domain, network] of Object.entries(SOCIAL_HOSTS)) {
    if (registrableSuffixMatch(host, domain)) return network;
  }
  return null;
}

export function isFreeEmailDomain(domain) {
  return FREE_EMAIL_DOMAINS.has(String(domain || '').toLowerCase());
}

export function isNonCompanyHost(host) {
  const clean = String(host || '').toLowerCase().replace(/^www\./, '');
  if (NON_COMPANY_HOSTS.has(clean)) return true;
  for (const bad of NON_COMPANY_HOSTS) {
    if (clean.endsWith(`.${bad}`)) return true;
  }
  return false;
}
