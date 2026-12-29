/**
 * RequeueDialog — Requeue deferred/escalated item back to pending.
 */

import { useId, useState } from 'react';
import { ActionDialog } from './ActionDialog';

interface RequeueDialogProps {
  open: boolean;
  queueItemId: string;
  onClose: () => void;
  onConfirm: (reason?: string) => void;
  submitting: boolean;
  error?: string | null;
}

export function RequeueDialog({ open, queueItemId, onClose, onConfirm, submitting, error }: RequeueDialogProps) {
  const [reason, setReason] = useState('');
  const reasonId = useId();

  return (
    <ActionDialog
      title="Requeue Item"
      open={open}
      onClose={onClose}
      onSubmit={() => onConfirm(reason || undefined)}
      submitting={submitting}
      error={error}
      submitLabel="Requeue"
      submitColor="bg-purple-600 hover:bg-action-purple"
    >
      <p className="text-xs text-muted">
        Return <span className="font-mono text-gray-200">{queueItemId.slice(0, 12)}</span> to pending.
        Creates a fresh claim opportunity.
      </p>
      <div className="space-y-1">
        <label htmlFor={reasonId} className="block text-xs text-gray-300">
          Reason (optional)
        </label>
        <input
          id={reasonId}
          type="text"
          placeholder="Reason (optional)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          className="control-input"
        />
      </div>
    </ActionDialog>
  );
}
