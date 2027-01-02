import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..');
const MONITOR_DIR = resolve(ROOT, 'apps/control-plane-monitor');

function readMonitorFile(relPath: string): string {
  return readFileSync(resolve(MONITOR_DIR, relPath), 'utf8');
}

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...listSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexColor(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Control Plane Monitor WCAG 2.2 AA & auth/polling contracts', () => {
  it('adds zero new runtime dependencies to monitor package.json', () => {
    const pkg = JSON.parse(readMonitorFile('package.json')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).sort()).toEqual([
      'react',
      'react-dom',
      'react-router-dom',
    ]);
  });

  it('defines WCAG 2.2 AA dark-theme semantic color tokens in tailwind.config.js', () => {
    const tailwind = readMonitorFile('tailwind.config.js');
    expect(tailwind).toContain("900: '#0a0a0f'");
    expect(tailwind).toContain("800: '#12121a'");
    expect(tailwind).toContain("700: '#1a1a25'");
    expect(tailwind).toContain("muted: '#9ca3af'");
    expect(tailwind).toContain("border: '#6b7280'");

    // Text contrast >= 4.5:1
    expect(contrastRatio('#9ca3af', '#0a0a0f')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#9ca3af', '#12121a')).toBeGreaterThanOrEqual(4.5);

    // Interactive border contrast >= 3.0:1
    expect(contrastRatio('#6b7280', '#0a0a0f')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio('#6b7280', '#12121a')).toBeGreaterThanOrEqual(3.0);

    // White text on resting & hover action button fills >= 4.5:1
    for (const bg of ['#15803d', '#166534', '#b45309', '#92400e', '#1d4ed8', '#b91c1c', '#7e22ce', '#4b5563', '#374151']) {
      expect(tailwind).toContain(bg);
      expect(contrastRatio('#ffffff', bg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('preserves passing .badge-* classes and styles native dialog ::backdrop', () => {
    const css = readMonitorFile('src/index.css');
    for (const badge of ['badge-green', 'badge-amber', 'badge-red', 'badge-blue', 'badge-purple', 'badge-gray']) {
      expect(css).toContain(`.${badge}`);
    }
    expect(css).toContain('dialog.action-dialog::backdrop');
    expect(css).toContain('rgb(0 0 0 / 0.6)');
    expect(css).toContain('.control-input');
    expect(css).toContain('.control-select');
    expect(css).toContain('.btn-outline');
    expect(css).toContain('.progress-track');
    expect(css).toContain('.target-min');
    expect(css).toContain('.skip-link');
  });

  it('removes low-contrast gray text, placeholder-gray-600, and text-[10px] regressions', () => {
    const files = listSourceFiles(resolve(MONITOR_DIR, 'src'));
    expect(files.length).toBeGreaterThanOrEqual(20);
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, file).not.toMatch(/\btext-gray-(500|600|700)\b/);
      expect(content, file).not.toMatch(/\bplaceholder-gray-600\b/);
      expect(content, file).not.toMatch(/\btext-\[10px\]/);
      expect(content, file).not.toMatch(/\bbg-(green|amber)-600\b/);
    }
  });

  it('uses native <dialog> with focus restoration, form semantics, and submitDisabled split', () => {
    const actionDialog = readMonitorFile('src/components/actions/ActionDialog.tsx');
    expect(actionDialog).toContain('<dialog');
    expect(actionDialog).toContain('showModal()');
    expect(actionDialog).toContain('dialog.close()');
    expect(actionDialog).toContain('aria-labelledby={titleId}');
    expect(actionDialog).toContain('useId()');
    expect(actionDialog).toContain('onCancel=');
    expect(actionDialog).toContain('previousFocusRef');
    expect(actionDialog).toContain('submitDisabled?: boolean');
    expect(actionDialog).toContain('<form');
    expect(actionDialog).toContain('type="button"');
    expect(actionDialog).toContain('type="submit"');
    expect(actionDialog).toContain('role="alert"');
    expect(actionDialog).toContain('disabled={submitting}');
    expect(actionDialog).toContain('disabled={submitting || submitDisabled}');

    for (const rel of [
      'src/components/actions/DeferDialog.tsx',
      'src/components/actions/EscalateDialog.tsx',
      'src/components/actions/DecisionDialog.tsx',
    ]) {
      const src = readMonitorFile(rel);
      expect(src, rel).toContain('submitting={submitting}');
      expect(src, rel).toContain('submitDisabled={!canSubmit}');
      expect(src, rel).not.toContain('submitting={submitting || !canSubmit}');
    }
  });

  it('associates programmatic <label htmlFor> with all 5 select filters and all 6 text inputs', () => {
    const expectedCounts: Array<[string, number, boolean]> = [
      ['src/pages/QueuePage.tsx', 3, false],
      ['src/pages/ActivityPage.tsx', 2, false],
      ['src/components/actions/DeferDialog.tsx', 1, true],
      ['src/components/actions/EscalateDialog.tsx', 2, true],
      ['src/components/actions/ReleaseDialog.tsx', 1, false],
      ['src/components/actions/RequeueDialog.tsx', 1, false],
      ['src/components/actions/DecisionDialog.tsx', 1, true],
    ];

    let totalLabels = 0;
    for (const [rel, count, hasRequired] of expectedCounts) {
      const src = readMonitorFile(rel);
      const matches = src.match(/<label\s+htmlFor=/g) ?? [];
      expect(matches.length, rel).toBe(count);
      totalLabels += matches.length;
      if (hasRequired) {
        expect(src, rel).toContain('required');
        expect(src, rel).toContain('aria-required="true"');
      }
    }
    expect(totalLabels).toBe(11);
  });

  it('renders persistent live regions, accessible widgets, and hover/focus Escape tooltips', () => {
    const toast = readMonitorFile('src/components/actions/ActionToast.tsx');
    expect(toast).toContain('role="status"');
    expect(toast).toContain('aria-live="polite"');
    expect(toast).toContain('role="alert"');
    expect(toast).toContain('aria-live="assertive"');
    expect(toast.match(/aria-atomic="true"/g)).toHaveLength(2);

    const tooltip = readMonitorFile('src/components/actions/ActionTooltip.tsx');
    expect(tooltip).toContain('aria-disabled=');
    expect(tooltip).toContain('aria-describedby=');
    expect(tooltip).toContain('role="tooltip"');
    expect(tooltip).toContain("e.key === 'Escape'");
    expect(tooltip).not.toContain('pointer-events-none');

    const panel = readMonitorFile('src/components/actions/ActionPanel.tsx');
    const workbench = readMonitorFile('src/components/actions/DecisionWorkbench.tsx');
    expect(panel).toContain('ActionTooltip');
    expect(panel).not.toContain('pointer-events-none');
    expect(workbench).toContain('ActionTooltip');
    expect(workbench).not.toContain('pointer-events-none');

    const defer = readMonitorFile('src/components/actions/DeferDialog.tsx');
    expect(defer).toContain('role="group"');
    expect(defer).toContain('aria-pressed=');
    expect(defer).toContain('type="button"');

    const lanes = readMonitorFile('src/pages/LanesPage.tsx');
    expect(lanes).toContain('role="progressbar"');
    expect(lanes).toContain('aria-valuenow=');
    expect(lanes).toContain('aria-valuemin={0}');
    expect(lanes).toContain('aria-valuemax={100}');
    expect(lanes).toContain("'Critical'");
    expect(lanes).toContain("'Warning'");
    expect(lanes).toContain("'Normal'");
    expect(lanes).toContain('progress-track');

    const detail = readMonitorFile('src/pages/ItemDetailPage.tsx');
    expect(detail).toContain('aria-expanded={open}');
    expect(detail).toContain('aria-controls={panelId}');
    expect(detail).toContain('aria-hidden="true"');
  });

  it('adds landmarks, table scopes/captions, responsive grids, and >=24px targets across all 5 pages', () => {
    const layout = readMonitorFile('src/components/Layout.tsx');
    expect(layout).toContain('Skip to main content');
    expect(layout).toContain('id="main-content"');
    expect(layout).toContain('aria-label="Primary navigation"');
    expect(layout).toContain('flex-wrap');

    const tablePages: Array<[string, number]> = [
      ['src/pages/OverviewPage.tsx', 5],
      ['src/pages/QueuePage.tsx', 10],
      ['src/pages/ActivityPage.tsx', 7],
    ];
    let totalTh = 0;
    for (const [rel, expectedTh] of tablePages) {
      const src = readMonitorFile(rel);
      expect(src, rel).toContain('<caption');
      expect(src, rel).toContain('overflow-x-auto');
      const scopes = src.match(/<th\s+scope="col"/g) ?? [];
      expect(scopes.length, rel).toBe(expectedTh);
      totalTh += scopes.length;
    }
    expect(totalTh).toBe(22);

    for (const rel of [
      'src/pages/OverviewPage.tsx',
      'src/pages/QueuePage.tsx',
      'src/pages/LanesPage.tsx',
      'src/pages/ActivityPage.tsx',
      'src/pages/ItemDetailPage.tsx',
    ]) {
      const src = readMonitorFile(rel);
      expect(src, rel).toContain('role="status"');
      expect(src, rel).toContain('role="alert"');
    }

    const menu = readMonitorFile('src/components/actions/QueueActionMenu.tsx');
    expect(menu).toContain('target-min');
    expect(menu).toContain('flex-wrap');

    const overview = readMonitorFile('src/pages/OverviewPage.tsx');
    expect(overview).toContain('grid-cols-1 sm:grid-cols-2 lg:grid-cols-4');
    expect(overview).toContain('grid-cols-1 md:grid-cols-2');
    expect(overview).toContain('target-min');

    const queue = readMonitorFile('src/pages/QueuePage.tsx');
    expect(queue).toContain('flex-wrap');
    expect(queue).toContain('target-min');

    const activity = readMonitorFile('src/pages/ActivityPage.tsx');
    expect(activity).toContain('flex-wrap');
    expect(activity).toContain('target-min');

    const lanes = readMonitorFile('src/pages/LanesPage.tsx');
    expect(lanes).toContain('grid-cols-1 md:grid-cols-3');

    const detail = readMonitorFile('src/pages/ItemDetailPage.tsx');
    expect(detail).toContain('grid-cols-1 sm:grid-cols-2 lg:grid-cols-4');
    expect(detail).toContain('target-min');

    const workbench = readMonitorFile('src/components/actions/DecisionWorkbench.tsx');
    expect(workbench).toContain('grid-cols-1 sm:grid-cols-2');
  });

  it('wires Bearer fragment auth and AbortController/visibility/setTimeout polling guards', () => {
    const auth = readMonitorFile('src/lib/api/auth.ts');
    expect(auth).toContain('multi_claude_monitor_token');
    expect(auth).toContain('sessionStorage');
    expect(auth).toContain('replaceState');
    expect(auth).toContain('Authorization: `Bearer ${token}`');
    expect(auth).toContain('VITE_MONITOR_TOKEN');

    const useApi = readMonitorFile('src/hooks/useApi.ts');
    expect(useApi).toContain('getAuthHeaders()');
    expect(useApi).toContain('AbortController');
    expect(useApi).toContain('setTimeout');
    expect(useApi).not.toContain('setInterval');
    expect(useApi).toContain('visibilitychange');
    expect(useApi).toContain("document.visibilityState === 'hidden'");

    const client = readMonitorFile('src/lib/api/command-client.ts');
    expect(client.match(/getAuthHeaders\(\)/g)).toHaveLength(2);
  });

  it('re-exports canonical backend types with zero duplicated domain unions and maps all 5 HealthState values', () => {
    const types = readMonitorFile('src/lib/types.ts');
    expect(types).toContain("from '../../../../src/monitor/types.js'");
    expect(types).toContain("from '../../../../src/handoff/intervention/types.js'");
    expect(types).toContain("from '../../../../src/handoff/promotion/types.js'");
    expect(types).toContain("from '../../../../src/handoff/routing/types.js'");
    expect(types).toContain("from '../../../../src/handoff/decision/types.js'");
    expect(types).not.toMatch(/export type (RoutingLane|HealthState|InterventionAction|BreachCode|PromotionStatus|DecisionAction)\s*=/);

    const statusDot = readMonitorFile('src/components/StatusDot.tsx');
    for (const state of ['healthy', 'pressured', 'degraded', 'breached', 'frozen']) {
      expect(statusDot).toContain(`${state}:`);
    }
    expect(statusDot).toContain("?? 'bg-gray-500'");
    expect(statusDot).toContain("?? 'badge-gray'");

    const cliBin = readFileSync(resolve(ROOT, 'bin/multi-claude.ts'), 'utf8');
    expect(cliBin).toContain("import { monitorCommand } from '../src/monitor/monitor-command.js'");
    expect(cliBin).toContain('program.addCommand(monitorCommand())');
  });

  it('fixes WCAG 2.2 document titles, heading hierarchy, viewport-clamped tooltips, and persistent error feedback', () => {
    const titleHook = readMonitorFile('src/hooks/useDocumentTitle.ts');
    expect(titleHook).toContain('document.title = title');

    for (const rel of [
      'src/pages/OverviewPage.tsx',
      'src/pages/QueuePage.tsx',
      'src/pages/ItemDetailPage.tsx',
      'src/pages/LanesPage.tsx',
      'src/pages/ActivityPage.tsx',
    ]) {
      expect(readMonitorFile(rel), rel).toContain('useDocumentTitle(');
    }

    // Sequential heading outlines (SC 1.3.1)
    const overview = readMonitorFile('src/pages/OverviewPage.tsx');
    expect(overview).toContain('<h2 className="text-xs text-muted uppercase tracking-wider mb-2">Active Policy</h2>');
    expect(overview).toContain('<h2 className="text-xs text-muted uppercase tracking-wider mb-2">Active Trials</h2>');

    const lanes = readMonitorFile('src/pages/LanesPage.tsx');
    expect(lanes).toContain('<h3 className="text-sm font-medium text-gray-200">{lane.lane}</h3>');

    const detail = readMonitorFile('src/pages/ItemDetailPage.tsx');
    expect(detail).toContain('<h2 className="text-xs text-muted uppercase tracking-wider mb-2">Actions</h2>');

    const workbench = readMonitorFile('src/components/actions/DecisionWorkbench.tsx');
    expect(workbench).toContain('<h2 className="text-xs text-muted uppercase tracking-wider">Decision Workbench</h2>');

    // Viewport-clamped wrapping tooltips (SC 1.4.10 & SC 1.4.13)
    const tooltip = readMonitorFile('src/components/actions/ActionTooltip.tsx');
    expect(tooltip).not.toContain('whitespace-nowrap');
    expect(tooltip).toContain('whitespace-normal break-words');
    expect(tooltip).toContain('max-w-[calc(100vw-2rem)]');
    expect(tooltip).toContain('getBoundingClientRect');

    // Persistent error toast, hover/focus pause on success, manual Close buttons matching visible labels (SC 2.2.1 & SC 2.5.3)
    const toast = readMonitorFile('src/components/actions/ActionToast.tsx');
    expect(toast).toContain('if (!hasToast || !isSuccess || paused) return');
    expect(toast).toContain('aria-label="Close notification"');
    expect(toast).toContain('aria-label="Close error notification"');
    expect(toast).toContain('onMouseEnter={handleMouseEnter}');
    expect(toast).toContain('onFocus={handleFocus}');

    // Collapsible sections wrapped in <h2> with non-dangling panel container (SC 1.3.1)
    expect(detail).toContain('<h2 className="m-0">');
    expect(detail).toContain('<div id={panelId} hidden={!open}');

    // DecisionWorkbench 7 subsection headings rendered as <h3> (SC 1.3.1)
    for (const heading of ['Delta', 'Blockers', 'Evidence Coverage', 'Risks', 'Open Loops', 'Decision Refs', 'Decision']) {
      expect(workbench).toMatch(new RegExp(`<h3[^>]*>${heading}</h3>`));
    }

    // Shared auto-refresh pause/resume control (SC 2.2.2) and filter count status announcements (SC 4.1.3)
    const useApiSrc = readMonitorFile('src/hooks/useApi.ts');
    expect(useApiSrc).toContain('useAutoRefreshControl');
    expect(useApiSrc).toContain('toggleAutoRefreshPaused');
    expect(useApiSrc).toContain('!pausedRef.current');
    const layoutSrc = readMonitorFile('src/components/Layout.tsx');
    expect(layoutSrc).toContain('useAutoRefreshControl');
    expect(layoutSrc).toContain('aria-pressed={paused}');
    expect(layoutSrc).toContain('Pause updates');
    // WCAG 4.1.2: toggle buttons with aria-pressed must keep a static label rather than flipping text.
    expect(layoutSrc).not.toContain('Resume updates');
    const queue = readMonitorFile('src/pages/QueuePage.tsx');
    expect(queue).toContain('if (result.ok) closeDialog()');
    expect(queue).toContain('aria-atomic="true"');
    expect(queue).toContain('{data.length} items');
    const activity = readMonitorFile('src/pages/ActivityPage.tsx');
    expect(activity).toContain('aria-atomic="true"');
    expect(activity).toContain('{data.length} events');
    expect(detail).toContain('if (result.ok) closeDialog()');
    expect(detail).toContain('if (result.ok) closeDecisionDialog()');
  });
});
