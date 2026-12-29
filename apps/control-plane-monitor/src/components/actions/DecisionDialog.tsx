/**
 * DecisionDialog — Confirm a decision action with mandatory reason.
 *
 * Shows the action being taken, evidence fingerprint for context,
 * and requires a reason before submission.
 */

import { useId, useState } from 'react';
import { ActionDialog } from './ActionDialog';
import type { DecisionAction } from '../../lib/types';

interface DecisionDialogProps {
  open: boolean;
  queueItemId: string;
  action: DecisionAction | null;
  evidenceFingerprint: string;
  onClose: () => void;
  onConfirm: (reason: string) => void;
  submitting: boolean;
  error?: string | null;
}

const ACTION_META: Record<DecisionAction, { label: string; description: string; color: string }> = {
  'approve': {
    label: 'Approve',
    description: 'Approve this item for forward motion.',
    color: 'bg-action-green hover:bg-action-green-hover',
  },
  'reject': {
    label: 'Reject',
    description: 'Reject this item. No forward motion.',
    color: 'bg-red-600 hover:bg-action-red',
  },
  'request-recovery': {
    label: 'Request Recovery',
    description: 'Escalate to recovery path for remediation.',
    color: 'bg-action-amber hover:bg-action-amber-hover',
  },
  'needs-review': {
    label: 'Needs Review',
    description: 'Return to review for deeper inspection.',
    color: 'bg-blue-600 hover:bg-action-blue',
  },
};

export function DecisionDialog({
  open, queueItemId, action, evidenceFingerprint,
  onClose, onConfirm, submitting, error,
}: DecisionDialogProps) {
  const [reason, setReason] = useState('');
  const reasonId = useId();

  if (!action) return null;

  const meta = ACTION_META[action];
  const canSubmit = reason.trim().length > 0;

  return (
    <ActionDialog
      title={`Decision: ${meta.label}`}
      open={open}
      onClose={onClose}
      onSubmit={() => {
        if (canSubmit) onConfirm(reason);
      }}
      submitting={submitting}
      submitDisabled={!canSubmit}
      error={error}
      submitLabel={meta.label}
      submitColor={meta.color}
    >
      <p className="text-xs text-muted">{meta.description}</p>
      <p className="text-xs text-muted">
        Item: <span className="font-mono text-gray-200">{queueItemId.slice(0, 12)}</span>
      </p>
      <div className="text-xs text-muted bg-surface-900 rounded px-2 py-1">
        Evidence fingerprint: <span className="font-mono text-gray-300">{evidenceFingerprint.slice(0, 16)}...</span>
      </div>
      <div className="space-y-1">
        <label htmlFor={reasonId} className="block text-xs text-gray-300">
          Reason <span className="text-red-400" aria-hidden="true">*</span>
        </label>
        <input
          id={reasonId}
          type="text"
          required
          aria-required="true"
          placeholder="Reason (required)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="control-input"
          autoFocus
        />
      </div>
    </ActionDialog>
  );
}
