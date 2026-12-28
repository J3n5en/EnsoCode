// @vitest-environment jsdom
import type {
  RemoteScreenDisplay,
  RemoteScreenSource,
  RemoteScreenWindow,
} from '@shared/computer/remoteScreen';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import {
  ScreenAppLibrary,
  type ScreenAppLibraryAppItem,
  type ScreenAppLibraryProps,
} from './ScreenAppLibrary';

const SAMPLE_DISPLAYS: readonly RemoteScreenDisplay[] = [
  {
    kind: 'display',
    id: 'display-1',
    name: 'Built-in Retina',
    width: 1920,
    height: 1080,
    x: 0,
    y: 0,
    scaleFactor: 2,
    primary: true,
  },
  {
    kind: 'display',
    id: 'display-2',
    name: 'Studio Display',
    width: 2560,
    height: 1440,
    x: 1920,
    y: 0,
    scaleFactor: 2,
    primary: false,
  },
];

const SAMPLE_WINDOWS: readonly RemoteScreenWindow[] = [
  {
    kind: 'window',
    id: 'win-notes-1',
    app: '备忘录',
    name: 'Weekly Plan',
    width: 900,
    height: 700,
    x: 40,
    y: 40,
    primary: false,
    focused: false,
  },
  {
    kind: 'window',
    id: 'win-term-1',
    app: '终端',
    name: 'zsh — 80×24',
    width: 1000,
    height: 640,
    x: 100,
    y: 80,
    primary: false,
    focused: true,
  },
  {
    kind: 'window',
    id: 'win-notes-2',
    app: '备忘录',
    name: 'Shopping List',
    width: 900,
    height: 700,
    x: 60,
    y: 60,
    primary: false,
    focused: false,
  },
  {
    kind: 'window',
    id: 'win-finder-1',
    app: 'Finder',
    name: 'Projects',
    width: 1100,
    height: 720,
    x: 120,
    y: 120,
    primary: false,
    focused: false,
  },
];

const SAMPLE_APPS: readonly ScreenAppLibraryAppItem[] = [
  { name: 'Finder', path: '/System/Library/CoreServices/Finder.app', running: true },
  { name: '微信', path: '/Applications/WeChat.app', running: false },
  { name: '备忘录', path: '/System/Applications/Notes.app', running: true },
  { name: '系统设置', path: '/System/Applications/System Settings.app', running: false },
];

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ScreenAppLibrary', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderLibrary(
    overrides: Partial<ScreenAppLibraryProps> = {},
    parentPointerDown?: () => void
  ) {
    const onSelectSource = vi.fn<(source: RemoteScreenSource) => void>();
    const onFitWindow = vi.fn<(win: RemoteScreenWindow) => void>();
    const onRestoreWindows = vi.fn();
    const onCloseWindow = vi.fn<(win: RemoteScreenWindow) => void>();
    const onLaunchApp = vi.fn<(appName: string) => void>();
    const onRefresh = vi.fn();
    const onClose = vi.fn();

    const props: ScreenAppLibraryProps = {
      displays: SAMPLE_DISPLAYS,
      windows: SAMPLE_WINDOWS,
      apps: SAMPLE_APPS,
      activeSourceId: 'display-1',
      fittedWindowId: null,
      isPortrait: false,
      onSelectSource,
      onFitWindow,
      onRestoreWindows,
      onCloseWindow,
      onLaunchApp,
      onRefresh,
      onClose,
      ...overrides,
    };

    act(() => {
      root.render(
        <div onPointerDown={parentPointerDown}>
          <ScreenAppLibrary {...props} />
        </div>
      );
    });

    return {
      onSelectSource,
      onFitWindow,
      onRestoreWindows,
      onCloseWindow,
      onLaunchApp,
      onRefresh,
      onClose,
    };
  }

  it('stops pointerdown propagation so touching the sheet never triggers stage gestures', () => {
    const parentPointerDown = vi.fn();
    renderLibrary({}, parentPointerDown);

    const sheet = container.querySelector('[data-enso="screen-app-library"]') as HTMLDivElement;
    expect(sheet).not.toBeNull();

    act(() => {
      sheet.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(parentPointerDown).not.toHaveBeenCalled();
  });

  it('renders displays strip with resolutions, active highlight, and selection callback', () => {
    const { onSelectSource } = renderLibrary({ activeSourceId: 'display-1' });

    const d1 = container.querySelector(
      '[data-enso="app-library-display-display-1"]'
    ) as HTMLButtonElement;
    const d2 = container.querySelector(
      '[data-enso="app-library-display-display-2"]'
    ) as HTMLButtonElement;

    expect(d1.textContent).toContain('Built-in Retina');
    expect(d1.textContent).toContain('1920×1080');
    expect(d1.getAttribute('aria-pressed')).toBe('true');
    expect(d2.getAttribute('aria-pressed')).toBe('false');

    act(() => d2.click());
    expect(onSelectSource).toHaveBeenCalledWith(SAMPLE_DISPLAYS[1]);
  });

  it('groups running windows by app with focused app first, preserves MRU, and sorts pinned apps to top with localStorage persistence', () => {
    renderLibrary();

    const getCardOrder = () =>
      Array.from(container.querySelectorAll('[data-enso^="app-library-app-card-"]')).map((el) =>
        el.getAttribute('data-enso')?.replace('app-library-app-card-', '')
      );

    // Focused app (终端) comes first, then 备忘录 (mruIndex 0), then Finder (mruIndex 3)
    expect(getCardOrder()).toEqual(['终端', '备忘录', 'Finder']);

    // Pin Finder -> moves to top and persists in localStorage
    const pinFinder = container.querySelector(
      '[data-enso="app-library-pin-Finder"]'
    ) as HTMLButtonElement;
    expect(pinFinder.getAttribute('aria-pressed')).toBe('false');

    act(() => pinFinder.click());
    expect(getCardOrder()).toEqual(['Finder', '终端', '备忘录']);
    expect(
      JSON.parse(window.localStorage.getItem('enso-remote-screen-pinned-apps') ?? '[]')
    ).toEqual(['Finder']);

    // Remount picks up persisted pinned apps from localStorage
    act(() => root.unmount());
    root = createRoot(container);
    renderLibrary();
    expect(getCardOrder()).toEqual(['Finder', '终端', '备忘录']);

    // Unpin Finder restores original MRU order
    const unpinFinder = container.querySelector(
      '[data-enso="app-library-pin-Finder"]'
    ) as HTMLButtonElement;
    expect(unpinFinder.getAttribute('aria-pressed')).toBe('true');
    act(() => unpinFinder.click());
    expect(getCardOrder()).toEqual(['终端', '备忘录', 'Finder']);
  });

  it('recovers cleanly when localStorage contains corrupt pinned apps JSON', () => {
    window.localStorage.setItem('enso-remote-screen-pinned-apps', '{not-valid-json');
    renderLibrary();
    const cards = container.querySelectorAll('[data-enso^="app-library-app-card-"]');
    expect(cards.length).toBe(3);
  });

  it('supports selecting a window, fitting to screen, and restoring a fitted window', () => {
    const { onSelectSource, onFitWindow, onRestoreWindows } = renderLibrary({
      fittedWindowId: 'win-term-1',
    });

    const notesWinBtn = container.querySelector(
      '[data-enso="app-library-window-win-notes-1"]'
    ) as HTMLButtonElement;
    act(() => notesWinBtn.click());
    expect(onSelectSource).toHaveBeenCalledWith(SAMPLE_WINDOWS[0]);

    const fitNotesBtn = container.querySelector(
      '[data-enso="app-library-fit-win-notes-1"]'
    ) as HTMLButtonElement;
    expect(fitNotesBtn.textContent).toContain('Fit');
    act(() => fitNotesBtn.click());
    expect(onFitWindow).toHaveBeenCalledWith(SAMPLE_WINDOWS[0]);
    expect(onSelectSource).toHaveBeenCalledTimes(1);

    const restoreTermBtn = container.querySelector(
      '[data-enso="app-library-fit-win-term-1"]'
    ) as HTMLButtonElement;
    expect(restoreTermBtn.textContent).toContain('Restore');
    act(() => restoreTermBtn.click());
    expect(onRestoreWindows).toHaveBeenCalledTimes(1);
  });

  it('requires two taps to confirm closing a window and auto-resets confirm state after timeout', () => {
    vi.useFakeTimers();
    const { onCloseWindow } = renderLibrary();

    const closeBtn = () =>
      container.querySelector('[data-enso="app-library-close-win-notes-1"]') as HTMLButtonElement;

    // First tap enters confirm state without closing
    act(() => closeBtn().click());
    expect(onCloseWindow).not.toHaveBeenCalled();
    expect(closeBtn().textContent).toContain('Confirm');
    expect(closeBtn().getAttribute('data-confirming')).toBe('true');

    // Auto-reset after timeout
    act(() => {
      vi.advanceTimersByTime(3100);
    });
    expect(closeBtn().getAttribute('data-confirming')).toBeNull();
    expect(onCloseWindow).not.toHaveBeenCalled();

    // Two rapid taps close the window
    act(() => closeBtn().click());
    expect(closeBtn().textContent).toContain('Confirm');
    act(() => closeBtn().click());
    expect(onCloseWindow).toHaveBeenCalledTimes(1);
    expect(onCloseWindow).toHaveBeenCalledWith(SAMPLE_WINDOWS[0]);
    expect(closeBtn().getAttribute('data-confirming')).toBeNull();
  });

  it('filters running windows using Chinese Pinyin initials and mixed queries', () => {
    renderLibrary();
    const searchInput = container.querySelector(
      '[data-enso="app-library-search"]'
    ) as HTMLInputElement;

    // Pinyin initials "bwl" -> 备忘录
    act(() => setInputValue(searchInput, 'bwl'));
    const cardsAfterBwl = Array.from(
      container.querySelectorAll('[data-enso^="app-library-app-card-"]')
    ).map((el) => el.getAttribute('data-enso'));
    expect(cardsAfterBwl).toEqual(['app-library-app-card-备忘录']);

    // Mixed query "zd zsh" -> 终端 — zsh
    act(() => setInputValue(searchInput, 'zd zsh'));
    const cardsAfterMixed = Array.from(
      container.querySelectorAll('[data-enso^="app-library-app-card-"]')
    ).map((el) => el.getAttribute('data-enso'));
    expect(cardsAfterMixed).toEqual(['app-library-app-card-终端']);

    // Non-matching query shows empty message
    act(() => setInputValue(searchInput, 'no-such-app'));
    expect(container.textContent).toContain('No matching apps or windows');
  });

  it('switches to All Apps tab, shows running dots, respects pinned order, filters by Pinyin, and launches app on click', () => {
    window.localStorage.setItem('enso-remote-screen-pinned-apps', JSON.stringify(['系统设置']));
    const { onLaunchApp } = renderLibrary();

    const allTab = container.querySelector(
      '[data-enso="app-library-tab-all"]'
    ) as HTMLButtonElement;
    act(() => allTab.click());
    expect(allTab.getAttribute('aria-selected')).toBe('true');

    const getAppOrder = () =>
      Array.from(container.querySelectorAll('[data-enso^="app-library-app-item-"]')).map((el) =>
        el.getAttribute('data-enso')?.replace('app-library-app-item-', '')
      );

    // Pinned app (系统设置) floats to top
    expect(getAppOrder()).toEqual(['系统设置', 'Finder', '微信', '备忘录']);

    // Running apps have the subtle green dot
    const finderCard = container.querySelector('[data-enso="app-library-app-item-Finder"]');
    const wechatCard = container.querySelector('[data-enso="app-library-app-item-微信"]');
    expect(finderCard?.querySelector('[data-enso="app-library-running-dot"]')).not.toBeNull();
    expect(wechatCard?.querySelector('[data-enso="app-library-running-dot"]')).toBeNull();

    // Pinyin filter "wx" -> 微信, click launches it
    const searchInput = container.querySelector(
      '[data-enso="app-library-search"]'
    ) as HTMLInputElement;
    act(() => setInputValue(searchInput, 'wx'));
    expect(getAppOrder()).toEqual(['微信']);

    const launchWechat = container.querySelector(
      '[data-enso="app-library-launch-微信"]'
    ) as HTMLButtonElement;
    act(() => launchWechat.click());
    expect(onLaunchApp).toHaveBeenCalledWith('微信');
  });

  it('switches between 2-column landscape grid and 1-column portrait grid, and wires refresh/close controls', () => {
    const { onRefresh, onClose } = renderLibrary({ isPortrait: false });
    const landscapeGrid = container.querySelector('[data-enso="app-library-running-grid"]');
    expect(landscapeGrid?.className).toContain('sm:grid-cols-2');

    const refreshBtn = container.querySelector(
      '[data-enso="app-library-refresh"]'
    ) as HTMLButtonElement;
    const closeBtn = container.querySelector(
      '[data-enso="app-library-close"]'
    ) as HTMLButtonElement;
    act(() => refreshBtn.click());
    expect(onRefresh).toHaveBeenCalledTimes(1);
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);

    // Portrait mode disables sm:grid-cols-2
    renderLibrary({ isPortrait: true });
    const portraitGrid = container.querySelector('[data-enso="app-library-running-grid"]');
    expect(portraitGrid?.className).not.toContain('sm:grid-cols-2');
  });

  it('shows the add virtual screen entry in the display strip and inline close when active', () => {
    const onToggleVirtualDisplay = vi.fn();
    renderLibrary({
      virtualDisplaySupported: true,
      virtualDisplaySourceId: null,
      onToggleVirtualDisplay,
    });

    const addBtn = container.querySelector(
      '[data-enso="app-library-virtual-display-add"]'
    ) as HTMLButtonElement | null;
    expect(addBtn).not.toBeNull();
    expect(addBtn?.textContent).toContain('Virtual screen');
    act(() => addBtn?.click());
    expect(onToggleVirtualDisplay).toHaveBeenCalledTimes(1);

    // Active virtual display shows "Virtual screen" label + inline close button and hides the add button
    renderLibrary({
      virtualDisplaySupported: true,
      virtualDisplaySourceId: 'display-2',
      activeSourceId: 'display-2',
      onToggleVirtualDisplay,
    });
    expect(container.querySelector('[data-enso="app-library-virtual-display-add"]')).toBeNull();
    const vdSelectBtn = container.querySelector('[data-enso="app-library-display-display-2"]');
    expect(vdSelectBtn?.textContent).toContain('Virtual screen');
    const closeVdBtn = container.querySelector(
      '[data-enso="app-library-virtual-display-close"]'
    ) as HTMLButtonElement | null;
    expect(closeVdBtn).not.toBeNull();
    act(() => closeVdBtn?.click());
    expect(onToggleVirtualDisplay).toHaveBeenCalledTimes(2);
  });
});
