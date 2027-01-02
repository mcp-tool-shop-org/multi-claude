/**
 * Unified SQLite schema migration runner across core execution DB
 * and all Handoff Spine / Control Plane subsystems.
 */

import type Database from 'better-sqlite3';
import { migrateDb, CURRENT_SCHEMA_VERSION, getSchemaVersion } from './connection.js';
import { migrateHandoffSchema } from '../handoff/store/handoff-sql.js';
import { migrateQueueSchema } from '../handoff/queue/queue-sql.js';
import { migrateSupervisorSchema } from '../handoff/supervisor/supervisor-sql.js';
import { migrateRoutingSchema } from '../handoff/routing/routing-sql.js';
import { migrateFlowSchema } from '../handoff/flow/flow-sql.js';
import { migrateInterventionSchema } from '../handoff/intervention/intervention-sql.js';
import { migratePolicySchema } from '../handoff/policy/policy-sql.js';
import { migrateOutcomeSchema } from '../handoff/outcome/outcome-sql.js';
import { migrateCalibrationSchema } from '../handoff/calibration/calibration-sql.js';
import { migratePromotionSchema } from '../handoff/promotion/promotion-sql.js';

export interface MigrationSummary {
  schemaVersion: number;
  subsystems: string[];
}

const HANDOFF_SUBSYSTEM_MIGRATORS: ReadonlyArray<readonly [string, (db: Database.Database) => void]> = [
  ['handoff', migrateHandoffSchema],
  ['queue', migrateQueueSchema],
  ['supervisor', migrateSupervisorSchema],
  ['routing', migrateRoutingSchema],
  ['flow', migrateFlowSchema],
  ['intervention', migrateInterventionSchema],
  ['policy', migratePolicySchema],
  ['outcome', migrateOutcomeSchema],
  ['calibration', migrateCalibrationSchema],
  ['promotion', migratePromotionSchema],
];

/**
 * Run all Handoff Spine + Control Plane subsystem schema migrations in dependency order.
 */
export function migrateHandoffSubsystems(db: Database.Database): string[] {
  const applied: string[] = [];
  for (const [name, migrate] of HANDOFF_SUBSYSTEM_MIGRATORS) {
    migrate(db);
    applied.push(name);
  }
  return applied;
}

/**
 * Run every Multi-Claude SQLite schema migration (core execution DB + all handoff subsystems)
 * through a single idempotent, versioned entrypoint.
 */
export function migrateAllSchemas(db: Database.Database): MigrationSummary {
  migrateDb(db);
  const handoffSubsystems = migrateHandoffSubsystems(db);
  return {
    schemaVersion: Math.max(getSchemaVersion(db), CURRENT_SCHEMA_VERSION),
    subsystems: ['core', ...handoffSubsystems],
  };
}
