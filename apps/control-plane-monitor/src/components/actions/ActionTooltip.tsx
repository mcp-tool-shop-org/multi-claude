/**
 * ActionTooltip — Lightweight accessible button + tooltip wrapper.
 *
 * Uses `aria-disabled="true"` (ignoring activation) so ineligible actions
 * remain keyboard-focusable and expose their reason via `aria-describedby`.
 * Tooltips open on hover and focus, stay visible while hovered, and dismiss
 * on Escape per WCAG 2.2 SC 1.4.13.
 */

import { useEffect, useId, useState } from 'react';

interface ActionTooltipProps {
  label: string;
  onActivate: () => void;
  disabled: boolean;
  tooltip?: string;
  enabledClassName: string;
  disabledClassName: string;
  extraClassName?: string;
}

export function ActionTooltip({
  label,
  onActivate,
  disabled,
  tooltip,
  enabledClassName,
  disabledClassName,
  extraClassName = '',
}: ActionTooltipProps) {
  const tooltipId = useId();
  const [open, setOpen] = useState(false);

  const hasTooltip = disabled && Boolean(tooltip);

  useEffect(() => {
    if (!open || !hasTooltip) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open, hasTooltip]);

  return (
    <div
      className="relative inline-block"
      onMouseEnter={() => { if (hasTooltip) setOpen(true); }}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => { if (hasTooltip) setOpen(true); }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
        }
      }}
    >
      <button
        type="button"
        aria-disabled={disabled ? 'true' : undefined}
        aria-describedby={hasTooltip ? tooltipId : undefined}
        onClick={() => {
          if (disabled) return;
          onActivate();
        }}
        onKeyDown={(e) => {
          if (disabled && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
          }
        }}
        className={`px-3 py-1.5 min-h-[24px] min-w-[24px] text-xs rounded transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500 ${
          disabled ? `${disabledClassName} cursor-not-allowed` : enabledClassName
        } ${extraClassName}`}
      >
        {label}
      </button>
      {hasTooltip && (
        <div
          id={tooltipId}
          role="tooltip"
          className={`absolute bottom-full left-1/2 -translate-x-1/2 pb-1 z-20 ${
            open ? 'block' : 'hidden'
          }`}
        >
          <div className="px-2 py-1 text-xs text-gray-200 bg-surface-900 border border-control-border rounded shadow-lg whitespace-nowrap">
            {tooltip}
          </div>
        </div>
      )}
    </div>
  );
}
