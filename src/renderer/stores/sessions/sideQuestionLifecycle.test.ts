import { SIDE_QUESTION_FORK_HEADER } from '@shared/btw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  btwSpawn,
  btwDispose,
  agentFork,
  agentRelease,
  removeConversations,
  createConversation,
  worktreeGet,
  eventListeners,
} = vi.hoisted(() => ({
  btwSpawn: vi.fn(async () => ({ ok: true as const })),
  btwDispose: vi.fn(async (): Promise<{ ok: boolean; error?: string }> => ({ ok: true })),
  agentFork: vi.fn(
    async (_sourceId: string, _targetId: string): Promise<{ ok: boolean; error?: string }> => ({
      ok: true,
    })
  ),
  agentRelease: vi.fn(async () => ({ ok: true as const })),
  removeConversations: vi.fn(async () => true),
  createConversation: vi.fn(async (req: { projectId: string; forkedFrom?: unknown }) => ({
    accepted: true as const,
    value: {
      conversationId: '44444444-4444-4444-8444-444444444444',
      projectId: req.projectId,
      kind: 'root' as const,
      lifecycle: 'draft' as const,
      version: 1,
      ...(req.forkedFrom ? { forkedFrom: req.forkedFrom } : {}),
    },
  })),
  worktreeGet: vi.fn(async () => null),
  eventListeners: [] as Array<(event: unknown) => void>,
}));

vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', {
  documentElement: {
    dataset: {},
    lang: 'en',
    classList: { toggle: vi.fn() },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
  },
});
vi.stubGlobal('window', {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  matchMedia: () => ({ matches: false, addEventListener: vi.fn() }),
  electronAPI: {
    settings: {
      read: vi.fn(async () => null),
      writeKey: vi.fn(async () => true),
      onChanged: vi.fn(),
      removeConversations,
    },
    capabilities: { onAsk: vi.fn(() => vi.fn()), respond: vi.fn(async () => ({ ok: true })) },
    btw: {
      spawn: btwSpawn,
      dispose: btwDispose,
    },
    worktree: {
      get: worktreeGet,
    },
    agent: {
      onFocusSession: vi.fn(),
      onEvent: vi.fn((cb: (event: unknown) => void) => {
        eventListeners.push(cb);
        return () => {};
      }),
      requestSnapshot: vi.fn(async () => ({ ok: true })),
      spawn: vi.fn(async () => ({ ok: true })),
      prompt: vi.fn(async () => ({ ok: true })),
      release: agentRelease,
      abort: vi.fn(async () => ({ ok: true })),
      dismissCoworker: vi.fn(async () => ({ ok: true })),
      fork: agentFork,
      setSessionMuted: vi.fn(),
    },
    agentDispatch: {
      bindSource: vi.fn(),
      registerModelSelection: vi.fn(),
      dispatch: vi.fn(),
      onEvent: vi.fn(() => vi.fn()),
    },
    sourceAuthority: {
      read: vi.fn(async () => ({
        projects: [
          {
            projectId: 'proj-1',
            state: 'active',
            version: 1,
            kind: 'local',
            canonicalPath: '/repo',
          },
        ],
        conversations: [],
      })),
      onChanged: vi.fn(() => vi.fn()),
      createProject: vi.fn(),
      selectProject: vi.fn(),
      removeProject: vi.fn(),
      createConversation,
      selectConversation: vi.fn(async () => ({ accepted: true as const })),
      endConversation: vi.fn(async () => ({ accepted: false as const, error: 'test' })),
      removeConversation: vi.fn(async () => ({ accepted: true as const })),
      updateConversationSelection: vi.fn(),
    },
  },
});

const sessions = await import('./index');

const conv = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: 'proj-1',
  title: id,
  started: false,
  spawning: false,
  status: 'idle',
  messages: [],
  customEntries: [],
  createdAt: 1,
  lastActiveAt: 10,
  ...extra,
});

beforeEach(() => {
  btwSpawn.mockReset().mockResolvedValue({ ok: true });
  btwDispose.mockReset().mockResolvedValue({ ok: true });
  agentFork.mockReset().mockResolvedValue({ ok: true });
  agentRelease.mockReset().mockResolvedValue({ ok: true });
  removeConversations.mockReset().mockResolvedValue(true);
  createConversation.mockClear();
  worktreeGet.mockReset().mockResolvedValue(null);
  sessions.useSessionsStore.setState({
    conversations: {
      'parent-1': conv('parent-1', {
        started: true,
        sessionFile: '/tmp/parent-1.jsonl',
        sideQuestionIds: ['sq-1', 'sq-2'],
        sideQuestionTitles: { 'sq-1': '支线一', 'sq-2': '支线二' },
      }),
      'sq-1': conv('sq-1', {
        btwParentId: 'parent-1',
        started: true,
        sessionFile: '/tmp/sq-1.jsonl',
        title: '支线一',
        btwBoundaryIndex: 1,
        messages: [
          { role: 'user', content: [{ type: 'text', text: '父消息' }], timestamp: 1 },
          { role: 'user', content: [{ type: 'text', text: '支线问题' }], timestamp: 2 },
        ],
      }),
      'sq-2': conv('sq-2', {
        btwParentId: 'parent-1',
        started: false,
        sessionFile: '/tmp/sq-2.jsonl',
        title: '支线二',
      }),
    },
    order: ['parent-1'],
    activeId: 'parent-1',
  } as never);
});

describe('Side Question lifecycle invariants', () => {
  it('promoteSideQuestion 用父会话作为 forkedFrom 权威源并完成转正与清场', async () => {
    agentFork.mockImplementationOnce(async (sourceId: string, targetId: string) => {
      expect(sourceId).toBe('sq-1');
      queueMicrotask(() => {
        for (const listener of eventListeners) {
          listener({
            type: 'fork-done',
            identity: { sessionId: 'sq-1', generation: 'g1' },
            seq: 1,
            targetConversationId: targetId,
            entryId: 'e-last',
            sessionFile: '/tmp/promoted.jsonl',
          });
        }
      });
      return { ok: true as const };
    });

    const result = await sessions.useSessionsStore.getState().promoteSideQuestion('sq-1');
    expect(result).toEqual({
      ok: true,
      conversationId: '44444444-4444-4444-8444-444444444444',
    });
    expect(createConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'proj-1',
        forkedFrom: { conversationId: 'parent-1', entryId: 'turn:0' },
      })
    );
    const promoted =
      sessions.useSessionsStore.getState().conversations['44444444-4444-4444-8444-444444444444'];
    expect(promoted?.forkedFromConversationId).toBe('parent-1');
    expect(sessions.useSessionsStore.getState().conversations['sq-1']).toBeUndefined();
  });

  it('deleteSideQuestion 失败回滚时保留并发期间对其他支线的增改删', async () => {
    let rejectDispose!: (value: { ok: false; error: string }) => void;
    btwDispose.mockImplementationOnce(
      () =>
        new Promise<{ ok: false; error: string }>((resolve) => {
          rejectDispose = resolve;
        })
    );

    const deleting = sessions.useSessionsStore.getState().deleteSideQuestion('sq-1');
    sessions.useSessionsStore.getState().renameSideQuestion('sq-2', '支线二改名');
    sessions.useSessionsStore.setState((state) => ({
      conversations: {
        ...state.conversations,
        'parent-1': {
          ...state.conversations['parent-1']!,
          sideQuestionIds: [...(state.conversations['parent-1']?.sideQuestionIds ?? []), 'sq-3'],
          sideQuestionTitles: {
            ...(state.conversations['parent-1']?.sideQuestionTitles ?? {}),
            'sq-3': '支线三',
          },
        },
      },
    }));

    rejectDispose({ ok: false, error: 'busy' });
    const res = await deleting;
    expect(res).toEqual({ ok: false, error: 'busy' });

    const parent = sessions.useSessionsStore.getState().conversations['parent-1'];
    expect(parent?.sideQuestionIds).toContain('sq-1');
    expect(parent?.sideQuestionIds).toContain('sq-2');
    expect(parent?.sideQuestionIds).toContain('sq-3');
    expect(parent?.sideQuestionTitles).toEqual({
      'sq-1': '支线一',
      'sq-2': '支线二改名',
      'sq-3': '支线三',
    });
  });

  it('removeConversation 级联销毁父会话时同步移除支线并携带 sessionFile 通知 dispose', () => {
    sessions.useSessionsStore
      .getState()
      .enqueueSideQuestionQuote('parent-1', { type: 'quote', text: '摘录' });
    sessions.useSessionsStore.getState().removeConversation('parent-1');

    const state = sessions.useSessionsStore.getState();
    expect(state.conversations['parent-1']).toBeUndefined();
    expect(state.conversations['sq-1']).toBeUndefined();
    expect(state.conversations['sq-2']).toBeUndefined();
    expect(state.consumeSideQuestionQuotes('parent-1')).toEqual([]);
    expect(btwDispose).toHaveBeenCalledWith({
      sessionId: 'sq-1',
      sessionFile: '/tmp/sq-1.jsonl',
    });
    expect(btwDispose).toHaveBeenCalledWith({
      sessionId: 'sq-2',
      sessionFile: '/tmp/sq-2.jsonl',
    });
  });

  it('支线首次 send 失败退回草稿时剥除 SIDE_QUESTION_FORK_HEADER', async () => {
    btwSpawn.mockResolvedValueOnce({ ok: false as const, error: 'network down' } as never);
    sessions.useSessionsStore.setState({
      conversations: {
        ...sessions.useSessionsStore.getState().conversations,
        'sq-draft': conv('sq-draft', { btwParentId: 'parent-1', started: false, messages: [] }),
      },
    } as never);

    const err = await sessions.useSessionsStore
      .getState()
      .send(
        `${SIDE_QUESTION_FORK_HEADER}为什么这里报错？`,
        { providerId: 'p', modelId: 'm', cwd: '/repo' },
        undefined,
        'sq-draft'
      );
    expect(err).toBe('network down');
    expect(sessions.useSessionsStore.getState().conversations['sq-draft']?.draftText).toBe(
      '为什么这里报错？'
    );
  });
});
