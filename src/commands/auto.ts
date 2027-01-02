import { Command } from 'commander';
import { exec, execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import { openDb, withDb } from '../db/connection.js';
import { mcfError, ERR } from '../lib/errors.js';
import { generateId, nowISO } from '../lib/ids.js';
import { isStringArray, isUnknownArray, parseJsonOrDefault } from '../lib/json-parse.js';
import { runRender } from './render.js';
import { runClaim, runProgress, endAttempt } from './claim.js';
import {
  cleanupOnStop,
  cleanupOnStopAsync,
  resolveContainedWorktreePaths,
  runGitSerialized,
} from '../runtime/cleanup.js';
import {
  getActualDiffAsync,
  reconcileOutputAsync,
  type ActualDiff,
} from '../runtime/reconcile.js';
import { validateArtifactManifest, type ArtifactManifest } from '../schema/submission.js';
import { runSubmit } from './submit.js';
import { runVerify } from './verify.js';
import { runPromote } from './promote.js';
import type { McfResult } from '../types/common.js';
import { runIntegrate } from './integrate.js';
import { launchWorkerSession } from '../runtime/sdk-runtime.js';
import {
  isProcessAlive,
  isStopRequestAcknowledged,
  registerSession,
  requestCrossProcessStop,
  startStopRequestPoller,
  stopAllSessions,
  stopSession,
  unregisterSession,
} from '../runtime/session-registry.js';
import { emitHookEvent } from '../hooks/engine.js';
import type { WorkerConfig, WorkerSessionHandle, WorkerSessionResult, StopReason } from '../runtime/types.js';
import { HandoffStore, migrateHandoffSchema } from '../handoff/index.js';
import { bridgeExecutionPacket } from '../handoff/bridge/execution-to-handoff.js';
import { createHandoff } from '../handoff/api/create-handoff.js';
import { renderHandoff } from '../handoff/api/render-handoff.js';
import { resolveLastValidHandoffForPacket } from '../handoff/api/resolve-handoff.js';
import { createFallbackEvidence, type FallbackEvidence } from '../handoff/bridge/fallback-evidence.js';
import type { HandoffId, HandoffLane } from '../handoff/schema/packet.js';
import type { ModelAdapterName } from '../handoff/api/render-handoff.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const DEFAULT_VERIFY_CONCURRENCY = 4;
const VERIFY_STEP_TIMEOUT_MS = 120_000;

export interface VerificationStep {
  command: string;
  required: boolean;
  pass_condition: string;
}

export interface PacketVerificationSnapshot {
  steps: VerificationStep[];
  allowedFiles: string[];
  forbiddenFiles: string[];
}

// ─── Types ──────────────────────────────────────────────────────

interface WavePacket {
  packet_id: string;
  layer: string;
  role: string;
  playbook_id: string;
  goal: string;
}

interface Wave {
  wave: number;
  packets: WavePacket[];
}

interface PlanResult {
  feature_id: string;
  total_waves: number;
  total_packets: number;
  waves: Wave[];
  human_gates: string[];
}

interface RunResult {
  run_id: string;
  feature_id: string;
  status: string;
  waves_completed: number;
  total_waves: number;
  packets_merged: number;
  packets_failed: number;
  pause_reason?: string;
}

interface StatusResult {
  run_id: string;
  feature_id: string;
  status: string;
  current_wave: number;
  total_waves: number;
  workers: Array<{
    packet_id: string;
    wave: number;
    status: string;
    error?: string;
  }>;
  pause_reason?: string;
}

// ─── Model Routing (canonical, from types/statuses.ts) ──────────

import { getModelForRole } from '../types/statuses.js';
import { resolveHandoffLane } from '../types/roles.js';

// ─── Spine Helpers ──────────────────────────────────────────────

/** Map SDK model string to Handoff Spine adapter name */
function modelToAdapterName(model: string): ModelAdapterName {
  if (model.includes('claude')) return 'claude';
  if (model.includes('gpt') || model.includes('o1') || model.includes('o3') || model.includes('o4')) return 'gpt';
  return 'ollama';
}

/** Map execution or Role-OS specialist role to Handoff Spine lane */
function roleToLane(role: string): HandoffLane {
  return resolveHandoffLane(role);
}

// ─── Constants ──────────────────────────────────────────────────

const LAYER_ORDER: Record<string, number> = {
  contract: 1, backend: 2, state: 3, ui: 4, test: 2, integration: 5, docs: 6,
};

const WORKER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

export interface AutoRunAdapters {
  launchWorkerSession?: (config: WorkerConfig) => WorkerSessionHandle;
  createWorktreeAsync?: (
    repoRoot: string,
    packetId: string,
  ) => Promise<{ worktreePath: string; branchName: string; baseCommit?: string }>;
  getActualDiffAsync?: (worktreePath: string, baseCommit?: string) => Promise<ActualDiff>;
  verifyWorkerOutputAsync?: typeof verifyWorkerOutputAsync;
  emitHookEvent?: typeof emitHookEvent;
  cleanupOnStopAsync?: typeof cleanupOnStopAsync;
  runClaim?: typeof runClaim;
  runProgress?: typeof runProgress;
  runRender?: typeof runRender;
  endAttempt?: typeof endAttempt;
  runPromote?: typeof runPromote;
  stopPollIntervalMs?: number;
}

// ─── Wave Computation ───────────────────────────────────────────

export function computeWaves(dbPath: string, featureId: string): McfResult<PlanResult> {
  return withDb(dbPath, (db) => {
    const feature = db.prepare('SELECT * FROM features WHERE feature_id = ?').get(featureId) as Record<string, unknown> | undefined;
    if (!feature) {
      return mcfError('multi-claude auto plan', ERR.FEATURE_NOT_FOUND, `Feature '${featureId}' not found`, { feature_id: featureId });
    }

    const packets = db.prepare(`
      SELECT packet_id, layer, role, playbook_id, goal, status
      FROM packets WHERE feature_id = ? AND status NOT IN ('merged', 'abandoned', 'superseded')
    `).all(featureId) as Array<WavePacket & { status: string }>;

    if (packets.length === 0) {
      return mcfError('multi-claude auto plan', ERR.NO_CLAIMABLE_PACKETS, 'No actionable packets for this feature', { feature_id: featureId });
    }

    const deps = db.prepare(`
      SELECT pd.packet_id, pd.depends_on_packet_id
      FROM packet_dependencies pd
      JOIN packets p ON p.packet_id = pd.packet_id
      WHERE p.feature_id = ? AND pd.dependency_type = 'hard'
    `).all(featureId) as Array<{ packet_id: string; depends_on_packet_id: string }>;

    const depMap = new Map<string, string[]>();
    for (const p of packets) depMap.set(p.packet_id, []);
    for (const d of deps) {
      const list = depMap.get(d.packet_id);
      if (list) list.push(d.depends_on_packet_id);
    }

    const waves: Wave[] = [];
    const assigned = new Set<string>();
    const donePackets = db.prepare(`
      SELECT packet_id FROM packets WHERE feature_id = ? AND status IN ('verified', 'integrating', 'merged')
    `).all(featureId) as Array<{ packet_id: string }>;
    for (const d of donePackets) assigned.add(d.packet_id);

    let waveNum = 1;
    let remaining = packets.filter(p => !assigned.has(p.packet_id));

    while (remaining.length > 0) {
      const ready: WavePacket[] = [];
      for (const p of remaining) {
        const pDeps = depMap.get(p.packet_id) ?? [];
        if (pDeps.every(d => assigned.has(d))) {
          ready.push({ packet_id: p.packet_id, layer: p.layer, role: p.role, playbook_id: p.playbook_id, goal: p.goal });
        }
      }
      if (ready.length === 0) {
        const cyclicIds = remaining.map(p => p.packet_id);
        return mcfError(
          'multi-claude auto plan',
          ERR.CIRCULAR_DEPENDENCY,
          `Circular or unsatisfiable packet dependencies detected: ${cyclicIds.join(', ')}`,
          { feature_id: featureId, cyclic_packets: cyclicIds },
        );
      }
      ready.sort((a, b) => (LAYER_ORDER[a.layer] ?? 99) - (LAYER_ORDER[b.layer] ?? 99));
      waves.push({ wave: waveNum, packets: ready });
      for (const p of ready) assigned.add(p.packet_id);
      remaining = remaining.filter(p => !assigned.has(p.packet_id));
      waveNum++;
    }

    const humanGates: string[] = [];
    if (feature.status === 'proposed') humanGates.push('feature_approval');
    humanGates.push('merge_approval');

    return {
      ok: true, command: 'multi-claude auto plan',
      result: { feature_id: featureId, total_waves: waves.length, total_packets: waves.reduce((sum, w) => sum + w.packets.length, 0), waves, human_gates: humanGates },
      transitions: [],
    };
  });
}

// ─── Worktree Management ────────────────────────────────────────

function getRepoRoot(dbPath: string): string {
  const mcDir = resolve(dbPath, '..');
  return resolve(mcDir, '..');
}

async function createWorktreeAsync(
  repoRoot: string,
  packetId: string,
): Promise<{ worktreePath: string; branchName: string; baseCommit: string }> {
  const { worktreePath, branchName, worktreesBase } = resolveContainedWorktreePaths(repoRoot, packetId);

  return runGitSerialized(repoRoot, async () => {
    if (existsSync(worktreePath)) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoRoot });
      } catch { /* ignore */ }
    }
    try {
      await execFileAsync('git', ['branch', '-D', '--', branchName], { cwd: repoRoot });
    } catch { /* ignore */ }

    mkdirSync(worktreesBase, { recursive: true });
    await execFileAsync('git', ['worktree', 'add', '-b', branchName, '--', worktreePath], { cwd: repoRoot });

    let baseCommit: string;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf-8' });
      baseCommit = stdout.trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to resolve worktree base commit for '${packetId}': ${msg}`);
    }

    if (!baseCommit) {
      throw new Error(`Empty base commit returned by git rev-parse HEAD for '${packetId}'`);
    }

    return { worktreePath, branchName, baseCommit };
  });
}

// cleanupWorktree reserved for future use — currently called externally
export function cleanupWorktree(repoRoot: string, packetId: string): void {
  const { worktreePath, branchName } = resolveContainedWorktreePaths(repoRoot, packetId);
  try {
    execFileSync('git', ['worktree', 'remove', '--force', '--', worktreePath], { cwd: repoRoot, stdio: 'pipe' });
  } catch { /* ignore */ }
  try {
    execFileSync('git', ['branch', '-D', '--', branchName], { cwd: repoRoot, stdio: 'pipe' });
  } catch { /* ignore */ }
}

/**
 * Snapshot trusted verification commands & file-scope rules BEFORE launching workers
 * so workers cannot tamper with execution.db to alter verification steps or scopes.
 */
export function snapshotPacketVerification(
  db: Database.Database,
  packetId: string,
): PacketVerificationSnapshot {
  let steps: VerificationStep[] = [];
  let allowedFiles: string[] = [];
  let forbiddenFiles: string[] = [];

  const packet = db.prepare(
    'SELECT verification_profile_id, verification_overrides, allowed_files, forbidden_files FROM packets WHERE packet_id = ?',
  ).get(packetId) as {
    verification_profile_id: string;
    verification_overrides: string | null;
    allowed_files: string;
    forbidden_files: string;
  } | undefined;

  if (packet) {
    allowedFiles = parseJsonOrDefault(packet.allowed_files, isStringArray, []);
    forbiddenFiles = parseJsonOrDefault(packet.forbidden_files, isStringArray, []);

    const profile = db.prepare(
      'SELECT steps FROM verification_profiles WHERE verification_profile_id = ?',
    ).get(packet.verification_profile_id) as { steps: string } | undefined;

    if (profile) {
      const parsed = parseJsonOrDefault(profile.steps, isUnknownArray, []);
      steps = parsed as VerificationStep[];
    }
    if (packet.verification_overrides) {
      const overrides = parseJsonOrDefault(packet.verification_overrides, isUnknownArray, []);
      steps = [...steps, ...(overrides as VerificationStep[])];
    }
  }

  return { steps, allowedFiles, forbiddenFiles };
}

/**
 * Execute an array of async tasks with bounded concurrency.
 */
export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runner(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx]!, idx);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(runners);
  return results;
}

// ─── SDK Worker Session (via runtime adapter) ──────────────────

/** Map StopReason from runtime adapter to auto outcome */
function stopReasonToOutcome(stopReason: WorkerSessionResult['stopReason']): 'complete' | 'error' | 'timeout' {
  switch (stopReason) {
    case 'completed': return 'complete';
    case 'timed_out': return 'timeout';
    case 'stopped': return 'error'; // stopped is a controlled interruption
    default: return 'error';
  }
}

/** Map StopReason (or crash) to valid SQLite packet_attempts.end_reason CHECK values */
function stopReasonToAttemptEndReason(stopReason: StopReason | 'crashed'): 'failed' | 'expired' | 'abandoned' {
  switch (stopReason) {
    case 'timed_out': return 'expired';
    case 'stopped': return 'abandoned';
    default: return 'failed';
  }
}

// ─── Submit & Verify Worker Output ──────────────────────────────

interface PrecomputedPacketOutput {
  artifactsJson?: string;
  writebackJson?: string;
  manifest?: ArtifactManifest;
  actualDiff?: ActualDiff;
  diffError?: string;
  missingArtifacts?: boolean;
  missingWriteback?: boolean;
}

function submitWorkerOutput(
  dbPath: string,
  packetId: string,
  outputDir: string,
  workerId: string,
  worktreePath?: string,
  baseCommit?: string,
  precomputed?: PrecomputedPacketOutput,
  sharedDb?: Database.Database,
): McfResult<{ submission_id: string }> {
  const artifactsPath = join(outputDir, 'artifacts.json');
  const writebackPath = join(outputDir, 'writeback.json');

  let artifactsJson = precomputed?.artifactsJson;
  let writebackJson = precomputed?.writebackJson;

  if (precomputed?.missingArtifacts || (!artifactsJson && !existsSync(artifactsPath))) {
    return mcfError('multi-claude auto run', ERR.INVALID_ARTIFACTS, `No artifacts.json found for ${packetId}`, { packet_id: packetId, output_dir: outputDir });
  }
  if (precomputed?.missingWriteback || (!writebackJson && !existsSync(writebackPath))) {
    return mcfError('multi-claude auto run', ERR.INVALID_WRITEBACK, `No writeback.json found for ${packetId}`, { packet_id: packetId, output_dir: outputDir });
  }

  if (precomputed?.diffError) {
    return mcfError('multi-claude auto run', ERR.WORKTREE_FAILED, `Worktree diff reconciliation failed: ${precomputed.diffError}`, { packet_id: packetId, worktree_path: worktreePath });
  }

  // Read file CONTENTS — runSubmit expects JSON strings, not file paths
  if (artifactsJson === undefined) {
    artifactsJson = readFileSync(artifactsPath, 'utf-8');
  }
  if (writebackJson === undefined) {
    writebackJson = readFileSync(writebackPath, 'utf-8');
  }

  return runSubmit(
    dbPath,
    packetId,
    workerId,
    artifactsJson,
    writebackJson,
    true,
    `Auto-submitted by multi-claude auto for ${packetId}`,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    worktreePath,
    baseCommit,
    {
      precomputedDiff: precomputed?.actualDiff,
      db: sharedDb,
      emitHooks: false,
    },
  );
}

export async function verifyWorkerOutputAsync(
  dbPath: string,
  packetId: string,
  repoRoot: string,
  worktreePath: string,
  trustedSnapshot?: PacketVerificationSnapshot,
  baseCommit?: string,
  precomputed?: { actualDiff?: ActualDiff; manifest?: ArtifactManifest },
): Promise<McfResult<{ verdict: string }>> {
  let snapshot = trustedSnapshot;
  if (!snapshot) {
    snapshot = withDb(dbPath, (db) => snapshotPacketVerification(db, packetId));
  }

  const verificationSteps = snapshot.steps;
  const checks: Record<string, boolean> = {};
  const failures: string[] = [];

  if (verificationSteps.length === 0) {
    checks['artifacts_present'] = true;
    checks['writeback_present'] = true;
  }

  for (const step of verificationSteps) {
    try {
      await execAsync(step.command, { cwd: worktreePath, timeout: VERIFY_STEP_TIMEOUT_MS });
      checks[step.command] = true;
    } catch (err) {
      checks[step.command] = false;
      if (step.required) {
        failures.push(`${step.command}: ${(err as Error).message?.slice(0, 200)}`);
      }
    }
  }

  // Real worktree diff reconciliation — reuses precomputed diff & manifest when provided
  const { outputDir } = resolveContainedWorktreePaths(repoRoot, packetId);
  const reconciliation = await reconcileOutputAsync(
    worktreePath,
    outputDir,
    snapshot.allowedFiles,
    snapshot.forbiddenFiles,
    baseCommit,
    precomputed,
  );
  checks['no_forbidden_files'] = reconciliation.pass;
  if (!reconciliation.pass) {
    for (const err of reconciliation.errors) {
      failures.push(`reconcile: ${err}`);
    }
  }
  checks['writeback_complete'] = true;

  const verdict = failures.length === 0 ? 'pass' : 'fail';
  const checksJson = JSON.stringify(checks);
  const checksPath = join(outputDir, 'checks.json');
  writeFileSync(checksPath, checksJson, 'utf-8');

  return runVerify(
    dbPath,
    packetId,
    'auto-verifier',
    'verifier-checklist',
    checksJson,
    verdict as 'pass' | 'fail',
    verdict === 'pass'
      ? 'Automated verification: all checks passed'
      : `Automated verification failed: ${failures.join('; ')}`,
    failures.length > 0 ? JSON.stringify(failures) : undefined,
    undefined,
    undefined,
    { emitHooks: false },
  );
}

// ─── Main Run Logic ─────────────────────────────────────────────

export async function executeAutoRun(
  dbPath: string,
  featureId: string,
  adapters: AutoRunAdapters = {},
): Promise<McfResult<RunResult>> {
  const repoRoot = getRepoRoot(dbPath);
  const launchWorkerFn = adapters.launchWorkerSession ?? launchWorkerSession;
  const createWorktreeFn = adapters.createWorktreeAsync ?? createWorktreeAsync;
  const getDiffAsyncFn = adapters.getActualDiffAsync ?? getActualDiffAsync;
  const verifyWorkerFn = adapters.verifyWorkerOutputAsync ?? verifyWorkerOutputAsync;
  const emitHookFn = adapters.emitHookEvent ?? emitHookEvent;
  const cleanupOnStopFn = adapters.cleanupOnStopAsync ?? cleanupOnStopAsync;
  const claimFn = adapters.runClaim ?? runClaim;
  const progressFn = adapters.runProgress ?? runProgress;
  const renderFn = adapters.runRender ?? runRender;
  const endAttemptFn = adapters.endAttempt ?? endAttempt;
  const promoteFn = adapters.runPromote ?? runPromote;

  // 1. Compute waves
  const planResult = computeWaves(dbPath, featureId);
  if (!planResult.ok) return planResult;
  const plan = planResult.result;

  // 2. Open ONE shared SQLite connection for the entire run and migrate handoff schema ONCE
  const db = openDb(dbPath);
  let runId: string | null = null;
  let stopPoller: { stop: () => void } | null = null;
  let signalHandler: (() => void) | null = null;

  try {
    migrateHandoffSchema(db);
    const handoffStore = new HandoffStore(db);

    const activeRun = db.prepare(`
      SELECT run_id FROM auto_runs WHERE feature_id = ? AND status IN ('planned', 'running', 'paused', 'completing')
    `).get(featureId) as { run_id: string } | undefined;

    if (activeRun) {
      return mcfError('multi-claude auto run', ERR.RUN_ALREADY_ACTIVE, `Feature '${featureId}' already has active run '${activeRun.run_id}'`, { run_id: activeRun.run_id });
    }

    // 3. Create run record + all worker rows in ONE transaction
    runId = generateId('run');
    const currentRunId = runId;
    const now = nowISO();

    const insertRun = db.prepare(`INSERT INTO auto_runs (run_id, feature_id, status, started_at, total_waves, config_json) VALUES (?, ?, 'running', ?, ?, '{}')`);
    const insertWorker = db.prepare(`INSERT INTO auto_run_workers (worker_id, run_id, packet_id, wave, status) VALUES (?, ?, ?, ?, 'pending')`);
    db.transaction(() => {
      insertRun.run(currentRunId, featureId, now, plan.total_waves);
      for (const wave of plan.waves) {
        for (const pkt of wave.packets) {
          insertWorker.run(generateId('wkr'), currentRunId, pkt.packet_id, wave.wave);
        }
      }
    })();

    // Start cross-process stop-request poller reusing the open DB handle (zero reopen/DDL churn)
    let stopRequested = false;
    stopPoller = startStopRequestPoller(db, currentRunId, adapters.stopPollIntervalMs ?? 250, () => {
      stopRequested = true;
    });
    signalHandler = () => {
      stopAllSessions(currentRunId);
    };
    process.on('SIGINT', signalHandler);
    process.on('SIGTERM', signalHandler);

    // Snapshot trusted verification_profiles commands & scope rules BEFORE launching any worker
    const trustedVerificationSnapshots = new Map<string, PacketVerificationSnapshot>();
    for (const wave of plan.waves) {
      for (const pkt of wave.packets) {
        trustedVerificationSnapshots.set(pkt.packet_id, snapshotPacketVerification(db, pkt.packet_id));
      }
    }

    // 4. Execute waves
    let packetsMerged = 0;
    let packetsFailed = 0;
    let pauseReason: string | undefined;
    let completedWaves = 0;
    const retriedPackets = new Set<string>();

    console.error(`[multi-claude auto] Starting run ${currentRunId} for feature ${featureId}`);
    console.error(`[multi-claude auto] ${plan.total_waves} waves, ${plan.total_packets} packets`);

    interface PreparedPacket {
      pkt: WavePacket;
      model: string;
      packetMarkdown: string;
      worktreePath: string;
      branchName: string;
      baseCommit?: string;
      outputDir: string;
      spineHandoffId?: string;
      spineRenderEventId?: number;
      verificationSnapshot: PacketVerificationSnapshot;
    }

    const updateWorkerStartStmt = db.prepare(
      `UPDATE auto_run_workers SET status = 'running', process_pid = ?, started_at = ?, worktree_path = ?, branch_name = ?, output_dir = ? WHERE run_id = ? AND packet_id = ?`,
    );
    const updateWorkerDoneStmt = db.prepare(
      `UPDATE auto_run_workers SET status = ?, completed_at = ?, error = ? WHERE run_id = ? AND packet_id = ?`,
    );
    const updateWorkerRetryingStmt = db.prepare(
      `UPDATE auto_run_workers SET status = 'retrying', attempt_number = attempt_number + 1, error = NULL, completed_at = NULL WHERE run_id = ? AND packet_id = ?`,
    );
    const getWritebackReqStmt = db.prepare(
      `SELECT knowledge_writeback_required FROM packets WHERE packet_id = ?`,
    );
    const getLatestSubmissionStmt = db.prepare(
      `SELECT submission_id FROM packet_submissions WHERE packet_id = ? ORDER BY submitted_at DESC LIMIT 1`,
    );

    const markWorkerPhaseAFailed = (packetId: string, errorMsg: string, hasClaim: boolean): void => {
      if (hasClaim) {
        try {
          endAttemptFn(dbPath, packetId, 'failed');
        } catch { /* best-effort attempt cleanup */ }
        // Release active claim and move packet out of claimed/in_progress so it is not stuck
        try {
          const ts = nowISO();
          db.prepare(`UPDATE claims SET is_active = 0, released_at = ?, release_reason = 'failed' WHERE packet_id = ? AND is_active = 1`).run(ts, packetId);
          db.prepare(`UPDATE packets SET status = 'failed', updated_at = ? WHERE packet_id = ? AND status IN ('claimed', 'in_progress')`).run(ts, packetId);
        } catch { /* best-effort claim cleanup */ }
      }
      updateWorkerDoneStmt.run('failed', nowISO(), errorMsg, currentRunId, packetId);
    };

    const prepareSinglePacket = async (
      pkt: WavePacket,
      skipPreLaunchHook: boolean,
    ): Promise<{ ok: true; item: PreparedPacket } | { ok: false; skipped?: boolean; paused?: boolean }> => {
      if (!skipPreLaunchHook) {
        const hookResult = emitHookFn(dbPath, 'packet.ready', 'packet', pkt.packet_id, featureId, 'autonomous');
        if (hookResult.decision?.action === 'stay_single') {
          console.error(`[multi-claude auto] Hook says stay_single for ${pkt.packet_id} — skipping worker launch`);
          return { ok: false, skipped: true };
        } else if (hookResult.decision?.action === 'escalate') {
          console.error(`[multi-claude auto] Hook says escalate_human for ${pkt.packet_id} — pausing run`);
          pauseReason = `retry_limit_exceeded:${pkt.packet_id}`;
          return { ok: false, paused: true };
        }
      }

      // Claim
      const claimResult = claimFn(
        dbPath,
        pkt.packet_id,
        `auto-${pkt.role}`,
        `auto-run-${currentRunId}`,
        undefined,
        undefined,
        undefined,
        { emitHooks: false },
      );
      if (!claimResult.ok) {
        console.error(`[multi-claude auto] Failed to claim ${pkt.packet_id}: ${claimResult.message}`);
        markWorkerPhaseAFailed(pkt.packet_id, `Claim failed: ${claimResult.message}`, false);
        return { ok: false };
      }

      // Progress
      const progResult = progressFn(dbPath, pkt.packet_id, `auto-${pkt.role}`);
      if (!progResult.ok) {
        console.error(`[multi-claude auto] Failed to progress ${pkt.packet_id}: ${progResult.message}`);
        markWorkerPhaseAFailed(pkt.packet_id, `Progress failed: ${progResult.message}`, true);
        return { ok: false };
      }

      // Render packet — Handoff Spine path using the shared DB connection
      const model = getModelForRole(pkt.role);
      let packetMarkdown = '';
      let spineHandoffId: string | undefined;
      let spineRenderEventId: number | undefined;
      let fallbackEvidence: FallbackEvidence | undefined;

      const priorHandoff = resolveLastValidHandoffForPacket(
        handoffStore, pkt.packet_id, featureId,
      );

      if (priorHandoff.ok) {
        spineHandoffId = priorHandoff.packet.handoffId;

        const recoveryRender = renderHandoff(handoffStore, {
          handoffId: priorHandoff.packet.handoffId as HandoffId,
          version: priorHandoff.resolvedVersion,
          role: 'recovery',
          model: modelToAdapterName(model),
        });

        if (recoveryRender.ok) {
          const parts = [recoveryRender.context.system];
          if (recoveryRender.context.developer) parts.push(recoveryRender.context.developer);
          packetMarkdown = parts.join('\n\n');
          spineRenderEventId = recoveryRender.renderEventId;

          handoffStore.insertUse({
            handoffId: priorHandoff.packet.handoffId,
            packetVersion: priorHandoff.resolvedVersion,
            renderEventId: recoveryRender.renderEventId,
            consumerRunId: currentRunId,
            consumerRole: `recovery:${pkt.role}`,
            usedAt: nowISO(),
          });

          const rollbackNote = priorHandoff.isRollback
            ? ` (rolled back from v${priorHandoff.packet.packetVersion}, skipped ${priorHandoff.skippedVersions} invalidated)`
            : '';
          console.error(`[multi-claude auto] Recovery render OK for ${pkt.packet_id} → handoff ${spineHandoffId} v${priorHandoff.resolvedVersion}${rollbackNote}`);
        } else {
          console.error(`[multi-claude auto] Recovery render failed for ${pkt.packet_id}: ${recoveryRender.error}`);
          fallbackEvidence = createFallbackEvidence(
            pkt.packet_id, currentRunId, 'spine_render_failed',
            `Recovery render failed: ${recoveryRender.error}`,
            'fresh_spine_render',
            { attemptedHandoffId: spineHandoffId, attemptedVersion: priorHandoff.resolvedVersion },
          );
          spineHandoffId = undefined;
        }
      }

      if (!spineHandoffId) {
        const bridgeResult = bridgeExecutionPacket({
          db,
          packetId: pkt.packet_id,
          runId: currentRunId,
          repoRoot,
          lane: roleToLane(pkt.role),
        });

        if (bridgeResult.ok) {
          const handoffResult = createHandoff(handoffStore, bridgeResult.input);
          spineHandoffId = handoffResult.packet.handoffId;

          const spineRender = renderHandoff(handoffStore, {
            handoffId: handoffResult.packet.handoffId as HandoffId,
            role: roleToLane(pkt.role),
            model: modelToAdapterName(model),
          });

          if (spineRender.ok) {
            const parts = [spineRender.context.system];
            if (spineRender.context.developer) parts.push(spineRender.context.developer);
            packetMarkdown = parts.join('\n\n');
            spineRenderEventId = spineRender.renderEventId;

            handoffStore.insertUse({
              handoffId: handoffResult.packet.handoffId,
              packetVersion: handoffResult.packet.packetVersion,
              renderEventId: spineRender.renderEventId,
              consumerRunId: currentRunId,
              consumerRole: pkt.role,
              usedAt: nowISO(),
            });

            console.error(`[multi-claude auto] Spine render OK for ${pkt.packet_id} → handoff ${spineHandoffId}`);
          } else {
            fallbackEvidence = fallbackEvidence ?? createFallbackEvidence(
              pkt.packet_id, currentRunId, 'spine_render_failed',
              `Spine render failed: ${spineRender.error}`, 'legacy_render',
            );
            spineHandoffId = undefined;
          }
        } else {
          fallbackEvidence = fallbackEvidence ?? createFallbackEvidence(
            pkt.packet_id, currentRunId, 'bridge_failed',
            `Bridge failed: ${bridgeResult.error}`, 'legacy_render',
          );
        }

        if (!spineHandoffId) {
          console.error(`[multi-claude auto] FALLBACK for ${pkt.packet_id}: ${fallbackEvidence?.reason} — ${fallbackEvidence?.detail}`);
          const legacyResult = renderFn(dbPath, pkt.packet_id);
          if (!legacyResult.ok) {
            console.error(`[multi-claude auto] Legacy render also failed: ${legacyResult.message}`);
            markWorkerPhaseAFailed(pkt.packet_id, `Render failed: ${legacyResult.message}`, true);
            return { ok: false };
          }
          packetMarkdown = legacyResult.result.markdown;
        }
      }

      // Async worktree creation (serialized git ref updates, non-blocking)
      let wt: { worktreePath: string; branchName: string; baseCommit?: string };
      try {
        wt = await createWorktreeFn(repoRoot, pkt.packet_id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[multi-claude auto] Failed to create worktree for ${pkt.packet_id}: ${msg}`);
        markWorkerPhaseAFailed(pkt.packet_id, `Worktree failed: ${msg}`, true);
        return { ok: false };
      }

      // Set up contained output directory
      const { outputDir } = resolveContainedWorktreePaths(repoRoot, pkt.packet_id);
      mkdirSync(outputDir, { recursive: true });

      if (fallbackEvidence) {
        writeFileSync(
          join(outputDir, 'fallback-evidence.json'),
          JSON.stringify(fallbackEvidence, null, 2),
          'utf-8',
        );
      }

      // Update worker record on shared DB (with live process_pid)
      updateWorkerStartStmt.run(process.pid, nowISO(), wt.worktreePath, wt.branchName, outputDir, currentRunId, pkt.packet_id);

      const verificationSnapshot = trustedVerificationSnapshots.get(pkt.packet_id)
        ?? snapshotPacketVerification(db, pkt.packet_id);

      return {
        ok: true,
        item: {
          pkt,
          model,
          packetMarkdown,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          baseCommit: wt.baseCommit,
          outputDir,
          spineHandoffId,
          spineRenderEventId,
          verificationSnapshot,
        },
      };
    };

    const precomputePacketOutputAsync = async (
      item: PreparedPacket,
      sessionResult: WorkerSessionResult,
    ): Promise<PrecomputedPacketOutput> => {
      const out: PrecomputedPacketOutput = {};
      const artifactsPath = join(sessionResult.outputDir, 'artifacts.json');
      const writebackPath = join(sessionResult.outputDir, 'writeback.json');

      const [artRes, wbRes, diffRes] = await Promise.all([
        readFile(artifactsPath, 'utf-8').then(
          (text) => ({ ok: true as const, text }),
          () => ({ ok: false as const }),
        ),
        readFile(writebackPath, 'utf-8').then(
          (text) => ({ ok: true as const, text }),
          () => ({ ok: false as const }),
        ),
        getDiffAsyncFn(sessionResult.worktreePath, item.baseCommit).then(
          (diff) => ({ ok: true as const, diff }),
          (err) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }),
        ),
      ]);

      if (!artRes.ok) {
        out.missingArtifacts = true;
      } else {
        out.artifactsJson = artRes.text;
        const validated = validateArtifactManifest(artRes.text);
        if ('manifest' in validated) {
          out.manifest = validated.manifest;
        }
      }

      if (!wbRes.ok) {
        out.missingWriteback = true;
      } else {
        out.writebackJson = wbRes.text;
      }

      if (diffRes.ok) {
        out.actualDiff = diffRes.diff;
      } else {
        out.diffError = diffRes.error;
      }

      return out;
    };

    const launchPreparedItem = (item: PreparedPacket): WorkerSessionHandle => {
      console.error(`[multi-claude auto] Launching SDK worker for ${item.pkt.packet_id} (${item.model}) via runtime adapter`);
      const handle = launchWorkerFn({
        packetId: item.pkt.packet_id,
        role: item.pkt.role,
        model: item.model,
        worktreePath: item.worktreePath,
        outputDir: item.outputDir,
        packetMarkdown: item.packetMarkdown,
        allowedTools: [], // runtime adapter uses fail-closed getToolProfile internally
        allowedVerificationCommands: item.verificationSnapshot.steps.map(s => s.command),
        maxTurns: 50,
        maxBudgetUsd: 5.0,
        timeoutMs: WORKER_TIMEOUT_MS,
        handoffId: item.spineHandoffId,
        renderEventId: item.spineRenderEventId,
      });
      registerSession(currentRunId, handle);
      return handle;
    };

    const runRetryOnce = async (pkt: WavePacket): Promise<boolean> => {
      retriedPackets.add(pkt.packet_id);
      updateWorkerRetryingStmt.run(currentRunId, pkt.packet_id);
      // Release any lingering active claim and reset packet to ready so it can be claimed again
      const retryResetTs = nowISO();
      db.transaction(() => {
        db.prepare(`UPDATE claims SET is_active = 0, released_at = ?, release_reason = 'failed' WHERE packet_id = ? AND is_active = 1`).run(retryResetTs, pkt.packet_id);
        db.prepare(`UPDATE packets SET status = 'ready', updated_at = ? WHERE packet_id = ?`).run(retryResetTs, pkt.packet_id);
      })();

      const prep = await prepareSinglePacket(pkt, true);
      if (!prep.ok) return false;

      const handle = launchPreparedItem(prep.item);
      let sessionResult: WorkerSessionResult | null = null;
      let retryError: string | undefined;
      try {
        sessionResult = await handle.promise;
      } catch (err) {
        retryError = String(err);
      } finally {
        unregisterSession(currentRunId, pkt.packet_id);
      }

      const outcome = sessionResult ? stopReasonToOutcome(sessionResult.stopReason) : 'error';
      const error = sessionResult?.error ?? retryError;

      updateWorkerDoneStmt.run(
        outcome === 'complete' ? 'completed' : outcome === 'timeout' ? 'timed_out' : 'failed',
        nowISO(),
        error ?? null,
        currentRunId,
        pkt.packet_id,
      );

      let passed = false;
      if (outcome === 'complete' && sessionResult) {
        const precomputed = await precomputePacketOutputAsync(prep.item, sessionResult);
        const submitResult = submitWorkerOutput(
          dbPath,
          pkt.packet_id,
          sessionResult.outputDir,
          `auto-${pkt.role}`,
          sessionResult.worktreePath,
          prep.item.baseCommit,
          precomputed,
          db,
        );
        if (submitResult.ok) {
          const verifyResult = await verifyWorkerFn(
            dbPath,
            pkt.packet_id,
            repoRoot,
            sessionResult.worktreePath,
            prep.item.verificationSnapshot,
            prep.item.baseCommit,
            { actualDiff: precomputed.actualDiff, manifest: precomputed.manifest },
          );
          if (verifyResult.ok && verifyResult.result.verdict === 'pass') {
            emitHookFn(dbPath, 'packet.verified', 'packet', pkt.packet_id, featureId, 'autonomous');
            const pktRow = getWritebackReqStmt.get(pkt.packet_id) as { knowledge_writeback_required: number } | undefined;
            if (pktRow?.knowledge_writeback_required) {
              const submission = getLatestSubmissionStmt.get(pkt.packet_id) as { submission_id: string } | undefined;
              if (submission) {
                promoteFn(dbPath, pkt.packet_id, submission.submission_id, 'auto-knowledge', `Auto-promoted for ${pkt.packet_id}`);
              }
            }
            passed = true;
          } else {
            emitHookFn(dbPath, 'packet.failed', 'packet', pkt.packet_id, featureId, 'autonomous');
          }
        } else {
          endAttemptFn(dbPath, pkt.packet_id, 'failed');
          emitHookFn(dbPath, 'packet.failed', 'packet', pkt.packet_id, featureId, 'autonomous');
        }
      } else {
        endAttemptFn(dbPath, pkt.packet_id, stopReasonToAttemptEndReason(sessionResult?.stopReason ?? 'crashed'));
        emitHookFn(dbPath, 'packet.failed', 'packet', pkt.packet_id, featureId, 'autonomous');
      }

      const reason: StopReason = passed ? 'completed' : (sessionResult?.stopReason ?? 'failed');
      await cleanupOnStopFn(repoRoot, pkt.packet_id, reason, dbPath, undefined);
      return passed;
    };

    for (const wave of plan.waves) {
      console.error(`\n[multi-claude auto] === Wave ${wave.wave}/${plan.total_waves} ===`);
      console.error(`[multi-claude auto] Launching ${wave.packets.length} worker(s): ${wave.packets.map(p => p.packet_id).join(', ')}`);

      // Phase A: Async Prepare — claims, handoff render, worktree creation, output dirs
      const prepared: PreparedPacket[] = [];

      for (const pkt of wave.packets) {
        const prep = await prepareSinglePacket(pkt, false);
        if (prep.ok) {
          prepared.push(prep.item);
        } else if (prep.paused) {
          break;
        } else if (!prep.skipped) {
          packetsFailed++;
        }
      }

      // Phase B: Launch all prepared SDK workers AFTER all worktrees exist
      const handles: Array<{ handle: WorkerSessionHandle; item: PreparedPacket }> = [];
      for (const item of prepared) {
        const handle = launchPreparedItem(item);
        handles.push({ handle, item });
      }

      // Wait for all workers in this wave to complete (parallel execution)
      const results = await Promise.allSettled(handles.map(h => h.handle.promise));

      // Phase C: Single-pass async diff precomputation, submission, and bounded verification
      const completedEntries: Array<{
        index: number;
        item: PreparedPacket;
        sessionResult: WorkerSessionResult;
      }> = [];

      for (let i = 0; i < results.length; i++) {
        const settled = results[i]!;
        const { item } = handles[i]!;
        const { pkt } = item;
        const packetId = pkt.packet_id;

        unregisterSession(currentRunId, packetId);

        const sessionResult: WorkerSessionResult | null = settled.status === 'fulfilled' ? settled.value : null;
        const outcome = sessionResult ? stopReasonToOutcome(sessionResult.stopReason) : 'error';
        const error = sessionResult?.error ?? (settled.status === 'rejected' ? String((settled as PromiseRejectedResult).reason) : undefined);

        console.error(`[multi-claude auto] Worker ${packetId}: ${outcome} (stopReason: ${sessionResult?.stopReason ?? 'unknown'})`);

        updateWorkerDoneStmt.run(
          outcome === 'complete' ? 'completed' : outcome === 'timeout' ? 'timed_out' : 'failed',
          nowISO(),
          error ?? null,
          currentRunId,
          packetId,
        );

        if (outcome === 'complete' && sessionResult) {
          completedEntries.push({ index: i, item, sessionResult });
        } else {
          endAttemptFn(dbPath, packetId, stopReasonToAttemptEndReason(sessionResult?.stopReason ?? 'crashed'));
          console.error(`[multi-claude auto] Worker ${outcome} for ${packetId}: ${error ?? 'unknown'}`);
          emitHookFn(dbPath, 'packet.failed', 'packet', packetId, featureId, 'autonomous');
          packetsFailed++;
        }
      }

      // Precompute async diffs & output files ONCE per completed packet with bounded concurrency
      const precomputedOutputs = await runWithConcurrency(
        completedEntries,
        DEFAULT_VERIFY_CONCURRENCY,
        async (entry) => ({
          entry,
          precomputed: await precomputePacketOutputAsync(entry.item, entry.sessionResult),
        }),
      );

      const pendingVerifications: Array<{
        item: PreparedPacket;
        sessionResult: WorkerSessionResult;
        precomputed: PrecomputedPacketOutput;
      }> = [];

      for (const { entry, precomputed } of precomputedOutputs) {
        const { item, sessionResult } = entry;
        const packetId = item.pkt.packet_id;
        const submitResult = submitWorkerOutput(
          dbPath,
          packetId,
          sessionResult.outputDir,
          `auto-${item.pkt.role}`,
          sessionResult.worktreePath,
          item.baseCommit,
          precomputed,
          db,
        );
        if (submitResult.ok) {
          console.error(`[multi-claude auto] Submitted ${packetId}`);
          pendingVerifications.push({ item, sessionResult, precomputed });
        } else {
          endAttemptFn(dbPath, packetId, 'failed');
          console.error(`[multi-claude auto] Submit failed for ${packetId}: ${submitResult.message}`);
          emitHookFn(dbPath, 'packet.failed', 'packet', packetId, featureId, 'autonomous');
          packetsFailed++;
        }
      }

      // Run async verification with bounded concurrency (default 4) reusing precomputed diffs & manifests
      const verificationOutcomes = await runWithConcurrency(
        pendingVerifications,
        DEFAULT_VERIFY_CONCURRENCY,
        async ({ item, sessionResult, precomputed }) => {
          const verifyResult = await verifyWorkerFn(
            dbPath,
            item.pkt.packet_id,
            repoRoot,
            sessionResult.worktreePath,
            item.verificationSnapshot,
            item.baseCommit,
            { actualDiff: precomputed.actualDiff, manifest: precomputed.manifest },
          );
          return { item, verifyResult };
        },
      );

      const verifiedPacketIds = new Set<string>();
      const retriedAndHandled = new Set<string>();

      for (const { item, verifyResult } of verificationOutcomes) {
        const packetId = item.pkt.packet_id;
        if (verifyResult.ok && verifyResult.result.verdict === 'pass') {
          console.error(`[multi-claude auto] Verified ${packetId}: pass`);
          verifiedPacketIds.add(packetId);
          emitHookFn(dbPath, 'packet.verified', 'packet', packetId, featureId, 'autonomous');

          const pktRow = getWritebackReqStmt.get(packetId) as { knowledge_writeback_required: number } | undefined;
          if (pktRow?.knowledge_writeback_required) {
            const submission = getLatestSubmissionStmt.get(packetId) as { submission_id: string } | undefined;
            if (submission) {
              promoteFn(dbPath, packetId, submission.submission_id, 'auto-knowledge', `Auto-promoted for ${packetId}`);
              console.error(`[multi-claude auto] Promoted knowledge for ${packetId}`);
            }
          }
          packetsMerged++;
        } else {
          console.error(`[multi-claude auto] Verify failed for ${packetId}`);
          const retryHook = emitHookFn(dbPath, 'packet.failed', 'packet', packetId, featureId, 'autonomous');
          if (!stopRequested && retryHook.decision?.action === 'retry_once' && !retriedPackets.has(packetId)) {
            console.error(`[multi-claude auto] Retrying ${packetId} (hook: retry_once)`);
            retriedAndHandled.add(packetId);
            const retryPassed = await runRetryOnce(item.pkt);
            if (retryPassed) {
              packetsMerged++;
            } else {
              packetsFailed++;
            }
          } else {
            packetsFailed++;
          }
        }
      }

      // Phase D: Async post-wave cleanup (serialized git removals, non-blocking)
      await Promise.all(
        results.map((settled, i) => {
          const pktId = handles[i]!.item.pkt.packet_id;
          if (retriedAndHandled.has(pktId)) return Promise.resolve();
          const sessionResult: WorkerSessionResult | null = settled.status === 'fulfilled' ? settled.value : null;
          const reason: StopReason = verifiedPacketIds.has(pktId)
            ? 'completed'
            : (sessionResult?.stopReason && sessionResult.stopReason !== 'completed' ? sessionResult.stopReason : 'failed');
          return cleanupOnStopFn(repoRoot, pktId, reason, dbPath, undefined);
        }),
      );

      // Update wave progress on shared DB
      db.prepare('UPDATE auto_runs SET current_wave = ? WHERE run_id = ?').run(wave.wave, currentRunId);

      if (pauseReason || stopRequested) break;
      if (packetsFailed > 0) {
        console.error(`[multi-claude auto] ${packetsFailed} packet(s) failed in wave ${wave.wave}`);
        break;
      }

      completedWaves = wave.wave;
      console.error(`[multi-claude auto] Wave ${wave.wave} complete`);
    }

    // 5. Integration phase — real integrating → merged path
    if (!stopRequested && packetsFailed === 0 && !pauseReason) {
      console.error(`\n[multi-claude auto] === Integration phase ===`);
      console.error(`[multi-claude auto] Pausing for merge approval (human gate)`);

      db.prepare('UPDATE auto_runs SET status = ?, pause_reason = ?, pause_gate_type = ? WHERE run_id = ?')
        .run('paused', 'Merge approval required', 'merge_approval', currentRunId);

      pauseReason = 'merge_approval_required';
    }

    // 6. Final status on shared DB
    const finalStatus = stopRequested ? 'stopped' : packetsFailed > 0 ? 'failed' : (pauseReason ? 'paused' : 'complete');
    db.prepare('UPDATE auto_runs SET status = ?, completed_at = ?, last_error = ? WHERE run_id = ?')
      .run(finalStatus, finalStatus !== 'paused' ? nowISO() : null, packetsFailed > 0 ? `${packetsFailed} packets failed` : null, currentRunId);

    console.error(`\n[multi-claude auto] Run ${currentRunId} finished: ${finalStatus}`);

    return {
      ok: true, command: 'multi-claude auto run',
      result: {
        run_id: currentRunId, feature_id: featureId, status: finalStatus,
        waves_completed: completedWaves, total_waves: plan.total_waves,
        packets_merged: packetsMerged, packets_failed: packetsFailed,
        pause_reason: pauseReason,
      },
      transitions: [],
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (runId) {
      try {
        db.prepare('UPDATE auto_runs SET status = ?, completed_at = ?, last_error = ? WHERE run_id = ?')
          .run('failed', nowISO(), errMsg, runId);
      } catch { /* best-effort lock release */ }
    }
    return mcfError('multi-claude auto run', ERR.DB_ERROR, `Auto run failed: ${errMsg}`, runId ? { run_id: runId } : {});
  } finally {
    if (stopPoller) stopPoller.stop();
    if (signalHandler) {
      process.off('SIGINT', signalHandler);
      process.off('SIGTERM', signalHandler);
    }
    db.close();
  }
}

function updateAutoRunStatus(
  dbPath: string,
  runId: string,
  status: 'failed' | 'complete',
  lastError: string | null,
): void {
  withDb(dbPath, (db) => {
    if (status === 'complete') {
      db.prepare('UPDATE auto_runs SET status = ?, completed_at = ?, pause_reason = NULL, pause_gate_type = NULL WHERE run_id = ?')
        .run(status, nowISO(), runId);
    } else {
      db.prepare('UPDATE auto_runs SET status = ?, last_error = ?, completed_at = ? WHERE run_id = ?')
        .run(status, lastError, nowISO(), runId);
    }
  });
}

// ─── Resume (after human approval) ─────────────────────────────

export async function resumeAutoRun(
  dbPath: string,
  runId: string,
): Promise<McfResult<RunResult>> {
  try {
    const precheck = withDb(dbPath, (db) => {
      const run = db.prepare('SELECT * FROM auto_runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined;
      if (!run) {
        return { error: mcfError('multi-claude auto resume', ERR.RUN_NOT_FOUND, `Run '${runId}' not found`, {}) };
      }
      if (run.status !== 'paused') {
        return { error: mcfError('multi-claude auto resume', ERR.RUN_NOT_ACTIVE, `Run is '${run.status}', not paused`, {}) };
      }

      const featureId = run.feature_id as string;
      const pauseGateType = run.pause_gate_type as string | null;
      const totalWaves = run.total_waves as number;

      if (pauseGateType !== 'merge_approval') {
        return { error: mcfError('multi-claude auto resume', ERR.INVALID_STATE, `Unknown pause gate: ${pauseGateType}`, {}) };
      }

      const approval = db.prepare(`
        SELECT approval_id FROM approvals
        WHERE scope_type = 'feature' AND scope_id = ? AND approval_type = 'merge_approval' AND decision = 'approved'
        ORDER BY created_at DESC LIMIT 1
      `).get(featureId) as { approval_id: string } | undefined;

      if (!approval) {
        return {
          error: mcfError(
            'multi-claude auto resume',
            ERR.NO_MERGE_APPROVAL,
            'Merge not approved. Run: multi-claude approve --scope-type feature --scope-id <feature> --type merge_approval --actor <name>',
            {},
          ),
        };
      }

      return { featureId, totalWaves };
    });

    if ('error' in precheck && precheck.error) {
      return precheck.error;
    }

    const { featureId, totalWaves } = precheck as { featureId: string; totalWaves: number };

    console.error(`[multi-claude auto] Merge approved. Running integration...`);

    const prepResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'prepare', `auto-run-${runId}`);
    if (!prepResult.ok) {
      console.error(`[multi-claude auto] Integration prepare failed: ${prepResult.message}`);
      updateAutoRunStatus(dbPath, runId, 'failed', prepResult.message);
      return {
        ok: true,
        command: 'multi-claude auto resume',
        result: {
          run_id: runId,
          feature_id: featureId,
          status: 'failed',
          waves_completed: totalWaves,
          total_waves: totalWaves,
          packets_merged: 0,
          packets_failed: 0,
          pause_reason: `Integration prepare failed: ${prepResult.message}`,
        },
        transitions: [],
      };
    }
    console.error(`[multi-claude auto] Integration prepared`);

    const execResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'execute');
    if (!execResult.ok) {
      console.error(`[multi-claude auto] Integration execute failed: ${execResult.message}`);
      runIntegrate(dbPath, featureId, 'auto-integrator', 'fail');
      updateAutoRunStatus(dbPath, runId, 'failed', execResult.message);
      return {
        ok: true,
        command: 'multi-claude auto resume',
        result: {
          run_id: runId,
          feature_id: featureId,
          status: 'failed',
          waves_completed: totalWaves,
          total_waves: totalWaves,
          packets_merged: 0,
          packets_failed: 0,
          pause_reason: `Integration execute failed: ${execResult.message}`,
        },
        transitions: [],
      };
    }
    console.error(`[multi-claude auto] Integration executing`);

    const completeResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'complete');
    if (!completeResult.ok) {
      console.error(`[multi-claude auto] Integration complete failed: ${completeResult.message}`);
      runIntegrate(dbPath, featureId, 'auto-integrator', 'fail');
      updateAutoRunStatus(dbPath, runId, 'failed', completeResult.message);
      return {
        ok: true,
        command: 'multi-claude auto resume',
        result: {
          run_id: runId,
          feature_id: featureId,
          status: 'failed',
          waves_completed: totalWaves,
          total_waves: totalWaves,
          packets_merged: 0,
          packets_failed: 0,
          pause_reason: `Integration complete failed: ${completeResult.message}`,
        },
        transitions: [],
      };
    }

    const cr = completeResult.result as { packets_merged: number; feature_status: string };
    console.error(`[multi-claude auto] Integration complete: ${cr.packets_merged} packets merged, feature ${cr.feature_status}`);

    updateAutoRunStatus(dbPath, runId, 'complete', null);

    return {
      ok: true,
      command: 'multi-claude auto resume',
      result: {
        run_id: runId,
        feature_id: featureId,
        status: 'complete',
        waves_completed: totalWaves,
        total_waves: totalWaves,
        packets_merged: cr.packets_merged,
        packets_failed: 0,
      },
      transitions: [],
    };
  } catch (err) {
    return mcfError('multi-claude auto resume', ERR.DB_ERROR, `Resume failed: ${err}`, {});
  }
}

// ─── Status ─────────────────────────────────────────────────────

export function runAutoStatus(dbPath: string, runId?: string): McfResult<StatusResult> {
  return withDb(dbPath, (db) => {
    let run: Record<string, unknown> | undefined;
    if (runId) {
      run = db.prepare('SELECT * FROM auto_runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined;
    } else {
      run = db.prepare('SELECT * FROM auto_runs ORDER BY started_at DESC LIMIT 1').get() as Record<string, unknown> | undefined;
    }
    if (!run) {
      return mcfError('multi-claude auto status', ERR.RUN_NOT_FOUND, 'No auto run found', {});
    }
    const workers = db.prepare(`
      SELECT packet_id, wave, status, error FROM auto_run_workers WHERE run_id = ? ORDER BY wave, packet_id
    `).all(run.run_id as string) as StatusResult['workers'];

    return {
      ok: true, command: 'multi-claude auto status',
      result: { run_id: run.run_id as string, feature_id: run.feature_id as string, status: run.status as string, current_wave: run.current_wave as number, total_waves: run.total_waves as number, workers, pause_reason: run.pause_reason as string | undefined },
      transitions: [],
    };
  });
}

// ─── Stop ───────────────────────────────────────────────────────

async function waitForStopAcknowledgement(
  dbPath: string,
  requestId: string,
  pids: number[],
  graceMs: number,
  pollIntervalMs: number = 50,
): Promise<{ acknowledged: boolean; livePidsRemaining: number[] }> {
  const deadline = Date.now() + Math.max(0, graceMs);
  while (true) {
    if (isStopRequestAcknowledged(dbPath, requestId)) {
      return { acknowledged: true, livePidsRemaining: [] };
    }
    const alive = pids.filter(pid => isProcessAlive(pid));
    if (alive.length === 0) {
      return { acknowledged: true, livePidsRemaining: [] };
    }
    if (Date.now() >= deadline) {
      return { acknowledged: false, livePidsRemaining: alive };
    }
    await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, Math.max(1, deadline - Date.now()))));
  }
}

export async function runAutoStop(
  dbPath: string,
  runId: string,
  options?: { graceMs?: number },
): Promise<McfResult<{ run_id: string; status: string; sessions_stopped: number; cross_process_acknowledged?: boolean }>> {
  const repoRoot = getRepoRoot(dbPath);
  const graceMs = options?.graceMs ?? 2000;

  const initial = withDb(dbPath, (db) => {
    const run = db.prepare('SELECT feature_id, status FROM auto_runs WHERE run_id = ?').get(runId) as { feature_id: string; status: string } | undefined;
    if (!run) {
      return { error: mcfError('multi-claude auto stop', ERR.RUN_NOT_FOUND, `Run '${runId}' not found`, {}) };
    }
    if (!['running', 'paused'].includes(run.status)) {
      return { error: mcfError('multi-claude auto stop', ERR.RUN_NOT_ACTIVE, `Run '${runId}' is '${run.status}', not active`, {}) };
    }

    const incompleteWorkers = db.prepare(
      `SELECT packet_id, process_pid, status FROM auto_run_workers WHERE run_id = ? AND status NOT IN ('completed', 'merged')`,
    ).all(runId) as Array<{ packet_id: string; process_pid: number | null; status: string }>;

    return { featureId: run.feature_id, incompleteWorkers };
  });

  if ('error' in initial && initial.error) {
    return initial.error;
  }

  const { featureId: runFeatureId, incompleteWorkers } = initial as {
    featureId: string;
    incompleteWorkers: Array<{ packet_id: string; process_pid: number | null; status: string }>;
  };

  // 1. Stop any in-process live SDK worker sessions
  const { stoppedCount } = stopAllSessions(runId);
  console.error(`[multi-claude auto] Stopped ${stoppedCount} in-process session(s) for run ${runId}`);

  // 2. Coordinate cross-process stop if workers belong to another live PID
  const externalLivePids = [...new Set(
    incompleteWorkers
      .filter(w => w.status === 'running' && w.process_pid != null && w.process_pid !== process.pid && isProcessAlive(w.process_pid))
      .map(w => w.process_pid!),
  )];

  let crossProcessAcknowledged = false;
  if (externalLivePids.length > 0) {
    const requestId = requestCrossProcessStop(dbPath, runId);
    const waitResult = await waitForStopAcknowledgement(dbPath, requestId, externalLivePids, graceMs);
    if (!waitResult.acknowledged) {
      return mcfError(
        'multi-claude auto stop',
        ERR.WORKER_FAILED,
        `Stop request sent to run '${runId}' (PIDs: ${waitResult.livePidsRemaining.join(', ')}), but live worker(s) did not acknowledge exit within ${graceMs}ms; skipping worktree cleanup to protect active files`,
        { run_id: runId, request_id: requestId, live_pids: waitResult.livePidsRemaining },
      );
    }
    crossProcessAcknowledged = true;
  }

  // Emit hook event
  emitHookEvent(dbPath, 'wave.empty', 'run', runId, runFeatureId, 'autonomous', { reason: 'manual_stop' });

  // Cleanup worktrees for stopped workers (safe because all live workers acknowledged or PIDs are dead)
  for (const w of incompleteWorkers) {
    endAttempt(dbPath, w.packet_id, 'abandoned');
    cleanupOnStop(repoRoot, w.packet_id, 'stopped', dbPath);
  }
  console.error(`[multi-claude auto] Cleaned up ${incompleteWorkers.length} incomplete worker(s)`);

  withDb(dbPath, (db) => {
    const stopTs = nowISO();
    db.transaction(() => {
      db.prepare('UPDATE auto_runs SET status = ?, completed_at = ? WHERE run_id = ?').run('stopped', stopTs, runId);
      db.prepare(
        `UPDATE auto_run_workers SET status = 'failed', completed_at = ?
         WHERE run_id = ? AND status NOT IN ('completed', 'failed', 'timed_out')`,
      ).run(stopTs, runId);
    })();
  });

  return {
    ok: true,
    command: 'multi-claude auto stop',
    result: {
      run_id: runId,
      status: 'stopped',
      sessions_stopped: stoppedCount,
      ...(crossProcessAcknowledged ? { cross_process_acknowledged: true } : {}),
    },
    transitions: [],
  };
}

export async function runAutoStopSession(
  dbPath: string,
  runId: string,
  packetId: string,
  options?: { graceMs?: number },
): Promise<McfResult<{ run_id: string; packet_id: string; stopped: boolean; cross_process?: boolean }>> {
  const graceMs = options?.graceMs ?? 2000;

  // 1. Check in-process registry first
  const local = stopSession(runId, packetId);
  if (local.stopped) {
    emitHookEvent(dbPath, 'packet.failed', 'packet', packetId, '', 'autonomous', { reason: 'manual_stop' });
    return {
      ok: true,
      command: 'multi-claude auto stop-session',
      result: { run_id: runId, packet_id: packetId, stopped: true },
      transitions: [],
    };
  }

  // 2. Fallback to cross-process SQLite control plane if the worker is active in another process
  const worker = withDb(dbPath, (db) =>
    db.prepare(
      `SELECT status, process_pid FROM auto_run_workers WHERE run_id = ? AND packet_id = ?`,
    ).get(runId, packetId) as { status: string; process_pid: number | null } | undefined,
  );

  if (worker && worker.status === 'running' && worker.process_pid != null && isProcessAlive(worker.process_pid)) {
    const requestId = requestCrossProcessStop(dbPath, runId, packetId);
    const waitResult = await waitForStopAcknowledgement(dbPath, requestId, [worker.process_pid], graceMs);
    if (!waitResult.acknowledged) {
      return mcfError(
        'multi-claude auto stop-session',
        ERR.WORKER_TIMEOUT,
        `Stop request for '${packetId}' in run '${runId}' was not acknowledged by PID ${worker.process_pid} within ${graceMs}ms`,
        { run_id: runId, packet_id: packetId, pid: worker.process_pid, request_id: requestId },
      );
    }
    emitHookEvent(dbPath, 'packet.failed', 'packet', packetId, '', 'autonomous', { reason: 'manual_stop' });
    return {
      ok: true,
      command: 'multi-claude auto stop-session',
      result: { run_id: runId, packet_id: packetId, stopped: true, cross_process: true },
      transitions: [],
    };
  }

  return mcfError(
    'multi-claude auto stop-session',
    'SESSION_NOT_FOUND',
    local.wasRegistered ? 'Session already completed' : 'No active session found',
    { run_id: runId, packet_id: packetId },
  );
}

// ─── CLI Wiring ─────────────────────────────────────────────────

export function autoCommand(): Command {
  const cmd = new Command('auto').description('Automated multi-session orchestration via Agent SDK');

  cmd.command('plan')
    .description('Compute wave plan for a feature (dry run)')
    .requiredOption('--feature <id>', 'Feature ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action((opts) => {
      const result = computeWaves(opts.dbPath, opts.feature);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('run')
    .description('Execute automated run for a feature')
    .requiredOption('--feature <id>', 'Feature ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action(async (opts) => {
      const result = await executeAutoRun(opts.dbPath, opts.feature);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('resume')
    .description('Resume a paused auto run (after human approval)')
    .requiredOption('--run <id>', 'Run ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action(async (opts) => {
      const result = await resumeAutoRun(opts.dbPath, opts.run);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('status')
    .description('Show auto run state')
    .option('--run <id>', 'Run ID (default: most recent)')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action((opts) => {
      const result = runAutoStatus(opts.dbPath, opts.run);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('stop')
    .description('Gracefully stop an active run (stops all live sessions)')
    .requiredOption('--run <id>', 'Run ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action(async (opts) => {
      const result = await runAutoStop(opts.dbPath, opts.run);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('stop-session')
    .description('Stop a specific live worker session')
    .requiredOption('--run <id>', 'Run ID')
    .requiredOption('--packet <id>', 'Packet ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action(async (opts) => {
      const result = await runAutoStopSession(opts.dbPath, opts.run, opts.packet);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  return cmd;
}
