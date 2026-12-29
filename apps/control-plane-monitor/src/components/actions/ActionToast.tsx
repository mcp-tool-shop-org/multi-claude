/**
 * ActionToast — Inline feedback for completed operator actions.
 *
 * Keeps persistent polite (status) and assertive (alert) live-region wrappers
 * mounted so screen readers reliably announce dynamic action outcomes.
 */

import { useEffect } from 'react';
import type { MonitorCommandResponse } from '../../lib/types';

interface ActionToastProps {
  result: MonitorCommandResponse | null;
  error: string | null;
  onDismiss: () => void;
}

export function ActionToast({ result, error, onDismiss }: ActionToastProps) {
  useEffect(() => {
    if (result || error) {
      const timer = setTimeout(onDismiss, 4000);
      return () => clearTimeout(timer);
    }
  }, [result, error, onDismiss]);

  const hasToast = Boolean(result || error);
  const isSuccess = Boolean(result?.ok && !error);
  const message = !hasToast
    ? ''
    : isSuccess
      ? `${result!.action} succeeded on ${result!.queueItemId.slice(0, 8)}`
      : error ?? result?.error?.message ?? 'Action failed';

  return (
    <>
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="fixed bottom-4 right-4 z-50"
      >
        {hasToast && isSuccess && (
          <div className="px-4 py-2 rounded text-xs shadow-lg border bg-green-900/90 border-green-700 text-green-100">
            {message}
          </div>
        )}
      </div>
      <div
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        className="fixed bottom-4 right-4 z-50"
      >
        {hasToast && !isSuccess && (
          <div className="px-4 py-2 rounded text-xs shadow-lg border bg-red-900/90 border-red-700 text-red-100">
            {message}
          </div>
        )}
      </div>
    </>
  );
}
