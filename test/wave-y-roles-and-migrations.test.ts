import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  openDb,
  migrateDb,
  CURRENT_SCHEMA_VERSION,
  getSchemaVersion,
  needsPacketsRoleMigration,
  ensurePacketsRoleSchema,
  ensureHookDecisionsSchema,
} from '../src/db/connection.js';
import { migrateAllSchemas, migrateHandoffSubsystems } from '../src/db/migrate-all.js';
import { ensureHookDecisionsTable } from '../src/hooks/engine.js';
import { runInit } from '../src/commands/init.js';
import { runFeatureCreate, runFeatureApprove } from '../src/commands/feature.js';
import { runPacketCreate, runPacketReady, type PacketDef } from '../src/commands/packet.js';
import { runClaim } from '../src/commands/claim.js';
import { checkRoleConflict } from '../src/lib/conflicts.js';
import {
  ALL_VALID_ROLES,
  resolveRoleDefinition,
  resolveTransitionActorType,
} from '../src/types/roles.js';

function tempDbPath(): string {
  const dir = join(tmpdir(), 'multi-claude-wave-y-' + randomBytes(4).toString('hex'));
  mkdirSync(dir, { recursive: true });
  return join(dir, 'execution.db');
}

function cleanupDb(dbPath: string): void {
  for (const ext of ['', '-wal', '-shm']) {
    const p = dbPath + ext;
    if (existsSync(p)) unlinkSync(p);
  }
}

/**
 * Create a pre-8720f54 legacy execution database whose `packets.role` CHECK constraint
 * only permits the original 9 roles (missing docs, reviewer, approver, and all 130
 * Role-OS specialist roles).
 */
function createLegacyExecutionDb(dbPath: string): void {
  const db = openDb(dbPath);
  try {
    migrateDb(db);
    // Replace `packets` with a legacy pre-unified-role definition and reset user_version to 1.
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec('DROP TABLE packets;');
      db.exec(`
        CREATE TABLE packets (
          packet_id               TEXT PRIMARY KEY,
          feature_id              TEXT NOT NULL REFERENCES features(feature_id),
          title                   TEXT NOT NULL,
          layer                   TEXT NOT NULL
                                  CHECK (layer IN (
                                    'contract', 'backend', 'state', 'ui',
                                    'integration', 'docs', 'test'
                                  )),
          descriptor              TEXT NOT NULL,
          role                    TEXT NOT NULL
                                  CHECK (role IN (
                                    'architect', 'builder', 'verifier', 'verifier-checklist',
                                    'verifier-analysis', 'integrator', 'coordinator', 'knowledge', 'sweep'
                                  )),
          playbook_id             TEXT NOT NULL,
          status                  TEXT NOT NULL DEFAULT 'draft'
                                  CHECK (status IN (
                                    'draft', 'ready', 'claimed', 'in_progress',
                                    'submitted', 'verifying', 'verified',
                                    'integrating', 'merged',
                                    'blocked', 'failed', 'abandoned', 'superseded'
                                  )),
          goal                    TEXT NOT NULL,
          acceptance_criteria     TEXT,
          context                 TEXT,
          allowed_files           TEXT NOT NULL,
          forbidden_files         TEXT NOT NULL DEFAULT '[]',
          forbidden_rationale     TEXT NOT NULL DEFAULT '{}',
          reference_files         TEXT NOT NULL DEFAULT '[]',
          module_family           TEXT,
          protected_file_access   TEXT NOT NULL DEFAULT 'none'
                                  CHECK (protected_file_access IN ('none', 'merge_only', 'author_approved')),
          seam_file_access        TEXT NOT NULL DEFAULT 'none'
                                  CHECK (seam_file_access IN ('none', 'declare_only', 'modify')),
          merge_with_layer        TEXT,
          sequence_display        INTEGER,
          verification_profile_id TEXT NOT NULL,
          verification_overrides  TEXT,
          rule_profile            TEXT NOT NULL DEFAULT 'builder'
                                  CHECK (rule_profile IN ('builder', 'integration', 'contract', 'docs')),
          contract_delta_policy   TEXT NOT NULL DEFAULT 'declare'
                                  CHECK (contract_delta_policy IN ('none', 'declare', 'fast_path', 'author')),
          knowledge_writeback_required INTEGER NOT NULL DEFAULT 1,
          merge_target            TEXT,
          created_by              TEXT NOT NULL,
          created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          superseded_by_packet_id TEXT REFERENCES packets(packet_id)
        );
      `);
    })();
    db.pragma('foreign_keys = ON');
    db.pragma('user_version = 1');

    // Seed an existing feature, packet, attempt, and claim to prove data + FK preservation
    db.prepare(`
      INSERT INTO features (feature_id, repo_slug, title, objective, status, merge_target, acceptance_criteria, created_by)
      VALUES ('legacy-feat', 'org/repo', 'Legacy Feature', 'Upgrade safely', 'approved', 'main', '["Works"]', 'operator-1')
    `).run();
    db.prepare(`
      INSERT INTO packets (packet_id, feature_id, title, layer, descriptor, role, playbook_id, status, goal, allowed_files, verification_profile_id, created_by)
      VALUES ('legacy-feat--backend-existing', 'legacy-feat', 'Existing', 'backend', 'existing', 'builder', 'bp-1', 'verified', 'Keep row', '["src/a.ts"]', 'vp-1', 'coordinator')
    `).run();
    db.prepare(`
      INSERT INTO packet_attempts (attempt_id, packet_id, attempt_number, started_by, role)
      VALUES ('att-legacy-1', 'legacy-feat--backend-existing', 1, 'worker-legacy', 'builder')
    `).run();
    db.prepare(`
      INSERT INTO claims (claim_id, packet_id, attempt_id, claimed_by, lease_expires_at, is_active)
      VALUES ('clm-legacy-1', 'legacy-feat--backend-existing', 'att-legacy-1', 'worker-legacy', '2099-01-01T00:00:00Z', 0)
    `).run();
  } finally {
    db.close();
  }
}

function makePacketDef(packetId: string, role: string): PacketDef {
  return {
    packet_id: packetId,
    title: `Packet ${packetId}`,
    layer: 'backend',
    descriptor: packetId.split('--backend-')[1] ?? 'item',
    role,
    playbook_id: 'pb-default',
    goal: `Execute ${role} work`,
    allowed_files: ['src/example.ts'],
    verification_profile_id: 'vp-default',
  };
}

describe('35026055 — Existing DB migration for unified packet roles', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath();
    createLegacyExecutionDb(dbPath);
  });

  afterEach(() => {
    cleanupDb(dbPath);
  });

  it('detects legacy packets constraint and upgrades via migrateDb preserving rows, FKs, and indexes', () => {
    const db = openDb(dbPath);
    try {
      expect(needsPacketsRoleMigration(db)).toBe(true);
      expect(getSchemaVersion(db)).toBe(1);

      // Legacy DB rejects unified roles before migration
      expect(() => {
        db.prepare(`
          INSERT INTO packets (packet_id, feature_id, title, layer, descriptor, role, playbook_id, goal, allowed_files, verification_profile_id, created_by)
          VALUES ('legacy-feat--backend-sec', 'legacy-feat', 'Sec', 'backend', 'sec', 'security-reviewer', 'pb', 'Audit', '[]', 'vp', 'coordinator')
        `).run();
      }).toThrow();

      migrateDb(db);

      expect(needsPacketsRoleMigration(db)).toBe(false);
      expect(getSchemaVersion(db)).toBe(CURRENT_SCHEMA_VERSION);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('foreign_key_check') as unknown[]).toHaveLength(0);

      // Existing rows and child FK rows are preserved
      const existingPacket = db
        .prepare(`SELECT packet_id, role, status FROM packets WHERE packet_id = 'legacy-feat--backend-existing'`)
        .get() as { packet_id: string; role: string; status: string } | undefined;
      expect(existingPacket).toEqual({
        packet_id: 'legacy-feat--backend-existing',
        role: 'builder',
        status: 'verified',
      });
      const existingAttempt = db
        .prepare(`SELECT attempt_id FROM packet_attempts WHERE attempt_id = 'att-legacy-1'`)
        .get() as { attempt_id: string } | undefined;
      expect(existingAttempt?.attempt_id).toBe('att-legacy-1');

      // All 4 packets indexes are restored
      const indexes = (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'packets'`).all() as Array<{ name: string }>
      ).map(r => r.name);
      expect(indexes).toContain('idx_packets_feature_status');
      expect(indexes).toContain('idx_packets_status_role');
      expect(indexes).toContain('idx_packets_layer');
      expect(indexes).toContain('idx_packets_feature_active');

      // Idempotent second call
      expect(ensurePacketsRoleSchema(db)).toBe(false);
    } finally {
      db.close();
    }

    // Creating packets with newly unified core & Role-OS specialist roles succeeds
    const created = runPacketCreate(dbPath, 'legacy-feat', [
      makePacketDef('legacy-feat--backend-docs', 'docs'),
      makePacketDef('legacy-feat--backend-rev', 'reviewer'),
      makePacketDef('legacy-feat--backend-app', 'approver'),
      makePacketDef('legacy-feat--backend-be', 'Backend Engineer'),
      makePacketDef('legacy-feat--backend-sec', 'security-reviewer'),
      makePacketDef('legacy-feat--backend-swarm', 'swarm-synthesizer'),
    ]);
    expect(created.ok).toBe(true);
  });

  it('upgrades a pre-existing DB on runInit(..., force=true)', () => {
    const initRes = runInit('org/repo', dbPath, true);
    expect(initRes.ok).toBe(true);

    const created = runPacketCreate(dbPath, 'legacy-feat', [
      makePacketDef('legacy-feat--backend-spec', 'Security Reviewer'),
    ]);
    expect(created.ok).toBe(true);
  });

  it('auto-upgrades a pre-existing DB when runPacketCreate runs directly without init --force', () => {
    const created = runPacketCreate(dbPath, 'legacy-feat', [
      makePacketDef('legacy-feat--backend-auto', 'critic-reviewer'),
    ]);
    expect(created.ok).toBe(true);
  });

  it('returns false when packets table does not exist', () => {
    const bareDb = new Database(':memory:');
    try {
      expect(needsPacketsRoleMigration(bareDb)).toBe(false);
      expect(ensurePacketsRoleSchema(bareDb)).toBe(false);
    } finally {
      bareDb.close();
    }
  });
});

describe('e03ae858 — Packet claims across all 142 roles and reviewer-lane conflict checks', () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = tempDbPath();
    runInit('org/repo', dbPath);
    runFeatureCreate(dbPath, 'roles-feat', 'Roles Feature', 'Verify all roles', ['All roles claim'], 'org/repo');
    runFeatureApprove(dbPath, 'roles-feat', 'operator-1');
  });

  afterEach(() => {
    cleanupDb(dbPath);
  });

  it('maps every registered role to a valid state_transition_log actor_type', () => {
    const allowedActorTypes = new Set([
      'coordinator', 'architect', 'builder', 'verifier',
      'integrator', 'knowledge', 'sweep', 'human', 'system',
    ]);
    expect(ALL_VALID_ROLES.length).toBe(142);
    for (const role of ALL_VALID_ROLES) {
      expect(allowedActorTypes.has(resolveTransitionActorType(role))).toBe(true);
    }
    expect(resolveTransitionActorType('unknown-role')).toBe('system');
  });

  it('claims packets for previously crashing core and Role-OS specialist roles without SQLite CHECK errors', () => {
    const rolesToClaim = [
      'builder',
      'docs',
      'reviewer',
      'approver',
      'verifier-checklist',
      'verifier-analysis',
      'Backend Engineer',
      'backend-engineer',
      'Security Reviewer',
      'security-reviewer',
      'Orchestrator',
      'orchestrator',
      'Docs Architect',
      'docs-architect',
      'Repo Researcher',
      'repo-researcher',
      'Swarm Synthesizer',
      'swarm-synthesizer',
    ];

    const packetDefs = rolesToClaim.map((role, idx) =>
      makePacketDef(`roles-feat--backend-r${idx}`, role),
    );
    const createRes = runPacketCreate(dbPath, 'roles-feat', packetDefs);
    expect(createRes.ok).toBe(true);

    const readyRes = runPacketReady(
      dbPath,
      packetDefs.map(p => p.packet_id),
      'operator-1',
    );
    expect(readyRes.ok).toBe(true);

    for (let i = 0; i < rolesToClaim.length; i++) {
      const pid = packetDefs[i]!.packet_id;
      const role = rolesToClaim[i]!;
      const claimRes = runClaim(dbPath, pid, `worker-${i}`, undefined, undefined, undefined, undefined, { emitHooks: false });
      expect(claimRes.ok).toBe(true);
      if (claimRes.ok) {
        expect(claimRes.result.role).toBe(role);
      }
    }

    const db = openDb(dbPath);
    try {
      // Exact actor_type match ('builder') keeps metadata null
      const builderLog = db.prepare(`
        SELECT actor_type, metadata FROM state_transition_log
        WHERE entity_id = 'roles-feat--backend-r0' AND to_state = 'claimed'
      `).get() as { actor_type: string; metadata: string | null };
      expect(builderLog.actor_type).toBe('builder');
      expect(builderLog.metadata).toBeNull();

      // Mapped role ('security-reviewer') maps to 'verifier' and preserves original role in metadata
      const secLog = db.prepare(`
        SELECT actor_type, metadata FROM state_transition_log
        WHERE entity_id = 'roles-feat--backend-r9' AND to_state = 'claimed'
      `).get() as { actor_type: string; metadata: string | null };
      expect(secLog.actor_type).toBe('verifier');
      expect(JSON.parse(secLog.metadata!)).toEqual({ role: 'security-reviewer' });
    } finally {
      db.close();
    }
  });

  it('blocks self-review across all 30 reviewer-lane roles and enforces integrator independence', () => {
    const reviewerLaneRoles = ALL_VALID_ROLES.filter(
      role => resolveRoleDefinition(role)?.lane === 'reviewer',
    );
    expect(reviewerLaneRoles.length).toBe(30);

    const createRes = runPacketCreate(dbPath, 'roles-feat', [
      makePacketDef('roles-feat--backend-reviewme', 'security-reviewer'),
    ]);
    expect(createRes.ok).toBe(true);
    runPacketReady(dbPath, ['roles-feat--backend-reviewme'], 'operator-1');

    // Simulate worker-1 having previously built/attempted this packet
    const db = openDb(dbPath);
    try {
      db.prepare(`
        INSERT INTO packet_attempts (attempt_id, packet_id, attempt_number, started_by, role)
        VALUES ('att-self-1', 'roles-feat--backend-reviewme', 1, 'worker-1', 'builder')
      `).run();

      for (const reviewerRole of reviewerLaneRoles) {
        const conflict = checkRoleConflict(db, 'roles-feat--backend-reviewme', 'roles-feat', 'worker-1', reviewerRole);
        expect(conflict?.conflict_type).toBe('verifier_built_same_packet');

        const otherWorker = checkRoleConflict(db, 'roles-feat--backend-reviewme', 'roles-feat', 'worker-2', reviewerRole);
        expect(otherWorker).toBeNull();
      }

      const integratorConflict = checkRoleConflict(db, 'roles-feat--backend-reviewme', 'roles-feat', 'worker-1', 'integrator');
      expect(integratorConflict?.conflict_type).toBe('integrator_built_in_feature');
    } finally {
      db.close();
    }

    // End-to-end runClaim rejects worker-1 self-reviewing under 'security-reviewer', allows worker-2
    const blocked = runClaim(dbPath, 'roles-feat--backend-reviewme', 'worker-1', undefined, undefined, undefined, undefined, { emitHooks: false });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error_code).toBe('ROLE_CONFLICT');
    }

    const allowed = runClaim(dbPath, 'roles-feat--backend-reviewme', 'worker-2', undefined, undefined, undefined, undefined, { emitHooks: false });
    expect(allowed.ok).toBe(true);
  });
});

describe('fddb544d — Unified schema migration runner and single-source hook_decisions DDL', () => {
  it('creates hook_decisions with both canonical indexes from schema.sql via ensureHookDecisionsSchema and ensureHookDecisionsTable', () => {
    const db = new Database(':memory:');
    try {
      ensureHookDecisionsSchema(db);
      ensureHookDecisionsTable(db);
      // Second call exercises WeakSet fast path
      ensureHookDecisionsTable(db);

      const indexes = (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'hook_decisions'`).all() as Array<{ name: string }>
      ).map(r => r.name);
      expect(indexes).toContain('idx_hook_decisions_timestamp');
      expect(indexes).toContain('idx_hook_decisions_feature');
    } finally {
      db.close();
    }
  });

  it('migrates core execution DB and all 10 handoff subsystems via migrateAllSchemas idempotently', () => {
    const db = new Database(':memory:');
    try {
      const first = migrateAllSchemas(db);
      expect(first.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(first.subsystems).toEqual([
        'core',
        'handoff',
        'queue',
        'supervisor',
        'routing',
        'flow',
        'intervention',
        'policy',
        'outcome',
        'calibration',
        'promotion',
      ]);

      const tables = new Set(
        (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as Array<{ name: string }>)
          .map(r => r.name),
      );
      expect(tables.has('packets')).toBe(true);
      expect(tables.has('hook_decisions')).toBe(true);
      expect(tables.has('handoff_packets')).toBe(true);
      expect(tables.has('decision_queue_items')).toBe(true);
      expect(tables.has('supervisor_claims')).toBe(true);
      expect(tables.has('routing_routes')).toBe(true);
      expect(tables.has('flow_lane_caps')).toBe(true);
      expect(tables.has('intervention_actions')).toBe(true);
      expect(tables.has('policy_sets')).toBe(true);
      expect(tables.has('outcomes')).toBe(true);
      expect(tables.has('calibration_reports')).toBe(true);
      expect(tables.has('promotion_records')).toBe(true);

      // Idempotent second run + direct subsystem migrator check
      const second = migrateAllSchemas(db);
      expect(second.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
      expect(migrateHandoffSubsystems(db)).toHaveLength(10);
    } finally {
      db.close();
    }
  });
});
