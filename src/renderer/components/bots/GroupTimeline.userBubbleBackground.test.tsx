import type { BotChat, GroupEntry } from '@shared/types/bot';
import { parseHTML } from 'linkedom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { GroupTimeline } from './GroupTimeline';

vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: (select: (state: { skills: [] }) => unknown) => select({ skills: [] }),
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: (select?: (state: object) => unknown) =>
    select ? select({ conversations: {} }) : null,
}));
vi.mock('@/stores/bots', () => ({
  useBotsStore: (
    select: (state: {
      chats: [];
      bots: [];
      queue: [];
      tasks: Record<string, never>;
      sessions: Record<string, never>;
    }) => unknown
  ) => select({ chats: [], bots: [], queue: [], tasks: {}, sessions: {} }),
}));
vi.mock('@/components/chat/Markdown', () => ({
  Markdown: () => null,
}));
vi.mock('./ArtifactCards', () => ({ ArtifactCards: () => null }));
vi.mock('./BotAvatar', () => ({ BotAvatar: () => null }));
vi.mock('./BotLiveStatus', () => ({ BotLiveStatus: () => null }));
vi.mock('./BotPresence', () => ({ PresenceAvatar: () => null }));
vi.mock('./DelegationCard', () => ({ DelegationCard: () => null }));
vi.mock('./QueuedInterjections', () => ({ QueuedInterjections: () => null }));
vi.mock('./RoutineCards', () => ({ RoutineProposalCard: () => null }));
vi.mock('./SilenceNote', () => ({ SilenceNote: () => null }));

describe('GroupTimeline 背景图用户气泡', () => {
  it('群聊里用户发出的消息气泡标记 data-slot="user-bubble"', () => {
    const chat = {
      id: 'chat-1',
      kind: 'group',
      title: 'Test group',
      memberIds: [],
      createdAt: 1,
      updatedAt: 1,
    } as unknown as BotChat;
    const entry: GroupEntry = {
      id: 'e-1',
      seq: 1,
      kind: 'human',
      text: '群里发一条消息',
      mentions: [],
      at: 1_700_000_000_000,
    };
    const markup = renderToStaticMarkup(
      createElement(GroupTimeline, {
        chat,
        bots: new Map(),
        timeline: {
          entries: [entry],
          hasOlder: false,
          lastSeq: 1,
          loading: false,
        },
        runtime: undefined,
        delegations: [],
        onLoadOlder: () => {},
        onLoadNewer: () => {},
        onLoadAround: async () => {},
        onJumpLatest: () => {},
        onOpenConversation: () => {},
        onOpenLive: () => {},
      })
    );
    const doc = parseHTML(`<html><body>${markup}</body></html>`).document;
    const bubble = doc.querySelector('[data-slot="user-bubble"]');
    expect(bubble).not.toBeNull();
    expect(bubble?.textContent).toContain('群里发一条消息');
  });
});
