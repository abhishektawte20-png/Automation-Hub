import { getDb, nowIso, bind, transaction } from '../db/index.js';

const encode = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const decode = (json) => {
  if (json === null || json === undefined) return null;
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
};

function sameValue(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Write a field value. Never overwrites: if the value changed, the previous row
 * is demoted (is_current = 0) and a new current row is inserted, so the history
 * of every cell is queryable. Re-running with an identical value only refreshes
 * provenance and confidence.
 */
export function setField(companyId, field, resolved) {
  const {
    value,
    confidence = 0,
    sourceUrl = null,
    sourceType = null,
    method = null,
    evidence = null,
    needsReview = false,
    conflicts = null,
    methodologyVersion = null,
    reviewed = false,
  } = resolved;

  return transaction((db) => {
    const current = db
      .prepare(
        `SELECT * FROM company_fields
          WHERE company_id = ? AND field = ? AND is_current = 1`,
      )
      .get(companyId, field);

    // A human decision outranks anything the machine produces later. Only a
    // later human review may replace it.
    if (current && current.method === 'human' && method !== 'human') {
      return { changed: false, reason: 'human_locked', row: current };
    }

    if (current && sameValue(decode(current.value_json), value)) {
      db.prepare(
        `UPDATE company_fields
            SET confidence = ?, source_url = ?, source_type = ?, method = ?,
                evidence = ?, needs_review = ?, conflict_json = ?,
                methodology_version = ?, extracted_at = ?
          WHERE id = ?`,
      ).run(
        confidence,
        bind(sourceUrl),
        bind(sourceType),
        bind(method),
        bind(evidence),
        bind(needsReview),
        encode(conflicts),
        bind(methodologyVersion),
        nowIso(),
        current.id,
      );
      return { changed: false, reason: 'unchanged', row: { ...current, confidence } };
    }

    if (current) {
      db.prepare('UPDATE company_fields SET is_current = 0 WHERE id = ?').run(current.id);
    }

    db.prepare(
      `INSERT INTO company_fields
         (company_id, field, value_json, confidence, source_url, source_type, method,
          evidence, needs_review, reviewed, conflict_json, methodology_version,
          extracted_at, is_current)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      companyId,
      field,
      encode(value),
      confidence,
      bind(sourceUrl),
      bind(sourceType),
      bind(method),
      bind(evidence),
      bind(needsReview),
      bind(reviewed),
      encode(conflicts),
      bind(methodologyVersion),
      nowIso(),
    );

    return { changed: true, reason: current ? 'updated' : 'created', previous: current ?? null };
  });
}

export function getField(companyId, field) {
  const row = getDb()
    .prepare(
      `SELECT * FROM company_fields
        WHERE company_id = ? AND field = ? AND is_current = 1`,
    )
    .get(companyId, field);
  return row ? hydrate(row) : null;
}

export function getFields(companyId) {
  const rows = getDb()
    .prepare(
      `SELECT * FROM company_fields WHERE company_id = ? AND is_current = 1 ORDER BY field`,
    )
    .all(companyId);
  const out = {};
  for (const row of rows) out[row.field] = hydrate(row);
  return out;
}

/** Every recorded value for one cell, newest first. */
export function getFieldHistory(companyId, field) {
  return getDb()
    .prepare(
      `SELECT * FROM company_fields
        WHERE company_id = ? AND field = ?
        ORDER BY extracted_at DESC, id DESC`,
    )
    .all(companyId, field)
    .map(hydrate);
}

export function hydrate(row) {
  return {
    field: row.field,
    value: decode(row.value_json),
    confidence: row.confidence,
    source_url: row.source_url,
    source_type: row.source_type,
    method: row.method,
    evidence: row.evidence,
    needs_review: !!row.needs_review,
    reviewed: !!row.reviewed,
    conflicts: decode(row.conflict_json),
    methodology_version: row.methodology_version,
    extracted_at: row.extracted_at,
    is_current: !!row.is_current,
  };
}

/** The human review queue: low-confidence current fields, worst first. */
export function reviewQueue({ limit = 50, offset = 0, field = null } = {}) {
  return getDb()
    .prepare(
      `SELECT f.*, c.domain, c.canonical_name
         FROM company_fields f
         JOIN companies c ON c.id = f.company_id
        WHERE f.is_current = 1 AND f.needs_review = 1 AND f.reviewed = 0
          AND (? IS NULL OR f.field = ?)
        ORDER BY f.confidence ASC, f.id ASC
        LIMIT ? OFFSET ?`,
    )
    .all(bind(field), bind(field), limit, offset)
    .map((row) => ({ ...hydrate(row), domain: row.domain, company_name: row.canonical_name }));
}

export function reviewQueueSize() {
  return getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM company_fields
        WHERE is_current = 1 AND needs_review = 1 AND reviewed = 0`,
    )
    .get().n;
}

/**
 * Record a human decision. Accepting keeps the machine value but marks it
 * reviewed; correcting replaces it with a human-authored, confidence-1 value
 * that later machine runs will not overwrite.
 */
export function recordReview(companyId, field, { decision, value, reviewer, note, methodologyVersion }) {
  const existing = getField(companyId, field);
  const db = getDb();

  db.prepare(
    `INSERT INTO field_reviews
       (company_id, field, machine_value_json, human_value_json, decision, reviewer,
        note, machine_confidence, methodology_version, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    companyId,
    field,
    encode(existing?.value ?? null),
    encode(decision === 'corrected' ? value : (existing?.value ?? null)),
    decision,
    bind(reviewer),
    bind(note),
    bind(existing?.confidence ?? null),
    bind(methodologyVersion),
    nowIso(),
  );

  if (decision === 'corrected') {
    setField(companyId, field, {
      value,
      confidence: 1,
      sourceType: 'human',
      method: 'human',
      sourceUrl: null,
      evidence: note || 'human review',
      needsReview: false,
      reviewed: true,
      methodologyVersion,
    });
  } else if (decision === 'rejected') {
    setField(companyId, field, {
      value: null,
      confidence: 1,
      sourceType: 'human',
      method: 'human',
      evidence: note || 'rejected in review',
      needsReview: false,
      reviewed: true,
      methodologyVersion,
    });
  } else {
    db.prepare(
      `UPDATE company_fields SET reviewed = 1, needs_review = 0
        WHERE company_id = ? AND field = ? AND is_current = 1`,
    ).run(companyId, field);
  }

  return getField(companyId, field);
}

/** Assemble the flat record most consumers want, plus a provenance sidecar. */
export function buildRecord(company, { includeProvenance = true } = {}) {
  const fields = getFields(company.id);
  const values = {};
  const provenance = {};
  for (const [name, f] of Object.entries(fields)) {
    values[name] = f.value;
    if (includeProvenance) {
      provenance[name] = {
        confidence: f.confidence,
        source_url: f.source_url,
        source_type: f.source_type,
        method: f.method,
        evidence: f.evidence,
        needs_review: f.needs_review,
        reviewed: f.reviewed,
        conflicts: f.conflicts,
        extracted_at: f.extracted_at,
      };
    }
  }
  const record = {
    domain: company.domain,
    ...values,
    needs_secondary_check: Object.values(fields).some((f) => f.needs_review && !f.reviewed),
  };
  return includeProvenance
    ? {
        ...record,
        _meta: {
          company_id: company.id,
          methodology_version: company.methodology_version,
          last_enriched_at: company.last_enriched_at,
          resolution_confidence: company.resolution_confidence,
        },
        _provenance: provenance,
      }
    : record;
}
