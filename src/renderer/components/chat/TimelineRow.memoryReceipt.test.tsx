import type { ProjectedMessage } from '@shared/types/agent';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { create } from 'zustand';
import type { TimelineItem } from '@/stores/sessions/timeline';

const { useSessionsStore } = vi.hoisted(() => ({
  useSessionsStore: { current: undefined as unknown },
}));
const markdownRenders = vi.fn();

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: object) => unknown) =>
    (useSessionsStore.current as (s: typeof select) => unknown)(select),
}));
vi.mock('./Markdown', () => ({
  Markdown: () => {
    markdownRenders();
    return null;
  },
}));

vi.mock('./MemoryReceiptRow', () => ({
  TurnMemoryReceiptRow: ({ diffIds }: { diffIds: string[] }) => (
    <i data-receipt={diffIds.join('|')} />
  ),
}));

import { TimelineRow } from './TimelineRow';

const text = (role: 'user' | 'assistant', value: string) =>
  ({ role, content: [{ type: 'text', text: value }] }) as ProjectedMessage;

it('后面的回复流式更新时，已结束的回合不跟着重渲染', async () => {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Node: dom.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const history = [text('user', 'q1'), text('assistant', 'a1'), text('user', 'q2')];
  const withMessages = (messages: ProjectedMessage[]) => ({
    activeId: 's1',
    conversations: { s1: { id: 's1', messages } },
  });
  const store = create(() => withMessages([...history, text('assistant', 'a')]));
  useSessionsStore.current = store;
  const item: Extract<TimelineItem, { kind: 'text' }> = {
    kind: 'text',
    key: '1-0',
    text: 'a1',
    streaming: false,
    turnEnd: true,
  };
  const root = createRoot(dom.document.getElementById('root') as unknown as HTMLElement);
  await act(async () => root.render(<TimelineRow item={item} conversationId="s1" />));
  const before = markdownRenders.mock.calls.length;
  for (const delta of ['ab', 'abc', 'abcd']) {
    await act(async () => store.setState(withMessages([...history, text('assistant', delta)])));
  }
  expect(markdownRenders).toHaveBeenCalledTimes(before);
  await act(async () => root.unmount());
});

it('记忆卡片只画在自己那一行，最后一条回复下不再附带', () => {
  useSessionsStore.current = create(() => ({
    activeId: 's1',
    conversations: { s1: { id: 's1', messages: [text('assistant', 'a')] } },
  }));
  const html = (item: TimelineItem) =>
    renderToStaticMarkup(<TimelineRow item={item} conversationId="s1" />);
  expect(html({ kind: 'memory-receipt', key: '3-memory', diffIds: ['d1', 'd2'] })).toContain(
    'data-receipt="d1|d2"'
  );
  expect(
    html({ kind: 'text', key: '0-0', text: 'a', streaming: false, turnEnd: true })
  ).not.toContain('data-receipt');
});
