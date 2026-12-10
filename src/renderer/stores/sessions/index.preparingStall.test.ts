import type { ParentHistoryTailResult, SourceAuthorityProjection } from '@shared/types/agent';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bindSessionProjection,
  installSessionGlobals,
  loadSessionModules,
  onAgentEvent,
  readParentHistoryTail,
  requestSnapshot,
  seedParent,
  sessionsModule,
  settingsModule,
} from './index.testUtils';
import { chatSurfaceBusy, chatTimelineActivity, PREPARING_STALL_MS } from './messageCache';

const PARENT_TAIL_RETRY_MS = 6_000;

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

const parent = () => sessionsModule.useSessionsStore.getState().conversations.parent;

describe('新会话 Preparing 收敛', () => {
  beforeAll(async () => {
    await loadSessionModules();
  });

  beforeEach(async () => {
    requestSnapshot.mockClear();
    readParentHistoryTail.mockReset();
    readParentHistoryTail.mockResolvedValue({ ok: true, messages: [], baseIndex: 0 });
    nextConversationId = 'parent';
    sourceProjection = {
      projects: [
        { projectId: 'project', canonicalPath: '/workspace', state: 'active', version: 1 },
      ],
      conversations: [],
    };
    sessionsModule.useSessionsStore.setState({
      conversations: {},
      order: [],
      activeId: null,
    });
    settingsModule.useSettingsStore.setState({
      projects: [{ id: 'project', name: 'Project', path: '/workspace' }],
    });
    await seedParent();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('正在看的空会话 spawn 完成（parent-ready）后 activity 归零，出现空态', async () => {
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, spawning: true },
      },
    }));
    expect(chatTimelineActivity(parent())).toBe('loading');
    onAgentEvent?.({
      type: 'parent-ready',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      sessionFile: '/tmp/parent.jsonl',
      model: { providerId: 'p', modelId: 'm' },
    });
    expect(readParentHistoryTail).toHaveBeenCalledWith('parent');
    await vi.waitFor(() => expect(chatTimelineActivity(parent())).toBeNull());
    expect(chatSurfaceBusy(parent())).toBe(false);
  });

  it('正在看的空会话被全量快照标为存活后也会补水收敛', async () => {
    onAgentEvent?.({
      type: 'snapshot',
      sessions: [
        {
          identity: { sessionId: 'parent', generation: 'g1' },
          messages: [],
          status: 'idle',
        },
      ],
    } as never);
    await vi.waitFor(() => expect(chatTimelineActivity(parent())).toBeNull());
  });

  it('尾窗读一直不回：超时后降级为空态（syncStalled），重试重新拉取', async () => {
    vi.useFakeTimers();
    readParentHistoryTail.mockImplementation(() => new Promise<ParentHistoryTailResult>(() => {}));
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true },
      },
    }));
    expect(chatTimelineActivity(parent())).toBe('loading');
    await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
    expect(parent().syncStalled).toBe(true);
    expect(chatTimelineActivity(parent())).toBeNull();
    expect(chatSurfaceBusy(parent())).toBe(false);

    readParentHistoryTail.mockReset();
    readParentHistoryTail.mockResolvedValue({ ok: true, messages: [], baseIndex: 0 });
    requestSnapshot.mockClear();
    sessionsModule.useSessionsStore.getState().retrySessionSync('parent');
    expect(parent().syncStalled).toBeUndefined();
    expect(requestSnapshot).toHaveBeenCalledWith('parent');
    expect(readParentHistoryTail).toHaveBeenCalledWith('parent');
    await vi.advanceTimersByTimeAsync(0);
    expect(chatTimelineActivity(parent())).toBeNull();
    expect(parent().syncStalled).toBeUndefined();
  });

  it('spawn 一直不回：超时降级，但生成态不受超时影响', async () => {
    vi.useFakeTimers();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, spawning: true },
      },
    }));
    await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
    expect(parent().syncStalled).toBe(true);
    expect(chatTimelineActivity(parent())).toBeNull();

    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          spawning: false,
          started: true,
          status: 'running',
          syncStalled: undefined,
        },
      },
    }));
    await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS * 3);
    expect(parent().syncStalled).toBeUndefined();
    expect(chatTimelineActivity(parent())).toBe('working');
  });

  it('超时降级后 worker 事件到达即清除降级标记', async () => {
    vi.useFakeTimers();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, spawning: true },
      },
    }));
    await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
    expect(parent().syncStalled).toBe(true);
    onAgentEvent?.({
      type: 'parent-ready',
      identity: { sessionId: 'parent', generation: 'g1' },
      seq: 1,
      sessionFile: '/tmp/parent.jsonl',
      model: { providerId: 'p', modelId: 'm' },
    });
    expect(parent().syncStalled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(chatTimelineActivity(parent())).toBeNull();
  });

  it('首次尾窗读挂住时 6 秒自动重拉并自愈，无需用户切会话或干等超时', async () => {
    vi.useFakeTimers();
    let call = 0;
    readParentHistoryTail.mockImplementation(() => {
      call += 1;
      if (call === 1) return new Promise<ParentHistoryTailResult>(() => {});
      return Promise.resolve({
        ok: true,
        messages: [{ role: 'assistant', content: [{ type: 'text', text: '恢复的正文' }] }],
        baseIndex: 0,
      });
    });
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true },
      },
    }));
    expect(readParentHistoryTail).toHaveBeenCalledTimes(1);
    expect(chatTimelineActivity(parent())).toBe('loading');

    await vi.advanceTimersByTimeAsync(6_100);
    expect(readParentHistoryTail).toHaveBeenCalledTimes(2);
    expect(parent().messages).toHaveLength(1);
    expect(parent().syncStalled).toBeUndefined();
    expect(chatTimelineActivity(parent())).toBeNull();
  });

  it('生成态但正文为空（回包在切后台时丢失）：6 秒自动重拉快照与尾窗，且不降级为空态', async () => {
    vi.useFakeTimers();
    readParentHistoryTail.mockImplementation(() => new Promise<ParentHistoryTailResult>(() => {}));
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: { ...state.conversations.parent, started: true, status: 'running' },
      },
    }));
    expect(chatTimelineActivity(parent())).toBe('working');
    requestSnapshot.mockClear();
    const tailCallsBefore = readParentHistoryTail.mock.calls.length;

    await vi.advanceTimersByTimeAsync(6_100);
    expect(requestSnapshot).toHaveBeenCalledWith('parent');
    expect(readParentHistoryTail.mock.calls.length).toBeGreaterThan(tailCallsBefore);

    await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS * 2);
    expect(parent().syncStalled).toBeUndefined();
    expect(chatTimelineActivity(parent())).toBe('working');
  });

  it('生成态已有正文时不会触发自动重拉', async () => {
    vi.useFakeTimers();
    sessionsModule.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        parent: {
          ...state.conversations.parent,
          started: true,
          status: 'running',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] } as never],
        },
      },
    }));
    requestSnapshot.mockClear();
    await vi.advanceTimersByTimeAsync(6_100);
    expect(requestSnapshot).not.toHaveBeenCalled();
  });

  /**
   * 冷开长会话：尾窗读的第一次机会错过（远程隧道切后台/断链），旧实现 20s 降级成空态后
   * 自动重拉停摆、晚到的读成功也不清 syncStalled，只能靠用户切走再切回。
   */
  describe('尾窗读挂住后仍能自愈（无需切走再切回）', () => {
    const tailMessage = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: '恢复的正文' }],
    };

    it('降级后晚到的读成功：清掉 syncStalled 并上屏正文', async () => {
      vi.useFakeTimers();
      let resolveRead: (value: ParentHistoryTailResult) => void = () => {};
      readParentHistoryTail.mockImplementation(
        () =>
          new Promise<ParentHistoryTailResult>((resolve) => {
            resolveRead = resolve;
          })
      );
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
      expect(parent().syncStalled).toBe(true);
      expect(chatTimelineActivity(parent())).toBeNull();

      // 晚到的回包：正文照常落地，降级标记必须跟着作废，否则时间线继续停在空态
      resolveRead({ ok: true, messages: [tailMessage], baseIndex: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().messages).toHaveLength(1);
      expect(parent().syncStalled).toBeUndefined();
      expect(parent().historyLoadAttempted).toBeUndefined();
      expect(chatTimelineActivity(parent())).toBeNull();
    });

    it('6 秒自动重拉重复武装，20s 降级后仍继续重拉并自愈', async () => {
      vi.useFakeTimers();
      let call = 0;
      readParentHistoryTail.mockImplementation(() => {
        call += 1;
        // 前四次都没回音（含降级那一次），第五次才回
        if (call <= 4) return new Promise<ParentHistoryTailResult>(() => {});
        return Promise.resolve({ ok: true, messages: [tailMessage], baseIndex: 0 });
      });
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      expect(readParentHistoryTail).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS + 100);
      expect(readParentHistoryTail).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS);
      expect(readParentHistoryTail).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS);
      expect(readParentHistoryTail).toHaveBeenCalledTimes(4);

      // 越过 20s：仍应继续重拉，而不是把降级当终态停在空态
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS - PARENT_TAIL_RETRY_MS * 3);
      expect(parent().syncStalled).toBe(true);
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS + 100);
      expect(readParentHistoryTail.mock.calls.length).toBeGreaterThan(4);
      expect(parent().messages).toHaveLength(1);
      expect(parent().syncStalled).toBeUndefined();
    });
  });

  /**
   * 尾窗读明确失败（ok:false / invoke reject）不是「没有历史」：旧实现把它写进
   * historyLoadAttempted，会话就变成普通空态——无文案、无重试入口、重挂载也不重读。
   */
  describe('尾窗读失败可重试，且不置永久尝试位', () => {
    const tailMessage = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: '恢复的正文' }],
    };

    it('ok:false 给出可重试降级态，重试按钮重读并恢复', async () => {
      readParentHistoryTail.mockResolvedValue({ ok: false, code: 'unavailable', error: 'boom' });
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.waitFor(() => expect(parent().historyLoadFailed).toBe(true));
      // 不置永久位：重挂载/重试都还能再读
      expect(parent().historyLoadAttempted).toBeUndefined();
      // 空态给文案 + 重新同步入口，且不锁输入
      expect(chatTimelineActivity(parent())).toBeNull();
      expect(chatSurfaceBusy(parent())).toBe(false);

      readParentHistoryTail.mockResolvedValue({
        ok: true,
        messages: [tailMessage],
        baseIndex: 0,
      });
      sessionsModule.useSessionsStore.getState().retrySessionSync('parent');
      await vi.waitFor(() => expect(parent().messages).toHaveLength(1));
      expect(parent().syncStalled).toBeUndefined();
      expect(parent().historyLoadFailed).toBeUndefined();
      expect(parent().historyLoadAttempted).toBeUndefined();
    });

    it('invoke reject 不置永久位：有答复就停重拉，切走再切回会重新发读', async () => {
      vi.useFakeTimers();
      readParentHistoryTail.mockRejectedValue(new Error('ipc down'));
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().historyLoadFailed).toBe(true);
      expect(parent().historyLoadAttempted).toBeUndefined();
      expect(chatTimelineActivity(parent())).toBeNull();
      expect(chatSurfaceBusy(parent())).toBe(false);

      // 已经有明确答复（reject）：不再无限重拉
      const attemptsAfterFailure = readParentHistoryTail.mock.calls.length;
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS * 3);
      expect(readParentHistoryTail.mock.calls.length).toBe(attemptsAfterFailure);

      // 重挂载：切走再切回要重新发读
      sessionsModule.useSessionsStore.setState({ activeId: null });
      await vi.advanceTimersByTimeAsync(0);
      readParentHistoryTail.mockReset();
      readParentHistoryTail.mockResolvedValue({
        ok: true,
        messages: [tailMessage],
        baseIndex: 0,
      });
      sessionsModule.useSessionsStore.getState().selectConversation('parent');
      await vi.advanceTimersByTimeAsync(0);
      expect(readParentHistoryTail).toHaveBeenCalledWith('parent');
      await vi.waitFor(() => expect(parent().messages).toHaveLength(1));
      expect(parent().syncStalled).toBeUndefined();
      expect(parent().historyLoadFailed).toBeUndefined();
    });
  });

  describe('评审回归：定时器收敛、竞态防护与快照自愈', () => {
    const tailMessage = {
      role: 'assistant' as const,
      content: [{ type: 'text' as const, text: '恢复的正文' }],
    };

    it('真·空历史在超时降级后晚到返回：清掉 syncStalled 并停止 6s 自动重拉', async () => {
      vi.useFakeTimers();
      let resolveRead: (value: ParentHistoryTailResult) => void = () => {};
      readParentHistoryTail.mockImplementation(
        () =>
          new Promise<ParentHistoryTailResult>((resolve) => {
            resolveRead = resolve;
          })
      );
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
      expect(parent().syncStalled).toBe(true);

      resolveRead({ ok: true, messages: [], baseIndex: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().historyLoadAttempted).toBe(true);
      expect(parent().syncStalled).toBeUndefined();
      const callsAfterEmpty = readParentHistoryTail.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(readParentHistoryTail.mock.calls.length).toBe(callsAfterEmpty);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('spawn 超时降级后没有待补水尾窗：不再空转 6s 定时器', async () => {
      vi.useFakeTimers();
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, spawning: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
      expect(parent().syncStalled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('超时降级后再明确失败：清掉旧 syncStalled，切走再切回回到 loading 而非残留 stalled', async () => {
      vi.useFakeTimers();
      let call = 0;
      readParentHistoryTail.mockImplementation(() => {
        call += 1;
        if (call <= 4) return new Promise<ParentHistoryTailResult>(() => {});
        return Promise.resolve({ ok: false, code: 'not-found', error: 'missing' });
      });
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
      expect(parent().syncStalled).toBe(true);

      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS + 100);
      expect(parent().historyLoadFailed).toBe(true);
      expect(parent().syncStalled).toBeUndefined();

      // 切走再切回：新一轮读在途时应回到 loading 态
      sessionsModule.useSessionsStore.setState({ activeId: null });
      await vi.advanceTimersByTimeAsync(0);
      readParentHistoryTail.mockImplementation(
        () => new Promise<ParentHistoryTailResult>(() => {})
      );
      sessionsModule.useSessionsStore.getState().selectConversation('parent');
      expect(parent().historyLoadFailed).toBeUndefined();
      expect(parent().syncStalled).toBeUndefined();
      expect(chatTimelineActivity(parent())).toBe('loading');
    });

    it('旧尾窗读迟到失败：不打断已在途的新一次重试，也不污染已恢复的正文', async () => {
      vi.useFakeTimers();
      const resolvers: Array<(value: ParentHistoryTailResult) => void> = [];
      readParentHistoryTail.mockImplementation(
        () =>
          new Promise<ParentHistoryTailResult>((resolve) => {
            resolvers.push(resolve);
          })
      );
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      expect(resolvers).toHaveLength(1);
      // 6s 自动重拉发出第 2 次
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS + 100);
      expect(resolvers).toHaveLength(2);

      // 第 1 次迟到返回失败：第 2 次仍在途，不应置 historyLoadFailed
      resolvers[0]({ ok: false, code: 'unavailable', error: 'stale failure' });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().historyLoadFailed).toBeUndefined();
      expect(chatTimelineActivity(parent())).toBe('loading');

      // 第 2 次成功上屏
      resolvers[1]({ ok: true, messages: [tailMessage], baseIndex: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().messages).toHaveLength(1);
      expect(parent().historyLoadFailed).toBeUndefined();

      // 已有正文时更早挂住的读迟到失败，同样不能写回 historyLoadFailed
      resolvers.length = 0;
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, messages: [] },
        },
      }));
      await vi.advanceTimersByTimeAsync(PARENT_TAIL_RETRY_MS + 100);
      expect(resolvers).toHaveLength(2);
      resolvers[1]({ ok: true, messages: [tailMessage], baseIndex: 0 });
      await vi.advanceTimersByTimeAsync(0);
      resolvers[0]({ ok: false, code: 'unavailable', error: 'too late' });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().messages).toHaveLength(1);
      expect(parent().historyLoadFailed).toBeUndefined();
    });

    it('读在途期间发生换代（sessionFile 变化）：旧代晚到成功不覆盖新代正文、不清掉新代降级', async () => {
      vi.useFakeTimers();
      let resolveOld: (value: ParentHistoryTailResult) => void = () => {};
      readParentHistoryTail.mockImplementationOnce(
        () =>
          new Promise<ParentHistoryTailResult>((resolve) => {
            resolveOld = resolve;
          })
      );
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            started: true,
            generation: 'g1',
            sessionFile: '/tmp/g1.jsonl',
          },
        },
      }));
      // 期间换代并进入新的降级态
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            generation: 'g2',
            sessionFile: '/tmp/g2.jsonl',
            syncStalled: true,
          },
        },
      }));
      resolveOld({ ok: true, messages: [tailMessage], baseIndex: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(parent().messages).toHaveLength(0);
      expect(parent().syncStalled).toBe(true);
    });

    it('worker 快照补回正文或确认空活会话时清掉降级标记，避免空态残留或冷驱逐后复活', async () => {
      vi.useFakeTimers();
      readParentHistoryTail.mockImplementation(
        () => new Promise<ParentHistoryTailResult>(() => {})
      );
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.advanceTimersByTimeAsync(PREPARING_STALL_MS + 100);
      expect(parent().syncStalled).toBe(true);

      // worker 快照补回正文：syncStalled 与 historyLoadFailed 一并清掉
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, historyLoadFailed: true },
        },
      }));
      onAgentEvent?.({
        type: 'snapshot',
        partial: true,
        sessionId: 'parent',
        sessions: [
          {
            identity: { sessionId: 'parent', generation: 'g1' },
            messages: [tailMessage],
            status: 'idle',
          },
        ],
      } as never);
      expect(parent().messages).toHaveLength(1);
      expect(parent().syncStalled).toBeUndefined();
      expect(parent().historyLoadFailed).toBeUndefined();

      // 空活快照同样证明 worker 已响应：清掉 syncStalled
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: {
            ...state.conversations.parent,
            messages: [],
            syncStalled: true,
            historyLoadAttempted: true,
          },
        },
      }));
      onAgentEvent?.({
        type: 'snapshot',
        partial: true,
        sessionId: 'parent',
        sessions: [
          {
            identity: { sessionId: 'parent', generation: 'g1' },
            messages: [],
            status: 'idle',
          },
        ],
      } as never);
      expect(parent().syncStalled).toBeUndefined();
    });

    it('手动连点「重新同步」不会并发发出两次尾窗读', async () => {
      readParentHistoryTail.mockResolvedValue({ ok: false, code: 'unavailable', error: 'boom' });
      sessionsModule.useSessionsStore.setState((state) => ({
        conversations: {
          ...state.conversations,
          parent: { ...state.conversations.parent, started: true },
        },
      }));
      await vi.waitFor(() => expect(parent().historyLoadFailed).toBe(true));

      readParentHistoryTail.mockReset();
      readParentHistoryTail.mockImplementation(
        () => new Promise<ParentHistoryTailResult>(() => {})
      );
      sessionsModule.useSessionsStore.getState().retrySessionSync('parent');
      sessionsModule.useSessionsStore.getState().retrySessionSync('parent');
      expect(readParentHistoryTail).toHaveBeenCalledTimes(1);
    });
  });
});
