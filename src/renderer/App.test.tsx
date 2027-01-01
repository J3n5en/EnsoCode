// @vitest-environment jsdom
import type { RemoteApi } from '@shared/remoteBridge';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const listeners: { toggleSidebar?: () => void } = {};
  // 只关心窗口布局：订阅返回退订函数，其余 IPC 一直不返回
  const namespace = (overrides: Record<string, unknown> = {}) =>
    new Proxy(overrides, {
      get: (target, key) =>
        key in target
          ? target[key as string]
          : String(key).startsWith('on')
            ? () => () => {}
            : () => new Promise(() => {}),
    });
  const api: Record<string, unknown> = {
    env: { platform: 'darwin' },
    remote: undefined,
    window: namespace({
      onToggleSidebar: (callback: () => void) => {
        listeners.toggleSidebar = callback;
        return () => {};
      },
      setTitleBarAppearance: async () => ({ ok: true }),
    }),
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
  return { listeners, none: () => null };
});

vi.mock('@/components/app/appTransientDialogs', () => ({ AppTransientDialogs: harness.none }));
vi.mock('@/components/app/BackgroundLayer', () => ({ BackgroundLayer: harness.none }));
vi.mock('@/components/app/HeaderSessionTabs', () => ({ HeaderSessionTabs: harness.none }));
vi.mock('@/components/app/MemoryMigrationBanner', () => ({ MemoryMigrationBanner: harness.none }));
vi.mock('@/components/app/ProjectDropOverlay', () => ({ ProjectDropOverlay: harness.none }));
vi.mock('@/components/app/RestartWaitDialog', () => ({
  RestartWaitDialog: harness.none,
  RestartWaitStrip: harness.none,
}));
vi.mock('@/components/app/UpdateBanner', () => ({ UpdateBanner: harness.none }));
vi.mock('@/components/app/ZoomBanner', () => ({ ZoomBanner: harness.none }));
vi.mock('@/components/chat/ChatView', async () => {
  const { ChromeRow } = await import('@/components/app/WindowChrome');
  return { ChatView: () => <ChromeRow data-enso="session-tabs">tabs</ChromeRow> };
});
vi.mock('@/components/chat/Sidebar', () => ({ Sidebar: harness.none }));
vi.mock('@/components/oauth/OauthCredentialBootstrap', () => ({
  OauthCredentialBootstrap: harness.none,
}));
vi.mock('@/components/onboarding/Onboarding', () => ({ Onboarding: harness.none }));
vi.mock('@/components/onboarding/UiStyleOnboarding', () => ({
  UiStyleOnboarding: harness.none,
}));
vi.mock('@/components/settings/SettingsView', () => ({ SettingsView: harness.none }));
vi.mock('@/components/sidepanel/SidePanel', () => ({
  SidePanel: ({ card, titleRow }: { card: boolean; titleRow: boolean }) => (
    <aside data-enso="side-panel" data-card={card} data-title-row={titleRow} />
  ),
}));
vi.mock('@/components/bots/BotView', () => ({
  BotView: ({
    collapsed,
    onToggleCollapse,
  }: {
    collapsed: boolean;
    onToggleCollapse: () => void;
  }) => (
    <button type="button" data-bot-sidebar={collapsed ? 'rail' : 'full'} onClick={onToggleCollapse}>
      bot sidebar
    </button>
  ),
}));
vi.mock('@/plugins/PluginNotices', () => ({ PluginNotices: harness.none }));
vi.mock('@/plugins/PluginUiHost', () => ({ PluginUiHost: harness.none }));

import { closeSettings, openSettings } from '@/stores/appView';
import { useAppModeStore } from '@/stores/bots/mode';
import { useSettingsStore } from '@/stores/settings';
import App from './App';

const remoteBrowser: RemoteApi = {
  isLeader: () => true,
  onLeaderChanged: () => () => {},
  upload: async () => null,
  localImagePrefix: '',
};

let root: Root;
let container: HTMLElement;

const find = (selector: string): HTMLElement => {
  const el = container.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
};
const drawerOpen = () => !find('[data-enso="mobile-drawer"]').hasAttribute('inert');
const menuButton = () => find('[data-enso="title-bar"] [data-enso="sidebar-toggle"]');
const click = (el: HTMLElement) => act(async () => el.click());
const toggleFromViewMenu = () => act(async () => harness.listeners.toggleSidebar?.());

async function renderApp(width: number) {
  window.innerWidth = width;
  await act(async () => root.render(<App />));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    closeSettings();
    useAppModeStore.getState().setMode('code');
    useSettingsStore.setState({
      botModeEnabled: false,
      uiStyle: 'default',
      headerSessionTabs: false,
    });
  });
  container.remove();
  window.electronAPI.remote = undefined;
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('液态玻璃工作台', () => {
  it.each([820, 1400])('桌面宽度 %i 下三栏相互独立，标签始终位于聊天面板', async (width) => {
    useSettingsStore.setState({ uiStyle: 'liquid-glass', headerSessionTabs: false });
    await renderApp(width);
    const workbench = find('[data-enso="workbench"]');
    expect(workbench.hasAttribute('data-glass-panes')).toBe(true);
    const side = find('[data-enso="side-panel"]');
    expect(side.dataset.card).toBe('true');
    expect(side.dataset.titleRow).toBe('false');
    const tabs = '[data-enso="session-tabs"]';
    const header = find('header[data-enso="title-bar"]');
    expect(header.querySelector(tabs)).toBeNull();
    expect(container.querySelectorAll(tabs)).toHaveLength(1);
    expect(header.querySelector('.drag-region')).not.toBeNull();
    expect(header.querySelectorAll('[data-enso="search-button"]')).toHaveLength(1);
    const row = find('[data-enso="main"] [data-enso="session-tabs"]');
    await act(async () => openSettings());
    await act(async () => closeSettings());
    await act(async () => useSettingsStore.setState({ headerSessionTabs: true }));
    expect(find('[data-enso="main"]').querySelector(tabs)).toBe(row);
    await act(async () =>
      useSettingsStore.setState({ uiStyle: 'default', headerSessionTabs: false })
    );
    expect(workbench.hasAttribute('data-glass-panes')).toBe(false);
    expect(find('[data-enso="side-panel"]').dataset.titleRow).toBe('true');
  });

  it('窄窗口继续用抽屉，不挤入三栏', async () => {
    useSettingsStore.setState({ uiStyle: 'liquid-glass' });
    await renderApp(400);
    expect(find('[data-enso="main"] [data-enso="session-tabs"]')).toBeTruthy();
    expect(container.querySelector('[data-glass-panes]')).toBeNull();
    expect(find('[data-enso="side-panel"]').dataset.card).toBe('false');
  });
});

describe('原生桌面窄窗口', () => {
  it('设置页排在标题栏下方，窗口按钮保持可用', async () => {
    await renderApp(400);
    await act(async () => openSettings());
    const canvas = find('[data-enso="canvas"]');
    expect(find('[data-enso="settings-view"]').parentElement).not.toBe(canvas);
    expect(menuButton().hasAttribute('disabled')).toBe(true);
    expect(container.querySelector('[aria-label="Toggle side panel"]')).toBeNull();
  });

  it('抽屉打开时标题栏仍露在外面：菜单按钮再点一次收起', async () => {
    await renderApp(400);
    await click(menuButton());
    expect(drawerOpen()).toBe(true);
    await click(menuButton());
    expect(drawerOpen()).toBe(false);
  });

  it('设置打开时 View 菜单的侧栏项不会把抽屉遮罩盖到设置页上', async () => {
    await renderApp(400);
    await act(async () => openSettings());
    await toggleFromViewMenu();
    expect(drawerOpen()).toBe(false);
    await act(async () => closeSettings());
    await toggleFromViewMenu();
    expect(drawerOpen()).toBe(true);
  });

  it('Bot 视图没有抽屉：折叠入口收起它自己的侧栏', async () => {
    useSettingsStore.setState({ botModeEnabled: true });
    useAppModeStore.getState().setMode('bot');
    await renderApp(400);
    await vi.waitFor(() => find('[data-bot-sidebar="full"]'));
    await click(find('[data-bot-sidebar]'));
    expect(find('[data-bot-sidebar]').dataset.botSidebar).toBe('rail');
    await act(async () => useAppModeStore.getState().setMode('code'));
    expect(drawerOpen()).toBe(false);
  });
});

describe('窄屏远程浏览器', () => {
  it('设置页盖满整个画布，包括标题栏', async () => {
    window.electronAPI.remote = remoteBrowser;
    await renderApp(400);
    await act(async () => openSettings());
    expect(find('[data-enso="settings-view"]').parentElement).toBe(find('[data-enso="canvas"]'));
  });
});
