import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SUMI_CSS_PATH = fileURLToPath(
  new URL('../../styles/ui-styles/enso-sumi.css', import.meta.url)
);

const settingsState = {
  backgroundImageEnabled: false,
};

const sidePanelState: {
  browserHoles: Record<string, { x: number; y: number; width: number; height: number }>;
} = {
  browserHoles: {},
};

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: typeof settingsState) => unknown) => select(settingsState),
}));

vi.mock('@/stores/sidePanel', () => ({
  useSidePanelStore: (select: (s: typeof sidePanelState) => unknown) => select(sidePanelState),
}));

const { EnsoSumiChrome } = await import('./EnsoSumiChrome');

/** Extract top-level selector headers outside @keyframes / @property blocks. */
function extractStyleSelectors(css: string): string[] {
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors: string[] = [];
  const stack: string[] = [];
  let buf = '';
  for (const ch of cleaned) {
    if (ch === '{') {
      const header = buf.trim();
      const insideSkippedAt = stack.some(
        (s) => s.startsWith('@keyframes') || s.startsWith('@property')
      );
      if (!insideSkippedAt && header && !header.startsWith('@')) {
        selectors.push(header);
      }
      stack.push(header);
      buf = '';
    } else if (ch === '}') {
      stack.pop();
      buf = '';
    } else {
      buf += ch;
    }
  }
  return selectors;
}

describe('EnsoSumiChrome', () => {
  beforeEach(() => {
    settingsState.backgroundImageEnabled = false;
    sidePanelState.browserHoles = {};
  });

  it('renders an aria-hidden, pointer-events-none paper grain & ambient overlay by default', () => {
    const markup = renderToStaticMarkup(createElement(EnsoSumiChrome));
    const doc = parseHTML(`<html><body>${markup}</body></html>`).document;
    const root = doc.querySelector('[data-ui-slot="enso-sumi-chrome"]');
    const grain = doc.querySelector('[data-ui-slot="enso-sumi-grain"]');
    const ambient = doc.querySelector('[data-ui-slot="enso-sumi-ambient"]');

    expect(root).not.toBeNull();
    expect(root?.getAttribute('aria-hidden')).toBe('true');
    expect(root?.className).toContain('pointer-events-none');
    expect(grain?.getAttribute('aria-hidden')).toBe('true');
    expect(grain?.className).toContain('pointer-events-none');
    expect(ambient?.getAttribute('aria-hidden')).toBe('true');
    expect(ambient?.className).toContain('pointer-events-none');
  });

  it('suppresses the paper overlay when a custom background image is enabled', () => {
    settingsState.backgroundImageEnabled = true;
    expect(renderToStaticMarkup(createElement(EnsoSumiChrome))).toBe('');
  });

  it('suppresses the paper overlay while browser-hole mode is active', () => {
    sidePanelState.browserHoles = {
      'tab-1': { x: 400, y: 44, width: 600, height: 700 },
    };
    expect(renderToStaticMarkup(createElement(EnsoSumiChrome))).toBe('');
  });
});

/** Split a CSS selector list on top-level commas (ignoring commas inside `:is(...)`). */
function splitTopLevelSelectors(group: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < group.length; i++) {
    const ch = group[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(group.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = group.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

describe('enso-sumi.css isolation & contract', () => {
  const css = readFileSync(SUMI_CSS_PATH, 'utf8');

  it('scopes every style selector under :root[data-ui-style="enso-sumi"] so Default and Liquid Glass never regress', () => {
    const selectors = extractStyleSelectors(css);
    expect(selectors.length).toBeGreaterThan(30);
    for (const group of selectors) {
      for (const selector of splitTopLevelSelectors(group)) {
        expect(selector).toMatch(/^:root(?:\.dark)?\[data-ui-style="enso-sumi"\]/);
      }
    }
  });

  it('defines Washi light/Sumi Night dark palettes, user-driven bg-image rules, timeline/tool/dock slots, and Ensō ring swap', () => {
    expect(css).toContain(':root[data-ui-style="enso-sumi"]');
    expect(css).toContain(':root.dark[data-ui-style="enso-sumi"]');
    expect(css).toContain(':root[data-ui-style="enso-sumi"].bg-image-enabled');
    expect(css).toContain(':root.dark[data-ui-style="enso-sumi"].bg-image-enabled');
    expect(css).toContain('--bg-code-alpha');
    expect(css).toContain('--bg-composer-alpha');
    expect(css).toContain('--canvas: #efeadf');
    expect(css).toContain('--canvas: #161513');
    expect(css).toContain('[data-ui-slot="side-panel-toggle"]');
    expect(css).toContain('[data-ui-slot="work-summary"]');
    expect(css).toContain('[data-ui-slot="tool-body"]');
    expect(css).toContain('[data-ui-slot="tool-media-frame"]');
    expect(css).toContain('[data-ui-slot="scroll-to-bottom"]');
    expect(css).toContain('[data-ui-slot="task-progress-bar"]');
    expect(css).toContain('[data-ui-slot="task-progress-ring"]');
    expect(css).toContain('--task-progress');
    expect(css).toContain('prefers-reduced-motion: reduce');
  });
});
