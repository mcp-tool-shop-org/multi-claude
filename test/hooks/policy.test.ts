import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import type { HookEventPayload } from '../../src/hooks/events.js';
import { evaluateConditions, type EvaluatedConditions } from '../../src/hooks/conditions.js';
import { evaluatePolicy, POLICY_RULES, MAX_RETRIES } from '../../src/hooks/policy.js';
import { openDb, migrateDb } from '../../src/db/connection.js';

function makeEvent(event: string, entityId: string = 'test-packet', featureId: string = 'test-feature'): HookEventPayload {
  return { event: event as HookEventPayload['event'], entityType: 'packet', entityId, featureId, timestamp: new Date().toISOString() };
}

function makeConditions(overrides: Partial<EvaluatedConditions> = {}): EvaluatedConditions {
  return {
    claimableCount: 0,
    claimablePackets: [],
    fileOverlap: false,
    hasProtectedFiles: false,
    hasSeamFiles: false,
    criticalPathDepth: 3,
    graphDepth: 3,
    phaseType: 'subsystem',
    verifiedCount: 0,
    totalPackets: 5,
    activeWorkers: 0,
    allPacketsVerified: false,
    allPromotionsComplete: false,
    hasMergeApproval: false,
    retryCount: 0,
    docsEligible: false,
    ...overrides,
  };
}

describe('Policy Rules', () => {
  it('has 11 rules defined', () => {
    expect(POLICY_RULES.length).toBe(11);
  });

  describe('Rule 1: Auto-launch parallel wave', () => {
    it('fires when 2+ claimable packets with no overlap', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ claimableCount: 3, claimablePackets: ['a', 'b', 'c'] });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('launch_workers');
      expect(result!.decision.packets).toEqual(['a', 'b', 'c']);
    });

    it('does not fire with only 1 claimable packet', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ claimableCount: 1, claimablePackets: ['a'] });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });

    it('does not fire when file overlap exists', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ claimableCount: 2, claimablePackets: ['a', 'b'], fileOverlap: true });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });

    it('does not fire for scaffold phase', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ claimableCount: 2, claimablePackets: ['a', 'b'], phaseType: 'scaffold' });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });

    it('does not fire when protected files involved', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ claimableCount: 2, claimablePackets: ['a', 'b'], hasProtectedFiles: true });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });
  });

  describe('Rule 2: Stay single on foundation', () => {
    it('fires for scaffold phase type', () => {
      const event = makeEvent('feature.approved');
      const cond = makeConditions({ phaseType: 'scaffold' });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('stay_single');
    });

    it('fires when critical path <= 2', () => {
      const event = makeEvent('feature.approved');
      const cond = makeConditions({ criticalPathDepth: 2, phaseType: 'subsystem' });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('stay_single');
    });

    it('does not fire for subsystem with deep graph', () => {
      const event = makeEvent('feature.approved');
      const cond = makeConditions({ criticalPathDepth: 4, phaseType: 'subsystem' });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });
  });

  describe('Rule 3: Auto-launch docs', () => {
    it('fires when docs eligible and populates ready docs packets', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ docsEligible: true, docsPackets: ['feat--docs-api'], verifiedCount: 4 });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('launch_docs');
      expect(result!.decision.packets).toEqual(['feat--docs-api']);
    });

    it('does not fire when docs not eligible', () => {
      const event = makeEvent('packet.verified');
      const cond = makeConditions({ docsEligible: false });
      // With 0 claimable, rule 1 won't match either
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });
  });

  describe('Rule 4: Failure handling', () => {
    it('retries on first deterministic failure', () => {
      const event = makeEvent('packet.failed', 'broken-packet');
      const cond = makeConditions({ failureClass: 'deterministic', retryCount: 0 });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('retry_once');
    });

    it('launches verifier-analysis after retries exhausted when analysis has not run yet', () => {
      const event = makeEvent('packet.failed', 'broken-packet');
      const cond = makeConditions({ failureClass: 'deterministic', retryCount: MAX_RETRIES });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('launch_verifier');
      expect(result!.decision.role).toBe('verifier-analysis');
    });

    it('escalates via rule_4c_retry_limit once verifier-analysis has run or retries exceed MAX_RETRIES', () => {
      const event = makeEvent('packet.failed', 'broken-packet');
      const afterAnalysis = evaluatePolicy(
        event,
        makeConditions({ failureClass: 'deterministic', retryCount: MAX_RETRIES, verifierAnalysisRun: true }),
      );
      expect(afterAnalysis).not.toBeNull();
      expect(afterAnalysis!.rule.id).toBe('rule_4c_retry_limit');
      expect(afterAnalysis!.decision.action).toBe('escalate');
      expect(afterAnalysis!.decision.role).toBe('operator');

      const beyondLimit = evaluatePolicy(
        event,
        makeConditions({ failureClass: 'deterministic', retryCount: MAX_RETRIES + 1 }),
      );
      expect(beyondLimit).not.toBeNull();
      expect(beyondLimit!.rule.id).toBe('rule_4c_retry_limit');
      expect(beyondLimit!.decision.action).toBe('escalate');
    });
  });

  describe('Rule 5: Integration pause', () => {
    it('pauses when all verified and promoted', () => {
      const event = makeEvent('integration.ready');
      const cond = makeConditions({ allPacketsVerified: true, allPromotionsComplete: true });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('pause_human_gate');
      expect(result!.decision.requiresHumanApproval).toBe(true);
    });
  });

  describe('Rule 6: Resume after approval', () => {
    it('resumes when merge approved', () => {
      const event = makeEvent('approval.recorded');
      const cond = makeConditions({ hasMergeApproval: true, allPacketsVerified: true });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('resume_integration');
    });
  });

  describe('Rule 7: Stall detection', () => {
    it('surfaces blocker when stalled', () => {
      const event = makeEvent('queue.stalled');
      const cond = makeConditions({ claimableCount: 0, activeWorkers: 0 });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('surface_blocker');
    });

    it('does not fire when workers active', () => {
      const event = makeEvent('queue.stalled');
      const cond = makeConditions({ claimableCount: 0, activeWorkers: 2 });
      const result = evaluatePolicy(event, cond);
      expect(result).toBeNull();
    });
  });

  describe('Rule 8: Scope violation', () => {
    it('escalates on scope violation', () => {
      const event = makeEvent('packet.failed', 'bad-packet');
      const cond = makeConditions({ failureClass: 'scope_violation' });
      const result = evaluatePolicy(event, cond);
      expect(result).not.toBeNull();
      expect(result!.decision.action).toBe('escalate');
    });
  });

  describe('MAX_RETRIES constant', () => {
    it('is exported and equals 3', () => {
      expect(MAX_RETRIES).toBe(3);
    });
  });

  describe('Rule 4a: Retry with MAX_RETRIES', () => {
    it('fires retry_once when retryCount < MAX_RETRIES', () => {
      const rule = POLICY_RULES.find(r => r.id === 'rule_4a_retry_deterministic')!;
      const event = makeEvent('packet.failed', 'pkt-1');
      for (let i = 0; i < MAX_RETRIES; i++) {
        const cond = makeConditions({ failureClass: 'deterministic', retryCount: i });
        const decision = rule.evaluate(cond, event);
        expect(decision).not.toBeNull();
        expect(decision!.action).toBe('retry_once');
      }
    });

    it('returns null when retryCount >= MAX_RETRIES', () => {
      const rule = POLICY_RULES.find(r => r.id === 'rule_4a_retry_deterministic')!;
      const event = makeEvent('packet.failed', 'pkt-1');
      const cond = makeConditions({ failureClass: 'deterministic', retryCount: MAX_RETRIES });
      const decision = rule.evaluate(cond, event);
      expect(decision).toBeNull();
    });
  });

  describe('Rule 4c: Escalate after retry limit', () => {
    it('fires escalate when retryCount >= MAX_RETRIES', () => {
      const rule = POLICY_RULES.find(r => r.id === 'rule_4c_retry_limit')!;
      expect(rule).toBeDefined();
      const event = makeEvent('packet.failed', 'pkt-1');
      const cond = makeConditions({ failureClass: 'deterministic', retryCount: MAX_RETRIES });
      const decision = rule.evaluate(cond, event);
      expect(decision).not.toBeNull();
      expect(decision!.action).toBe('escalate');
      expect(decision!.role).toBe('operator');
      expect(decision!.reason).toContain(`${MAX_RETRIES} retries`);
    });

    it('returns null when retryCount < MAX_RETRIES', () => {
      const rule = POLICY_RULES.find(r => r.id === 'rule_4c_retry_limit')!;
      const event = makeEvent('packet.failed', 'pkt-1');
      const cond = makeConditions({ failureClass: 'deterministic', retryCount: 1 });
      const decision = rule.evaluate(cond, event);
      expect(decision).toBeNull();
    });

    it('returns null for non-deterministic failures', () => {
      const rule = POLICY_RULES.find(r => r.id === 'rule_4c_retry_limit')!;
      const event = makeEvent('packet.failed', 'pkt-1');
      const cond = makeConditions({ failureClass: 'flaky', retryCount: MAX_RETRIES });
      const decision = rule.evaluate(cond, event);
      expect(decision).toBeNull();
    });
  });
});

describe('evaluateConditions DAG scaling & cycle safety', () => {
  function makeTempDb(): string {
    const dir = join(tmpdir(), 'mc-hooks-dag-' + randomBytes(4).toString('hex'));
    mkdirSync(dir, { recursive: true });
    return join(dir, 'test.db');
  }

  function cleanupDb(dbPath: string): void {
    for (const ext of ['', '-wal', '-shm']) {
      const p = dbPath + ext;
      if (existsSync(p)) unlinkSync(p);
    }
  }

  it('computes criticalPathDepth on a 24-node layered diamond DAG in linear time', () => {
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      migrateDb(db);
      db.prepare(`
        INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
        VALUES ('feat-diamond', 'org/repo', 'Diamond', 'DAG scale', 'approved', 'main', '[]', 'test')
      `).run();

      // 12 layers x 2 nodes = 24 nodes (4,096 distinct root-to-leaf paths!)
      const layers = 12;
      const insertPkt = db.prepare(`
        INSERT INTO packets (packet_id, feature_id, title, layer, descriptor, role, playbook_id, status, goal, allowed_files, verification_profile_id, created_by)
        VALUES (?, 'feat-diamond', 'P', 'backend', ?, 'builder', 'bp', 'ready', 'g', ?, 'vp', 'test')
      `);
      const insertDep = db.prepare(`
        INSERT INTO packet_dependencies (packet_id, depends_on_packet_id, dependency_type)
        VALUES (?, ?, 'hard')
      `);

      for (let l = 0; l < layers; l++) {
        for (let w = 0; w < 2; w++) {
          const pid = `feat-diamond--backend-l${l}n${w}`;
          insertPkt.run(pid, `l${l}n${w}`, JSON.stringify([`src/l${l}/n${w}.ts`, `src/l${l}/n${w}.ts`]));
          if (l > 0) {
            insertDep.run(pid, `feat-diamond--backend-l${l - 1}n0`);
            insertDep.run(pid, `feat-diamond--backend-l${l - 1}n1`);
          }
        }
      }
      db.close();

      const start = performance.now();
      const cond = evaluateConditions(dbPath, 'feat-diamond');
      const elapsedMs = performance.now() - start;

      expect(cond.totalPackets).toBe(24);
      expect(cond.criticalPathDepth).toBe(12);
      expect(cond.graphDepth).toBe(12);
      // Intra-packet duplicate allowed_files must NOT trigger false fileOverlap
      expect(cond.fileOverlap).toBe(false);
      // Memoized O(V + E) should complete well under 250ms even on loaded Windows CI
      expect(elapsedMs).toBeLessThan(250);
    } finally {
      cleanupDb(dbPath);
    }
  });

  it('handles cyclic packet graphs safely without infinite recursion or false memoization', () => {
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      migrateDb(db);
      db.prepare(`
        INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
        VALUES ('feat-cycle', 'org/repo', 'Cycle', 'Cycle safety', 'approved', 'main', '[]', 'test')
      `).run();

      const insertPkt = db.prepare(`
        INSERT INTO packets (packet_id, feature_id, title, layer, descriptor, role, playbook_id, status, goal, allowed_files, verification_profile_id, created_by)
        VALUES (?, 'feat-cycle', 'P', 'backend', ?, 'builder', 'bp', 'ready', 'g', ?, 'vp', 'test')
      `);
      const insertDep = db.prepare(`
        INSERT INTO packet_dependencies (packet_id, depends_on_packet_id, dependency_type)
        VALUES (?, ?, 'hard')
      `);

      // Root -> A -> B -> C -> A (cycle) and B -> D (tail)
      for (const id of ['r', 'a', 'b', 'c', 'd']) {
        insertPkt.run(`feat-cycle--backend-${id}`, id, JSON.stringify([`src/${id}.ts`]));
      }
      insertDep.run('feat-cycle--backend-a', 'feat-cycle--backend-r');
      insertDep.run('feat-cycle--backend-b', 'feat-cycle--backend-a');
      insertDep.run('feat-cycle--backend-c', 'feat-cycle--backend-b');
      insertDep.run('feat-cycle--backend-a', 'feat-cycle--backend-c');
      insertDep.run('feat-cycle--backend-d', 'feat-cycle--backend-b');
      db.close();

      const cond = evaluateConditions(dbPath, 'feat-cycle');
      expect(cond.criticalPathDepth).toBe(4); // r -> a -> b -> c (or d)
    } finally {
      cleanupDb(dbPath);
    }
  });
});
