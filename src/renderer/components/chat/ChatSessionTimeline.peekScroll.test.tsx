import { parseHTML } from 'linkedom';
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  conversations: {} as Record<string, Record<string, unknown>>,
  virtuoso: null as {
    initialTopMostItemIndex: unknown;
    atBottomStateChange: (value: boolean) => void;
    scrollerRef: (el: unknown) => void;
  } | null,
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useOpenChangesOnEdit', () => ({ useOpenChangesOnEdit: () => {} }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (selector: (s: { projects: unknown[] }) => unknown) =>
    selector({ projects: [] }),
}));
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (selector: (s: Record<string, unknown>) => unknown) =>
    selector({ secretaries: [], states: {}, focusedId: null, secretary: null }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ conversations: mocks.conversations }),
    { getState: () => ({ conversations: mocks.conversations }) }
  ),
}));
vi.mock('@/components/secretary/useSecretaryFace', () => ({ useSecretaryFace: () => null }));
vi.mock('@/components/secretary/SecretaryAvatar', () => ({ SecretaryAvatar: () => null }));
vi.mock('@/components/ui/button', () => ({ Button: () => null }));
vi.mock('react-virtuoso', () => ({
  Virtuoso: (props: NonNullable<typeof mocks.virtuoso>) => {
    mocks.virtuoso = props;
    return null;
  },
}));
vi.mock('./chatHost', () => ({ useChatHost: () => null }));
vi.mock('./NavRail', () => ({ NavRail: () => null }));
vi.mock('./QuoteSelectionButton', () => ({ QuoteSelectionButton: () => null }));
vi.mock('./WelcomeSuggestions', () => ({ WelcomeSuggestions: () => null }));
vi.mock('./useFoldedTimeline', () => ({ useFoldedTimeline: (items: unknown) => items }));
vi.mock('./TimelineRow', () => ({
  TimelineRow: () => null,
  ReplyHeader: () => null,
  RetryTurnButton: () => null,
  isCompactRow: () => false,
  isToolStepRow: () => false,
}));

import { ChatSessionTimeline } from './ChatSessionTimeline';
import type { MessageTimelineHandle } from './MessageTimeline';

const LATEST = { index: 'LAST', align: 'end' };

beforeEach(() => {
  mocks.virtuoso = null;
  const { window } = parseHTML('<html><body></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', window.document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});

afterEach(() => vi.unstubAllGlobals());

const virtuoso = () => {
  if (!mocks.virtuoso) throw new Error('Virtuoso not rendered');
  return mocks.virtuoso;
};

/** 打开时间线，返回初始定位；scrollUp 时先上滚再关掉 */
async function visit(conversationId: string, peek: boolean, scrollUp: boolean): Promise<unknown> {
  const container = window.document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(ChatSessionTimeline, {
        conversationId,
        emptyTitle: 'Project',
        timelineRef: createRef<MessageTimelineHandle>(),
        peek,
      })
    )
  );
  const initial = virtuoso().initialTopMostItemIndex;
  const scroller = window.document.createElement('div');
  Object.defineProperties(scroller, {
    scrollTop: { value: 300, writable: true },
    getBoundingClientRect: { value: () => ({ top: 0, bottom: 500 }) },
  });
  await act(async () => virtuoso().scrollerRef(scroller));
  if (scrollUp) {
    await act(async () => {
      container.firstElementChild?.dispatchEvent(new window.Event('wheel', { bubbles: true }));
      virtuoso().atBottomStateChange(false);
    });
  }
  await act(async () => root.unmount());
  return initial;
}

function addConversation(id: string) {
  mocks.conversations[id] = {
    id,
    projectId: 'p1',
    started: true,
    status: 'idle',
    spawning: false,
    messages: [{ role: 'assistant', content: [{ type: 'text', text: '正文' }] }],
    customEntries: [],
  };
}

describe('ChatSessionTimeline 弹窗旁观与主视图的滚动位置', () => {
  it('主视图停在历史位置时，弹窗仍从最新内容打开', async () => {
    addConversation('main-up');
    await visit('main-up', false, true);
    expect(await visit('main-up', true, false)).toEqual(LATEST);
    expect(await visit('main-up', false, false)).not.toEqual(LATEST);
  });

  it('弹窗里上翻不改变主视图下次打开的位置', async () => {
    addConversation('peek-up');
    await visit('peek-up', true, true);
    expect(await visit('peek-up', false, false)).toEqual(LATEST);
  });
});
