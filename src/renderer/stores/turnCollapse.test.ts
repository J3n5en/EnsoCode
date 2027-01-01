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
  readAutoCollapseOldTurnsFirstPaint,
  readPureModeFirstPaint,
  TURN_COLLAPSE_LIMIT,
  turnOverridesFor,
  useTurnCollapseStore,
  writeAutoCollapseFirstPaint,
  writeAutoCollapseOldTurnsFirstPaint,
  writePureModeFirstPaint,
} from './turnCollapse';

const store = () => useTurnCollapseStore.getState();

beforeEach(() => {
  storage.clear();
  useTurnCollapseStore.setState({
    byConversation: {},
    toolRowsByConversation: {},
    pureModeByConversation: {},
    recent: [],
  });
});

function persisted(): {
  byConversation?: Record<string, unknown>;
  toolRowsByConversation?: Record<string, unknown>;
  recent?: string[];
} {
  const raw = storage.get('enso-turn-collapse');
  if (!raw) return {};
  return (JSON.parse(raw) as { state?: ReturnType<typeof persisted> }).state ?? {};
}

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

  it('批量设置多个轮次的折叠态，只写变化项并保持最近会话顺序', () => {
    store().setTurnCollapsed('c1', 'entry-a', true);
    const before = store().byConversation;
    store().setTurnsCollapsed('c1', [], true);
    store().setTurnsCollapsed('c1', ['entry-a'], true);
    expect(store().byConversation).toBe(before);

    store().setTurnsCollapsed('c1', ['entry-a', 'entry-b', 'entry-c'], true);
    expect(store().byConversation.c1).toEqual({
      'entry-a': true,
      'entry-b': true,
      'entry-c': true,
    });
    expect(JSON.parse(String(storage.get('enso-turn-collapse')))).toMatchObject({
      state: { byConversation: { c1: { 'entry-b': true, 'entry-c': true } } },
    });

    store().setTurnsCollapsed('c1', ['entry-a', 'entry-b'], false);
    expect(store().byConversation.c1).toEqual({
      'entry-a': false,
      'entry-b': false,
      'entry-c': true,
    });
  });

  it('批量设置也遵守单会话记录上限，超出丢最早写入的', () => {
    const ids = Array.from({ length: TURN_COLLAPSE_LIMIT + 5 }, (_, i) => `entry-${i}`);
    store().setTurnsCollapsed('c1', ids, true);
    const kept = store().byConversation.c1;
    expect(Object.keys(kept)).toHaveLength(TURN_COLLAPSE_LIMIT);
    expect(kept['entry-0']).toBeUndefined();
    expect(kept['entry-4']).toBeUndefined();
    expect(kept['entry-5']).toBe(true);
    expect(kept[`entry-${TURN_COLLAPSE_LIMIT + 4}`]).toBe(true);
  });

  it('批量写入超限时刷新本次批量的键序，不会把此前已记录的最新轮次挤掉', () => {
    const older = Array.from({ length: TURN_COLLAPSE_LIMIT }, (_, i) => `entry-${i}`);

    // 场景一：最新轮次此前已手动收起（与本次目标值相同），批量收起全部轮次时不能把它淘汰
    store().setTurnCollapsed('c1', 'entry-latest', true);
    store().setTurnsCollapsed('c1', [...older, 'entry-latest'], true);
    const keptSame = store().byConversation.c1;
    expect(Object.keys(keptSame)).toHaveLength(TURN_COLLAPSE_LIMIT);
    expect(keptSame['entry-latest']).toBe(true);
    expect(keptSame['entry-0']).toBeUndefined();

    // 场景二：最新轮次此前已记录相反状态，批量覆盖时同样按本次顺序排到末尾
    store().setTurnCollapsed('c2', 'entry-latest', false);
    store().setTurnsCollapsed('c2', [...older, 'entry-latest'], true);
    const keptFlipped = store().byConversation.c2;
    expect(Object.keys(keptFlipped)).toHaveLength(TURN_COLLAPSE_LIMIT);
    expect(keptFlipped['entry-latest']).toBe(true);
    expect(keptFlipped['entry-0']).toBeUndefined();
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

  it('旧轮次默认折叠的开关与时限一起镜像，坏值/未知时限安全回落', () => {
    expect(readAutoCollapseOldTurnsFirstPaint()).toBeNull();

    writeAutoCollapseOldTurnsFirstPaint(true, 168);
    expect(readAutoCollapseOldTurnsFirstPaint()).toEqual({ enabled: true, hours: 168 });

    writeAutoCollapseOldTurnsFirstPaint(false, 6);
    expect(readAutoCollapseOldTurnsFirstPaint()).toEqual({ enabled: false, hours: 6 });

    writeAutoCollapseOldTurnsFirstPaint(true, 999);
    expect(readAutoCollapseOldTurnsFirstPaint()).toEqual({ enabled: true, hours: 24 });

    storage.set('enso-auto-collapse-old-turns', '{bad json');
    expect(readAutoCollapseOldTurnsFirstPaint()).toBeNull();
    storage.set('enso-auto-collapse-old-turns', JSON.stringify({ enabled: 'yes', hours: 6 }));
    expect(readAutoCollapseOldTurnsFirstPaint()).toBeNull();
  });

  it('纯净模式开关与保留轮次数一起镜像，坏值安全回落', () => {
    expect(readPureModeFirstPaint()).toBeNull();

    writePureModeFirstPaint(true, 10);
    expect(readPureModeFirstPaint()).toEqual({ enabled: true, keepTurns: 10 });

    writePureModeFirstPaint(false, 2);
    expect(readPureModeFirstPaint()).toEqual({ enabled: false, keepTurns: 2 });

    writePureModeFirstPaint(true, 999);
    expect(readPureModeFirstPaint()).toEqual({ enabled: true, keepTurns: 5 });

    storage.set('enso-pure-mode', '{bad json');
    expect(readPureModeFirstPaint()).toBeNull();
    storage.set('enso-pure-mode', JSON.stringify({ enabled: 'yes', keepTurns: 10 }));
    expect(readPureModeFirstPaint()).toBeNull();
  });
});

describe('会话级纯净模式覆盖', () => {
  it('按会话记录并落盘，重复设置不换引用', () => {
    store().setPureMode('c1', false);
    expect(store().pureModeByConversation.c1).toBe(false);
    const before = store().pureModeByConversation;
    store().setPureMode('c1', false);
    expect(store().pureModeByConversation).toBe(before);

    store().setPureMode('c2', true);
    expect(store().pureModeByConversation).toEqual({ c1: false, c2: true });
    expect(JSON.parse(String(storage.get('enso-turn-collapse')))).toMatchObject({
      state: { pureModeByConversation: { c1: false, c2: true } },
    });
  });

  it('删会话时一并清掉纯净模式覆盖', () => {
    store().setPureMode('c1', false);
    store().forgetConversation('c1');
    expect(store().pureModeByConversation.c1).toBeUndefined();
  });

  it('清除会话覆盖后重新跟随全局，清不存在的覆盖不换引用', () => {
    store().setPureMode('c1', false);
    store().setPureMode('c2', true);
    const before = store().pureModeByConversation;
    store().clearPureModeOverride('missing');
    expect(store().pureModeByConversation).toBe(before);
    store().clearPureModeOverride('c1');
    expect(store().pureModeByConversation).toEqual({ c2: true });
  });
});

describe('轮次显式覆盖清除', () => {
  it('clearTurnCollapsed 删掉单轮覆盖，回到默认折叠/裁剪规则', () => {
    store().setTurnCollapsed('c1', 'entry-a', false);
    store().setTurnCollapsed('c1', 'entry-b', true);
    const before = store().byConversation;
    store().clearTurnCollapsed('c1', 'missing');
    expect(store().byConversation).toBe(before);
    store().clearTurnCollapsed('c1', 'entry-a');
    expect(store().byConversation).toEqual({ c1: { 'entry-b': true } });
    store().clearTurnCollapsed('c1', 'entry-b');
    expect(store().byConversation.c1).toBeUndefined();
  });
});

describe('带图工具行的收起选择', () => {
  const rows = (conversationId: string) => store().toolRowsByConversation[conversationId] ?? {};

  it('收起记 true、展开记 false、清覆盖传 null，会话之间互不影响', () => {
    store().setToolRowCollapsed('c1', 'call-a', true);
    expect(rows('c1')).toEqual({ 'call-a': true });
    expect(rows('c2')).toEqual({});

    store().setToolRowCollapsed('c1', 'call-a', false);
    expect(rows('c1')).toEqual({ 'call-a': false });

    store().setToolRowCollapsed('c1', 'call-a', null);
    expect(rows('c1')).toEqual({});
  });

  it('批量收起/展开一次写入，空列表和无变化都不换引用', () => {
    const before = store().toolRowsByConversation;
    store().setToolRowsCollapsed('c1', [], true);
    store().setToolRowsCollapsed('c1', ['call-a', 'call-b'], true);
    expect(rows('c1')).toEqual({ 'call-a': true, 'call-b': true });
    expect(store().toolRowsByConversation).not.toBe(before);

    const afterCollapse = store().toolRowsByConversation;
    store().setToolRowsCollapsed('c1', ['call-a', 'call-b'], true);
    expect(store().toolRowsByConversation).toBe(afterCollapse);

    store().setToolRowsCollapsed('c1', ['call-a', 'call-b'], false);
    expect(rows('c1')).toEqual({ 'call-a': false, 'call-b': false });
    store().setToolRowsCollapsed('c1', ['call-a', 'call-b'], null);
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

describe('长消息的展开覆盖', () => {
  const rows = (conversationId: string) => store().toolRowsByConversation[conversationId] ?? {};

  it('清掉长消息覆盖时保留工具行覆盖和其它会话', () => {
    store().setToolRowCollapsed('c1', 'message:u1', false);
    store().setToolRowCollapsed('c1', 'message:u2', false);
    store().setToolRowCollapsed('c1', 'call-a', true);
    store().setToolRowCollapsed('c2', 'message:u9', false);

    store().clearMessageCollapses('c1');

    expect(rows('c1')).toEqual({ 'call-a': true });
    expect(rows('c2')).toEqual({ 'message:u9': false });
  });

  it('没有长消息覆盖时不改 state 引用', () => {
    store().setToolRowCollapsed('c1', 'call-a', true);
    const before = store().toolRowsByConversation;
    store().clearMessageCollapses('c1');
    expect(store().toolRowsByConversation).toBe(before);
  });
});

/** 两类分桶按会话 id 合计，超出这个数就丢最久没写过的整桶。 */
const CONVERSATION_BUCKET_LIMIT = 100;

describe('折叠分桶按会话封顶', () => {
  it('超过上限时丢掉最久没写过的会话，轮次和工具行一起没', () => {
    for (let i = 0; i < CONVERSATION_BUCKET_LIMIT; i++) {
      store().setTurnCollapsed(`c${i}`, 'a', true);
      store().setToolRowCollapsed(`c${i}`, 'call', true);
    }
    store().setTurnCollapsed('c-new', 'a', true);

    expect(store().byConversation.c0).toBeUndefined();
    expect(store().toolRowsByConversation.c0).toBeUndefined();
    expect(store().byConversation.c1).toEqual({ a: true });
    expect(store().toolRowsByConversation.c1).toEqual({ call: true });
    expect(store().byConversation['c-new']).toEqual({ a: true });
    expect(Object.keys(store().byConversation)).toHaveLength(CONVERSATION_BUCKET_LIMIT);
  });

  it('只有工具行的会话也占一个名额', () => {
    for (let i = 0; i < CONVERSATION_BUCKET_LIMIT; i++) {
      store().setToolRowCollapsed(`t${i}`, 'call', true);
    }
    store().setTurnCollapsed('t-new', 'a', true);

    expect(store().toolRowsByConversation.t0).toBeUndefined();
    expect(store().toolRowsByConversation.t1).toEqual({ call: true });
    expect(store().byConversation['t-new']).toEqual({ a: true });
  });

  it('再次写入把该会话留到最后，没改状态的重复写入不刷新', () => {
    for (let i = 0; i < CONVERSATION_BUCKET_LIMIT; i++) {
      store().setTurnCollapsed(`c${i}`, 'a', true);
    }
    store().setTurnCollapsed('c0', 'b', true);
    store().setToolRowCollapsed('c0', 'call', true);
    store().setTurnCollapsed('c1', 'a', true);
    store().setToolRowCollapsed('c0', 'call', true);
    store().setTurnCollapsed('c-new', 'a', true);

    expect(store().byConversation.c0).toEqual({ a: true, b: true });
    expect(store().toolRowsByConversation.c0).toEqual({ call: true });
    expect(store().byConversation.c1).toBeUndefined();
    expect(store().byConversation.c2).toEqual({ a: true });
    expect(store().byConversation['c-new']).toEqual({ a: true });
  });

  it('没出现在最近顺序里的老会话比记过的更旧', () => {
    const byConversation: Record<string, { a: true }> = {};
    for (let i = 0; i < CONVERSATION_BUCKET_LIMIT; i++) byConversation[`old-${i}`] = { a: true };
    const patch: {
      byConversation: Record<string, { a: true }>;
      toolRowsByConversation: Record<string, Record<string, true>>;
      recent: string[];
    } = {
      byConversation,
      toolRowsByConversation: { 'old-0': { call: true }, 'old-1': { call: true } },
      recent: ['old-0'],
    };
    useTurnCollapseStore.setState(patch);
    store().setTurnCollapsed('old-new', 'a', true);

    expect(store().byConversation['old-0']).toEqual({ a: true });
    expect(store().toolRowsByConversation['old-0']).toEqual({ call: true });
    expect(store().byConversation['old-1']).toBeUndefined();
    expect(store().toolRowsByConversation['old-1']).toBeUndefined();
    expect(store().byConversation['old-2']).toEqual({ a: true });
    expect(store().byConversation['old-new']).toEqual({ a: true });
  });

  it('最近顺序写进 localStorage，删会话时一并去掉', () => {
    store().setTurnCollapsed('c1', 'a', true);
    store().setToolRowCollapsed('c2', 'call', true);
    store().setTurnCollapsed('c1', 'b', false);
    expect(persisted().recent).toEqual(['c2', 'c1']);

    store().forgetConversation('c1');
    expect(persisted().recent).toEqual(['c2']);
    expect(persisted().byConversation?.c1).toBeUndefined();
    expect(store().toolRowsByConversation.c2).toEqual({ call: true });
  });
});
