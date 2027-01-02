import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { openDb, migrateDb } from '../src/db/connection.js';
import { evaluateConditions } from '../src/hooks/conditions.js';
import { ensureHookDecisionsTable, getRecentDecisions } from '../src/hooks/engine.js';
import { queryHookFeed } from '../src/console/hook-feed.js';
import { runApprove } from '../src/commands/approve.js';
import { runClaim, runProgress, endAttempt } from '../src/commands/claim.js';
import { runSubmit } from '../src/commands/submit.js';
import { runVerify } from '../src/commands/verify.js';
import { runPromote } from '../src/commands/promote.js';
import { runIntegrate } from '../src/commands/integrate.js';
import { executeAction } from '../src/console/action-executor.js';
import { consoleCommand } from '../src/commands/console.js';
import { exportSubcommand } from '../src/commands/console-export.js';
import {
  pollStopRequests,
  registerSession,
  requestCrossProcessStop,
  startStopRequestPoller,
  unregisterSession,
} from '../src/runtime/session-registry.js';
import { HandoffStore } from '../src/handoff/store/handoff-store.js';
import { createHandoff } from '../src/handoff/api/create-handoff.js';
import { QueueStore } from '../src/handoff/queue/queue-store.js';
import { SupervisorStore } from '../src/handoff/supervisor/supervisor-store.js';
import { RoutingStore } from '../src/handoff/routing/routing-store.js';
import { FlowStore } from '../src/handoff/flow/flow-store.js';
import { PolicyStore } from '../src/handoff/policy/policy-store.js';
import { DEFAULT_POLICY_CONTENT } from '../src/handoff/policy/types.js';
import { createPolicySet, activatePolicy, rollbackPolicy } from '../src/handoff/policy/policy-actions.js';
import {
  claimQueueItem,
  releaseClaim,
  deferClaim,
  sweepExpiredLeases,
  interruptStaleClaims,
} from '../src/handoff/supervisor/supervisor-actions.js';
import {
  createInitialRoute,
  interruptStaleRoutes,
  resurfaceDeferredRoutes,
} from '../src/handoff/routing/routing-actions.js';
import {
  enterOverflow,
  resurfaceOverflow,
  recordStarvation,
  reconcileLaneCounts,
} from '../src/handoff/flow/flow-actions.js';
import { propagateStaleness, propagateInvalidation } from '../src/handoff/queue/queue-actions.js';
import { handoffAssignCommand } from '../src/handoff/cli/handoff-assign.js';
import { handoffClaimCommand } from '../src/handoff/cli/handoff-claim.js';
import { handoffPolicyShowCommand } from '../src/handoff/cli/handoff-policy.js';
import { handoffPromotionShowCommand } from '../src/handoff/cli/handoff-promote.js';
import { executeDecision } from '../src/monitor/commands/decide-item.js';
import { deriveDecisionBrief } from '../src/handoff/decision/derive-decision-brief.js';
import { deriveQueueItem } from '../src/handoff/queue/derive-queue-item.js';
import type { HandoffId } from '../src/handoff/schema/packet.js';

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = join(tmpdir(), 'mc-gg6-' + randomBytes(5).toString('hex'));
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return join(dir, 'execution.db');
}

function seedFeatureAndPackets(dbPath: string, opts?: { packetCount?: number; withDocs?: boolean }): void {
  const db = openDb(dbPath);
  try {
    migrateDb(db);
    db.prepare(`
      INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
      VALUES ('feat-1', 'org/repo', 'Feature 1', 'Test lifecycle', 'proposed', 'main', '[]', 'tester')
    `).run();
    db.prepare(`
      INSERT INTO verification_profiles (verification_profile_id, repo_slug, layer, name, rule_profile, steps)
      VALUES ('vp-1', 'org/repo', 'backend', 'Default', 'builder', '[]')
    `).run();

    const count = opts?.packetCount ?? 2;
    for (let i = 1; i <= count; i++) {
      db.prepare(`
        INSERT INTO packets (
          packet_id, feature_id, title, layer, descriptor, role, playbook_id,
          status, goal, allowed_files, forbidden_files, verification_profile_id,
          knowledge_writeback_required, created_by
        ) VALUES (?, 'feat-1', ?, 'backend', ?, 'builder', 'bp', 'ready', 'goal', '["src/**","test/**"]', '["secrets/**"]', 'vp-1', 1, 'tester')
      `).run(`feat-1--be-${i}`, `Packet ${i}`, `be-${i}`);
    }

    if (opts?.withDocs) {
      db.prepare(`
        INSERT INTO packets (
          packet_id, feature_id, title, layer, descriptor, role, playbook_id,
          status, goal, allowed_files, forbidden_files, verification_profile_id,
          knowledge_writeback_required, created_by
        ) VALUES ('feat-1--docs-1', 'feat-1', 'Docs 1', 'docs', 'docs-1', 'docs', 'bp', 'ready', 'docs', '["docs/**"]', '[]', 'vp-1', 0, 'tester')
      `).run();
    }
  } finally {
    db.close();
  }
}

afterEach(() => {
  process.exitCode = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('GG6 hardening: hooks, DDL, claims, transactions, sweeps, and CLI cleanup', () => {
  it('creates hook_decisions with both indexes via shared ensureHookDecisionsTable in hook-feed', () => {
    const dbPath = makeTempDb();
    // Fresh DB without running migrateDb — queryHookFeed must create table AND both indexes
    const feed = queryHookFeed(dbPath, 'feat-none');
    expect(feed.events).toEqual([]);

    const db = openDb(dbPath);
    try {
      ensureHookDecisionsTable(db);
      const indexes = db.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'hook_decisions'`,
      ).all() as Array<{ name: string }>;
      const names = indexes.map(r => r.name);
      expect(names).toContain('idx_hook_decisions_timestamp');
      expect(names).toContain('idx_hook_decisions_feature');
    } finally {
      db.close();
    }
  });

  it('emits lifecycle hook events from approve, claim, submit failure, verify, and integrate', () => {
    const dbPath = makeTempDb();
    seedFeatureAndPackets(dbPath, { packetCount: 2, withDocs: true });

    // 1. approve -> feature.approved + approval.recorded
    const appRes = runApprove(dbPath, 'feature', 'feat-1', 'feature_approval', 'approved', 'human');
    expect(appRes.ok).toBe(true);

    // 2. claim -> packet.claimed
    const clm1 = runClaim(dbPath, 'feat-1--be-1', 'builder-1');
    expect(clm1.ok).toBe(true);
    expect(runProgress(dbPath, 'feat-1--be-1', 'builder-1').ok).toBe(true);

    const validWriteback = JSON.stringify({
      writeback: {
        module: 'src/a',
        change_type: 'added',
        summary: 'Implemented module a',
        files_touched: ['src/a.ts'],
        contract_delta: 'none',
        risks: [],
        dependencies_affected: [],
        tests_added: ['test/a.test.ts'],
        docs_required: false,
        architecture_impact: 'None',
        relationship_suggestions: [],
        prose: {
          what_changed: 'Added src/a.ts',
          why_changed: 'Implement packet 1',
          what_to_watch: 'None',
          what_affects_next: 'Packet 2',
        },
      },
    });

    // 3. submit failure (scope violation) -> packet.failed
    const badSubmit = runSubmit(
      dbPath,
      'feat-1--be-1',
      'builder-1',
      JSON.stringify({ files_created: ['secrets/key.txt'], files_modified: [], files_deleted: [], test_files: ['test/a.test.ts'] }),
      validWriteback,
      true,
      'bad',
    );
    expect(badSubmit.ok).toBe(false);

    // 4. valid submit + verify pass -> packet.verified
    const okSubmit = runSubmit(
      dbPath,
      'feat-1--be-1',
      'builder-1',
      JSON.stringify({ files_created: ['src/a.ts'], files_modified: [], files_deleted: [], test_files: ['test/a.test.ts'] }),
      validWriteback,
      true,
      'ok',
    );
    expect(okSubmit.ok).toBe(true);

    const verPass = runVerify(dbPath, 'feat-1--be-1', 'verifier-1', 'verifier-checklist', JSON.stringify({ tests: true }), 'pass', 'ok');
    expect(verPass.ok).toBe(true);

    // Promote + merge approval + integrate packet 1 while packet 2 stays ready -> wave.claimable
    const subId = okSubmit.ok ? okSubmit.result.submission_id : '';
    expect(runPromote(dbPath, 'feat-1--be-1', subId, 'knowledge-1', 'promoted').ok).toBe(true);
    expect(runApprove(dbPath, 'feature', 'feat-1', 'merge_approval', 'approved', 'human').ok).toBe(true);

    // Move feature to in_progress and mark remaining packets verified to test integration.ready + integrate
    const db = openDb(dbPath);
    try {
      db.prepare(`UPDATE features SET status = 'in_progress' WHERE feature_id = 'feat-1'`).run();
      db.prepare(`UPDATE packets SET status = 'verified' WHERE packet_id IN ('feat-1--be-2', 'feat-1--docs-1')`).run();
      // Mark docs & be-1 verified to verify evaluateConditions docsPackets detection
    } finally {
      db.close();
    }

    // Check evaluateConditions detects docsPackets + verifierAnalysisRun
    const db2 = openDb(dbPath);
    try {
      db2.prepare(`UPDATE packets SET status = 'ready' WHERE packet_id = 'feat-1--docs-1'`).run();
      db2.prepare(`
        INSERT INTO packets (
          packet_id, feature_id, title, layer, descriptor, role, playbook_id,
          status, goal, allowed_files, forbidden_files, verification_profile_id,
          knowledge_writeback_required, created_by
        ) VALUES ('feat-1--be-3', 'feat-1', 'Packet 3', 'backend', 'be-3', 'builder', 'bp', 'verified', 'g', '["src/3.ts"]', '[]', 'vp-1', 0, 'tester')
      `).run();
    } finally {
      db2.close();
    }
    const cond = evaluateConditions(dbPath, 'feat-1', 'feat-1--be-1');
    expect(cond.docsEligible).toBe(true);
    expect(cond.docsPackets).toEqual(['feat-1--docs-1']);
    expect(cond.verifierAnalysisRun).toBe(false);

    // Verify all decisions emitted
    const events = getRecentDecisions(dbPath, 20).map(d => d.event);
    expect(events).toContain('feature.approved');
    expect(events).toContain('approval.recorded');
    expect(events).toContain('packet.claimed');
    expect(events).toContain('packet.failed');
    expect(events).toContain('packet.verified');

    // Run integrate complete on feature with all remaining packets verified -> wave.claimable check path
    const db3 = openDb(dbPath);
    try {
      db3.prepare(`UPDATE packets SET status = 'verified', knowledge_writeback_required = 0 WHERE feature_id = 'feat-1'`).run();
    } finally {
      db3.close();
    }
    expect(runIntegrate(dbPath, 'feat-1', 'integrator-1', 'prepare').ok).toBe(true);
    expect(runIntegrate(dbPath, 'feat-1', 'integrator-1', 'execute').ok).toBe(true);
    expect(runIntegrate(dbPath, 'feat-1', 'integrator-1', 'complete').ok).toBe(true);
  });

  it('releases active claims and resets packet status in endAttempt, executeStopRun, and executeRetryPacket', () => {
    const dbPath = makeTempDb();
    seedFeatureAndPackets(dbPath, { packetCount: 1 });

    // Claim and move to in_progress
    expect(runClaim(dbPath, 'feat-1--be-1', 'worker-a').ok).toBe(true);
    expect(runProgress(dbPath, 'feat-1--be-1', 'worker-a').ok).toBe(true);

    // endAttempt('failed') must close attempt, release claim, and mark packet failed
    const endRes = endAttempt(dbPath, 'feat-1--be-1', 'failed');
    expect(endRes.ok).toBe(true);
    expect(endRes.claimReleased).toBe(true);

    const db = openDb(dbPath);
    try {
      const claim = db.prepare(`SELECT is_active, release_reason FROM claims WHERE packet_id = 'feat-1--be-1'`).get() as { is_active: number; release_reason: string };
      expect(claim.is_active).toBe(0);
      expect(claim.release_reason).toBe('failed');
      const pkt = db.prepare(`SELECT status FROM packets WHERE packet_id = 'feat-1--be-1'`).get() as { status: string };
      expect(pkt.status).toBe('failed');

      // Seed active auto_run + worker + active claim to test console stop_run and retry_packet
      const now = new Date().toISOString();
      db.prepare(`UPDATE packets SET status = 'ready' WHERE packet_id = 'feat-1--be-1'`).run();
      db.prepare(`INSERT INTO auto_runs (run_id, feature_id, status, started_at, total_waves) VALUES ('run-1', 'feat-1', 'running', ?, 1)`).run(now);
      db.prepare(`INSERT INTO auto_run_workers (worker_id, run_id, packet_id, wave, status) VALUES ('wkr-1', 'run-1', 'feat-1--be-1', 1, 'running')`).run();
    } finally {
      db.close();
    }

    expect(runClaim(dbPath, 'feat-1--be-1', 'worker-b').ok).toBe(true);
    expect(runProgress(dbPath, 'feat-1--be-1', 'worker-b').ok).toBe(true);

    // stop_run must release the active claim and mark packet failed
    const stopAct = executeAction(dbPath, 'stop_run', 'run-1', 'operator', 'halt');
    expect(stopAct.success).toBe(true);

    const db2 = openDb(dbPath);
    try {
      const activeClaims = db2.prepare(`SELECT COUNT(*) as cnt FROM claims WHERE packet_id = 'feat-1--be-1' AND is_active = 1`).get() as { cnt: number };
      expect(activeClaims.cnt).toBe(0);
    } finally {
      db2.close();
    }

    // retry_packet must allow immediate re-claim
    const retryAct = executeAction(dbPath, 'retry_packet', 'feat-1--be-1', 'operator', 'retry');
    expect(retryAct.success).toBe(true);
    const reclaim = runClaim(dbPath, 'feat-1--be-1', 'worker-c');
    expect(reclaim.ok).toBe(true);
  });

  it('reuses an open DB handle in pollStopRequests and startStopRequestPoller without closing it', async () => {
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      let aborted = false;
      let resolveWorker!: () => void;
      const workerDone = new Promise<void>(r => { resolveWorker = r; });
      registerSession('run-poll', {
        packetId: 'pkt-poll',
        abort: () => {
          aborted = true;
          resolveWorker();
        },
        promise: workerDone.then(() => ({
          packetId: 'pkt-poll',
          worktreePath: '.',
          outputDir: '.',
          stopReason: 'stopped' as const,
          durationMs: 1,
        })),
      });

      const poller = startStopRequestPoller(db, 'run-poll', 60_000);
      try {
        requestCrossProcessStop(dbPath, 'run-poll', 'pkt-poll');
        const res = await pollStopRequests(db, 'run-poll');
        expect(res.abortedSessions).toBe(1);
        expect(res.acknowledgedCount).toBe(1);
        expect(aborted).toBe(true);
        expect(db.open).toBe(true);
      } finally {
        poller.stop();
        unregisterSession('run-poll', 'pkt-poll');
      }
    } finally {
      db.close();
    }

    // Closed DB handle is safely ignored
    const afterClose = await pollStopRequests(db, 'run-poll');
    expect(afterClose).toEqual({ acknowledgedCount: 0, abortedSessions: 0 });
  });

  it('enforces partial unique indexes, indexed findHandoffBySourcePacket, atomic transactions, and batched sweeps', () => {
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      const handoffStore = new HandoffStore(db);
      const queueStore = new QueueStore(db);
      const supervisorStore = new SupervisorStore(db);
      const routingStore = new RoutingStore(db);
      const flowStore = new FlowStore(db);
      const policyStore = new PolicyStore(db);
      handoffStore.migrate();
      queueStore.migrate();
      supervisorStore.migrate();
      routingStore.migrate();
      flowStore.migrate();
      policyStore.migrate();

      // 1. Indexed findHandoffBySourcePacket uses idx_handoff_versions_source_packet
      const h1 = createHandoff(handoffStore, {
        projectId: 'proj-1',
        runId: 'run-1',
        sourcePacketId: 'pkt-src-42',
        summary: 'Handoff 1',
        instructions: { authoritative: ['do x'], constraints: [], prohibitions: [] },
        decisionSource: { approvals: [], contractDeltas: [] },
        rejectionSource: { rejectedApprovals: [], rejectedDeltas: [] },
        openLoopSource: { failedPacketIds: [], blockedPacketIds: [], pendingPacketIds: [], unresolvedGates: [] },
        artifactSource: { artifacts: [] },
      });
      expect(handoffStore.findHandoffBySourcePacket('pkt-src-42', 'proj-1')).toBe(h1.packet.handoffId);
      expect(handoffStore.findHandoffBySourcePacket('pkt-missing', 'proj-1')).toBeNull();
      expect(handoffStore.findHandoffBySourcePacket('pkt-src-42', 'other-proj')).toBeNull();

      const planRows = db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT hp.handoff_id
        FROM handoff_packet_versions hpv
        JOIN handoff_packets hp ON hp.handoff_id = hpv.handoff_id
        WHERE json_extract(hpv.scope_json, '$.sourcePacketId') = ?
          AND hp.project_id = ?
        ORDER BY hp.created_at DESC, hpv.packet_version DESC
        LIMIT 1
      `).all('pkt-src-42', 'proj-1') as Array<{ detail: string }>;
      expect(planRows.some(r => r.detail.includes('idx_handoff_versions_source_packet'))).toBe(true);

      // 2. Partial unique index on policy_sets(scope) WHERE status = 'active'
      const p1 = createPolicySet(policyStore, { content: DEFAULT_POLICY_CONTENT, reason: 'p1', actor: 'op' });
      const p2 = createPolicySet(policyStore, { content: DEFAULT_POLICY_CONTENT, reason: 'p2', actor: 'op' });
      expect(p1.ok && p2.ok).toBe(true);
      if (p1.ok && p2.ok) {
        expect(activatePolicy(policyStore, { policySetId: p1.policySet.policySetId, actor: 'op', reason: 'init' }).ok).toBe(true);
        expect(() => {
          db.prepare(`UPDATE policy_sets SET status = 'active' WHERE policy_set_id = ?`).run(p2.policySet.policySetId);
        }).toThrow(/UNIQUE constraint failed/i);
        expect(activatePolicy(policyStore, { policySetId: p2.policySet.policySetId, actor: 'op', reason: 'upgrade' }).ok).toBe(true);
        expect(rollbackPolicy(policyStore, { targetPolicySetId: p1.policySet.policySetId, actor: 'op', reason: 'revert' }).ok).toBe(true);
      }

      // 3. Queue + Supervisor + Routing + Flow batched sweeps & partial unique claim index
      const briefRes = deriveDecisionBrief({
        store: handoffStore,
        packet: h1.packet,
        role: 'reviewer',
        fingerprint: 'fp-1',
      });
      expect(briefRes.ok).toBe(true);
      if (!briefRes.ok) return;
      queueStore.insertBrief(briefRes.brief);
      const item = deriveQueueItem(briefRes.brief);
      queueStore.insertQueueItem(item);
      createInitialRoute(routingStore, item, 'system');

      const claimRes = claimQueueItem(queueStore, supervisorStore, { queueItemId: item.queueItemId, actor: 'alice' });
      expect(claimRes.ok).toBe(true);
      expect(() => {
        db.prepare(`
          INSERT INTO supervisor_claims
            (claim_id, queue_item_id, claimed_by, claimed_at, status, lease_expires_at, last_reason, updated_at)
          VALUES ('sc-dup', ?, 'bob', '2026-01-01T00:00:00Z', 'active', '2099-01-01T00:00:00Z', 'race', '2026-01-01T00:00:00Z')
        `).run(item.queueItemId);
      }).toThrow(/UNIQUE constraint failed/i);

      // Monitor atomic decide-item + release/defer/sweep flows
      expect(releaseClaim(queueStore, supervisorStore, { queueItemId: item.queueItemId, actor: 'alice', reason: 'done' }).ok).toBe(true);
      const claim2 = claimQueueItem(queueStore, supervisorStore, { queueItemId: item.queueItemId, actor: 'alice', leaseDurationMs: 1 });
      expect(claim2.ok).toBe(true);
      if (claim2.ok) {
        db.prepare(`UPDATE supervisor_claims SET lease_expires_at = '2000-01-01T00:00:00Z' WHERE claim_id = ?`).run(claim2.claim.claimId);
      }
      expect(sweepExpiredLeases(queueStore, supervisorStore)).toBe(1);

      // Defer -> resurfaceDeferredRoutes
      const claim3 = claimQueueItem(queueStore, supervisorStore, { queueItemId: item.queueItemId, actor: 'alice' });
      expect(claim3.ok).toBe(true);
      expect(deferClaim(supervisorStore, { queueItemId: item.queueItemId, actor: 'alice', deferredUntil: '2000-01-01T00:00:00Z', reason: 'later' }).ok).toBe(true);
      db.prepare(`UPDATE routing_routes SET status = 'interrupted' WHERE queue_item_id = ?`).run(item.queueItemId);
      expect(resurfaceDeferredRoutes(queueStore, routingStore, supervisorStore)).toBe(1);

      // Overflow + recordStarvation + reconcileLaneCounts
      enterOverflow(flowStore, routingStore, supervisorStore, item.queueItemId, 'reviewer', 'full', 'system');
      expect(resurfaceOverflow(flowStore, routingStore, supervisorStore, queueStore)).toBe(1);
      expect(recordStarvation(flowStore, routingStore, supervisorStore, [{
        queueItemId: item.queueItemId,
        lane: 'reviewer',
        ageMs: 600_000,
        createdAt: item.createdAt,
      }])).toBe(1);
      expect(reconcileLaneCounts(flowStore, routingStore, supervisorStore).length).toBeGreaterThanOrEqual(4);

      // Staleness propagation + interruptStaleClaims + interruptStaleRoutes
      handoffStore.insertInvalidation({
        handoffId: h1.packet.handoffId as HandoffId,
        packetVersion: h1.packet.packetVersion,
        reasonCode: 'manual',
        reason: 'stale test',
        invalidatedAt: new Date().toISOString(),
      });
      expect(propagateStaleness(handoffStore, queueStore)).toBe(1);
      expect(interruptStaleClaims(queueStore, supervisorStore)).toBe(1);
      expect(interruptStaleRoutes(queueStore, routingStore)).toBe(1);
      expect(propagateInvalidation(queueStore, h1.packet.handoffId, h1.packet.packetVersion, 'dup')).toBe(0);

      // Atomic executeDecision on a fresh non-invalidated handoff item
      const h2 = createHandoff(handoffStore, {
        projectId: 'proj-1',
        runId: 'run-2',
        sourcePacketId: 'pkt-src-43',
        summary: 'Handoff 2',
        instructions: { authoritative: ['review'], constraints: [], prohibitions: [] },
        decisionSource: { approvals: [], contractDeltas: [] },
        rejectionSource: { rejectedApprovals: [], rejectedDeltas: [] },
        openLoopSource: { failedPacketIds: [], blockedPacketIds: [], pendingPacketIds: [], unresolvedGates: [] },
        artifactSource: { artifacts: [] },
      });
      const briefRes2 = deriveDecisionBrief({
        store: handoffStore,
        packet: h2.packet,
        role: 'reviewer',
        fingerprint: 'fp-2',
      });
      expect(briefRes2.ok).toBe(true);
      if (!briefRes2.ok) return;
      queueStore.insertBrief(briefRes2.brief);
      const item2 = deriveQueueItem(briefRes2.brief);
      queueStore.insertQueueItem(item2);
      expect(claimQueueItem(queueStore, supervisorStore, { queueItemId: item2.queueItemId, actor: 'alice' }).ok).toBe(true);
      const dec = executeDecision(handoffStore, queueStore, supervisorStore, item2.queueItemId, {
        operatorId: 'alice',
        action: 'approve',
        reason: 'looks good',
      });
      expect(dec.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it('sets non-zero exitCode without process.exit in handoff CLIs and console commands, and surfaces real export errors', async () => {
    const dbPath = makeTempDb();
    seedFeatureAndPackets(dbPath, { packetCount: 1 });

    // Console commands return exitCode = 1 when no active run exists
    const cmd = consoleCommand();
    cmd.exitOverride();
    await cmd.parseAsync(['show', '--db-path', dbPath], { from: 'user' });
    expect(process.exitCode).toBe(1);

    // Handoff CLI commands set process.exitCode = 1 cleanly and close DB handle (no process.exit kill)
    process.exitCode = undefined;
    await handoffAssignCommand().parseAsync(
      ['--queue-item', 'missing', '--target', 'op', '--actor', 'alice', '--db-path', dbPath],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await handoffClaimCommand().parseAsync(
      ['--queue-item', 'missing', '--actor', 'alice', '--db-path', dbPath],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await handoffPolicyShowCommand().parseAsync(
      ['--id', 'missing', '--db-path', dbPath],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await handoffPromotionShowCommand().parseAsync(
      ['--id', 'missing', '--db-path', dbPath],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(1);

    // Console export gate surfaces non-missing-table approval errors instead of swallowing them
    const db = openDb(dbPath);
    try {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO auto_runs (run_id, feature_id, status, started_at, total_waves) VALUES ('run-exp', 'feat-1', 'complete', ?, 1)`).run(now);
      // Create a malformed run_approvals table that triggers a real SQLite error on getLatestApproval
      db.exec(`CREATE TABLE run_approvals (broken_col TEXT)`);
    } finally {
      db.close();
    }

    const exp = exportSubcommand();
    exp.exitOverride();
    let threw = false;
    try {
      await exp.parseAsync(['gate', '--run', 'run-exp', '--db-path', dbPath], { from: 'user' });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });
});
