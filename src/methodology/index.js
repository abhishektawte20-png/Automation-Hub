import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const METHODOLOGY_DIR = path.resolve(here, '../../methodology');

const cache = new Map();

/**
 * Load a methodology version. Versions are immutable once records reference
 * them: to change the rules, add v2.json rather than editing v1.json, so that
 * `hub backfill` can tell which stored records are out of date.
 */
export function loadMethodology(version = config.quality.methodologyVersion) {
  if (cache.has(version)) return cache.get(version);

  const file = path.join(METHODOLOGY_DIR, `${version}.json`);
  if (!fs.existsSync(file)) {
    throw new Error(
      `Unknown methodology version "${version}". Available: ${listVersions().join(', ') || 'none'}`,
    );
  }
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  validate(parsed, version);
  cache.set(version, parsed);
  return parsed;
}

export function listVersions() {
  if (!fs.existsSync(METHODOLOGY_DIR)) return [];
  return fs
    .readdirSync(METHODOLOGY_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.replace(/\.json$/, ''))
    .sort();
}

function validate(m, version) {
  if (m.version !== version) {
    throw new Error(`methodology/${version}.json declares version "${m.version}"`);
  }
  if (!m.fields || typeof m.fields !== 'object') {
    throw new Error(`methodology/${version}.json has no "fields" object`);
  }
  for (const [name, spec] of Object.entries(m.fields)) {
    if (!spec.type) throw new Error(`field "${name}" is missing a type`);
    if (!Array.isArray(spec.methods) || spec.methods.length === 0) {
      throw new Error(`field "${name}" declares no extraction methods`);
    }
  }
  if (!m.sourceTiers || !m.confidence) {
    throw new Error(`methodology/${version}.json must define sourceTiers and confidence`);
  }
}

/** Fields the LLM is allowed to fill, with their per-field instructions. */
export function llmFields(m) {
  return Object.entries(m.fields)
    .filter(([, spec]) => spec.methods.includes('llm'))
    .map(([name, spec]) => ({ name, ...spec }));
}

export function fieldNames(m) {
  return Object.keys(m.fields);
}

export function fieldSpec(m, name) {
  return m.fields[name] || null;
}

/** Review threshold for a field, falling back to the methodology-wide default. */
export function thresholdFor(m, name) {
  const spec = m.fields[name];
  if (spec && typeof spec.reviewThreshold === 'number') return spec.reviewThreshold;
  if (typeof m.reviewThreshold === 'number') return m.reviewThreshold;
  return config.quality.reviewThreshold;
}

/** Allowed enum values, following an `allowedValuesFrom` pointer if present. */
export function allowedValues(m, name) {
  const spec = m.fields[name];
  if (!spec) return null;
  if (spec.allowedValues) return spec.allowedValues;
  if (spec.allowedValuesFrom) return m.fields[spec.allowedValuesFrom]?.allowedValues ?? null;
  return null;
}

export function tierWeight(m, sourceType) {
  return m.sourceTiers[sourceType]?.weight ?? 0.4;
}

export default loadMethodology;
