/**
 * DeferDialog — Defer with reason and optional until timestamp.
 */

import { useId, useState } from 'react';
import { ActionDialog } from './ActionDialog';

interface DeferDialogProps {
  open: boolean;
  queueItemId: string;
  onClose: () => void;
  onConfirm: (reason: string, until?: string) => void;
  submitting: boolean;
  error?: string | null;
}

const DEFER_PRESETS = [
  { label: '15 min', ms: 15 * 60 * 1000 },
  { label: '1 hour', ms: 60 * 60 * 1000 },
  { label: '4 hours', ms: 4 * 60 * 60 * 1000 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
];

export function DeferDialog({ open, queueItemId, onClose, onConfirm, submitting, error }: DeferDialogProps) {
  const [reason, setReason] = useState('');
  const [selectedPreset, setSelectedPreset] = useState(0);
  const presetsLabelId = useId();
  const reasonId = useId();

  const canSubmit = reason.trim().length > 0;

  return (
    <ActionDialog
      title="Defer Item"
      open={open}
      onClose={onClose}
      onSubmit={() => {
        if (!canSubmit) return;
        const until = new Date(Date.now() + DEFER_PRESETS[selectedPreset]!.ms).toISOString();
        onConfirm(reason, until);
      }}
      submitting={submitting}
      submitDisabled={!canSubmit}
      error={error}
      submitLabel="Defer"
      submitColor="bg-action-gray hover:bg-action-gray-hover"
    >
      <p className="text-xs text-muted">
        Defer <span className="font-mono text-gray-200">{queueItemId.slice(0, 12)}</span>.
        Claim stays active but item is excluded from next-item.
      </p>
      <div className="space-y-1">
        <span id={presetsLabelId} className="block text-xs text-muted">
          Defer duration
        </span>
        <div
          role="group"
          aria-labelledby={presetsLabelId}
          className="flex flex-wrap gap-1"
        >
          {DEFER_PRESETS.map((p, i) => (
            <button
              key={p.label}
              type="button"
              aria-pressed={selectedPreset === i}
              onClick={() => setSelectedPreset(i)}
              className={`px-2 py-1 min-h-[24px] text-xs rounded border ${
                selectedPreset === i
                  ? 'border-blue-500 bg-blue-900/30 text-blue-300'
                  : 'border-control-border text-muted hover:text-gray-200'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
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
