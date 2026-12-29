/**
 * ActionDialog — Shared modal shell for operator action dialogs.
 *
 * Uses native HTML <dialog> with showModal()/close() for top-layer focus
 * trapping, focus restoration, Escape cancellation, and form semantics.
 */

import { useEffect, useId, useRef } from 'react';

interface ActionDialogProps {
  title: string;
  open: boolean;
  onClose: () => void;
  onSubmit: () => void;
  submitting: boolean;
  submitDisabled?: boolean;
  error?: string | null;
  children: React.ReactNode;
  submitLabel?: string;
  submitColor?: string;
}

export function ActionDialog({
  title,
  open,
  onClose,
  onSubmit,
  submitting,
  submitDisabled = false,
  error,
  children,
  submitLabel = 'Confirm',
  submitColor = 'bg-blue-600 hover:bg-action-blue',
}: ActionDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open) {
        previousFocusRef.current = document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    return () => {
      if (dialog?.open) {
        dialog.close();
      }
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="action-dialog"
      onCancel={(e) => {
        e.preventDefault();
        if (!submitting) onClose();
      }}
    >
      {open && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!submitting && !submitDisabled) onSubmit();
          }}
          className="card w-96 max-w-[90vw] shadow-xl border border-control-border"
        >
          <h3 id={titleId} className="text-sm font-medium text-gray-200 mb-3">
            {title}
          </h3>

          <div className="space-y-3">
            {children}
          </div>

          {error && (
            <div
              role="alert"
              className="mt-3 text-xs text-red-300 bg-red-900/30 border border-red-800/60 rounded px-2 py-1"
            >
              {error}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2 mt-4">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="btn-outline"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting || submitDisabled}
              className={`px-3 py-1.5 min-h-[24px] min-w-[24px] text-xs text-white rounded ${submitColor} disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              {submitting ? 'Submitting...' : submitLabel}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
