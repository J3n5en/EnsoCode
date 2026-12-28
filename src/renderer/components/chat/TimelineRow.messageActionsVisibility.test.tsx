import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { touchDeclarations } from '@/components/ui/touchCss.testUtils';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const state = { autoCollapseTurns: false };
  const useSettingsStore = (select: (value: object) => unknown) => select(state);
  useSettingsStore.getState = () => state;
  return { useSettingsStore };
});
vi.mock('@/stores/sessions', () => {
  const useSessionsStore = (select: (value: object) => unknown) => select(store.state);
  useSessionsStore.getState = () => store.state;
  return { useSessionsStore };
});
vi.mock('@/stores/secretary', () => {
  const state = { secretary: { board: { todos: [] }, proposals: {} }, resolving: {} };
  const useSecretaryStore = (select: (value: object) => unknown) => select(state);
  useSecretaryStore.getState = () => state;
  return { useSecretaryStore };
});
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => text }));

const USER_MESSAGE: Extract<TimelineItem, { kind: 'user' }> = {
  kind: 'user',
  key: '0',
  text: '先暂停',
  images: [],
  timestamp: 1_700_000_000_000,
};

const ASSISTANT_MESSAGE: Extract<TimelineItem, { kind: 'text' }> = {
  kind: 'text',
  key: '0-0',
  text: '好的',
  streaming: false,
  timestamp: 1_700_000_000_000,
};

function renderRow(item: TimelineItem, actionTitle: string) {
  const markup = renderToStaticMarkup(createElement(TimelineRow, { item }));
  const doc = parseHTML(`<html><body>${markup}</body></html>`);
  return doc.document.querySelector(`button[title="${actionTitle}"]`)?.parentElement ?? null;
}

const tokens = (element: Element) => element.className.split(/\s+/).filter(Boolean);

function setRewindableConversation() {
  store.state = {
    activeId: 'c1',
    conversations: {
      c1: {
        id: 'c1',
        started: true,
        status: 'idle',
        backgroundTasks: [],
        messages: [
          {
            role: 'user',
            entryId: 'e1',
            content: [{ type: 'text', text: '先暂停' }],
          },
        ],
      },
    },
  };
}

describe('消息底部操作行可见性', () => {
  it('用户消息的回退与时间操作行默认不可见、不可点，悬停或键盘聚焦才出现', () => {
    setRewindableConversation();
    const row = renderRow(USER_MESSAGE, 'Rewind to this message');
    expect(row).toBeTruthy();
    expect(row?.querySelector('button[title="Rewind to this message"]')).toBeTruthy();
    expect(row?.textContent).toMatch(/\d{2}:\d{2}/);
    const classTokens = tokens(row as Element);
    expect(classTokens).toEqual(
      expect.arrayContaining([
        'opacity-0',
        'pointer-events-none',
        'group-hover/user:opacity-100',
        'group-hover/user:pointer-events-auto',
        'focus-within:opacity-100',
        'focus-within:pointer-events-auto',
      ])
    );
  });

  it('助手消息的复制与时间操作行默认不可见，悬停或键盘聚焦才出现', () => {
    setRewindableConversation();
    const row = renderRow({ ...ASSISTANT_MESSAGE, turnEnd: true }, 'Copy');
    expect(row).toBeTruthy();
    expect(
      row?.querySelector('button[title="Keep this session and start a parallel one from here"]')
    ).toBeTruthy();
    const classTokens = tokens(row as Element);
    expect(classTokens).toEqual(
      expect.arrayContaining([
        'opacity-0',
        'pointer-events-none',
        'group-hover:opacity-100',
        'group-hover:pointer-events-auto',
        'focus-within:opacity-100',
        'focus-within:pointer-events-auto',
      ])
    );
  });

  it('触屏无悬停（hover: none）时操作行直接显示且可点', async () => {
    setRewindableConversation();
    for (const [item, actionTitle] of [
      [USER_MESSAGE, 'Rewind to this message'],
      [ASSISTANT_MESSAGE, 'Copy'],
    ] as const) {
      const row = renderRow(item, actionTitle);
      expect(row).toBeTruthy();
      const touch = await touchDeclarations((row as Element).className);
      expect(touch.opacity).toBe('100%');
      expect(touch['pointer-events']).toBe('auto');
    }
  });

  it('回退弹层打开期间操作行保持可见，鼠标移开不跟着隐藏', () => {
    setRewindableConversation();
    const row = renderRow(USER_MESSAGE, 'Rewind to this message');
    expect(tokens(row as Element)).toEqual(
      expect.arrayContaining([
        'has-data-popup-open:opacity-100',
        'has-data-popup-open:pointer-events-auto',
      ])
    );
  });
});
