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
  title?: string;
  status: 'idle' | 'running';
  started: boolean;
  spawning: boolean;
  messages: MockMessage[];
  historyBaseIndex?: number;
  lastProviderId?: string;
  lastModelId?: string;
  commands?: { name: string; description: string }[];
  pendingApprovals?: unknown[];
  pendingAsks?: unknown[];
  queuedMessages?: unknown[];
  backgroundTasks?: unknown[];
  subagents?: unknown[];
};

const { storeState, composerPropsRef } = vi.hoisted(() => ({
  storeState: {
    conversations: {} as Record<string, MockConversation>,
    ensureBtwConversation: vi.fn(),
    send: vi.fn(),
    abort: vi.fn(),
    resetBtwSession: vi.fn(() => Promise.resolve()),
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
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = (selector: (state: typeof storeState) => unknown) =>
    selector(storeState);
  useSessionsStore.getState = () => storeState;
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
  ChatSessionTimeline: () => null,
}));
vi.mock('@/components/chat/Composer', () => ({
  Composer: (props: { onSend: (payload: { text: string; images?: unknown[] }) => boolean }) => {
    composerPropsRef.current = props;
    return null;
  },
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

const textMsg = (
  role: 'user' | 'assistant',
  text: string,
  extra: Partial<MockMessage> = {}
): MockMessage => ({
  role,
  content: [{ type: 'text', text }],
  ...extra,
});

describe('BtwView 增量同步主线程流式上下文', () => {
  let root: Root | undefined;
  let dom: ReturnType<typeof parseHTML>;

  beforeEach(() => {
    composerPropsRef.current = null;
    storeState.ensureBtwConversation.mockClear();
    storeState.send.mockClear();
    storeState.abort.mockClear();
    storeState.resetBtwSession.mockClear();
    storeState.conversations = {
      'parent-1': {
        id: 'parent-1',
        projectId: 'proj-1',
        status: 'idle',
        started: true,
        spawning: false,
        lastProviderId: 'openai',
        lastModelId: 'gpt-5',
        messages: [
          textMsg('user', '修登录超时', { entryId: 'u1' }),
          textMsg('assistant', '先检查 Auth.tsx', { stopReason: 'stop' }),
        ],
      },
      'btw-1': {
        id: 'btw-1',
        projectId: 'proj-1',
        status: 'idle',
        started: true,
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
    return container;
  };

  it('无新增时不附加更新块，主线程新增与流式输出时增量附带并推进游标', async () => {
    await mount();
    expect(composerPropsRef.current).toBeTruthy();

    // 1. 主线程无变化：原样发送追问
    act(() => {
      composerPropsRef.current?.onSend({ text: '这个思路靠谱吗？' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(1);
    expect(storeState.send.mock.calls[0]?.[0]).toBe('这个思路靠谱吗？');

    // 2. 主线程新增用户消息，且 assistant 正在流式输出
    storeState.conversations['parent-1'] = {
      ...storeState.conversations['parent-1']!,
      status: 'running',
      messages: [
        ...storeState.conversations['parent-1']!.messages,
        textMsg('user', '顺便把单测也补了', { entryId: 'u2' }),
        textMsg('assistant', '正在修改 auth.test.ts...'),
      ],
    };
    act(() => {
      composerPropsRef.current?.onSend({ text: '单测覆盖边界了吗？' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(2);
    expect(storeState.send.mock.calls[1]?.[0]).toBe(
      '<main-conversation-updates>\nUser: 顺便把单测也补了\nAssistant (streaming): 正在修改 auth.test.ts...\n</main-conversation-updates>\n\n单测覆盖边界了吗？'
    );

    // 3. 主线程流式输出完成：只同步完整的 assistant 回复，不重复 u2
    storeState.conversations['parent-1'] = {
      ...storeState.conversations['parent-1']!,
      status: 'idle',
      messages: [
        ...storeState.conversations['parent-1']!.messages.slice(0, 3),
        textMsg('assistant', '已修改 auth.test.ts，所有用例通过', { stopReason: 'stop' }),
      ],
    };
    act(() => {
      composerPropsRef.current?.onSend({ text: '还需要看别的吗？' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(3);
    expect(storeState.send.mock.calls[2]?.[0]).toBe(
      '<main-conversation-updates>\nAssistant: 已修改 auth.test.ts，所有用例通过\n</main-conversation-updates>\n\n还需要看别的吗？'
    );

    // 4. 再次追问且主线程无新进展：不再重复附带
    act(() => {
      composerPropsRef.current?.onSend({ text: '好的谢谢' });
    });
    expect(storeState.send).toHaveBeenCalledTimes(4);
    expect(storeState.send.mock.calls[3]?.[0]).toBe('好的谢谢');
  });

  it('切到 Tangent 模式不附带增量，切回 Contextual 后从初始游标重新增量同步', async () => {
    const container = await mount();
    const buttons = Array.from(container.querySelectorAll('button'));
    const tangentBtn = buttons.find((btn) => btn.textContent === 'Tangent');
    const contextualBtn = buttons.find((btn) => btn.textContent === 'Contextual');
    expect(tangentBtn).toBeTruthy();
    expect(contextualBtn).toBeTruthy();

    // 切换到 Tangent
    await act(async () => {
      tangentBtn?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    storeState.conversations['parent-1'] = {
      ...storeState.conversations['parent-1']!,
      messages: [
        ...storeState.conversations['parent-1']!.messages,
        textMsg('user', '主线程新消息', { entryId: 'u2' }),
      ],
    };
    act(() => {
      composerPropsRef.current?.onSend({ text: '聊点别的' });
    });
    expect(storeState.send.mock.calls[0]?.[0]).toBe('聊点别的');

    // 切回 Contextual 后，能同步初始快照之后的主线程新消息
    await act(async () => {
      contextualBtn?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
    });
    act(() => {
      composerPropsRef.current?.onSend({ text: '回到主线问一下' });
    });
    expect(storeState.send.mock.calls[1]?.[0]).toBe(
      '<main-conversation-updates>\nUser: 主线程新消息\n</main-conversation-updates>\n\n回到主线问一下'
    );
  });
});
