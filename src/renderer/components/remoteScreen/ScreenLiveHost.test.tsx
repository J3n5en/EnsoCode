// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('./ScreenLiveView', () => ({ ScreenLiveView: () => <div data-test="screen-live" /> }));

import { closeScreenLive, openScreenLive, useRemoteScreenStore } from '@/stores/remoteScreen';
import { ScreenLiveHost } from './ScreenLiveHost';

const api = vi.hoisted(() => ({
  openRemoteScreen: vi.fn(async () => true),
  closeRemoteScreen: vi.fn(async () => {}),
  isRemoteScreenOpen: vi.fn(async () => false),
  onRemoteScreenClosed: vi.fn((_callback: () => void) => () => {}),
}));

let root: Root | null = null;
let container: HTMLElement;
let emitClosed: () => void = () => {};

const view = () => useRemoteScreenStore.getState().view;
const find = (selector: string) => container.querySelector<HTMLElement>(selector);

async function renderHost() {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<ScreenLiveHost />));
  await act(async () => {});
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  api.openRemoteScreen.mockReset().mockResolvedValue(true);
  api.isRemoteScreenOpen.mockReset().mockResolvedValue(false);
  api.onRemoteScreenClosed.mockReset().mockImplementation((callback: () => void) => {
    emitClosed = callback;
    return () => {};
  });
  window.electronAPI = { window: api } as unknown as Window['electronAPI'];
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  closeScreenLive();
});

describe('远程控屏独立窗口与主界面', () => {
  it('开独立窗口成功时只显示占位提示，不再挂第二份画面', async () => {
    await renderHost();
    await act(async () => openScreenLive());

    expect(view()).toBe('external');
    expect(find('[data-enso="remote-screen-external"]')).not.toBeNull();
    expect(find('[data-test="screen-live"]')).toBeNull();
  });

  it('所在电脑不认识独立窗口通道时回退到内嵌视图', async () => {
    api.openRemoteScreen.mockRejectedValue(new Error("No handler registered for 'x'"));
    await renderHost();
    await act(async () => openScreenLive());

    expect(view()).toBe('expanded');
    expect(find('[data-test="screen-live"]')).not.toBeNull();
    expect(find('[data-enso="remote-screen-external"]')).toBeNull();
  });

  it('独立窗口关掉后占位收回，回到工作区', async () => {
    await renderHost();
    await act(async () => openScreenLive());
    await act(async () => emitClosed());

    expect(view()).toBe('closed');
    expect(find('[data-enso="remote-screen-external"]')).toBeNull();
  });

  it('节点层刷新时独立窗口还开着就补回占位', async () => {
    api.isRemoteScreenOpen.mockResolvedValue(true);
    await renderHost();
    await act(async () => {});

    expect(view()).toBe('external');
    expect(find('[data-enso="remote-screen-external"]')).not.toBeNull();
  });
});
