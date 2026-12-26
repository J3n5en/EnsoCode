// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';
import { writeScreenPref } from './screenPrefs';

/** Windows 把系统按钮画在窗口右上角，138×44 是 DIP，页面缩放后要换算成 CSS 像素 */
const CAPTION = { width: 138, height: 44 };

function openOn(platform: string | undefined, { width = 1280, height = 800, zoom = 1 } = {}) {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width / zoom);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height / zoom);
  const screen = createScreenHarness();
  Object.assign(window.electronAPI.remote ?? {}, {
    nativePlatform: platform,
    zoomFactor: () => zoom,
  });
  return screen;
}

const px = (value: string) => {
  expect(value).toMatch(/^[\d.]+px$/);
  return Number.parseFloat(value);
};

describe('Windows 系统按钮压在控屏右上角时', () => {
  let screen: ReturnType<typeof createScreenHarness>;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    screen.leave();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([0.5, 1, 1.5])('页面缩放 %s 倍，顶栏都让开系统按钮', async (zoom) => {
    screen = openOn('win32', { zoom });
    await screen.enter();
    const reserved = px(screen.get('screen-top-bar').style.paddingRight);
    expect(reserved).toBeCloseTo(CAPTION.width / zoom);
  });

  it.each([0.5, 1])('页面缩放 %s 倍，收起工具栏后断线页的退出按钮在系统按钮左边', async (zoom) => {
    screen = openOn('win32', { zoom });
    writeScreenPref('toolbars', 'collapsed');
    await screen.enter();
    screen.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await screen.settle();
    const exit = screen.get('screen-overlay-disconnect');
    expect(px(exit.style.right)).toBeGreaterThanOrEqual(CAPTION.width / zoom);
    await screen.click('screen-overlay-disconnect');
    expect(screen.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([0.5, 1])('页面缩放 %s 倍，锁屏提示页的退出按钮也在系统按钮左边', async (zoom) => {
    screen = openOn('win32', { zoom });
    writeScreenPref('toolbars', 'collapsed');
    await screen.enter();
    screen.event({ kind: 'screen-lock', sessionId: 's1', locked: true });
    expect(screen.find('screen-locked-hint')).not.toBeNull();
    const exit = screen.get('screen-overlay-disconnect');
    expect(px(exit.style.right)).toBeGreaterThanOrEqual(CAPTION.width / zoom);
    await screen.click('screen-overlay-disconnect');
    expect(screen.onClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { zoom: 0.5, width: 1280, handle: 'screen-toolbars-show' },
    { zoom: 1, width: 1280, handle: 'screen-toolbars-show' },
    { zoom: 0.8, width: 400, handle: 'screen-quick-handle' },
  ])('圆钮拖到右上角也停在系统按钮下面 %j', async ({ zoom, width, handle }) => {
    screen = openOn('win32', { zoom, width });
    writeScreenPref('toolbars', 'collapsed');
    writeScreenPref('toolbar-handle', JSON.stringify({ x: 1, y: 0 }));
    await screen.enter();
    expect(px(screen.get(handle).style.top)).toBeGreaterThanOrEqual(CAPTION.height / zoom);
  });

  it('底下主界面标题栏的拖拽区不会把点退出当成拖窗口', async () => {
    screen = openOn('win32');
    await screen.enter();
    expect(screen.get('screen-disconnect').closest('.no-drag')).not.toBeNull();
  });

  it('快捷菜单也从系统按钮下面开始', async () => {
    screen = openOn('win32', { width: 400, height: 300 });
    writeScreenPref('toolbars', 'collapsed');
    writeScreenPref('toolbar-handle', JSON.stringify({ x: 1, y: 0 }));
    await screen.enter();
    await screen.click('screen-quick-handle');
    expect(px(screen.get('screen-quick-menu').style.top)).toBeGreaterThanOrEqual(CAPTION.height);
  });

  it('工具栏收起时自动弹出的触控说明让到系统按钮下面，不横移，窄窗口里才不会被裁掉', async () => {
    localStorage.clear();
    screen = openOn('win32', { width: 400 });
    writeScreenPref('toolbars', 'collapsed');
    await screen.enter();
    screen.frame({
      sessionId: 's1',
      seq: 1,
      sourceId: 'display:1',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 720,
      data: 'AAA',
      ts: 0,
    });
    await screen.settle();
    const guide = screen.get('screen-touch-guide');
    expect(px(guide.style.top)).toBeGreaterThanOrEqual(CAPTION.height);
    expect(guide.style.right).toBe('');
  });

  it.each(['darwin', 'linux', undefined])('本机是 %s 时布局不变', async (platform) => {
    screen = openOn(platform);
    writeScreenPref('toolbars', 'collapsed');
    writeScreenPref('toolbar-handle', JSON.stringify({ x: 1, y: 0 }));
    await screen.enter();
    expect(screen.get('screen-top-bar').style.paddingRight).toBe('0px');
    expect(screen.get('screen-toolbars-show').style.top).toBe('48px');
    screen.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await screen.settle();
    expect(screen.get('screen-overlay-disconnect').style.right).toBe('');
  });
});
