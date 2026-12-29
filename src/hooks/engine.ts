import type Database from 'better-sqlite3';
import type { HookEventPayload, HookDecision, HookDecisionLog } from '../types/actions.js';
import type { PolicyMode } from './policy.js';
import { evaluateConditions } from './conditions.js';
import { evaluatePolicy } from './policy.js';
import { openDb } from '../db/connection.js';
import { generateId, nowISO } from '../lib/ids.js';

/** Re-export for backward compatibility */
export type { HookDecisionLog } from '../types/actions.js';

const HOOK_DECISIONS_FALLBACK_DDL = `
  CREATE TABLE IF NOT EXISTS hook_decisions (
    id TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    event TEXT NOT NULL,
    event_entity_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    conditions_json TEXT NOT NULL,
    rule_matched TEXT,
    action TEXT,
    packets_json TEXT NOT NULL DEFAULT '[]',
    mode TEXT NOT NULL,
    operator_decision TEXT NOT NULL DEFAULT 'pending',
    executed INTEGER NOT NULL DEFAULT 0,
    reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_hook_decisions_timestamp ON hook_decisions(timestamp DESC);
  CREATE INDEX IF NOT EXISTS idx_hook_decisions_feature ON hook_decisions(feature_id);
`;

interface HookDecisionRow {
  id: string;
  timestamp: string;
  event: string;
  event_entity_id: string;
  feature_id: string;
  conditions_json: string;
  rule_matched: string | null;
  action: string | null;
  packets_json: string;
  mode: string;
  operator_decision: string;
  executed: number;
  reason: string | null;
}

function rowToDecisionLog(row: HookDecisionRow): HookDecisionLog {
  return {
    id: row.id,
    timestamp: row.timestamp,
    event: row.event,
    eventEntityId: row.event_entity_id,
    featureId: row.feature_id,
    conditionsJson: row.conditions_json,
    ruleMatched: row.rule_matched ?? null,
    action: row.action ?? null,
    packetsJson: row.packets_json,
    mode: row.mode as HookDecisionLog['mode'],
    operatorDecision: row.operator_decision as HookDecisionLog['operatorDecision'],
    executed: row.executed === 1,
    reason: row.reason ?? null,
  };
}

const initializedHookDbs = new WeakSet<Database.Database>();

function ensureHookDecisionsTable(db: Database.Database): void {
  if (initializedHookDbs.has(db)) return;
  const exists = db.prepare(
    `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'hook_decisions'`,
  ).get();
  if (!exists) {
    db.exec(HOOK_DECISIONS_FALLBACK_DDL);
  }
  initializedHookDbs.add(db);
}

/** Process a hook event through the policy engine */
export function processHookEvent(
  dbPath: string,
  event: HookEventPayload,
  mode: PolicyMode = 'advisory',
): { decision: HookDecision | null; log: HookDecisionLog } {
  // 1. Evaluate conditions
  const conditions = evaluateConditions(
    dbPath,
    event.featureId,
    event.event === 'packet.failed' ? event.entityId : undefined,
  );

  // 2. Run policy rules
  const result = evaluatePolicy(event, conditions, mode);

  // 3. Build decision log
  const log: HookDecisionLog = {
    id: generateId('hook'),
    timestamp: nowISO(),
    event: event.event,
    eventEntityId: event.entityId,
    featureId: event.featureId,
    conditionsJson: JSON.stringify(conditions),
    ruleMatched: result?.rule.id ?? null,
    action: result?.decision.action ?? null,
    packetsJson: JSON.stringify(result?.decision.packets ?? []),
    mode,
    operatorDecision: mode === 'autonomous' && result?.rule.mode === 'autonomous' ? 'auto' : 'pending',
    executed: false,
    reason: result?.decision.reason ?? null,
  };

  // 4. Persist decision log
  try {
    const db = openDb(dbPath);
    try {
      ensureHookDecisionsTable(db);

      db.prepare(`
        INSERT INTO hook_decisions (id, timestamp, event, event_entity_id, feature_id, conditions_json, rule_matched, action, packets_json, mode, operator_decision, executed, reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        log.id, log.timestamp, log.event, log.eventEntityId, log.featureId,
        log.conditionsJson, log.ruleMatched, log.action, log.packetsJson,
        log.mode, log.operatorDecision, log.executed ? 1 : 0, log.reason,
      );
    } finally {
      db.close();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[multi-claude hooks] Failed to persist decision '${log.id}' in '${dbPath}': ${msg}`);
  }

  return { decision: result?.decision ?? null, log };
}

/** Emit a hook event — convenience wrapper */
export function emitHookEvent(
  dbPath: string,
  event: HookEventPayload['event'],
  entityType: HookEventPayload['entityType'],
  entityId: string,
  featureId: string,
  mode: PolicyMode = 'advisory',
  metadata?: Record<string, unknown>,
): { decision: HookDecision | null; log: HookDecisionLog } {
  const payload: HookEventPayload = {
    event,
    entityType,
    entityId,
    featureId,
    timestamp: nowISO(),
    metadata,
  };
  return processHookEvent(dbPath, payload, mode);
}

/** Get recent hook decisions for display */
export function getRecentDecisions(dbPath: string, limit: number = 20): HookDecisionLog[] {
  try {
    const db = openDb(dbPath);
    try {
      ensureHookDecisionsTable(db);

      const rows = db.prepare(`
        SELECT * FROM hook_decisions ORDER BY timestamp DESC LIMIT ?
      `).all(limit) as HookDecisionRow[];
      return rows.map(rowToDecisionLog);
    } finally {
      db.close();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[multi-claude hooks] Failed to read recent decisions from '${dbPath}': ${msg}`);
    return [];
  }
}

/** Mark a decision as confirmed/rejected by operator */
export function resolveDecision(dbPath: string, decisionId: string, resolution: 'confirmed' | 'rejected'): boolean {
  try {
    const db = openDb(dbPath);
    try {
      ensureHookDecisionsTable(db);
      const res = db.prepare(`UPDATE hook_decisions SET operator_decision = ?, executed = ? WHERE id = ?`)
        .run(resolution, resolution === 'confirmed' ? 1 : 0, decisionId);
      return res.changes > 0;
    } finally {
      db.close();
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[multi-claude hooks] Failed to resolve decision '${decisionId}' in '${dbPath}': ${msg}`);
    return false;
  }
}
