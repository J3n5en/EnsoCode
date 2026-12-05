import type { BotChat, Delegation } from '@shared/types/bot';
import { describe, expect, it } from 'vitest';
import { emptyProjection } from '@/stores/sessions/reducer';
import { evictColdBotState } from './coldEvict';
import type { BotSessions } from './projection';

function makeGroup(id: string): BotChat {
  return {
    id,
    kind: 'group',
    title: id,
    members: ['b1'],
    bossBotId: null,
    workspace: { kind: 'member-home' },
    routing: { mode: 'smart', maxHops: 4, maxTurnsPerBot: 3 },
    pinned: false,
    sessions: {
      b1: { conversationId: `conv-${id}`, cursor: 0 },
    },
    createdAt: 1,
    updatedAt: 1,
    version: 1,
  };
}

describe('evictColdBotState', () => {
  it('保留当前视图与最近 5 个群，回收其余冷群的时间线与会话', () => {
    const chats = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'].map(makeGroup);
    const timelines = Object.fromEntries(chats.map((c) => [c.id, { entries: [], lastSeq: 1 }]));
    const sessions: BotSessions = Object.fromEntries(
      chats.map((c) => [`conv-${c.id}`, { ...emptyProjection }])
    );

    const result = evictColdBotState({
      chats,
      view: { kind: 'chat', chatId: 'g7' },
      timelines,
      sessions,
      delegations: [],
      recentChatIds: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'],
    });

    expect(Object.keys(result.timelines).sort()).toEqual(['g3', 'g4', 'g5', 'g6', 'g7']);
    expect(Object.keys(result.sessions).sort()).toEqual([
      'conv-g3',
      'conv-g4',
      'conv-g5',
      'conv-g6',
      'conv-g7',
    ]);
    expect(result.evictedSessionIds.sort()).toEqual(['conv-g1', 'conv-g2']);
  });

  it('不回收运行中会话、有待审批会话以及进行中的委派子会话', () => {
    const chats = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'].map(makeGroup);
    const timelines = Object.fromEntries(chats.map((c) => [c.id, { entries: [], lastSeq: 1 }]));
    const sessions: BotSessions = {
      ...Object.fromEntries(chats.map((c) => [`conv-${c.id}`, { ...emptyProjection }])),
      'conv-g1': { ...emptyProjection, status: 'running' },
      'deleg-child': { ...emptyProjection },
    };
    const delegations = [
      {
        id: 'd1',
        chatId: 'g2',
        state: 'running',
        childConversationId: 'deleg-child',
      } as Delegation,
    ];

    const result = evictColdBotState({
      chats,
      view: { kind: 'chat', chatId: 'g6' },
      timelines,
      sessions,
      delegations,
      recentChatIds: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6'],
    });

    expect('g1' in result.timelines).toBe(true);
    expect('conv-g1' in result.sessions).toBe(true);
    expect('deleg-child' in result.sessions).toBe(true);
  });
});
