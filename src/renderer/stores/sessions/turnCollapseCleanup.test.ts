import type { RendererAgentEvent, SourceAuthorityProjection } from '@shared/types/agent';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTurnCollapseStore } from '@/stores/turnCollapse';
import {
  bindSessionProjection,
  btwDispose,
  dismissCoworker,
  installSessionGlobals,
  loadSessionModules,
  onAgentEvent,
  resetSessionHarness,
  sessionsModule,
} from './index.testUtils';

let sourceProjection: SourceAuthorityProjection = { projects: [], conversations: [] };
let nextConversationId = 'parent';
bindSessionProjection({
  get sourceProjection() {
    return sourceProjection;
  },
  set sourceProjection(value) {
    sourceProjection = value;
  },
  get nextConversationId() {
    return nextConversationId;
  },
  set nextConversationId(value) {
    nextConversationId = value;
  },
});
installSessionGlobals();

const buckets = (id: string) => {
  const state = useTurnCollapseStore.getState();
  const turns = state.byConversation[id];
  return {
    turns: turns
      ? Object.fromEntries(
          Object.entries(turns).map(([turnId, value]) => [turnId, value.collapsed])
        )
      : undefined,
    rows: state.toolRowsByConversation[id],
  };
};

function mark(id: string) {
  useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry', true);
  useTurnCollapseStore.getState().setToolRowCollapsed(id, 'call', true);
}

describe('会话离开投影时清掉折叠分桶', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    dismissCoworker.mockReset();
    dismissCoworker.mockResolvedValue({ ok: true });
    btwDispose.mockReset();
    btwDispose.mockResolvedValue({ ok: true });
    nextConversationId = 'parent';
    await resetSessionHarness();
    useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {}, recent: [] });
  });

  function seedCoworker(id: string, extra: Record<string, unknown> = {}) {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          generation: 'pg1',
          coworkerIds: [id],
          activeTabId: id,
        },
        [id]: {
          ...state.conversations.parent,
          id,
          parentId: 'parent',
          coworkerName: 'bob',
          coworkerIds: undefined,
          activeTabId: undefined,
          generation: undefined,
          started: true,
          spawning: false,
          ...extra,
        },
      },
    }));
  }

  let seq = 0;
  const dismissed = (id: string): RendererAgentEvent => ({
    type: 'coworker-update',
    identity: { sessionId: 'parent', generation: 'pg1' },
    seq: ++seq,
    coworker: { id, name: 'bob', status: 'dismissed', createdAt: 0 },
  });

  it('用户解雇 coworker 后清掉该会话的两类折叠记录，父会话的留下', async () => {
    const id = 'parent::cw-user';
    seedCoworker(id, { child: { mode: 'task' } });
    mark(id);
    mark('parent');
    await sessionsModule.useSessionsStore.getState().dismissCoworkerFromUI('parent', id);
    onAgentEvent?.(dismissed(id));

    const state = sessionsModule.useSessionsStore.getState();
    expect(state.conversations[id]).toBeUndefined();
    expect(buckets(id)).toEqual({ turns: undefined, rows: undefined });
    expect(buckets('parent')).toEqual({ turns: { entry: true }, rows: { call: true } });
  });

  it('coworker 模式被回收时立即清掉折叠记录', () => {
    const id = 'parent::cw-mode';
    seedCoworker(id, { child: { mode: 'coworker' } });
    mark(id);
    mark('parent');
    onAgentEvent?.(dismissed(id));

    expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeUndefined();
    expect(buckets(id)).toEqual({ turns: undefined, rows: undefined });
    expect(buckets('parent').turns).toEqual({ entry: true });
  });

  it('task 停留期间保留折叠记录，收进历史后才清', () => {
    const id = 'parent::cw-task';
    vi.useFakeTimers();
    try {
      seedCoworker(id, { child: { mode: 'task' } });
      mark(id);
      mark('parent');
      onAgentEvent?.(dismissed(id));

      expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeDefined();
      expect(buckets(id)).toEqual({
        turns: { entry: true },
        rows: { call: true },
      });
      vi.advanceTimersByTime(7_999);
      expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeDefined();
      expect(buckets(id).turns).toEqual({ entry: true });

      vi.advanceTimersByTime(1);
      expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeUndefined();
      expect(buckets(id)).toEqual({ turns: undefined, rows: undefined });
      expect(buckets('parent').rows).toEqual({ call: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('task 停留期间被复活后，到点不删会话也不清折叠记录', () => {
    const id = 'parent::cw-revived';
    vi.useFakeTimers();
    try {
      seedCoworker(id, { child: { mode: 'task' } });
      mark(id);
      onAgentEvent?.(dismissed(id));
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          [id]: {
            ...state.conversations[id],
            ended: undefined,
            historyOnly: undefined,
            started: true,
          },
        },
      }));
      vi.advanceTimersByTime(8_000);
      expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeDefined();
      expect(buckets(id)).toEqual({ turns: { entry: true }, rows: { call: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  it('死 tab 兑底删掉会话时清掉折叠记录', async () => {
    const id = 'parent::cw-dead';
    seedCoworker(id, { started: false });
    mark(id);
    mark('parent');
    dismissCoworker.mockResolvedValueOnce({ ok: false, error: 'not-found' });
    await sessionsModule.useSessionsStore.getState().dismissCoworkerFromUI('parent', id);

    expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeUndefined();
    expect(buckets(id)).toEqual({ turns: undefined, rows: undefined });
    expect(buckets('parent').turns).toEqual({ entry: true });
  });

  it('活会话 dismiss 失败时折叠记录还在', async () => {
    const id = 'parent::cw-live';
    seedCoworker(id, { started: true });
    mark(id);
    dismissCoworker.mockResolvedValueOnce({ ok: false, error: 'transient' });
    await sessionsModule.useSessionsStore.getState().dismissCoworkerFromUI('parent', id);

    expect(sessionsModule.useSessionsStore.getState().conversations[id]).toBeDefined();
    expect(buckets(id)).toEqual({ turns: { entry: true }, rows: { call: true } });
  });

  it('关掉 btw 后清掉它的折叠记录，主会话的留下', async () => {
    const parentId = sessionsModule.useSessionsStore.getState().activeId;
    if (!parentId) throw new Error('parent missing');
    sessionsModule.useSessionsStore.getState().ensureBtwConversation({
      id: 'btw-1',
      projectId: 'project',
      btwParentId: parentId,
      rolePrompt: 'aside',
    });
    mark('btw-1');
    mark(parentId);
    await sessionsModule.useSessionsStore.getState().disposeBtwConversation('btw-1');

    expect(sessionsModule.useSessionsStore.getState().conversations['btw-1']).toBeUndefined();
    expect(buckets('btw-1')).toEqual({ turns: undefined, rows: undefined });
    expect(buckets(parentId)).toEqual({ turns: { entry: true }, rows: { call: true } });
  });

  it('对普通会话调用 disposeBtw 不会清掉它的折叠记录', async () => {
    const parentId = sessionsModule.useSessionsStore.getState().activeId;
    if (!parentId) throw new Error('parent missing');
    mark(parentId);
    await sessionsModule.useSessionsStore.getState().disposeBtwConversation(parentId);

    expect(sessionsModule.useSessionsStore.getState().conversations[parentId]).toBeDefined();
    expect(buckets(parentId)).toEqual({ turns: { entry: true }, rows: { call: true } });
  });

  it('rewind-done 后清掉被截断轮次的覆盖，保留仍存在的轮次', () => {
    const id = sessionsModule.useSessionsStore.getState().activeId;
    if (!id) throw new Error('parent missing');
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        [id]: {
          ...state.conversations[id],
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          messages: [
            { role: 'user', entryId: 'entry-keep', content: [{ type: 'text', text: 'keep' }] },
            { role: 'user', entryId: 'entry-drop', content: [{ type: 'text', text: 'drop' }] },
          ],
        },
      },
    }));
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-keep', true);
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-drop', true);
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-stale', true);

    sessionsModule.useSessionsStore.getState().rewind(id, 0);
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: id, generation: 'g1' },
      seq: 1,
    });

    expect(buckets(id).turns).toEqual({ 'entry-keep': true });
  });

  it('分页加载尾窗（historyBaseIndex > 0）回退时只清被截断轮次，不误删未加载的更早轮次覆盖', () => {
    const id = sessionsModule.useSessionsStore.getState().activeId;
    if (!id) throw new Error('parent missing');
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        [id]: {
          ...state.conversations[id],
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'g1',
          historyBaseIndex: 20,
          messages: [
            { role: 'user', entryId: 'entry-keep', content: [{ type: 'text', text: 'keep' }] },
            { role: 'user', entryId: 'entry-drop', content: [{ type: 'text', text: 'drop' }] },
          ],
        },
      },
    }));
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-earlier-unloaded', true);
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-keep', true);
    useTurnCollapseStore.getState().setTurnCollapsed(id, 'entry-drop', true);

    sessionsModule.useSessionsStore.getState().rewind(id, 0);
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: id, generation: 'g1' },
      seq: 1,
    });

    expect(buckets(id).turns).toEqual({
      'entry-earlier-unloaded': true,
      'entry-keep': true,
    });
  });
});
