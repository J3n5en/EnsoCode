// @vitest-environment jsdom
import type { RemoteScreenScaleMode } from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { ScreenScaleMenu, type ScreenScaleMenuProps } from './ScreenScaleMenu';

describe('ScreenScaleMenu', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  function renderMenu(
    overrides: Partial<ScreenScaleMenuProps> = {},
    parentPointerDown?: () => void
  ) {
    const onScaleModeChange = vi.fn<(mode: RemoteScreenScaleMode) => void>();
    const onResetZoom = vi.fn();
    const onToggleAutoViewport = vi.fn<(enabled: boolean) => void>();
    const onTogglePortraitFocus = vi.fn();

    const props: ScreenScaleMenuProps = {
      scaleMode: 'fit',
      zoom: 1,
      autoViewport: false,
      isPortrait: false,
      isWindowSource: false,
      hasFocusWindow: false,
      onScaleModeChange,
      onResetZoom,
      onToggleAutoViewport,
      onTogglePortraitFocus,
      ...overrides,
    };

    act(() => {
      root.render(
        <div onPointerDown={parentPointerDown}>
          <ScreenScaleMenu {...props} />
        </div>
      );
    });

    return {
      onScaleModeChange,
      onResetZoom,
      onToggleAutoViewport,
      onTogglePortraitFocus,
    };
  }

  it('stops pointerdown propagation so interacting with the menu never triggers stage gestures', () => {
    const parentPointerDown = vi.fn();
    renderMenu({}, parentPointerDown);

    const menu = container.querySelector('[data-enso="screen-scale-menu"]') as HTMLDivElement;
    expect(menu).not.toBeNull();

    act(() => {
      menu.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(parentPointerDown).not.toHaveBeenCalled();
  });

  it('renders Fit, Fill, and 1:1 segmented buttons and notifies mode changes', () => {
    const { onScaleModeChange } = renderMenu({ scaleMode: 'fill' });

    const fitBtn = container.querySelector(
      '[data-enso="screen-scale-mode-fit"]'
    ) as HTMLButtonElement;
    const fillBtn = container.querySelector(
      '[data-enso="screen-scale-mode-fill"]'
    ) as HTMLButtonElement;
    const origBtn = container.querySelector(
      '[data-enso="screen-scale-mode-original"]'
    ) as HTMLButtonElement;

    expect(fitBtn.textContent).toBe('Fit');
    expect(fillBtn.textContent).toBe('Fill');
    expect(origBtn.textContent).toBe('1:1');

    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');
    expect(fillBtn.getAttribute('aria-pressed')).toBe('true');
    expect(origBtn.getAttribute('aria-pressed')).toBe('false');

    act(() => fitBtn.click());
    expect(onScaleModeChange).toHaveBeenCalledWith('fit');

    act(() => origBtn.click());
    expect(onScaleModeChange).toHaveBeenCalledWith('original');
  });

  it('formats zoom readout between 0.5× and 4.0× and enables Reset away from 1×', () => {
    const { onResetZoom } = renderMenu({ zoom: 1.01 });
    const readout = () => container.querySelector('[data-enso="screen-zoom-readout"]')?.textContent;
    const resetBtn = () =>
      container.querySelector('[data-enso="screen-zoom-reset"]') as HTMLButtonElement;

    expect(readout()).toBe('1.0×');
    expect(resetBtn().disabled).toBe(true);
    act(() => resetBtn().click());
    expect(onResetZoom).not.toHaveBeenCalled();

    const { onResetZoom: onReset2 } = renderMenu({ zoom: 2.35 });
    expect(readout()).toBe('2.4×');
    expect(resetBtn().disabled).toBe(false);
    act(() => resetBtn().click());
    expect(onReset2).toHaveBeenCalledTimes(1);

    renderMenu({ zoom: 6 });
    expect(readout()).toBe('4.0×');
    expect(resetBtn().disabled).toBe(false);

    const { onResetZoom: onReset3 } = renderMenu({ zoom: 0.5 });
    expect(readout()).toBe('0.5×');
    expect(resetBtn().disabled).toBe(false);
    act(() => resetBtn().click());
    expect(onReset3).toHaveBeenCalledTimes(1);

    renderMenu({ zoom: 0.2 });
    expect(readout()).toBe('0.5×');
  });

  it('toggles adaptive viewport resolution via switch button', () => {
    const { onToggleAutoViewport } = renderMenu({ autoViewport: false });
    const toggle = container.querySelector(
      '[data-enso="screen-auto-viewport-toggle"]'
    ) as HTMLButtonElement;

    expect(toggle.getAttribute('role')).toBe('switch');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toContain('Match screen pixels');

    act(() => toggle.click());
    expect(onToggleAutoViewport).toHaveBeenCalledWith(true);

    const { onToggleAutoViewport: onToggleOff } = renderMenu({ autoViewport: true });
    const toggleOn = container.querySelector(
      '[data-enso="screen-auto-viewport-toggle"]'
    ) as HTMLButtonElement;
    expect(toggleOn.getAttribute('aria-checked')).toBe('true');
    act(() => toggleOn.click());
    expect(onToggleOff).toHaveBeenCalledWith(false);
  });

  it('shows portrait active-window focus or return to full display according to viewport and source state', () => {
    // Landscape + full display -> hidden
    renderMenu({ isPortrait: false, isWindowSource: false, hasFocusWindow: true });
    expect(container.querySelector('[data-enso="screen-portrait-focus"]')).toBeNull();

    // Portrait + full display + no focus window -> hidden
    renderMenu({ isPortrait: true, isWindowSource: false, hasFocusWindow: false });
    expect(container.querySelector('[data-enso="screen-portrait-focus"]')).toBeNull();

    // Portrait + full display + focus window available -> "Focus active window"
    const { onTogglePortraitFocus: onFocus } = renderMenu({
      isPortrait: true,
      isWindowSource: false,
      hasFocusWindow: true,
    });
    const focusBtn = container.querySelector(
      '[data-enso="screen-portrait-focus"]'
    ) as HTMLButtonElement;
    expect(focusBtn).not.toBeNull();
    expect(focusBtn.textContent).toContain('Focus active window');
    act(() => focusBtn.click());
    expect(onFocus).toHaveBeenCalledTimes(1);

    // Already in window source (even in landscape) -> "Back to full display"
    const { onTogglePortraitFocus: onBack } = renderMenu({
      isPortrait: false,
      isWindowSource: true,
      hasFocusWindow: false,
    });
    const backBtn = container.querySelector(
      '[data-enso="screen-portrait-focus"]'
    ) as HTMLButtonElement;
    expect(backBtn).not.toBeNull();
    expect(backBtn.textContent).toContain('Back to full display');
    act(() => backBtn.click());
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('renders virtual display density switcher only when virtual display is active and reports changes', () => {
    const onDensityChange = vi.fn();
    renderMenu({
      virtualDisplaySupported: true,
      virtualDisplayActive: false,
      onToggleVirtualDisplay: vi.fn(),
      onVirtualDisplayDensityChange: onDensityChange,
    });
    expect(container.querySelector('[data-enso="screen-virtual-density-group"]')).toBeNull();

    renderMenu({
      virtualDisplaySupported: true,
      virtualDisplayActive: true,
      virtualDisplayDensity: 'balanced',
      virtualDisplayResolution: { width: 540, height: 1122 },
      onToggleVirtualDisplay: vi.fn(),
      onVirtualDisplayDensityChange: onDensityChange,
    });
    expect(
      container.querySelector('[data-enso="screen-virtual-density-readout"]')?.textContent
    ).toBe('540×1122');
    const balancedBtn = container.querySelector(
      '[data-enso="screen-virtual-density-balanced"]'
    ) as HTMLButtonElement;
    const largeBtn = container.querySelector(
      '[data-enso="screen-virtual-density-large"]'
    ) as HTMLButtonElement;
    expect(balancedBtn.getAttribute('aria-pressed')).toBe('true');
    expect(largeBtn.getAttribute('aria-pressed')).toBe('false');

    act(() => largeBtn.click());
    expect(onDensityChange).toHaveBeenCalledWith('large');
  });
});
