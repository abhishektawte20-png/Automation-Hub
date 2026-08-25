import * as cheerio from 'cheerio';
import { observation } from './observation.js';
import { collapse, uniqueStrings } from '../util/text.js';

/**
 * Job postings are an underrated source. They are written by the company, kept
 * current, and state plainly what a marketing page will not: which offices are
 * real, which teams are growing, and what the stack is.
 */
const TECH_TERMS = [
  'JavaScript', 'TypeScript', 'Python', 'Java', 'Kotlin', 'Swift', 'Go', 'Golang',
  'Rust', 'Ruby', 'Rails', 'PHP', 'Laravel', 'C#', '.NET', 'C\\+\\+', 'Scala',
  'Elixir', 'React', 'Angular', 'Vue', 'Svelte', 'Next\\.js', 'Node\\.js', 'Django',
  'Flask', 'FastAPI', 'Spring Boot', 'GraphQL', 'REST API',
  'AWS', 'Azure', 'GCP', 'Google Cloud', 'Kubernetes', 'Docker', 'Terraform',
  'Jenkins', 'GitLab', 'GitHub Actions', 'Ansible',
  'PostgreSQL', 'MySQL', 'MongoDB', 'Redis', 'Elasticsearch', 'Snowflake',
  'Databricks', 'BigQuery', 'Redshift', 'Kafka', 'Spark', 'Airflow', 'dbt',
  'Salesforce', 'HubSpot', 'SAP', 'NetSuite', 'Workday', 'Oracle', 'Tableau',
  'Power BI', 'Looker', 'Figma', 'Jira', 'ServiceNow', 'Shopify', 'Magento',
  'TensorFlow', 'PyTorch', 'Machine Learning', 'Kubernetes',
];

const TECH_RE = new RegExp(`\\b(${TECH_TERMS.join('|')})\\b`, 'gi');

const DEPARTMENTS = [
  ['Engineering', /\b(engineer|developer|devops|sre|architect|programmer)\b/i],
  ['Sales', /\b(sales|account executive|business development|bdr|sdr)\b/i],
  ['Marketing', /\b(marketing|growth|seo|content|brand|demand gen)\b/i],
  ['Product', /\b(product manager|product owner|product design)\b/i],
  ['Design', /\b(designer|ux|ui designer|creative)\b/i],
  ['Customer Success', /\b(customer success|support engineer|account manager)\b/i],
  ['Finance', /\b(accountant|finance|controller|bookkeeper|payroll)\b/i],
  ['Operations', /\b(operations|logistics|supply chain|warehouse)\b/i],
  ['People', /\b(recruiter|talent|human resources|hr manager)\b/i],
  ['Data', /\b(data scientist|data engineer|data analyst|analytics engineer)\b/i],
];

// "London, UK" / "Bengaluru, India" / "Remote — US"
const LOCATION_RE =
  /\b([A-Z][a-zA-Z.'’-]+(?:\s+[A-Z][a-zA-Z.'’-]+){0,2}),\s*([A-Z]{2}|[A-Z][a-zA-Z]{2,})\b/g;

const LOCATION_STOPWORDS = new Set([
  'privacy policy', 'terms of', 'all rights', 'cookie policy', 'sign in', 'log in',
  'contact us', 'learn more', 'read more', 'apply now', 'job title', 'full time',
  'part time', 'view all',
]);

export function collectCareers(pages) {
  const careerPages = pages.filter((page) => /careers|jobs/i.test(page.label || ''));
  if (!careerPages.length) return { observations: [], facts: {} };

  const corpus = careerPages.map((page) => page.text || '').join('\n');
  if (!corpus.trim()) return { observations: [], facts: {} };

  const sourceUrl = careerPages[0].finalUrl || careerPages[0].url;
  const out = [];
  const facts = {};

  // --- technologies --------------------------------------------------------
  const techMatches = [...corpus.matchAll(TECH_RE)].map((m) => canonicalTech(m[0]));
  const tech = uniqueStrings(techMatches, { max: 25 });
  if (tech.length) {
    facts.tech_signals = tech;
    out.push(
      observation({
        field: 'tech_signals',
        value: tech,
        sourceUrl,
        sourceType: 'official_text',
        method: 'deterministic:careers.tech',
        evidence: `Named in job postings: ${tech.slice(0, 8).join(', ')}`,
        collector: 'careers',
      }),
    );
  }

  // --- locations -----------------------------------------------------------
  const locations = uniqueStrings(
    [...corpus.matchAll(LOCATION_RE)]
      .map((m) => collapse(m[0]))
      .filter((value) => value.length < 45)
      .filter((value) => !LOCATION_STOPWORDS.has(value.toLowerCase())),
    { max: 20 },
  );
  if (locations.length) {
    facts.locations = locations;
    out.push(
      observation({
        field: 'locations',
        value: locations,
        sourceUrl,
        sourceType: 'official_text',
        method: 'deterministic:careers.locations',
        evidence: `Locations named on the careers page: ${locations.slice(0, 5).join('; ')}`,
        collector: 'careers',
      }),
    );
  }

  // --- hiring shape --------------------------------------------------------
  const departments = DEPARTMENTS.filter(([, pattern]) => pattern.test(corpus)).map(([name]) => name);
  if (departments.length) {
    facts.hiring_departments = departments;
    out.push(
      observation({
        field: '_hiring_departments',
        value: departments,
        sourceUrl,
        sourceType: 'official_text',
        method: 'deterministic:careers.departments',
        evidence: departments.join(', '),
        collector: 'careers',
      }),
    );
  }

  const openings = countOpenings(careerPages);
  if (openings > 0) {
    facts.open_roles_seen = openings;
    out.push(
      observation({
        field: '_open_roles_seen',
        value: openings,
        sourceUrl,
        sourceType: 'official_text',
        method: 'deterministic:careers.count',
        evidence: `${openings} job links on the careers page`,
        collector: 'careers',
      }),
    );
  }

  return { observations: out, facts };
}

function canonicalTech(term) {
  const map = { golang: 'Go', 'google cloud': 'GCP', 'node.js': 'Node.js', 'next.js': 'Next.js' };
  const lower = term.toLowerCase();
  if (map[lower]) return map[lower];
  const known = TECH_TERMS.find((t) => t.replace(/\\/g, '').toLowerCase() === lower);
  return known ? known.replace(/\\/g, '') : term;
}

function countOpenings(pages) {
  let count = 0;
  for (const page of pages) {
    if (!page.html) continue;
    const $ = cheerio.load(page.html);
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      if (/\/(job|jobs|career|careers|position|opening|vacanc)/i.test(href)) count += 1;
    });
  }
  return count;
}
