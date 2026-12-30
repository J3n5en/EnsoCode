import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

const settings = vi.hoisted(() => ({
  autoCollapseTurns: false,
  autoCollapseOldTurns: false,
}));

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => {
  const useSettingsStore = (select: (value: object) => unknown) => select(settings);
  useSettingsStore.getState = () => settings;
  return { useSettingsStore };
});
vi.mock('@/stores/sessions', () => {
  const state = {
    activeId: 'c1',
    conversations: {
      c1: {
        id: 'c1',
        started: true,
        status: 'idle',
        backgroundTasks: [],
        messages: [
          { role: 'user', entryId: 'e1', content: [{ type: 'text', text: '问题' }] },
          { role: 'assistant', content: [{ type: 'text', text: '回答' }] },
        ],
      },
    },
  };
  const useSessionsStore = (select: (value: object) => unknown) => select(state);
  useSessionsStore.getState = () => state;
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
  text: '问题',
  images: [],
  timestamp: 1_700_000_000_000,
  canCollapse: true,
};

function collapseButton() {
  const markup = renderToStaticMarkup(
    createElement(TimelineRow, { item: USER_MESSAGE, onToggleTurn: () => {} })
  );
  const doc = parseHTML(`<html><body>${markup}</body></html>`);
  return doc.document.querySelector('button[title="Collapse"]');
}

beforeEach(() => {
  settings.autoCollapseTurns = false;
  settings.autoCollapseOldTurns = false;
});

describe('用户消息顶部的单轮收起入口', () => {
  it('两个轮次折叠开关都关闭时不出现', () => {
    expect(collapseButton()).toBeNull();
  });

  it('只开旧轮次默认折叠时也出现，展开的旧轮次可以直接收回', () => {
    settings.autoCollapseOldTurns = true;
    expect(collapseButton()?.textContent).toBe('Collapse');
  });

  it('只开完成后自动折叠旧轮次时照常出现', () => {
    settings.autoCollapseTurns = true;
    expect(collapseButton()?.textContent).toBe('Collapse');
  });
});
