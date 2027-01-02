/**
 * DecisionWorkbench — Full brief projection for the judgment surface.
 *
 * Renders the canonical decision brief: blockers, evidence coverage,
 * risks, open loops, delta, eligibility, and decision actions.
 *
 * Law: the UI renders the brief. It does not invent a rubric.
 * recommendedAction is advisory emphasis, not "the correct answer."
 */

import type { BriefWorkbenchView, DecisionAffordance, DecisionAction } from '../../lib/types';
import { ActionTooltip } from './ActionTooltip';

interface DecisionWorkbenchProps {
  workbench: BriefWorkbenchView;
  affordance: DecisionAffordance;
  onDecide: (action: DecisionAction) => void;
  pending: boolean;
}

const ACTION_LABELS: Record<DecisionAction, { label: string; color: string; disabledColor: string }> = {
  'approve': { label: 'Approve', color: 'bg-action-green hover:bg-action-green-hover text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  'reject': { label: 'Reject', color: 'bg-red-600 hover:bg-action-red text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  'request-recovery': { label: 'Request Recovery', color: 'bg-action-amber hover:bg-action-amber-hover text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  'needs-review': { label: 'Needs Review', color: 'bg-blue-600 hover:bg-action-blue text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
};

const SEVERITY_COLORS: Record<string, string> = {
  high: 'badge-red',
  medium: 'badge-amber',
  low: 'badge-gray',
};

export function DecisionWorkbench({ workbench, affordance, onDecide, pending }: DecisionWorkbenchProps) {
  const { eligibility, evidenceCoverage } = workbench;
  const allActions: DecisionAction[] = ['approve', 'reject', 'request-recovery', 'needs-review'];

  return (
    <div className="card space-y-4">
      <h2 className="text-xs text-muted uppercase tracking-wider">Decision Workbench</h2>

      {/* Brief header */}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span className="badge badge-purple">{workbench.role}</span>
        <span className="text-gray-300">v{workbench.packetVersion}</span>
        {workbench.baselinePacketVersion != null && (
          <span className="text-muted">baseline: v{workbench.baselinePacketVersion}</span>
        )}
        <span className="text-muted font-mono">{workbench.briefId.slice(0, 12)}</span>
      </div>

      {/* Summary */}
      <div className="text-xs text-gray-300 bg-surface-900 rounded p-2">
        {workbench.summary}
      </div>

      {/* Delta */}
      {workbench.deltaSummary.length > 0 && (
        <div>
          <h3 className="text-xs text-muted mb-1 font-normal">Delta</h3>
          <div className="space-y-0.5">
            {workbench.deltaSummary.map((d, i) => (
              <div key={i} className="text-xs text-gray-300 pl-2 border-l border-surface-600">{d}</div>
            ))}
          </div>
        </div>
      )}

      {/* Blockers */}
      {workbench.blockers.length > 0 && (
        <div>
          <h3 className="text-xs text-muted mb-1 font-normal">Blockers</h3>
          <div className="space-y-1">
            {workbench.blockers.map((b, i) => (
              <div key={i} className="flex flex-wrap items-start gap-2 text-xs">
                <span className={`badge ${SEVERITY_COLORS[b.severity] ?? 'badge-gray'}`}>{b.severity}</span>
                <span className="text-gray-300 font-mono">{b.code}</span>
                <span className="text-muted">{b.summary}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Evidence Coverage */}
      <div>
        <h3 className="text-xs text-muted mb-1 font-normal">Evidence Coverage</h3>
        <div className="text-xs space-y-0.5">
          <div className="flex flex-wrap gap-2">
            <span className="text-muted w-20">Fingerprint</span>
            <span className="text-gray-300 font-mono">{evidenceCoverage.fingerprint.slice(0, 16)}...</span>
          </div>
          {evidenceCoverage.requiredArtifacts.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-muted w-20">Required</span>
              <span className="text-gray-300">{evidenceCoverage.requiredArtifacts.join(', ') || '—'}</span>
            </div>
          )}
          {evidenceCoverage.presentArtifacts.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-muted w-20">Present</span>
              <span className="text-green-400">{evidenceCoverage.presentArtifacts.join(', ')}</span>
            </div>
          )}
          {evidenceCoverage.missingArtifacts.length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-muted w-20">Missing</span>
              <span className="text-red-400">{evidenceCoverage.missingArtifacts.join(', ')}</span>
            </div>
          )}
        </div>
      </div>

      {/* Risks & Open Loops */}
      {(workbench.risks.length > 0 || workbench.openLoops.length > 0) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {workbench.risks.length > 0 && (
            <div>
              <h3 className="text-xs text-muted mb-1 font-normal">Risks</h3>
              {workbench.risks.map((r, i) => (
                <div key={i} className="text-xs text-amber-400 pl-2 border-l border-amber-800">{r}</div>
              ))}
            </div>
          )}
          {workbench.openLoops.length > 0 && (
            <div>
              <h3 className="text-xs text-muted mb-1 font-normal">Open Loops</h3>
              {workbench.openLoops.map((l, i) => (
                <div key={i} className="text-xs text-gray-300 pl-2 border-l border-surface-600">{l}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Decision Refs */}
      {workbench.decisionRefs.length > 0 && (
        <div>
          <h3 className="text-xs text-muted mb-1 font-normal">Decision Refs</h3>
          <div className="flex flex-wrap gap-1">
            {workbench.decisionRefs.map((r, i) => (
              <span key={i} className="text-xs font-mono text-gray-300 bg-surface-900 px-1.5 py-0.5 rounded">{r}</span>
            ))}
          </div>
        </div>
      )}

      {/* Decision eligibility + actions */}
      <div className="border-t border-surface-600 pt-3">
        <h3 className="text-xs text-muted mb-2 font-normal">Decision</h3>

        {/* Recommendation — advisory only */}
        <div className="text-xs text-muted mb-2">
          Recommended by brief: <span className="text-gray-200">{eligibility.recommendedAction}</span>
        </div>

        {/* Rationale */}
        {eligibility.rationale.length > 0 && (
          <div className="text-xs text-muted mb-2 space-y-0.5">
            {eligibility.rationale.map((r, i) => (
              <div key={i} className="pl-2 border-l border-surface-600">{r}</div>
            ))}
          </div>
        )}

        {/* Affordance status */}
        {!affordance.decisionEnabled && affordance.disabledReason && (
          <div className="text-xs text-amber-400 bg-amber-900/20 rounded px-2 py-1.5 mb-2">
            {affordance.disabledReason}
          </div>
        )}

        {/* Action buttons */}
        <div className="flex flex-wrap gap-2">
          {allActions.map((action) => {
            const cfg = ACTION_LABELS[action];
            const isAllowed = eligibility.allowedActions.includes(action);
            const isEnabled = isAllowed && affordance.decisionEnabled;
            const isRecommended = action === eligibility.recommendedAction;
            const disabled = !isEnabled || pending;
            const tooltip = !isAllowed
              ? 'Not allowed by brief'
              : !affordance.decisionEnabled && affordance.disabledReason
                ? affordance.disabledReason
                : undefined;

            return (
              <ActionTooltip
                key={action}
                label={cfg.label}
                disabled={disabled}
                tooltip={tooltip}
                onActivate={() => onDecide(action)}
                enabledClassName={cfg.color}
                disabledClassName={cfg.disabledColor}
                extraClassName={isRecommended && isEnabled ? 'ring-1 ring-gray-300' : ''}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
