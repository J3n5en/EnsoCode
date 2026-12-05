// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const activeState = vi.hoisted(() => ({
  activeId: null as string | null,
  conversations: {} as Record<string, { projectId?: string }>,
}));

vi.mock('@/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => activeState,
    subscribe: () => () => {},
  },
}));

vi.mock('@/stores/settings', () => ({
  useSettingsStore: {
    getState: () => ({ secretaryEnabled: false, projects: [] }),
  },
}));

import { MAX_CACHED_SNAPSHOT_CONVERSATIONS, useSidePanelStore } from './index';

describe('useSidePanelStore snapshotsByConversation LRU', () => {
  const writeSnapshots = vi.fn().mockResolvedValue({ ok: true });
  const readSnapshots = vi.fn();

  beforeEach(() => {
    writeSnapshots.mockClear();
    readSnapshots.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        changes: {
          writeSnapshots,
          readSnapshots,
        },
      },
    });
    activeState.activeId = null;
    useSidePanelStore.setState({ snapshotsByConversation: {} });
  });

  it('限制 snapshotsByConversation 最多保留最近 4 个会话并保护当前激活会话', () => {
    expect(MAX_CACHED_SNAPSHOT_CONVERSATIONS).toBe(4);
    activeState.activeId = 'c1';
    const store = useSidePanelStore.getState();
    store.saveSnapshots('c1', { 'a.ts': '1' });
    store.saveSnapshots('c2', { 'b.ts': '2' });
    store.saveSnapshots('c3', { 'c.ts': '3' });
    store.saveSnapshots('c4', { 'd.ts': '4' });
    store.saveSnapshots('c5', { 'e.ts': '5' });

    const keys = Object.keys(useSidePanelStore.getState().snapshotsByConversation).sort();
    // c1 是当前激活会话不能被淘汰，最旧的非激活会话 c2 被淘汰
    expect(keys).toEqual(['c1', 'c3', 'c4', 'c5']);
  });

  it('被淘汰的会话重访时通过 readSnapshots 惰性从主进程重新加载', async () => {
    readSnapshots.mockResolvedValue({ 'b.ts': 'reloaded' });
    const store = useSidePanelStore.getState();
    store.saveSnapshots('c1', { 'a.ts': '1' });
    store.saveSnapshots('c2', { 'b.ts': '2' });
    store.saveSnapshots('c3', { 'c.ts': '3' });
    store.saveSnapshots('c4', { 'd.ts': '4' });
    store.saveSnapshots('c5', { 'e.ts': '5' });

    expect('c1' in useSidePanelStore.getState().snapshotsByConversation).toBe(false);
    useSidePanelStore.getState().loadSnapshots('c1');
    await vi.waitFor(() => {
      expect(useSidePanelStore.getState().snapshotsByConversation.c1).toEqual({
        'b.ts': 'reloaded',
      });
    });
    expect(readSnapshots).toHaveBeenCalledWith({ conversationId: 'c1' });
    expect(Object.keys(useSidePanelStore.getState().snapshotsByConversation).length).toBe(4);
  });
});
