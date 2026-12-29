/**
 * Client-side type re-exports from canonical backend monitor & handoff contracts.
 *
 * Uses compile-time `export type` exclusively so Vite emits zero backend
 * runtime code into the browser bundle while preventing union/DTO drift.
 */

export type { RoutingLane } from '../../../../src/handoff/routing/types.js';
export type {
  HealthState,
  InterventionAction,
  BreachCode,
} from '../../../../src/handoff/intervention/types.js';
export type { PromotionStatus } from '../../../../src/handoff/promotion/types.js';
export type { DecisionAction } from '../../../../src/handoff/decision/types.js';

export type {
  OverviewSnapshot,
  LaneHealthSummary,
  TrialSummary,
  OperatorAction,
  ActionEligibilityEntry,
  ActionEligibility,
  MonitorCommandResponse,
  BriefWorkbenchView,
  DecisionAffordance,
  DecisionCommandResponse,
  QueueListItem,
  ItemDetailView,
  TimelineEvent,
  LaneHealthView,
  ActivityEvent,
} from '../../../../src/monitor/types.js';
