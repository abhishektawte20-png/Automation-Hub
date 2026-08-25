import { fetchUrl } from '../net/fetcher.js';
import { observation } from './observation.js';

/**
 * Earliest web-archive snapshot. Like domain registration, this bounds when the
 * company was visibly operating online — useful for catching a "founded 2021"
 * claim on a site the archive first saw in 2009, or vice versa.
 */
export async function collectWayback(domain) {
  const url =
    'https://web.archive.org/cdx/search/cdx' +
    `?url=${encodeURIComponent(domain)}` +
    '&output=json&fl=timestamp,original,statuscode&filter=statuscode:200' +
    '&collapse=timestamp:4&limit=1';

  const res = await fetchUrl(url, { ttlDays: 365 });
  if (!res.body) return { observations: [], facts: {} };

  let rows;
  try {
    rows = JSON.parse(res.body);
  } catch {
    return { observations: [], facts: {} };
  }
  // First row is the CDX header.
  if (!Array.isArray(rows) || rows.length < 2) return { observations: [], facts: {} };

  const timestamp = String(rows[1][0] || '');
  const match = timestamp.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!match) return { observations: [], facts: {} };

  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return {
    facts: { first_archived: date },
    observations: [
      observation({
        field: '_first_archived',
        value: date,
        sourceUrl: `https://web.archive.org/web/${timestamp}/${domain}`,
        sourceType: 'archive',
        method: 'deterministic:wayback.cdx',
        evidence: `First archived snapshot ${date}`,
        collector: 'wayback',
      }),
    ],
  };
}
