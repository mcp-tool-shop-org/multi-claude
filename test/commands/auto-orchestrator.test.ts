import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { launchWorkerSession } from '../../src/runtime/sdk-runtime.js';
import { getSession } from '../../src/runtime/session-registry.js';
import { runInit } from '../../src/commands/init.js';
import { runVerify } from '../../src/commands/verify.js';
import { runFeatureCreate, runFeatureApprove } from '../../src/commands/feature.js';
import { runPacketCreate, runPacketReady } from '../../src/commands/packet.js';
import { runApprove } from '../../src/commands/approve.js';
import {
  computeWaves,
  executeAutoRun,
  resumeAutoRun,
  runAutoStatus,
  runAutoStop,
  type AutoRunAdapters,
} from '../../src/commands/auto.js';
import { openDb } from '../../src/db/connection.js';
import type { WorkerConfig, WorkerSessionHandle } from '../../src/runtime/types.js';
import { mcfError, ERR } from '../../src/lib/errors.js';

function makeTempProject(): { dir: string; dbPath: string } {
  const dir = join(tmpdir(), `mc-auto-orch-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, '.multi-claude', 'execution.db');
  runInit('org/repo', dbPath);
  return { dir, dbPath };
}

function seedSinglePacket(dbPath: string, featureId = 'feat-auto', packetId = 'feat-auto--be-a') {
  runFeatureCreate(dbPath, featureId, 'Auto Feature', 'Test auto orchestrator', ['Done'], 'org/repo');
  runFeatureApprove(dbPath, featureId, 'mike');
  runPacketCreate(dbPath, featureId, [{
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
  }]);
  runPacketReady(dbPath, [packetId], 'mike');
}

function writeValidOutputs(outputDir: string, filePath = 'src/a.ts') {
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'artifacts.json'), JSON.stringify({
    files_created: [filePath],
    files_modified: [],
    files_deleted: [],
    test_files: ['test/a.test.ts'],
  }), 'utf-8');
  writeFileSync(join(outputDir, 'writeback.json'), JSON.stringify({
    writeback: {
      module: 'src/a',
      change_type: 'feature',
      summary: 'Implemented feature module A for orchestrator test',
      files_touched: [filePath],
      contract_delta: 'none',
      risks: 'none',
      dependencies_affected: [],
      tests_added: ['test/a.test.ts'],
      docs_required: false,
      architecture_impact: null,
      relationship_suggestions: [],
      prose: {
        what_changed: 'Created src/a.ts',
        why_changed: 'Packet goal',
        what_to_watch: 'None',
        what_affects_next: 'Ready',
      },
    },
  }), 'utf-8');
}

function makeMockHandle(config: WorkerConfig, stopReason: 'completed' | 'failed' = 'completed'): WorkerSessionHandle {
  if (stopReason === 'completed') {
    writeValidOutputs(config.outputDir);
  }
  return {
    packetId: config.packetId,
    abort: () => {},
    promise: Promise.resolve({
      packetId: config.packetId,
      worktreePath: config.worktreePath,
      branchName: `multi-claude/${config.packetId}`,
      outputDir: config.outputDir,
      stopReason,
      error: stopReason === 'failed' ? 'worker failed' : undefined,
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      model: config.model,
      role: config.role,
      toolProfile: ['Read', 'Write'],
    }),
  };
}

describe('Autonomous Wave Orchestrator & Single-Pass Async Diffing (a44b36e8 / 340ff368)', () => {
  let dirs: string[] = [];

  beforeEach(() => {
    dirs = [];
  });

  afterEach(() => {
    for (const d of dirs) {
      if (existsSync(d)) rmSync(d, { recursive: true, force: true });
    }
  });

  it.each(['stop-session', 'stop'])('waits for the real worker to unwind before acknowledging CLI %s', async verb => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);
    const packetId = 'feat-auto--be-a';
    const wt = join(dir, 'wt');
    mkdirSync(wt);
    let observed = false;
    let drained = false;
    let notify!: () => void;
    const started = new Promise<void>(resolve => { notify = resolve; });
    const run = executeAutoRun(dbPath, 'feat-auto', {
      stopPollIntervalMs: 15,
      createWorktreeAsync: async () => ({ worktreePath: wt, branchName: 'test', baseCommit: 'HEAD' }),
      launchWorkerSession: cfg => launchWorkerSession({
        ...cfg,
        timeoutMs: 6000,
        // Only the paid model stream is replaced. Keep the runtime, timers,
        // abort controller, registry, SQLite poller and CLI in the test.
        queryFn: ({ options }) => ({
          async *[Symbol.asyncIterator]() {
            const controller = options.abortController as AbortController;
            const cancelled = once(controller.signal, 'abort');
            notify();
            yield { result: 'started' };
            await cancelled;
            const db = openDb(dbPath);
            try {
              const row = db.prepare('SELECT acknowledged_at FROM auto_stop_requests').get();
              observed = (row as { acknowledged_at: string | null })?.acknowledged_at === null;
            } finally {
              db.close();
            }
            await new Promise(resolve => setTimeout(resolve, 100));
            drained = true;
          },
        }),
      }),
    });
    await Promise.race([started, run.then(() => { throw new Error('Worker did not start'); })]);
    const status = runAutoStatus(dbPath);
    if (!status.ok) throw new Error(status.message);
    const { run_id } = status.result;
    const args = ['auto', verb, '--run', run_id, '--db-path', dbPath];
    if (verb === 'stop-session') args.push('--packet', packetId);
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'bin/multi-claude.ts', ...args,
    ], { timeout: 8000 });
    const reply = JSON.parse(stdout);
    expect(reply.ok).toBe(true);
    expect(reply.result.cross_process ?? reply.result.cross_process_acknowledged).toBe(true);
    expect(observed).toBe(true);
    expect(drained).toBe(true);
    const result = await run;
    expect(result.ok).toBe(true);
    expect(existsSync(wt)).toBe(true);
    expect(getSession(run_id, packetId)).toBeNull();
    if (verb === 'stop' && result.ok) {
      expect(result.result.status).toBe('stopped');
      const final = runAutoStatus(dbPath, run_id);
      expect(final.ok && final.result.status).toBe('stopped');
    }
  }, 15000);

  it('uses persisted verification failures to retry once and records verified only on success', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);
    const wt = join(dir, 'wt');
    mkdirSync(wt);
    let attempts = 0;
    const run = await executeAutoRun(dbPath, 'feat-auto', {
      createWorktreeAsync: async () => ({ worktreePath: wt, branchName: 'test', baseCommit: 'HEAD' }),
      launchWorkerSession: cfg => makeMockHandle(cfg),
      getActualDiffAsync: async () => ({ created: ['src/a.ts'], modified: [], deleted: [] }),
      cleanupOnStopAsync: async () => ({ cleaned: true, preserved: [], envelopeCompleted: false }),
      verifyWorkerOutputAsync: async (path, id) => {
        const pass = ++attempts === 2;
        return runVerify(path, id, 'reviewer', 'verifier-checklist', JSON.stringify({ build: pass }),
          pass ? 'pass' : 'fail', 'Build check', pass ? undefined : '["build failed"]',
          undefined, undefined, { emitHooks: false });
      },
    });
    expect(run.ok && run.result.status).toBe('paused');
    expect(attempts).toBe(2);
    const db = openDb(dbPath);
    try {
      expect(db.prepare('SELECT status FROM verification_results ORDER BY rowid').pluck().all())
        .toEqual(['failed', 'verified']);
      expect(db.prepare('SELECT event FROM hook_decisions ORDER BY rowid').pluck().all())
        .toEqual(['packet.ready', 'packet.failed', 'packet.verified']);
    } finally {
      db.close();
    }
  });

  it('returns CIRCULAR_DEPENDENCY from computeWaves when packets form a cycle', () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);

    runFeatureCreate(dbPath, 'feat-cyc', 'Cycle', 'Cycle test', ['Done'], 'org/repo');
    runFeatureApprove(dbPath, 'feat-cyc', 'mike');
    runPacketCreate(dbPath, 'feat-cyc', [
      {
        packet_id: 'feat-cyc--be-a',
        title: 'A',
        layer: 'backend',
        descriptor: 'a',
        role: 'builder',
        playbook_id: 'bp',
        goal: 'A',
        allowed_files: ['src/a.ts'],
        verification_profile_id: 'vp',
      },
      {
        packet_id: 'feat-cyc--be-b',
        title: 'B',
        layer: 'backend',
        descriptor: 'b',
        role: 'builder',
        playbook_id: 'bp',
        goal: 'B',
        allowed_files: ['src/b.ts'],
        verification_profile_id: 'vp',
      },
    ]);

    // Insert mutual hard dependency cycle directly
    const db = openDb(dbPath);
    try {
      db.prepare(`INSERT INTO packet_dependencies (packet_id, depends_on_packet_id, dependency_type) VALUES ('feat-cyc--be-a', 'feat-cyc--be-b', 'hard')`).run();
      db.prepare(`INSERT INTO packet_dependencies (packet_id, depends_on_packet_id, dependency_type) VALUES ('feat-cyc--be-b', 'feat-cyc--be-a', 'hard')`).run();
    } finally {
      db.close();
    }

    const plan = computeWaves(dbPath, 'feat-cyc');
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.error_code).toBe('CIRCULAR_DEPENDENCY');
      expect(plan.context.cyclic_packets).toEqual(expect.arrayContaining(['feat-cyc--be-a', 'feat-cyc--be-b']));
    }
  });

  it('runs single-pass async diffing once per packet, emits packet.verified only after verify, and pauses at merge gate', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);

    const hookEvents: string[] = [];
    const diffSpy = vi.fn(async () => ({ created: ['src/a.ts'], modified: [], deleted: [] }));
    const wtDir = join(dir, '.multi-claude', 'worktrees', 'feat-auto--be-a');

    const adapters: AutoRunAdapters = {
      createWorktreeAsync: async () => {
        mkdirSync(wtDir, { recursive: true });
        return { worktreePath: wtDir, branchName: 'multi-claude/feat-auto--be-a', baseCommit: 'HEAD' };
      },
      launchWorkerSession: (cfg) => makeMockHandle(cfg, 'completed'),
      getActualDiffAsync: diffSpy,
      cleanupOnStopAsync: async () => ({ cleaned: true, preserved: [], envelopeCompleted: false }),
      emitHookEvent: (_dbPath, event, entityType, entityId, featureId) => {
        hookEvents.push(event);
        return {
          decision: null,
          log: {
            id: 'hk-1',
            timestamp: new Date().toISOString(),
            event,
            eventEntityId: entityId,
            featureId,
            conditionsJson: '{}',
            ruleMatched: null,
            action: null,
            packetsJson: '[]',
            mode: 'autonomous',
            operatorDecision: 'pending',
            executed: false,
            reason: null,
          },
        };
      },
    };

    const runRes = await executeAutoRun(dbPath, 'feat-auto', adapters);
    expect(runRes.ok).toBe(true);
    if (!runRes.ok) return;
    expect(runRes.result.status).toBe('paused');
    expect(runRes.result.pause_reason).toBe('merge_approval_required');
    expect(runRes.result.packets_merged).toBe(1);
    // Single-pass async diffing: git diff ran ONCE for the packet (reused across submit + verify)
    expect(diffSpy).toHaveBeenCalledTimes(1);
    // packet.verified emitted only AFTER verification passed
    expect(hookEvents).toEqual(['packet.ready', 'packet.verified']);

    // Status reflects paused run
    const st = runAutoStatus(dbPath, runRes.result.run_id);
    expect(st.ok).toBe(true);
    if (st.ok) expect(st.result.status).toBe('paused');

    // Resume fails cleanly without merge approval
    const noApp = await resumeAutoRun(dbPath, runRes.result.run_id);
    expect(noApp.ok).toBe(false);
    if (!noApp.ok) expect(noApp.error_code).toBe('NO_MERGE_APPROVAL');

    // Approve merge and resume -> completes integration cleanly
    runApprove(dbPath, 'feature', 'feat-auto', 'merge_approval', 'approved', 'mike');
    const resumed = await resumeAutoRun(dbPath, runRes.result.run_id);
    expect(resumed.ok).toBe(true);
    if (resumed.ok) {
      expect(resumed.result.status).toBe('complete');
      expect(resumed.result.packets_merged).toBe(1);
    }
  });

  it('releases feature lock by marking auto_runs failed on uncaught error so immediate follow-up run succeeds', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);

    const crashRes = await executeAutoRun(dbPath, 'feat-auto', {
      emitHookEvent: () => {
        throw new Error('simulated orchestrator crash');
      },
    });
    expect(crashRes.ok).toBe(false);
    if (!crashRes.ok) {
      expect(crashRes.error_code).toBe('DB_ERROR');
      expect(crashRes.message).toContain('simulated orchestrator crash');
    }

    // Verify DB marked run as failed (releasing unique active feature lock)
    const db = openDb(dbPath);
    try {
      const row = db.prepare(`SELECT status, last_error, completed_at FROM auto_runs WHERE feature_id = 'feat-auto'`).get() as {
        status: string;
        last_error: string | null;
        completed_at: string | null;
      };
      expect(row.status).toBe('failed');
      expect(row.last_error).toContain('simulated orchestrator crash');
      expect(row.completed_at).not.toBeNull();
    } finally {
      db.close();
    }

    // Follow-up run starts cleanly instead of returning RUN_ALREADY_ACTIVE
    const wtDir = join(dir, '.multi-claude', 'worktrees', 'feat-auto--be-a');
    const retryRes = await executeAutoRun(dbPath, 'feat-auto', {
      createWorktreeAsync: async () => {
        mkdirSync(wtDir, { recursive: true });
        return { worktreePath: wtDir, branchName: 'multi-claude/feat-auto--be-a', baseCommit: 'HEAD' };
      },
      launchWorkerSession: (cfg) => makeMockHandle(cfg, 'completed'),
      getActualDiffAsync: async () => ({ created: ['src/a.ts'], modified: [], deleted: [] }),
      cleanupOnStopAsync: async () => ({ cleaned: true, preserved: [], envelopeCompleted: false }),
    });
    expect(retryRes.ok).toBe(true);
    if (retryRes.ok) expect(retryRes.result.status).toBe('paused');
  });

  it('cleans up claim, attempt, and worker row when Phase A fails after runClaim', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);

    const endAttemptSpy = vi.fn();
    const res = await executeAutoRun(dbPath, 'feat-auto', {
      createWorktreeAsync: async () => {
        throw new Error('git worktree exploded');
      },
      endAttempt: (p, id, reason) => {
        endAttemptSpy(id, reason);
        return { ok: true, command: 'end', result: {}, transitions: [] };
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.status).toBe('failed');
    expect(res.result.packets_failed).toBe(1);
    expect(endAttemptSpy).toHaveBeenCalledWith('feat-auto--be-a', 'failed');

    const db = openDb(dbPath);
    try {
      const worker = db.prepare(`SELECT status, error FROM auto_run_workers WHERE run_id = ?`).get(res.result.run_id) as {
        status: string;
        error: string | null;
      };
      expect(worker.status).toBe('failed');
      expect(worker.error).toContain('git worktree exploded');

      const activeClaim = db.prepare(`SELECT COUNT(*) as cnt FROM claims WHERE packet_id = 'feat-auto--be-a' AND is_active = 1`).get() as { cnt: number };
      expect(activeClaim.cnt).toBe(0);
    } finally {
      db.close();
    }
  });

  it('does not emit packet.verified on verify failure and executes one real retry on retry_once', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);

    const wtDir = join(dir, '.multi-claude', 'worktrees', 'feat-auto--be-a');
    let verifyCalls = 0;
    let launchCalls = 0;
    const events: string[] = [];

    const res = await executeAutoRun(dbPath, 'feat-auto', {
      createWorktreeAsync: async () => {
        mkdirSync(wtDir, { recursive: true });
        return { worktreePath: wtDir, branchName: 'multi-claude/feat-auto--be-a', baseCommit: 'HEAD' };
      },
      launchWorkerSession: (cfg) => {
        launchCalls++;
        return makeMockHandle(cfg, 'completed');
      },
      getActualDiffAsync: async () => ({ created: ['src/a.ts'], modified: [], deleted: [] }),
      cleanupOnStopAsync: async () => ({ cleaned: true, preserved: [], envelopeCompleted: false }),
      verifyWorkerOutputAsync: async () => {
        verifyCalls++;
        if (verifyCalls === 1) {
          return { ok: true, command: 'verify', result: { verdict: 'fail' }, transitions: [] };
        }
        return { ok: true, command: 'verify', result: { verdict: 'pass' }, transitions: [] };
      },
      emitHookEvent: (_dbPath, event, _et, entityId, featureId) => {
        events.push(event);
        const decision = event === 'packet.failed'
          ? {
              action: 'retry_once' as const,
              packets: [entityId],
              role: 'builder',
              model: 'sonnet',
              reason: 'retry once',
              requiresHumanApproval: false,
            }
          : null;
        return {
          decision,
          log: {
            id: `hk-${events.length}`,
            timestamp: new Date().toISOString(),
            event,
            eventEntityId: entityId,
            featureId,
            conditionsJson: '{}',
            ruleMatched: decision ? 'r-retry' : null,
            action: decision?.action ?? null,
            packetsJson: '[]',
            mode: 'autonomous',
            operatorDecision: 'auto',
            executed: false,
            reason: decision?.reason ?? null,
          },
        };
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(launchCalls).toBe(2);
    expect(verifyCalls).toBe(2);
    expect(res.result.packets_merged).toBe(1);
    expect(res.result.packets_failed).toBe(0);
    expect(events).toEqual(['packet.ready', 'packet.failed', 'packet.verified']);

    const db = openDb(dbPath);
    try {
      const worker = db.prepare(`SELECT attempt_number, status FROM auto_run_workers WHERE run_id = ?`).get(res.result.run_id) as {
        attempt_number: number;
        status: string;
      };
      expect(worker.attempt_number).toBe(2);
      expect(worker.status).toBe('completed');
    } finally {
      db.close();
    }
  });

  it('handles runAutoStop and resumeAutoRun error branches cleanly', async () => {
    const { dir, dbPath } = makeTempProject();
    dirs.push(dir);
    seedSinglePacket(dbPath);

    const notFoundResume = await resumeAutoRun(dbPath, 'run-missing');
    expect(notFoundResume.ok).toBe(false);
    if (!notFoundResume.ok) expect(notFoundResume.error_code).toBe('RUN_NOT_FOUND');

    const notFoundStop = await runAutoStop(dbPath, 'run-missing');
    expect(notFoundStop.ok).toBe(false);
    if (!notFoundStop.ok) expect(notFoundStop.error_code).toBe('RUN_NOT_FOUND');

    // Insert a paused run and stop it
    const db = openDb(dbPath);
    try {
      db.prepare(`
        INSERT INTO auto_runs (run_id, feature_id, status, started_at, current_wave, total_waves, pause_gate_type, config_json)
        VALUES ('run-stop-1', 'feat-auto', 'paused', ?, 1, 1, 'custom_gate', '{}')
      `).run(new Date().toISOString());
    } finally {
      db.close();
    }

    const unknownGate = await resumeAutoRun(dbPath, 'run-stop-1');
    expect(unknownGate.ok).toBe(false);
    if (!unknownGate.ok) expect(unknownGate.error_code).toBe('INVALID_STATE');

    const stopped = await runAutoStop(dbPath, 'run-stop-1');
    expect(stopped.ok).toBe(true);
    if (stopped.ok) expect(stopped.result.status).toBe('stopped');

    // Stopping again rejects as RUN_NOT_ACTIVE
    const stopAgain = await runAutoStop(dbPath, 'run-stop-1');
    expect(stopAgain.ok).toBe(false);
    if (!stopAgain.ok) expect(stopAgain.error_code).toBe('RUN_NOT_ACTIVE');

    // Keep unused import check satisfied
    expect(mcfError('x', ERR.DB_ERROR, 'm').ok).toBe(false);
  });
});
