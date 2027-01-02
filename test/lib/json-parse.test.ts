import { describe, it, expect } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  isArrayOf,
  isBooleanRecord,
  isNullable,
  isPlainObject,
  isString,
  isStringArray,
  isStringRecord,
  parseJson,
  parseJsonOrDefault,
  parseJsonSafe,
} from '../../src/lib/json-parse.js';
import { validateArtifactManifest, validateWriteback } from '../../src/schema/submission.js';
import { computeActionAvailability } from '../../src/console/action-availability.js';
import { openDb } from '../../src/db/connection.js';
import { HandoffStore } from '../../src/handoff/store/handoff-store.js';
import { QueueStore } from '../../src/handoff/queue/queue-store.js';
import { ensureApprovalTableWithDb, getLatestApprovalWithDb } from '../../src/console/approval-store.js';
import { resolveLastValidHandoffForPacket } from '../../src/handoff/api/resolve-handoff.js';
import { computePacketHash } from '../../src/handoff/integrity/hash.js';

describe('Safe JSON Parsing, Runtime Shape Guards & Encapsulation (6e97409e)', () => {
  it('validates syntax and shape with contextual errors in parseJson / parseJsonSafe / parseJsonOrDefault', () => {
    expect(parseJson('["a","b"]', isStringArray, 'test.arr')).toEqual(['a', 'b']);
    expect(() => parseJson('{bad', isStringArray, 'test.arr')).toThrow(/Invalid JSON in test\.arr/);
    expect(() => parseJson('[1,2]', isStringArray, 'test.arr')).toThrow(/Invalid JSON shape in test\.arr/);

    expect(parseJsonSafe('{"k":"v"}', isStringRecord, 'test.rec')).toEqual({ ok: true, value: { k: 'v' } });
    expect(parseJsonSafe('{"k":123}', isStringRecord, 'test.rec').ok).toBe(false);

    expect(parseJsonSafe('{"a":true,"b":false}', isBooleanRecord, 'test.bool')).toEqual({
      ok: true,
      value: { a: true, b: false },
    });
    expect(parseJsonSafe('{"a":"yes"}', isBooleanRecord, 'test.bool').ok).toBe(false);

    expect(parseJsonOrDefault('not-json', isStringArray, ['fallback'])).toEqual(['fallback']);
    expect(parseJsonOrDefault('{"wrong":true}', isStringArray, ['fallback'])).toEqual(['fallback']);
    expect(parseJsonOrDefault(null, isStringArray, ['fallback'])).toEqual(['fallback']);

    expect(isArrayOf(isString)(['x', 'y'])).toBe(true);
    expect(isNullable(isPlainObject)(null)).toBe(true);
    expect(isNullable(isPlainObject)({})).toBe(true);
    expect(isNullable(isPlainObject)([])).toBe(false);
  });

  it('rejects malformed optional writebacks while accepting empty optional writeback objects', () => {
    expect('error' in validateWriteback('[]', false)).toBe(true);
    expect('error' in validateWriteback('{"writeback": "not-an-object"}', false)).toBe(true);
    expect('error' in validateWriteback('{"writeback": {"prose": "bad"}}', false)).toBe(true);

    const emptyOpt = validateWriteback('{}', false);
    expect('writeback' in emptyOpt).toBe(true);

    const validArt = validateArtifactManifest(JSON.stringify({
      files_created: ['src/a.ts'],
      files_modified: [],
      files_deleted: [],
      test_files: ['test/a.test.ts'],
    }));
    expect('manifest' in validArt).toBe(true);
  });

  it('handles null runModel cleanly in computeActionAvailability without double casts', () => {
    const emptyFeed = {
      events: [{
        id: 'hk-1',
        timestamp: '2026-12-29T00:00:00Z',
        event: 'packet.verified',
        entityId: 'p1',
        featureId: 'f1',
        ruleMatched: 'r1',
        action: 'launch_workers',
        packets: ['p1'],
        mode: 'advisory' as const,
        operatorDecision: 'pending' as const,
        executed: false,
        reason: 'ready',
        conditions: null,
      }],
      summary: {
        totalDecisions: 1,
        pendingApprovals: 1,
        autoExecuted: 0,
        confirmedByOperator: 0,
        rejectedByOperator: 0,
        byEvent: {},
        byAction: {},
        byRule: {},
      },
      queriedAt: '2026-12-29T00:00:00Z',
    };

    const hookAvail = computeActionAvailability('resolve_hook', 'hk-1', null, emptyFeed);
    expect(hookAvail.available).toBe(true);

    const stopAvail = computeActionAvailability('stop_run', 'run-1', null, emptyFeed);
    expect(stopAvail.available).toBe(false);
    expect(stopAvail.reason).toContain('No active run');
  });

  it('throws contextual errors on corrupted SQLite JSON columns and uses public findHandoffBySourcePacket', () => {
    const dir = join(tmpdir(), `mc-json-store-${randomBytes(4).toString('hex')}`);
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, 'test.db');
    const db = openDb(dbPath);
    try {
      // 1. ApprovalStore rejects corrupted binding_json
      ensureApprovalTableWithDb(db);
      db.prepare(`
        INSERT INTO run_approvals (id, run_id, status, approver, reason, binding_json, decided_at)
        VALUES ('apr-bad', 'run-1', 'approved', 'op', 'ok', '{"corrupt": true}', '2026-12-29T00:00:00Z')
      `).run();
      expect(() => getLatestApprovalWithDb(db, 'run-1')).toThrow(/run_approvals\.binding_json/);

      // 2. QueueStore rejects corrupted brief JSON
      const queueStore = new QueueStore(db);
      queueStore.migrate();
      db.prepare(`
        INSERT INTO decision_briefs
          (brief_id, handoff_id, packet_version, baseline_packet_version, brief_version,
           role, summary, delta_summary_json, blockers_json, evidence_coverage_json,
           eligibility_json, risks_json, open_loops_json, decision_refs_json, created_at)
        VALUES ('br-bad', 'ho-1', 1, NULL, '1.0.0', 'reviewer', 'sum', 'not-array', '[]', '{}', '{}', '[]', '[]', '[]', '2026-12-29T00:00:00Z')
      `).run();
      expect(() => queueStore.getBrief('br-bad')).toThrow(/decision_briefs\.delta_summary_json/);

      // 3. HandoffStore.findHandoffBySourcePacket works cleanly via public method
      const handoffStore = new HandoffStore(db);
      handoffStore.migrate();
      handoffStore.createPacket({
        handoffId: 'ho-src-1',
        projectId: 'proj-1',
        runId: 'run-1',
        currentVersion: 1,
        status: 'active',
        createdAt: '2026-12-29T00:00:00Z',
        updatedAt: '2026-12-29T00:00:00Z',
      });
      const instructions = { authoritative: ['a'], constraints: [], prohibitions: [] };
      const scope = { projectId: 'proj-1', runId: 'run-1', sourcePacketId: 'pkt-42' };
      const contentHash = computePacketHash({
        summary: 'test summary',
        instructions,
        decisions: [],
        rejected: [],
        openLoops: [],
        artifacts: [],
        scope,
      });
      handoffStore.insertVersion({
        handoffId: 'ho-src-1',
        packetVersion: 1,
        createdAt: '2026-12-29T00:00:00Z',
        summary: 'test summary',
        instructionsJson: JSON.stringify(instructions),
        decisionsJson: '[]',
        rejectedJson: '[]',
        openLoopsJson: '[]',
        artifactsJson: '[]',
        scopeJson: JSON.stringify(scope),
        contentHash,
      });
      expect(handoffStore.findHandoffBySourcePacket('pkt-42', 'proj-1')).toBe('ho-src-1');
      const resolved = resolveLastValidHandoffForPacket(handoffStore, 'pkt-42', 'proj-1');
      expect(resolved.ok).toBe(true);
    } finally {
      db.close();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });
});
