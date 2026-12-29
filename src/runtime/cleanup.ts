import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { StopReason } from './types.js';
import { completeEnvelopeOnExit } from './envelope.js';

const execFileAsync = promisify(execFile);

/** Safe single-segment packet ID pattern — rejects path separators, shell metacharacters, null bytes, leading dashes */
const SAFE_WORKTREE_PACKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Per-repository async queue to serialize shared .git metadata/ref updates */
const gitMutationQueues = new Map<string, Promise<unknown>>();

export function runGitSerialized<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repoRoot);
  const prev = gitMutationQueues.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(() => undefined, () => undefined);
  gitMutationQueues.set(key, tracked);
  tracked.finally(() => {
    if (gitMutationQueues.get(key) === tracked) {
      gitMutationQueues.delete(key);
    }
  });
  return next;
}

/**
 * Validate a packetId before using it in worktree paths or git branch names.
 * Rejects empty strings, null bytes, path separators, `..`, leading `-`, and shell metacharacters.
 */
export function validateWorktreePacketId(packetId: string): void {
  if (
    !packetId ||
    packetId.includes('\0') ||
    packetId.includes('..') ||
    packetId.includes('/') ||
    packetId.includes('\\') ||
    packetId.startsWith('-') ||
    !SAFE_WORKTREE_PACKET_ID.test(packetId)
  ) {
    throw new Error(`Invalid packetId for worktree operation: '${packetId}'`);
  }
}

function assertContained(baseDir: string, targetPath: string, label: string): void {
  const rel = relative(baseDir, targetPath);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + '/') || rel.startsWith('..' + '\\') || isAbsolute(rel)) {
    throw new Error(`Path escapes ${label} containment boundary: '${targetPath}'`);
  }
}

/**
 * Resolve worktree path, worker output dir, and branch name with strict path containment.
 */
export function resolveContainedWorktreePaths(
  repoRoot: string,
  packetId: string,
): { worktreePath: string; outputDir: string; branchName: string; worktreesBase: string; workersBase: string } {
  validateWorktreePacketId(packetId);
  const resolvedRoot = resolve(repoRoot);
  const worktreesBase = resolve(resolvedRoot, '.multi-claude', 'worktrees');
  const workersBase = resolve(resolvedRoot, '.multi-claude', 'workers');
  const worktreePath = resolve(worktreesBase, packetId);
  const outputDir = resolve(workersBase, packetId);

  assertContained(worktreesBase, worktreePath, '.multi-claude/worktrees');
  assertContained(workersBase, outputDir, '.multi-claude/workers');

  return {
    worktreePath,
    outputDir,
    branchName: `multi-claude/${packetId}`,
    worktreesBase,
    workersBase,
  };
}

/**
 * Cleanup policy by outcome:
 * - completed → cleanup worktree (code already merged)
 * - failed → preserve worktree + output for diagnosis
 * - timed_out → preserve evidence
 * - stopped → preserve evidence
 * - malformed_output → preserve output dir + diff for diagnosis
 */
export function cleanupWorkerArtifacts(
  repoRoot: string,
  packetId: string,
  stopReason: StopReason,
): { cleaned: boolean; preserved: string[] } {
  const { worktreePath, outputDir, branchName } = resolveContainedWorktreePaths(repoRoot, packetId);
  const preserved: string[] = [];

  if (stopReason === 'completed') {
    // Success: clean up worktree and branch using argument-array execFileSync (no shell)
    if (existsSync(worktreePath)) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', '--', worktreePath], {
          cwd: repoRoot,
          stdio: 'pipe',
        });
      } catch { /* ignore */ }
    }
    try {
      execFileSync('git', ['branch', '-D', '--', branchName], {
        cwd: repoRoot,
        stdio: 'pipe',
      });
    } catch { /* ignore */ }
    return { cleaned: true, preserved: [] };
  }

  // All failure modes: preserve evidence
  if (existsSync(worktreePath)) {
    preserved.push(worktreePath);
  }

  if (existsSync(outputDir)) {
    preserved.push(outputDir);
  }

  return { cleaned: false, preserved };
}

/**
 * Async variant of cleanupWorkerArtifacts using non-blocking execFile and serialized git ref updates.
 */
export async function cleanupWorkerArtifactsAsync(
  repoRoot: string,
  packetId: string,
  stopReason: StopReason,
): Promise<{ cleaned: boolean; preserved: string[] }> {
  const { worktreePath, outputDir, branchName } = resolveContainedWorktreePaths(repoRoot, packetId);
  const preserved: string[] = [];

  if (stopReason === 'completed') {
    await runGitSerialized(repoRoot, async () => {
      if (existsSync(worktreePath)) {
        try {
          await execFileAsync('git', ['worktree', 'remove', '--force', '--', worktreePath], {
            cwd: repoRoot,
          });
        } catch { /* ignore */ }
      }
      try {
        await execFileAsync('git', ['branch', '-D', '--', branchName], {
          cwd: repoRoot,
        });
      } catch { /* ignore */ }
    });
    return { cleaned: true, preserved: [] };
  }

  if (existsSync(worktreePath)) {
    preserved.push(worktreePath);
  }

  if (existsSync(outputDir)) {
    preserved.push(outputDir);
  }

  return { cleaned: false, preserved };
}

/**
 * Unified cleanup entry point for the orchestrator.
 * Handles worktree/branch cleanup AND envelope finalization in one call.
 */
export function cleanupOnStop(
  repoRoot: string,
  packetId: string,
  stopReason: StopReason,
  dbPath: string,
  sessionId?: string,
): { cleaned: boolean; preserved: string[]; envelopeCompleted: boolean } {
  const { cleaned, preserved } = cleanupWorkerArtifacts(repoRoot, packetId, stopReason);

  let envelopeCompleted = false;
  if (sessionId) {
    const result = completeEnvelopeOnExit(dbPath, sessionId, stopReason);
    envelopeCompleted = result.ok;
  }

  return { cleaned, preserved, envelopeCompleted };
}

/**
 * Async unified cleanup entry point for the orchestrator wave runner.
 */
export async function cleanupOnStopAsync(
  repoRoot: string,
  packetId: string,
  stopReason: StopReason,
  dbPath: string,
  sessionId?: string,
): Promise<{ cleaned: boolean; preserved: string[]; envelopeCompleted: boolean }> {
  const { cleaned, preserved } = await cleanupWorkerArtifactsAsync(repoRoot, packetId, stopReason);

  let envelopeCompleted = false;
  if (sessionId) {
    const result = completeEnvelopeOnExit(dbPath, sessionId, stopReason);
    envelopeCompleted = result.ok;
  }

  return { cleaned, preserved, envelopeCompleted };
}

/**
 * Scans worktree directory for orphans not matching any known packet.
 * Reports only — does NOT delete (deletion is an operator decision).
 */
export function cleanupOrphanWorktrees(
  repoRoot: string,
  knownPacketIds: string[],
): { orphans: string[]; total: number } {
  const worktreeDir = resolve(repoRoot, '.multi-claude', 'worktrees');

  if (!existsSync(worktreeDir)) {
    return { orphans: [], total: 0 };
  }

  const entries = readdirSync(worktreeDir, { withFileTypes: true });
  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name);
  const knownSet = new Set(knownPacketIds);
  const orphans = dirs.filter(name => !knownSet.has(name));

  return { orphans, total: dirs.length };
}
