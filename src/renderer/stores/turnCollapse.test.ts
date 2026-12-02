import { beforeEach, describe, expect, it, vi } from 'vitest';

// zustand persist 需要 localStorage；node 环境下装一份内存实现，测试可以读回写入的内容
const storage = vi.hoisted(() => {
  const memory = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
      removeItem: (key: string) => {
        memory.delete(key);
      },
    },
  });
  return memory;
});

import {
  EMPTY_TURN_OVERRIDES,
  readAutoCollapseFirstPaint,
  TURN_COLLAPSE_LIMIT,
  turnOverridesFor,
  useTurnCollapseStore,
  writeAutoCollapseFirstPaint,
} from './turnCollapse';

const store = () => useTurnCollapseStore.getState();

beforeEach(() => {
  storage.clear();
  useTurnCollapseStore.setState({ byConversation: {}, toolRowsByConversation: {} });
});

describe('轮次折叠态按会话记', () => {
  it('只记用户显式操作过的轮次，会话之间互不影响', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    store().setTurnCollapsed('c2', 'entry-a', false);

    expect(store().byConversation.c1).toEqual({ 'entry-a': true });
    expect(store().byConversation.c2).toEqual({ 'entry-a': false });
    expect(turnOverridesFor(store().byConversation.c1).get('entry-a')).toBe(true);
    expect(turnOverridesFor(store().byConversation.c3)).toBe(EMPTY_TURN_OVERRIDES);
  });

  it('同一轮次重复操作只留最后一个状态，且不产生多余写入', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    const first = store().byConversation;
    store().setTurnCollapsed('c1', 'entry-a', true);
    // 状态没变就不换引用：避免每帧重算折叠
    expect(store().byConversation).toBe(first);

    store().setTurnCollapsed('c1', 'entry-a', false);
    expect(store().byConversation.c1).toEqual({ 'entry-a': false });
  });

  it('删会话时一并清掉，不会给已删除的会话留记录', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    store().setTurnCollapsed('c2', 'entry-b', true);

    store().forgetConversation('c1');

    expect(store().byConversation.c1).toBeUndefined();
    expect(store().byConversation.c2).toEqual({ 'entry-b': true });
  });

  it('历史很长的会话不会无限增长：超出上限丢最早写入的记录', () => {
    for (let i = 0; i < TURN_COLLAPSE_LIMIT + 5; i++) {
      store().setTurnCollapsed('c1', `entry-${i}`, true);
    }
    const kept = store().byConversation.c1;
    expect(Object.keys(kept)).toHaveLength(TURN_COLLAPSE_LIMIT);
    // 最早写入的 5 条被丢掉，最近写入的都还在
    expect(kept['entry-0']).toBeUndefined();
    expect(kept['entry-4']).toBeUndefined();
    expect(kept['entry-5']).toBe(true);
    expect(kept[`entry-${TURN_COLLAPSE_LIMIT + 4}`]).toBe(true);
  });

  it('写进 localStorage，重开应用还能读回', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    const raw = storage.get('enso-turn-collapse');
    expect(raw).toBeTruthy();
    expect(JSON.parse(String(raw))).toMatchObject({
      state: { byConversation: { c1: { 'entry-a': true } } },
    });
  });
});

describe('轮次折叠默认值的首帧快照', () => {
  it('写过的值能读回，没写过或坏值返回 null', () => {
    expect(readAutoCollapseFirstPaint()).toBeNull();

    writeAutoCollapseFirstPaint(true);
    expect(readAutoCollapseFirstPaint()).toBe(true);

    writeAutoCollapseFirstPaint(false);
    expect(readAutoCollapseFirstPaint()).toBe(false);

    storage.set('enso-auto-collapse-turns', 'yes');
    expect(readAutoCollapseFirstPaint()).toBeNull();
  });
});

describe('带图工具行的收起选择', () => {
  const rows = (conversationId: string) => store().toolRowsByConversation[conversationId] ?? {};

  it('收起记一笔、重新点开清掉，会话之间互不影响', () => {
    store().setToolRowCollapsed('c1', 'call-a', true);
    expect(rows('c1')).toEqual({ 'call-a': true });
    expect(rows('c2')).toEqual({});

    store().setToolRowCollapsed('c1', 'call-a', false);
    expect(rows('c1')).toEqual({});
  });

  it('单会话收起记录封顶：超出上限丢最早收起的', () => {
    for (let i = 0; i < TURN_COLLAPSE_LIMIT + 5; i++) {
      store().setToolRowCollapsed('c1', `call-${i}`, true);
    }
    const kept = rows('c1');
    expect(Object.keys(kept)).toHaveLength(TURN_COLLAPSE_LIMIT);
    expect(kept['call-4']).toBeUndefined();
    expect(kept['call-5']).toBe(true);
    expect(kept[`call-${TURN_COLLAPSE_LIMIT + 4}`]).toBe(true);
  });

  it('删会话时连轮次折叠态一起清掉', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    store().setToolRowCollapsed('c1', 'call-a', true);
    store().setToolRowCollapsed('c2', 'call-b', true);

    store().forgetConversation('c1');

    expect(store().byConversation.c1).toBeUndefined();
    expect(rows('c1')).toEqual({});
    expect(rows('c2')).toEqual({ 'call-b': true });
  });

  it('和轮次折叠态落同一份 localStorage，重开应用还能读回', () => {
    store().setToolRowCollapsed('c1', 'call-a', true);
    expect(JSON.parse(String(storage.get('enso-turn-collapse')))).toMatchObject({
      state: { toolRowsByConversation: { c1: { 'call-a': true } } },
    });
  });
});
