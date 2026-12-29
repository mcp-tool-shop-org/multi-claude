import type { HealthState } from '../lib/types';

export const HEALTH_DOT_COLORS: Record<HealthState, string> = {
  healthy: 'bg-green-500',
  pressured: 'bg-amber-500',
  degraded: 'bg-amber-400',
  breached: 'bg-red-500',
  frozen: 'bg-blue-400',
};

export const HEALTH_BADGE_COLORS: Record<HealthState, string> = {
  healthy: 'badge-green',
  pressured: 'badge-amber',
  degraded: 'badge-amber',
  breached: 'badge-red',
  frozen: 'badge-blue',
};

export function getHealthDotColor(state: HealthState): string {
  return HEALTH_DOT_COLORS[state] ?? 'bg-gray-500';
}

export function getHealthBadgeColor(state: HealthState): string {
  return HEALTH_BADGE_COLORS[state] ?? 'badge-gray';
}

export function StatusDot({ state }: { state: HealthState }) {
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full ${getHealthDotColor(state)}`}
      title={state}
    />
  );
}

export function HealthBadge({ state }: { state: HealthState }) {
  return <span className={`badge ${getHealthBadgeColor(state)}`}>{state}</span>;
}
