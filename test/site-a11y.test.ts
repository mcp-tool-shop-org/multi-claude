import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '..');

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function parseHexColor(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid 6-digit hex color: ${hex}`);
  }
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
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function extractCssVars(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(selector);
  if (start === -1) {
    throw new Error(`Selector not found: ${selector}`);
  }
  const openBrace = css.indexOf('{', start);
  const closeBrace = css.indexOf('}', openBrace);
  const block = css.slice(openBrace + 1, closeBrace);
  const vars: Record<string, string> = {};
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/);
    if (match && match[1] && match[2]) {
      vars[match[1]] = match[2];
    }
  }
  return vars;
}

describe('Starlight site WCAG 2.2 AA theme & dependency hygiene', () => {
  const css = readRepoFile('site/src/styles/starlight-custom.css');

  it('scopes dark palette to :root:not([data-theme=\'light\']) with AA contrast', () => {
    const dark = extractCssVars(css, ":root:not([data-theme='light'])");
    expect(dark['--sl-color-white']).toBe('#fafafa');
    expect(dark['--sl-color-gray-3']).toBe('#a1a1aa');
    expect(dark['--sl-color-bg']).toBe('#09090b');
    expect(dark['--sl-color-bg-nav']).toBe('#18181b');
    expect(dark['--sl-color-bg-sidebar']).toBe('#18181b');

    expect(contrastRatio(dark['--sl-color-white']!, dark['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-gray-2']!, dark['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-gray-3']!, dark['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-gray-3']!, dark['--sl-color-bg-sidebar']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-accent']!, dark['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-accent-high']!, dark['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-accent-high']!, dark['--sl-color-bg-sidebar']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(dark['--sl-color-black']!, dark['--sl-color-accent']!)).toBeGreaterThanOrEqual(4.5);
  });

  it('defines light palette in :root[data-theme=\'light\'] with AA contrast', () => {
    const light = extractCssVars(css, ":root[data-theme='light']");
    expect(light['--sl-color-bg']).toBe('#fafafa');
    expect(light['--sl-color-bg-nav']).toBe('#ffffff');
    expect(light['--sl-color-bg-sidebar']).toBe('#ffffff');
    expect(light['--sl-color-accent']).toBe('#4338ca');
    expect(light['--sl-color-accent-low']).toBe('#e0e7ff');
    expect(light['--sl-color-accent-high']).toBe('#3730a3');

    expect(contrastRatio(light['--sl-color-gray-1']!, light['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-gray-2']!, light['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-gray-3']!, light['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-gray-3']!, light['--sl-color-bg-sidebar']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-accent']!, light['--sl-color-bg']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-accent']!, light['--sl-color-bg-sidebar']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-accent-high']!, light['--sl-color-accent-low']!)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(light['--sl-color-black']!, light['--sl-color-accent']!)).toBeGreaterThanOrEqual(4.5);
  });

  it('keeps Expressive Code copy button visible with >= 3:1 border contrast in dark and light themes', () => {
    const darkCopyStart = css.indexOf(':root .expressive-code .copy button');
    expect(darkCopyStart).toBeGreaterThan(-1);
    const darkCopyBlock = css.slice(darkCopyStart, css.indexOf('}', darkCopyStart));
    expect(darkCopyBlock).toContain('opacity: 1;');
    expect(darkCopyBlock).toContain('border: 1px solid #a1a1aa;');
    expect(contrastRatio('#a1a1aa', '#27272a')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio('#fafafa', '#27272a')).toBeGreaterThanOrEqual(4.5);

    const lightCopyStart = css.indexOf(":root[data-theme='light'] .expressive-code .copy button");
    expect(lightCopyStart).toBeGreaterThan(-1);
    const lightCopyBlock = css.slice(lightCopyStart, css.indexOf('}', lightCopyStart));
    expect(lightCopyBlock).toContain('opacity: 1;');
    expect(lightCopyBlock).toContain('border: 1px solid #52525b;');
    expect(contrastRatio('#52525b', '#f4f4f5')).toBeGreaterThanOrEqual(3.0);
    expect(contrastRatio('#18181b', '#f4f4f5')).toBeGreaterThanOrEqual(4.5);
  });

function parseSemverFloor(range: string): [number, number, number] {
  const match = range.trim().match(/^[~^>=<\s]*(\d+)\.(\d+)\.(\d+)/);
  if (!match) {
    throw new Error(`Invalid semver range: ${range}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeastVersion(actualRange: string | undefined, minVersion: string): boolean {
  if (!actualRange) return false;
  const actual = parseSemverFloor(actualRange);
  const floor = parseSemverFloor(minVersion);
  for (let i = 0; i < 3; i++) {
    if (actual[i]! > floor[i]!) return true;
    if (actual[i]! < floor[i]!) return false;
  }
  return true;
}

  it('enforces semver minimum floors for site-theme and security overrides in site/package.json', () => {
    const pkg = JSON.parse(readRepoFile('site/package.json')) as {
      engines?: Record<string, string>;
      dependencies: Record<string, string>;
      overrides?: Record<string, string>;
    };
    expect(pkg.engines?.node).toBe('>=22.23.4');
    expect(isAtLeastVersion(pkg.dependencies['@mcptoolshop/site-theme'], '2.4.1')).toBe(true);
    expect(isAtLeastVersion(pkg.dependencies['astro'], '7.3.3')).toBe(true);
    expect(isAtLeastVersion(pkg.dependencies['@astrojs/starlight'], '0.42.1')).toBe(true);
    expect(isAtLeastVersion(pkg.overrides?.['postcss-selector-parser'], '7.2.1')).toBe(true);
    expect(isAtLeastVersion(pkg.overrides?.['css-what'], '8.1.0')).toBe(true);
    expect(isAtLeastVersion(pkg.overrides?.['domutils'], '4.1.2')).toBe(true);
    expect(isAtLeastVersion(pkg.overrides?.['js-yaml'], '4.3.3')).toBe(true);
    expect(isAtLeastVersion(pkg.overrides?.['semver'], '7.8.6')).toBe(true);

    // Verify floor helper accepts valid higher minor/patch bumps and rejects downgrades
    expect(isAtLeastVersion('^0.43.0', '0.42.1')).toBe(true);
    expect(isAtLeastVersion('^7.4.14', '7.3.3')).toBe(true);
    expect(isAtLeastVersion('^0.42.0', '0.42.1')).toBe(false);
    expect(isAtLeastVersion('^7.3.2', '7.3.3')).toBe(false);
  });

  it('enforces root, site, and monitor dependency audits, builds, and workflow hygiene in CI', () => {
    const ci = readRepoFile('.github/workflows/ci.yml');
    expect(ci).toContain('branches: [main]');
    expect(ci).toContain('permissions: {}');
    expect(ci).toContain('timeout-minutes: 15');
    expect(ci).toContain('github.head_ref || github.ref');
    expect(ci).toContain('node-version: [20, 22]');
    expect(ci).toContain('npm --prefix apps/control-plane-monitor ci');
    expect(ci).toContain('npm --prefix apps/control-plane-monitor run build');
    expect(ci).toContain('npm --prefix site ci');
    expect(ci).toContain('npm --prefix site run build');
    expect(ci).toContain('npm audit --audit-level=moderate');
    expect(ci).toContain('npm --prefix site audit --audit-level=moderate');
    expect(ci).toContain('npm --prefix apps/control-plane-monitor audit --audit-level=moderate');
    expect(ci).toMatch(/^\s{2}audit:\r?\n/m);

    const pages = readRepoFile('.github/workflows/pages.yml');
    expect(pages).toContain('permissions: {}');
    expect(pages).toContain('timeout-minutes: 15');
    expect(pages).toContain('timeout-minutes: 10');
    expect(pages).toContain('cache: npm');
    expect(pages).toContain('cache-dependency-path: site/package-lock.json');
  });

  it('configures grouped weekly Dependabot updates across all 4 ecosystems including coupled major groups', () => {
    const dependabot = readRepoFile('.github/dependabot.yml');
    expect(dependabot.match(/open-pull-requests-limit:\s*5/g)).toHaveLength(4);
    expect(dependabot.match(/minor-and-patch:/g)).toHaveLength(4);
    expect(dependabot.match(/interval:\s*"weekly"/g)).toHaveLength(4);
    expect(dependabot).toContain('directory: "/"');
    expect(dependabot).toContain('directory: "/site"');
    expect(dependabot).toContain('directory: "/apps/control-plane-monitor"');
    expect(dependabot).toContain('package-ecosystem: "github-actions"');
    expect(dependabot).toContain('vitest:');
    expect(dependabot).toContain('eslint:');
    expect(dependabot).toContain('astro:');
    expect(dependabot).toContain('tailwindcss:');
  });
});
