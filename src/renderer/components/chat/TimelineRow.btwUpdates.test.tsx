import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { prependBtwIncrementalContext } from '@shared/btw';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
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

const CONTEXT = 'User: 主线程刚说的\nAssistant: 正在改 auth.test.ts';

describe('旁路增量上下文不进用户气泡', () => {
  it('气泡只显示用户自己的问题，主会话增量仍留在原文里给模型', () => {
    const composed = prependBtwIncrementalContext(CONTEXT, '只看我的问题');
    const markup = html(user(composed));

    expect(composed.startsWith('<main-conversation-updates>')).toBe(true);
    expect(composed).toContain('主线程刚说的');
    expect(markup).toContain('data-enso="message-user"');
    expect(markup).toContain('只看我的问题');
    expect(markup).not.toContain('主线程刚说的');
    expect(markup).not.toContain('正在改 auth.test.ts');
    expect(markup).not.toContain('main-conversation-updates');
  });

  it('没有增量时原样显示问题，问题里的 User: 不会被当成增量剥掉', () => {
    const markup = html(user(prependBtwIncrementalContext('', 'User: 这是我的问题本身')));
    expect(markup).toContain('User: 这是我的问题本身');
  });

  it('只有增量、没有问题时气泡不展示主会话原文', () => {
    const markup = html(user(prependBtwIncrementalContext(CONTEXT, '  ')));
    expect(markup).not.toContain('主线程刚说的');
    expect(markup).not.toContain('main-conversation-updates');
  });
});
