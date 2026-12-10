import { parseHTML } from 'linkedom';
import { act, createElement, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  retrySessionSync: vi.fn(),
  conversations: {} as Record<string, Record<string, unknown>>,
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useOpenChangesOnEdit', () => ({ useOpenChangesOnEdit: () => {} }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (s: { projects: unknown[] }) => unknown) =>
    selector({ projects: [] }),
}));
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (
    selector: (s: {
      secretaries: unknown[];
      states: Record<string, unknown>;
      focusedId: null;
      secretary: null;
    }) => unknown
  ) => selector({ secretaries: [], states: {}, focusedId: null, secretary: null }),
}));
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = Object.assign(
    (selector: (s: { conversations: Record<string, Record<string, unknown>> }) => unknown) =>
      selector({ conversations: mocks.conversations }),
    {
      getState: () => ({
        conversations: mocks.conversations,
        retrySessionSync: mocks.retrySessionSync,
        resumeConversation: vi.fn(),
        loadOlderHistory: vi.fn(),
      }),
    }
  );
  return { useSessionsStore };
});
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({
  Button: (props: Record<string, unknown>) => createElement('button', { type: 'button', ...props }),
}));
vi.mock('react-virtuoso', () => ({ Virtuoso: () => null }));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./useFoldedTimeline', () => ({ useFoldedTimeline: (items: unknown) => items }));
vi.mock('./TimelineRow', () => ({
  TimelineRow: () => createElement('div', { 'data-testid': 'timeline-row' }),
  ReplyHeader: () => null,
  RetryTurnButton: () => null,
  isCompactRow: () => false,
  isToolStepRow: () => false,
}));

import { ChatSessionTimeline } from './ChatSessionTimeline';
import type { MessageTimelineHandle } from './MessageTimeline';

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  mocks.retrySessionSync.mockClear();
  mocks.conversations = {};
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  );
  container = window.document.getElementById('root') as unknown as HTMLElement;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe('ChatSessionTimeline 读历史失败空态接线', () => {
  it('historyLoadFailed 为真且未超时（syncStalled 未置位）时显示降级空态与重试按钮，不卡在 Preparing', async () => {
    mocks.conversations.c1 = {
      id: 'c1',
      projectId: 'p1',
      started: true,
      sessionFile: '/tmp/c1.jsonl',
      status: 'idle',
      spawning: false,
      messages: [],
      customEntries: [],
      historyLoadFailed: true,
    };
    await act(async () =>
      root.render(
        createElement(ChatSessionTimeline, {
          conversationId: 'c1',
          emptyTitle: 'MyProject',
          timelineRef: createRef<MessageTimelineHandle>(),
        })
      )
    );
    expect(container.querySelector('[data-timeline-loading]')).toBeNull();
    expect(container.textContent).toContain('Session is not ready yet — no history to show.');
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Retry sync')
    );
    expect(retryBtn).toBeTruthy();
  });

  it('已有正文时即使残留降级标记也不误显空态', async () => {
    mocks.conversations.c2 = {
      id: 'c2',
      projectId: 'p1',
      started: true,
      sessionFile: '/tmp/c2.jsonl',
      status: 'idle',
      spawning: false,
      messages: [{ role: 'assistant', content: [{ type: 'text', text: '已有正文' }] }],
      customEntries: [],
      historyLoadFailed: true,
      syncStalled: true,
    };
    await act(async () =>
      root.render(
        createElement(ChatSessionTimeline, {
          conversationId: 'c2',
          emptyTitle: 'MyProject',
          timelineRef: createRef<MessageTimelineHandle>(),
        })
      )
    );
    expect(container.textContent).not.toContain('Session is not ready yet — no history to show.');
    expect(container.textContent).not.toContain('Retry sync');
  });
});
