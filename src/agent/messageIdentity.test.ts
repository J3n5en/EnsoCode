import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { PRIVACY_MASK_ENTRY } from '@shared/privacyMask/report';
import { describe, expect, it } from 'vitest';
import { bindLiveMessageId } from './messageIdentity';
import { buildSessionDisplayMessages } from './sessionAdapter';

type MsgEntry = Extract<SessionEntry, { type: 'message' }>;

function msgEntry(
  id: string,
  role: 'user' | 'assistant',
  text: string,
  timestamp: number
): MsgEntry {
  return {
    type: 'message',
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role,
      timestamp,
      content: [{ type: 'text', text }],
      ...(role === 'assistant' ? { stopReason: 'stop' } : {}),
    },
  } as unknown as MsgEntry;
}

function compactionEntry(
  id: string,
  firstKeptEntryId: string | undefined,
  summary: string,
  timestamp: number
): SessionEntry {
  return {
    type: 'compaction',
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    summary,
    tokensBefore: 1000,
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
  } as unknown as SessionEntry;
}

describe('buildSessionDisplayMessages 稳定消息 id', () => {
  it('压缩补回的历史消息保留原 entry id，保留段沿用实时 id，摘要取 compaction id', () => {
    const oldUser = msgEntry('e-old-u', 'user', 'old q', 10);
    const oldAssistant = msgEntry('e-old-a', 'assistant', 'old a', 20);
    const summaryEntry = compactionEntry('e-comp', 'e-kept-u', 'SUMMARY', 30);
    const keptUser = msgEntry('e-kept-u', 'user', 'kept q', 40);
    const keptAssistant = msgEntry('e-kept-a', 'assistant', 'kept a', 50);
    const branch = [oldUser, oldAssistant, summaryEntry, keptUser, keptAssistant];
    const summaryMessage = {
      role: 'compactionSummary',
      summary: 'SUMMARY',
      tokensBefore: 1000,
      timestamp: 30,
    };
    const projectionEntries = [
      { sourceEntry: summaryEntry, messages: [summaryMessage] },
      { sourceEntry: keptUser, messages: [keptUser.message] },
      { sourceEntry: keptAssistant, messages: [keptAssistant.message] },
    ];
    const session = {
      messages: [summaryMessage, keptUser.message, keptAssistant.message],
      sessionManager: {
        getBranch: () => branch,
        buildSessionProjection: () => ({ entries: projectionEntries }),
      },
    } as never;
    // 实时路径下保留段已有 id，落盘后仍沿用同一个 id
    bindLiveMessageId(keptAssistant.message, 'live-kept-a');

    const displayed = buildSessionDisplayMessages(session) as {
      role: string;
      messageId?: string;
    }[];
    expect(displayed.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'compactionSummary',
      'user',
      'assistant',
    ]);
    expect(displayed.map((message) => message.messageId)).toEqual([
      'e-old-u',
      'e-old-a',
      'e-comp',
      'e-kept-u',
      'live-kept-a',
    ]);

    const again = buildSessionDisplayMessages(session) as { messageId?: string }[];
    expect(again.map((message) => message.messageId)).toEqual(
      displayed.map((message) => message.messageId)
    );
  });

  it('保留投影中 user 的 entryId 与 assistant 的 privacyMask，且脱敏克隆后仍保持原 liveMessageId', () => {
    const maskData = {
      at: 15,
      provider: 'p',
      model: 'm',
      source: 'session',
      report: {
        hits: [
          {
            kind: 'EMAIL',
            rule: 'email',
            action: 'mask',
            where: 'user',
            token: 'abcdefgh',
            preview: '…(11)',
            count: 1,
          },
        ],
        blocked: false,
        restored: 0,
      },
    };
    const oldUser = msgEntry('e-old-u', 'user', 'old q', 100);
    const oldMask = {
      type: 'custom',
      id: 'e-mask-1',
      parentId: null,
      timestamp: new Date(100).toISOString(),
      customType: PRIVACY_MASK_ENTRY,
      data: maskData,
    } as unknown as SessionEntry;
    const oldAssistant = msgEntry('e-old-a', 'assistant', 'old a', 100);
    const summaryEntry = compactionEntry('e-comp', 'e-kept-u', 'SUMMARY', 100);
    const keptUser = msgEntry('e-kept-u', 'user', 'kept q', 100);
    const keptMask = {
      type: 'custom',
      id: 'e-mask-2',
      parentId: null,
      timestamp: new Date(100).toISOString(),
      customType: PRIVACY_MASK_ENTRY,
      data: maskData,
    } as unknown as SessionEntry;
    const keptAssistant = msgEntry('e-kept-a', 'assistant', 'kept a', 100);
    const branch = [
      oldUser,
      oldMask,
      oldAssistant,
      summaryEntry,
      keptUser,
      keptMask,
      keptAssistant,
    ];
    const summaryMessage = {
      role: 'compactionSummary',
      summary: 'SUMMARY',
      tokensBefore: 1000,
      timestamp: 100,
    };
    const session = {
      messages: [summaryMessage, keptUser.message, keptAssistant.message],
      sessionManager: {
        getBranch: () => branch,
        buildSessionProjection: () => ({
          entries: [
            { sourceEntry: summaryEntry, messages: [summaryMessage] },
            { sourceEntry: keptUser, messages: [keptUser.message] },
            { sourceEntry: keptAssistant, messages: [keptAssistant.message] },
          ],
        }),
      },
    } as never;
    bindLiveMessageId(oldAssistant.message, 'live-old-a');
    bindLiveMessageId(keptUser.message, 'live-kept-u');
    bindLiveMessageId(keptAssistant.message, 'live-kept-a');

    const displayed = buildSessionDisplayMessages(session) as Array<{
      role: string;
      messageId?: string;
      entryId?: string;
      privacyMask?: unknown;
    }>;
    expect(displayed[0]).toMatchObject({ role: 'user', entryId: 'e-old-u', messageId: 'e-old-u' });
    expect(displayed[1]).toMatchObject({ role: 'assistant', messageId: 'live-old-a' });
    expect(displayed[1]?.privacyMask).toBeDefined();
    expect(displayed[2]).toMatchObject({ role: 'compactionSummary', messageId: 'e-comp' });
    expect(displayed[3]).toMatchObject({
      role: 'user',
      entryId: 'e-kept-u',
      messageId: 'live-kept-u',
    });
    expect(displayed[4]).toMatchObject({ role: 'assistant', messageId: 'live-kept-a' });
    expect(displayed[4]?.privacyMask).toBeDefined();
  });
});
