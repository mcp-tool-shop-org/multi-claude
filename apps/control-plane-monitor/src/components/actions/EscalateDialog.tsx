/**
 * EscalateDialog — Escalate to higher review with reason.
 */

import { useId, useState } from 'react';
import { ActionDialog } from './ActionDialog';

interface EscalateDialogProps {
  open: boolean;
  queueItemId: string;
  onClose: () => void;
  onConfirm: (reason: string, target?: string) => void;
  submitting: boolean;
  error?: string | null;
}

export function EscalateDialog({ open, queueItemId, onClose, onConfirm, submitting, error }: EscalateDialogProps) {
  const [reason, setReason] = useState('');
  const [target, setTarget] = useState('');
  const targetId = useId();
  const reasonId = useId();

  const canSubmit = reason.trim().length > 0;

  return (
    <ActionDialog
      title="Escalate Item"
      open={open}
      onClose={onClose}
      onSubmit={() => {
        if (!canSubmit) return;
        onConfirm(reason, target || undefined);
      }}
      submitting={submitting}
      submitDisabled={!canSubmit}
      error={error}
      submitLabel="Escalate"
      submitColor="bg-red-600 hover:bg-action-red"
    >
      <p className="text-xs text-muted">
        Escalate <span className="font-mono text-gray-200">{queueItemId.slice(0, 12)}</span> to higher review.
      </p>
      <div className="space-y-1">
        <label htmlFor={targetId} className="block text-xs text-gray-300">
          Escalation target (optional)
        </label>
        <input
          id={targetId}
          type="text"
          placeholder="Escalation target (optional)"
          value={target}
          onChange={(e) => setTarget(e.target.value)}
          className="control-input"
        />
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
        />
      </div>
    </ActionDialog>
  );
}
