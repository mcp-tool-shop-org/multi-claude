/**
 * Control Plane Monitor — Lane health query.
 *
 * Per-lane operational state with capacity, pressure, and intervention detail.
 */

import type { QueueStore } from '../../handoff/queue/queue-store.js';
import type { SupervisorStore } from '../../handoff/supervisor/supervisor-store.js';
import type { RoutingStore } from '../../handoff/routing/routing-store.js';
import type { FlowStore } from '../../handoff/flow/flow-store.js';
import type { InterventionStore } from '../../handoff/intervention/intervention-store.js';
import type { PolicyStore } from '../../handoff/policy/policy-store.js';
import type { PromotionStore } from '../../handoff/promotion/promotion-store.js';
import type { RoutingLane } from '../../handoff/routing/types.js';
import { ALL_LANES } from '../../handoff/routing/types.js';
import type { Intervention } from '../../handoff/intervention/types.js';
import {
  computeLaneStateFromPrecomputed,
  detectStarvationFromPrecomputed,
  loadPrecomputedFlowState,
  type PrecomputedFlowState,
} from '../../handoff/flow/flow-actions.js';
import { deriveHealthSnapshot } from '../../handoff/intervention/intervention-actions.js';
import { resolveActivePolicy } from '../../handoff/policy/policy-actions.js';
import type { LaneHealthView, ActivityEvent } from '../types.js';

export interface LaneHealthStores {
  queueStore: QueueStore;
  supervisorStore: SupervisorStore;
  routingStore: RoutingStore;
  flowStore: FlowStore;
  interventionStore: InterventionStore;
  policyStore: PolicyStore;
  promotionStore: PromotionStore;
}

interface SharedLaneHealthContext {
  flowState: PrecomputedFlowState;
  activeInterventionByLane: Map<RoutingLane, Intervention>;
  activePolicy: ReturnType<typeof resolveActivePolicy>;
  trial: ReturnType<PromotionStore['getActiveTrials']>[number] | null;
}

function loadSharedLaneHealthContext(stores: LaneHealthStores): SharedLaneHealthContext {
  const {
    queueStore, supervisorStore, routingStore, flowStore,
    interventionStore, policyStore, promotionStore,
  } = stores;

  const flowState = loadPrecomputedFlowState(flowStore, routingStore, supervisorStore, queueStore);

  const activeInterventionByLane = new Map<RoutingLane, Intervention>();
  for (const iv of interventionStore.listInterventions({ activeOnly: true })) {
    if (!activeInterventionByLane.has(iv.lane)) {
      activeInterventionByLane.set(iv.lane, iv);
    }
  }

  const activePolicy = resolveActivePolicy(policyStore);
  const activeTrials = promotionStore.getActiveTrials();
  const trial = activeTrials.length > 0 ? activeTrials[0]! : null;

  return { flowState, activeInterventionByLane, activePolicy, trial };
}

function buildLaneHealthView(
  stores: LaneHealthStores,
  lane: RoutingLane,
  ctx: SharedLaneHealthContext,
): LaneHealthView {
  const {
    queueStore, supervisorStore, routingStore, flowStore, interventionStore,
  } = stores;

  const capState = computeLaneStateFromPrecomputed(ctx.flowState, lane);
  const starvedCount = detectStarvationFromPrecomputed(ctx.flowState, 0, lane).length;
  const intervention = ctx.activeInterventionByLane.get(lane) ?? null;

  const snapshot = deriveHealthSnapshot(
    flowStore, routingStore, supervisorStore, queueStore, interventionStore, lane,
    undefined,
    { laneState: capState, starvedCount, activeIntervention: intervention },
  );

  // Recent lane events
  const flowEvents = flowStore.getEvents({ lane, limit: 10 });
  const interventionEvents = interventionStore.getEvents({ lane, limit: 10 });

  const recentEvents: ActivityEvent[] = [];
  for (const e of flowEvents) {
    recentEvents.push({
      id: `flow-${e.lane}-${e.createdAt}`,
      timestamp: e.createdAt,
      source: 'flow',
      kind: e.kind,
      lane: e.lane,
      queueItemId: e.queueItemId ?? null,
      actor: null,
      detail: `${e.kind}: ${e.reason ?? e.reasonCode}`,
    });
  }
  for (const e of interventionEvents) {
    recentEvents.push({
      id: `intervention-${e.lane}-${e.createdAt}`,
      timestamp: e.createdAt,
      source: 'intervention',
      kind: e.kind,
      lane: e.lane,
      queueItemId: null,
      actor: e.actor,
      detail: `${e.kind}: ${e.reason}`,
    });
  }
  recentEvents.sort((a, b) => b.timestamp.localeCompare(a.timestamp));

  return {
    lane,
    wipCap: capState.wipCap,
    activeCount: capState.activeCount,
    pendingCount: capState.pendingCount,
    utilization: capState.wipCap > 0 ? capState.activeCount / capState.wipCap : 0,
    overflowCount: capState.overflowCount,
    starvedCount: 0,
    healthState: snapshot.healthState,
    breachCodes: snapshot.breachCodes,
    intervention: intervention ? {
      interventionId: intervention.interventionId,
      action: intervention.action,
      reason: intervention.reason,
      actor: intervention.actor,
      triggeredAt: intervention.triggeredAt,
    } : null,
    policyInputs: {
      wipCap: ctx.activePolicy.content.laneCaps[lane] ?? capState.wipCap,
      starvationThresholdMs: ctx.activePolicy.content.starvationThresholdMs[lane] ?? 0,
      overflowThreshold: ctx.activePolicy.content.overflowThreshold[lane] ?? 0,
    },
    trial: ctx.trial ? {
      promotionId: ctx.trial.promotionId,
      candidatePolicySetId: ctx.trial.candidatePolicySetId,
      baselinePolicySetId: ctx.trial.baselinePolicySetId,
      status: ctx.trial.status,
    } : null,
    recentEvents: recentEvents.slice(0, 15),
  };
}

export function queryLaneHealth(
  stores: LaneHealthStores,
  lane: RoutingLane,
): LaneHealthView {
  const ctx = loadSharedLaneHealthContext(stores);
  return buildLaneHealthView(stores, lane, ctx);
}

export function queryAllLaneHealth(stores: LaneHealthStores): LaneHealthView[] {
  const ctx = loadSharedLaneHealthContext(stores);
  return ALL_LANES.map(lane => buildLaneHealthView(stores, lane, ctx));
}
