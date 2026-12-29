/**
 * Handoff Spine — SQL migration runner.
 *
 * Loads migration files in order and applies them to the database.
 * Uses CREATE TABLE IF NOT EXISTS so migrations are idempotent.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, 'migrations');

let cachedStatements: string[] | null = null;
const migratedDbs = new WeakSet<Database.Database>();

function loadMigrationStatements(): string[] {
  if (cachedStatements) return cachedStatements;

  const files = readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  const allStatements: string[] = [];
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf-8');
    const statements = sql
      .split(';')
      .map(s => s.trim())
      .filter(s => s.length > 0 && !s.startsWith('--'));
    allStatements.push(...statements);
  }

  cachedStatements = allStatements;
  return allStatements;
}

export function migrateHandoffSchema(db: Database.Database): void {
  if (migratedDbs.has(db)) return;

  const statements = loadMigrationStatements();

  db.transaction(() => {
    for (const stmt of statements) {
      db.exec(stmt + ';');
    }
  })();

  migratedDbs.add(db);
}

export function handoffTableCount(db: Database.Database): number {
  const result = db.prepare(
    `SELECT count(*) as cnt FROM sqlite_master WHERE type='table' AND name LIKE 'handoff_%'`
  ).get() as { cnt: number };
  return result.cnt;
}
