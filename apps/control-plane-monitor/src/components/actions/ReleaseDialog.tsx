/**
 * ReleaseDialog — Release claim with optional reason.
 */

import { useId, useState } from 'react';
import { ActionDialog } from './ActionDialog';

interface ReleaseDialogProps {
  open: boolean;
  queueItemId: string;
  onClose: () => void;
  onConfirm: (reason?: string) => void;
  submitting: boolean;
  error?: string | null;
}

export function ReleaseDialog({ open, queueItemId, onClose, onConfirm, submitting, error }: ReleaseDialogProps) {
  const [reason, setReason] = useState('');
  const reasonId = useId();

  return (
    <ActionDialog
      title="Release Claim"
      open={open}
      onClose={onClose}
      onSubmit={() => onConfirm(reason || undefined)}
      submitting={submitting}
      error={error}
      submitLabel="Release"
      submitColor="bg-action-amber hover:bg-action-amber-hover"
    >
      <p className="text-xs text-muted">
        Release your claim on <span className="font-mono text-gray-200">{queueItemId.slice(0, 12)}</span>.
        The item returns to pending.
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
