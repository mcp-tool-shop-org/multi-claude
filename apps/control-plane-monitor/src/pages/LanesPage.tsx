import { useApi, timeAgo } from '../hooks/useApi';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { StatusDot, HealthBadge } from '../components/StatusDot';
import type { LaneHealthView, ActivityEvent } from '../lib/types';

export function LanesPage() {
  useDocumentTitle('Lanes - Control Plane Monitor');
  const { data, loading, error } = useApi<LaneHealthView[]>('/api/lanes');

  if (loading) {
    return (
      <div role="status" aria-live="polite" className="text-muted text-sm">
        Loading lanes...
      </div>
    );
  }
  if (error) {
    return (
      <div role="alert" className="text-red-400 text-sm">
        Error: {error}
      </div>
    );
  }
  if (!data) return null;

  return (
    <div className="space-y-4">
      <h2 className="text-xs text-muted uppercase tracking-wider">Lane Health</h2>
      <div className="grid grid-cols-1 gap-4">
        {data.map((lane) => (
          <LaneCard key={lane.lane} lane={lane} />
        ))}
      </div>
    </div>
  );
}

function LaneCard({ lane }: { lane: LaneHealthView }) {
  const utilPct = Math.round(lane.utilization * 100);
  const clampedPct = Math.min(Math.max(utilPct, 0), 100);
  const severity = utilPct > 90
    ? { label: 'Critical', textColor: 'text-red-400', barColor: 'bg-red-500' }
    : utilPct > 70
      ? { label: 'Warning', textColor: 'text-amber-400', barColor: 'bg-amber-500' }
      : { label: 'Normal', textColor: 'text-green-400', barColor: 'bg-green-500' };

  return (
    <div className="card">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <StatusDot state={lane.healthState} />
        <h3 className="text-sm font-medium text-gray-200">{lane.lane}</h3>
        <HealthBadge state={lane.healthState} />
        {lane.breachCodes.length > 0 && (
          <span className="flex flex-wrap gap-1 ml-2">
            {lane.breachCodes.map((code) => (
              <span key={code} className="badge badge-red">{code}</span>
            ))}
          </span>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Capacity */}
        <div>
          <h4 className="text-xs text-muted uppercase tracking-wider mb-2">Capacity</h4>
          <div className="space-y-1 text-xs">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="text-muted">Utilization</span>
              <span className={severity.textColor}>
                {utilPct}% ({severity.label})
              </span>
            </div>
            <div
              role="progressbar"
              aria-valuenow={clampedPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={`${lane.lane} utilization`}
              className="progress-track"
            >
              <div
                className={`h-full rounded-full ${severity.barColor}`}
                style={{ width: `${clampedPct}%` }}
              />
            </div>
            <div className="flex flex-wrap justify-between gap-2 text-gray-300">
              <span>Active: {lane.activeCount}/{lane.wipCap}</span>
              <span>Pending: {lane.pendingCount}</span>
            </div>
          </div>
        </div>

        {/* Pressure */}
        <div>
          <h4 className="text-xs text-muted uppercase tracking-wider mb-2">Pressure</h4>
          <div className="space-y-1 text-xs">
            <div className="flex justify-between">
              <span className="text-muted">Overflow</span>
              <span className={lane.overflowCount > 0 ? 'text-red-400' : 'text-gray-300'}>{lane.overflowCount}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Starved</span>
              <span className={lane.starvedCount > 0 ? 'text-amber-400' : 'text-gray-300'}>{lane.starvedCount}</span>
            </div>
          </div>

          <h4 className="text-xs text-muted uppercase tracking-wider mt-3 mb-2">Policy Inputs</h4>
          <div className="space-y-1 text-xs text-gray-300">
            <div>WIP cap: {lane.policyInputs.wipCap}</div>
            <div>Starvation: {lane.policyInputs.starvationThresholdMs}ms</div>
            <div>Overflow: {lane.policyInputs.overflowThreshold}</div>
          </div>
        </div>

        {/* Intervention + Trial */}
        <div>
          <h4 className="text-xs text-muted uppercase tracking-wider mb-2">Intervention</h4>
          {lane.intervention ? (
            <div className="space-y-1 text-xs">
              <span className="badge badge-red">{lane.intervention.action}</span>
              <div className="text-gray-300">{lane.intervention.reason}</div>
              <div className="text-muted">by {lane.intervention.actor}, {timeAgo(lane.intervention.triggeredAt)}</div>
            </div>
          ) : (
            <div className="text-xs text-muted">None</div>
          )}

          <h4 className="text-xs text-muted uppercase tracking-wider mt-3 mb-2">Trial</h4>
          {lane.trial ? (
            <div className="space-y-1 text-xs">
              <span className="badge badge-purple">{lane.trial.status}</span>
              <div className="text-gray-300 font-mono text-xs break-all">
                {lane.trial.candidatePolicySetId.slice(0, 12)} vs {lane.trial.baselinePolicySetId.slice(0, 12)}
              </div>
            </div>
          ) : (
            <div className="text-xs text-muted">None</div>
          )}
        </div>
      </div>

      {/* Recent events */}
      {lane.recentEvents.length > 0 && (
        <div className="mt-3 pt-3 border-t border-surface-600">
          <h4 className="text-xs text-muted uppercase tracking-wider mb-2">Recent Events</h4>
          <div className="space-y-1">
            {lane.recentEvents.slice(0, 5).map((ev: ActivityEvent) => (
              <div key={ev.id} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-muted w-14 shrink-0 text-right">{timeAgo(ev.timestamp)}</span>
                <span className="text-gray-200">{ev.kind}</span>
                <span className="text-muted truncate">{ev.detail}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
