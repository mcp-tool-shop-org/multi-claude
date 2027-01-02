/**
 * Canonical status types and role-model mapping.
 *
 * ALL consumers must import from here — no local redefinition.
 * See Phase 9D contract: docs/trials/9D-000-CONTRACT-FREEZE.md
 */

import { CORE_ROLE_DEFINITIONS, resolveRoleDefinition } from './roles.js';

// ── Run statuses ────────────────────────────────────────────────────

export type RunStatus =
  | 'planned'
  | 'running'
  | 'paused'
  | 'completing'
  | 'complete'
  | 'failed'
  | 'stopped';

export const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  'complete', 'failed', 'stopped',
]);

export function isTerminalRunStatus(status: string): status is RunStatus {
  return TERMINAL_RUN_STATUSES.has(status as RunStatus);
}

// ── Worker statuses ─────────────────────────────────────────────────

export type WorkerStatus =
  | 'pending'
  | 'launching'
  | 'running'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'retrying';

export const TERMINAL_WORKER_STATUSES: ReadonlySet<WorkerStatus> = new Set([
  'completed', 'failed', 'timed_out',
]);

// ── Operator decision statuses ──────────────────────────────────────

export type OperatorDecision = 'pending' | 'confirmed' | 'rejected' | 'auto';

// ── Worker outcome (from StopReason → run-level outcome) ────────────

export type WorkerOutcome = 'complete' | 'error' | 'timeout';

// ── Resolved dependency statuses ────────────────────────────────────
// Canonical set: a hard dependency is resolved if the upstream packet
// is in one of these states. Used by wave computation, worklist,
// next-action, and packet graph rendering.

export const RESOLVED_PACKET_STATUSES: ReadonlySet<string> = new Set([
  'verified', 'integrating', 'merged',
]);

// ── Role → Model canonical map ──────────────────────────────────────

export const ROLE_MODEL_MAP: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(CORE_ROLE_DEFINITIONS).map(([role, def]) => [role, def.model]),
);

export function getModelForRole(role: string): string {
  return resolveRoleDefinition(role)?.model ?? 'claude-sonnet-4-6';
}
