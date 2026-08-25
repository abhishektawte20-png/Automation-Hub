/**
 * Small robots.txt parser. Enough of RFC 9309 to be a good citizen: agent group
 * selection, Allow/Disallow with longest-match-wins, wildcards, $ anchors,
 * Crawl-delay and Sitemap.
 */
export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;

  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }

    lastWasAgent = false;
    if (key === 'sitemap') {
      sitemaps.push(value);
      continue;
    }
    if (!current) continue;

    if (key === 'disallow') current.rules.push({ allow: false, path: value });
    else if (key === 'allow') current.rules.push({ allow: true, path: value });
    else if (key === 'crawl-delay') {
      const delay = Number(value);
      if (Number.isFinite(delay)) current.crawlDelay = delay;
    }
  }

  return { groups, sitemaps };
}

function matchGroup(parsed, userAgent) {
  const token = String(userAgent || '').toLowerCase();
  let best = null;
  let bestLen = -1;
  let wildcard = null;

  for (const group of parsed.groups) {
    for (const agent of group.agents) {
      if (agent === '*') {
        wildcard = wildcard || group;
        continue;
      }
      // A robots agent token matches if it is a prefix of our UA string.
      if (token.includes(agent) && agent.length > bestLen) {
        best = group;
        bestLen = agent.length;
      }
    }
  }
  return best || wildcard || null;
}

function ruleMatches(pattern, pathname) {
  if (pattern === '') return false; // "Disallow:" with empty value allows everything
  let anchoredEnd = false;
  let p = pattern;
  if (p.endsWith('$')) {
    anchoredEnd = true;
    p = p.slice(0, -1);
  }

  const segments = p.split('*');
  let cursor = 0;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === '') continue;
    const found = i === 0 ? (pathname.startsWith(segment) ? 0 : -1) : pathname.indexOf(segment, cursor);
    if (found === -1) return false;
    cursor = found + segment.length;
  }
  if (anchoredEnd && cursor !== pathname.length) return false;
  return true;
}

/**
 * Longest matching rule wins; Allow beats Disallow at equal length, which is
 * what Google's implementation does and what site owners expect.
 */
export function isAllowed(robotsText, userAgent, url) {
  if (!robotsText) return { allowed: true, crawlDelay: null, reason: 'no robots.txt' };

  const parsed = parseRobots(robotsText);
  const group = matchGroup(parsed, userAgent);
  if (!group) return { allowed: true, crawlDelay: null, reason: 'no matching group' };

  let target;
  try {
    target = new URL(url);
  } catch {
    return { allowed: false, crawlDelay: null, reason: 'unparseable url' };
  }
  const pathname = target.pathname + target.search;

  let decision = null;
  let decisionLen = -1;
  for (const rule of group.rules) {
    if (!ruleMatches(rule.path, pathname)) continue;
    const len = rule.path.replace(/\$$/, '').length;
    if (len > decisionLen || (len === decisionLen && rule.allow)) {
      decision = rule.allow;
      decisionLen = len;
    }
  }

  return {
    allowed: decision === null ? true : decision,
    crawlDelay: group.crawlDelay,
    reason: decision === null ? 'no matching rule' : `rule length ${decisionLen}`,
  };
}

export function sitemapsFrom(robotsText) {
  return parseRobots(robotsText).sitemaps;
}
