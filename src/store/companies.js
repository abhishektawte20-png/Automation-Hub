import { getDb, nowIso, bind } from '../db/index.js';

/**
 * Companies are keyed on domain. For private companies the domain is the most
 * stable natural key available: names collide, get abbreviated and rebrand,
 * while a domain is unique by construction and rarely changes silently.
 */
export function upsertCompany({
  domain,
  canonicalName = null,
  inputName = null,
  inputWebsite = null,
  resolutionConfidence = null,
  methodologyVersion = null,
}) {
  const db = getDb();
  const ts = nowIso();

  db.prepare(
    `INSERT INTO companies
       (domain, canonical_name, input_name, input_website, resolution_confidence,
        methodology_version, first_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       canonical_name = COALESCE(excluded.canonical_name, companies.canonical_name),
       input_name     = COALESCE(companies.input_name, excluded.input_name),
       input_website  = COALESCE(companies.input_website, excluded.input_website),
       resolution_confidence =
         COALESCE(excluded.resolution_confidence, companies.resolution_confidence)`,
  ).run(
    domain,
    bind(canonicalName),
    bind(inputName),
    bind(inputWebsite),
    bind(resolutionConfidence),
    bind(methodologyVersion),
    ts,
  );

  return getCompanyByDomain(domain);
}

export function getCompanyByDomain(domain) {
  return getDb().prepare('SELECT * FROM companies WHERE domain = ?').get(domain) ?? null;
}

export function getCompanyById(id) {
  return getDb().prepare('SELECT * FROM companies WHERE id = ?').get(id) ?? null;
}

export function markEnriched(companyId, { methodologyVersion, error = null }) {
  getDb()
    .prepare(
      `UPDATE companies
          SET last_enriched_at = ?, methodology_version = ?, last_error = ?
        WHERE id = ?`,
    )
    .run(nowIso(), bind(methodologyVersion), bind(error), companyId);
}

/**
 * Record that two domains are the same company. The merged record is kept and
 * pointed at the survivor rather than deleted, so old references still resolve.
 */
export function mergeCompany(fromDomain, intoDomain) {
  const db = getDb();
  db.prepare(
    `UPDATE companies SET status = 'merged', merged_into_domain = ? WHERE domain = ?`,
  ).run(intoDomain, fromDomain);
  return getCompanyByDomain(intoDomain);
}

/** Follows a merge chain to the surviving record. */
export function resolveCompany(domain, depth = 0) {
  const company = getCompanyByDomain(domain);
  if (!company) return null;
  if (company.status === 'merged' && company.merged_into_domain && depth < 5) {
    return resolveCompany(company.merged_into_domain, depth + 1);
  }
  return company;
}

export function listCompanies({ limit = 50, offset = 0, status = 'active' } = {}) {
  return getDb()
    .prepare(
      `SELECT * FROM companies
        WHERE (? IS NULL OR status = ?)
        ORDER BY id DESC LIMIT ? OFFSET ?`,
    )
    .all(bind(status), bind(status), limit, offset);
}

/** Companies whose stored data predates the given methodology version. */
export function companiesNeedingBackfill(version, limit = 1000) {
  return getDb()
    .prepare(
      `SELECT * FROM companies
        WHERE status = 'active'
          AND (methodology_version IS NULL OR methodology_version != ?)
        ORDER BY id LIMIT ?`,
    )
    .all(version, limit);
}

export function countCompanies() {
  return getDb().prepare(`SELECT COUNT(*) AS n FROM companies WHERE status = 'active'`).get().n;
}
