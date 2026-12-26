// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let chromeKind: 'mac' | 'windows' | 'linux' | 'web' = 'windows';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/components/app/WindowChrome', () => ({
  useWindowChromeKind: () => chromeKind,
}));
// jsdom 的 CSS 解析器不接受 env()/calc()，这里用可解析的哨兵值证「接线」；
// 表达式本身由 shared/windowControls.test.ts 钉住
vi.mock('@shared/windowControls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/windowControls')>();
  return { ...actual, nativeCaptionInsetCss: () => '137px' };
});

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

describe('ScreenLiveView 在 Windows 原生窗口里的标题栏让位', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('全屏顶栏为原生最小化/最大化/关闭按钮留出右侧安全区', async () => {
    chromeKind = 'windows';
    const phone = createScreenHarness();
    await phone.enter();
    expect(phone.get('screen-top-bar').style.paddingRight).toBe('137px');
    phone.leave();
  });

  it('收起工具栏后断线页的红色退出按钮同样避开原生关闭按钮', async () => {
    chromeKind = 'windows';
    const phone = createScreenHarness();
    await phone.enter();
    await phone.click('screen-toolbars-hide');
    phone.event({ kind: 'stopped', sessionId: 's1', reason: 'host-disconnected' });
    await phone.settle();
    expect(phone.get('screen-overlay-disconnect').style.right).toBe('137px');
    phone.leave();
  });

  it('点控屏的红色退出按钮只断开控屏，不调用窗口关闭', async () => {
    chromeKind = 'windows';
    const phone = createScreenHarness();
    const closeWindow = vi.fn();
    (window.electronAPI as unknown as { window: { close: () => void } }).window = {
      close: closeWindow,
    };
    await phone.enter();
    await phone.click('screen-disconnect');
    expect(phone.onClose).toHaveBeenCalledTimes(1);
    expect(closeWindow).not.toHaveBeenCalled();
    phone.leave();
  });

  it('macOS / Linux / 浏览器里不预留 Windows 原生按钮占位', async () => {
    for (const kind of ['mac', 'linux', 'web'] as const) {
      chromeKind = kind;
      const phone = createScreenHarness();
      await phone.enter();
      expect(phone.get('screen-top-bar').style.paddingRight).not.toBe('137px');
      phone.leave();
    }
  });
});
