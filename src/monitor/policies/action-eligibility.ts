/**
 * Action Eligibility Policy — Phase 13B.
 *
 * Computes which operator actions are allowed on a queue item
 * based on canonical state from law stores. The UI renders these
 * projections; it never guesses eligibility on its own.
 */

import type { QueueStore } from '../../handoff/queue/queue-store.js';
import type { QueueItem } from '../../handoff/queue/types.js';
import type { SupervisorStore } from '../../handoff/supervisor/supervisor-store.js';
import type { SupervisorClaim } from '../../handoff/supervisor/types.js';
import { TERMINAL_STATUSES } from '../../handoff/queue/types.js';
import type { ActionEligibility } from '../types.js';
import { nowISO } from '../../lib/ids.js';

export interface EligibilityStores {
  queueStore: QueueStore;
  supervisorStore: SupervisorStore;
}

/**
 * Pure state-based action eligibility evaluator (0 SQLite queries).
 * Shared by batch list queries and single-item lookups.
 */
export function computeEligibilityFromState(
  item: QueueItem | null | undefined,
  activeClaim: SupervisorClaim | null | undefined,
  deferredClaim: SupervisorClaim | null | undefined,
  now: string = nowISO(),
): ActionEligibility {
  const disallowAll = (reason: string): ActionEligibility => ({
    claim: { allowed: false, reason },
    release: { allowed: false, reason },
    defer: { allowed: false, reason },
    requeue: { allowed: false, reason },
    escalate: { allowed: false, reason },
  });

  if (!item) return disallowAll('Item not found');

  if (TERMINAL_STATUSES.has(item.status)) {
    return disallowAll(`Item is in terminal state '${item.status}'`);
  }

  if (item.status === 'stale') {
    return disallowAll('Item is stale — re-derive before acting');
  }

  // Determine effective claim state
  const hasActiveClaim = !!activeClaim && activeClaim.leaseExpiresAt > now;
  const hasDeferredClaim = !!deferredClaim && deferredClaim.status === 'deferred';
  const deferExpired = hasDeferredClaim && deferredClaim.deferredUntil != null
    && deferredClaim.deferredUntil <= now;

  // ── Claim eligibility ──
  let claim: ActionEligibility['claim'];
  if (hasActiveClaim) {
    claim = { allowed: false, reason: `Already claimed by '${activeClaim.claimedBy}'` };
  } else if (hasDeferredClaim && !deferExpired) {
    claim = { allowed: false, reason: `Deferred until ${deferredClaim.deferredUntil} by '${deferredClaim.claimedBy}'` };
  } else {
    claim = { allowed: true };
  }

  // ── Release eligibility ──
  const release: ActionEligibility['release'] = hasActiveClaim
    ? { allowed: true }
    : { allowed: false, reason: 'No active claim to release' };

  // ── Defer eligibility ──
  const defer: ActionEligibility['defer'] = hasActiveClaim
    ? { allowed: true }
    : { allowed: false, reason: 'No active claim to defer' };

  // ── Escalate eligibility ──
  const escalate: ActionEligibility['escalate'] = hasActiveClaim
    ? { allowed: true }
    : { allowed: false, reason: 'No active claim to escalate' };

  // ── Requeue eligibility ──
  const requeue: ActionEligibility['requeue'] = (hasDeferredClaim || hasActiveClaim)
    ? { allowed: true }
    : { allowed: false, reason: 'No active or deferred claim to requeue' };

  return { claim, release, defer, requeue, escalate };
}

/**
 * Compute action eligibility for a single queue item.
 * Returns allowed/disallowed with human-readable reasons.
 */
export function computeEligibility(
  stores: EligibilityStores,
  queueItemId: string,
): ActionEligibility {
  const { queueStore, supervisorStore } = stores;

  const item = queueStore.getQueueItem(queueItemId);
  if (!item || TERMINAL_STATUSES.has(item.status) || item.status === 'stale') {
    return computeEligibilityFromState(item, null, null);
  }

  const activeClaim = supervisorStore.getActiveClaim(queueItemId);
  const deferredClaim = supervisorStore.getActiveOrDeferredClaim(queueItemId);
  return computeEligibilityFromState(item, activeClaim, deferredClaim);
}
