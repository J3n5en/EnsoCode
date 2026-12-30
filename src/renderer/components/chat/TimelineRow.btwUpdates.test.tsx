import { buildSideQuestionFirstMessage, SIDE_QUESTION_FORK_HEADER } from '@shared/btw';
import { formatQuoteBlock } from '@shared/quoteBlock';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({
  useI18n: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      key.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name])),
  }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) => select({}),
}));
vi.mock('@/stores/sessions', () => ({ useSessionsStore: () => null }));
vi.mock('./Markdown', () => ({ Markdown: () => null }));

const user = (text: string): Extract<TimelineItem, { kind: 'user' }> => ({
  kind: 'user',
  key: '4',
  text,
  images: [],
  timestamp: 1_700_000_000_000,
});

const html = (item: TimelineItem) => renderToStaticMarkup(createElement(TimelineRow, { item }));

describe('支线包装头与引用胶囊在用户气泡里的展示', () => {
  it('剥离 SIDE_QUESTION_FORK_HEADER 与可选父快照，只显示用户自己的提问', () => {
    const wrapped = buildSideQuestionFirstMessage('只看我的问题', {
      fallbackSnapshot: 'User: 主线程刚说的\nAssistant: 正在改 auth.test.ts',
    });
    const markup = html(user(wrapped));

    expect(wrapped).toContain(SIDE_QUESTION_FORK_HEADER);
    expect(markup).toContain('data-enso="message-user"');
    expect(markup).toContain('只看我的问题');
    expect(markup).not.toContain('SIDE QUESTION');
    expect(markup).not.toContain('主线程刚说的');
    expect(markup).not.toContain('parent-conversation');
  });

  it('兼容剥离旧版 <main-conversation-updates> 增量块', () => {
    const legacy =
      '<main-conversation-updates>\nUser: 旧版增量\n</main-conversation-updates>\n\n我的追问';
    const markup = html(user(legacy));
    expect(markup).toContain('我的追问');
    expect(markup).not.toContain('旧版增量');
    expect(markup).not.toContain('main-conversation-updates');
  });

  it('源自支线提问的 quote 块渲染可点击的 side-question-quote-pill', () => {
    const quoted = formatQuoteBlock({
      text: '**Q:** 缓存命中率\n**A:** 92%',
      sideQuestionId: 'sq-42',
      sideQuestionTitle: '缓存命中率排查',
    });
    const markup = html(user(`${quoted}\n按这个结论继续`));
    expect(markup).toContain('data-testid="side-question-quote-pill"');
    expect(markup).toContain('Side Question: 缓存命中率排查');
    expect(markup).toContain('按这个结论继续');
  });
});
