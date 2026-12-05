import type { DockviewApi } from 'dockview-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { nextMountedDockIds } from '@/components/sidepanel/mountedDockLru';

vi.mock('@/stores/sessions', () => ({
  useSessionsStore: { getState: () => ({ activeId: null, conversations: {} }) },
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: { getState: () => ({ disabledBuiltinTools: [], projects: [] }) },
}));
vi.mock('@/stores/sidePanel', () => ({
  useSidePanelStore: {
    getState: () => ({
      globalScopeOverrides: {},
      ensureOpen: vi.fn(),
      forgetConversation: vi.fn(),
    }),
  },
}));

import {
  bindSidePanelDock,
  disposeConversationResources,
  registerFilesDirty,
  shouldKeepSidePanelDock,
} from './sidePanelDock';

function fakeDock(ids: string[]): DockviewApi {
  return { panels: ids.map((id) => ({ id })) } as unknown as DockviewApi;
}

const existing = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, true]));

describe('shouldKeepSidePanelDock', () => {
  beforeEach(() => {
    vi.stubGlobal('window', {});
    for (const id of ['plugin-conv', 'dirty-conv', 'files-conv', 'term-conv']) {
      disposeConversationResources(id);
    }
  });

  it('未保存的文件和会话级插件面板留在已挂载列表里，干净的 Files 面板仍可被 LRU 卸掉', () => {
    bindSidePanelDock('plugin-conv', fakeDock(['plugin:enso.demo:board']));
    bindSidePanelDock('dirty-conv', fakeDock(['files']));
    bindSidePanelDock('files-conv', fakeDock(['files']));
    bindSidePanelDock('term-conv', fakeDock(['terminal-1']));
    const unregister = registerFilesDirty('dirty-conv', true);

    const next = nextMountedDockIds({
      mountedIds: ['files-conv', 'plugin-conv', 'dirty-conv', 'term-conv', 'c2', 'c3', 'c4'],
      activeId: 'c5',
      existingIds: existing([
        'files-conv',
        'plugin-conv',
        'dirty-conv',
        'term-conv',
        'c2',
        'c3',
        'c4',
        'c5',
      ]),
      isPinned: shouldKeepSidePanelDock,
    });

    expect(next).toEqual(['plugin-conv', 'dirty-conv', 'term-conv', 'c2', 'c3', 'c4', 'c5']);
    unregister();
    expect(shouldKeepSidePanelDock('dirty-conv')).toBe(false);
    expect(shouldKeepSidePanelDock('plugin-conv')).toBe(true);
  });
});
