import {
  DEFAULT_SIDE_PANEL_HEADER_BUTTONS,
  sidePanelPluginHeaderKey,
} from '@shared/sidePanelHeaderButtons';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  pruneSidePanelHeaderButtons,
  readSidePanelHeaderButtons,
  resetSidePanelHeaderButtonsCacheForTest,
  SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY,
  subscribeSidePanelHeaderButtons,
  updateSidePanelHeaderButtons,
  writeSidePanelHeaderButtons,
} from './sidePanelHeaderButtonsStorage';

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

const pluginKey = sidePanelPluginHeaderKey('com.example.notes', 'board');

describe('sidePanelHeaderButtonsStorage', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
    });
    resetSidePanelHeaderButtonsCacheForTest();
  });

  it('默认配置为空，损坏的本地数据回落到默认', () => {
    expect(readSidePanelHeaderButtons()).toEqual(DEFAULT_SIDE_PANEL_HEADER_BUTTONS);
    localStorage.setItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY, '{bad json');
    resetSidePanelHeaderButtonsCacheForTest();
    expect(readSidePanelHeaderButtons()).toEqual(DEFAULT_SIDE_PANEL_HEADER_BUTTONS);
  });

  it('写入时按可用插件视图 sanitize 并通知订阅者', () => {
    let notified = 0;
    const unsubscribe = subscribeSidePanelHeaderButtons(() => {
      notified += 1;
    });
    writeSidePanelHeaderButtons(
      {
        pinned: ['files', pluginKey, 'plugin:com.example.mail:inbox', 'bogus'],
      },
      new Set([pluginKey])
    );
    expect(notified).toBe(1);
    expect(readSidePanelHeaderButtons()).toEqual({ pinned: ['files', pluginKey] });
    expect(JSON.parse(localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY) ?? '{}')).toEqual(
      { pinned: ['files', pluginKey] }
    );
    unsubscribe();
  });

  it('update 按当前状态更新并持久化', () => {
    updateSidePanelHeaderButtons(() => ({ pinned: ['files'] }));
    expect(readSidePanelHeaderButtons()).toEqual({ pinned: ['files'] });
    resetSidePanelHeaderButtonsCacheForTest();
    expect(readSidePanelHeaderButtons()).toEqual({ pinned: ['files'] });
  });

  it('prune 清掉已卸载插件视图，没有变化时不重写', () => {
    writeSidePanelHeaderButtons({ pinned: ['files', pluginKey] });
    const before = localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY);
    pruneSidePanelHeaderButtons(new Set([pluginKey]));
    expect(localStorage.getItem(SIDE_PANEL_HEADER_BUTTONS_STORAGE_KEY)).toBe(before);

    pruneSidePanelHeaderButtons(new Set());
    expect(readSidePanelHeaderButtons()).toEqual({ pinned: ['files'] });
  });
});
