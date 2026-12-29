/**
 * Performance, Concurrency, and Indexing Regression Tests.
 *
 * Covers:
 *   - Insight d1bf349b: Monitor constant-query-count batching (no N+1 query storms)
 *   - Insight c977db12: Bounded async verification concurrency, once-per-run migration caching
 *   - Insight d4a4c416 / 51517b80: Real worktree reconciliation in submit/verify & pre-launch trusted command snapshots
 *   - Insight e16ea5c2: Indexed Flow/Policy event filters & chunked (>500) RoutingStore.getActiveRoutesBatch + calibration batching
 */

import { describe, it, expect, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { openDb, migrateDb } from '../src/db/connection.js';
import { migrateHandoffSchema } from '../src/handoff/store/handoff-sql.js';
import { HandoffStore } from '../src/handoff/store/handoff-store.js';
import { QueueStore } from '../src/handoff/queue/queue-store.js';
import { SupervisorStore } from '../src/handoff/supervisor/supervisor-store.js';
import { RoutingStore } from '../src/handoff/routing/routing-store.js';
import { FlowStore } from '../src/handoff/flow/flow-store.js';
import { InterventionStore } from '../src/handoff/intervention/intervention-store.js';
import { PolicyStore } from '../src/handoff/policy/policy-store.js';
import { OutcomeStore } from '../src/handoff/outcome/outcome-store.js';
import { CalibrationStore } from '../src/handoff/calibration/calibration-store.js';
import { PromotionStore } from '../src/handoff/promotion/promotion-store.js';
import { queryOverview } from '../src/monitor/queries/overview-query.js';
import { queryAllLaneHealth } from '../src/monitor/queries/lane-health-query.js';
import { queryQueueList } from '../src/monitor/queries/queue-query.js';
import { queryItemDetail } from '../src/monitor/queries/item-detail-query.js';
import { queryActivity } from '../src/monitor/queries/activity-query.js';
import { deriveAllLaneFitness } from '../src/handoff/calibration/derive-lane-fitness.js';
import { buildCalibrationReport } from '../src/handoff/calibration/build-calibration-report.js';
import { runWithConcurrency, snapshotPacketVerification, verifyWorkerOutputAsync } from '../src/commands/auto.js';
import { runInit } from '../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../src/commands/feature.js';
import { runPacketCreate, runPacketReady } from '../src/commands/packet.js';
import { runClaim, runProgress } from '../src/commands/claim.js';
import { runSubmit } from '../src/commands/submit.js';
import { tempDbPath } from './handoff/helpers.js';

function openAllStores(dbPath: string) {
  const db = openDb(dbPath);
  migrateDb(db);
  migrateHandoffSchema(db);
  const handoffStore = new HandoffStore(db); handoffStore.migrate();
  const queueStore = new QueueStore(db); queueStore.migrate();
  const supervisorStore = new SupervisorStore(db); supervisorStore.migrate();
  const routingStore = new RoutingStore(db); routingStore.migrate();
  const flowStore = new FlowStore(db); flowStore.migrate();
  const interventionStore = new InterventionStore(db); interventionStore.migrate();
  const policyStore = new PolicyStore(db); policyStore.migrate();
  const outcomeStore = new OutcomeStore(db); outcomeStore.migrate();
  const calibrationStore = new CalibrationStore(db); calibrationStore.migrate();
  const promotionStore = new PromotionStore(db); promotionStore.migrate();
  return {
    db, handoffStore, queueStore, supervisorStore, routingStore,
    flowStore, interventionStore, policyStore, outcomeStore,
    calibrationStore, promotionStore,
  };
}

describe('Monitor SQLite Query Storm Elimination (d1bf349b)', () => {
  it('executes constant query counts on 80 seeded items instead of O(N) storms', () => {
    const dbPath = tempDbPath();
    const stores = openAllStores(dbPath);
    try {
      const lanes = ['reviewer', 'approver', 'recovery', 'escalated_review'] as const;
      const now = '2026-03-20T12:00:00Z';
      const later = '2099-12-31T23:59:59Z';

      for (let i = 0; i < 80; i++) {
        const qid = `qi-perf-${i}`;
        stores.queueStore.insertQueueItem({
          queueItemId: qid,
          handoffId: `ho-perf-${i}`,
          packetVersion: 1,
          briefId: `br-perf-${i}`,
          role: i % 2 === 0 ? 'reviewer' : 'approver',
          status: i % 3 === 0 ? 'in_review' : 'pending',
          priorityClass: 'approvable',
          blockerSummary: 'none',
          eligibilitySummary: 'eligible',
          evidenceFingerprint: 'fp',
          createdAt: now,
          updatedAt: now,
        });
        stores.routingStore.insertRoute({
          routeId: `rt-perf-${i}`,
          queueItemId: qid,
          lane: lanes[i % 4]!,
          assignedTarget: null,
          status: 'active',
          reasonCode: 'initial_derivation',
          reason: 'init',
          routedBy: 'sys',
          routedAt: now,
          updatedAt: now,
        });
        if (i % 2 === 0) {
          stores.supervisorStore.insertClaim({
            claimId: `cl-perf-${i}`,
            queueItemId: qid,
            claimedBy: `op-${i % 5}`,
            claimedAt: now,
            status: 'active',
            leaseExpiresAt: later,
            deferredUntil: null,
            escalationTarget: null,
            lastReason: 'claimed',
            updatedAt: now,
          });
          stores.supervisorStore.insertEvent({
            claimId: `cl-perf-${i}`,
            queueItemId: qid,
            kind: 'claimed',
            toStatus: 'active',
            actor: `op-${i % 5}`,
            reason: 'claimed',
            createdAt: now,
          });
        }
      }

      const prepareSpy = vi.spyOn(stores.db, 'prepare');

      // queryOverview should be well under 30 queries (previously >1000 for 80 items!)
      prepareSpy.mockClear();
      const overview = queryOverview(stores);
      expect(overview.lanes).toHaveLength(4);
      expect(prepareSpy.mock.calls.length).toBeLessThan(35);

      // queryQueueList should be ~6-8 queries (previously 8-9 * 80 = 700+ queries!)
      prepareSpy.mockClear();
      const queue = queryQueueList(stores, { limit: 50 });
      expect(queue).toHaveLength(50);
      expect(prepareSpy.mock.calls.length).toBeLessThan(15);

      // queryAllLaneHealth should be constant across all 4 lanes
      prepareSpy.mockClear();
      const laneHealth = queryAllLaneHealth(stores);
      expect(laneHealth).toHaveLength(4);
      expect(prepareSpy.mock.calls.length).toBeLessThan(35);

      // queryItemDetail should not scan all claims in a nested loop
      prepareSpy.mockClear();
      const detail = queryItemDetail(stores, 'qi-perf-0');
      expect(detail).not.toBeNull();
      expect(detail!.supervisor.claimHistory).toHaveLength(1);
      expect(prepareSpy.mock.calls.length).toBeLessThan(25);

      // queryActivity should use single bounded supervisor event query
      prepareSpy.mockClear();
      const activity = queryActivity(stores, { limit: 20 });
      expect(activity.length).toBeGreaterThan(0);
      expect(prepareSpy.mock.calls.length).toBeLessThan(15);
    } finally {
      stores.db.close();
      for (const ext of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + ext)) unlinkSync(dbPath + ext);
      }
    }
  });
});

describe('Outcome & Calibration Indexing and Chunked Batching (e16ea5c2)', () => {
  it('uses composite indexes in EXPLAIN QUERY PLAN and handles >500 chunked route lookups', () => {
    const dbPath = tempDbPath();
    const stores = openAllStores(dbPath);
    try {
      // Verify EXPLAIN QUERY PLAN uses expected indexes
      const flowPlan = stores.db.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM flow_events WHERE queue_item_id = 'qi-1' AND kind = 'overflow_entered' ORDER BY rowid DESC`,
      ).all() as Array<{ detail: string }>;
      expect(flowPlan.some(r => r.detail.includes('idx_flow_events_queue_item'))).toBe(true);

      const policyPlan = stores.db.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM policy_events WHERE kind IN ('activated', 'rolled_back') AND created_at >= '2026-01-01' AND created_at <= '2026-12-31'`,
      ).all() as Array<{ detail: string }>;
      expect(policyPlan.some(r => r.detail.includes('idx_policy_events_kind_created'))).toBe(true);

      const routePlan = stores.db.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM routing_routes WHERE queue_item_id = 'qi-1' AND status = 'active' ORDER BY routed_at DESC`,
      ).all() as Array<{ detail: string }>;
      expect(routePlan.some(r => r.detail.includes('idx_routes_queue_status_routed'))).toBe(true);

      const claimPlan = stores.db.prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM supervisor_claims WHERE status = 'active' AND lease_expires_at <= '2026-03-20T00:00:00Z'`,
      ).all() as Array<{ detail: string }>;
      expect(claimPlan.some(r => r.detail.includes('idx_claims_status_lease'))).toBe(true);

      // Seed 650 routes (>500 chunk boundary) + 650 outcomes
      const now = '2026-03-20T00:00:00Z';
      const closedAt = '2026-03-20T01:00:00Z';
      const lanes = ['reviewer', 'approver', 'recovery', 'escalated_review'] as const;
      const itemIds: string[] = [];

      stores.db.transaction(() => {
        for (let i = 0; i < 650; i++) {
          const qid = `qi-batch-${i}`;
          itemIds.push(qid);
          stores.routingStore.insertRoute({
            routeId: `rt-batch-${i}`,
            queueItemId: qid,
            lane: lanes[i % 4]!,
            assignedTarget: null,
            status: 'active',
            reasonCode: 'initial_derivation',
            reason: 'batch test',
            routedBy: 'sys',
            routedAt: now,
            updatedAt: now,
          });
          stores.outcomeStore.insertOutcome({
            outcomeId: `oc-batch-${i}`,
            queueItemId: qid,
            handoffId: `ho-batch-${i}`,
            packetVersion: 1,
            briefId: `br-batch-${i}`,
            status: 'closed',
            finalAction: 'approve',
            finalStatus: 'approved',
            resolutionTerminal: 'approved',
            resolutionQuality: i % 3 === 0 ? 'churn_heavy' : 'clean',
            policySetId: 'ps-batch',
            policyVersion: 1,
            closedBy: 'op-1',
            openedAt: now,
            closedAt,
            durationMs: 3600000,
            claimCount: i % 3 === 0 ? 3 : 1,
            deferCount: 0,
            rerouteCount: 0,
            escalationCount: 0,
            overflowCount: 0,
            interventionCount: 0,
            recoveryCycleCount: 0,
            claimChurnCount: 0,
            policyChangedDuringLifecycle: false,
          });
        }
      })();

      const batchMap = stores.routingStore.getActiveRoutesBatch(itemIds);
      expect(batchMap.size).toBe(650);
      expect(batchMap.get('qi-batch-0')?.lane).toBe('reviewer');
      expect(batchMap.get('qi-batch-649')?.lane).toBe(lanes[649 % 4]);

      // Verify deriveAllLaneFitness & buildCalibrationReport issue ZERO getActiveRoute calls in loops
      const singleRouteSpy = vi.spyOn(stores.routingStore, 'getActiveRoute');
      const allFitness = deriveAllLaneFitness(stores.outcomeStore, stores.routingStore, 'ps-batch');
      expect(allFitness.reduce((sum, lf) => sum + lf.closedOutcomes, 0)).toBe(650);
      expect(singleRouteSpy).not.toHaveBeenCalled();

      const report = buildCalibrationReport(
        stores.outcomeStore, stores.routingStore, stores.policyStore, stores.calibrationStore,
        { policySetId: 'ps-batch', persist: false },
      );
      expect(report.ok).toBe(true);
      expect(singleRouteSpy).not.toHaveBeenCalled();
    } finally {
      stores.db.close();
      for (const ext of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + ext)) unlinkSync(dbPath + ext);
      }
    }
  });
});

describe('Async Wave Concurrency, Trusted Snapshots & Real Reconciliation (c977db12, d4a4c416, 51517b80)', () => {
  it('runWithConcurrency runs tasks in parallel up to the concurrency bound', async () => {
    let active = 0;
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5, 6];
    const results = await runWithConcurrency(items, 3, async (n) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise(r => setTimeout(r, 25));
      active--;
      return n * 10;
    });

    expect(results).toEqual([10, 20, 30, 40, 50, 60]);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBeLessThanOrEqual(3);
  });

  it('migrateHandoffSchema skips redundant DDL on the same connection', () => {
    const dbPath = tempDbPath();
    const db = openDb(dbPath);
    try {
      migrateHandoffSchema(db);
      const execSpy = vi.spyOn(db, 'exec');
      migrateHandoffSchema(db);
      expect(execSpy).not.toHaveBeenCalled();
    } finally {
      db.close();
      for (const ext of ['', '-wal', '-shm']) {
        if (existsSync(dbPath + ext)) unlinkSync(dbPath + ext);
      }
    }
  });

  it('verifyWorkerOutputAsync uses pre-launch trusted verification snapshot and fails on forbidden/undeclared worktree files', async () => {
    const dir = join(tmpdir(), 'mc-verify-sec-' + randomBytes(4).toString('hex'));
    const dbPath = join(dir, '.multi-claude', 'execution.db');
    const packetId = 'fsec--backend-a';
    const worktreePath = join(dir, '.multi-claude', 'worktrees', packetId);
    const outputDir = join(dir, '.multi-claude', 'workers', packetId);

    try {
      mkdirSync(worktreePath, { recursive: true });
      mkdirSync(outputDir, { recursive: true });

      // Init git repo in worktree
      execSync('git init', { cwd: worktreePath, stdio: 'pipe' });
      execSync('git config user.email "test@test.com"', { cwd: worktreePath, stdio: 'pipe' });
      execSync('git config user.name "test"', { cwd: worktreePath, stdio: 'pipe' });
      mkdirSync(join(worktreePath, 'src'), { recursive: true });
      writeFileSync(join(worktreePath, 'src', 'a.ts'), 'export const a = 1;');
      execSync('git add -A && git commit -m "init"', { cwd: worktreePath, stdio: 'pipe' });

      runInit('org/repo', dbPath);
      runFeatureCreate(dbPath, 'fsec', 'Sec', 'Test', ['ok'], 'org/repo');
      runFeatureApprove(dbPath, 'fsec', 'human');

      // Seed verification profile with safe echo command
      const db = openDb(dbPath);
      db.prepare(`
        INSERT INTO verification_profiles (verification_profile_id, repo_slug, layer, name, rule_profile, steps)
        VALUES ('vp-safe', 'org/repo', 'backend', 'safe', 'builder', ?)
      `).run(JSON.stringify([{ command: 'node -e "process.exit(0)"', required: true, pass_condition: 'exit 0' }]));
      db.close();

      runPacketCreate(dbPath, 'fsec', [{
        packet_id: packetId,
        title: 'A', layer: 'backend', descriptor: 'a', role: 'builder',
        playbook_id: 'bp', goal: 'g',
        allowed_files: ['src/**'],
        forbidden_files: ['src/secret.ts'],
        verification_profile_id: 'vp-safe',
        knowledge_writeback_required: false,
      }]);
      runPacketReady(dbPath, [packetId], 'human');
      runClaim(dbPath, packetId, 'worker-1');
      runProgress(dbPath, packetId, 'worker-1');

      // Capture trusted snapshot BEFORE worker runs
      const snapDb = openDb(dbPath);
      const trustedSnapshot = snapshotPacketVerification(snapDb, packetId);
      snapDb.close();

      // Simulate worker tampering with verification_profiles in DB (injecting a failing/evil command)
      const tamperDb = openDb(dbPath);
      tamperDb.prepare(`UPDATE verification_profiles SET steps = ? WHERE verification_profile_id = 'vp-safe'`)
        .run(JSON.stringify([{ command: 'node -e "process.exit(99)"', required: true, pass_condition: 'exit 0' }]));
      tamperDb.close();

      // Worker writes valid allowed file + matching artifacts.json + writeback.json
      writeFileSync(join(worktreePath, 'src', 'a.ts'), 'export const a = 2;');
      const artifacts = JSON.stringify({
        files_created: [],
        files_modified: ['src/a.ts'],
        files_deleted: [],
        test_files: ['src/a.test.ts'],
      });
      const writeback = JSON.stringify({
        writeback: {
          module: 'src/a',
          change_type: 'modified',
          summary: 'Updated constant a in src/a.ts for security test',
          files_touched: ['src/a.ts'],
          contract_delta: 'none',
          risks: [],
          dependencies_affected: [],
          tests_added: ['src/a.test.ts'],
          docs_required: false,
          architecture_impact: 'None',
          relationship_suggestions: [],
          prose: {
            what_changed: 'Updated a',
            why_changed: 'Test',
            what_to_watch: 'None',
            what_affects_next: 'None',
          },
        },
      });
      writeFileSync(join(outputDir, 'artifacts.json'), artifacts);
      writeFileSync(join(outputDir, 'writeback.json'), writeback);

      // First: sneaky undeclared forbidden file should fail runSubmit when worktreePath is passed
      writeFileSync(join(worktreePath, 'src', 'secret.ts'), 'leaked');
      const blockedSubmit = runSubmit(
        dbPath, packetId, 'worker-1', artifacts, writeback, true, 'done',
        undefined, undefined, undefined, undefined, undefined, worktreePath,
      );
      expect(blockedSubmit.ok).toBe(false);
      if (!blockedSubmit.ok) {
        expect(blockedSubmit.error_code).toBe('FORBIDDEN_FILE_TOUCHED');
      }

      // Remove secret.ts -> submit succeeds
      unlinkSync(join(worktreePath, 'src', 'secret.ts'));
      const okSubmit = runSubmit(
        dbPath, packetId, 'worker-1', artifacts, writeback, true, 'done',
        undefined, undefined, undefined, undefined, undefined, worktreePath,
      );
      expect(okSubmit.ok).toBe(true);

      // Now add secret.ts AFTER submit, before verify -> verifyWorkerOutputAsync must fail no_forbidden_files!
      writeFileSync(join(worktreePath, 'src', 'secret.ts'), 'post-submit tamper');
      const verifyFail = await verifyWorkerOutputAsync(dbPath, packetId, dir, worktreePath, trustedSnapshot);
      expect(verifyFail.ok).toBe(true);
      if (verifyFail.ok) {
        expect(verifyFail.result.verdict).toBe('fail');
      }
      const checksJson = JSON.parse(readFileSync(join(outputDir, 'checks.json'), 'utf-8')) as Record<string, boolean>;
      expect(checksJson['no_forbidden_files']).toBe(false);
      // Confirm trusted snapshot command ran (NOT tampered exit-99 command)
      expect(checksJson['node -e "process.exit(0)"']).toBe(true);
      expect(checksJson['node -e "process.exit(99)"']).toBeUndefined();
    } finally {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});

describe('Monitor Poll Indexes & Bounded Promotion Query (a17cc9e4)', () => {
  it('uses composite indexes with zero TEMP B-TREE sorts across supervisor, promotion, and intervention queries', () => {
    const dbPath = tempDbPath();
    const stores = openAllStores(dbPath);
    try {
      const explain = (sql: string, ...params: unknown[]): string => {
        const rows = stores.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>;
        return rows.map(r => r.detail).join(' | ');
      };

      const svPlan = explain('SELECT * FROM supervisor_events ORDER BY created_at DESC, event_id DESC LIMIT ?', 50);
      expect(svPlan).toContain('idx_supervisor_events_created');
      expect(svPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const promoListPlan = explain('SELECT * FROM promotion_records WHERE 1=1 ORDER BY created_at DESC LIMIT ?', 10);
      expect(promoListPlan).toContain('idx_promotion_created');
      expect(promoListPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const promoEvPlan = explain('SELECT * FROM promotion_events WHERE promotion_id = ? ORDER BY created_at ASC', 'pr-1');
      expect(promoEvPlan).toContain('idx_promotion_events_promo_created');
      expect(promoEvPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const promoRecentPlan = explain('SELECT * FROM promotion_events ORDER BY created_at DESC LIMIT ?', 50);
      expect(promoRecentPlan).toContain('idx_promotion_events_created');
      expect(promoRecentPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const snapPlan = explain('SELECT * FROM intervention_health_snapshots WHERE lane = ? ORDER BY created_at DESC LIMIT 1', 'reviewer');
      expect(snapPlan).toContain('idx_intervention_snapshots_lane_created');
      expect(snapPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    } finally {
      stores.db.close();
      try { unlinkSync(dbPath); } catch { /* ignore */ }
    }
  });

  it('executes <= 5 SQL queries in queryActivity even with 25 promotions and surfaces new events on old promotions', () => {
    const dbPath = tempDbPath();
    const stores = openAllStores(dbPath);
    try {
      for (let i = 0; i < 25; i++) {
        const promoId = `promo-${String(i).padStart(2, '0')}`;
        const createdAt = `2026-03-01T00:${String(i).padStart(2, '0')}:00Z`;
        stores.promotionStore.insertPromotion({
          promotionId: promoId,
          proposalIds: [`adj-${i}`],
          sourceCalibrationReportId: 'cal-1',
          candidatePolicySetId: `pol-cand-${i}`,
          baselinePolicySetId: 'pol-base',
          scope: 'global',
          status: 'draft',
          trialScope: null,
          createdAt,
          trialStartedAt: null,
          trialEndedAt: null,
          decisionAt: null,
          createdBy: 'op',
        });
        stores.promotionStore.insertEvent({
          promotionId: promoId,
          kind: 'created',
          fromStatus: null,
          toStatus: 'draft',
          reason: `created ${i}`,
          actor: 'op',
          detail: null,
          createdAt,
        });
      }

      // Emit a brand-new event on the OLDEST promotion (promo-00)
      stores.promotionStore.insertEvent({
        promotionId: 'promo-00',
        kind: 'promoted',
        fromStatus: 'promotion_eligible',
        toStatus: 'promoted',
        reason: 'late promotion of oldest record',
        actor: 'op',
        detail: null,
        createdAt: '2026-12-29T23:59:59Z',
      });

      const prepareSpy = vi.spyOn(stores.db, 'prepare');
      const events = queryActivity(stores, { limit: 50 });
      expect(prepareSpy.mock.calls.length).toBeLessThanOrEqual(5);
      expect(events[0]?.id).toContain('promo-00');
      expect(events[0]?.detail).toContain('late promotion of oldest record');
      prepareSpy.mockRestore();
    } finally {
      stores.db.close();
      try { unlinkSync(dbPath); } catch { /* ignore */ }
    }
  });
});
