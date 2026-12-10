import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

type MockMessage = {
  role: string;
  entryId?: string;
  optimistic?: boolean;
  content: { type: 'text'; text: string }[];
};

type MockConversation = {
  id: string;
  projectId: string;
  started: boolean;
  spawning?: boolean;
  status: 'idle' | 'running' | 'failed';
  sessionFile?: string;
  forkedFromConversationId?: string;
  historyBaseIndex?: number;
  messages: MockMessage[];
  draftText?: string;
  draftAppend?: boolean;
};

const { storeState } = vi.hoisted(() => ({
  storeState: {
    activeId: 'conv-1' as string | null,
    conversations: {} as Record<string, MockConversation>,
    forkFromTurn: vi.fn(),
    newConversation: vi.fn(),
    rewind: vi.fn(),
  },
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = (select: (state: typeof storeState) => unknown) => select(storeState);
  useSessionsStore.getState = () => storeState;
  useSessionsStore.setState = (
    updater:
      | Partial<typeof storeState>
      | ((state: typeof storeState) => Partial<typeof storeState> | typeof storeState)
  ) => {
    const next = typeof updater === 'function' ? updater(storeState) : updater;
    Object.assign(storeState, next);
  };
  return { useSessionsStore };
});
vi.mock('./Markdown', () => ({ Markdown: () => null }));

const userItem = (
  key: string,
  text: string,
  extra: Partial<Extract<TimelineItem, { kind: 'user' }>> = {}
): Extract<TimelineItem, { kind: 'user' }> => ({
  kind: 'user',
  key,
  text,
  images: [],
  timestamp: 1_700_000_000_000,
  ...extra,
});

describe('TimelineRow 编辑历史 Prompt 原地 Rewind 分叉（Edit & Fork）', () => {
  let root: Root | undefined;
  let dom: ReturnType<typeof parseHTML>;

  beforeEach(() => {
    storeState.activeId = 'conv-1';
    storeState.forkFromTurn.mockReset();
    storeState.newConversation.mockReset();
    storeState.rewind.mockReset();
    storeState.conversations = {
      'conv-1': {
        id: 'conv-1',
        projectId: 'proj-1',
        started: true,
        spawning: false,
        status: 'idle',
        sessionFile: '/tmp/conv-1.jsonl',
        messages: [
          { role: 'user', entryId: 'u1', content: [{ type: 'text', text: '第一条提问' }] },
          { role: 'assistant', content: [{ type: 'text', text: '第一条回复' }] },
          { role: 'user', entryId: 'u2', content: [{ type: 'text', text: '第二条提问' }] },
          { role: 'assistant', content: [{ type: 'text', text: '第二条回复' }] },
        ],
      },
    };
    dom = parseHTML('<html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    vi.unstubAllGlobals();
  });

  const renderRow = async (item: TimelineItem) => {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing root');
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(TimelineRow, { item }));
    });
    return container;
  };

  it('非首条历史消息：调用 forkFromTurn 到该消息之前（exclusive）并回填纯文本到新会话，不改原会话', async () => {
    storeState.forkFromTurn.mockImplementation(async () => {
      storeState.conversations['conv-forked'] = {
        id: 'conv-forked',
        projectId: 'proj-1',
        started: true,
        status: 'idle',
        messages: storeState.conversations['conv-1']!.messages.slice(0, 2),
      };
      storeState.activeId = 'conv-forked';
      return 'conv-forked';
    });

    const container = await renderRow(userItem('2', '第二条提问'));
    const button = container.querySelector('[data-enso="edit-and-fork"]');
    expect(button).toBeTruthy();

    await act(async () => {
      button?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(storeState.forkFromTurn).toHaveBeenCalledTimes(1);
    expect(storeState.forkFromTurn).toHaveBeenCalledWith('conv-1', 1);
    expect(storeState.newConversation).not.toHaveBeenCalled();
    expect(storeState.rewind).not.toHaveBeenCalled();
    expect(storeState.conversations['conv-forked']?.draftText).toBe('第二条提问');
    expect(storeState.conversations['conv-forked']?.draftAppend).toBe(false);
    // 原会话保持原样
    expect(storeState.conversations['conv-1']?.messages).toHaveLength(4);
    expect(storeState.conversations['conv-1']?.draftText).toBeUndefined();
  });

  it('首条历史消息：无前序轮次时新建空会话并回填纯文本，绝不修改原会话', async () => {
    storeState.newConversation.mockImplementation(async () => {
      storeState.conversations['conv-empty'] = {
        id: 'conv-empty',
        projectId: 'proj-1',
        started: false,
        status: 'idle',
        messages: [],
      };
      storeState.activeId = 'conv-empty';
      return 'conv-empty';
    });

    const container = await renderRow(userItem('0', '第一条提问'));
    const button = container.querySelector('[data-enso="edit-and-fork"]');
    expect(button).toBeTruthy();

    await act(async () => {
      button?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(storeState.forkFromTurn).not.toHaveBeenCalled();
    expect(storeState.newConversation).toHaveBeenCalledTimes(1);
    expect(storeState.newConversation).toHaveBeenCalledWith('proj-1');
    expect(storeState.conversations['conv-empty']?.draftText).toBe('第一条提问');
    expect(storeState.conversations['conv-1']?.messages).toHaveLength(4);
    expect(storeState.conversations['conv-1']?.draftText).toBeUndefined();
  });

  it('分叉失败返回 null 时不修改原会话也不写入 draftText', async () => {
    storeState.forkFromTurn.mockResolvedValue(null);

    const container = await renderRow(userItem('2', '第二条提问'));
    const button = container.querySelector('[data-enso="edit-and-fork"]');
    expect(button).toBeTruthy();

    await act(async () => {
      button?.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(storeState.forkFromTurn).toHaveBeenCalledWith('conv-1', 1);
    expect(storeState.conversations['conv-1']?.draftText).toBeUndefined();
    expect(storeState.conversations['conv-1']?.messages).toHaveLength(4);
  });

  it('运行中、乐观消息、空白正文或达到分叉深度上限时不渲染 Edit & Fork 按钮', async () => {
    // 1. 运行中
    storeState.conversations['conv-1']!.status = 'running';
    let container = await renderRow(userItem('2', '第二条提问'));
    expect(container.querySelector('[data-enso="edit-and-fork"]')).toBeNull();
    await act(async () => root?.unmount());

    // 2. 乐观未落盘消息
    storeState.conversations['conv-1']!.status = 'idle';
    storeState.conversations['conv-1']!.messages[2] = {
      role: 'user',
      optimistic: true,
      content: [{ type: 'text', text: '未确认' }],
    };
    container = await renderRow(userItem('2', '未确认'));
    expect(container.querySelector('[data-enso="edit-and-fork"]')).toBeNull();
    await act(async () => root?.unmount());

    // 3. 空白正文
    storeState.conversations['conv-1']!.messages[2] = {
      role: 'user',
      entryId: 'u2',
      content: [{ type: 'text', text: '   ' }],
    };
    container = await renderRow(userItem('2', '   '));
    expect(container.querySelector('[data-enso="edit-and-fork"]')).toBeNull();
    await act(async () => root?.unmount());

    // 4. 分叉深度已达上限（3 层）
    storeState.conversations['root-0'] = {
      id: 'root-0',
      projectId: 'proj-1',
      started: true,
      status: 'idle',
      messages: [],
    };
    storeState.conversations['mid-1'] = {
      id: 'mid-1',
      projectId: 'proj-1',
      started: true,
      status: 'idle',
      forkedFromConversationId: 'root-0',
      messages: [],
    };
    storeState.conversations['conv-1']!.forkedFromConversationId = 'mid-1';
    storeState.conversations['conv-1']!.messages[2] = {
      role: 'user',
      entryId: 'u2',
      content: [{ type: 'text', text: '第二条提问' }],
    };
    container = await renderRow(userItem('2', '第二条提问'));
    expect(container.querySelector('[data-enso="edit-and-fork"]')).toBeNull();
  });
});
