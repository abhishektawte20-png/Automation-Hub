import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Every test file gets its own throwaway database, chosen before any module
 * reads config. Tests must never touch a real data directory.
 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 'test.db');
process.env.DISABLE_LLM = '1';
process.env.LOG_LEVEL = 'silent';
process.env.RESPECT_ROBOTS = '0';
process.env.HOST_RATE_LIMIT_MS = '0';

export const TEST_DIR = dir;

export async function freshDb() {
  const { migrate } = await import('../src/db/index.js');
  return migrate();
}

export function cleanup() {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* the OS will collect the temp dir eventually */
  }
}
