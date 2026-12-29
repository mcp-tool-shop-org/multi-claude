/**
 * ActionTooltip — Lightweight accessible button + tooltip wrapper.
 *
 * Uses `aria-disabled="true"` (ignoring activation) so ineligible actions
 * remain keyboard-focusable and expose their reason via `aria-describedby`.
 * Tooltips open on hover and focus, stay visible while hovered, wrap cleanly
 * within narrow 320px viewports (clamped to an 8px viewport margin and
 * flipping below when space above is insufficient), and dismiss on Escape
 * per WCAG 2.2 SC 1.4.10 & SC 1.4.13.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

interface ActionTooltipProps {
  label: string;
  onActivate: () => void;
  disabled: boolean;
  tooltip?: string;
  enabledClassName: string;
  disabledClassName: string;
  extraClassName?: string;
}

const VIEWPORT_MARGIN_PX = 8;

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
  const [placement, setPlacement] = useState<'top' | 'bottom'>('top');
  const [shiftX, setShiftX] = useState(0);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);

  const hasTooltip = disabled && Boolean(tooltip);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const tip = tooltipRef.current;
    if (!trigger || !tip) return;

    const triggerRect = trigger.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const viewportWidth = window.innerWidth;

    const shouldFlipBottom = triggerRect.top < tipRect.height + VIEWPORT_MARGIN_PX;
    setPlacement(shouldFlipBottom ? 'bottom' : 'top');

    // Compute natural centered left edge of tooltip relative to viewport
    const naturalLeft = triggerRect.left + triggerRect.width / 2 - tipRect.width / 2;
    const minLeft = VIEWPORT_MARGIN_PX;
    const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportWidth - tipRect.width - VIEWPORT_MARGIN_PX);
    const clampedLeft = Math.min(Math.max(naturalLeft, minLeft), maxLeft);
    setShiftX(Math.round(clampedLeft - naturalLeft));
  }, []);

  useLayoutEffect(() => {
    if (!open || !hasTooltip) return;
    updatePosition();
  }, [open, hasTooltip, tooltip, updatePosition]);

  useEffect(() => {
    if (!open || !hasTooltip) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, hasTooltip, updatePosition]);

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
        ref={triggerRef}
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
          ref={tooltipRef}
          id={tooltipId}
          role="tooltip"
          style={open ? { transform: `translateX(calc(-50% + ${shiftX}px))` } : undefined}
          className={`absolute left-1/2 z-20 w-max max-w-[calc(100vw-2rem)] ${
            placement === 'bottom' ? 'top-full pt-1' : 'bottom-full pb-1'
          } ${open ? 'block' : 'hidden'}`}
        >
          <div className="px-2 py-1 text-xs text-gray-200 bg-surface-900 border border-control-border rounded shadow-lg whitespace-normal break-words">
            {tooltip}
          </div>
        </div>
      )}
    </div>
  );
}
