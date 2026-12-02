import { describe, expect, it } from 'vitest';
import {
  AUTO_RESTART_IDLE_MS,
  anyWindowFocused,
  countCatalogIdleBlocks,
  countPersistedQueuedMessages,
  countQueuedMessages,
  idleDurationMs,
  isAutoRestartBlocked,
  isTurnRestartBlocked,
  mergeIdleRestartBlocks,
  nextIdleSince,
  persistedConversations,
  remainingIdleMs,
  resolveAutoRestartMode,
  shouldAutoRestartForUpdate,
} from './idleRestart';

const ready = {
  mode: 'idle' as const,
  agentBusy: false,
  userActive: false,
  unsentDraft: false,
  queuedCount: 0,
  pendingAskCount: 0,
  pendingApprovalCount: 0,
  windowFocused: false,
  idleForMs: AUTO_RESTART_IDLE_MS,
};

describe('shouldAutoRestartForUpdate', () => {
  it('用户要求的「回合结束后重启」不看窗口焦点，只看回合、排队、提问与审批', () => {
    const focused = { ...ready, windowFocused: true };
    expect(isTurnRestartBlocked(focused)).toBe(false);
    for (const blocked of [
      { agentBusy: true },
      { queuedCount: 1 },
      { pendingAskCount: 1 },
      { pendingApprovalCount: 1 },
    ]) {
      expect(isTurnRestartBlocked({ ...ready, ...blocked })).toBe(true);
    }
  });

  it('空闲连续满 5 分钟才装', () => {
    expect(shouldAutoRestartForUpdate(ready)).toBe(true);
    expect(shouldAutoRestartForUpdate({ ...ready, idleForMs: AUTO_RESTART_IDLE_MS - 1 })).toBe(
      false
    );
  });

  it('关：不自动重启', () => {
    expect(shouldAutoRestartForUpdate({ ...ready, mode: 'off' })).toBe(false);
  });

  it('不等空闲：有 agent 在跑、排队、窗口在前台也不等满 5 分钟，直接重启', () => {
    const immediate = { ...ready, mode: 'immediate' as const, idleForMs: 0 };
    expect(shouldAutoRestartForUpdate(immediate)).toBe(true);
    expect(
      shouldAutoRestartForUpdate({
        ...immediate,
        agentBusy: true,
        queuedCount: 2,
        windowFocused: true,
      })
    ).toBe(true);
  });

  it('不等空闲：前台最近有输入、输入框有会丢的草稿、待答待审批（安全点保不住）时先等', () => {
    const immediate = { ...ready, mode: 'immediate' as const, idleForMs: 0 };
    for (const blocked of [
      { userActive: true },
      { unsentDraft: true },
      { pendingAskCount: 1 },
      { pendingApprovalCount: 1 },
    ]) {
      expect(isAutoRestartBlocked({ ...immediate, ...blocked })).toBe(true);
      expect(shouldAutoRestartForUpdate({ ...immediate, ...blocked })).toBe(false);
    }
  });

  it('旧版布尔开关迁移：开着的成「空闲时」，关着或没设的成「关」；新值原样保留', () => {
    expect(resolveAutoRestartMode({ autoRestartWhenIdle: true })).toBe('idle');
    expect(resolveAutoRestartMode({ autoRestartWhenIdle: false })).toBe('off');
    expect(resolveAutoRestartMode({})).toBe('off');
    expect(resolveAutoRestartMode(undefined)).toBe('off');
    expect(
      resolveAutoRestartMode({ autoRestartForUpdate: 'immediate', autoRestartWhenIdle: false })
    ).toBe('immediate');
    expect(
      resolveAutoRestartMode({ autoRestartForUpdate: 'bogus', autoRestartWhenIdle: true })
    ).toBe('idle');
  });

  it('running、队列、ask、审批、窗口焦点、近期输入、未发草稿都挡', () => {
    expect(isAutoRestartBlocked({ ...ready, agentBusy: true })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, queuedCount: 1 })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, pendingAskCount: 1 })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, pendingApprovalCount: 1 })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, windowFocused: true })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, userActive: true })).toBe(true);
    expect(isAutoRestartBlocked({ ...ready, unsentDraft: true })).toBe(true);
    expect(shouldAutoRestartForUpdate({ ...ready, queuedCount: 1 })).toBe(false);
    expect(shouldAutoRestartForUpdate({ ...ready, windowFocused: true })).toBe(false);
    expect(shouldAutoRestartForUpdate({ ...ready, userActive: true })).toBe(false);
    expect(shouldAutoRestartForUpdate({ ...ready, unsentDraft: true })).toBe(false);
  });

  it('queuedMessages 按条数计', () => {
    expect(countQueuedMessages([{ id: 'a' }])).toBe(1);
    expect(countQueuedMessages(undefined)).toBe(0);
  });

  it('catalog 与盘上队列都能计数', () => {
    expect(
      countCatalogIdleBlocks([
        { queued: [{ id: 'a' }], pendingAskCount: 1, pendingApprovalCount: 2 },
        { queued: [{ id: 'b' }, { id: 'c' }] },
      ])
    ).toEqual({ queuedCount: 3, pendingAskCount: 1, pendingApprovalCount: 2 });
    expect(
      countPersistedQueuedMessages({
        a: { queuedMessages: [{ id: '1' }] },
        b: { queuedMessages: [] },
      })
    ).toBe(1);
    expect(
      persistedConversations({
        'enso-conversations': { state: { conversations: { a: { queuedMessages: [1] } } } },
      })
    ).toEqual({ a: { queuedMessages: [1] } });
  });

  it('忙态打断连续空闲，恢复后从头计', () => {
    expect(nextIdleSince(10, true, 20)).toBeNull();
    expect(nextIdleSince(null, false, 30)).toBe(30);
    expect(nextIdleSince(30, false, 40)).toBe(30);
    expect(idleDurationMs(null, 40)).toBe(0);
    expect(idleDurationMs(30, 40)).toBe(10);
    expect(remainingIdleMs(null, 40)).toBeNull();
    expect(remainingIdleMs(0, AUTO_RESTART_IDLE_MS - 10)).toBe(10);
    expect(remainingIdleMs(0, AUTO_RESTART_IDLE_MS)).toBe(0);
  });

  it('多源忙态取最大，不把同一队列加两遍', () => {
    expect(
      mergeIdleRestartBlocks(
        { queuedCount: 2, pendingAskCount: 0, pendingApprovalCount: 1 },
        { queuedCount: 1, pendingAskCount: 3, pendingApprovalCount: 0 }
      )
    ).toEqual({ queuedCount: 2, pendingAskCount: 3, pendingApprovalCount: 1 });
    expect(mergeIdleRestartBlocks()).toEqual({
      queuedCount: 0,
      pendingAskCount: 0,
      pendingApprovalCount: 0,
    });
  });

  it('任一未销毁窗口聚焦即挡住', () => {
    expect(
      anyWindowFocused([
        { isDestroyed: () => true, isFocused: () => true },
        { isDestroyed: () => false, isFocused: () => false },
      ])
    ).toBe(false);
    expect(anyWindowFocused([{ isDestroyed: () => false, isFocused: () => true }])).toBe(true);
  });
});
