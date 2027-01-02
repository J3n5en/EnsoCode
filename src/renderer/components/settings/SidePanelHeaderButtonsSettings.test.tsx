// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetSidePanelHeaderButtonsCacheForTest,
  SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY,
} from '@/stores/settings/sidePanelHeaderButtonsStorage';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

import { type PluginViewRef, resetPluginViews, setPluginViews } from '../../plugins/viewBridge';
import { SidePanelHeaderButtonsSettings } from './SidePanelHeaderButtonsSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pluginView: PluginViewRef = {
  pluginId: 'com.example.notes',
  pluginName: 'Notes',
  id: 'board',
  title: 'Notes board',
  entry: 'views/board.html',
};
const pluginKey = 'plugin:com.example.notes:board';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => map.clear(),
  };
}

let container: HTMLDivElement;
let root: Root;

const storedPinned = () =>
  JSON.parse(localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY) ?? '{"pinned":[]}')
    .pinned as string[];

const row = (id: string) =>
  container.querySelector<HTMLElement>(`[data-header-button-row="${id}"]`);
const buttonIn = (id: string, label: string) =>
  row(id)?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`) ?? null;

const click = async (element: HTMLButtonElement | null) => {
  expect(element).not.toBeNull();
  await act(async () => element!.click());
};

beforeEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    value: createMemoryStorage(),
    configurable: true,
  });
  resetSidePanelHeaderButtonsCacheForTest();
  setPluginViews([]);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setPluginViews([]);
});

describe('SidePanelHeaderButtonsSettings', () => {
  it('默认没有 pin 按钮；pin / unpin / 上移下移会持久化', async () => {
    await act(async () => root.render(<SidePanelHeaderButtonsSettings />));
    expect(container.textContent).toContain('No header buttons pinned');
    expect(storedPinned()).toEqual([]);

    await click(buttonIn('files', 'Pin to header'));
    expect(storedPinned()).toEqual(['files']);
    expect(buttonIn('files', 'Unpin from header')?.getAttribute('aria-pressed')).toBe('true');

    await click(buttonIn('changes', 'Pin to header'));
    expect(storedPinned()).toEqual(['files', 'changes']);

    await click(buttonIn('changes', 'Move up'));
    expect(storedPinned()).toEqual(['changes', 'files']);
    expect(buttonIn('changes', 'Move up')?.disabled).toBe(true);
    expect(buttonIn('files', 'Move down')?.disabled).toBe(true);

    await click(buttonIn('files', 'Unpin from header'));
    expect(storedPinned()).toEqual(['changes']);
  });

  it('列出活跃插件视图并可 pin；已卸载插件视图从持久化配置中清掉', async () => {
    localStorage.setItem(
      SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY,
      JSON.stringify({ pinned: ['files', 'plugin:com.example.gone:view'] })
    );
    resetSidePanelHeaderButtonsCacheForTest();
    setPluginViews([pluginView]);
    await act(async () => root.render(<SidePanelHeaderButtonsSettings />));
    expect(row(pluginKey)).not.toBeNull();
    expect(row('plugin:com.example.gone:view')).toBeNull();
    expect(storedPinned()).toEqual(['files']);

    await click(buttonIn(pluginKey, 'Pin to header'));
    expect(storedPinned()).toEqual(['files', pluginKey]);
  });

  it('插件列表未就绪时不清理已 pin 插件视图，且可见项上下边界与排序仍准确', async () => {
    // 模拟 PluginUiHost 卸载或插件列表尚未到达的未就绪态
    resetPluginViews();

    localStorage.setItem(
      SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY,
      JSON.stringify({ pinned: [pluginKey, 'files', 'changes'] })
    );
    resetSidePanelHeaderButtonsCacheForTest();

    await act(async () => root.render(<SidePanelHeaderButtonsSettings />));

    // 未就绪时不得误删持久化的插件视图
    expect(storedPinned()).toEqual([pluginKey, 'files', 'changes']);
    // 可见的第一项是 files，最后一项是 changes：上移/下移禁用边界应基于可见行而非原始下标
    expect(buttonIn('files', 'Move up')?.disabled).toBe(true);
    expect(buttonIn('files', 'Move down')?.disabled).toBe(false);
    expect(buttonIn('changes', 'Move up')?.disabled).toBe(false);
    expect(buttonIn('changes', 'Move down')?.disabled).toBe(true);

    // 下移 files 应直接与可见下一项 changes 交换，且仍不误删未就绪插件视图
    await click(buttonIn('files', 'Move down'));
    expect(storedPinned()).toEqual([pluginKey, 'changes', 'files']);
    expect(buttonIn('changes', 'Move up')?.disabled).toBe(true);
    expect(buttonIn('files', 'Move down')?.disabled).toBe(true);
  });
});
