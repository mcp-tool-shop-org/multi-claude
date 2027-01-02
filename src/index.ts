/**
 * @mcptoolshop/multi-claude — Public library entrypoint.
 */

export {
  openDb,
  withDb,
  withDbAsync,
  migrateDb,
  CURRENT_SCHEMA_VERSION,
  needsPacketsRoleMigration,
  ensurePacketsRoleSchema,
  ensureHookDecisionsSchema,
  getSchemaVersion,
  setSchemaVersion,
  healthCheck,
} from './db/connection.js';
export { migrateAllSchemas, migrateHandoffSubsystems, type MigrationSummary } from './db/migrate-all.js';
export { mcfError, ERR } from './lib/errors.js';
export {
  parseJson,
  parseJsonSafe,
  parseJsonOrDefault,
  isPlainObject,
  isStringArray,
  isStringRecord,
  isBooleanRecord,
  isArrayOf,
  isNullable,
} from './lib/json-parse.js';
export {
  validateArtifactManifest,
  validateWriteback,
  type ArtifactManifest,
  type WritebackPayload,
} from './schema/submission.js';
export {
  validateBaseCommitRef,
  isIgnoredBuildArtifact,
  getActualDiff,
  getActualDiffAsync,
  reconcileOutput,
  reconcileOutputAsync,
  type ActualDiff,
  type ReconciliationResult,
} from './runtime/reconcile.js';
export { monitorCommand } from './monitor/monitor-command.js';
export { startMonitorServer, DEFAULT_MONITOR_HOST, type MonitorServerOptions } from './monitor/server.js';
export { HandoffStore, migrateHandoffSchema } from './handoff/index.js';
