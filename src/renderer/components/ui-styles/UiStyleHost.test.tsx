import type { UiStyle } from '@shared/uiStyle';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const state: { uiStyle: UiStyle } = { uiStyle: 'default' };

vi.mock('@/components/app/BackgroundLayer', () => ({
  BackgroundLayer: ({ children }: { children?: ReactNode }) => children,
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (s: typeof state) => unknown) => select(state),
}));

vi.mock('./LiquidGlassBackdrop', () => ({
  LiquidGlassBackdrop: () => createElement('div', { 'data-testid': 'liquid-glass-backdrop' }),
}));

vi.mock('./EnsoSumiChrome', () => ({
  EnsoSumiChrome: () => createElement('div', { 'data-testid': 'enso-sumi-chrome' }),
}));

const { UiStyleHost } = await import('./UiStyleHost');

describe('UiStyleHost', () => {
  it('keeps the default undecorated and each experimental style exclusive', () => {
    state.uiStyle = 'default';
    expect(renderToStaticMarkup(createElement(UiStyleHost))).toBe('');

    state.uiStyle = 'liquid-glass';
    expect(renderToStaticMarkup(createElement(UiStyleHost))).toContain(
      'data-testid="liquid-glass-backdrop"'
    );

    state.uiStyle = 'enso-sumi';
    expect(renderToStaticMarkup(createElement(UiStyleHost))).toContain(
      'data-testid="enso-sumi-chrome"'
    );
  });
});
