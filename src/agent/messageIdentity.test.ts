import type { SessionEntry } from '@earendil-works/pi-coding-agent';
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
});
