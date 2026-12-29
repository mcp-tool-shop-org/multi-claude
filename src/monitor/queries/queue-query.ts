/**
 * Control Plane Monitor — Queue query.
 *
 * Projects queue items with routing, claim, flow, and outcome state joined.
 */

import type { QueueStore } from '../../handoff/queue/queue-store.js';
import type { SupervisorStore } from '../../handoff/supervisor/supervisor-store.js';
import type { SupervisorClaim } from '../../handoff/supervisor/types.js';
import type { RoutingStore } from '../../handoff/routing/routing-store.js';
import type { FlowStore } from '../../handoff/flow/flow-store.js';
import type { OutcomeStore } from '../../handoff/outcome/outcome-store.js';
import type { QueueListItem, QueueListFilters } from '../types.js';
import { computeEligibilityFromState } from '../policies/action-eligibility.js';
import { nowISO } from '../../lib/ids.js';

export interface QueueQueryStores {
  queueStore: QueueStore;
  supervisorStore: SupervisorStore;
  routingStore: RoutingStore;
  flowStore: FlowStore;
  outcomeStore: OutcomeStore;
}

export function queryQueueList(
  stores: QueueQueryStores,
  filters?: QueueListFilters,
): QueueListItem[] {
  const { queueStore, supervisorStore, routingStore, flowStore, outcomeStore } = stores;

  let items = queueStore.listQueue();

  // Apply status filter first to minimize downstream work
  if (filters?.status) {
    items = items.filter(i => i.status === filters.status);
  }

  if (items.length === 0) {
    return [];
  }

  const itemIds = items.map(i => i.queueItemId);

  // Batch fetch routes, claims, overflow, and outcomes once (constant SQLite queries)
  const activeRouteByItem = routingStore.getActiveRoutesBatch(itemIds);

  const allActiveOrDeferredClaims = supervisorStore.listClaims({ activeOnly: true });
  const activeClaimByItem = new Map<string, SupervisorClaim>();
  const activeOrDeferredByItem = new Map<string, SupervisorClaim>();
  for (const claim of allActiveOrDeferredClaims) {
    if (!activeOrDeferredByItem.has(claim.queueItemId)) {
      activeOrDeferredByItem.set(claim.queueItemId, claim);
    }
    if (claim.status === 'active' && !activeClaimByItem.has(claim.queueItemId)) {
      activeClaimByItem.set(claim.queueItemId, claim);
    }
  }

  const overflowSet = new Set(flowStore.listOverflow().map(o => o.queueItemId));
  const outcomeByItem = outcomeStore.getOutcomesByQueueItems(itemIds);

  // Apply filters in memory before slicing and fetching latest event timestamps
  let filteredItems = items;
  if (filters?.hasOutcome !== undefined) {
    filteredItems = filteredItems.filter(i =>
      filters.hasOutcome ? outcomeByItem.has(i.queueItemId) : !outcomeByItem.has(i.queueItemId),
    );
  }
  if (filters?.lane) {
    filteredItems = filteredItems.filter(i => activeRouteByItem.get(i.queueItemId)?.lane === filters.lane);
  }
  if (filters?.claimed !== undefined) {
    filteredItems = filteredItems.filter(i => {
      const hasClaimant = !!activeClaimByItem.get(i.queueItemId)?.claimedBy;
      return filters.claimed ? hasClaimant : !hasClaimant;
    });
  }
  if (filters?.limit) {
    filteredItems = filteredItems.slice(0, filters.limit);
  }

  if (filteredItems.length === 0) {
    return [];
  }

  // Batch fetch latest event timestamps only for the final sliced rows
  const latestEventByItem = queueStore.getLatestEventTimestamps(
    filteredItems.map(i => i.queueItemId),
  );
  const now = nowISO();

  return filteredItems.map(item => {
    const route = activeRouteByItem.get(item.queueItemId) ?? null;
    const activeClaim = activeClaimByItem.get(item.queueItemId) ?? null;
    const activeOrDeferred = activeOrDeferredByItem.get(item.queueItemId) ?? null;
    const outcome = outcomeByItem.get(item.queueItemId);

    return {
      queueItemId: item.queueItemId,
      handoffId: item.handoffId,
      role: item.role,
      priorityClass: item.priorityClass,
      status: item.status,

      lane: route?.lane ?? null,
      assignedTarget: route?.assignedTarget ?? null,

      claimant: activeClaim?.claimedBy ?? null,
      claimStatus: activeClaim?.status ?? null,
      leaseExpiresAt: activeClaim?.leaseExpiresAt ?? null,

      isOverflow: overflowSet.has(item.queueItemId),
      isStarved: false, // computed on demand

      policySetId: outcome?.policySetId ?? null,

      createdAt: item.createdAt,
      lastUpdatedAt: latestEventByItem.get(item.queueItemId) ?? item.createdAt,

      hasOutcome: !!outcome,
      outcomeStatus: outcome?.status ?? null,

      actions: computeEligibilityFromState(item, activeClaim, activeOrDeferred, now),
    };
  });
}
