/**
 * Handoff Spine — Resolve last valid handoff version.
 *
 * Walks versions in reverse order, skipping invalidated ones,
 * and returns the last valid packet. This is the trust anchor
 * for recovery: "what was the last known-good state?"
 *
 * Resolution is deterministic and exact — no fuzzy matching.
 */

import type { HandoffStore } from '../store/handoff-store.js';
import type { HandoffPacket, HandoffId } from '../schema/packet.js';

// ── Result types ─────────────────────────────────────────────────────

export interface ResolvedHandoff {
  ok: true;
  packet: HandoffPacket;
  /** The version number that was resolved (may be < currentVersion) */
  resolvedVersion: number;
  /** True if the resolved version is not the latest (i.e., newer versions were invalidated) */
  isRollback: boolean;
  /** Number of versions that were skipped due to invalidation */
  skippedVersions: number;
}

export interface ResolvedHandoffError {
  ok: false;
  error: string;
  /** Reason code for structured logging */
  reason: 'not_found' | 'all_invalidated' | 'no_versions';
  handoffId?: string;
}

// ── Resolver: by handoff ID ──────────────────────────────────────────

/**
 * Resolve the last valid version of a handoff packet.
 * Walks versions from newest to oldest, skipping invalidated ones.
 */
export function resolveLastValidHandoff(
  store: HandoffStore,
  handoffId: HandoffId,
): ResolvedHandoff | ResolvedHandoffError {
  const record = store.getPacket(handoffId);
  if (!record) {
    return { ok: false, error: `Handoff '${handoffId}' not found`, reason: 'not_found', handoffId };
  }

  const versions = store.listVersions(handoffId);
  if (versions.length === 0) {
    return { ok: false, error: `Handoff '${handoffId}' has no versions`, reason: 'no_versions', handoffId };
  }

  // Walk from newest to oldest
  let skippedVersions = 0;
  for (let i = versions.length - 1; i >= 0; i--) {
    const version = versions[i]!;
    if (!store.isVersionInvalidated(handoffId, version.packetVersion)) {
      const packet = store.reconstructPacket(handoffId, version.packetVersion);
      if (packet) {
        return {
          ok: true,
          packet,
          resolvedVersion: version.packetVersion,
          isRollback: version.packetVersion < record.currentVersion,
          skippedVersions,
        };
      }
    }
    skippedVersions++;
  }

  return {
    ok: false,
    error: `All ${versions.length} version(s) of handoff '${handoffId}' are invalidated`,
    reason: 'all_invalidated',
    handoffId,
  };
}

// ── Resolver: by source packet ID (execution DB packet_id) ──────────

/**
 * Find the most recent handoff for a given source packet ID,
 * then resolve its last valid version.
 *
 * This is the bridge between "execution DB packet failed" and
 * "what was the last valid handoff state for this packet?"
 */
export function resolveLastValidHandoffForPacket(
  store: HandoffStore,
  sourcePacketId: string,
  projectId: string,
): ResolvedHandoff | ResolvedHandoffError {
  const handoffId = store.findHandoffBySourcePacket(sourcePacketId, projectId);
  if (!handoffId) {
    return {
      ok: false,
      error: `No handoff found for source packet '${sourcePacketId}' in project '${projectId}'`,
      reason: 'not_found',
    };
  }

  return resolveLastValidHandoff(store, handoffId);
}
