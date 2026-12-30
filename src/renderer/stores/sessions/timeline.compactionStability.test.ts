import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, patchStreamingTimeline } from './timeline';

const user = (text: string, messageId: string, extra: Partial<ProjectedMessage> = {}) =>
  ({
    role: 'user',
    messageId,
    content: [{ type: 'text', text }],
    ...extra,
  }) as ProjectedMessage;

const assistant = (text: string, messageId: string) =>
  ({
    role: 'assistant',
    messageId,
    content: [{ type: 'text', text }],
    stopReason: 'stop',
  }) as ProjectedMessage;

describe('压缩状态切换的行身份稳定性', () => {
  it('摘要插入到保留消息之前不改写保留消息的行 key，只更新绝对 messageIndex', () => {
    const before = [
      user('old-q', 'm-u0'),
      assistant('old-a', 'm-a0'),
      user('kept-q', 'm-u1'),
      assistant('kept-a', 'm-a1'),
    ];
    const initial = buildTimeline(before, false);
    const initialKeys = new Map(
      initial.map((item) => [item.messageIndex, item.key] as const).filter(([i]) => i !== undefined)
    );
    expect(initialKeys.size).toBeGreaterThan(0);

    const summary = {
      role: 'compactionSummary',
      messageId: 'compact-1',
      content: [{ type: 'text', text: 'SUMMARY' }],
      tokensBefore: 9000,
    } as ProjectedMessage;
    const after = [before[0], before[1], summary, ...before.slice(2)];
    const next = buildTimeline(after, false, [], undefined, { compactionNoticeAt: after.length });

    for (const item of initial) {
      if (item.messageIndex === undefined) continue;
      const kept = next.find((candidate) => candidate.key === item.key);
      expect(kept, `missing stable key ${item.key}`).toBeDefined();
      expect(kept?.messageIndex).toBe(item.messageIndex + (item.messageIndex! >= 2 ? 1 : 0));
    }
    const summaryItem = next.find((item) => item.kind === 'compaction');
    expect(summaryItem).toMatchObject({ key: 'compaction:compact-1', messageIndex: 2 });
    expect(summaryItem?.key).not.toBe(next.find((item) => item.kind === 'user')?.key);
    expect(next.some((item) => item.kind === 'compaction-notice')).toBe(true);
  });

  it('queued → running 只更新状态行内容，不更换行 key', () => {
    const messages = [user('q', 'm-u0'), assistant('a', 'm-a0')];
    const queued = buildTimeline(messages, false, [], undefined, { compaction: 'queued' });
    const running = buildTimeline(messages, false, [], undefined, { compaction: 'running' });
    const q = queued.find((item) => item.kind === 'compaction-progress');
    const r = running.find((item) => item.kind === 'compaction-progress');
    expect(q?.key).toBe('compaction-progress');
    expect(r?.key).toBe('compaction-progress');
    expect(q).toMatchObject({ state: 'queued' });
    expect(r).toMatchObject({ state: 'running' });
  });

  it('压缩摘要出现后流式补丁仍按稳定 key 命中已有末行', () => {
    const summary = {
      role: 'compactionSummary',
      messageId: 'compact-1',
      content: [{ type: 'text', text: 'S' }],
      tokensBefore: 10,
    } as ProjectedMessage;
    const streaming1 = {
      role: 'assistant',
      messageId: 'm-a1',
      stopReason: 'pending',
      content: [{ type: 'text', text: 'hel' }],
    } as ProjectedMessage;
    const messages = [summary, user('q', 'm-u0'), streaming1];
    const previous = buildTimeline(messages, true);
    const streaming2 = {
      ...streaming1,
      content: [{ type: 'text', text: 'hello' }],
    } as ProjectedMessage;
    const patched = patchStreamingTimeline(previous, [...messages.slice(0, -1), streaming2], true);
    expect(patched).not.toBeNull();
    const last = patched?.findLast((item) => item.kind === 'text');
    expect(last).toMatchObject({ key: 'm:m-a1-0', text: 'hello', messageIndex: 2 });
  });

  it('compaction-notice 使用稳定摘要 key 而非位置下标', () => {
    const summary = {
      role: 'compactionSummary',
      messageId: 'compact-1',
      content: [{ type: 'text', text: 'SUMMARY' }],
      tokensBefore: 9000,
    } as ProjectedMessage;
    const messages = [user('old-q', 'm-u0'), summary, user('kept-q', 'm-u1')];
    const items = buildTimeline(messages, false, [], undefined, {
      compactionNoticeAt: messages.length,
    });
    const notice = items.find((item) => item.kind === 'compaction-notice');
    expect(notice?.key).toBe('compaction-notice:compaction:compact-1');
  });

  it('换代前的旧代消息行剥离 messageIndex，不指向当前代下标', () => {
    const items = buildTimeline([user('current-q', 'm-cur')], false, [], undefined, {
      priorGenerations: [
        user('prior-q', 'm-prior-u'),
        assistant('prior-a', 'm-prior-a'),
        { kind: 'generation', at: 100, generationIndex: 1 },
      ],
    });
    const priorUser = items.find((item) => item.kind === 'user' && item.text === 'prior-q');
    const priorText = items.find((item) => item.kind === 'text' && item.text === 'prior-a');
    const currentUser = items.find((item) => item.kind === 'user' && item.text === 'current-q');
    expect(priorUser?.key).toBe('prior-0-m:m-prior-u');
    expect(priorUser?.messageIndex).toBeUndefined();
    expect(priorText?.messageIndex).toBeUndefined();
    expect(currentUser?.messageIndex).toBe(0);
  });

  it('异常重复 messageId 仍产出互不冲突的唯一行 key', () => {
    const items = buildTimeline(
      [user('first', 'dup-id'), user('second', 'dup-id'), assistant('reply', 'dup-id')],
      false
    );
    const keys = items.map((item) => item.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(items.map((item) => item.messageIndex)).toEqual([0, 1, 2]);
  });
});
