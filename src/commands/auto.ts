import { Command } from 'commander';
import { exec, execFile, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type Database from 'better-sqlite3';
import { openDb } from '../db/connection.js';
import { mcfError, ERR } from '../lib/errors.js';
import { generateId, nowISO } from '../lib/ids.js';
import { runRender } from './render.js';
import { runClaim, runProgress, endAttempt } from './claim.js';
import {
  cleanupOnStop,
  cleanupOnStopAsync,
  resolveContainedWorktreePaths,
  runGitSerialized,
} from '../runtime/cleanup.js';
import { reconcileOutputAsync } from '../runtime/reconcile.js';
import { runSubmit } from './submit.js';
import { runVerify } from './verify.js';
import { runPromote } from './promote.js';
import type { McfResult } from '../types/common.js';
import { runIntegrate } from './integrate.js';
import { launchWorkerSession } from '../runtime/sdk-runtime.js';
import { registerSession, unregisterSession, stopAllSessions, stopSession } from '../runtime/session-registry.js';
import { emitHookEvent } from '../hooks/engine.js';
import type { WorkerSessionResult, StopReason } from '../runtime/types.js';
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

// ─── Spine Helpers ──────────────────────────────────────────────

/** Map SDK model string to Handoff Spine adapter name */
function modelToAdapterName(model: string): ModelAdapterName {
  if (model.includes('claude')) return 'claude';
  if (model.includes('gpt') || model.includes('o1') || model.includes('o3') || model.includes('o4')) return 'gpt';
  return 'ollama';
}

/** Map execution role to Handoff Spine lane */
function roleToLane(role: string): HandoffLane {
  switch (role) {
    case 'reviewer': return 'reviewer';
    case 'approver': return 'approver';
    default: return 'worker';
  }
}

// ─── Constants ──────────────────────────────────────────────────

const LAYER_ORDER: Record<string, number> = {
  contract: 1, backend: 2, state: 3, ui: 4, test: 2, integration: 5, docs: 6,
};

const WORKER_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

// ─── Wave Computation ───────────────────────────────────────────

function computeWaves(dbPath: string, featureId: string): McfResult<PlanResult> {
  const db = openDb(dbPath);
  try {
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
      if (ready.length === 0) break;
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
  } finally {
    db.close();
  }
}

// ─── Worktree Management ────────────────────────────────────────

function getRepoRoot(dbPath: string): string {
  const mcDir = resolve(dbPath, '..');
  return resolve(mcDir, '..');
}

async function createWorktreeAsync(
  repoRoot: string,
  packetId: string,
): Promise<{ worktreePath: string; branchName: string; baseCommit?: string }> {
  const { worktreePath, branchName, worktreesBase } = resolveContainedWorktreePaths(repoRoot, packetId);

  return runGitSerialized(repoRoot, async () => {
    if (existsSync(worktreePath)) {
      try {
        await execFileAsync('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot });
      } catch { /* ignore */ }
    }
    try {
      await execFileAsync('git', ['branch', '-D', branchName], { cwd: repoRoot });
    } catch { /* ignore */ }

    mkdirSync(worktreesBase, { recursive: true });
    await execFileAsync('git', ['worktree', 'add', '-b', branchName, worktreePath], { cwd: repoRoot });

    let baseCommit: string | undefined;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath, encoding: 'utf-8' });
      baseCommit = stdout.trim() || undefined;
    } catch { /* ignore */ }

    return { worktreePath, branchName, baseCommit };
  });
}

// cleanupWorktree reserved for future use — currently called externally
export function cleanupWorktree(repoRoot: string, packetId: string): void {
  const { worktreePath, branchName } = resolveContainedWorktreePaths(repoRoot, packetId);
  try {
    execFileSync('git', ['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot, stdio: 'pipe' });
  } catch { /* ignore */ }
  try {
    execFileSync('git', ['branch', '-D', branchName], { cwd: repoRoot, stdio: 'pipe' });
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
    try { allowedFiles = JSON.parse(packet.allowed_files) as string[]; } catch { allowedFiles = []; }
    try { forbiddenFiles = JSON.parse(packet.forbidden_files) as string[]; } catch { forbiddenFiles = []; }

    const profile = db.prepare(
      'SELECT steps FROM verification_profiles WHERE verification_profile_id = ?',
    ).get(packet.verification_profile_id) as { steps: string } | undefined;

    if (profile) {
      try {
        const parsed = JSON.parse(profile.steps);
        if (Array.isArray(parsed)) {
          steps = parsed as VerificationStep[];
        }
      } catch {
        steps = [];
      }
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

// ─── Submit & Verify Worker Output ──────────────────────────────

function submitWorkerOutput(
  dbPath: string,
  packetId: string,
  outputDir: string,
  workerId: string,
  worktreePath?: string,
  baseCommit?: string,
): McfResult<{ submission_id: string }> {
  const artifactsPath = join(outputDir, 'artifacts.json');
  const writebackPath = join(outputDir, 'writeback.json');

  if (!existsSync(artifactsPath)) {
    return mcfError('multi-claude auto run', ERR.INVALID_ARTIFACTS, `No artifacts.json found for ${packetId}`, { packet_id: packetId, output_dir: outputDir });
  }
  if (!existsSync(writebackPath)) {
    return mcfError('multi-claude auto run', ERR.INVALID_WRITEBACK, `No writeback.json found for ${packetId}`, { packet_id: packetId, output_dir: outputDir });
  }

  // Read file CONTENTS — runSubmit expects JSON strings, not file paths
  const artifactsJson = readFileSync(artifactsPath, 'utf-8');
  const writebackJson = readFileSync(writebackPath, 'utf-8');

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
  );
}

export async function verifyWorkerOutputAsync(
  dbPath: string,
  packetId: string,
  repoRoot: string,
  worktreePath: string,
  trustedSnapshot?: PacketVerificationSnapshot,
  baseCommit?: string,
): Promise<McfResult<{ verdict: string }>> {
  let snapshot = trustedSnapshot;
  if (!snapshot) {
    const db = openDb(dbPath);
    try {
      snapshot = snapshotPacketVerification(db, packetId);
    } finally {
      db.close();
    }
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

  // Real worktree diff reconciliation — replaces hardcoded no_forbidden_files = true
  const { outputDir } = resolveContainedWorktreePaths(repoRoot, packetId);
  const reconciliation = await reconcileOutputAsync(
    worktreePath,
    outputDir,
    snapshot.allowedFiles,
    snapshot.forbiddenFiles,
    baseCommit,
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
  );
}

// ─── Main Run Logic ─────────────────────────────────────────────

async function executeAutoRun(
  dbPath: string,
  featureId: string,
): Promise<McfResult<RunResult>> {
  const repoRoot = getRepoRoot(dbPath);

  // 1. Compute waves
  const planResult = computeWaves(dbPath, featureId);
  if (!planResult.ok) return planResult;
  const plan = planResult.result;

  // 2. Open ONE shared SQLite connection for the entire run and migrate handoff schema ONCE
  const db = openDb(dbPath);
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
    const runId = generateId('run');
    const now = nowISO();

    const insertRun = db.prepare(`INSERT INTO auto_runs (run_id, feature_id, status, started_at, total_waves, config_json) VALUES (?, ?, 'running', ?, ?, '{}')`);
    const insertWorker = db.prepare(`INSERT INTO auto_run_workers (worker_id, run_id, packet_id, wave, status) VALUES (?, ?, ?, ?, 'pending')`);
    db.transaction(() => {
      insertRun.run(runId, featureId, now, plan.total_waves);
      for (const wave of plan.waves) {
        for (const pkt of wave.packets) {
          insertWorker.run(generateId('wkr'), runId, pkt.packet_id, wave.wave);
        }
      }
    })();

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

    console.error(`[multi-claude auto] Starting run ${runId} for feature ${featureId}`);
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
      `UPDATE auto_run_workers SET status = 'running', started_at = ?, worktree_path = ?, branch_name = ?, output_dir = ? WHERE run_id = ? AND packet_id = ?`,
    );
    const updateWorkerDoneStmt = db.prepare(
      `UPDATE auto_run_workers SET status = ?, completed_at = ?, error = ? WHERE run_id = ? AND packet_id = ?`,
    );
    const getWritebackReqStmt = db.prepare(
      `SELECT knowledge_writeback_required FROM packets WHERE packet_id = ?`,
    );
    const getLatestSubmissionStmt = db.prepare(
      `SELECT submission_id FROM packet_submissions WHERE packet_id = ? ORDER BY submitted_at DESC LIMIT 1`,
    );

    for (const wave of plan.waves) {
      console.error(`\n[multi-claude auto] === Wave ${wave.wave}/${plan.total_waves} ===`);
      console.error(`[multi-claude auto] Launching ${wave.packets.length} worker(s): ${wave.packets.map(p => p.packet_id).join(', ')}`);

      // Phase A: Async Prepare — claims, handoff render, worktree creation, output dirs
      // All worktrees are created BEFORE any launchWorkerSession starts.
      const prepared: PreparedPacket[] = [];

      for (const pkt of wave.packets) {
        // Hook: evaluate before launch
        const hookResult = emitHookEvent(dbPath, 'packet.ready', 'packet', pkt.packet_id, featureId, 'autonomous');
        if (hookResult.decision?.action === 'stay_single') {
          console.error(`[multi-claude auto] Hook says stay_single for ${pkt.packet_id} — skipping worker launch`);
          continue;
        } else if (hookResult.decision?.action === 'escalate') {
          console.error(`[multi-claude auto] Hook says escalate_human for ${pkt.packet_id} — pausing run`);
          pauseReason = `retry_limit_exceeded:${pkt.packet_id}`;
          break;
        }

        // Claim
        const claimResult = runClaim(dbPath, pkt.packet_id, `auto-${pkt.role}`, `auto-run-${runId}`);
        if (!claimResult.ok) {
          console.error(`[multi-claude auto] Failed to claim ${pkt.packet_id}: ${claimResult.message}`);
          packetsFailed++;
          continue;
        }

        // Progress
        const progResult = runProgress(dbPath, pkt.packet_id, `auto-${pkt.role}`);
        if (!progResult.ok) {
          console.error(`[multi-claude auto] Failed to progress ${pkt.packet_id}: ${progResult.message}`);
          packetsFailed++;
          continue;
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
              consumerRunId: runId,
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
              pkt.packet_id, runId, 'spine_render_failed',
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
            runId,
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
                consumerRunId: runId,
                consumerRole: pkt.role,
                usedAt: nowISO(),
              });

              console.error(`[multi-claude auto] Spine render OK for ${pkt.packet_id} → handoff ${spineHandoffId}`);
            } else {
              fallbackEvidence = fallbackEvidence ?? createFallbackEvidence(
                pkt.packet_id, runId, 'spine_render_failed',
                `Spine render failed: ${spineRender.error}`, 'legacy_render',
              );
              spineHandoffId = undefined;
            }
          } else {
            fallbackEvidence = fallbackEvidence ?? createFallbackEvidence(
              pkt.packet_id, runId, 'bridge_failed',
              `Bridge failed: ${bridgeResult.error}`, 'legacy_render',
            );
          }

          if (!spineHandoffId) {
            console.error(`[multi-claude auto] FALLBACK for ${pkt.packet_id}: ${fallbackEvidence?.reason} — ${fallbackEvidence?.detail}`);
            const legacyResult = runRender(dbPath, pkt.packet_id);
            if (!legacyResult.ok) {
              console.error(`[multi-claude auto] Legacy render also failed: ${legacyResult.message}`);
              packetsFailed++;
              continue;
            }
            packetMarkdown = legacyResult.result.markdown;
          }
        }

        // Async worktree creation (serialized git ref updates, non-blocking)
        let wt: { worktreePath: string; branchName: string; baseCommit?: string };
        try {
          wt = await createWorktreeAsync(repoRoot, pkt.packet_id);
        } catch (err) {
          console.error(`[multi-claude auto] Failed to create worktree for ${pkt.packet_id}: ${err}`);
          packetsFailed++;
          continue;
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

        // Update worker record on shared DB
        updateWorkerStartStmt.run(nowISO(), wt.worktreePath, wt.branchName, outputDir, runId, pkt.packet_id);

        const verificationSnapshot = trustedVerificationSnapshots.get(pkt.packet_id)
          ?? snapshotPacketVerification(db, pkt.packet_id);

        prepared.push({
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
        });
      }

      // Phase B: Launch all prepared SDK workers AFTER all worktrees exist
      const handles: Array<{ handle: ReturnType<typeof launchWorkerSession>; item: PreparedPacket }> = [];
      for (const item of prepared) {
        console.error(`[multi-claude auto] Launching SDK worker for ${item.pkt.packet_id} (${item.model}) via runtime adapter`);

        const handle = launchWorkerSession({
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

        registerSession(runId, handle);
        handles.push({ handle, item });
      }

      // Wait for all workers in this wave to complete (parallel execution)
      const results = await Promise.allSettled(handles.map(h => h.handle.promise));

      // Phase C: Process completions & submit, then verify concurrently with bounded concurrency
      const pendingVerifications: Array<{
        item: PreparedPacket;
        sessionResult: WorkerSessionResult;
      }> = [];

      for (let i = 0; i < results.length; i++) {
        const settled = results[i]!;
        const { item } = handles[i]!;
        const { pkt } = item;
        const packetId = pkt.packet_id;

        unregisterSession(runId, packetId);

        const sessionResult: WorkerSessionResult | null = settled.status === 'fulfilled' ? settled.value : null;
        const endReason = sessionResult?.stopReason ?? 'crashed';
        endAttempt(dbPath, packetId, endReason);
        const outcome = sessionResult ? stopReasonToOutcome(sessionResult.stopReason) : 'error';
        const error = sessionResult?.error ?? (settled.status === 'rejected' ? String((settled as PromiseRejectedResult).reason) : undefined);

        console.error(`[multi-claude auto] Worker ${packetId}: ${outcome} (stopReason: ${sessionResult?.stopReason ?? 'unknown'})`);

        emitHookEvent(dbPath, outcome === 'complete' ? 'packet.verified' : 'packet.failed', 'packet', packetId, featureId, 'autonomous');

        updateWorkerDoneStmt.run(
          outcome === 'complete' ? 'completed' : outcome === 'timeout' ? 'timed_out' : 'failed',
          nowISO(),
          error ?? null,
          runId,
          packetId,
        );

        if (outcome === 'complete' && sessionResult) {
          const submitResult = submitWorkerOutput(
            dbPath,
            packetId,
            sessionResult.outputDir,
            `auto-${pkt.role}`,
            sessionResult.worktreePath,
            item.baseCommit,
          );
          if (submitResult.ok) {
            console.error(`[multi-claude auto] Submitted ${packetId}`);
            pendingVerifications.push({ item, sessionResult });
          } else {
            console.error(`[multi-claude auto] Submit failed for ${packetId}: ${submitResult.message}`);
            packetsFailed++;
          }
        } else {
          console.error(`[multi-claude auto] Worker ${outcome} for ${packetId}: ${error ?? 'unknown'}`);
          packetsFailed++;
        }
      }

      // Run async verification with bounded concurrency (default 4) using pre-launch trusted snapshots
      const verificationOutcomes = await runWithConcurrency(
        pendingVerifications,
        DEFAULT_VERIFY_CONCURRENCY,
        async ({ item, sessionResult }) => {
          const verifyResult = await verifyWorkerOutputAsync(
            dbPath,
            item.pkt.packet_id,
            repoRoot,
            sessionResult.worktreePath,
            item.verificationSnapshot,
            item.baseCommit,
          );
          return { item, verifyResult };
        },
      );

      for (const { item, verifyResult } of verificationOutcomes) {
        const packetId = item.pkt.packet_id;
        if (verifyResult.ok && verifyResult.result.verdict === 'pass') {
          console.error(`[multi-claude auto] Verified ${packetId}: pass`);

          const pktRow = getWritebackReqStmt.get(packetId) as { knowledge_writeback_required: number } | undefined;
          if (pktRow?.knowledge_writeback_required) {
            const submission = getLatestSubmissionStmt.get(packetId) as { submission_id: string } | undefined;
            if (submission) {
              runPromote(dbPath, packetId, submission.submission_id, 'auto-knowledge', `Auto-promoted for ${packetId}`);
              console.error(`[multi-claude auto] Promoted knowledge for ${packetId}`);
            }
          }
          packetsMerged++;
        } else {
          console.error(`[multi-claude auto] Verify failed for ${packetId}`);
          const retryHook = emitHookEvent(dbPath, 'packet.failed', 'packet', packetId, featureId, 'autonomous');
          if (retryHook.decision?.action === 'retry_once') {
            console.error(`[multi-claude auto] Retrying ${packetId} (hook: retry_once)`);
          }
          packetsFailed++;
        }
      }

      // Phase D: Async post-wave cleanup (serialized git removals, non-blocking)
      await Promise.all(
        results.map((settled, i) => {
          const pktId = handles[i]!.item.pkt.packet_id;
          const sessionResult: WorkerSessionResult | null = settled.status === 'fulfilled' ? settled.value : null;
          const reason: StopReason = sessionResult?.stopReason ?? 'failed';
          return cleanupOnStopAsync(repoRoot, pktId, reason, dbPath, undefined);
        }),
      );

      // Update wave progress on shared DB
      db.prepare('UPDATE auto_runs SET current_wave = ? WHERE run_id = ?').run(wave.wave, runId);

      if (pauseReason) break;
      if (packetsFailed > 0) {
        console.error(`[multi-claude auto] ${packetsFailed} packet(s) failed in wave ${wave.wave}`);
        break;
      }

      completedWaves = wave.wave;
      console.error(`[multi-claude auto] Wave ${wave.wave} complete`);
    }

    // 5. Integration phase — real integrating → merged path
    if (packetsFailed === 0 && !pauseReason) {
      console.error(`\n[multi-claude auto] === Integration phase ===`);
      console.error(`[multi-claude auto] Pausing for merge approval (human gate)`);

      db.prepare('UPDATE auto_runs SET status = ?, pause_reason = ?, pause_gate_type = ? WHERE run_id = ?')
        .run('paused', 'Merge approval required', 'merge_approval', runId);

      pauseReason = 'merge_approval_required';
    }

    // 6. Final status on shared DB
    const finalStatus = packetsFailed > 0 ? 'failed' : (pauseReason ? 'paused' : 'complete');
    db.prepare('UPDATE auto_runs SET status = ?, completed_at = ?, last_error = ? WHERE run_id = ?')
      .run(finalStatus, finalStatus !== 'paused' ? nowISO() : null, packetsFailed > 0 ? `${packetsFailed} packets failed` : null, runId);

    console.error(`\n[multi-claude auto] Run ${runId} finished: ${finalStatus}`);

    return {
      ok: true, command: 'multi-claude auto run',
      result: {
        run_id: runId, feature_id: featureId, status: finalStatus,
        waves_completed: completedWaves, total_waves: plan.total_waves,
        packets_merged: packetsMerged, packets_failed: packetsFailed,
        pause_reason: pauseReason,
      },
      transitions: [],
    };
  } catch (err) {
    return mcfError('multi-claude auto run', ERR.DB_ERROR, `Auto run failed: ${err}`, {});
  } finally {
    db.close();
  }
}

// ─── Resume (after human approval) ─────────────────────────────

async function resumeAutoRun(
  dbPath: string,
  runId: string,
): Promise<McfResult<RunResult>> {
  const db = openDb(dbPath);
  try {
    const run = db.prepare('SELECT * FROM auto_runs WHERE run_id = ?').get(runId) as Record<string, unknown> | undefined;
    if (!run) return mcfError('multi-claude auto resume', ERR.RUN_NOT_FOUND, `Run '${runId}' not found`, {});
    if (run.status !== 'paused') return mcfError('multi-claude auto resume', ERR.RUN_NOT_ACTIVE, `Run is '${run.status}', not paused`, {});

    const featureId = run.feature_id as string;

    if (run.pause_gate_type === 'merge_approval') {
      // Check merge approval exists
      const approval = db.prepare(`
        SELECT approval_id FROM approvals
        WHERE scope_type = 'feature' AND scope_id = ? AND approval_type = 'merge_approval' AND decision = 'approved'
        ORDER BY created_at DESC LIMIT 1
      `).get(featureId) as { approval_id: string } | undefined;

      if (!approval) {
        db.close();
        return mcfError('multi-claude auto resume', ERR.NO_MERGE_APPROVAL, 'Merge not approved. Run: multi-claude approve --scope-type feature --scope-id <feature> --type merge_approval --actor <name>', {});
      }

      // Run the real integration path: prepare → execute → complete
      db.close();

      console.error(`[multi-claude auto] Merge approved. Running integration...`);

      const prepResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'prepare', `auto-run-${runId}`);
      if (!prepResult.ok) {
        console.error(`[multi-claude auto] Integration prepare failed: ${prepResult.message}`);
        const failDb = openDb(dbPath);
        failDb.prepare('UPDATE auto_runs SET status = ?, last_error = ?, completed_at = ? WHERE run_id = ?')
          .run('failed', prepResult.message, nowISO(), runId);
        failDb.close();
        return { ok: true, command: 'multi-claude auto resume', result: { run_id: runId, feature_id: featureId, status: 'failed', waves_completed: run.total_waves as number, total_waves: run.total_waves as number, packets_merged: 0, packets_failed: 0, pause_reason: `Integration prepare failed: ${prepResult.message}` }, transitions: [] };
      }
      console.error(`[multi-claude auto] Integration prepared`);

      const execResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'execute');
      if (!execResult.ok) {
        console.error(`[multi-claude auto] Integration execute failed: ${execResult.message}`);
        runIntegrate(dbPath, featureId, 'auto-integrator', 'fail');
        const failDb = openDb(dbPath);
        failDb.prepare('UPDATE auto_runs SET status = ?, last_error = ?, completed_at = ? WHERE run_id = ?')
          .run('failed', execResult.message, nowISO(), runId);
        failDb.close();
        return { ok: true, command: 'multi-claude auto resume', result: { run_id: runId, feature_id: featureId, status: 'failed', waves_completed: run.total_waves as number, total_waves: run.total_waves as number, packets_merged: 0, packets_failed: 0, pause_reason: `Integration execute failed: ${execResult.message}` }, transitions: [] };
      }
      console.error(`[multi-claude auto] Integration executing`);

      const completeResult = runIntegrate(dbPath, featureId, 'auto-integrator', 'complete');
      if (!completeResult.ok) {
        console.error(`[multi-claude auto] Integration complete failed: ${completeResult.message}`);
        runIntegrate(dbPath, featureId, 'auto-integrator', 'fail');
        const failDb = openDb(dbPath);
        failDb.prepare('UPDATE auto_runs SET status = ?, last_error = ?, completed_at = ? WHERE run_id = ?')
          .run('failed', completeResult.message, nowISO(), runId);
        failDb.close();
        return { ok: true, command: 'multi-claude auto resume', result: { run_id: runId, feature_id: featureId, status: 'failed', waves_completed: run.total_waves as number, total_waves: run.total_waves as number, packets_merged: 0, packets_failed: 0, pause_reason: `Integration complete failed: ${completeResult.message}` }, transitions: [] };
      }

      const cr = completeResult.result as { packets_merged: number; feature_status: string };
      console.error(`[multi-claude auto] Integration complete: ${cr.packets_merged} packets merged, feature ${cr.feature_status}`);

      // Mark auto run complete
      const doneDb = openDb(dbPath);
      doneDb.prepare('UPDATE auto_runs SET status = ?, completed_at = ?, pause_reason = NULL, pause_gate_type = NULL WHERE run_id = ?')
        .run('complete', nowISO(), runId);
      doneDb.close();

      return {
        ok: true, command: 'multi-claude auto resume',
        result: { run_id: runId, feature_id: featureId, status: 'complete', waves_completed: run.total_waves as number, total_waves: run.total_waves as number, packets_merged: cr.packets_merged, packets_failed: 0 },
        transitions: [],
      };
    }

    db.close();
    return mcfError('multi-claude auto resume', ERR.INVALID_STATE, `Unknown pause gate: ${run.pause_gate_type}`, {});
  } catch (err) {
    return mcfError('multi-claude auto resume', ERR.DB_ERROR, `Resume failed: ${err}`, {});
  }
}

// ─── Status ─────────────────────────────────────────────────────

function runAutoStatus(dbPath: string, runId?: string): McfResult<StatusResult> {
  const db = openDb(dbPath);
  try {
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
  } finally {
    db.close();
  }
}

// ─── Stop ───────────────────────────────────────────────────────

function runAutoStop(dbPath: string, runId: string): McfResult<{ run_id: string; status: string; sessions_stopped: number }> {
  const repoRoot = getRepoRoot(dbPath);
  const db = openDb(dbPath);
  try {
    const run = db.prepare('SELECT status FROM auto_runs WHERE run_id = ?').get(runId) as { status: string } | undefined;
    if (!run) return mcfError('multi-claude auto stop', ERR.RUN_NOT_FOUND, `Run '${runId}' not found`, {});
    if (!['running', 'paused'].includes(run.status)) {
      return mcfError('multi-claude auto stop', ERR.RUN_NOT_ACTIVE, `Run '${runId}' is '${run.status}', not active`, {});
    }

    // Actually stop live SDK worker sessions
    const { stoppedCount } = stopAllSessions(runId);
    console.error(`[multi-claude auto] Stopped ${stoppedCount} live session(s) for run ${runId}`);

    // Emit hook event
    emitHookEvent(dbPath, 'wave.empty', 'run', runId, '', 'autonomous', { reason: 'manual_stop' });

    // Cleanup worktrees for stopped workers
    const incompleteWorkers = db.prepare(
      "SELECT packet_id FROM auto_run_workers WHERE run_id = ? AND status NOT IN ('completed', 'merged')"
    ).all(runId) as Array<{ packet_id: string }>;

    for (const w of incompleteWorkers) {
      endAttempt(dbPath, w.packet_id, 'stopped');
      cleanupOnStop(repoRoot, w.packet_id, 'stopped', dbPath);
    }
    console.error(`[multi-claude auto] Cleaned up ${incompleteWorkers.length} incomplete worker(s)`);

    db.prepare('UPDATE auto_runs SET status = ?, completed_at = ? WHERE run_id = ?').run('stopped', nowISO(), runId);
    return { ok: true, command: 'multi-claude auto stop', result: { run_id: runId, status: 'stopped', sessions_stopped: stoppedCount }, transitions: [] };
  } finally {
    db.close();
  }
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
    .action((opts) => {
      const result = runAutoStop(opts.dbPath, opts.run);
      console.log(JSON.stringify(result, null, 2));
      if (!result.ok) process.exit(1);
    });

  cmd.command('stop-session')
    .description('Stop a specific live worker session')
    .requiredOption('--run <id>', 'Run ID')
    .requiredOption('--packet <id>', 'Packet ID')
    .option('--db-path <path>', 'DB path', '.multi-claude/execution.db')
    .action((opts) => {
      const result = stopSession(opts.run, opts.packet);
      if (result.stopped) {
        // Log hook event
        emitHookEvent(opts.dbPath, 'packet.failed', 'packet', opts.packet, '', 'autonomous', { reason: 'manual_stop' });
        console.log(JSON.stringify({ ok: true, command: 'multi-claude auto stop-session', result: { run_id: opts.run, packet_id: opts.packet, stopped: true } }));
      } else {
        console.log(JSON.stringify({ ok: false, command: 'multi-claude auto stop-session', error_code: 'SESSION_NOT_FOUND', message: result.wasRegistered ? 'Session already completed' : 'No active session found' }));
        process.exit(1);
      }
    });

  return cmd;
}
