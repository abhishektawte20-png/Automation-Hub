import dns from 'node:dns/promises';
import { observation } from './observation.js';

/**
 * Mail providers, keyed by a fragment of their MX hostname. Knowing the
 * provider narrows the plausible email patterns and confirms the domain is a
 * real, mail-receiving business domain rather than a parked name.
 */
const MX_PROVIDERS = [
  [/aspmx.*google|googlemail|google\.com$/i, 'Google Workspace'],
  [/outlook\.com|protection\.outlook|office365/i, 'Microsoft 365'],
  [/zoho/i, 'Zoho Mail'],
  [/proofpoint|pphosted/i, 'Proofpoint'],
  [/mimecast/i, 'Mimecast'],
  [/messagelabs|symanteccloud/i, 'Symantec'],
  [/barracuda/i, 'Barracuda'],
  [/secureserver\.net/i, 'GoDaddy'],
  [/yandex/i, 'Yandex'],
  [/zimbra/i, 'Zimbra'],
  [/mailgun|sendgrid|mandrill/i, 'Transactional relay'],
  [/rackspace|emailsrvr/i, 'Rackspace'],
  [/ionos|1and1/i, 'IONOS'],
  [/hostinger/i, 'Hostinger'],
  [/namecheap|privateemail/i, 'Namecheap'],
];

function providerFor(exchanges) {
  for (const [pattern, name] of MX_PROVIDERS) {
    if (exchanges.some((mx) => pattern.test(mx))) return name;
  }
  return null;
}

/**
 * DNS is free, fast, unrateable and impossible to fake casually. It answers
 * "is this a real operating domain" better than any page fetch.
 */
export async function collectDns(domain) {
  const out = [];
  const facts = { domain };

  const mx = await safe(() => dns.resolveMx(domain));
  if (mx?.length) {
    const exchanges = mx
      .sort((a, b) => a.priority - b.priority)
      .map((record) => record.exchange.toLowerCase());
    facts.mx = exchanges;
    const provider = providerFor(exchanges);
    if (provider) {
      facts.mail_provider = provider;
      out.push(
        observation({
          field: '_mail_provider',
          value: provider,
          sourceUrl: `dns:MX:${domain}`,
          sourceType: 'dns',
          method: 'deterministic:dns.mx',
          evidence: exchanges.slice(0, 3).join(', '),
          collector: 'dns',
        }),
      );
    }
    out.push(
      observation({
        field: '_domain_receives_mail',
        value: true,
        sourceUrl: `dns:MX:${domain}`,
        sourceType: 'dns',
        method: 'deterministic:dns.mx',
        evidence: exchanges.slice(0, 3).join(', '),
        collector: 'dns',
      }),
    );
  }

  const a = await safe(() => dns.resolve4(domain));
  if (a?.length) facts.a = a;

  const ns = await safe(() => dns.resolveNs(domain));
  if (ns?.length) facts.ns = ns.map((n) => n.toLowerCase());

  const txt = await safe(() => dns.resolveTxt(domain));
  if (txt?.length) {
    const flat = txt.map((chunks) => chunks.join(''));
    facts.txt = flat.slice(0, 20);
    // Verification records name the SaaS a company uses — a usable tech signal.
    const signals = [];
    for (const record of flat) {
      if (/google-site-verification/i.test(record)) signals.push('Google Search Console');
      if (/MS=/i.test(record)) signals.push('Microsoft 365');
      if (/atlassian-domain-verification/i.test(record)) signals.push('Atlassian');
      if (/stripe-verification/i.test(record)) signals.push('Stripe');
      if (/shopify/i.test(record)) signals.push('Shopify');
      if (/facebook-domain-verification/i.test(record)) signals.push('Meta Business');
      if (/docusign/i.test(record)) signals.push('DocuSign');
      if (/adobe-idp-site-verification/i.test(record)) signals.push('Adobe');
      if (/zoom/i.test(record)) signals.push('Zoom');
    }
    if (signals.length) {
      out.push(
        observation({
          field: 'tech_signals',
          value: [...new Set(signals)],
          sourceUrl: `dns:TXT:${domain}`,
          sourceType: 'dns',
          method: 'deterministic:dns.txt',
          evidence: flat.slice(0, 3).join(' | ').slice(0, 300),
          collector: 'dns',
        }),
      );
    }
  }

  return { observations: out, facts };
}

async function safe(fn) {
  try {
    return await fn();
  } catch {
    // NXDOMAIN and friends are information, not failures.
    return null;
  }
}
