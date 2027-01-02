import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { openDb, migrateDb } from '../../src/db/connection.js';
import {
  ALL_VALID_ROLES,
  CORE_ROLE_DEFINITIONS,
  ROLE_OS_SPECIALIST_DEFINITIONS,
  getCanonicalRole,
  isValidRole,
  resolveHandoffLane,
  resolveRoleDefinition,
} from '../../src/types/roles.js';
import { getToolProfile, ROLE_TOOL_PROFILES } from '../../src/runtime/tool-profiles.js';
import { getModelForRole, ROLE_MODEL_MAP } from '../../src/types/statuses.js';
import { bridgeExecutionPacket } from '../../src/handoff/bridge/execution-to-handoff.js';
import { runPacketCreate } from '../../src/commands/packet.js';

const dirs: string[] = [];

function makeTempDb(): string {
  const dir = join(tmpdir(), `mc-role-reg-${randomBytes(4).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return join(dir, 'test.db');
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe('e4722c18: Unified Role Registry across DB CHECK, Tool Profiles, Hooks, Lanes, and Role-OS', () => {
  it('keeps core execution roles, ROLE_TOOL_PROFILES, and ROLE_MODEL_MAP in 1:1 parity', () => {
    const coreRoles = Object.keys(CORE_ROLE_DEFINITIONS).sort();
    expect(coreRoles.length).toBe(12);
    expect(Object.keys(ROLE_TOOL_PROFILES).sort()).toEqual(coreRoles);
    expect(Object.keys(ROLE_MODEL_MAP).sort()).toEqual(coreRoles);

    // Previously crashing DB/hook roles now resolve cleanly without throwing
    for (const role of ['verifier', 'verifier-checklist', 'verifier-analysis', 'coordinator', 'sweep', 'docs', 'reviewer', 'approver']) {
      expect(isValidRole(role)).toBe(true);
      expect(getToolProfile(role).length).toBeGreaterThan(0);
      expect(getModelForRole(role)).toBeTruthy();
    }
  });

  it('accepts every core role, hook policy role, and all 65 Role-OS specialist roles (names + slugs) in SQLite packets.role and getToolProfile', () => {
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      migrateDb(db);
      db.prepare(`
        INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
        VALUES ('feat-roles', 'org/repo', 'Role Registry', 'Verify all roles', 'approved', 'main', '[]', 'test')
      `).run();
      db.prepare(`
        INSERT INTO verification_profiles (verification_profile_id, repo_slug, layer, name, rule_profile, steps, created_at)
        VALUES ('vp-1', 'org/repo', 'backend', 'vp', 'builder', '[]', '2027-01-01T00:00:00Z')
      `).run();

      const insertStmt = db.prepare(`
        INSERT INTO packets (
          packet_id, feature_id, title, layer, descriptor, role, playbook_id,
          goal, allowed_files, verification_profile_id, created_by
        ) VALUES (?, 'feat-roles', 'T', 'backend', ?, ?, 'pb', 'Goal', '["src/**"]', 'vp-1', 'test')
      `);

      expect(Object.keys(ROLE_OS_SPECIALIST_DEFINITIONS).length).toBe(65);
      expect(ALL_VALID_ROLES.length).toBeGreaterThanOrEqual(12 + 65);

      let idx = 0;
      for (const role of ALL_VALID_ROLES) {
        idx += 1;
        const pid = `feat-roles--backend-r${idx}`;
        expect(() => insertStmt.run(pid, `r${idx}`, role)).not.toThrow();
        expect(getToolProfile(role).length).toBeGreaterThan(0);
        expect(getCanonicalRole(role)).toBeTruthy();
      }

      // Unknown role still fails closed at SQLite CHECK, getToolProfile, and runPacketCreate
      expect(() => insertStmt.run('feat-roles--backend-bad', 'bad', 'not-a-real-role')).toThrow();
      expect(() => getToolProfile('not-a-real-role')).toThrow(/Unknown worker role/);
      expect(resolveRoleDefinition('not-a-real-role')).toBeUndefined();
      expect(isValidRole('')).toBe(false);
    } finally {
      db.close();
    }

    const createBad = runPacketCreate(dbPath, 'feat-roles', [{
      packet_id: 'feat-roles--backend-bad-cli',
      title: 'Bad',
      layer: 'backend',
      descriptor: 'bad-cli',
      role: 'not-a-real-role',
      playbook_id: 'pb',
      goal: 'Fail closed',
      allowed_files: ['src/**'],
      verification_profile_id: 'vp-1',
    }]);
    expect(createBad.ok).toBe(false);
  });

  it('routes verifiers, reviewers, approvers, and Role-OS specialists to the correct Handoff Spine lane', () => {
    expect(resolveHandoffLane('builder')).toBe('worker');
    expect(resolveHandoffLane('docs')).toBe('worker');
    expect(resolveHandoffLane('verifier')).toBe('reviewer');
    expect(resolveHandoffLane('verifier-checklist')).toBe('reviewer');
    expect(resolveHandoffLane('verifier-analysis')).toBe('reviewer');
    expect(resolveHandoffLane('reviewer')).toBe('reviewer');
    expect(resolveHandoffLane('approver')).toBe('approver');
    expect(resolveHandoffLane('coordinator')).toBe('approver');

    // Role-OS specialist display names & kebab-case slugs
    expect(resolveHandoffLane('Backend Engineer')).toBe('worker');
    expect(resolveHandoffLane('backend-engineer')).toBe('worker');
    expect(resolveHandoffLane('Security Reviewer')).toBe('reviewer');
    expect(resolveHandoffLane('security-reviewer')).toBe('reviewer');
    expect(resolveHandoffLane('Critic Reviewer')).toBe('reviewer');
    expect(resolveHandoffLane('Orchestrator')).toBe('approver');
    expect(resolveHandoffLane('judge')).toBe('approver');

    // Real bridgeExecutionPacket routes a Security Reviewer packet to the reviewer lane
    const dbPath = makeTempDb();
    const db = openDb(dbPath);
    try {
      migrateDb(db);
      db.prepare(`
        INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
        VALUES ('feat-lane', 'org/repo', 'Lane Check', 'Check lane', 'in_progress', 'main', '[]', 'test')
      `).run();
      db.prepare(`
        INSERT INTO verification_profiles (verification_profile_id, repo_slug, layer, name, rule_profile, steps, created_at)
        VALUES ('vp-1', 'org/repo', 'backend', 'vp', 'builder', '[]', '2027-01-01T00:00:00Z')
      `).run();
      db.prepare(`
        INSERT INTO packets (
          packet_id, feature_id, title, layer, descriptor, role, playbook_id,
          goal, allowed_files, verification_profile_id, created_by
        ) VALUES ('feat-lane--sec-1', 'feat-lane', 'Sec Review', 'backend', 'sec-1', 'Security Reviewer', 'pb-sec', 'Audit auth', '["src/**"]', 'vp-1', 'test')
      `).run();

      const bridged = bridgeExecutionPacket({ db, packetId: 'feat-lane--sec-1', runId: 'run-lane-1' });
      expect(bridged.ok).toBe(true);
      if (!bridged.ok) return;
      expect(bridged.input.lane).toBe('reviewer');
    } finally {
      db.close();
    }
  });
});
