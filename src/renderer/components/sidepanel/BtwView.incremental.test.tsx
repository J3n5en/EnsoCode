import { SIDE_QUESTION_FORK_HEADER } from '@shared/btw';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BtwView } from './BtwView';

type MockMessage = {
  role: string;
  entryId?: string;
  stopReason?: string;
  content: { type: 'text'; text: string }[];
};

type MockConversation = {
  id: string;
  projectId: string;
  btwParentId?: string;
  btwBoundaryIndex?: number;
  sideQuestionIds?: string[];
  sideQuestionTitles?: Record<string, string>;
  archived?: boolean;
  title?: string;
  status: 'idle' | 'running';
  started: boolean;
  spawning: boolean;
  sessionFile?: string;
  messages: MockMessage[];
  customEntries?: unknown[];
  historyBaseIndex?: number;
  lastProviderId?: string;
  lastModelId?: string;
  commands?: { name: string; description: string }[];
  pendingApprovals?: unknown[];
  pendingAsks?: unknown[];
  queuedMessages?: unknown[];
  backgroundTasks?: unknown[];
  subagents?: unknown[];
  draftText?: string;
  draftAppend?: boolean;
};

const { storeState, composerPropsRef, timelinePropsRef, bridgeMocks, dockMocks, toastMock } =
  vi.hoisted(() => ({
    storeState: {
      conversations: {} as Record<string, MockConversation>,
      ensureBtwConversation: vi.fn(),
      resumeBtwConversation: vi.fn(() => Promise.resolve()),
      renameSideQuestion: vi.fn(),
      deleteSideQuestion: vi.fn(async () => ({ ok: true as const })),
      promoteSideQuestion: vi.fn(async () => ({ ok: true as const, conversationId: 'new-conv-1' })),
      consumeSideQuestionQuotes: vi.fn(() => [] as { type: 'quote'; text: string }[]),
      send: vi.fn(async (..._args: unknown[]) => undefined as string | undefined),
      abort: vi.fn(),
      clearDraft: vi.fn(),
      steerQueued: vi.fn(),
      setModel: vi.fn(),
      setReasoning: vi.fn(),
      setThinking: vi.fn(),
    },
    composerPropsRef: {
      current: null as null | {
        onSend: (payload: { text: string; images?: unknown[] }) => boolean;
      },
    },
    timelinePropsRef: {
      current: null as null | {
        quotable?: boolean;
        canSideQuestion?: boolean;
        quoteSourceLabel?: string;
      },
    },
    bridgeMocks: {
      insertComposerQuote: vi.fn(() => true),
      insertComposerText: vi.fn(() => true),
      requestFocusComposer: vi.fn(() => true),
    },
    dockMocks: {
      closeSideQuestionTab: vi.fn(),
    },
    toastMock: vi.fn(),
  }));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name])),
  }),
}));
vi.mock('@/components/ui/toast', () => ({ addToast: toastMock }));
vi.mock('@/lib/sidePanelDock', () => ({
  closeSideQuestionTab: dockMocks.closeSideQuestionTab,
}));
vi.mock('@/components/chat/composerMentionBridge', () => bridgeMocks);
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = (selector: (state: typeof storeState) => unknown) =>
    selector(storeState);
  useSessionsStore.getState = () => storeState;
  useSessionsStore.setState = (
    updater: (state: typeof storeState) => Partial<typeof storeState>
  ) => {
    Object.assign(storeState, updater(storeState));
  };
  return { useSessionsStore };
});
vi.mock('@/stores/sessions/messageCache', () => ({
  chatSurfaceBusy: () => false,
}));
vi.mock('@/stores/settings', () => {
  const settingsState = {
    virtualModels: [],
    defaultModel: { providerId: 'openai', modelId: 'gpt-5' },
    defaultReasoningEnabled: false,
    defaultThinkingLevel: 'medium',
    projects: [{ id: 'proj-1', path: '/workspace/demo' }],
    projectGroups: [],
  };
  const useSettingsStore = (selector: (state: typeof settingsState) => unknown) =>
    selector(settingsState);
  useSettingsStore.getState = () => settingsState;
  return { useSettingsStore };
});
vi.mock('@/stores/modelDirectory/useProviders', () => {
  const providers = [
    {
      id: 'openai',
      name: 'OpenAI',
      enabled: true,
      apiKey: 'sk-test',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
    },
  ];
  return {
    useMaterializedProviders: () => providers,
    useUsableProviders: () => providers,
  };
});
vi.mock('@/stores/oauthCredentials', () => ({
  oauthCredentialContext: () => ({}),
  useOauthCredentialStore: (selector: (state: { snapshot: unknown }) => unknown) =>
    selector({ snapshot: {} }),
}));
vi.mock('@/components/chat/ChatSessionTimeline', () => ({
  ChatSessionTimeline: (props: {
    quotable?: boolean;
    canSideQuestion?: boolean;
    quoteSourceLabel?: string;
  }) => {
    timelinePropsRef.current = props;
    return null;
  },
}));
vi.mock('@/components/chat/Composer', () => ({
  Composer: (props: { onSend: (payload: { text: string; images?: unknown[] }) => boolean }) => {
    composerPropsRef.current = props;
    return null;
  },
}));
vi.mock('@/components/chat/ConfirmDialog', () => ({
  ConfirmDialog: ({
    open,
    onConfirm,
    confirmLabel,
  }: {
    open: boolean;
    onConfirm: () => void;
    confirmLabel: string;
  }) =>
    open
      ? createElement(
          'button',
          { type: 'button', 'data-testid': 'confirm-delete-btn', onClick: onConfirm },
          confirmLabel
        )
      : null,
}));
vi.mock('@/components/chat/ApprovalBar', () => ({ ApprovalBar: () => null }));
vi.mock('@/components/chat/AskBar', () => ({ AskBar: () => null }));
vi.mock('@/components/chat/MessageQueue', () => ({ MessageQueue: () => null }));
vi.mock('@/components/chat/ModelPicker', () => ({ ModelPicker: () => null }));
vi.mock('@/components/chat/RetryBar', () => ({ RetryBar: () => null }));
vi.mock('@/components/chat/StatsLine', () => ({ StatsLine: () => null }));
vi.mock('@/components/chat/TaskBar', () => ({ TaskBar: () => null }));
vi.mock('@/components/chat/Markdown', () => ({
  MarkdownLinkContext: { Provider: ({ children }: { children?: unknown }) => children ?? null },
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children?: unknown }) => children ?? null,
  TooltipTrigger: ({ children }: { children?: unknown }) => children ?? null,
  TooltipPopup: ({ children }: { children?: unknown }) =>
    createElement('span', { role: 'tooltip' }, children as never),
}));

const textMsg = (
  role: 'user' | 'assistant',
  text: string,
  extra: Partial<MockMessage> = {}
): MockMessage => ({
  role,
  content: [{ type: 'text', text }],
  ...extra,
});

describe('BtwView 支线提问面板', () => {
  let root: Root | undefined;
  let dom: ReturnType<typeof parseHTML>;

  beforeEach(() => {
    composerPropsRef.current = null;
    timelinePropsRef.current = null;
    storeState.ensureBtwConversation.mockClear();
    storeState.resumeBtwConversation.mockClear();
    storeState.renameSideQuestion.mockClear();
    storeState.deleteSideQuestion.mockReset().mockResolvedValue({ ok: true });
    storeState.promoteSideQuestion
      .mockReset()
      .mockResolvedValue({ ok: true, conversationId: 'new-conv-1' });
    storeState.consumeSideQuestionQuotes.mockReset().mockReturnValue([]);
    storeState.send.mockReset().mockResolvedValue(undefined);
    storeState.abort.mockClear();
    bridgeMocks.insertComposerQuote.mockReset().mockReturnValue(true);
    bridgeMocks.requestFocusComposer.mockClear();
    dockMocks.closeSideQuestionTab.mockClear();
    toastMock.mockClear();

    storeState.conversations = {
      'parent-1': {
        id: 'parent-1',
        projectId: 'proj-1',
        status: 'idle',
        started: true,
        spawning: false,
        sessionFile: '/tmp/parent-1.jsonl',
        lastProviderId: 'openai',
        lastModelId: 'gpt-5',
        sideQuestionIds: ['btw-1'],
        sideQuestionTitles: { 'btw-1': '缓存命中率' },
        messages: [
          textMsg('user', '修登录超时', { entryId: 'u1' }),
          textMsg('assistant', '先检查 Auth.tsx', { stopReason: 'stop' }),
        ],
      },
      'btw-1': {
        id: 'btw-1',
        projectId: 'proj-1',
        btwParentId: 'parent-1',
        btwBoundaryIndex: 2,
        title: '缓存命中率',
        status: 'idle',
        started: false,
        spawning: false,
        lastProviderId: 'openai',
        lastModelId: 'gpt-5',
        messages: [],
      },
    };
    dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  const mount = async () => {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing root');
    root = createRoot(container);
    const panelApi = { id: 'btw:btw-1', setTitle: vi.fn() } as never;
    await act(async () => {
      root?.render(createElement(BtwView, { conversationId: 'parent-1', panelApi }));
    });
    return { container, panelApi };
  };

  it('首条提问附带 SIDE_QUESTION_FORK_HEADER，后续追问原样发送', async () => {
    await mount();
    act(() => {
      composerPropsRef.current?.onSend({ text: '这个思路靠谱吗？' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(1);
    expect(storeState.send.mock.calls[0]?.[0]).toBe(`${SIDE_QUESTION_FORK_HEADER}这个思路靠谱吗？`);

    // 首轮启动后后续追问不再重复包装
    storeState.conversations['btw-1'] = {
      ...storeState.conversations['btw-1']!,
      started: true,
      messages: [
        textMsg('user', '父消息'),
        textMsg('assistant', '父回复'),
        textMsg('user', `${SIDE_QUESTION_FORK_HEADER}这个思路靠谱吗？`),
        textMsg('assistant', '靠谱'),
      ],
    };
    act(() => {
      composerPropsRef.current?.onSend({ text: '还有边界吗？' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(2);
    expect(storeState.send.mock.calls[1]?.[0]).toBe('还有边界吗？');
  });

  it('渲染分叉横幅，支持提升为新对话、结构化插入主对话与确认删除', async () => {
    storeState.conversations['btw-1'] = {
      ...storeState.conversations['btw-1']!,
      started: true,
      sessionFile: '/tmp/btw-1.jsonl',
      messages: [
        textMsg('user', '父消息'),
        textMsg('assistant', '父回复'),
        textMsg('user', `${SIDE_QUESTION_FORK_HEADER}为什么超时？`),
        textMsg('assistant', '因为超时阈值太短'),
      ],
    };
    const { container } = await mount();
    expect(container.querySelector('[data-testid="side-question-fork-banner"]')).not.toBeNull();

    // 插入到主对话：传递带 sideQuestionId 的 QuoteSegment
    const insertBtn = container.querySelector(
      '[data-testid="side-question-insert-to-main"]'
    ) as HTMLButtonElement | null;
    expect(insertBtn?.disabled).toBe(false);
    expect(insertBtn?.textContent).toContain('Insert');
    await act(async () => {
      insertBtn?.click();
    });
    expect(bridgeMocks.insertComposerQuote).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'quote',
        sideQuestionId: 'btw-1',
        sideQuestionTitle: '缓存命中率',
      })
    );
    expect(bridgeMocks.requestFocusComposer).toHaveBeenCalled();

    // 提升为独立对话
    const promoteBtn = container.querySelector(
      '[data-testid="side-question-tab-promote"]'
    ) as HTMLButtonElement | null;
    expect(promoteBtn?.disabled).toBe(false);
    expect(promoteBtn?.textContent).toContain('Promote to chat');
    expect(container.textContent).toContain('Continue as new conversation');
    await act(async () => {
      promoteBtn?.click();
    });
    expect(storeState.promoteSideQuestion).toHaveBeenCalledWith('btw-1');
    expect(dockMocks.closeSideQuestionTab).toHaveBeenCalledWith('parent-1', 'btw-1');

    // 删除需二次确认；失败时弹 toast 且不关 tab
    dockMocks.closeSideQuestionTab.mockClear();
    storeState.deleteSideQuestion.mockResolvedValueOnce({ ok: false, error: 'disk busy' } as never);
    const deleteBtn = container.querySelector(
      '[data-testid="side-question-tab-delete"]'
    ) as HTMLButtonElement | null;
    await act(async () => {
      deleteBtn?.click();
    });
    const confirmBtn = container.querySelector(
      '[data-testid="confirm-delete-btn"]'
    ) as HTMLButtonElement | null;
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn?.click();
    });
    expect(storeState.deleteSideQuestion).toHaveBeenCalledWith('btw-1');
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', title: 'Failed to delete side question' })
    );
    expect(dockMocks.closeSideQuestionTab).not.toHaveBeenCalled();
  });

  it('冷启动持久化支线挂载时自动调用 resumeBtwConversation', async () => {
    storeState.conversations['btw-1'] = {
      ...storeState.conversations['btw-1']!,
      started: false,
      sessionFile: '/tmp/btw-1.jsonl',
    };
    await mount();
    expect(storeState.resumeBtwConversation).toHaveBeenCalledWith('btw-1');
  });

  it('支线时间线开启引用操作并传入支线来源，同时关闭二次支线提问', async () => {
    await mount();
    expect(timelinePropsRef.current?.quotable).toBe(true);
    expect(timelinePropsRef.current?.canSideQuestion).toBe(false);
    expect(timelinePropsRef.current?.quoteSourceLabel).toBe('Side Question: 缓存命中率');
  });

  it('未命名的支线对话不重复拼接「Side Question: Side Question」', async () => {
    storeState.conversations['parent-1']!.sideQuestionTitles = {};
    storeState.conversations['btw-1']!.title = undefined;
    await mount();
    expect(timelinePropsRef.current?.quoteSourceLabel).toBe('Side Question');
  });
});
