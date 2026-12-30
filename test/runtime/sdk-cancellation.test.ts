import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { launchWorkerSession } from '../../src/runtime/sdk-runtime.js';
import {
  getSession,
  isProcessAlive,
  isStopRequestAcknowledged,
  listActiveSessions,
  pollStopRequests,
  registerSession,
  registrySize,
  requestCrossProcessStop,
  startStopRequestPoller,
  stopAllSessions,
  stopSession,
  unregisterSession,
} from '../../src/runtime/session-registry.js';
import { runInit } from '../../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../../src/commands/feature.js';
import { runPacketCreate, runPacketReady } from '../../src/commands/packet.js';
import { runAutoStop, runAutoStopSession } from '../../src/commands/auto.js';
import { openDb } from '../../src/db/connection.js';

function createHangingQuery(onOptions?: (opts: Record<string, unknown>) => void) {
  return ({ options }: { prompt: string; options: Record<string, unknown> }): AsyncIterable<Record<string, unknown>> => {
    onOptions?.(options);
    const ac = options.abortController as AbortController | undefined;
    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<Record<string, unknown>>> {
            return new Promise((_resolve, reject) => {
              if (!ac) return;
              if (ac.signal.aborted) {
                reject(new Error('Aborted'));
                return;
              }
              ac.signal.addEventListener('abort', () => {
                reject(new Error('AbortError: query aborted'));
              }, { once: true });
            });
          },
        };
      },
    };
  };
}

describe('SDK Worker Cancellation & Cross-Process Stop Control Plane (a575910a)', () => {
  let dir: string;
  let worktreePath: string;
  let outputDir: string;

  beforeEach(() => {
    dir = join(tmpdir(), `mc-sdk-cancel-${randomBytes(4).toString('hex')}`);
    worktreePath = join(dir, 'wt');
    outputDir = join(dir, 'out');
    mkdirSync(worktreePath, { recursive: true });
    mkdirSync(outputDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it('passes abortController to query() and terminates hanging workers with timed_out on timeoutMs', async () => {
    let seenAbortController: unknown;

    const handle = launchWorkerSession({
      packetId: 'pkt-timeout',
      role: 'builder',
      model: 'claude-sonnet-4-6',
      worktreePath,
      outputDir,
      packetMarkdown: '# Packet',
      allowedTools: [],
      maxTurns: 5,
      maxBudgetUsd: 1,
      timeoutMs: 60,
      queryFn: createHangingQuery((opts) => {
        seenAbortController = opts.abortController;
      }),
    });

    const result = await handle.promise;
    expect(seenAbortController).toBeInstanceOf(AbortController);
    expect(result.stopReason).toBe('timed_out');
    expect(result.error).toContain('timed out');
    expect(readFileSync(join(outputDir, 'ERROR'), 'utf-8')).toContain('timed out');
  });

  it('terminates hanging workers immediately with stopped on manual handle.abort()', async () => {
    const handle = launchWorkerSession({
      packetId: 'pkt-manual-stop',
      role: 'builder',
      model: 'claude-sonnet-4-6',
      worktreePath,
      outputDir,
      packetMarkdown: '# Packet',
      allowedTools: [],
      maxTurns: 5,
      maxBudgetUsd: 1,
      timeoutMs: 60_000,
      queryFn: createHangingQuery(),
    });

    setTimeout(() => handle.abort(), 30);
    const result = await handle.promise;
    expect(result.stopReason).toBe('stopped');
    expect(result.error).toContain('stopped');
    expect(readFileSync(join(outputDir, 'ERROR'), 'utf-8')).toContain('stopped');
  });

  it('tracks sessions in session-registry and coordinates cross-process SQLite stop requests', async () => {
    const dbPath = join(dir, '.multi-claude', 'execution.db');
    runInit('org/repo', dbPath);
    runFeatureCreate(dbPath, 'feat-stp', 'Stop', 'Stop test', ['Done'], 'org/repo');
    runFeatureApprove(dbPath, 'feat-stp', 'mike');
    runPacketCreate(dbPath, 'feat-stp', [{
      packet_id: 'feat-stp--be-a',
      title: 'A',
      layer: 'backend',
      descriptor: 'a',
      role: 'builder',
      playbook_id: 'bp',
      goal: 'A',
      allowed_files: ['src/a.ts'],
      verification_profile_id: 'vp',
    }]);
    runPacketReady(dbPath, ['feat-stp--be-a'], 'mike');

    const runId = 'run-xproc-1';
    let abortedA = false;
    let abortedB = false;

    const handleA = {
      packetId: 'feat-stp--be-a',
      abort: () => { abortedA = true; },
      promise: Promise.resolve({} as never),
    };
    const handleB = {
      packetId: 'feat-stp--be-b',
      abort: () => { abortedB = true; },
      promise: Promise.resolve({} as never),
    };

    const early = requestCrossProcessStop(dbPath, runId, 'feat-stp--be-b');
    expect((await pollStopRequests(dbPath, runId)).acknowledgedCount).toBe(0);
    expect(isStopRequestAcknowledged(dbPath, early)).toBe(false);
    registerSession(runId, handleB);
    expect((await pollStopRequests(dbPath, runId)).abortedSessions).toBe(1);
    expect(isStopRequestAcknowledged(dbPath, early)).toBe(true);
    expect(abortedB).toBe(true);
    unregisterSession(runId, handleB);
    abortedB = false;

    registerSession(runId, handleA);
    registerSession(runId, handleB);
    expect(getSession(runId, 'feat-stp--be-a')).toBe(handleA);
    expect(registrySize()).toBeGreaterThanOrEqual(2);
    expect(listActiveSessions().some(s => s.runId === runId && s.packetId === 'feat-stp--be-a')).toBe(true);

    // Cross-process single-packet stop request + poll
    const reqId = requestCrossProcessStop(dbPath, runId, 'feat-stp--be-a');
    expect(isStopRequestAcknowledged(dbPath, reqId)).toBe(false);
    const pollRes = await pollStopRequests(dbPath, runId);
    expect(pollRes.acknowledgedCount).toBe(1);
    expect(pollRes.abortedSessions).toBe(1);
    expect(abortedA).toBe(true);
    expect(abortedB).toBe(false);
    expect(isStopRequestAcknowledged(dbPath, reqId)).toBe(true);

    // Stop-all via poller
    const poller = startStopRequestPoller(dbPath, runId, 20);
    try {
      const reqAll = requestCrossProcessStop(dbPath, runId);
      await new Promise(r => setTimeout(r, 80));
      expect(isStopRequestAcknowledged(dbPath, reqAll)).toBe(true);
      expect(abortedB).toBe(true);
    } finally {
      poller.stop();
      unregisterSession(runId, 'feat-stp--be-a');
      unregisterSession(runId, 'feat-stp--be-b');
    }

    expect(stopSession(runId, 'missing')).toEqual({ stopped: false, wasRegistered: false });
    expect(stopAllSessions('run-empty')).toEqual({ stoppedCount: 0 });
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(99999999)).toBe(false);
  });

  it('protects active worktrees when an external live PID ignores stop, and recovers dead-PID runs cleanly', async () => {
    const dbPath = join(dir, '.multi-claude', 'execution.db');
    runInit('org/repo', dbPath);
    runFeatureCreate(dbPath, 'feat-pid', 'PID', 'PID test', ['Done'], 'org/repo');
    runFeatureApprove(dbPath, 'feat-pid', 'mike');
    runPacketCreate(dbPath, 'feat-pid', [{
      packet_id: 'feat-pid--be-a',
      title: 'A',
      layer: 'backend',
      descriptor: 'a',
      role: 'builder',
      playbook_id: 'bp',
      goal: 'A',
      allowed_files: ['src/a.ts'],
      verification_profile_id: 'vp',
    }]);
    runPacketReady(dbPath, ['feat-pid--be-a'], 'mike');

    // Use parent PID (guaranteed alive and != process.pid) with NO poller running -> stop must time out cleanly without destroying worktree
    const otherLivePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : null;
    const db = openDb(dbPath);
    try {
      db.prepare(`
        INSERT INTO auto_runs (run_id, feature_id, status, started_at, current_wave, total_waves, config_json)
        VALUES ('run-live-pid', 'feat-pid', 'running', ?, 1, 1, '{}')
      `).run(new Date().toISOString());
      db.prepare(`
        INSERT INTO auto_run_workers (worker_id, run_id, packet_id, wave, process_pid, status)
        VALUES ('wkr-live', 'run-live-pid', 'feat-pid--be-a', 1, ?, 'running')
      `).run(otherLivePid ?? 99999999);
    } finally {
      db.close();
    }

    if (otherLivePid && isProcessAlive(otherLivePid)) {
      const unackedStop = await runAutoStop(dbPath, 'run-live-pid', { graceMs: 80 });
      expect(unackedStop.ok).toBe(false);
      if (!unackedStop.ok) {
        expect(unackedStop.error_code).toBe('WORKER_FAILED');
        expect(unackedStop.message).toContain('skipping worktree cleanup');
      }

      const unackedSession = await runAutoStopSession(dbPath, 'run-live-pid', 'feat-pid--be-a', { graceMs: 80 });
      expect(unackedSession.ok).toBe(false);
      if (!unackedSession.ok) expect(unackedSession.error_code).toBe('WORKER_TIMEOUT');
    }

    // Now simulate crashed dead PID -> runAutoStop recovers & stops cleanly!
    const db2 = openDb(dbPath);
    try {
      db2.prepare(`UPDATE auto_run_workers SET process_pid = 99999999 WHERE run_id = 'run-live-pid'`).run();
    } finally {
      db2.close();
    }

    const deadPidStop = await runAutoStop(dbPath, 'run-live-pid', { graceMs: 100 });
    expect(deadPidStop.ok).toBe(true);
    if (deadPidStop.ok) expect(deadPidStop.result.status).toBe('stopped');
  });
});
