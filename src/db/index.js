import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import config from '../config.js';
import log from '../logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_FILE = path.join(here, 'schema.sql');

let db = null;

export function getDb() {
  if (db) return db;

  const dir = path.dirname(config.dbPath);
  fs.mkdirSync(dir, { recursive: true });

  db = new DatabaseSync(config.dbPath);
  // WAL lets the API read while workers write.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA synchronous = NORMAL');
  return db;
}

export function migrate() {
  const database = getDb();
  const sql = fs.readFileSync(SCHEMA_FILE, 'utf8');
  database.exec(sql);
  log.info('database migrated', { path: config.dbPath });
  return database;
}

export function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

/** Run fn inside a transaction, rolling back on throw. */
export function transaction(fn) {
  const database = getDb();
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(database);
    database.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      database.exec('ROLLBACK');
    } catch {
      /* rollback of an already-closed transaction is not interesting */
    }
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();

/**
 * node:sqlite rejects values that are not null/number/string/bigint/buffer,
 * so booleans and dates are normalised here rather than at every call site.
 */
export function bind(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  return value;
}

export function bindAll(...values) {
  return values.map(bind);
}

export default getDb;
