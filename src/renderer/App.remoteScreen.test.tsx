// @vitest-environment jsdom
import type { RemoteApi } from '@shared/remoteBridge';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const refreshDragRegions = vi.fn(async () => {});
  const sources = { list: (): Promise<unknown> => Promise.resolve({ supported: true }) };
  // 订阅返回退订函数，其余 IPC 一直不返回
  const namespace = (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, key) =>
        key in target
          ? target[key as string]
          : String(key).startsWith('on')
            ? () => () => {}
            : () => new Promise(() => {}),
    });
  const windowApi = {
    setTitleBarAppearance: async () => ({ ok: true }),
    refreshDragRegions,
    // 默认当作所在电脑不认识独立窗口通道：入口按内嵌视图打开（老行为）
    openRemoteScreen: async () => false,
    closeRemoteScreen: async () => {},
    isRemoteScreenOpen: async () => false,
    onRemoteScreenClosed: () => () => {},
  };
  const api: Record<string, unknown> = {
    env: { platform: 'darwin' },
    remote: undefined,
    window: namespace(windowApi),
    remoteScreen: namespace({ listSources: () => sources.list() }),
  };
  window.electronAPI = new Proxy(api, {
    get: (target, key) => {
      if (!(key in target)) target[key as string] = namespace();
      return target[key as string];
    },
  }) as unknown as Window['electronAPI'];
  window.matchMedia = ((query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  return { sources, refreshDragRegions, windowApi, none: () => null };
});

vi.mock('@/components/app/appTransientDialogs', () => ({ AppTransientDialogs: harness.none }));
vi.mock('@/components/app/BackgroundLayer', () => ({ BackgroundLayer: harness.none }));
vi.mock('@/components/chat/ChatView', async () => {
  const { useContext } = await import('react');
  const { ShellChromeContext } = await import('@/components/app/WindowChrome');
  return {
    ChatView: () => (
      <>
        <div data-test="chat-header">{useContext(ShellChromeContext)?.trailing}</div>
        <div data-test="composer" contentEditable role="textbox" tabIndex={0} />
      </>
    ),
  };
});
vi.mock('@/components/oauth/OauthCredentialBootstrap', () => ({
  OauthCredentialBootstrap: harness.none,
}));
vi.mock('@/components/remoteScreen/ScreenLiveView', () => ({
  ScreenLiveView: () => <div data-test="screen-live" />,
}));
vi.mock('@/components/sidepanel/SidePanel', () => ({ SidePanel: harness.none }));
vi.mock('@/plugins/PluginNotices', () => ({ PluginNotices: harness.none }));
vi.mock('@/plugins/PluginUiHost', () => ({ PluginUiHost: harness.none }));

import { closeScreenLive, minimizeScreenLive, openScreenLive } from '@/stores/remoteScreen';
import App from './App';

const remoteBrowser: RemoteApi = {
  isLeader: () => true,
  onLeaderChanged: () => () => {},
  upload: async () => null,
  localImagePrefix: '',
};

let root: Root;
let container: HTMLElement;

const TOGGLE = '[data-enso="remote-screen-toggle"]';
const find = (selector: string): HTMLElement => {
  const el = container.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
};
/** 侧栏收起时展开态内容只是 display:none，仍在 DOM 里，要排除 */
const visibleToggles = () =>
  [...container.querySelectorAll<HTMLElement>(TOGGLE)].filter((el) => !el.closest('.hidden'));
const click = (el: HTMLElement) => act(async () => el.click());

async function renderApp(width: number) {
  window.innerWidth = width;
  await act(async () => root.render(<App />));
}

async function expectOpensScreen(toggle: HTMLElement) {
  expect(toggle.title).toBe(toggle.getAttribute('aria-label'));
  expect(toggle.classList.contains('text-foreground')).toBe(false);
  await click(toggle);
  await vi.waitFor(() => find('[data-test="screen-live"]'));
  expect(visibleToggles()[0].classList.contains('text-foreground')).toBe(true);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  harness.windowApi.openRemoteScreen = async () => false;
  window.electronAPI.remote = remoteBrowser;
  harness.sources.list = async () => ({ supported: true });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    closeScreenLive();
    root.unmount();
  });
  container.remove();
  window.electronAPI.remote = undefined;
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('宽屏的远程控屏入口', () => {
  it('在侧栏底部、新建项目按钮左边，点开控屏并显示激活状态', async () => {
    await renderApp(1280);
    const toggles = visibleToggles();
    expect(toggles).toHaveLength(1);
    expect(toggles[0].nextElementSibling).toBe(find('[data-enso="add-project-footer"]'));
    await expectOpensScreen(toggles[0]);
  });

  it('会话标签栏右侧不再有它，铺满开关还在', async () => {
    await renderApp(1280);
    const header = find('[data-test="chat-header"]');
    expect(header.querySelector(TOGGLE)).toBeNull();
    expect(header.querySelectorAll('button')).toHaveLength(1);
  });

  it('侧栏收起后在折叠栏里，仍能打开', async () => {
    await renderApp(1280);
    await click(find('[data-enso="title-bar"] [data-enso="sidebar-toggle"]'));
    const toggles = visibleToggles();
    expect(toggles).toHaveLength(1);
    expect(find('[data-enso="sidebar"]').contains(toggles[0])).toBe(true);
    await expectOpensScreen(toggles[0]);
  });

  it.each([
    ['对端报告不支持', async () => ({ supported: false })],
    [
      '对端没有这个通道',
      () => Promise.reject(new Error("No handler registered for 'remoteScreen:listSources'")),
    ],
  ])('%s时，展开和收起都不显示', async (_name, list) => {
    harness.sources.list = list;
    await renderApp(1280);
    expect(container.querySelector(TOGGLE)).toBeNull();
    await click(find('[data-enso="title-bar"] [data-enso="sidebar-toggle"]'));
    expect(container.querySelector(TOGGLE)).toBeNull();
  });

  it('本机窗口不显示', async () => {
    window.electronAPI.remote = undefined;
    await renderApp(1280);
    expect(container.querySelector(TOGGLE)).toBeNull();
  });

  it('所在电脑支持独立窗口时，主界面不被接管，只在入口亮一个小圆点', async () => {
    const openRemoteScreen = vi.fn(async () => true);
    harness.windowApi.openRemoteScreen = openRemoteScreen;
    await renderApp(1280);
    await click(visibleToggles()[0]);

    // 主窗口照常是原来的界面：没有占位层、没有第二份画面、聊天输入框不被 inert
    expect(openRemoteScreen).toHaveBeenCalledTimes(1);
    // 没有第二份画面，也没有任何取代主界面的层
    expect(container.querySelector('[data-test="screen-live"]')).toBeNull();
    expect(container.textContent).not.toContain('远程桌面已在独立窗口打开');
    expect(find('[data-test="composer"]').closest('[inert]')).toBeNull();

    // 入口自己说明「已打开」：小圆点 + 点了是去聚焦那扇窗
    const toggle = visibleToggles()[0];
    expect(toggle.classList.contains('text-foreground')).toBe(true);
    expect(toggle.getAttribute('data-state')).toBe('window');
    expect(toggle.title).toBe('Show remote desktop window');
    expect(toggle.querySelector('[data-enso="remote-screen-running-dot"]')).not.toBeNull();
    await click(toggle);
    expect(openRemoteScreen).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-test="screen-live"]')).toBeNull();
  });
});

describe('窄屏的远程控屏入口', () => {
  it('仍在标题栏，抽屉里不重复出现', async () => {
    await renderApp(400);
    const toggles = [...container.querySelectorAll<HTMLElement>(TOGGLE)];
    expect(toggles).toHaveLength(1);
    expect(find('[data-enso="title-bar"]').contains(toggles[0])).toBe(true);
    await expectOpensScreen(toggles[0]);
  });
});

describe('控屏铺满时', () => {
  // jsdom 不实现 inert 的焦点规则，按规范看自己和祖先有没有它
  const composerReachable = () => find('[data-test="composer"]').closest('[inert]') === null;

  it.each([
    ['手机', 400],
    ['平板', 1280],
  ])('%s上，底下的聊天输入框不再接收焦点和长按', async (_name, width) => {
    await renderApp(width);
    expect(composerReachable()).toBe(true);
    await act(async () => openScreenLive());
    expect(composerReachable()).toBe(false);
    expect(find('[data-test="screen-live"]').closest('[inert]')).toBeNull();
  });

  it('缩成小窗或关掉后，聊天输入框照常可用', async () => {
    await renderApp(400);
    await act(async () => openScreenLive());
    await act(async () => minimizeScreenLive());
    expect(composerReachable()).toBe(true);
    await act(async () => openScreenLive());
    expect(composerReachable()).toBe(false);
    await act(async () => closeScreenLive());
    expect(composerReachable()).toBe(true);
  });
});

describe('侧栏折叠后重算 macOS 拖拽区', () => {
  const toggleSidebar = () => click(find('[data-enso="title-bar"] [data-enso="sidebar-toggle"]'));

  beforeEach(async () => {
    await renderApp(1280);
    harness.refreshDragRegions.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('每次折叠都在 400ms 后重算一次', async () => {
    await toggleSidebar();
    await act(async () => vi.advanceTimersByTime(200));
    await toggleSidebar();
    await act(async () => vi.advanceTimersByTime(199));
    expect(harness.refreshDragRegions).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(harness.refreshDragRegions).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(200));
    expect(harness.refreshDragRegions).toHaveBeenCalledTimes(2);
  });

  it('卸载后不再重算', async () => {
    await toggleSidebar();
    await toggleSidebar();
    await act(async () => root.unmount());
    vi.advanceTimersByTime(1000);
    expect(harness.refreshDragRegions).not.toHaveBeenCalled();
  });
});
