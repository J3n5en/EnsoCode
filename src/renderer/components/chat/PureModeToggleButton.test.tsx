import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import { PureModeToggleButton } from './PureModeToggleButton';

const settings = { pureModeEnabled: false, pureModeKeepTurns: 5 };
let hydrated = true;
const memoryStorage = new Map<string, string>();

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => {
  const useSettingsStore = (select: (state: object) => unknown) => select(settings);
  useSettingsStore.persist = {
    hasHydrated: () => hydrated,
    onFinishHydration: (cb: () => void) => {
      hydrationListeners.add(cb);
      return () => hydrationListeners.delete(cb);
    },
  };
  useSettingsStore.getState = () => settings;
  return { useSettingsStore };
});
const hydrationListeners = new Set<() => void>();

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  settings.pureModeEnabled = false;
  settings.pureModeKeepTurns = 5;
  hydrated = true;
  hydrationListeners.clear();
  memoryStorage.clear();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memoryStorage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memoryStorage.set(key, value);
      },
      removeItem: (key: string) => {
        memoryStorage.delete(key);
      },
    },
  });
  useTurnCollapseStore.setState({
    byConversation: {},
    toolRowsByConversation: {},
    pureModeByConversation: {},
    recent: [],
  });
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = () =>
  act(async () =>
    root.render(
      createElement(
        'div',
        { 'data-enso': 'session-tabs' },
        createElement(PureModeToggleButton, { conversationId: 'c1' })
      )
    )
  );

const button = () => container.querySelector<HTMLButtonElement>('[data-enso="pure-mode-toggle"]');

describe('session-tabs 纯净模式 icon 按钮', () => {
  it('全局开关关闭时不显示按钮', async () => {
    await render();
    expect(button()).toBeNull();
  });

  it('全局开启时在 session-tabs 内渲染 icon 按钮，激活态/aria/tooltip 一致', async () => {
    settings.pureModeEnabled = true;
    await render();
    const el = button();
    expect(el).not.toBeNull();
    expect(el?.querySelector('svg')).not.toBeNull();
    expect(el?.getAttribute('aria-pressed')).toBe('true');
    expect(el?.getAttribute('aria-label')).toBe('Exit pure mode');
    expect(el?.getAttribute('title')).toBe('Exit pure mode');
    expect(el?.getAttribute('data-active')).toBe('true');
    expect(el?.className).toContain('size-6');
    expect(el?.className).toContain('rounded-md');
    expect(el?.className.split(' ')).toContain('bg-muted');
  });

  it('点击即时切换会话级覆盖，切回后按钮恢复未激活样式', async () => {
    settings.pureModeEnabled = true;
    await render();
    await act(async () => button()?.click());
    expect(useTurnCollapseStore.getState().pureModeByConversation.c1).toBe(false);
    expect(button()?.getAttribute('aria-pressed')).toBe('false');
    expect(button()?.getAttribute('aria-label')).toBe('Pure mode');
    expect(button()?.getAttribute('title')).toBe('Pure mode');
    expect(button()?.getAttribute('data-active')).toBeNull();
    expect(button()?.className.split(' ')).not.toContain('bg-muted');

    await act(async () => button()?.click());
    expect(useTurnCollapseStore.getState().pureModeByConversation.c1).toBe(true);
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
  });

  it('settings 未水合时按首帧镜像显示激活态', async () => {
    hydrated = false;
    memoryStorage.set('enso-pure-mode', JSON.stringify({ enabled: true, keepTurns: 1 }));
    await render();
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
    expect(button()?.getAttribute('aria-label')).toBe('Exit pure mode');
  });

  it('有会话覆盖时提供跟随全局的重置入口，点击后清除覆盖', async () => {
    settings.pureModeEnabled = true;
    await render();
    const reset = () => container.querySelector<HTMLButtonElement>('[data-enso="pure-mode-reset"]');
    expect(reset()).toBeNull();
    await act(async () => button()?.click());
    expect(useTurnCollapseStore.getState().pureModeByConversation.c1).toBe(false);
    expect(reset()).not.toBeNull();
    expect(reset()?.getAttribute('title')).toBe('Follow global pure mode');
    await act(async () => reset()?.click());
    expect(useTurnCollapseStore.getState().pureModeByConversation.c1).toBeUndefined();
    expect(button()?.getAttribute('aria-pressed')).toBe('true');
    expect(reset()).toBeNull();
  });
});
