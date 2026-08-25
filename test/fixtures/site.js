/**
 * A realistic small-company website, with the awkward bits that real sites
 * have: JSON-LD that disagrees slightly with the visible text, a founding date
 * stated in prose, role mailboxes mixed with personal ones, and a copyright
 * year that is not the founding year.
 */
export const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
  <title>Northwind Analytics | Data platforms for logistics</title>
  <meta name="description" content="Northwind Analytics builds forecasting and route-optimisation software for mid-sized freight operators across Europe." />
  <meta property="og:site_name" content="Northwind Analytics" />
  <meta property="og:url" content="https://northwind-analytics.example" />
  <meta name="keywords" content="freight forecasting, route optimisation, logistics analytics, supply chain" />
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "Organization",
    "name": "Northwind Analytics",
    "legalName": "Northwind Analytics Ltd",
    "url": "https://northwind-analytics.example",
    "foundingDate": "2014-03-11",
    "numberOfEmployees": { "@type": "QuantitativeValue", "value": 48 },
    "address": {
      "@type": "PostalAddress",
      "streetAddress": "27 Water Lane",
      "addressLocality": "Leeds",
      "addressRegion": "West Yorkshire",
      "postalCode": "LS11 5QN",
      "addressCountry": "GB"
    },
    "sameAs": [
      "https://www.linkedin.com/company/northwind-analytics",
      "https://x.com/northwinddata",
      "https://github.com/northwind-analytics"
    ]
  }
  </script>
</head>
<body>
  <nav>
    <a href="/about">About us</a>
    <a href="/team">Our team</a>
    <a href="/contact">Contact</a>
    <a href="/careers">Careers</a>
  </nav>
  <h1>Forecasting for freight that actually moves</h1>
  <p>We help mid-sized logistics operators cut empty running and plan capacity with confidence.</p>
  <footer>&copy; 2026 Northwind Analytics Ltd. All rights reserved.</footer>
</body>
</html>`;

export const ABOUT_HTML = `<!doctype html>
<html><head><title>About | Northwind Analytics</title></head>
<body>
  <h1>About us</h1>
  <p>Northwind Analytics was founded in 2014 in Leeds by a team of former fleet planners.
  The company now works with over 90 freight operators across the United Kingdom, Ireland and the Netherlands.</p>
  <p>We were previously known as Northwind Freight Data before rebranding in 2019.</p>
  <p>Our headquarters are at 27 Water Lane, Leeds, West Yorkshire, LS11 5QN.</p>
</body></html>`;

export const TEAM_HTML = `<!doctype html>
<html><head><title>Team | Northwind Analytics</title></head>
<body>
  <h1>Our team</h1>
  <div class="member">
    <h3>Priya Raghunathan</h3>
    <p>Chief Executive Officer</p>
    <a href="https://www.linkedin.com/in/priya-raghunathan">LinkedIn</a>
  </div>
  <div class="member">
    <h3>Tomas Lindqvist</h3>
    <p>Chief Technology Officer</p>
  </div>
  <div class="member">
    <h3>Aoife Brennan</h3>
    <p>Head of Customer Success</p>
  </div>
</body></html>`;

export const CONTACT_HTML = `<!doctype html>
<html><head><title>Contact | Northwind Analytics</title></head>
<body>
  <h1>Contact</h1>
  <p>General enquiries: <a href="mailto:info@northwind-analytics.example">info@northwind-analytics.example</a></p>
  <p>Press: <a href="mailto:priya.raghunathan@northwind-analytics.example">priya.raghunathan@northwind-analytics.example</a></p>
  <p>Call us on <a href="tel:+441132960000">+44 113 296 0000</a></p>
</body></html>`;

export const CAREERS_HTML = `<!doctype html>
<html><head><title>Careers | Northwind Analytics</title></head>
<body>
  <h1>Open roles</h1>
  <ul>
    <li><a href="/jobs/senior-data-engineer">Senior Data Engineer</a> — Leeds, UK</li>
    <li><a href="/jobs/backend-engineer">Backend Engineer (Python, PostgreSQL)</a> — Amsterdam, Netherlands</li>
    <li><a href="/jobs/account-executive">Account Executive</a> — Dublin, Ireland</li>
  </ul>
  <p>Our stack is Python, TypeScript, React, PostgreSQL, Kafka and AWS, deployed with Kubernetes and Terraform.</p>
</body></html>`;

export const PAGES = [
  { path: '/', label: 'home', html: HOME_HTML },
  { path: '/about', label: 'about', html: ABOUT_HTML },
  { path: '/team', label: 'team', html: TEAM_HTML },
  { path: '/contact', label: 'contact', html: CONTACT_HTML },
  { path: '/careers', label: 'careers', html: CAREERS_HTML },
];

export const DOMAIN = 'northwind-analytics.example';

/** Pages in the shape the collectors expect, without touching the network. */
export function fixturePages(domain = DOMAIN) {
  return PAGES.map((page) => ({
    url: `https://${domain}${page.path === '/' ? '' : page.path}`,
    finalUrl: `https://${domain}${page.path === '/' ? '' : page.path}`,
    label: page.label,
    status: 200,
    html: page.html,
    text: stripTags(page.html),
    fromCache: false,
  }));
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&copy;/g, '©')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
