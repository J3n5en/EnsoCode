// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { ChatHostContext } from './chatHost';
import { TimelineRow } from './TimelineRow';

const forkFromTurn = vi.fn();
const sessionsState = {
  activeId: 's1',
  conversations: {
    s1: {
      id: 's1',
      projectId: 'p1',
      status: 'idle',
      started: true,
      messages: [
        {
          role: 'user',
          entryId: 'e-0',
          messageId: 'm-0',
          content: [{ type: 'text', text: 'cur' }],
        },
        { role: 'assistant', messageId: 'm-1', content: [{ type: 'text', text: 'ans' }] },
      ],
    },
  },
  forkFromTurn,
};

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({ projects: [] }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: Object.assign(
    (select: (state: typeof sessionsState) => unknown) => select(sessionsState),
    { getState: () => sessionsState }
  ),
  displayedConversation: (state: typeof sessionsState) => state.conversations.s1,
  forkDepth: () => 1,
}));
vi.mock('./Markdown', () => ({ Markdown: () => null }));

describe('TimelineRow 稳定 key 下 messageIndex 变更与旧代隔离', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    forkFromTurn.mockClear();
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('压缩插入摘要导致 messageIndex 后移但 key 不变时，已挂载行的分叉按钮与 turnFooter 改用新下标', async () => {
    const seenFooters: number[] = [];
    const host = {
      sessionId: 's1',
      turnFooter: (index: number) => {
        seenFooters.push(index);
        return createElement('span', { 'data-footer-idx': String(index) });
      },
    };
    const base: Extract<TimelineItem, { kind: 'text' }> = {
      kind: 'text',
      key: 'm:live-a1-0',
      messageIndex: 3,
      text: 'kept reply',
      streaming: false,
      turnEnd: true,
    };

    await act(async () => {
      root.render(
        createElement(
          ChatHostContext.Provider,
          { value: host as never },
          createElement(TimelineRow, { item: base })
        )
      );
    });
    expect(container.querySelector('[data-footer-idx]')?.getAttribute('data-footer-idx')).toBe('3');

    await act(async () => {
      root.render(
        createElement(
          ChatHostContext.Provider,
          { value: host as never },
          createElement(TimelineRow, { item: { ...base, messageIndex: 4 } })
        )
      );
    });
    expect(container.querySelector('[data-footer-idx]')?.getAttribute('data-footer-idx')).toBe('4');
  });

  it('换代前的旧代用户行不渲染指向当前代下标的回退按钮，当前代用户行照常显示', async () => {
    const items = buildTimeline(
      sessionsState.conversations.s1.messages as never,
      false,
      [],
      undefined,
      {
        priorGenerations: [
          {
            role: 'user',
            entryId: 'e-old',
            messageId: 'm-old',
            content: [{ type: 'text', text: 'old' }],
          },
          { kind: 'generation', at: 100, generationIndex: 1 },
        ],
      }
    );
    const priorUser = items.find((item) => item.kind === 'user' && item.text === 'old')!;
    const currentUser = items.find((item) => item.kind === 'user' && item.text === 'cur')!;

    await act(async () => {
      root.render(createElement(TimelineRow, { item: currentUser }));
    });
    expect(container.querySelector('button[title="Rewind to this message"]')).not.toBeNull();

    await act(async () => {
      root.render(createElement(TimelineRow, { item: priorUser }));
    });
    expect(container.querySelector('button[title="Rewind to this message"]')).toBeNull();
  });
});
