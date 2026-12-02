import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';

const h = vi.hoisted(() => ({
  sessions: {
    activeId: 'sec-b',
    // historyOnly：只让本测关心的秘书判定读会话，撤回/重发按钮不去翻消息
    conversations: {
      'sec-b': { id: 'sec-b', projectId: 'p-b', historyOnly: true },
    } as Record<string, { id: string; projectId: string; historyOnly: boolean }>,
  },
  secretary: {
    secretary: { secretaryId: 's-a', projectId: 'p-a', board: {} },
    secretaries: [
      { id: 's-a', projectId: 'p-a' },
      { id: 's-b', projectId: 'p-b' },
    ],
    states: {},
  },
}));

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: unknown) => unknown) => select(h.sessions),
}));
vi.mock('@/stores/secretary', () => ({
  useSecretaryStore: (select: (state: unknown) => unknown) => select(h.secretary),
}));
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => text }));
vi.mock('@/components/secretary/SecretaryTodoTriageSummary', () => ({
  SecretaryTodoTriageSummary: (props: { batchId?: string; secretaryId?: string; at?: number }) =>
    createElement('div', {
      'data-enso': 'triage-probe',
      'data-batch': props.batchId ?? '',
      'data-secretary': props.secretaryId ?? '',
      'data-at': props.at ?? '',
    }),
}));

const { TimelineRow } = await import('./TimelineRow');

const AT = 1_715_734_800_000;
const user = (text: string, timestamp?: number): TimelineItem => ({
  kind: 'user',
  key: 'u',
  text,
  images: [],
  ...(timestamp !== undefined ? { timestamp } : {}),
});
const html = (item: TimelineItem) => renderToStaticMarkup(createElement(TimelineRow, { item }));
const probe = (out: string) => {
  const m =
    /data-enso="triage-probe" data-batch="([^"]*)" data-secretary="([^"]*)" data-at="([^"]*)"/u.exec(
      out
    );
  return m ? { batch: m[1], secretary: m[2], at: m[3] } : null;
};

beforeEach(() => {
  h.sessions.activeId = 'sec-b';
});

it('日报卡把卡片时间和这条时间线所属秘书传给处置清单', () => {
  const out = html(
    user('<secretary-schedule>\n- [schedule] 每日简报：汇总\n</secretary-schedule>', AT)
  );
  expect(probe(out)).toEqual({ batch: '', secretary: 's-b', at: String(AT) });
});

it('巡检卡带 batchId 照传，秘书按会话所属项目判定', () => {
  const out = html(
    user(
      '<secretary-schedule>\n- [schedule] 每日待办巡检：看看 [batch:sweep:2024-05-15:0900]\n</secretary-schedule>',
      AT
    )
  );
  expect(probe(out)).toEqual({
    batch: 'sweep:2024-05-15:0900',
    secretary: 's-b',
    at: String(AT),
  });
});

it('认不出所属秘书时不传 secretaryId（回退默认秘书）', () => {
  h.sessions.activeId = 'missing';
  const out = html(
    user('<secretary-schedule>\n- [schedule] 每日简报：汇总\n</secretary-schedule>', AT)
  );
  expect(probe(out)?.secretary).toBe('');
});
