import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_VALID_ROLES } from '../types/roles.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = join(__dirname, 'schema.sql');

export const CURRENT_SCHEMA_VERSION = 2;

let cachedSchemaStatements: string[] | null = null;

function loadSchemaStatements(): string[] {
  if (cachedSchemaStatements) return cachedSchemaStatements;
  const schema = readFileSync(SCHEMA_PATH, 'utf-8');
  cachedSchemaStatements = schema
    .split(';')
    .map(s => s.trim())
    .filter(s => s.length > 0 && !s.startsWith('PRAGMA'));
  return cachedSchemaStatements;
}

export interface OpenDbOptions {
  readonly?: boolean;
}

export function openDb(dbPath: string, opts?: OpenDbOptions): Database.Database {
  const readonly = opts?.readonly === true;
  const db = new Database(dbPath, readonly ? { readonly: true } : undefined);
  if (!readonly) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
  }
  db.pragma('busy_timeout = 5000');
  db.pragma('cache_size = -16000');
  return db;
}

export function withDb<T>(
  dbPath: string,
  fn: (db: Database.Database) => T,
  opts?: OpenDbOptions,
): T {
  const db = openDb(dbPath, opts);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export async function withDbAsync<T>(
  dbPath: string,
  fn: (db: Database.Database) => Promise<T>,
  opts?: OpenDbOptions,
): Promise<T> {
  const db = openDb(dbPath, opts);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

function getPacketsTableSql(db: Database.Database): string | null {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'packets'`)
    .get() as { sql: string | null } | undefined;
  return row?.sql ?? null;
}

/**
 * Returns true if an existing `packets` table has a legacy `CHECK (role IN (...))`
 * constraint that is missing any role from the canonical unified role registry.
 */
export function needsPacketsRoleMigration(db: Database.Database): boolean {
  const sql = getPacketsTableSql(db);
  if (!sql) return false;
  for (const role of ALL_VALID_ROLES) {
    const literal = `'${role.replace(/'/g, "''")}'`;
    if (!sql.includes(literal)) {
      return true;
    }
  }
  return false;
}

/**
 * Safely rebuilds a pre-existing `packets` table whose `role` CHECK constraint
 * predates the unified role registry, preserving all rows, indexes, and foreign keys.
 * Returns true if a migration was performed, false if already up to date.
 */
export function ensurePacketsRoleSchema(db: Database.Database): boolean {
  if (!needsPacketsRoleMigration(db)) return false;

  const statements = loadSchemaStatements();
  const createPacketsStmt = statements.find(s =>
    /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+packets\s*\(/i.test(s),
  );
  if (!createPacketsStmt) {
    throw new Error('Canonical packets table definition not found in schema.sql');
  }
  const createPacketsNewSql = createPacketsStmt.replace(
    /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+packets\s*\(/i,
    'CREATE TABLE packets_new (',
  );
  const packetIndexStmts = statements.filter(s =>
    /CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+\w+\s+ON\s+packets\s*\(/i.test(s),
  );

  // PRAGMA foreign_keys cannot be toggled inside a transaction in SQLite.
  const fkWasOn = db.pragma('foreign_keys', { simple: true }) === 1;
  if (fkWasOn) {
    db.pragma('foreign_keys = OFF');
  }

  try {
    db.transaction(() => {
      db.exec('DROP TABLE IF EXISTS packets_new;');
      db.exec(createPacketsNewSql + ';');

      const oldCols = (db.pragma('table_info(packets)') as Array<{ name: string }>).map(c => c.name);
      const newColSet = new Set(
        (db.pragma('table_info(packets_new)') as Array<{ name: string }>).map(c => c.name),
      );
      const commonCols = oldCols.filter(c => newColSet.has(c));
      if (commonCols.length === 0) {
        throw new Error('Legacy packets table has no columns compatible with current schema');
      }
      const colList = commonCols.map(c => `"${c}"`).join(', ');
      db.exec(`INSERT INTO packets_new (${colList}) SELECT ${colList} FROM packets;`);
      db.exec('DROP TABLE packets;');
      db.exec('ALTER TABLE packets_new RENAME TO packets;');

      for (const idxStmt of packetIndexStmts) {
        db.exec(idxStmt + ';');
      }

      const fkViolations = db.pragma('foreign_key_check') as unknown[];
      if (fkViolations.length > 0) {
        throw new Error(
          `Foreign key check failed after migrating packets table (${fkViolations.length} violation(s))`,
        );
      }
    })();
  } finally {
    if (fkWasOn) {
      db.pragma('foreign_keys = ON');
    }
  }

  if (getSchemaVersion(db) < CURRENT_SCHEMA_VERSION) {
    setSchemaVersion(db, CURRENT_SCHEMA_VERSION);
  }

  return true;
}

/**
 * Ensures `hook_decisions` and its canonical indexes exist using the single
 * source-of-truth DDL from `src/db/schema.sql`.
 */
export function ensureHookDecisionsSchema(db: Database.Database): void {
  const hookStmts = loadSchemaStatements().filter(s => /\bhook_decisions\b/i.test(s));
  db.transaction(() => {
    for (const stmt of hookStmts) {
      db.exec(stmt + ';');
    }
  })();
}

export function migrateDb(db: Database.Database): void {
  const statements = loadSchemaStatements();

  db.transaction(() => {
    for (const stmt of statements) {
      db.exec(stmt + ';');
    }
  })();

  ensurePacketsRoleSchema(db);

  if (getSchemaVersion(db) < CURRENT_SCHEMA_VERSION) {
    setSchemaVersion(db, CURRENT_SCHEMA_VERSION);
  }
}

export function getSchemaVersion(db: Database.Database): number {
  const result = db.pragma('user_version', { simple: true });
  return typeof result === 'number' ? result : 0;
}

export function setSchemaVersion(db: Database.Database, version: number): void {
  db.pragma(`user_version = ${version}`);
}

export function healthCheck(db: Database.Database): { tables: number; walMode: boolean } {
  const tables = db.prepare(
    `SELECT count(*) as cnt FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`
  ).get() as { cnt: number };

  const walMode = db.pragma('journal_mode', { simple: true }) === 'wal';

  return { tables: tables.cnt, walMode };
}
