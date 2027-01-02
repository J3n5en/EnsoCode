// @vitest-environment jsdom
import { REMOTE_SCREEN_TRAFFIC_LIGHT_INSET } from '@shared/windowControls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

let screen: ReturnType<typeof createScreenHarness>;

const px = (value: string) => {
  expect(value).toMatch(/^[\d.]+px$/);
  return Number.parseFloat(value);
};

function openOn(platform: 'darwin' | 'win32', width = 1280) {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
  const harness = createScreenHarness();
  Object.assign(window.electronAPI.remote ?? {}, {
    nativePlatform: platform,
    zoomFactor: () => 1,
  });
  return harness;
}

describe('独立控屏窗口：顶栏就是标题栏', () => {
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

  it('Windows：不再给原生按钮让位，自绘最小化/最大化，红色退出即关窗', async () => {
    screen = openOn('win32');
    await screen.enterWindow();

    expect(px(screen.get('screen-top-bar').style.paddingRight)).toBe(0);
    expect(screen.find('screen-window-minimize')).not.toBeNull();
    expect(screen.find('screen-window-maximize')).not.toBeNull();
    // 内嵌才有的「收成小窗」不该和窗口最小化重复
    expect(screen.find('screen-minimize')).toBeNull();
    // 顶栏整行可拖（双击系统会最大化），行内按钮由 .drag-region 规则统一 no-drag
    expect(screen.get('screen-toolbar').classList.contains('drag-region')).toBe(true);

    await screen.click('screen-window-maximize');
    expect(screen.window.maximize).toHaveBeenCalledTimes(1);
    screen.maximized(true);
    expect(screen.get('screen-window-maximize').getAttribute('aria-label')).toBe('Restore window');

    await screen.click('screen-disconnect');
    expect(screen.onClose).toHaveBeenCalledTimes(1);
  });

  it('画质选中态和滑块跟随真实设置，点击整行仍能切换', async () => {
    screen = openOn('win32');
    await screen.enterWindow();
    await screen.click('screen-quality-toggle');
    const panel = screen.get('screen-quality-picker');
    expect(screen.get('screen-quality-toggle').getAttribute('aria-expanded')).toBe('true');
    for (const label of ['1080p', '15', '82%']) {
      const button = Array.from(panel.querySelectorAll('button')).find(
        (item) => item.textContent === label
      );
      expect(button?.getAttribute('aria-pressed')).toBe('true');
    }
    const toggle = screen.get('screen-low-latency');
    const thumb = toggle.querySelector('[data-slot="screen-switch-thumb"]');
    const wasOn = toggle.getAttribute('aria-checked') === 'true';
    expect(thumb?.hasAttribute('data-checked')).toBe(wasOn);
    await screen.click('screen-low-latency');
    expect(toggle.getAttribute('aria-checked')).toBe(String(!wasOn));
    expect(thumb?.hasAttribute('data-checked')).toBe(!wasOn);
  });

  it('macOS：按红绿灯位置留精确 inset，用原生按钮，不自绘窗口按钮', async () => {
    screen = openOn('darwin');
    await screen.enterWindow();

    expect(px(screen.get('screen-top-bar').style.paddingLeft)).toBe(
      REMOTE_SCREEN_TRAFFIC_LIGHT_INSET
    );
    expect(screen.find('screen-window-minimize')).toBeNull();
    expect(screen.find('screen-window-maximize')).toBeNull();
    expect(screen.find('screen-disconnect')).not.toBeNull();
    expect(screen.get('screen-toolbar').classList.contains('drag-region')).toBe(true);
  });

  it('窄窗口也用完整顶栏，窗口按钮不会被小屏布局吃掉', async () => {
    screen = openOn('win32', 420);
    await screen.enterWindow();

    expect(screen.find('screen-window-maximize')).not.toBeNull();
    expect(screen.find('screen-window-minimize')).not.toBeNull();
    expect(screen.get('screen-toolbar').classList.contains('drag-region')).toBe(true);
  });

  /**
   * Electron 44+ 的 app-region 按矩形相减：任何铺满窗口的 no-drag 都会把顶栏的
   * drag 区域整个抹掉，窗口就点着拖不动（计算样式仍然写着 drag，只有命中区是空的）。
   */
  it('独立窗口的根不挂 no-drag，叠在顶栏上的浮层自己豁免', async () => {
    screen = openOn('darwin');
    await screen.enterWindow();

    expect(screen.get('remote-screen-live').classList.contains('no-drag')).toBe(false);
    await screen.click('screen-source-orb');
    expect(screen.get('screen-source-picker').classList.contains('no-drag')).toBe(true);
  });

  it('内嵌模式的整层仍是 no-drag（盖在主窗口标题栏上，不能拖主窗口）', async () => {
    screen = openOn('darwin');
    await screen.enter();

    expect(screen.get('remote-screen-live').classList.contains('no-drag')).toBe(true);
  });

  it('全屏切的是窗口全屏（不是浏览器 DOM 全屏），全屏时红绿灯位置让回内容，Esc 退出', async () => {
    screen = openOn('darwin');
    await screen.enterWindow();

    expect(screen.find('screen-fullscreen')).not.toBeNull();
    await screen.click('screen-fullscreen');
    expect(screen.window.toggleFullScreen).toHaveBeenCalledTimes(1);

    screen.fullscreen(true);
    expect(px(screen.get('screen-top-bar').style.paddingLeft)).toBe(0);

    await vi.advanceTimersByTimeAsync(0);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(screen.window.toggleFullScreen).toHaveBeenCalledTimes(2);
  });

  it('内嵌模式保持原样：顶栏不拖窗口，Windows 照旧为原生按钮让位', async () => {
    screen = openOn('win32');
    await screen.enter();

    expect(screen.get('screen-toolbar').classList.contains('drag-region')).toBe(false);
    expect(px(screen.get('screen-top-bar').style.paddingRight)).toBe(138);
    expect(screen.find('screen-minimize')).not.toBeNull();
    expect(screen.find('screen-window-maximize')).toBeNull();
  });
});
