import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? '')) : key,
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => text }));

const AT = Date.parse('2026-01-01T07:30:00+08:00');
const fullText = (id: string, time: string): string =>
  `Reminder ${id} "gtd 半小时巡检" is due: you set it yourself with remind_me at ${time}, due ${time}. ` +
  'Your note:\n巡检 GTD 半小时，把新进的事项按项目归类。';

/** 钟点按本机时区渲染，断言用同一个算法算期望值 */
const clock = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const group = (expanded: boolean): TimelineItem => ({
  kind: 'reminder-turns',
  key: 'reminder-turns:7',
  seriesKey: 'label:gtd 半小时巡检',
  label: 'gtd 半小时巡检',
  expanded,
  turns: [
    {
      key: '3',
      at: AT - 30 * 60_000,
      durationMs: 4_000,
      text: fullText('r0000000a', '06:30'),
      rows: [],
    },
    { key: '7', at: AT, durationMs: 26_500, text: fullText('r0000000b', '07:30'), rows: [] },
  ],
});

const occurrence = (): TimelineItem => ({
  kind: 'reminder-turn',
  key: 'reminder-turns:7',
  messageKey: '7',
  at: AT,
  durationMs: 26_500,
  text: fullText('r000000b', '07:30'),
});

const html = (item: TimelineItem) => renderToStaticMarkup(createElement(TimelineRow, { item }));

it('同一提醒的连续触发收成一行：label + 最近一次触发钟点 + 次数', () => {
  const out = html(group(false));
  expect(out).toContain('data-enso="reminder-turns"');
  expect(out).toContain('data-open="false"');
  expect(out).toContain('gtd 半小时巡检');
  expect(out).toContain(`triggered ${clock(AT)}`);
  expect(out).toContain('2 times');
});

it('聚合行默认不展示完整注入原文，也不展示每次的用时', () => {
  const out = html(group(false));
  expect(out).not.toContain('is due: you set it yourself');
  expect(out).not.toContain('巡检 GTD 半小时');
  expect(out).not.toContain('took');
});

it('展开后每一次触发的行给出完整原文、用时与逐次回退/复制', () => {
  const out = html(occurrence());
  expect(out).toContain('data-enso="reminder-turn"');
  expect(out).toContain(clock(AT));
  expect(out).toContain('took 26.5s');
  expect(out).toContain('is due: you set it yourself');
  expect(out).toContain('巡检 GTD 半小时');
  expect(out).toContain('copy-user-prompt');
});
