import {
  DUPLICATE_QUEUED_DELIVERY,
  type RendererAgentEvent,
  type SourceAuthorityProjection,
} from '@shared/types/agent';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const leaderControl = vi.hoisted(() => {
  let leader = true;
  const listeners = new Set<(next: boolean) => void>();
  return {
    get: () => leader,
    set(next: boolean) {
      leader = next;
      for (const listener of listeners) listener(next);
    },
    reset() {
      leader = true;
    },
    on(listener: (next: boolean) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
});

vi.mock('@/lib/rendererRole', () => ({
  isLeaderRenderer: () => leaderControl.get(),
  onLeaderRendererChanged: (listener: (next: boolean) => void) => leaderControl.on(listener),
}));

import {
  agentAbort,
  agentPrompt,
  agentRelease,
  agentSpawn,
  agentSteer,
  bindSessionProjection,
  installSessionGlobals,
  loadSessionModules,
  onAgentEvent,
  onConversationsPatch,
  onConversationsResync,
  readConversations,
  registerConversation,
  removeConversations,
  resetSessionHarness,
  secretaryGoalAction,
  sessionsModule,
  settingsModule,
  summarizeTitle,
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

/** Main 推来的补丁序号单调递增；跨用例共用同一个已应用序号，所以从足够大处起步 */
let remotePatchSeq = 1_000_000;
function pushRemoteQueue(id: string, queuedMessages: { id: string; text: string }[]) {
  onConversationsPatch?.({
    upserts: { [id]: { set: { queuedMessages }, unset: [] } },
    removes: [],
    seq: ++remotePatchSeq,
  });
}

describe('typed Agent child projection', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    leaderControl.reset();
    await resetSessionHarness();
  });

  it('interruptAndSendQueued aborts the running turn, then prompts once the turn settles', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          queuedMessages: [{ id: 'q1', text: 'urgent' }],
        },
      },
    }));
    agentAbort.mockClear();
    agentPrompt.mockClear();

    const pending = sessionsModule.useSessionsStore
      .getState()
      .interruptAndSendQueued('parent', 'q1');

    await vi.waitFor(() => expect(agentAbort).toHaveBeenCalledWith('parent'));
    // 轮次未收束前不投递，避免打在还在跑的轮上
    expect(agentPrompt).not.toHaveBeenCalled();

    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, status: 'idle' as const },
      },
    }));
    await pending;

    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'urgent',
      undefined,
      expect.any(String),
      expect.any(String)
    );
    const echo = sessionsModule.useSessionsStore
      .getState()
      .conversations.parent.messages.find((message) => message.optimistic);
    // 投递标识与回显一致，worker 回执 delivery-settled 才能精确收回它
    expect(echo?.deliveryId).toBe((agentPrompt.mock.calls.at(-1) as unknown[] | undefined)?.[3]);
    expect(echo?.deliveryId).toEqual(expect.any(String));
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(0);
  });

  it('interruptAndSendQueued 在空闲压缩中：中断压缩并立即投递，不留中断标记', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          compaction: 'running',
          queuedMessages: [{ id: 'q1', text: 'urgent' }],
        },
      },
    }));
    agentAbort.mockClear();
    agentPrompt.mockClear();

    await sessionsModule.useSessionsStore.getState().interruptAndSendQueued('parent', 'q1');

    expect(agentAbort).toHaveBeenCalledWith('parent');
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'urgent',
      undefined,
      expect.any(String),
      expect.any(String)
    );
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toHaveLength(0);
    expect(conversation.messages.some((message) => message.optimistic)).toBe(true);
    expect(conversation.abortRequested).not.toBe(true);
  });

  it('removeConversation releases a started idle parent so the worker drops it', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true, status: 'idle' as const },
      },
    }));
    agentRelease.mockClear();
    agentAbort.mockClear();
    removeConversations.mockClear();

    sessionsModule.useSessionsStore.getState().removeConversation('parent');

    expect(agentRelease).toHaveBeenCalledWith('parent');
    expect(agentAbort).not.toHaveBeenCalled();
    expect(removeConversations).toHaveBeenCalledWith(['parent']);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toBeUndefined();
  });

  it('新建会话立即请 Main 登记落盘形状的这一行；复用空白会话也重新登记', async () => {
    registerConversation.mockClear();
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    expect(id).toBeTruthy();
    expect(registerConversation).toHaveBeenCalledTimes(1);
    const [row] = registerConversation.mock.calls[0] as [Record<string, unknown>];
    expect(row).toMatchObject({ id, projectId: 'project', title: '' });
    expect(row.started).toBeUndefined();
    expect(row.messages).toBeUndefined();

    const again = await sessionsModule.useSessionsStore.getState().newConversation('project');
    expect(again).toBe(id);
    expect(registerConversation).toHaveBeenCalledTimes(2);
    expect(registerConversation.mock.calls[1]?.[0]).toMatchObject({ id });
  });

  it('登记失败不影响新建', async () => {
    registerConversation.mockRejectedValueOnce(new Error('remote-session-lost'));
    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    expect(id).toBeTruthy();
    expect(sessionsModule.useSessionsStore.getState().conversations[id!]).toBeDefined();
  });

  it('写回被拒后重读磁盘，补回磁盘行且保留本地新行', async () => {
    const store = sessionsModule.useSessionsStore;
    const local = store.getState().conversations.parent;
    expect(local).toBeDefined();
    readConversations.mockResolvedValueOnce({
      value: {
        state: {
          conversations: { disk: { id: 'disk', projectId: 'project', title: 'Disk' } },
          order: ['disk'],
        },
        version: 3,
      },
      seq: 0,
    });

    onConversationsResync?.();
    await vi.waitFor(() => expect(store.getState().conversations.disk).toBeDefined());

    expect(store.getState().conversations.disk).toMatchObject({ title: 'Disk', messages: [] });
    expect(store.getState().conversations.parent).toBe(local);
    expect(store.getState().order).toContain('disk');
  });

  it('enqueueMessage queues for the given conversation without touching activeId', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          queuedMessages: [],
        },
      },
      activeId: null,
    }));
    agentPrompt.mockClear();

    sessionsModule.useSessionsStore.getState().enqueueMessage('parent', 'from phone');

    const queued =
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ text: 'from phone' });
    // 入队不投递，等本轮收束后由 flushQueue 发
    expect(agentPrompt).not.toHaveBeenCalled();
  });

  it('别的界面（PWA 完整模式）排的消息在轮次收束后才到达：会话空闲就直接发出', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [],
        },
      },
    }));
    agentPrompt.mockClear();

    pushRemoteQueue('parent', [{ id: 'q-remote', text: 'from pwa' }]);

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'from pwa',
      undefined,
      expect.any(String),
      expect.any(String)
    );
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toEqual([]);
    expect(conversation.messages.some((message) => message.optimistic)).toBe(true);
  });

  it('别的界面排的消息在轮次进行中到达：仍等本轮收束再发', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          queuedMessages: [],
        },
      },
    }));
    agentPrompt.mockClear();

    pushRemoteQueue('parent', [{ id: 'q-remote', text: 'from pwa' }]);

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q-remote', text: 'from pwa' },
    ]);
  });

  it('中断后留着的排队消息：别的界面只是改字或删条，不触发投递', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [
            { id: 'q1', text: 'held' },
            { id: 'q2', text: 'also held' },
          ],
        },
      },
    }));
    agentPrompt.mockClear();

    pushRemoteQueue('parent', [{ id: 'q1', text: 'held, edited' }]);

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'held, edited' },
    ]);
  });

  it('写回被拒后重读磁盘：磁盘上别的界面新排的消息在空闲会话里补发', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [],
        },
      },
    }));
    agentPrompt.mockClear();
    readConversations.mockResolvedValueOnce({
      value: {
        state: {
          conversations: {
            parent: {
              id: 'parent',
              projectId: 'project',
              queuedMessages: [{ id: 'q-disk', text: 'from disk' }],
            },
          },
          order: ['parent'],
        },
        version: 3,
      },
      seq: 0,
    });

    onConversationsResync?.();

    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'from disk',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
  });

  it('手机端入队时会话已空闲（手机看到的运行态过期）：桌面直接发出', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [],
        },
      },
    }));
    agentPrompt.mockClear();

    sessionsModule.useSessionsStore.getState().enqueueMessage('parent', 'from phone');

    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'from phone',
      undefined,
      expect.any(String),
      expect.any(String)
    );
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual(
      []
    );
  });

  it('编辑排队消息保留图片', () => {
    const images = [{ data: 'AAAA', mimeType: 'image/png' }];
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          queuedMessages: [{ id: 'q1', text: 'before', images }],
        },
      },
    }));

    sessionsModule.useSessionsStore.getState().updateQueuedMessage('parent', 'q1', 'after');

    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'after', images },
    ]);
  });

  it('编辑后的排队消息发送时仍携带图片', async () => {
    const images = [{ data: 'AAAA', mimeType: 'image/png' }];
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [{ id: 'q1', text: 'before', images }],
        },
      },
    }));
    agentPrompt.mockClear();

    const store = sessionsModule.useSessionsStore.getState();
    store.updateQueuedMessage('parent', 'q1', 'after');
    store.sendQueuedNow('parent', 'q1');

    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'after',
        images,
        expect.any(String),
        expect.any(String)
      )
    );
  });

  it('仅图片回退事件也把图片交给输入框', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'pg1',
          messages: [{ role: 'user', entryId: 'e1', content: [{ type: 'text', text: '' }] }],
        },
      },
    }));
    sessionsModule.useSessionsStore.getState().rewind('parent', 0);
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 1,
      editorImages: [{ data: 'AAAA', mimeType: 'image/png' }],
    });

    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftImages: [{ data: 'AAAA', mimeType: 'image/png' }],
    });
  });

  it('运行中每次只 steer 队首一条排队消息', async () => {
    const steer = vi.mocked(window.electronAPI.agent.steer);
    steer.mockClear();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          queuedMessages: [
            { id: 'q1', text: 'first' },
            { id: 'q2', text: 'second' },
          ],
        },
      },
    }));

    sessionsModule.useSessionsStore.getState().steerQueued('parent');

    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(steer.mock.calls[0][1]).toBe('first');
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q2', text: 'second' },
    ]);
  });

  it('未在运行时不 steer 排队消息', () => {
    const steer = vi.mocked(window.electronAPI.agent.steer);
    steer.mockClear();
    agentPrompt.mockClear();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          queuedMessages: [{ id: 'q1', text: 'first' }],
        },
      },
    }));

    sessionsModule.useSessionsStore.getState().steerQueued('parent');

    expect(steer).not.toHaveBeenCalled();
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(1);
  });

  it('别的窗口发起的回退不把回退文本写进本窗口输入框', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, generation: 'pg1', draftText: 'mine' },
      },
    }));
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 1,
      editorText: 'theirs',
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.draftText).toBe('mine');
  });

  it('连续回退用本次内容成对替换草稿，避免文本和图片串台', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          spawning: false,
          status: 'idle' as const,
          generation: 'pg1',
          draftText: 'stale text',
          draftImages: [{ data: 'OLD', mimeType: 'image/png' }],
          messages: [
            { role: 'user', entryId: 'e1', content: [{ type: 'text', text: 'one' }] },
            { role: 'user', entryId: 'e2', content: [{ type: 'text', text: 'two' }] },
          ],
        },
      },
    }));

    sessionsModule.useSessionsStore.getState().rewind('parent', 0);
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 1,
      editorText: 'fresh text',
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: 'fresh text',
      draftImages: undefined,
    });

    sessionsModule.useSessionsStore.getState().rewind('parent', 0);
    onAgentEvent?.({
      type: 'rewind-done',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 2,
      editorImages: [{ data: 'NEW', mimeType: 'image/jpeg' }],
    });
    expect(sessionsModule.useSessionsStore.getState().conversations.parent).toMatchObject({
      draftText: undefined,
      draftImages: [{ data: 'NEW', mimeType: 'image/jpeg' }],
    });
  });

  it('压缩进行中发送消息入队，不立刻 prompt', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          compaction: 'running',
          queuedMessages: [],
        },
      },
      activeId: 'parent',
    }));
    agentPrompt.mockClear();

    const error = await sessionsModule.useSessionsStore
      .getState()
      .send('during compact', { providerId: 'p', modelId: 'm', cwd: '/workspace' });

    expect(error).toBeNull();
    expect(agentPrompt).not.toHaveBeenCalled();
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toEqual([
      expect.objectContaining({ text: 'during compact' }),
    ]);
    expect(conversation.messages.some((message) => message.optimistic)).toBe(false);
  });

  it('上下文压缩成功结束后自动投递排队消息', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          compaction: 'running',
          queuedMessages: [{ id: 'q1', text: 'after compact' }],
        },
      },
    }));
    agentPrompt.mockClear();

    onAgentEvent?.({
      type: 'compaction',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 1,
      state: 'end',
    });

    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'after compact',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(0);
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.compaction
    ).toBeUndefined();
  });

  const pendingApproval = {
    requestId: 'r1',
    tool: 'bash',
    kind: 'command' as const,
    summary: 'rm -rf build',
  };

  it('审批待定时发送：消息入队，不 prompt 进等审批的那一轮', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg1',
          pendingApprovals: [pendingApproval],
          queuedMessages: [],
        },
      },
      activeId: 'parent',
    }));
    agentPrompt.mockClear();

    const error = await sessionsModule.useSessionsStore
      .getState()
      .send('after approval', { providerId: 'p', modelId: 'm', cwd: '/workspace' });

    expect(error).toBeNull();
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      expect.objectContaining({ text: 'after approval' }),
    ]);
  });

  it('审批结束、轮次收束到空闲后才投递排队消息，且只投一次', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg1',
          pendingApprovals: [pendingApproval],
          queuedMessages: [{ id: 'q1', text: 'after approval' }],
        },
      },
    }));
    agentPrompt.mockClear();
    const identity = { sessionId: 'parent', generation: 'pg1' };

    onAgentEvent?.({ type: 'approval-resolved', identity, seq: 1, requestId: 'r1' });
    await Promise.resolve();
    expect(agentPrompt).not.toHaveBeenCalled();

    onAgentEvent?.({ type: 'status', identity, seq: 2, status: 'idle' });
    onAgentEvent?.({ type: 'turn-completed', identity, seq: 3, turnId: 't1' });
    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'after approval',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(0);
  });

  it('审批待定时「立即发送」与空输入 steer 都不越过队列插进等审批的那一轮', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg1',
          pendingApprovals: [pendingApproval],
          queuedMessages: [
            { id: 'q1', text: 'first' },
            { id: 'q2', text: 'second' },
          ],
        },
      },
    }));
    agentSteer.mockClear();
    agentPrompt.mockClear();

    const store = sessionsModule.useSessionsStore.getState();
    store.sendQueuedNow('parent', 'q1');
    store.steerQueued('parent');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(agentSteer).not.toHaveBeenCalled();
    expect(agentPrompt).not.toHaveBeenCalled();
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toEqual([
      { id: 'q1', text: 'first' },
      { id: 'q2', text: 'second' },
    ]);
    expect(conversation.messages.some((message) => message.optimistic)).toBe(false);
  });

  it('待审批时重定向：消息立即插入本轮并带上拒绝审批的标记，不进队列、不越走已排队的消息', async () => {
    const seed = (pendingApprovals: unknown[]) =>
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            status: 'running' as const,
            generation: 'pg1',
            pendingApprovals: pendingApprovals as (typeof pendingApproval)[],
            queuedMessages: [{ id: 'q1', text: 'first' }],
            messages: [],
          },
        },
      }));
    seed([pendingApproval]);
    agentSteer.mockClear();
    agentPrompt.mockClear();
    const store = sessionsModule.useSessionsStore.getState();

    expect(store.redirectApproval('parent', 'use git diff instead')).toBe(true);
    await vi.waitFor(() =>
      expect(agentSteer).toHaveBeenCalledWith(
        'parent',
        'use git diff instead',
        undefined,
        expect.any(String),
        undefined,
        true
      )
    );
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toEqual([{ id: 'q1', text: 'first' }]);
    expect(conversation.messages.at(-1)).toMatchObject({ role: 'user', optimistic: true });

    // 应用级命令与已经处理完的审批交回普通发送
    agentSteer.mockClear();
    seed([pendingApproval]);
    for (const text of ['/compact', '/plan off', '/goal ship it'])
      expect(store.redirectApproval('parent', text), text).toBe(false);
    seed([]);
    expect(store.redirectApproval('parent', 'late')).toBe(false);
    expect(agentSteer).not.toHaveBeenCalled();
    expect(agentPrompt).not.toHaveBeenCalled();
  });

  it('审批结束后的「立即发送」照旧 steer，并带走对应那条排队消息', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg1',
          pendingApprovals: [],
          queuedMessages: [
            { id: 'q1', text: 'first' },
            { id: 'q2', text: 'second' },
          ],
        },
      },
    }));
    agentSteer.mockClear();

    sessionsModule.useSessionsStore.getState().sendQueuedNow('parent', 'q1');

    await vi.waitFor(() =>
      expect(agentSteer).toHaveBeenCalledWith(
        'parent',
        'first',
        undefined,
        expect.any(String),
        'q1'
      )
    );
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q2', text: 'second' },
    ]);
  });

  it('压缩结束时已有投递在途（worker 等压完才起轮）：不再泵下一条', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          compaction: 'running',
          messages: [
            {
              role: 'user',
              content: [{ type: 'text', text: 'in flight' }],
              timestamp: 1,
              optimistic: true,
              deliveryId: 'd1',
            },
          ],
          queuedMessages: [{ id: 'q2', text: 'next' }],
        },
      },
    }));
    agentPrompt.mockClear();

    onAgentEvent?.({
      type: 'compaction',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 1,
      state: 'end',
    });
    await Promise.resolve();

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q2', text: 'next' },
    ]);
  });

  it('用户点停止：连同名下在跑的子代理一起停（插话立即发送只断当前轮，见上）', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true, status: 'running' as const },
      },
    }));
    agentAbort.mockClear();
    await sessionsModule.useSessionsStore.getState().abort('parent');
    expect(agentAbort).toHaveBeenCalledWith('parent', {
      stopSubagents: true,
      cancelReminders: true,
    });
  });

  it('运行中压缩时用户中断：压缩放弃收口不吞中断标记，被中断轮收束时也不泵队列', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg1',
          compaction: 'running',
          queuedMessages: [{ id: 'q1', text: 'keep queued' }],
        },
      },
    }));
    agentPrompt.mockClear();
    await sessionsModule.useSessionsStore.getState().abort('parent');
    const identity = { sessionId: 'parent', generation: 'pg1' };
    onAgentEvent?.({ type: 'status', identity, seq: 1, status: 'idle' });
    onAgentEvent?.({ type: 'compaction', identity, seq: 2, state: 'end', abandoned: true });
    onAgentEvent?.({ type: 'turn-completed', identity, seq: 3, turnId: 't1' });
    await Promise.resolve();

    expect(agentPrompt).not.toHaveBeenCalled();
    const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(conversation.queuedMessages).toEqual([{ id: 'q1', text: 'keep queued' }]);
    expect(conversation.abortRequested).toBe(false);
  });

  it('空闲压缩中停止：不留中断标记（无轮次收束可消费），下一轮完成照常泵队列', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          compaction: 'running',
          queuedMessages: [{ id: 'q1', text: 'later' }],
        },
      },
    }));
    agentPrompt.mockClear();
    await sessionsModule.useSessionsStore.getState().abort('parent');
    const identity = { sessionId: 'parent', generation: 'pg1' };
    onAgentEvent?.({ type: 'compaction', identity, seq: 1, state: 'end', abandoned: true });
    await Promise.resolve();
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.abortRequested).not.toBe(
      true
    );

    onAgentEvent?.({ type: 'turn-completed', identity, seq: 2, turnId: 't2' });
    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'later',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
  });

  it('别的窗口中断的轮次（turn-completed.aborted）：本窗口无中断标记也不泵队列、不续跑目标', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          queuedMessages: [{ id: 'q1', text: 'sent by other window' }],
          goal: { text: 'ship', status: 'active' as const, autoTurns: 0, noProgressRuns: 0 },
        },
      },
    }));
    agentPrompt.mockClear();

    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 2,
      turnId: 't1',
      aborted: true,
    });
    await Promise.resolve();

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'sent by other window' },
    ]);
  });

  it('轮次结束时压缩仍在排队则不投递，等压缩结束再发', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          compaction: 'queued',
          queuedMessages: [{ id: 'q1', text: 'wait for compact' }],
        },
      },
    }));
    agentPrompt.mockClear();

    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 2,
      turnId: 't1',
    });
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'wait for compact' },
    ]);

    onAgentEvent?.({
      type: 'compaction',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 3,
      state: 'end',
    });
    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'wait for compact',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
  });

  it('partial snapshot 恢复后先泵排队消息；用户中断收束前不泵', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          queuedMessages: [{ id: 'q1', text: 'after reload' }],
          abortRequested: true,
        },
      },
    }));
    agentPrompt.mockClear();
    const snapshot: RendererAgentEvent = {
      type: 'snapshot',
      partial: true,
      sessionId: 'parent',
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'pg1' },
          status: 'idle',
          messages: [],
          commands: [],
        },
      ],
    };

    onAgentEvent?.(snapshot);
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.abortRequested).toBe(
      true
    );

    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, abortRequested: false },
      },
    }));
    onAgentEvent?.(snapshot);
    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'after reload',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(0);
  });

  it('partial snapshot 恢复不在同一轮泵队列：先让 UI 有一帧显示队列，宏任务后再投递', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          queuedMessages: [{ id: 'q1', text: 'after restart' }],
        },
      },
    }));
    agentPrompt.mockClear();
    const snapshot: RendererAgentEvent = {
      type: 'snapshot',
      partial: true,
      sessionId: 'parent',
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'pg1' },
          status: 'idle',
          messages: [],
          commands: [],
        },
      ],
    };

    onAgentEvent?.(snapshot);
    // 同一轮事件处理完不泵：队列还在内存里，UI 有机会渲染一帧队列指示
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'after restart' },
    ]);

    // 宏任务后泵出：消息按序投递、队列消费干净
    await vi.waitFor(() =>
      expect(agentPrompt).toHaveBeenCalledWith(
        'parent',
        'after restart',
        undefined,
        expect.any(String),
        expect.any(String)
      )
    );
    expect(
      sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages
    ).toHaveLength(0);
  });

  it('partial snapshot 延迟泵期间用户中断/会话离开空闲：不再泵', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          queuedMessages: [{ id: 'q1', text: 'after restart' }],
        },
      },
    }));
    agentPrompt.mockClear();
    const snapshot: RendererAgentEvent = {
      type: 'snapshot',
      partial: true,
      sessionId: 'parent',
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'pg1' },
          status: 'idle',
          messages: [],
          commands: [],
        },
      ],
    };

    onAgentEvent?.(snapshot);
    // 延迟泵还没跑，用户在间隙里中断（abortRequested 置上）
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, abortRequested: true },
      },
    }));
    // 等过若干个宏任务：延迟泵不应再投
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'after restart' },
    ]);
  });

  describe('goal 续跑的无进展判定', () => {
    function seedGoal() {
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            status: 'idle' as const,
            generation: 'pg1',
            messages: [],
            lastTurnDigest: undefined,
            // digest 会顺带触发滚动标题总结并留下在飞基准，污染后续标题用例
            titleLocked: true,
            goal: {
              text: 'ship it',
              status: 'active' as const,
              autoTurns: 0,
              noProgressRuns: 2,
              lastOutput: 'old',
            },
          },
        },
      }));
      agentPrompt.mockClear();
    }

    it('正文被冷清空时回退到本轮 digest，不误判无进展', async () => {
      seedGoal();
      onAgentEvent?.({
        type: 'turn-completed',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 2,
        turnId: 't1',
        digest: {
          firstUserText: 'ship it',
          userText: 'ship it',
          assistantText: 'Refactored  the parser',
        },
      });
      await vi.waitFor(() =>
        expect(agentPrompt).toHaveBeenCalledWith(
          'parent',
          expect.stringContaining('<goal-continuation>'),
          undefined,
          expect.any(String)
        )
      );
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.goal).toMatchObject({
        status: 'active',
        autoTurns: 1,
        noProgressRuns: 0,
        lastOutput: 'refactored the parser',
      });
    });

    it('正文与 digest 都为空才计无进展，第三次暂停', () => {
      seedGoal();
      onAgentEvent?.({
        type: 'turn-completed',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 2,
        turnId: 't1',
      });
      expect(agentPrompt).not.toHaveBeenCalled();
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.goal).toMatchObject({
        status: 'paused',
        noProgressRuns: 3,
      });
    });

    it('这一轮挂着自定提醒：不续跑、不计无进展，目标保持 active；下一轮收束照常续跑', async () => {
      seedGoal();
      const digest = { firstUserText: 'ship it', userText: 'ship it', assistantText: 'wait CI' };
      onAgentEvent?.({
        type: 'turn-completed',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 2,
        turnId: 't1',
        digest,
        awaitingReminder: true,
      });
      expect(agentPrompt).not.toHaveBeenCalled();
      expect(sessionsModule.useSessionsStore.getState().conversations.parent.goal).toMatchObject({
        status: 'active',
        autoTurns: 0,
        noProgressRuns: 2,
      });
      onAgentEvent?.({
        type: 'turn-completed',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 3,
        turnId: 't2',
        digest: { ...digest, assistantText: 'CI passed' },
      });
      await vi.waitFor(() =>
        expect(agentPrompt).toHaveBeenCalledWith(
          'parent',
          expect.stringContaining('<goal-continuation>'),
          undefined,
          expect.any(String)
        )
      );
    });

    describe('用户取消提醒时 Goal 的状态', () => {
      const cancelIpc = vi.fn(async () => ({ ok: true }));

      async function seedWaiting(reminderIds: string[], awaiting = true) {
        seedGoal();
        (
          window.electronAPI.agent as unknown as { cancelReminders: typeof cancelIpc }
        ).cancelReminders = cancelIpc;
        cancelIpc.mockClear();
        const { useSessionRemindersStore } = await import('@/stores/sessionReminders');
        useSessionRemindersStore.getState().replace(
          'parent',
          reminderIds.map((id, index) => ({ id, dueAt: Date.now() + (index + 1) * 60_000 }))
        );
        onAgentEvent?.({
          type: 'turn-completed',
          identity: { sessionId: 'parent', generation: 'pg1' },
          seq: 2,
          turnId: 't1',
          digest: { firstUserText: 'ship it', userText: 'ship it', assistantText: 'wait CI' },
          ...(awaiting ? { awaitingReminder: true as const } : {}),
        });
        agentPrompt.mockClear();
      }

      const goal = () => sessionsModule.useSessionsStore.getState().conversations.parent.goal;

      it('Goal 正在等的唯一一条提醒被取消：暂停 Goal，不续跑', async () => {
        await seedWaiting(['r00000001']);
        sessionsModule.useSessionsStore.getState().cancelReminders('parent', 'r00000001');
        expect(cancelIpc).toHaveBeenCalledWith('parent', 'r00000001');
        expect(goal()).toMatchObject({ status: 'paused' });
        expect(agentPrompt).not.toHaveBeenCalled();
      });

      it('一次取消全部提醒：同样暂停 Goal', async () => {
        await seedWaiting(['r00000001', 'r00000002']);
        sessionsModule.useSessionsStore.getState().cancelReminders('parent');
        expect(cancelIpc).toHaveBeenCalledWith('parent', undefined);
        expect(goal()).toMatchObject({ status: 'paused' });
      });

      it('还有别的提醒在等：Goal 保持 active', async () => {
        await seedWaiting(['r00000001', 'r00000002']);
        sessionsModule.useSessionsStore.getState().cancelReminders('parent', 'r00000001');
        expect(cancelIpc).toHaveBeenCalledWith('parent', 'r00000001');
        expect(goal()).toMatchObject({ status: 'active' });
      });

      it('Goal 没在等提醒（上一轮收束时没挂提醒）：不改 Goal 状态', async () => {
        await seedWaiting(['r00000001'], false);
        sessionsModule.useSessionsStore.getState().cancelReminders('parent', 'r00000001');
        expect(cancelIpc).toHaveBeenCalledWith('parent', 'r00000001');
        expect(goal()?.status).not.toBe('paused');
      });
    });
  });

  describe('放弃排队压缩：清进度但不重钉锚点', () => {
    function seedCompaction(over: Record<string, unknown> = {}) {
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            id: 'parent',
            started: true,
            status: 'idle' as const,
            generation: 'pg1',
            compaction: 'queued' as const,
            compactionNoticeAt: 3,
            compactionError: undefined,
            messages: [
              { role: 'user', content: [{ type: 'text', text: 'm0' }] },
              { role: 'assistant', content: [{ type: 'text', text: 'm1' }] },
              { role: 'user', content: [{ type: 'text', text: 'm2' }] },
              { role: 'assistant', content: [{ type: 'text', text: 'm3' }] },
              { role: 'user', content: [{ type: 'text', text: 'm4' }] },
            ],
            ...over,
          },
        },
      }));
    }

    it('abandoned end 清掉 compaction 进度，但不更新 compactionNoticeAt，也不产生 compactionError', () => {
      seedCompaction();
      onAgentEvent?.({
        type: 'compaction',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 1,
        state: 'end',
        abandoned: true,
      } as RendererAgentEvent);
      const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
      expect(conversation.compaction).toBeUndefined();
      expect(conversation.compactionNoticeAt).toBe(3);
      expect(conversation.compactionError).toBeUndefined();
    });

    it('对照：普通 end 仍会更新锚点到 messages.length', () => {
      seedCompaction({ compaction: 'running' });
      onAgentEvent?.({
        type: 'compaction',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 1,
        state: 'end',
      });
      const conversation = sessionsModule.useSessionsStore.getState().conversations.parent;
      expect(conversation.compaction).toBeUndefined();
      expect(conversation.compactionNoticeAt).toBe(5);
    });

    it('只持有尾窗时锚点取绝对下标，与时间线行 key 同口径', () => {
      seedCompaction({ compaction: 'running', historyBaseIndex: 100 });
      onAgentEvent?.({
        type: 'compaction',
        identity: { sessionId: 'parent', generation: 'pg1' },
        seq: 1,
        state: 'end',
      });
      expect(
        sessionsModule.useSessionsStore.getState().conversations.parent.compactionNoticeAt
      ).toBe(105);
    });
  });

  it('发送首条带「从这里继续:」和 chat 引用块的消息时，暂存标题跳过引导词且总结源被清洗', async () => {
    const raw = [
      '从这里继续:',
      '[Referenced past chat "@旧会话" — transcript file: C:\\Users\\user\\s.jsonl (pi session jsonl; read it if relevant)]',
      '',
      '但是你说的这个都是针对性修改了吧，通用性会受影响吗？',
    ].join('\n');

    settingsModule.useSettingsStore.setState({ titleSummaryEnabled: true });
    summarizeTitle.mockClear();

    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    expect(id).toBeTruthy();

    await sessionsModule.useSessionsStore
      .getState()
      .send(raw, { providerId: 'provider-1', modelId: 'model-1', cwd: '/project' });

    const conv = sessionsModule.useSessionsStore.getState().conversations[id!];
    // 暂存标题跳过「从这里继续:」，直接提取首条正文
    expect(conv.title).toBe('但是你说的这个都是针对性修改了吧，通用性会受影响吗？');

    // 送给 summarizeTitle 的文本清洗掉内部标签和引导行
    expect(summarizeTitle).toHaveBeenCalledWith(
      id,
      { kind: 'initial', text: '但是你说的这个都是针对性修改了吧，通用性会受影响吗？' },
      { providerId: 'provider-1', modelId: 'model-1' }
    );

    // title-generated 事件到达时，会话标题成功更新
    onAgentEvent?.({
      type: 'title-generated',
      conversationId: id!,
      title: '配置层通用性评估',
    });
    expect(sessionsModule.useSessionsStore.getState().conversations[id!].title).toBe(
      '配置层通用性评估'
    );
  });

  it('parent-ready 抢在 spawn IPC 返回之前写入 sessionFile 时，首条消息的标题总结仍然发起', async () => {
    settingsModule.useSettingsStore.setState({ titleSummaryEnabled: true });
    summarizeTitle.mockClear();

    const id = await sessionsModule.useSessionsStore.getState().newConversation('project');
    expect(id).toBeTruthy();

    // 真机时序：worker 的 parent-ready（带 sessionFile）在 spawn() promise resolve 之前就到达 renderer
    const spawn = (
      window as unknown as { electronAPI: { agent: { spawn: ReturnType<typeof vi.fn> } } }
    ).electronAPI.agent.spawn;
    spawn.mockImplementationOnce(async () => {
      onAgentEvent?.({
        type: 'parent-ready',
        identity: { sessionId: id!, generation: 'g1' },
        seq: 1,
        sessionFile: '/tmp/fresh-session.jsonl',
        model: { providerId: 'provider-1', modelId: 'model-1' },
      });
      return { ok: true };
    });

    await sessionsModule.useSessionsStore.getState().send('帮我看看这个竞态问题', {
      providerId: 'provider-1',
      modelId: 'model-1',
      cwd: '/project',
    });

    expect(sessionsModule.useSessionsStore.getState().conversations[id!].sessionFile).toBe(
      '/tmp/fresh-session.jsonl'
    );
    expect(summarizeTitle).toHaveBeenCalledWith(
      id,
      { kind: 'initial', text: '帮我看看这个竞态问题' },
      { providerId: 'provider-1', modelId: 'model-1' }
    );
  });
});

describe('IPC invoke 被拒时按失败分支收尾', () => {
  const target = { providerId: 'p1', modelId: 'm1', cwd: '/workspace' };

  function enableRewindResumeModel() {
    settingsModule.useSettingsStore.setState({
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
      providers: [
        {
          id: 'p1',
          name: 'p1',
          api: 'openai-completions',
          apiKey: 'k',
          baseUrl: 'https://example.test/v1',
          enabled: true,
          models: [{ id: 'm1' }],
        },
      ],
      defaultModel: { providerId: 'p1', modelId: 'm1' },
    });
  }

  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    leaderControl.reset();
    await resetSessionHarness();
  });

  // Main 目前都返回结构化结果；一旦 invoke 本身被拒，不收尾的话乐观气泡永久残留
  it('prompt 被拒：收回乐观气泡、原文退回输入框并报错', async () => {
    const store = sessionsModule.useSessionsStore;
    store.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true, status: 'idle' as const },
      },
    }));
    agentPrompt.mockRejectedValueOnce(new Error('ipc closed'));
    const before = store.getState().conversations.parent.messages.length;
    const error = await store
      .getState()
      .send('hello', target, undefined, 'parent')
      .catch((thrown: unknown) => thrown);
    const after = store.getState().conversations.parent;
    expect(after.messages).toHaveLength(before);
    expect(after.draftText).toBe('hello');
    expect(after).toMatchObject({ started: false, status: 'failed', error: 'ipc closed' });
    expect(error).toBe('ipc closed');
  });

  it('首条消息 spawn 被拒：收回乐观气泡、清 spawning、原文退回输入框', async () => {
    const store = sessionsModule.useSessionsStore;
    agentSpawn.mockRejectedValueOnce(new Error('ipc closed'));
    const error = await store
      .getState()
      .send('hello', target, undefined, 'parent')
      .catch((thrown: unknown) => thrown);
    const after = store.getState().conversations.parent;
    expect(after.messages).toHaveLength(0);
    expect(after.spawning).toBe(false);
    expect(after.draftText).toBe('hello');
    expect(after).toMatchObject({ status: 'failed', error: 'ipc closed' });
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(error).toBe('ipc closed');
  });

  it('resume 的 spawn 被拒：清 spawning 并标失败，之后可再次恢复', async () => {
    enableRewindResumeModel();
    const store = sessionsModule.useSessionsStore;
    store.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: false,
          spawning: false,
          status: 'idle' as const,
          sessionFile: '/tmp/cold.jsonl',
          lastProviderId: 'p1',
          lastModelId: 'm1',
        },
      },
    }));
    agentSpawn.mockRejectedValueOnce(new Error('ipc closed'));
    await store
      .getState()
      .resumeConversation('parent')
      .catch(() => undefined);
    expect(store.getState().conversations.parent).toMatchObject({
      spawning: false,
      started: false,
      status: 'failed',
      error: 'ipc closed',
    });
    await store.getState().resumeConversation('parent');
    expect(agentSpawn).toHaveBeenCalledTimes(2);
    expect(store.getState().conversations.parent.started).toBe(true);
  });
});

describe('Main 驱动的派出会话', () => {
  function seedMainDriven(over: Record<string, unknown> = {}) {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          generation: 'pg1',
          driver: 'main' as const,
          queuedMessages: [{ id: 'q1', text: 'queued by user' }],
          goal: { text: 'ship', status: 'active' as const, autoTurns: 0, noProgressRuns: 0 },
          ...over,
        },
      },
    }));
    agentPrompt.mockClear();
  }

  it('轮次结束既不泵队列也不续跑目标', async () => {
    seedMainDriven();
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg1' },
      seq: 2,
      turnId: 't1',
      digest: { firstUserText: '', userText: '', assistantText: 'done' },
    });
    await Promise.resolve();

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'queued by user' },
    ]);
  });

  it('改目标交给 Main，本地不发 kickoff', () => {
    seedMainDriven({ queuedMessages: [] });
    const store = sessionsModule.useSessionsStore.getState();
    store.setGoal('parent', 'fix the build');
    store.pauseGoal('parent');
    store.resumeGoal('parent');
    store.clearGoal('parent');

    expect(secretaryGoalAction.mock.calls.map((call) => call[0])).toEqual([
      { conversationId: 'parent', action: 'set', text: 'fix the build' },
      { conversationId: 'parent', action: 'pause' },
      { conversationId: 'parent', action: 'resume' },
      { conversationId: 'parent', action: 'clear' },
    ]);
    expect(agentPrompt).not.toHaveBeenCalled();
  });
});

describe('静默收口的未读', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    leaderControl.reset();
    await resetSessionHarness();
  });

  it('后台会话静默收口的一轮不亮未读，之前没看的回复照旧亮着', () => {
    const identity = { sessionId: 'parent', generation: 'pg-leader' };
    const finish = (prevUnread: boolean, silent: boolean) => {
      sessionsModule.useSessionsStore.setState((state) => ({
        activeId: null,
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            status: 'running' as const,
            generation: 'pg-leader',
            unread: prevUnread,
            lastSeq: 0,
          },
        },
      }));
      onAgentEvent?.({
        type: 'status',
        identity,
        seq: 1,
        status: 'idle',
        ...(silent ? { silent: true as const } : {}),
      });
      return sessionsModule.useSessionsStore.getState().conversations.parent.unread;
    };
    expect(finish(false, true)).toBe(false);
    expect(finish(true, true)).toBe(true);
    expect(finish(false, false)).toBe(true);
  });
});

describe('leader 切换时补泵错过的排队消息', () => {
  beforeEach(async () => {
    leaderControl.reset();
    await resetSessionHarness();
  });

  function seedRunningWithQueue(queued: { id: string; text: string }[]) {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg-leader',
          queuedMessages: queued,
        },
      },
    }));
    agentPrompt.mockClear();
  }

  it('非 leader 期间收到正常 turn-completed，升为 leader 时补发排队消息', () => {
    seedRunningWithQueue([{ id: 'q-missed', text: 'send after promote' }]);
    leaderControl.set(false);

    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 2,
      turnId: 't1',
    });
    expect(agentPrompt).not.toHaveBeenCalled();

    leaderControl.set(true);

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'send after promote',
      undefined,
      expect.any(String),
      expect.any(String)
    );
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual(
      []
    );
  });

  it('非 leader 期间轮次被中断（aborted: true），升为 leader 时不误发保留的队列', () => {
    seedRunningWithQueue([{ id: 'q-aborted', text: 'keep held' }]);
    leaderControl.set(false);

    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 2,
      turnId: 't1',
      aborted: true,
    });

    leaderControl.set(true);

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q-aborted', text: 'keep held' },
    ]);
  });

  it('非 leader 期间压缩完成，升为 leader 时补发排队消息', () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'idle' as const,
          compaction: 'running',
          generation: 'pg-leader',
          queuedMessages: [{ id: 'q-compact', text: 'after compact' }],
        },
      },
    }));
    agentPrompt.mockClear();
    leaderControl.set(false);

    onAgentEvent?.({
      type: 'compaction',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 1,
      state: 'end',
    });
    expect(agentPrompt).not.toHaveBeenCalled();

    leaderControl.set(true);

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'after compact',
      undefined,
      expect.any(String),
      expect.any(String)
    );
  });

  it('非 leader 期间错过收束后又起新轮并被中断，升为 leader 时不再误发', () => {
    seedRunningWithQueue([{ id: 'q-held', text: 'do not auto send' }]);
    leaderControl.set(false);

    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 2,
      turnId: 't1',
    });
    // 下一轮跑起后被用户中断
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 3,
      status: 'running',
    });
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 4,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 5,
      turnId: 't2',
      aborted: true,
    });

    leaderControl.set(true);

    expect(agentPrompt).not.toHaveBeenCalled();
  });

  it('上一个驱动方已投过 q1（写回没跟上）：升为 leader 补泵被 Main 判重拒收，丢掉回显接着投 q2', async () => {
    seedRunningWithQueue([
      { id: 'q1', text: 'delivered elsewhere' },
      { id: 'q2', text: 'next one' },
    ]);
    agentPrompt.mockImplementationOnce(async () => ({
      ok: false,
      error: DUPLICATE_QUEUED_DELIVERY,
    }));
    leaderControl.set(false);
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-leader' },
      seq: 2,
      turnId: 't1',
    });

    leaderControl.set(true);
    await vi.waitFor(() => expect(agentPrompt).toHaveBeenCalledTimes(2));

    expect((agentPrompt.mock.calls as unknown[][]).map((call) => [call[1], call[4]])).toEqual([
      ['delivered elsewhere', 'q1'],
      ['next one', 'q2'],
    ]);
    const parent = sessionsModule.useSessionsStore.getState().conversations.parent;
    expect(parent.queuedMessages).toEqual([]);
    expect(parent.status).not.toBe('failed');
    expect(parent.error).toBeUndefined();
    const echoed = parent.messages
      .filter((message) => message.role === 'user' && message.optimistic)
      .map((message) => message.content.map((part) => ('text' in part ? part.text : '')).join(''));
    expect(echoed).toEqual(['next one']);
  });
});

describe('编辑中的排队消息（held）', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    leaderControl.reset();
    await resetSessionHarness();
  });

  function seedEditQueue(queued: { id: string; text: string; held?: boolean }[]) {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running' as const,
          generation: 'pg-edit',
          queuedMessages: queued,
        },
      },
    }));
    // 本轮起跑：清掉上一个用例留下的中断标记
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 0,
      status: 'running',
    });
    agentPrompt.mockClear();
  }
  const promptedTexts = () => (agentPrompt.mock.calls as unknown[][]).map((call) => call[1]);

  it('A 收束时跳过正在编辑的队首，不消费其旧文本', () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 2,
      turnId: 't1',
    });

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'B old', held: true },
    ]);
  });

  it('队首编辑中时跳过它执行后面可执行的排队消息', () => {
    seedEditQueue([
      { id: 'q1', text: 'B old', held: true },
      { id: 'q2', text: 'C' },
    ]);
    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 2,
      turnId: 't1',
    });

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(agentPrompt.mock.calls[0].slice(1, 5)).toEqual([
      'C',
      undefined,
      expect.any(String),
      'q2',
    ]);
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'B old', held: true },
    ]);
  });

  it('编辑中保存新文本：解除 held，会话空闲时按新内容执行', async () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, status: 'idle' as const },
      },
    }));

    sessionsModule.useSessionsStore.getState().updateQueuedMessage('parent', 'q1', 'B new');

    await vi.waitFor(() => expect(agentPrompt).toHaveBeenCalledTimes(1));
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'B new',
      undefined,
      expect.any(String),
      'q1'
    );
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual(
      []
    );
  });

  it('编辑中取消：原文不变、解除 held，轮次收束后按原文执行', async () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);

    sessionsModule.useSessionsStore.getState().releaseQueuedMessage('parent', 'q1');

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'B old' },
    ]);

    onAgentEvent?.({
      type: 'status',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 1,
      status: 'idle',
    });
    onAgentEvent?.({
      type: 'turn-completed',
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq: 2,
      turnId: 't1',
    });
    await vi.waitFor(() => expect(agentPrompt).toHaveBeenCalledTimes(1));
    expect(agentPrompt).toHaveBeenCalledWith(
      'parent',
      'B old',
      undefined,
      expect.any(String),
      'q1'
    );
  });

  it('编辑中删除 held 项：正常移除且不触发投递', () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, status: 'idle' as const },
      },
    }));

    sessionsModule.useSessionsStore.getState().removeQueuedMessage('parent', 'q1');

    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual(
      []
    );
    expect(agentPrompt).not.toHaveBeenCalled();
  });

  it('运行中 steer 队列跳过编辑中的消息', async () => {
    seedEditQueue([
      { id: 'q1', text: 'B old', held: true },
      { id: 'q2', text: 'C' },
    ]);
    const steer = vi.mocked(window.electronAPI.agent.steer);
    steer.mockClear();

    sessionsModule.useSessionsStore.getState().steerQueued('parent');

    await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
    expect(steer.mock.calls[0][1]).toBe('C');
    expect(steer.mock.calls[0][4]).toBe('q2');
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'B old', held: true },
    ]);
  });

  it('编辑中的消息不能被立即发送绕过 held 执行旧文本', () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, status: 'idle' as const },
      },
    }));

    sessionsModule.useSessionsStore.getState().sendQueuedNow('parent', 'q1');

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages).toEqual([
      { id: 'q1', text: 'B old', held: true },
    ]);
  });

  const editEvent = (seq: number, extra: Record<string, unknown>) =>
    onAgentEvent?.({
      identity: { sessionId: 'parent', generation: 'pg-edit' },
      seq,
      ...extra,
    } as unknown as RendererAgentEvent);
  const parentQueue = () =>
    sessionsModule.useSessionsStore.getState().conversations.parent.queuedMessages;
  const patchParent = (extra: Record<string, unknown>) =>
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, ...extra },
      },
    }));
  function abortTurn() {
    editEvent(1, { type: 'status', status: 'idle' });
    editEvent(2, { type: 'turn-completed', turnId: 't1', aborted: true });
  }

  it('中断后留着的排队消息：取消或保存编辑都不自动发出，之后新排的消息照常带动队列', () => {
    seedEditQueue([{ id: 'q1', text: 'B old' }]);
    abortTurn();
    const store = sessionsModule.useSessionsStore.getState();

    store.holdQueuedMessage('parent', 'q1');
    store.releaseQueuedMessage('parent', 'q1');
    expect(agentPrompt).not.toHaveBeenCalled();

    store.holdQueuedMessage('parent', 'q1');
    store.updateQueuedMessage('parent', 'q1', 'B new');
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(parentQueue()).toEqual([{ id: 'q1', text: 'B new' }]);

    store.enqueueMessage('parent', 'C');
    expect(promptedTexts()).toEqual(['B new']);
  });

  it('中断后留着的排队消息：别的界面结束编辑写回来，也不自动发出', () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    abortTurn();

    pushRemoteQueue('parent', [{ id: 'q1', text: 'B new' }]);

    expect(agentPrompt).not.toHaveBeenCalled();
    expect(parentQueue()).toEqual([{ id: 'q1', text: 'B new' }]);
  });

  it('别的界面结束编辑写回来：轮次早已正常收束的空闲会话补发新内容', () => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    editEvent(1, { type: 'status', status: 'idle' });
    editEvent(2, { type: 'turn-completed', turnId: 't1' });
    expect(agentPrompt).not.toHaveBeenCalled();

    pushRemoteQueue('parent', [{ id: 'q1', text: 'B new' }]);

    expect(promptedTexts()).toEqual(['B new']);
  });

  it('打断并发送等待收束期间改了这条：保存的发新内容，还在编辑的不发旧文本', async () => {
    seedEditQueue([{ id: 'q1', text: 'B old' }]);
    const store = sessionsModule.useSessionsStore.getState();
    const saved = store.interruptAndSendQueued('parent', 'q1');
    store.holdQueuedMessage('parent', 'q1');
    store.updateQueuedMessage('parent', 'q1', 'B new');
    patchParent({ status: 'idle' });
    await saved;
    expect(promptedTexts()).toEqual(['B new']);

    seedEditQueue([{ id: 'q1', text: 'B old' }]);
    const editing = store.interruptAndSendQueued('parent', 'q1');
    store.holdQueuedMessage('parent', 'q1');
    patchParent({ status: 'idle' });
    await editing;
    expect(agentPrompt).not.toHaveBeenCalled();
    expect(parentQueue()).toEqual([{ id: 'q1', text: 'B old', held: true }]);
  });

  it('后一条刚投出、轮次还没起来时结束编辑：不并发投第二条，等那一轮收束', () => {
    seedEditQueue([
      { id: 'q1', text: 'B old', held: true },
      { id: 'q2', text: 'C' },
    ]);
    editEvent(1, { type: 'status', status: 'idle' });
    editEvent(2, { type: 'turn-completed', turnId: 't1' });
    expect(promptedTexts()).toEqual(['C']);

    sessionsModule.useSessionsStore.getState().updateQueuedMessage('parent', 'q1', 'B new');

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(parentQueue()).toEqual([{ id: 'q1', text: 'B new' }]);

    editEvent(3, { type: 'status', status: 'running' });
    editEvent(4, { type: 'status', status: 'idle' });
    editEvent(5, { type: 'turn-completed', turnId: 't2' });
    expect(promptedTexts()).toEqual(['C', 'B new']);
  });

  it.each([
    [
      '本窗口删除',
      () => sessionsModule.useSessionsStore.getState().removeQueuedMessage('parent', 'q1'),
    ],
    [
      '本窗口撤回',
      () =>
        sessionsModule.useSessionsStore
          .getState()
          .withdrawMessage('parent', { kind: 'queue', id: 'q1' }),
    ],
    ['别的界面删除', () => pushRemoteQueue('parent', [])],
  ])('编辑中的消息挡住了目标续跑，%s后目标接着跑', (_label, remove) => {
    seedEditQueue([{ id: 'q1', text: 'B old', held: true }]);
    patchParent({
      goal: { text: 'ship it', status: 'active', autoTurns: 0, noProgressRuns: 0 },
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'step' }], timestamp: 1 }],
    });
    editEvent(1, { type: 'status', status: 'idle' });
    editEvent(2, { type: 'turn-completed', turnId: 't1' });
    expect(agentPrompt).not.toHaveBeenCalled();

    remove();

    expect(agentPrompt).toHaveBeenCalledTimes(1);
    expect(promptedTexts()[0]).toContain('<goal-continuation>');
  });
});
