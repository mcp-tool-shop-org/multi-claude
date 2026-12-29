/**
 * Control Plane Monitor — Overview query.
 *
 * Computes a top-level snapshot of the entire control plane.
 */

import type { QueueStore } from '../../handoff/queue/queue-store.js';
import type { SupervisorStore } from '../../handoff/supervisor/supervisor-store.js';
import type { RoutingStore } from '../../handoff/routing/routing-store.js';
import type { FlowStore } from '../../handoff/flow/flow-store.js';
import type { InterventionStore } from '../../handoff/intervention/intervention-store.js';
import type { PolicyStore } from '../../handoff/policy/policy-store.js';
import type { OutcomeStore } from '../../handoff/outcome/outcome-store.js';
import type { PromotionStore } from '../../handoff/promotion/promotion-store.js';
import { ALL_LANES } from '../../handoff/routing/types.js';
import type { RoutingLane } from '../../handoff/routing/types.js';
import type { Intervention } from '../../handoff/intervention/types.js';
import {
  computeLaneStateFromPrecomputed,
  detectStarvationFromPrecomputed,
  loadPrecomputedFlowState,
} from '../../handoff/flow/flow-actions.js';
import { deriveHealthSnapshot } from '../../handoff/intervention/intervention-actions.js';
import { nowISO } from '../../lib/ids.js';
import type { OverviewSnapshot, LaneHealthSummary } from '../types.js';
import { queryActivity } from './activity-query.js';

export interface OverviewStores {
  queueStore: QueueStore;
  supervisorStore: SupervisorStore;
  routingStore: RoutingStore;
  flowStore: FlowStore;
  interventionStore: InterventionStore;
  policyStore: PolicyStore;
  outcomeStore: OutcomeStore;
  promotionStore: PromotionStore;
}

export function queryOverview(stores: OverviewStores): OverviewSnapshot {
  const {
    queueStore, supervisorStore, routingStore, flowStore,
    interventionStore, policyStore, outcomeStore, promotionStore,
  } = stores;

  // Bulk load shared state once per poll
  const allItems = queueStore.listQueue();
  const pendingItems = allItems.filter(i => i.status === 'pending').length;
  const activeOrDeferredClaims = supervisorStore.listClaims({ activeOnly: true });
  const claimedItems = activeOrDeferredClaims.length;
  const deferredItems = activeOrDeferredClaims.filter(c => c.status === 'deferred').length;

  // Outcomes (indexed COUNT(*))
  const openOutcomes = outcomeStore.countOutcomes('open');
  const closedOutcomes = outcomeStore.countOutcomes('closed');

  // Active interventions (loaded once and indexed by lane)
  const activeInterventionList = interventionStore.listInterventions({ activeOnly: true });
  const activeInterventions = activeInterventionList.length;
  const activeInterventionByLane = new Map<RoutingLane, Intervention>();
  for (const iv of activeInterventionList) {
    if (!activeInterventionByLane.has(iv.lane)) {
      activeInterventionByLane.set(iv.lane, iv);
    }
  }

  // Trials
  const activeTrials = promotionStore.getActiveTrials();

  // Precompute flow state once across all lanes (no per-lane N+1 queries)
  const flowState = loadPrecomputedFlowState(
    flowStore, routingStore, supervisorStore, queueStore,
    { activeClaims: activeOrDeferredClaims, queueItems: allItems },
  );

  // Lane health
  const lanes: LaneHealthSummary[] = ALL_LANES.map(lane => {
    const capState = computeLaneStateFromPrecomputed(flowState, lane);
    const starvedCount = detectStarvationFromPrecomputed(flowState, 0, lane).length;
    const intervention = activeInterventionByLane.get(lane) ?? null;
    const snapshot = deriveHealthSnapshot(
      flowStore, routingStore, supervisorStore, queueStore, interventionStore, lane,
      undefined,
      { laneState: capState, starvedCount, activeIntervention: intervention },
    );

    return {
      lane,
      wipCap: capState.wipCap,
      activeCount: capState.activeCount,
      pendingCount: capState.pendingCount,
      overflowCount: capState.overflowCount,
      starvedCount: 0, // derived on demand, not stored
      healthState: snapshot.healthState,
      hasIntervention: !!intervention,
      interventionAction: intervention?.action ?? null,
    };
  });

  // Active policy
  const activePolicy = policyStore.getActivePolicy();

  // Recent activity
  const recentActivity = queryActivity(stores, { limit: 20 });

  return {
    computedAt: nowISO(),
    counts: {
      pendingItems,
      claimedItems,
      deferredItems,
      totalActiveItems: allItems.filter(i => !['approved', 'rejected', 'completed', 'cancelled'].includes(i.status)).length,
      openOutcomes,
      closedOutcomes,
      activeInterventions,
      activeTrials: activeTrials.length,
    },
    lanes,
    recentActivity,
    activePolicy: {
      policySetId: activePolicy?.policySetId ?? null,
      version: activePolicy?.policyVersion ?? null,
      activatedAt: activePolicy?.activatedAt ?? null,
    },
    activeTrials: activeTrials.map(t => ({
      promotionId: t.promotionId,
      candidatePolicySetId: t.candidatePolicySetId,
      baselinePolicySetId: t.baselinePolicySetId,
      status: t.status,
      trialStartedAt: t.trialStartedAt,
      scope: t.scope,
    })),
  };
}
