/**
 * Session Registry — tracks live worker sessions for external stop control
 * and coordinates cross-process CLI stop requests via SQLite.
 *
 * In-process Map maps (runId, packetId) -> WorkerSessionHandle.
 * Cross-process stop requests are persisted in `auto_stop_requests` so
 * separate `multi-claude auto stop` / `stop-session` CLI invocations can
 * abort live workers in an active orchestrator process safely across
 * Linux, macOS, and Windows.
 */

import type Database from 'better-sqlite3';
import type { WorkerSessionHandle } from './types.js';
import { withDb } from '../db/connection.js';
import { generateId, nowISO } from '../lib/ids.js';

interface RegisteredSession {
  handle: WorkerSessionHandle;
  runId: string;
  packetId: string;
  registeredAt: string;
}

const registry = new Map<string, RegisteredSession>();

function key(runId: string, packetId: string): string {
  return `${runId}::${packetId}`;
}

/** Register a live session handle */
export function registerSession(runId: string, handle: WorkerSessionHandle): void {
  registry.set(key(runId, handle.packetId), {
    handle,
    runId,
    packetId: handle.packetId,
    registeredAt: new Date().toISOString(),
  });
}

/** Unregister a session (after completion or cleanup) */
export function unregisterSession(runId: string, packetId: string): void {
  registry.delete(key(runId, packetId));
}

/** Get a live session handle */
export function getSession(runId: string, packetId: string): WorkerSessionHandle | null {
  return registry.get(key(runId, packetId))?.handle ?? null;
}

/** Stop a specific live session */
export function stopSession(runId: string, packetId: string): { stopped: boolean; wasRegistered: boolean } {
  const entry = registry.get(key(runId, packetId));
  if (!entry) {
    return { stopped: false, wasRegistered: false };
  }
  entry.handle.abort();
  return { stopped: true, wasRegistered: true };
}

/** Stop all sessions for a run */
export function stopAllSessions(runId: string): { stoppedCount: number } {
  let count = 0;
  for (const [, entry] of registry) {
    if (entry.runId === runId) {
      entry.handle.abort();
      count++;
    }
  }
  return { stoppedCount: count };
}

/** List all active sessions */
export function listActiveSessions(): Array<{ runId: string; packetId: string; registeredAt: string }> {
  return Array.from(registry.values()).map(s => ({
    runId: s.runId,
    packetId: s.packetId,
    registeredAt: s.registeredAt,
  }));
}

/** Get registry size */
export function registrySize(): number {
  return registry.size;
}

// ─── Cross-Process SQLite Stop Control Plane ────────────────────────

const STOP_REQUESTS_DDL = `
  CREATE TABLE IF NOT EXISTS auto_stop_requests (
    request_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    packet_id TEXT,
    requested_at TEXT NOT NULL,
    acknowledged_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_auto_stop_requests_run
    ON auto_stop_requests(run_id, acknowledged_at);
`;

const initializedStopDbs = new WeakSet<Database.Database>();

export function ensureStopRequestsTable(db: Database.Database): void {
  if (initializedStopDbs.has(db)) return;
  db.exec(STOP_REQUESTS_DDL);
  initializedStopDbs.add(db);
}

/**
 * Persist a cross-process stop request in SQLite for a run (packetId omitted)
 * or a specific worker session (packetId provided).
 */
export function requestCrossProcessStop(
  dbPath: string,
  runId: string,
  packetId?: string,
): string {
  const requestId = generateId('stp');
  withDb(dbPath, (db) => {
    ensureStopRequestsTable(db);
    db.prepare(`
      INSERT INTO auto_stop_requests (request_id, run_id, packet_id, requested_at, acknowledged_at)
      VALUES (?, ?, ?, ?, NULL)
    `).run(requestId, runId, packetId ?? null, nowISO());
  });
  return requestId;
}

/**
 * Check whether a cross-process stop request has been acknowledged by the live orchestrator.
 */
export function isStopRequestAcknowledged(dbPath: string, requestId: string): boolean {
  return withDb(dbPath, (db) => {
    ensureStopRequestsTable(db);
    const row = db.prepare(
      `SELECT acknowledged_at FROM auto_stop_requests WHERE request_id = ?`,
    ).get(requestId) as { acknowledged_at: string | null } | undefined;
    return Boolean(row?.acknowledged_at);
  });
}

// Poll ticks can overlap while a worker is unwinding. Do not deliver the same request twice.
const draining = new Set<string>();

interface StopPollerPreparedStatements {
  selectPending: Database.Statement;
  ackRequest: Database.Statement;
}

const preparedStopStmts = new WeakMap<Database.Database, StopPollerPreparedStatements>();

function getPreparedStopStatements(db: Database.Database): StopPollerPreparedStatements {
  let stmts = preparedStopStmts.get(db);
  if (!stmts) {
    ensureStopRequestsTable(db);
    stmts = {
      selectPending: db.prepare(`
        SELECT request_id, packet_id FROM auto_stop_requests
        WHERE run_id = ? AND acknowledged_at IS NULL
        ORDER BY requested_at ASC
      `),
      ackRequest: db.prepare(
        `UPDATE auto_stop_requests SET acknowledged_at = ? WHERE request_id = ?`,
      ),
    };
    preparedStopStmts.set(db, stmts);
  }
  return stmts;
}

export async function pollStopRequests(
  dbOrPath: string | Database.Database,
  runId: string,
  onRunStop?: () => void,
): Promise<{ acknowledgedCount: number; abortedSessions: number }> {
  let acknowledgedCount = 0;
  let abortedSessions = 0;

  try {
    let pending: Array<{ request_id: string; packet_id: string | null }>;
    if (typeof dbOrPath === 'string') {
      pending = withDb(dbOrPath, db => {
        ensureStopRequestsTable(db);
        return db.prepare(`
          SELECT request_id, packet_id FROM auto_stop_requests
          WHERE run_id = ? AND acknowledged_at IS NULL
          ORDER BY requested_at ASC
        `).all(runId) as Array<{ request_id: string; packet_id: string | null }>;
      });
    } else {
      if (!dbOrPath.open) return { acknowledgedCount: 0, abortedSessions: 0 };
      const stmts = getPreparedStopStatements(dbOrPath);
      pending = stmts.selectPending.all(runId) as Array<{ request_id: string; packet_id: string | null }>;
    }

    await Promise.all(pending.map(async req => {
      if (draining.has(req.request_id)) return;
      const matches = [...registry.values()].filter(entry =>
        entry.runId === runId && (req.packet_id === null || entry.packetId === req.packet_id),
      );
      // The worker row may be visible before its handle is registered.
      // Leave that request pending for the next tick.
      if (!matches.length) return;
      draining.add(req.request_id);
      try {
        if (req.packet_id === null) onRunStop?.();
        for (const { handle } of matches) handle.abort();
        abortedSessions += matches.length;
        await Promise.allSettled(matches.map(({ handle }) => handle.promise));
        const ackedAt = nowISO();
        if (typeof dbOrPath === 'string') {
          withDb(dbOrPath, db => {
            db.prepare('UPDATE auto_stop_requests SET acknowledged_at = ? WHERE request_id = ?')
              .run(ackedAt, req.request_id);
          });
        } else if (dbOrPath.open) {
          getPreparedStopStatements(dbOrPath).ackRequest.run(ackedAt, req.request_id);
        }
        acknowledgedCount++;
      } finally {
        draining.delete(req.request_id);
      }
    }));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[multi-claude session-registry] Failed polling stop requests for '${runId}': ${msg}`);
  }

  return { acknowledgedCount, abortedSessions };
}

/**
 * Start a lightweight background poller for cross-process stop requests.
 * When passed an already-open Database handle, DDL and statement preparation
 * run once instead of reopening SQLite every tick.
 * The timer is unref'd so it never prevents clean Node exit.
 */
export function startStopRequestPoller(
  dbOrPath: string | Database.Database,
  runId: string,
  intervalMs: number = 250,
  onRunStop?: () => void,
): { stop: () => void } {
  if (typeof dbOrPath !== 'string' && dbOrPath.open) {
    getPreparedStopStatements(dbOrPath);
  }
  const timer = setInterval(() => {
    void pollStopRequests(dbOrPath, runId, onRunStop);
  }, intervalMs);
  timer.unref();
  return {
    stop: () => clearInterval(timer),
  };
}

/**
 * Check whether an OS process ID is currently alive (cross-platform Linux/macOS/Windows).
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but we lack permission to signal it
    return code === 'EPERM';
  }
}
