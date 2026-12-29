import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { runInit } from '../../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../../src/commands/feature.js';
import { runPacketCreate } from '../../src/commands/packet.js';
import { openDb } from '../../src/db/connection.js';
import {
  emitHookEvent,
  getRecentDecisions,
  processHookEvent,
  resolveDecision,
} from '../../src/hooks/engine.js';
import { hooksCommand } from '../../src/commands/hooks.js';

describe('Hook Engine Row Mapping, Error Reporting & CLI Exit Codes (ddd9f075)', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = join(tmpdir(), `mc-hooks-test-${randomBytes(4).toString('hex')}`);
    mkdirSync(dir, { recursive: true });
    dbPath = join(dir, '.multi-claude', 'execution.db');
    runInit('org/repo', dbPath);
    runFeatureCreate(dbPath, 'feat-hk', 'Hooks', 'Test hooks', ['Done'], 'org/repo');
    runFeatureApprove(dbPath, 'feat-hk', 'mike');
    runPacketCreate(dbPath, 'feat-hk', [{
      packet_id: 'feat-hk--be-a',
      title: 'A',
      layer: 'backend',
      descriptor: 'a',
      role: 'builder',
      playbook_id: 'bp',
      goal: 'A',
      allowed_files: ['src/a.ts'],
      verification_profile_id: 'vp',
    }]);
  });

  afterEach(() => {
    process.exitCode = undefined;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  });

  it('maps SQLite snake_case hook_decisions rows to camelCase HookDecisionLog with boolean executed', () => {
    const emitted = emitHookEvent(dbPath, 'packet.verified', 'packet', 'feat-hk--be-a', 'feat-hk', 'advisory');
    expect(emitted.log.id).toBeTruthy();

    const recent = getRecentDecisions(dbPath, 10);
    expect(recent).toHaveLength(1);
    const item = recent[0]!;
    expect(item.id).toBe(emitted.log.id);
    expect(item.event).toBe('packet.verified');
    expect(item.eventEntityId).toBe('feat-hk--be-a');
    expect(item.featureId).toBe('feat-hk');
    expect(typeof item.conditionsJson).toBe('string');
    expect(typeof item.packetsJson).toBe('string');
    expect(item.operatorDecision).toBe('pending');
    expect(item.executed).toBe(false);

    // Confirm decision -> executed becomes boolean true
    expect(resolveDecision(dbPath, item.id, 'confirmed')).toBe(true);
    const updated = getRecentDecisions(dbPath, 10)[0]!;
    expect(updated.operatorDecision).toBe('confirmed');
    expect(updated.executed).toBe(true);

    // Reject decision -> executed becomes boolean false
    expect(resolveDecision(dbPath, item.id, 'rejected')).toBe(true);
    const rejected = getRecentDecisions(dbPath, 10)[0]!;
    expect(rejected.operatorDecision).toBe('rejected');
    expect(rejected.executed).toBe(false);
  });

  it('returns false for missing decision IDs even on a fresh database without hook_decisions table', () => {
    const freshDb = join(dir, 'fresh-empty.db');
    expect(resolveDecision(freshDb, 'hook-nonexistent', 'confirmed')).toBe(false);
    expect(getRecentDecisions(freshDb, 5)).toEqual([]);
  });

  it('logs diagnostic errors instead of silently swallowing SQLite failures', () => {
    // Install a failing insert trigger on hook_decisions to exercise processHookEvent persistence catch block
    const db = openDb(dbPath);
    try {
      db.exec(`
        CREATE TRIGGER fail_hook_insert BEFORE INSERT ON hook_decisions
        BEGIN
          SELECT RAISE(ABORT, 'simulated hook insert error');
        END;
      `);
    } finally {
      db.close();
    }

    const badPath = join(dir, 'missing-parent', 'sub', 'nope.db');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const processed = processHookEvent(dbPath, {
        event: 'packet.verified',
        entityType: 'packet',
        entityId: 'feat-hk--be-a',
        featureId: 'feat-hk',
        timestamp: new Date().toISOString(),
      });
      expect(processed.log.id).toBeTruthy();
      expect(getRecentDecisions(badPath)).toEqual([]);
      expect(resolveDecision(badPath, 'hook-1', 'confirmed')).toBe(false);
      expect(errSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('sets non-zero exitCode in hooks CLI on missing ID or invalid --resolution', async () => {
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    try {
      await hooksCommand().parseAsync(
        ['evaluate', '--event', 'packet.verified', '--entity-type', 'packet', '--entity-id', 'feat-hk--be-a', '--feature', 'feat-hk', '--db-path', dbPath],
        { from: 'user' },
      );
      const evalOut = JSON.parse(logs.at(-1)!);
      expect(evalOut.ok).toBe(true);
      const decisionId = evalOut.result.decision_id as string;

      await hooksCommand().parseAsync(['log', '--limit', '5', '--db-path', dbPath], { from: 'user' });
      const logOut = JSON.parse(logs.at(-1)!);
      expect(logOut.result.count).toBe(1);
      expect(logOut.result.decisions[0].eventEntityId).toBe('feat-hk--be-a');

      // Valid resolve succeeds
      await hooksCommand().parseAsync(
        ['resolve', '--decision', decisionId, '--resolution', 'confirmed', '--db-path', dbPath],
        { from: 'user' },
      );
      expect(JSON.parse(logs.at(-1)!).ok).toBe(true);
      expect(process.exitCode).toBeUndefined();

      // Missing decision ID sets exitCode = 1
      await hooksCommand().parseAsync(
        ['resolve', '--decision', 'hook-does-not-exist', '--resolution', 'confirmed', '--db-path', dbPath],
        { from: 'user' },
      );
      expect(JSON.parse(logs.at(-1)!).ok).toBe(false);
      expect(process.exitCode).toBe(1);

      // Invalid resolution value sets exitCode = 1
      process.exitCode = undefined;
      await hooksCommand().parseAsync(
        ['resolve', '--decision', decisionId, '--resolution', 'bogus', '--db-path', dbPath],
        { from: 'user' },
      );
      const invalidOut = JSON.parse(logs.at(-1)!);
      expect(invalidOut.ok).toBe(false);
      expect(invalidOut.error_code).toBe('INVALID_RESOLUTION');
      expect(process.exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
    }
  });
});
