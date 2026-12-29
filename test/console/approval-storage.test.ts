import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { runInit } from '../../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../../src/commands/feature.js';
import { runPacketCreate, runPacketReady } from '../../src/commands/packet.js';
import { runApprove } from '../../src/commands/approve.js';
import { openDb } from '../../src/db/connection.js';
import {
  ensureApprovalTable,
  getApprovalHistory,
  getLatestApproval,
  invalidateApproval,
  recordApproval,
} from '../../src/console/approval-store.js';
import {
  checkApprovalStatus,
  executeApprove,
  executeReject,
} from '../../src/console/approval-executor.js';
import { queryAuditTrail } from '../../src/console/audit-trail.js';
import {
  approvalSubcommand,
  approveSubcommand,
  promoteCheckSubcommand,
  rejectSubcommand,
} from '../../src/commands/console-approval.js';

function createCleanRunDb(): { dir: string; dbPath: string; runId: string } {
  const dir = join(tmpdir(), `mc-approval-test-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, '.multi-claude', 'execution.db');
  runInit('org/repo', dbPath);
  runFeatureCreate(dbPath, 'feat-1', 'Feature 1', 'Objective', ['Done'], 'org/repo');
  runFeatureApprove(dbPath, 'feat-1', 'mike');
  runPacketCreate(dbPath, 'feat-1', [{
    packet_id: 'feat-1--be-a',
    title: 'Backend A',
    layer: 'backend',
    descriptor: 'a',
    role: 'builder',
    playbook_id: 'bp',
    goal: 'Build A',
    allowed_files: ['src/a.ts'],
    verification_profile_id: 'vp',
  }]);
  runPacketReady(dbPath, ['feat-1--be-a'], 'mike');
  runApprove(dbPath, 'feature', 'feat-1', 'merge_approval', 'approved', 'mike');

  const runId = 'run-clean-001';
  const now = '2026-12-29T12:00:00Z';
  const db = openDb(dbPath);
  try {
    db.prepare(`UPDATE packets SET status = 'merged', updated_at = ? WHERE packet_id = 'feat-1--be-a'`).run(now);
    db.prepare(`UPDATE features SET status = 'complete', updated_at = ? WHERE feature_id = 'feat-1'`).run(now);
    db.prepare(`
      INSERT INTO approvals (approval_id, scope_type, scope_id, approval_type, decision, actor, created_at)
      VALUES
        ('apv-graph', 'packet_graph', 'feat-1', 'packet_graph_approval', 'approved', 'mike', ?),
        ('apv-pkt', 'packet', 'feat-1--be-a', 'merge_approval', 'approved', 'mike', ?),
        ('apv-int', 'integration_run', 'feat-1', 'merge_approval', 'approved', 'mike', ?)
    `).run(now, now, now);
    db.prepare(`
      INSERT INTO auto_runs (run_id, feature_id, status, started_at, completed_at, current_wave, total_waves, config_json)
      VALUES (?, 'feat-1', 'complete', ?, ?, 1, 1, '{}')
    `).run(runId, now, now);
    db.prepare(`
      INSERT INTO auto_run_workers (worker_id, run_id, packet_id, wave, status, started_at, completed_at, attempt_number)
      VALUES ('wkr-1', ?, 'feat-1--be-a', 1, 'completed', ?, ?, 1)
    `).run(runId, now, now);
  } finally {
    db.close();
  }

  return { dir, dbPath, runId };
}

describe('Approval Storage, Executor Atomicity & CLI (cb837208)', () => {
  let dir: string;
  let dbPath: string;
  let runId: string;

  beforeEach(() => {
    const setup = createCleanRunDb();
    dir = setup.dir;
    dbPath = setup.dbPath;
    runId = setup.runId;
  });

  afterEach(() => {
    process.exitCode = undefined;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores, queries, lists history, and invalidates approval records in approval-store', () => {
    ensureApprovalTable(dbPath);
    expect(getLatestApproval(dbPath, runId)).toBeNull();

    const binding = {
      runId,
      handoffFingerprint: 'fp-123',
      outcomeStatus: 'clean_success' as const,
      verdict: 'review_ready' as const,
      resolvedCount: 1,
      failedCount: 0,
      unresolvedCount: 0,
      boundAt: '2026-12-29T12:05:00Z',
    };

    const first = recordApproval(dbPath, {
      runId,
      status: 'approved',
      approver: 'alice',
      reason: 'looks good',
      binding,
    });
    expect(first.status).toBe('approved');

    const latest = getLatestApproval(dbPath, runId);
    expect(latest?.id).toBe(first.id);
    expect(latest?.binding.handoffFingerprint).toBe('fp-123');

    invalidateApproval(dbPath, first.id, 'state drifted');
    const afterInv = getLatestApproval(dbPath, runId);
    expect(afterInv?.status).toBe('invalidated');
    expect(afterInv?.invalidationReason).toBe('state drifted');

    const history = getApprovalHistory(dbPath, runId, 10);
    expect(history).toHaveLength(1);
  });

  it('approves eligible run atomically with audit trail and checks status/invalidation', () => {
    const res = executeApprove({
      dbPath,
      runId,
      approver: 'reviewer-1',
      reason: 'verified green',
    });
    expect(res.decision).toBe('approved');
    expect(res.approval).not.toBeNull();
    expect(res.approval?.approver).toBe('reviewer-1');

    const audits = queryAuditTrail(dbPath, { action: 'approve_promotion', targetId: runId });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.success).toBe(true);

    const status = checkApprovalStatus(dbPath, runId);
    expect(status).not.toBeNull();
    expect(status?.latestApproval?.status).toBe('approved');
    expect(status?.invalidation?.valid).toBe(true);

    // Mutate run state so binding becomes stale -> auto-invalidates on next status check
    const db = openDb(dbPath);
    try {
      db.prepare(`UPDATE auto_runs SET status = 'failed', last_error = 'late failure' WHERE run_id = ?`).run(runId);
    } finally {
      db.close();
    }
    const staleStatus = checkApprovalStatus(dbPath, runId);
    expect(staleStatus?.invalidation?.valid).toBe(false);
    expect(staleStatus?.latestApproval?.status).toBe('invalidated');
  });

  it('refuses approval when no run exists or run is ineligible', () => {
    const missing = executeApprove({
      dbPath,
      runId: 'run-does-not-exist',
      approver: 'reviewer-1',
      reason: 'test',
    });
    expect(missing.decision).toBe('refused');
    expect(missing.approval).toBeNull();

    // Mark run failed -> ineligible
    const db = openDb(dbPath);
    try {
      db.prepare(`UPDATE auto_runs SET status = 'failed', last_error = 'boom' WHERE run_id = ?`).run(runId);
    } finally {
      db.close();
    }
    const refused = executeApprove({
      dbPath,
      runId,
      approver: 'reviewer-1',
      reason: 'try anyway',
    });
    expect(refused.decision).toBe('refused');
    expect(refused.approval).toBeNull();
    const audits = queryAuditTrail(dbPath, { action: 'approve_promotion', targetId: runId });
    expect(audits[0]?.afterState).toBe('refused');
    expect(audits[0]?.success).toBe(false);
  });

  it('rolls back approval row if audit write fails inside the transaction (zero orphaned rows)', () => {
    // Install a failing trigger on operator_audit_log to simulate mid-transaction audit error
    const db = openDb(dbPath);
    try {
      ensureApprovalTable(dbPath);
      db.exec(`
        CREATE TABLE IF NOT EXISTS operator_audit_log (
          id TEXT PRIMARY KEY,
          timestamp TEXT NOT NULL,
          actor TEXT NOT NULL,
          action TEXT NOT NULL,
          target_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          before_state TEXT NOT NULL,
          after_state TEXT NOT NULL,
          reason TEXT NOT NULL,
          command TEXT NOT NULL,
          success INTEGER NOT NULL DEFAULT 1,
          error TEXT
        );
        CREATE TRIGGER fail_audit_insert BEFORE INSERT ON operator_audit_log
        BEGIN
          SELECT RAISE(ABORT, 'simulated audit failure');
        END;
      `);
    } finally {
      db.close();
    }

    expect(() =>
      executeApprove({
        dbPath,
        runId,
        approver: 'reviewer-1',
        reason: 'should rollback',
      }),
    ).toThrow(/simulated audit failure/);

    // Verify ZERO orphaned rows in run_approvals
    expect(getLatestApproval(dbPath, runId)).toBeNull();

    expect(() =>
      executeReject({
        dbPath,
        runId,
        approver: 'reviewer-1',
        reason: 'should also rollback',
      }),
    ).toThrow(/simulated audit failure/);

    expect(getLatestApproval(dbPath, runId)).toBeNull();
  });

  it('logs unexpected spine errors instead of silently swallowing them', () => {
    // Create a broken view named handoff_packets so spine resolution throws a DB error
    const db = openDb(dbPath);
    try {
      db.exec(`CREATE VIEW handoff_packets AS SELECT 1 AS bad_col`);
    } finally {
      db.close();
    }

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = executeReject({
        dbPath,
        runId,
        approver: 'reviewer-1',
        reason: 'needs work',
      });
      expect(res?.decision).toBe('rejected');
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Unexpected spine resolution error'));
    } finally {
      errSpy.mockRestore();
    }
  });

  it('exercises promote-check, approve, reject, and approval CLI subcommands', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      await promoteCheckSubcommand().parseAsync(['--run', runId, '--db-path', dbPath, '--json'], { from: 'user' });
      expect(JSON.parse(logs.at(-1)!).runId).toBe(runId);

      await approveSubcommand().parseAsync(
        ['--run', runId, '--db-path', dbPath, '--approver', 'cli-op', '--reason', 'ship it', '--json'],
        { from: 'user' },
      );
      expect(JSON.parse(logs.at(-1)!).decision).toBe('approved');
      expect(process.exitCode).toBeUndefined();

      await approvalSubcommand().parseAsync(['--run', runId, '--db-path', dbPath, '--json'], { from: 'user' });
      expect(JSON.parse(logs.at(-1)!).latestApproval.status).toBe('approved');

      await rejectSubcommand().parseAsync(
        ['--run', runId, '--db-path', dbPath, '--approver', 'cli-op', '--reason', 'hold', '--json'],
        { from: 'user' },
      );
      expect(JSON.parse(logs.at(-1)!).decision).toBe('rejected');

      // Missing run sets exitCode = 1
      await approvalSubcommand().parseAsync(['--run', 'run-missing', '--db-path', dbPath, '--json'], { from: 'user' });
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});
