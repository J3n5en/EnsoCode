// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
const addToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ addToast }));

import { createScreenHarness, skipTouchGuides } from './screenLive.testUtils';

const BUTTON = 'screen-fullscreen';
/** 拦截系统快捷键默认开启时要锁的全部键 */
const SYSTEM_KEYS = [
  'Escape',
  'Tab',
  'MetaLeft',
  'MetaRight',
  'AltLeft',
  'AltRight',
  'KeyW',
  'KeyT',
  'KeyN',
  'KeyR',
  'Space',
];

/** 给一份文档装上浏览器的全屏能力；同一时间只有一个元素全屏，状态变了才发 fullscreenchange */
function installFullscreen(view: Window) {
  const { document: doc } = view;
  const root = doc.documentElement;
  let current: Element | null = null;
  let answer: () => Promise<void> = async () => {};
  const change = (next: Element | null) => {
    if (current === next) return;
    current = next;
    doc.dispatchEvent(new Event('fullscreenchange'));
  };
  const lock = vi.fn(async (_keys: string[]) => {});
  const unlock = vi.fn();
  Object.defineProperties(doc, {
    fullscreenEnabled: { configurable: true, value: true },
    fullscreenElement: { configurable: true, get: () => current },
    exitFullscreen: { configurable: true, value: async () => change(null) },
  });
  Object.defineProperty(root, 'requestFullscreen', {
    configurable: true,
    value: async () => {
      await answer();
      change(root);
    },
  });
  Object.defineProperty(view.navigator, 'keyboard', {
    configurable: true,
    value: { lock, unlock },
  });
  return {
    lock,
    unlock,
    isOn: () => current === root,
    /** 下一次请求怎么答复 */
    answerWith: (next: () => Promise<void>) => {
      answer = next;
    },
    /** Esc、系统返回手势：浏览器自己退出，页面只收到通知 */
    browserExits: () => act(() => change(null)),
    remove() {
      for (const key of ['fullscreenEnabled', 'fullscreenElement', 'exitFullscreen']) {
        Reflect.deleteProperty(doc, key);
      }
      Reflect.deleteProperty(root, 'requestFullscreen');
      Reflect.deleteProperty(view.navigator, 'keyboard');
    },
  };
}

describe('hiding the browser address bar while controlling the screen', () => {
  let phone: ReturnType<typeof createScreenHarness>;
  let browser: ReturnType<typeof installFullscreen>;
  let width = 440;
  let displayMode = 'browser';

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    skipTouchGuides();
    addToast.mockClear();
    width = 440;
    displayMode = 'browser';
    vi.spyOn(window, 'innerWidth', 'get').mockImplementation(() => width);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(956);
    vi.spyOn(window.screen, 'width', 'get').mockImplementation(() => width);
    vi.spyOn(window.screen, 'height', 'get').mockReturnValue(956);
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === `(display-mode: ${displayMode})`,
      addEventListener() {},
      removeEventListener() {},
    }));
    browser = installFullscreen(window);
    phone = createScreenHarness();
  });
  afterEach(() => {
    phone.leave();
    browser.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const label = () => phone.get(BUTTON).textContent || phone.get(BUTTON).getAttribute('aria-label');
  /** 工具栏收起后，圆钮菜单里的那一项 */
  const openQuickMenu = async () => {
    await phone.click('screen-toolbars-hide');
    await phone.click('screen-quick-handle');
  };

  it('never goes full screen until the user asks', async () => {
    await phone.enter();
    await phone.click('screen-more-toggle');
    expect(browser.isOn()).toBe(false);
    expect(label()).toBe('Enter fullscreen');
  });

  it('enters and leaves from the More menu', async () => {
    await phone.enter();
    await phone.click('screen-more-toggle');
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(true);
    expect(phone.find('screen-more-menu')).toBeNull();

    await phone.click('screen-more-toggle');
    expect(label()).toBe('Exit fullscreen');
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(false);
  });

  it('enters and leaves from the quick menu while the toolbars are hidden', async () => {
    await phone.enter();
    await openQuickMenu();
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(true);
    await phone.click('screen-quick-handle');
    expect(label()).toBe('Exit fullscreen');
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(false);
  });

  it('is a labelled icon button on a wide screen', async () => {
    width = 1280;
    await phone.enter();
    expect(phone.get(BUTTON).textContent).toBe('');
    expect(label()).toBe('Enter fullscreen');
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(true);
    expect(label()).toBe('Exit fullscreen');
  });

  it('follows the browser when it leaves on its own', async () => {
    width = 1280;
    await phone.enter();
    await phone.click(BUTTON);
    browser.browserExits();
    expect(label()).toBe('Enter fullscreen');
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(true);
  });

  it('says so and stays usable when the browser refuses', async () => {
    width = 1280;
    await phone.enter();
    browser.answerWith(() => Promise.reject(new TypeError('Permissions check failed')));
    await phone.click(BUTTON);
    expect(label()).toBe('Enter fullscreen');
    expect(addToast).toHaveBeenCalledTimes(1);

    browser.answerWith(async () => {});
    await phone.click(BUTTON);
    expect(label()).toBe('Exit fullscreen');
  });

  it.each([
    ['leaving screen control', () => phone.leave()],
    ['shrinking it to the floating preview', () => phone.minimize()],
    // 手机页面重连时直接换掉整个 iframe，React 不会卸载
    ['the page being dropped', () => window.dispatchEvent(new Event('pagehide'))],
  ])('ends with %s', async (_name, go) => {
    width = 1280;
    await phone.enter();
    await phone.click(BUTTON);
    expect(browser.isOn()).toBe(true);
    await go();
    expect(browser.isOn()).toBe(false);
  });

  it('does not stay full screen when the answer comes after screen control was closed', async () => {
    width = 1280;
    await phone.enter();
    let allow = () => {};
    browser.answerWith(
      () =>
        new Promise((resolve) => {
          allow = resolve;
        })
    );
    await phone.click(BUTTON);
    phone.leave();
    allow();
    await phone.settle();
    expect(browser.isOn()).toBe(false);
  });

  it('leaves full screen started by something else alone', async () => {
    await phone.enter();
    const video = document.createElement('video');
    const exit = vi.fn(async () => {});
    Object.defineProperties(document, {
      fullscreenElement: { configurable: true, get: () => video },
      exitFullscreen: { configurable: true, value: exit },
    });
    phone.leave();
    expect(exit).not.toHaveBeenCalled();
  });

  it('sends Esc to the computer instead of losing full screen, where the browser allows it', async () => {
    width = 1280;
    await phone.enter();
    // 只有 JS 全屏才能拿到系统键，控屏本身不该锁键盘
    expect(browser.lock).not.toHaveBeenCalled();
    await phone.click(BUTTON);
    expect(browser.lock).toHaveBeenCalledWith(SYSTEM_KEYS);
    phone.leave();
    expect(browser.unlock).toHaveBeenCalled();
  });

  it('locks only Esc when forwarding system shortcuts is turned off', async () => {
    localStorage.setItem('enso-remote-screen-capture-system-keys', 'false');
    width = 1280;
    await phone.enter();
    await phone.click(BUTTON);
    expect(browser.lock).toHaveBeenCalledWith(['Escape']);
  });

  it('relocks when the switch changes while still full screen', async () => {
    width = 1280;
    await phone.enter();
    await phone.click(BUTTON);
    browser.lock.mockClear();

    await phone.click('screen-quality-toggle');
    await phone.click('screen-capture-system-keys');
    expect(browser.lock).toHaveBeenLastCalledWith(['Escape']);

    await phone.click('screen-capture-system-keys');
    expect(browser.lock).toHaveBeenLastCalledWith(SYSTEM_KEYS);
  });

  it('puts the whole phone page on screen, not just the frame inside it', async () => {
    const shell = document.createElement('iframe');
    document.body.append(shell);
    const outer = shell.contentWindow as Window;
    const outside = installFullscreen(outer);
    const frame = outer.document.createElement('iframe');
    outer.document.body.append(frame);
    vi.spyOn(window, 'frameElement', 'get').mockReturnValue(frame);
    width = 1280;
    await phone.enter();
    await phone.click(BUTTON);
    expect(outside.isOn()).toBe(true);
    expect(browser.isOn()).toBe(false);
    outside.browserExits();
    expect(label()).toBe('Enter fullscreen');
    shell.remove();
  });

  describe('is not offered', () => {
    const offered = async () => {
      await phone.enter();
      await phone.click('screen-more-toggle');
      const inMore = phone.find(BUTTON) !== null;
      await openQuickMenu();
      return { inMore, inQuick: phone.find(BUTTON) !== null };
    };
    const nowhere = { inMore: false, inQuick: false };

    it('but is offered in a browser tab', async () => {
      expect(await offered()).toEqual({ inMore: true, inQuick: true });
    });

    it('where only video can go full screen, as on iPhone', async () => {
      browser.remove();
      expect(await offered()).toEqual(nowhere);
    });

    it('where the browser has it turned off', async () => {
      Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false });
      expect(await offered()).toEqual(nowhere);
    });

    it('in the app installed to the home screen', async () => {
      displayMode = 'standalone';
      expect(await offered()).toEqual(nowhere);
    });

    it('inside the desktop app', async () => {
      Object.assign(window.electronAPI.remote ?? {}, { nativePlatform: 'darwin' });
      expect(await offered()).toEqual(nowhere);
    });
  });
});
