/**
 * ActionToast — Inline feedback for completed operator actions.
 *
 * Keeps persistent polite (status) and assertive (alert) live-region wrappers
 * mounted so screen readers reliably announce dynamic action outcomes.
 *
 * Per WCAG 2.2 SC 2.2.1 (Timing Adjustable):
 * - Error toasts persist until explicitly dismissed via the Close button.
 * - Success toasts auto-dismiss after 4000ms and pause while hovered or focused.
 */

import { useEffect, useState } from 'react';
import type { MonitorCommandResponse } from '../../lib/types';

interface ActionToastProps {
  result: MonitorCommandResponse | null;
  error: string | null;
  onDismiss: () => void;
}

export function ActionToast({ result, error, onDismiss }: ActionToastProps) {
  const [paused, setPaused] = useState(false);

  const hasToast = Boolean(result || error);
  const isSuccess = Boolean(result?.ok && !error);
  const message = !hasToast
    ? ''
    : isSuccess
      ? `${result!.action} succeeded on ${result!.queueItemId.slice(0, 8)}`
      : error ?? result?.error?.message ?? 'Action failed';

  useEffect(() => {
    // Only auto-dismiss success toasts; error toasts stay visible until dismissed.
    if (!hasToast || !isSuccess || paused) return;
    const timer = setTimeout(onDismiss, 4000);
    return () => clearTimeout(timer);
  }, [hasToast, isSuccess, paused, onDismiss]);

  const handleMouseEnter = () => setPaused(true);
  const handleMouseLeave = () => setPaused(false);
  const handleFocus = () => setPaused(true);
  const handleBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setPaused(false);
    }
  };

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="fixed bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)]"
      >
        {hasToast && isSuccess && (
          <div
            onMouseEnter={handleMouseEnter}
            onMouseLeave={handleMouseLeave}
            onFocus={handleFocus}
            onBlur={handleBlur}
            className="flex items-center gap-3 px-4 py-2 rounded text-xs shadow-lg border bg-green-900/90 border-green-700 text-green-100"
          >
            <span>{message}</span>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss notification"
              className="target-min text-green-100 hover:text-white rounded border border-green-700 focus:outline-none focus:ring-2 focus:ring-white"
            >
              Close
            </button>
          </div>
        )}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="fixed bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)]"
      >
        {hasToast && !isSuccess && (
          <div className="flex items-center gap-3 px-4 py-2 rounded text-xs shadow-lg border bg-red-900/90 border-red-700 text-red-100">
            <span>{message}</span>
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss error notification"
              className="target-min text-red-100 hover:text-white rounded border border-red-700 focus:outline-none focus:ring-2 focus:ring-white"
            >
              Close
            </button>
          </div>
        )}
      </div>
    </>
  );
}
