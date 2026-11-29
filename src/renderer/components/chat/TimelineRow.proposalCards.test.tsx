import type { SecretaryProposal } from '@shared/types/secretary';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { foldTimeline, type TimelineItem } from '@/stores/sessions/timeline';
import { textItem, userItem } from '@/stores/sessions/timeline.testUtils';
import { TimelineRow } from './TimelineRow';

vi.mock('@/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, locale: 'en' }),
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: object) => unknown) =>
    select({ projects: [], compactReadOnlyTools: false, expandLiveEdits: false }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select: (state: object) => unknown) =>
    select({ activeId: 'sec', conversations: {}, selectConversation: () => undefined }),
}));

const proposal = (
  id: string,
  kind: 'skill' | 'profile',
  status: SecretaryProposal['status'],
  name: string
): SecretaryProposal =>
  ({
    id,
    secretaryConversationId: 'sec',
    createdAt: 1,
    updatedAt: 1,
    status,
    kind,
    draft:
      kind === 'skill'
        ? { name, description: `${name} 的用途`, body: '# 步骤' }
        : { name, maxRunningDispatches: 3, patrolEnabled: true },
  }) as SecretaryProposal;

const proposals: Record<string, SecretaryProposal> = {
  'sk-ali': proposal('sk-ali', 'skill', 'succeeded', 'ali-deploy'),
  'sk-merge': proposal('sk-merge', 'skill', 'pending', 'secretary-dispatch-and-merge'),
  'sk-a': proposal('sk-a', 'skill', 'pending', 'skill-a'),
  'sk-b': proposal('sk-b', 'skill', 'pending', 'skill-b'),
  'pf-1': proposal('pf-1', 'profile', 'pending', '小安'),
};

vi.mock('@/stores/secretary', () => ({
  focusedSecretaryId: () => undefined,
  useSecretaryStore: (select: (state: object) => unknown) =>
    select({
      secretary: { board: { todos: [] }, proposals },
      states: {},
      resolving: {},
      resolveProposal: () => undefined,
    }),
}));
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => text }));

function propose(key: string, name: string, proposalId: string): TimelineItem {
  return {
    kind: 'tool',
    key,
    name,
    summary: name,
    args: { name: proposalId },
    output: JSON.stringify({ status: 'awaiting_confirmation', proposalId }),
    state: 'ok',
    edits: null,
  } as TimelineItem;
}

/** 秘书会话一整轮：走真实的折叠，再逐行画出来 */
function renderTurn(tools: TimelineItem[]): string {
  const items = [userItem('u'), ...tools, textItem('answer')];
  const folded = foldTimeline(items, false, new Set(), { readableToolCards: true });
  return folded
    .map((item) =>
      renderToStaticMarkup(createElement(TimelineRow, { item, secretarySession: true }))
    )
    .join('\n');
}

const cardCount = (markup: string) => markup.match(/data-enso="secretary-proposal"/g)?.length ?? 0;
const confirmButtons = (markup: string) => markup.match(/>Confirm</g)?.length ?? 0;

describe('同一轮里的多张确认卡', () => {
  it('连续两次 skill_propose：两张卡都画出来，已确认的显示已保存，待确认的能点确认', () => {
    const markup = renderTurn([
      propose('t1', 'skill_propose', 'sk-ali'),
      propose('t2', 'skill_propose', 'sk-merge'),
    ]);
    expect(cardCount(markup)).toBe(2);
    expect(markup).toContain('ali-deploy');
    expect(markup).toContain('secretary-dispatch-and-merge');
    expect(markup).toContain('Skill saved');
    expect(confirmButtons(markup)).toBe(1);
  });

  it('两张都待确认时各有一组确认按钮，顺序与调用顺序一致', () => {
    const markup = renderTurn([
      propose('t1', 'skill_propose', 'sk-a'),
      propose('t2', 'skill_propose', 'sk-b'),
    ]);
    expect(cardCount(markup)).toBe(2);
    expect(confirmButtons(markup)).toBe(2);
    expect(markup.indexOf('skill-a')).toBeLessThan(markup.indexOf('skill-b'));
  });

  it('同一轮里不同类的卡（技能 + 秘书档案）各自一张', () => {
    const markup = renderTurn([
      propose('t1', 'skill_propose', 'sk-a'),
      propose('t2', 'secretary_profile_propose', 'pf-1'),
    ]);
    expect(cardCount(markup)).toBe(2);
    expect(markup).toContain('skill-a');
    expect(markup).toContain('小安');
    expect(confirmButtons(markup)).toBe(2);
  });

  it('第二次调用复用了同一张卡（同一个 proposalId）时只画一张', () => {
    const markup = renderTurn([
      propose('t1', 'skill_propose', 'sk-a'),
      propose('t2', 'skill_propose', 'sk-a'),
    ]);
    expect(cardCount(markup)).toBe(1);
  });
});
