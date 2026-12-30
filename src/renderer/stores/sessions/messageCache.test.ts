import { shouldAbortStalledGeneration, stallHeartbeatAt } from '@shared/stallTimeout';
import { describe, expect, it } from 'vitest';
import {
  btwHotSessionIds,
  chatSurfaceBusy,
  chatTimelineActivity,
  evictColdMessages,
  evictStampedColdMessages,
  isBulkyAgentEvent,
  isMessageCacheHot,
  MAX_HOT_CONVERSATIONS,
  MESSAGE_CACHE_TTL_MS,
  needsHistoryHydration,
  nextColdEvictDelay,
  pruneSessionClocks,
  viewedConversationId,
} from './messageCache';

describe('messageCache', () => {
  it('viewed id prefers an existing tab over the parent', () => {
    expect(viewedConversationId('parent', 'child', (id) => id === 'child')).toBe('child');
    expect(viewedConversationId('parent', 'missing', (id) => id === 'parent')).toBe('parent');
    expect(viewedConversationId(null, undefined, () => false)).toBeNull();
  });

  it('current viewed session is always hot', () => {
    expect(isMessageCacheHot('a', 'a', {}, 1000)).toBe(true);
    expect(isMessageCacheHot('b', 'a', {}, 1000)).toBe(false);
  });

  it('recently viewed stays hot until TTL', () => {
    const last = { b: 1000 };
    expect(isMessageCacheHot('b', 'a', last, 1000 + MESSAGE_CACHE_TTL_MS - 1)).toBe(true);
    expect(isMessageCacheHot('b', 'a', last, 1000 + MESSAGE_CACHE_TTL_MS)).toBe(false);
  });

  it('extraHotIds 即使不是 viewed 也保持热', () => {
    const extra = new Set(['btw']);
    expect(isMessageCacheHot('btw', 'parent', {}, 1000, MESSAGE_CACHE_TTL_MS, extra)).toBe(true);
    expect(isMessageCacheHot('other', 'parent', {}, 1000, MESSAGE_CACHE_TTL_MS, extra)).toBe(false);
  });

  it('btwHotSessionIds 收集带 btwParentId 的会话', () => {
    expect(
      btwHotSessionIds({
        parent: {},
        btw: { btwParentId: 'parent' },
        child: { btwParentId: undefined },
      })
    ).toEqual(new Set(['btw']));
  });

  it('evicts stale message bodies, leaves hot and empty conversations', () => {
    const conversations = {
      hot: { messages: [{}], customEntries: [2] },
      stale: {
        messages: [{ timestamp: 3 }],
        customEntries: [4],
        historyLoading: true,
        historyLoadAttempted: true,
      },
      empty: { messages: [], customEntries: [], historyLoadAttempted: true },
    };
    const next = evictColdMessages(conversations, 'hot', { stale: 0 }, MESSAGE_CACHE_TTL_MS);
    expect(next.hot).toBe(conversations.hot);
    expect(next.empty).toBe(conversations.empty);
    expect(next.stale).toEqual({
      messages: [],
      customEntries: [],
      lastActiveAt: 3,
      historyBaseIndex: undefined,
      historyLoading: undefined,
      historyLoadAttempted: undefined,
    });
  });

  it('冷缓存驱逐正文时一并清掉残留的 syncStalled / historyLoadFailed', () => {
    const conversations: Record<
      string,
      {
        messages: { timestamp?: number }[];
        customEntries: unknown[];
        syncStalled?: boolean;
        historyLoadFailed?: boolean;
      }
    > = {
      hot: { messages: [{}], customEntries: [] },
      stale: {
        messages: [{ timestamp: 3 }],
        customEntries: [],
        syncStalled: true,
        historyLoadFailed: true,
      },
    };
    const next = evictColdMessages(conversations, 'hot', { stale: 0 }, MESSAGE_CACHE_TTL_MS);
    expect(next.stale.messages).toEqual([]);
    expect(next.stale.syncStalled).toBeUndefined();
    expect(next.stale.historyLoadFailed).toBeUndefined();
  });

  it('丢正文时留下最后活跃时刻，侧栏不回落到 createdAt', () => {
    type Body = {
      messages: { timestamp?: number }[];
      customEntries: unknown[];
      lastActiveAt?: number;
    };
    const conversations: Record<'fromMessage' | 'kept' | 'noTimestamp', Body> = {
      fromMessage: { messages: [{ timestamp: 1 }, { timestamp: 500 }], customEntries: [] },
      kept: { messages: [{ timestamp: 500 }], customEntries: [], lastActiveAt: 900 },
      noTimestamp: { messages: [{}], customEntries: [], lastActiveAt: 700 },
    };
    const next = evictColdMessages(
      conversations,
      null,
      { fromMessage: 0, kept: 0, noTimestamp: 0 },
      MESSAGE_CACHE_TTL_MS
    );
    expect(next.fromMessage.lastActiveAt).toBe(500);
    expect(next.kept.lastActiveAt).toBe(900);
    expect(next.noTimestamp.lastActiveAt).toBe(700);
  });

  it('requireStamp 不碰从未离开过、因而没有盖章的正文', () => {
    const conversations = {
      fresh: { messages: [{}], customEntries: [] },
      expired: { messages: [{}], customEntries: [3] },
    };
    const next = evictStampedColdMessages(
      conversations,
      'hot',
      { expired: 0 },
      MESSAGE_CACHE_TTL_MS
    );
    expect(next.fresh).toBe(conversations.fresh);
    expect(next.expired.messages).toEqual([]);
  });

  it('下次回收看最早离开的会话，不从最近一次切换重计满 TTL', () => {
    const ttl = 5_000;
    expect(nextColdEvictDelay({ old: 1_000, recent: 4_000 }, 'current', 4_500, ttl)).toBe(1_500);
    expect(nextColdEvictDelay({ old: 1_000 }, 'current', 6_000, ttl)).toBe(0);
    expect(nextColdEvictDelay({ current: 1_000 }, 'current', 9_000, ttl)).toBeNull();
    expect(nextColdEvictDelay({}, null, 9_000, ttl)).toBeNull();
    expect(nextColdEvictDelay({ btw: 1_000 }, 'current', 9_000, ttl, new Set(['btw']))).toBeNull();
  });

  it('drops clocks for deleted conversations', () => {
    const clocks = { keep: 1, gone: 2 };
    pruneSessionClocks(clocks, new Set(['keep']));
    expect(clocks).toEqual({ keep: 1 });
  });

  it('message-upsert and custom entries are bulky', () => {
    expect(isBulkyAgentEvent('message-upsert')).toBe(true);
    expect(isBulkyAgentEvent('session-custom-entry')).toBe(true);
    expect(isBulkyAgentEvent('status')).toBe(false);
  });
});

describe('hasAuthoritativeMessages', () => {
  it('optimistic-only timeline still needs a snapshot', async () => {
    const { hasAuthoritativeMessages } = await import('./messageCache');
    expect(hasAuthoritativeMessages([])).toBe(false);
    expect(hasAuthoritativeMessages([{ optimistic: true }])).toBe(false);
    expect(hasAuthoritativeMessages([{}, { optimistic: true }])).toBe(true);
  });
});

describe('needsHistoryHydration', () => {
  it('started 会话无权威消息且未 spawning 时需要补正文', () => {
    expect(
      needsHistoryHydration({
        started: true,
        sessionFile: undefined,
        messages: [],
        spawning: false,
      })
    ).toBe(true);
    expect(
      needsHistoryHydration({
        started: true,
        sessionFile: '/tmp/s.jsonl',
        messages: [{ optimistic: true }],
        spawning: false,
      })
    ).toBe(true);
  });

  it('草稿、已有正文、正在 spawn 都不闪加载', () => {
    expect(
      needsHistoryHydration({
        started: false,
        sessionFile: undefined,
        messages: [],
        spawning: false,
      })
    ).toBe(false);
    expect(
      needsHistoryHydration({
        started: true,
        sessionFile: '/tmp/s.jsonl',
        messages: [{}],
        spawning: false,
      })
    ).toBe(false);
    expect(
      needsHistoryHydration({ started: true, sessionFile: undefined, messages: [], spawning: true })
    ).toBe(false);
  });

  it('failed 不挡 jsonl 历史：运行态失败与历史可读是两回事，否则一次瞬时失败就永久空白', () => {
    expect(
      needsHistoryHydration({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        messages: [],
        spawning: false,
        status: 'failed',
      })
    ).toBe(true);
  });

  it('已尝试过读历史（含失败）就不再补，避免 Preparing 永久转圈', () => {
    expect(
      needsHistoryHydration({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        messages: [],
        spawning: false,
        status: 'failed',
        historyLoadAttempted: true,
      })
    ).toBe(false);
  });
});

describe('needsWorkerSnapshot', () => {
  it('已启动或可 resume 且未 failed 就要对齐 worker，半截权威正文也不例外', async () => {
    const { needsWorkerSnapshot } = await import('./messageCache');
    expect(
      needsWorkerSnapshot({
        started: true,
        sessionFile: '/tmp/s.jsonl',
        status: 'idle',
      })
    ).toBe(true);
    expect(
      needsWorkerSnapshot({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        status: 'idle',
      })
    ).toBe(true);
    expect(
      needsWorkerSnapshot({
        started: false,
        sessionFile: undefined,
        status: 'idle',
      })
    ).toBe(false);
    expect(
      needsWorkerSnapshot({
        started: true,
        sessionFile: '/tmp/s.jsonl',
        status: 'failed',
        messages: [{ optimistic: false }],
      })
    ).toBe(false);
  });

  it('failed 空窗且 worker 仍持有时要 snapshot，否则切回 coworker 只剩红字', async () => {
    const { needsWorkerSnapshot } = await import('./messageCache');
    expect(
      needsWorkerSnapshot({
        started: true,
        sessionFile: '/tmp/s.jsonl',
        status: 'failed',
        messages: [],
      })
    ).toBe(true);
    expect(
      needsWorkerSnapshot({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        status: 'failed',
        messages: [],
      })
    ).toBe(false);
  });
});

describe('stampViewDeparture', () => {
  it('离开时盖章，当前会话不写自己', async () => {
    const { stampViewDeparture } = await import('./messageCache');
    const last: Record<string, number> = { stay: 1 };
    stampViewDeparture(last, 'left', 'next', 9);
    expect(last).toEqual({ stay: 1, left: 9 });
    stampViewDeparture(last, null, 'next', 10);
    expect(last.left).toBe(9);
    stampViewDeparture(last, 'same', 'same', 11);
    expect(last.same).toBeUndefined();
  });
});

describe('chatSurfaceBusy', () => {
  it('尾巴上屏后不再锁输入，即使还在 spawn', () => {
    expect(
      chatSurfaceBusy({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        messages: [{}],
        spawning: true,
      })
    ).toBe(false);
    expect(
      chatSurfaceBusy({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        messages: [],
        spawning: true,
      })
    ).toBe(true);
    expect(
      chatSurfaceBusy({
        started: true,
        messages: [{}],
        spawning: false,
        status: 'running',
      })
    ).toBe(true);
  });

  it('时间线脚点：只有真实 running 算生成中，未确认发送不冒充模型运行', () => {
    expect(chatTimelineActivity({ messages: [{}], spawning: false, status: 'running' })).toBe(
      'working'
    );
    expect(
      chatTimelineActivity({ messages: [{ optimistic: true }], spawning: false, status: 'idle' })
    ).toBeNull();
    expect(
      chatTimelineActivity({ messages: [{ optimistic: true }], spawning: true, status: 'idle' })
    ).toBe('loading');
  });

  it.each(['idle', 'failed'])(
    '历史中残留拒收或未确认气泡时，%s 不显示无法停止的生成状态',
    (status) => {
      for (const deliveryRejected of [false, true]) {
        const conversation = {
          started: true,
          spawning: false,
          status,
          historyLoadAttempted: true,
          messages: [{}, { optimistic: true, deliveryRejected }],
        };
        expect(chatSurfaceBusy(conversation)).toBe(false);
        expect(chatTimelineActivity(conversation)).toBeNull();
        expect(chatTimelineActivity({ ...conversation, status: 'running' })).toBe('working');
      }
    }
  );

  it('时间线脚点：冷会话恢复（spawn / 读历史）是加载中，不是生成中', () => {
    expect(chatTimelineActivity({ messages: [{}], spawning: true, status: 'idle' })).toBe(
      'loading'
    );
    expect(
      chatTimelineActivity({
        started: false,
        sessionFile: '/tmp/s.jsonl',
        messages: [],
        spawning: false,
      })
    ).toBe('loading');
  });

  it('时间线脚点：空闲与空草稿无脚点', () => {
    expect(chatTimelineActivity({ messages: [{}], spawning: false, status: 'idle' })).toBeNull();
    expect(chatTimelineActivity({ started: false, messages: [], spawning: false })).toBeNull();
    expect(
      chatTimelineActivity({ messages: [], spawning: false, status: 'idle', historyLoading: true })
    ).toBe('loading');
  });
});

describe('tool-output 与运行态辅助表冷回收', () => {
  it('isBulkyAgentEvent 包含 tool-output', async () => {
    const { isBulkyAgentEvent } = await import('./messageCache');
    expect(isBulkyAgentEvent('tool-output')).toBe(true);
    expect(isBulkyAgentEvent('message-upsert')).toBe(true);
    expect(isBulkyAgentEvent('session-custom-entry')).toBe(true);
    expect(isBulkyAgentEvent('status')).toBe(false);
  });

  it('evictColdMessages 同时清空 toolOutputs/toolTodos/toolStartedAt/toolDeadlineAt/toolEnded/dispatchMainEvents', async () => {
    const { evictColdMessages, MESSAGE_CACHE_TTL_MS } = await import('./messageCache');
    const conversations: Record<
      string,
      {
        messages: { timestamp?: number }[];
        customEntries: unknown[];
        toolOutputs: Record<string, string>;
        toolTodos?: Record<string, { content: string; status: string }[]>;
        toolFileChanges?: Record<string, { path: string }[]>;
        toolStartedAt?: Record<string, number>;
        toolDeadlineAt?: Record<string, number>;
        toolEnded?: Record<string, string>;
        dispatchMainEvents?: Record<string, { dispatchId: string }>;
      }
    > = {
      active: {
        messages: [{ timestamp: 10 }],
        customEntries: [],
        toolOutputs: { t1: 'keep' },
      },
      cold: {
        messages: [],
        customEntries: [],
        toolOutputs: { t2: 'large stdout' },
        toolTodos: { t2: [{ content: 'x', status: 'pending' }] },
        toolFileChanges: { t2: [{ path: 'a.ts' }] },
        toolStartedAt: { t2: 100 },
        toolDeadlineAt: { t2: 200 },
        toolEnded: { t2: 'ok' },
        dispatchMainEvents: { d1: { dispatchId: 'd1' } },
      },
    };
    const next = evictColdMessages(
      conversations,
      'active',
      { cold: 1000 },
      1000 + MESSAGE_CACHE_TTL_MS + 1
    );
    expect(next.active.toolOutputs).toEqual({ t1: 'keep' });
    expect(next.cold.toolOutputs).toEqual({});
    expect(next.cold.toolTodos).toEqual({});
    expect(next.cold.toolFileChanges).toEqual({});
    expect(next.cold.toolStartedAt).toEqual({});
    expect(next.cold.toolDeadlineAt).toEqual({});
    expect(next.cold.toolEnded).toEqual({});
    expect(next.cold.dispatchMainEvents).toEqual({});
  });

  it('运行中的冷会话清正文时保留工具运行态，stallHeartbeatAt 仍看得到截止时间', () => {
    const runningCold = {
      messages: [{ timestamp: 1 }],
      customEntries: [] as unknown[],
      status: 'running' as const,
      lastOutputAt: 1_000,
      toolOutputs: { t2: 'large stdout' },
      toolTodos: { t2: [{ content: 'x', status: 'pending' }] },
      toolFileChanges: { t2: [{ path: 'a.ts' }] },
      toolStartedAt: { t2: 100 },
      toolDeadlineAt: { t2: 601_000 },
      toolEnded: { t2: 'ok' as const },
      dispatchMainEvents: { d1: { dispatchId: 'd1' } },
    };
    const next = evictColdMessages(
      {
        active: {
          messages: [{ timestamp: 10 }],
          customEntries: [],
          toolOutputs: { t1: 'keep' },
        },
        runningCold,
      },
      'active',
      { runningCold: 1_000 },
      1_000 + MESSAGE_CACHE_TTL_MS + 1
    );
    const cold = next.runningCold as typeof runningCold;
    expect(cold.messages).toEqual([]);
    expect(cold.toolOutputs).toEqual({ t2: 'large stdout' });
    expect(cold.toolTodos).toEqual({ t2: [{ content: 'x', status: 'pending' }] });
    expect(cold.toolFileChanges).toEqual({ t2: [{ path: 'a.ts' }] });
    expect(cold.toolStartedAt).toEqual({ t2: 100 });
    expect(cold.toolDeadlineAt).toEqual({ t2: 601_000 });
    expect(cold.toolEnded).toEqual({ t2: 'ok' });
    expect(cold.dispatchMainEvents).toEqual({});
    const heartbeat = stallHeartbeatAt(cold, {});
    expect(heartbeat).toBe(601_000);
    expect(
      shouldAbortStalledGeneration({
        status: cold.status,
        lastOutputAt: heartbeat,
        now: 200_000,
        timeoutMs: 120_000,
      })
    ).toBe(false);
  });
});

describe('MAX_HOT_CONVERSATIONS LRU cap', () => {
  it('TTL 内快速切换超过上限的会话时，立即驱逐最旧的非当前/非旁路会话正文', () => {
    expect(MAX_HOT_CONVERSATIONS).toBe(4);
    const make = (
      ts: number
    ): {
      messages: { timestamp?: number }[];
      customEntries: unknown[];
      lastActiveAt?: number;
    } => ({ messages: [{ timestamp: ts }], customEntries: [] });
    const conversations = {
      c1: make(1),
      c2: make(2),
      c3: make(3),
      c4: make(4),
      c5: make(5),
      current: make(6),
      btw: make(7),
    };
    const lastViewedAt = {
      c1: 1000,
      c2: 2000,
      c3: 3000,
      c4: 4000,
      c5: 5000,
    };
    const now = 5500; // 全部远未到 5 分钟 TTL
    const extraHot = new Set(['btw']);

    // current + 最近离开的 3 个 (c5, c4, c3) + extraHot (btw) 保热；c1, c2 超出上限立即变冷
    expect(
      isMessageCacheHot('current', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(true);
    expect(
      isMessageCacheHot('btw', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(true);
    expect(
      isMessageCacheHot('c5', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(true);
    expect(
      isMessageCacheHot('c4', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(true);
    expect(
      isMessageCacheHot('c3', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(true);
    expect(
      isMessageCacheHot('c2', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(false);
    expect(
      isMessageCacheHot('c1', 'current', lastViewedAt, now, MESSAGE_CACHE_TTL_MS, extraHot)
    ).toBe(false);

    const next = evictStampedColdMessages(
      conversations,
      'current',
      lastViewedAt,
      now,
      MESSAGE_CACHE_TTL_MS,
      extraHot
    );
    expect(next.current).toBe(conversations.current);
    expect(next.btw).toBe(conversations.btw);
    expect(next.c5).toBe(conversations.c5);
    expect(next.c4).toBe(conversations.c4);
    expect(next.c3).toBe(conversations.c3);
    expect(next.c2.messages).toEqual([]);
    expect(next.c1.messages).toEqual([]);
    expect(next.c1.lastActiveAt).toBe(1);
    expect(next.c2.lastActiveAt).toBe(2);
  });

  it('evictColdMessages 同样遵守 LRU 上限', () => {
    const conversations = {
      a: { messages: [{ timestamp: 1 }], customEntries: [] },
      b: { messages: [{ timestamp: 2 }], customEntries: [] },
      c: { messages: [{ timestamp: 3 }], customEntries: [] },
      d: { messages: [{ timestamp: 4 }], customEntries: [] },
      e: { messages: [{ timestamp: 5 }], customEntries: [] },
    };
    const next = evictColdMessages(
      conversations,
      'e',
      { a: 10, b: 20, c: 30, d: 40 },
      50,
      MESSAGE_CACHE_TTL_MS,
      undefined,
      3
    );
    // maxHot=3: e (viewed) + d, c (2 recent) kept; a, b evicted
    expect(next.e).toBe(conversations.e);
    expect(next.d).toBe(conversations.d);
    expect(next.c).toBe(conversations.c);
    expect(next.b.messages).toEqual([]);
    expect(next.a.messages).toEqual([]);
  });
});
