import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { runInit } from '../../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../../src/commands/feature.js';
import { runPacketCreate, runPacketReady } from '../../src/commands/packet.js';
import { runClaim, runProgress } from '../../src/commands/claim.js';
import { runSubmit } from '../../src/commands/submit.js';
import { runVerify } from '../../src/commands/verify.js';
import { runPromote } from '../../src/commands/promote.js';
import { runApprove } from '../../src/commands/approve.js';
import { runIntegrate } from '../../src/commands/integrate.js';
import { openDb } from '../../src/db/connection.js';

const ARTIFACTS = JSON.stringify({
  files_created: ['src/a.ts'],
  files_modified: [],
  files_deleted: [],
  test_files: ['test/a.test.ts'],
});

const WRITEBACK = JSON.stringify({
  writeback: {
    module: 'src/a',
    change_type: 'feature',
    summary: 'Implemented module A with full integration coverage',
    files_touched: ['src/a.ts'],
    contract_delta: 'none',
    risks: 'none',
    dependencies_affected: [],
    tests_added: ['test/a.test.ts'],
    docs_required: false,
    architecture_impact: null,
    relationship_suggestions: [],
    prose: {
      what_changed: 'Added module A',
      why_changed: 'Feature requirement',
      what_to_watch: 'None',
      what_affects_next: 'Ready for merge',
    },
  },
});

function setupVerifiedFeature(opts?: {
  skipPromotion?: boolean;
  skipMergeApproval?: boolean;
  mismatchTarget?: boolean;
}): { dir: string; dbPath: string; featureId: string; packetId: string } {
  const dir = join(tmpdir(), `mc-integrate-test-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, '.multi-claude', 'execution.db');
  const featureId = 'feat-int';
  const packetId = 'feat-int--be-a';

  runInit('org/repo', dbPath);
  runFeatureCreate(dbPath, featureId, 'Integrate Feature', 'Test integration', ['Works'], 'org/repo');
  runFeatureApprove(dbPath, featureId, 'mike');

  const packets = [{
    packet_id: packetId,
    title: 'Backend A',
    layer: 'backend',
    descriptor: 'a',
    role: 'builder',
    playbook_id: 'bp',
    goal: 'Build A',
    allowed_files: ['src/a.ts'],
    verification_profile_id: 'vp',
    knowledge_writeback_required: true,
  }];

  if (opts?.mismatchTarget) {
    packets.push({
      packet_id: 'feat-int--be-b',
      title: 'Backend B',
      layer: 'backend',
      descriptor: 'b',
      role: 'builder',
      playbook_id: 'bp',
      goal: 'Build B',
      allowed_files: ['src/b.ts'],
      verification_profile_id: 'vp',
      knowledge_writeback_required: false,
    });
  }

  runPacketCreate(dbPath, featureId, packets);
  runPacketReady(dbPath, packets.map(p => p.packet_id), 'mike');

  // Claim -> progress -> submit -> verify -> promote for packet A
  runClaim(dbPath, packetId, 'builder-1');
  runProgress(dbPath, packetId, 'builder-1');
  const sub = runSubmit(dbPath, packetId, 'builder-1', ARTIFACTS, WRITEBACK, true, 'done');
  if (!sub.ok) throw new Error(`Submit failed: ${sub.message}`);
  const ver = runVerify(dbPath, packetId, 'verifier-1', 'verifier-checklist', '{"ok":true}', 'pass', 'all green');
  if (!ver.ok) throw new Error(`Verify failed: ${ver.message}`);

  if (!opts?.skipPromotion) {
    const prom = runPromote(dbPath, packetId, sub.result.submission_id, 'knowledge-1', 'promoted');
    if (!prom.ok) throw new Error(`Promote failed: ${prom.message}`);
  }

  if (opts?.mismatchTarget) {
    const db = openDb(dbPath);
    try {
      db.prepare(`UPDATE packets SET status = 'verified', merge_target = 'org/other' WHERE packet_id = 'feat-int--be-b'`).run();
    } finally {
      db.close();
    }
  }

  if (!opts?.skipMergeApproval) {
    const app = runApprove(dbPath, 'feature', featureId, 'merge_approval', 'approved', 'mike');
    if (!app.ok) throw new Error(`Approve failed: ${app.message}`);
  }

  return { dir, dbPath, featureId, packetId };
}

describe('Feature Integration State Guards & Ownership (bb1b6072)', () => {
  let dirs: string[] = [];

  beforeEach(() => {
    dirs = [];
  });

  afterEach(() => {
    for (const d of dirs) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  it('completes prepare -> execute -> complete lifecycle and marks feature complete', () => {
    const { dir, dbPath, featureId } = setupVerifiedFeature();
    dirs.push(dir);

    const prep = runIntegrate(dbPath, featureId, 'integrator-1', 'prepare', 'sess-1');
    expect(prep.ok).toBe(true);

    const exec = runIntegrate(dbPath, featureId, 'integrator-1', 'execute');
    expect(exec.ok).toBe(true);

    const comp = runIntegrate(dbPath, featureId, 'integrator-1', 'complete');
    expect(comp.ok).toBe(true);
    if (comp.ok && 'feature_status' in comp.result) {
      expect(comp.result.feature_status).toBe('complete');
      expect(comp.result.packets_merged).toBe(1);
    }
  });

  it('blocks duplicate active preparing or integrating runs with RUN_ALREADY_ACTIVE', () => {
    const { dir, dbPath, featureId } = setupVerifiedFeature();
    dirs.push(dir);

    const first = runIntegrate(dbPath, featureId, 'integrator-1', 'prepare');
    expect(first.ok).toBe(true);

    const dupPreparing = runIntegrate(dbPath, featureId, 'integrator-2', 'prepare');
    expect(dupPreparing.ok).toBe(false);
    if (!dupPreparing.ok) expect(dupPreparing.error_code).toBe('RUN_ALREADY_ACTIVE');

    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'execute').ok).toBe(true);

    const dupIntegrating = runIntegrate(dbPath, featureId, 'integrator-2', 'prepare');
    expect(dupIntegrating.ok).toBe(false);
    if (!dupIntegrating.ok) expect(dupIntegrating.error_code).toBe('RUN_ALREADY_ACTIVE');
  });

  it('rejects missing promotions and merge target mismatches', () => {
    const s1 = setupVerifiedFeature({ skipPromotion: true });
    dirs.push(s1.dir);
    const r1 = runIntegrate(s1.dbPath, s1.featureId, 'integrator-1', 'prepare');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error_code).toBe('MISSING_PROMOTIONS');

    const s2 = setupVerifiedFeature({ mismatchTarget: true });
    dirs.push(s2.dir);
    const r2 = runIntegrate(s2.dbPath, s2.featureId, 'integrator-1', 'prepare');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error_code).toBe('TARGET_MISMATCH');
  });

  it('enforces integrator ownership on fail and allows failing preparing runs cleanly', () => {
    const { dir, dbPath, featureId, packetId } = setupVerifiedFeature();
    dirs.push(dir);

    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'prepare').ok).toBe(true);

    // Non-owner cannot roll back a preparing run
    const nonOwner = runIntegrate(dbPath, featureId, 'intruder', 'fail');
    expect(nonOwner.ok).toBe(false);
    if (!nonOwner.ok) expect(nonOwner.error_code).toBe('NOT_OWNER');

    // Owner CAN fail a preparing run: packets_affected === 0 and feature returns to in_progress
    const failPrep = runIntegrate(dbPath, featureId, 'integrator-1', 'fail');
    expect(failPrep.ok).toBe(true);
    if (failPrep.ok && 'packets_affected' in failPrep.result) {
      expect(failPrep.result.packets_affected).toBe(0);
      expect(failPrep.transitions).toHaveLength(0);
    }

    const db = openDb(dbPath);
    try {
      const feat = db.prepare('SELECT status FROM features WHERE feature_id = ?').get(featureId) as { status: string };
      const pkt = db.prepare('SELECT status FROM packets WHERE packet_id = ?').get(packetId) as { status: string };
      expect(feat.status).toBe('in_progress');
      expect(pkt.status).toBe('verified');
    } finally {
      db.close();
    }

    // After failing preparing run, a new prepare -> execute -> fail rolls back integrating packets to verified
    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'prepare').ok).toBe(true);
    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'execute').ok).toBe(true);

    const nonOwnerInt = runIntegrate(dbPath, featureId, 'intruder', 'fail');
    expect(nonOwnerInt.ok).toBe(false);
    if (!nonOwnerInt.ok) expect(nonOwnerInt.error_code).toBe('NOT_OWNER');

    const failInt = runIntegrate(dbPath, featureId, 'integrator-1', 'fail');
    expect(failInt.ok).toBe(true);
    if (failInt.ok && 'packets_affected' in failInt.result) {
      expect(failInt.result.packets_affected).toBe(1);
    }
  });

  it('aborts and rolls back transaction cleanly when a packet drifts out of expected status', () => {
    const { dir, dbPath, featureId, packetId } = setupVerifiedFeature();
    dirs.push(dir);

    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'prepare').ok).toBe(true);

    // Drift packet out of 'verified' before execute
    const db = openDb(dbPath);
    try {
      db.prepare(`UPDATE packets SET status = 'failed' WHERE packet_id = ?`).run(packetId);
    } finally {
      db.close();
    }

    const execDrift = runIntegrate(dbPath, featureId, 'integrator-1', 'execute');
    expect(execDrift.ok).toBe(false);
    if (!execDrift.ok) expect(execDrift.error_code).toBe('INVALID_STATE');

    // Run must still be in 'preparing' because transaction rolled back
    const db2 = openDb(dbPath);
    try {
      const run = db2.prepare(`SELECT status FROM integration_runs WHERE feature_id = ?`).get(featureId) as { status: string };
      expect(run.status).toBe('preparing');

      // Restore to verified, execute, then drift out of integrating before complete
      db2.prepare(`UPDATE packets SET status = 'verified' WHERE packet_id = ?`).run(packetId);
    } finally {
      db2.close();
    }

    expect(runIntegrate(dbPath, featureId, 'integrator-1', 'execute').ok).toBe(true);
    const db3 = openDb(dbPath);
    try {
      db3.prepare(`UPDATE packets SET status = 'failed' WHERE packet_id = ?`).run(packetId);
    } finally {
      db3.close();
    }

    const compDrift = runIntegrate(dbPath, featureId, 'integrator-1', 'complete');
    expect(compDrift.ok).toBe(false);
    if (!compDrift.ok) expect(compDrift.error_code).toBe('INVALID_STATE');
  });
});
