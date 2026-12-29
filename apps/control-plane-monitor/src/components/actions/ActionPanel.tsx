/**
 * ActionPanel — Renders eligible operator action buttons for an item.
 *
 * Used in ItemDetailPage for the full action surface.
 * Uses aria-disabled buttons with accessible focus-and-hover tooltips
 * for ineligible actions.
 */

import type { ActionEligibility, OperatorAction } from '../../lib/types';
import { ActionTooltip } from './ActionTooltip';

interface ActionPanelProps {
  actions: ActionEligibility;
  onAction: (action: OperatorAction) => void;
  pending: boolean;
}

const ACTION_CONFIG: Array<{
  action: OperatorAction;
  label: string;
  color: string;
  disabledColor: string;
}> = [
  { action: 'claim', label: 'Claim', color: 'bg-blue-600 hover:bg-action-blue text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  { action: 'release', label: 'Release', color: 'bg-action-amber hover:bg-action-amber-hover text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  { action: 'defer', label: 'Defer', color: 'bg-action-gray hover:bg-action-gray-hover text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  { action: 'requeue', label: 'Requeue', color: 'bg-purple-600 hover:bg-action-purple text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
  { action: 'escalate', label: 'Escalate', color: 'bg-red-600 hover:bg-action-red text-white', disabledColor: 'bg-surface-700 text-muted opacity-70' },
];

export function ActionPanel({ actions, onAction, pending }: ActionPanelProps) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {ACTION_CONFIG.map(({ action, label, color, disabledColor }) => {
          const entry = actions[action];
          const disabled = !entry.allowed || pending;
          const tooltip = !entry.allowed ? entry.reason : undefined;

          return (
            <ActionTooltip
              key={action}
              label={label}
              disabled={disabled}
              tooltip={tooltip}
              onActivate={() => onAction(action)}
              enabledClassName={color}
              disabledClassName={disabledColor}
            />
          );
        })}
      </div>
    </div>
  );
}
