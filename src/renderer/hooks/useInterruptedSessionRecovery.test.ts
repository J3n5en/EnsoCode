import type { InterruptedTurn } from '@shared/exitInterrupt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/toast', () => ({ addToast: vi.fn() }));
vi.mock('@/i18n', () => ({ useI18n: () => ({ t: (k: string) => k }) }));
vi.mock('@/lib/rendererRole', () => ({ isLeaderRenderer: () => true }));
vi.mock('@/stores/oauthCredentials', () => ({
  useOauthCredentialStore: {
    getState: () => ({ snapshot: { availability: { status: 'ready' } } }),
    subscribe: () => () => {},
  },
}));
vi.mock('@/stores/sessions', () => ({
  useSessionsStore: {
    getState: () => ({ conversations: {}, retryInterrupted: vi.fn() }),
    setState: vi.fn(),
    subscribe: () => () => {},
    persist: { hasHydrated: () => true },
  },
}));
vi.mock('@/stores/settings', () => ({
  useSettingsStore: {
    subscribe: () => () => {},
    persist: { hasHydrated: () => true },
  },
}));

import {
  CRASH_AUTO_RESUME_SETTLE_DELAY_MS,
  CRASH_AUTO_RESUME_WINDOW_MS,
  CRASH_LOOP_MAX_RECOVERIES,
  CRASH_LOOP_WINDOW_MS,
  planInterruptedTurnRecovery,
  readCrashRecoveryHistory,
  writeCrashRecoveryHistory,
} from './useInterruptedSessionRecovery';

const MIN = 60_000;
const HOUR = 60 * MIN;

function turn(conversationId: string, exitAt: number): InterruptedTurn {
  return {
    conversationId,
    exitAt,
    kind: 'quit',
    unfinishedTools: [],
  };
}

describe('useInterruptedSessionRecovery — planInterruptedTurnRecovery', () => {
  const now = 1_750_000_000_000;

  it('2 小时内的可恢复会话允许自动续跑并记录恢复时间戳', () => {
    const plan = planInterruptedTurnRecovery(
      [turn('c1', now - 30 * MIN), turn('c2', now - 2 * HOUR)],
      {
        c1: { status: 'interrupted', sessionFile: '/sessions/c1.jsonl' },
        c2: { status: 'interrupted', sessionFile: '/sessions/c2.jsonl' },
      },
      {},
      now
    );

    expect(plan.autoResumeIds).toEqual(['c1', 'c2']);
    expect(plan.manualOnlyIds).toEqual([]);
    expect(plan.nextHistory.c1).toEqual([now]);
    expect(plan.nextHistory.c2).toEqual([now]);
  });

  it('超过 2 小时窗口的会话不自动续跑，退回手动 interrupted 状态', () => {
    const plan = planInterruptedTurnRecovery(
      [turn('stale', now - CRASH_AUTO_RESUME_WINDOW_MS - 1_000)],
      {
        stale: { status: 'interrupted', sessionFile: '/sessions/stale.jsonl' },
      },
      {},
      now
    );

    expect(plan.autoResumeIds).toEqual([]);
    expect(plan.manualOnlyIds).toEqual(['stale']);
  });

  it('同一会话 10 分钟内恢复达到 >= 2 次时触发防崩溃循环保护，停止自动续跑', () => {
    const history = {
      loopy: [now - 8 * MIN, now - 3 * MIN],
      healthy: [now - 5 * MIN],
    };
    const plan = planInterruptedTurnRecovery(
      [turn('loopy', now - 10_000), turn('healthy', now - 10_000)],
      {
        loopy: { status: 'interrupted', sessionFile: '/sessions/loopy.jsonl' },
        healthy: { status: 'interrupted', sessionFile: '/sessions/healthy.jsonl' },
      },
      history,
      now
    );

    expect(CRASH_LOOP_MAX_RECOVERIES).toBe(2);
    expect(CRASH_LOOP_WINDOW_MS).toBe(10 * MIN);
    expect(CRASH_AUTO_RESUME_SETTLE_DELAY_MS).toBe(10_000);
    expect(plan.autoResumeIds).toEqual(['healthy']);
    expect(plan.manualOnlyIds).toEqual(['loopy']);
    expect(plan.nextHistory.healthy).toEqual([now - 5 * MIN, now]);
    expect(plan.nextHistory.loopy).toEqual([now - 8 * MIN, now - 3 * MIN]);
  });

  it('超过 10 分钟窗口的旧恢复记录会被清理，不再触发防循环熔断', () => {
    const history = {
      recovered: [now - 15 * MIN, now - 11 * MIN],
    };
    const plan = planInterruptedTurnRecovery(
      [turn('recovered', now - 5_000)],
      {
        recovered: { status: 'interrupted', sessionFile: '/sessions/recovered.jsonl' },
      },
      history,
      now
    );

    expect(plan.autoResumeIds).toEqual(['recovered']);
    expect(plan.nextHistory.recovered).toEqual([now]);
  });

  it('最后一条回复是被中止的（用户按了停止，应用随后被杀）：只提示，不自己跑起来', () => {
    const plan = planInterruptedTurnRecovery(
      [{ ...turn('stopped', now - 5_000), replyAborted: true }],
      { stopped: { status: 'interrupted', sessionFile: '/sessions/stopped.jsonl' } },
      {},
      now
    );
    expect(plan.autoResumeIds).toEqual([]);
    expect(plan.manualOnlyIds).toEqual(['stopped']);
    expect(plan.nextHistory.stopped).toBeUndefined();
  });

  it('缺少 sessionFile 或 main 驱动的会话不自动续跑，running 会话跳过', () => {
    const plan = planInterruptedTurnRecovery(
      [
        turn('no-file', now - 5_000),
        turn('main-driven', now - 5_000),
        turn('already-running', now - 5_000),
      ],
      {
        'no-file': { status: 'interrupted' },
        'main-driven': { status: 'interrupted', sessionFile: '/s/m.jsonl', driver: 'main' },
        'already-running': { status: 'running', sessionFile: '/s/r.jsonl' },
      },
      {},
      now
    );

    expect(plan.autoResumeIds).toEqual([]);
    expect(plan.manualOnlyIds).toEqual(['no-file', 'main-driven']);
  });
});

describe('crash recovery localStorage persistence', () => {
  const store = new Map<string, string>();
  const originalStorage = globalThis.localStorage;

  beforeEach(() => {
    store.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalStorage,
    });
  });

  it('持久化读写崩溃恢复历史并清理过期记录', () => {
    const now = 1_750_000_000_000;
    writeCrashRecoveryHistory({
      c1: [now - 12 * MIN, now - 2 * MIN],
      old: [now - 20 * MIN],
    });
    expect(readCrashRecoveryHistory(now)).toEqual({
      c1: [now - 2 * MIN],
    });
  });
});
