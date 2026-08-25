import * as cheerio from 'cheerio';
import { observation } from './observation.js';
import { socialNetworkFor } from '../net/policy.js';
import { resolveLink } from '../util/url.js';
import { collapse } from '../util/text.js';

/**
 * Seniority ranking. Only the most senior person found is promoted to
 * c_level_name; the rest are kept as context for email-pattern inference.
 */
const TITLE_RANKS = [
  [/\b(founder\s*(&|and)\s*ceo|ceo\s*(&|and)\s*founder)\b/i, 100],
  [/\b(chief executive officer|ceo)\b/i, 95],
  [/\b(managing director|managing partner)\b/i, 90],
  [/\b(co-?founder|founder)\b/i, 85],
  [/\b(president)\b/i, 80],
  [/\b(chief operating officer|coo)\b/i, 70],
  [/\b(chief technology officer|cto)\b/i, 68],
  [/\b(chief financial officer|cfo)\b/i, 66],
  [/\b(chief (marketing|product|revenue|information|data|people|security) officer|cmo|cpo|cro|cio|cdo|ciso)\b/i, 60],
  [/\b(owner|proprietor)\b/i, 55],
  [/\b(director)\b/i, 40],
  [/\b(partner)\b/i, 38],
  [/\b(vice president|vp|head of)\b/i, 30],
];

function rankTitle(title) {
  for (const [pattern, rank] of TITLE_RANKS) {
    if (pattern.test(title)) return rank;
  }
  return 0;
}

// A person's name: two to four capitalised words, no digits, not a sentence.
const NAME_RE = /^[A-Z][a-z'’.-]{1,20}(?:\s+(?:[A-Z]\.|[A-Z][a-z'’.-]{1,20}|van|von|de|del|da|di|bin|al|el)){1,3}$/;

function looksLikeName(text) {
  const trimmed = collapse(text);
  if (!trimmed || trimmed.length > 45) return false;
  if (/\d/.test(trimmed)) return false;
  return NAME_RE.test(trimmed);
}

/**
 * People are extracted from schema.org Person nodes and from the very regular
 * "name then title" markup that team pages use. Anything looser is left to the
 * LLM, which has to quote the page to make a claim. Both paths are subject to
 * the high review threshold set for c_level_* in the methodology, because a
 * wrong executive name is one of the most damaging errors this pipeline can
 * make.
 */
export function collectPeople(pages, { domain } = {}) {
  const people = [];
  const observations = [];

  for (const page of pages) {
    if (!page.html) continue;
    const url = page.finalUrl || page.url;
    const $ = cheerio.load(page.html);

    // --- schema.org Person -------------------------------------------------
    $('script[type="application/ld+json"]').each((_, el) => {
      let parsed;
      try {
        parsed = JSON.parse($(el).contents().text());
      } catch {
        return;
      }
      for (const node of flatten(parsed)) {
        const types = [].concat(node['@type'] || []).map(String);
        if (!types.includes('Person')) continue;
        const name = collapse(node.name || '');
        const title = collapse(node.jobTitle || '');
        if (!name || !looksLikeName(name)) continue;
        people.push({
          name,
          title,
          rank: rankTitle(title),
          sourceUrl: url,
          sourceType: 'official_structured',
          method: 'deterministic:jsonld.person',
          evidence: `${name}${title ? `, ${title}` : ''}`,
          linkedin: firstLinkedIn([].concat(node.sameAs || [])),
        });
      }
    });

    // --- team-card markup --------------------------------------------------
    // Team pages almost always put the name and the title in sibling elements
    // inside one card. Look for a heading-ish element whose text is a name and
    // whose nearby text is a title.
    if (/team|about|leadership|management|people|company/i.test(page.label || '')) {
      $('h1,h2,h3,h4,h5,strong,b,.name,[class*="name"]').each((_, el) => {
        const name = collapse($(el).text());
        if (!looksLikeName(name)) return;

        const context = collapse(
          [
            $(el).next().text(),
            $(el).parent().text(),
            $(el).parent().next().text(),
          ].join(' '),
        ).slice(0, 300);

        let bestTitle = '';
        let bestRank = 0;
        for (const [pattern] of TITLE_RANKS) {
          const match = context.match(pattern);
          if (!match) continue;
          const rank = rankTitle(match[0]);
          if (rank > bestRank) {
            bestRank = rank;
            bestTitle = collapse(match[0]);
          }
        }
        if (!bestRank) return;

        const linkedin = firstLinkedIn(
          $(el)
            .parent()
            .find('a[href]')
            .map((__, a) => resolveLink(url, $(a).attr('href')))
            .get(),
        );

        people.push({
          name,
          title: bestTitle,
          rank: bestRank,
          sourceUrl: url,
          sourceType: 'official_text',
          method: 'deterministic:team_card',
          evidence: context.slice(0, 200),
          linkedin,
        });
      });
    }
  }

  const deduped = dedupePeople(people);
  const senior = deduped.filter((p) => p.rank > 0).sort((a, b) => b.rank - a.rank)[0];

  if (senior) {
    observations.push(
      observation({
        field: 'c_level_name',
        value: senior.name,
        sourceUrl: senior.sourceUrl,
        sourceType: senior.sourceType,
        method: senior.method,
        evidence: senior.evidence,
        collector: 'people',
      }),
    );
    if (senior.title) {
      observations.push(
        observation({
          field: 'c_level_title',
          value: senior.title,
          sourceUrl: senior.sourceUrl,
          sourceType: senior.sourceType,
          method: senior.method,
          evidence: senior.evidence,
          collector: 'people',
        }),
      );
    }
    if (senior.linkedin) {
      // Recorded only because the company published the link on its own site.
      // linkedin.com is never fetched — see net/policy.js.
      observations.push(
        observation({
          field: 'c_level_linkedin',
          value: senior.linkedin,
          sourceUrl: senior.sourceUrl,
          sourceType: senior.sourceType,
          method: 'deterministic:published_profile_link',
          evidence: `Link published on ${senior.sourceUrl}`,
          collector: 'people',
        }),
      );
    }
  }

  return { observations, people: deduped };
}

function firstLinkedIn(urls) {
  for (const url of urls || []) {
    if (!url) continue;
    if (socialNetworkFor(url) === 'linkedin' && /\/in\//.test(url)) return url;
  }
  return null;
}

function dedupePeople(people) {
  const byName = new Map();
  for (const person of people) {
    const key = person.name.toLowerCase();
    const existing = byName.get(key);
    if (!existing || person.rank > existing.rank) byName.set(key, person);
  }
  return [...byName.values()];
}

function flatten(node, out = [], depth = 0) {
  if (!node || depth > 6) return out;
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, out, depth + 1);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (node['@type']) out.push(node);
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') flatten(value, out, depth + 1);
  }
  return out;
}
