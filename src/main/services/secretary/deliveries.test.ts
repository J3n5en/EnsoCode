import type { ConversationAuthority, ProjectAuthority } from '@shared/types/agent';
import type {
  SecretaryAuditEntry,
  SecretaryDispatchFile,
  SecretaryUpdate,
} from '@shared/types/secretary';
import { describe, expect, it } from 'vitest';
import {
  DELIVERY_DEFER_MAX,
  DELIVERY_DEFER_MAX_MS,
  DELIVERY_IDLE_GRACE_MS,
  type DeliveryPorts,
  flushDeliveries,
  recoverDeliveries,
  resolveTarget,
  settleDelivery,
} from './deliveries';
import { closeRelayAsk, openRelayAsk } from './relay';
import { RESULT_DEDUP_MS, updateBodyHash } from './results';

const idle = { state: 'idle' as const, pendingAsks: 0, pendingApprovals: 0 };
const running = { state: 'running' as const, pendingAsks: 0, pendingApprovals: 0 };

const projects: ProjectAuthority[] = [
  { projectId: 'sec', canonicalPath: '/tmp/sec', state: 'active', kind: 'secretary' },
  { projectId: 'p1', canonicalPath: '/tmp/p1', state: 'active' },
] as ProjectAuthority[];

function conversations(...ids: string[]): ConversationAuthority[] {
  return ids.map((conversationId) => ({
    conversationId,
    projectId: conversationId.startsWith('sec') ? 'sec' : 'p1',
    kind: 'root',
    version: 1,
  })) as unknown as ConversationAuthority[];
}

function update(extra: Partial<SecretaryUpdate> = {}): SecretaryUpdate {
  return {
    key: 'k1',
    at: 0,
    text: 'line',
    kind: 'turn-ended',
    conversationId: 'c1',
    secretaryConversationId: 'sec1',
    ...extra,
  } as SecretaryUpdate;
}

function emptyFile(extra: Partial<SecretaryDispatchFile> = {}): SecretaryDispatchFile {
  return { version: 1, dispatched: {}, named: [], proposals: {}, outbox: [], ...extra };
}

interface Harness {
  ports: DeliveryPorts;
  state: {
    file: SecretaryDispatchFile;
    rows: Record<string, Record<string, unknown>>;
    statuses: Record<
      string,
      {
        state: 'running' | 'idle' | 'waiting' | 'error';
        pendingAsks: number;
        pendingApprovals: number;
      }
    >;
    alive: Record<string, boolean>;
    prompts: { conversationId: string; text: string; deliveryId: string }[];
    resumed: string[];
  };
}

function harness(options: {
  file?: Partial<SecretaryDispatchFile>;
  rows?: Record<string, Record<string, unknown>>;
  statuses?: Harness['state']['statuses'];
  alive?: Record<string, boolean>;
  conversations?: ConversationAuthority[];
}): Harness {
  const state: Harness['state'] = {
    file: emptyFile(options.file),
    rows: options.rows ?? {
      sec1: { id: 'sec1', title: '秘书', projectId: 'sec', lastActiveAt: 10 },
      sec2: { id: 'sec2', title: '另一个秘书', projectId: 'sec', lastActiveAt: 20 },
    },
    statuses: options.statuses ?? { sec1: idle, sec2: idle },
    alive: options.alive ?? { sec1: true, sec2: true },
    prompts: [],
    resumed: [],
  };
  let seq = 0;
  const ports: DeliveryPorts = {
    file: () => structuredClone(state.file),
    save: (file) => {
      state.file = structuredClone(file);
    },
    rows: () => structuredClone(state.rows),
    conversations: () => options.conversations ?? conversations('sec1', 'sec2'),
    projects: () => projects,
    status: (id) => state.statuses[id] ?? idle,
    alive: (id) => state.alive[id] === true,
    prompt: (conversationId, text, deliveryId) => {
      state.prompts.push({ conversationId, text, deliveryId });
      return { ok: true };
    },
    resume: async (id) => {
      state.resumed.push(id);
      state.alive[id] = true;
      return { ok: true };
    },
    newId: () => `id-${++seq}`,
  };
  return { ports, state };
}

describe('目标秘书会话解析', () => {
  it('优先投给发起者', () => {
    const h = harness({});
    expect(resolveTarget(h.ports, 'sec1')).toBe('sec1');
  });

  it('发起者已归档或删除时改投最近活跃的秘书会话', () => {
    const h = harness({
      rows: {
        sec1: { id: 'sec1', projectId: 'sec', archived: true, lastActiveAt: 99 },
        sec2: { id: 'sec2', projectId: 'sec', lastActiveAt: 20 },
      },
    });
    expect(resolveTarget(h.ports, 'sec1')).toBe('sec2');
    expect(resolveTarget(h.ports, 'gone')).toBe('sec2');
  });

  it('一个秘书会话都没有时返回空', () => {
    const h = harness({ rows: {}, conversations: [] });
    expect(resolveTarget(h.ports, 'sec1')).toBeNull();
  });

  it('多秘书：回落只在本秘书的会话里找，不投给别的秘书', () => {
    const projectsWithTwo = [
      ...projects,
      { projectId: 'sec-b', canonicalPath: '/tmp/sec-b', state: 'active', kind: 'secretary' },
    ] as ProjectAuthority[];
    const h = harness({
      rows: {
        sec1: { id: 'sec1', projectId: 'sec', archived: true, lastActiveAt: 5 },
        other: { id: 'other', projectId: 'sec-b', lastActiveAt: 99 },
      },
      conversations: [
        ...conversations('sec1'),
        { conversationId: 'other', projectId: 'sec-b', kind: 'root', version: 1 },
      ] as unknown as ConversationAuthority[],
    });
    const own = { ...h.ports, projects: () => projectsWithTwo, secretaryProjectId: () => 'sec' };
    // 发起会话已归档、本秘书没有别的会话：只更新工作台，不改投给 B 的会话
    expect(resolveTarget(own, 'sec1')).toBeNull();
    const other = { ...own, secretaryProjectId: () => 'sec-b' };
    expect(resolveTarget(other, 'sec1')).toBe('other');
  });
});

describe('定时投回创建它的会话', () => {
  function scheduleUpdate(secretaryConversationId?: string): SecretaryUpdate {
    return {
      key: 'k-schedule',
      at: 0,
      text: '喝水',
      kind: 'schedule',
      scheduleId: 'sch-1',
      ...(secretaryConversationId ? { secretaryConversationId } : {}),
    };
  }

  it('preferred 指向非最近活跃的会话时，投递落到 preferred', async () => {
    // harness 默认 sec2.lastActiveAt 更新；没有 preferred 时会落到 sec2
    const h = harness({ file: { outbox: [scheduleUpdate('sec1')] } });
    expect(resolveTarget(h.ports)).toBe('sec2');
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec1']);
  });

  it('preferred 已归档或不存在时，仍退化为最近活跃的会话', async () => {
    const archived = harness({
      file: { outbox: [scheduleUpdate('sec1')] },
      rows: {
        sec1: { id: 'sec1', projectId: 'sec', archived: true, lastActiveAt: 99 },
        sec2: { id: 'sec2', projectId: 'sec', lastActiveAt: 20 },
      },
    });
    await flushDeliveries(archived.ports, 1000);
    expect(archived.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);

    const missing = harness({ file: { outbox: [scheduleUpdate('gone')] } });
    await flushDeliveries(missing.ports, 1000);
    expect(missing.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
  });
});

describe('注入', () => {
  it('目标空闲时合并注入一条 session-updates，并记下在途批次', async () => {
    const h = harness({ file: { outbox: [update()] } });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0]).toMatchObject({ conversationId: 'sec1', deliveryId: 'id-1' });
    expect(h.state.prompts[0].text).toContain('<session-updates>');
    expect(h.state.file.inflight).toMatchObject({
      secretaryConversationId: 'sec1',
      keys: ['k1'],
      attempt: 1,
      nextAttemptAt: 31_000,
    });
  });

  it('静音的派出会话照样把结果推给秘书', async () => {
    const h = harness({
      file: { outbox: [update()] },
      rows: {
        sec1: { id: 'sec1', title: '秘书', projectId: 'sec', lastActiveAt: 10 },
        c1: { id: 'c1', projectId: 'p1', muted: true, autoRejectApprovals: true },
      },
    });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].text).toContain('<session-updates>');
    expect(h.state.prompts[0].text).toContain('session:c1');
  });

  it('目标正在跑时不注入，留到下一轮', async () => {
    const h = harness({ file: { outbox: [update()] }, statuses: { sec1: running } });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox).toHaveLength(1);
  });

  it('worker 已释放时先恢复再注入', async () => {
    const h = harness({ file: { outbox: [update()] }, alive: { sec1: false } });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.resumed).toEqual(['sec1']);
    expect(h.state.prompts).toHaveLength(1);
  });

  it('恢复期间再次触发投递也只注入一次', async () => {
    const h = harness({ file: { outbox: [update()] }, alive: { sec1: false } });
    await Promise.all([flushDeliveries(h.ports, 1000), flushDeliveries(h.ports, 1000)]);
    expect(h.state.prompts).toHaveLength(1);
  });

  it('恢复一直失败时同样按 6 次上限放弃注入，只留工作台', async () => {
    const h = harness({ file: { outbox: [update()] }, alive: { sec1: false } });
    h.ports.resume = async () => ({ ok: false, error: 'boom' });
    let now = 1000;
    for (let i = 0; i < 10; i++) {
      await flushDeliveries(h.ports, now);
      now += 10 * 60 * 60 * 1000;
    }
    expect(h.state.file.outbox).toEqual([]);
    expect(h.state.file.inflight).toBeUndefined();
  });

  it('没有秘书会话时只更新工作台，不注入也不丢结果', async () => {
    const h = harness({ file: { outbox: [update()] }, rows: {}, conversations: [] });
    h.ports.startConversation = async () => {
      throw new Error('结果回传不该为此新建秘书会话');
    };
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.outbox).toHaveLength(1);
  });

  it.each([
    ['定时任务', { kind: 'schedule', scheduleId: 'sch-1' }],
    [
      '同事秘书的消息',
      { kind: 'peer-message', fromSecretaryId: 's-2', fromName: '新码', chain: 'c', hop: 1 },
    ],
  ])('新秘书还没有会话时，%s 到了就建一条会话来处理', async (_label, extra) => {
    const h = harness({ rows: {}, conversations: [] });
    const {
      conversationId: _c,
      secretaryConversationId: _s,
      ...base
    } = update() as Record<string, unknown>;
    h.state.file.outbox = [{ ...base, ...extra } as unknown as SecretaryUpdate];
    let starts = 0;
    h.ports.startConversation = async () => {
      starts += 1;
      h.state.rows.secNew = { id: 'secNew', projectId: 'sec', lastActiveAt: 1 };
      h.ports.conversations = () => conversations('secNew');
      h.state.alive.secNew = true;
      return { ok: true, conversationId: 'secNew' };
    };
    await flushDeliveries(h.ports, 1000);
    expect(starts).toBe(1);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0]).toMatchObject({ conversationId: 'secNew' });
    expect(h.state.file.inflight).toMatchObject({ secretaryConversationId: 'secNew' });
  });

  it('建会话失败时定时留在队列里，下次再试', async () => {
    const h = harness({ rows: {}, conversations: [] });
    h.state.file.outbox = [
      { key: 'k1', at: 0, text: 'line', kind: 'schedule', scheduleId: 'sch-1' } as SecretaryUpdate,
    ];
    h.ports.startConversation = async () => ({ ok: false, error: 'no usable model' });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.outbox).toHaveLength(1);
  });
});

describe('转交提问回到发起的秘书会话', () => {
  const record = {
    conversationId: 'c1',
    projectId: 'p1',
    secretaryConversationId: 'sec1',
    createdAt: 0,
    turn: 0,
    lastState: 'running' as const,
    lastEventAt: 0,
  };
  const ask = { conversationId: 'c1', askId: 'ask-1', question: '用哪个？', label: 'p1 · 任务' };

  /** sec2 的 lastActiveAt 比 sec1 新：没有发起者时按最近活跃会落到 sec2 */
  function relayHarness(
    options: { tracked?: boolean; statuses?: Harness['state']['statuses'] } & Pick<
      Parameters<typeof harness>[0],
      'rows'
    > = {}
  ): Harness {
    const file = emptyFile(options.tracked === false ? {} : { dispatched: { c1: record } });
    const opened = openRelayAsk(file, ask, 0);
    const closed = closeRelayAsk(file, { ...ask, by: 'user', answer: 'B' }, 1, ask.label);
    if (!opened || !closed.update) throw new Error('relay updates');
    file.outbox = [opened, closed.update];
    return harness({
      file,
      ...(options.rows ? { rows: options.rows } : {}),
      ...(options.statuses ? { statuses: options.statuses } : {}),
    });
  }

  it('有派发记录时提问与关闭通知都投给发起者，即使别的秘书会话更近活跃', async () => {
    const h = relayHarness();
    expect(h.state.file.outbox.map((update) => update.secretaryConversationId)).toEqual([
      'sec1',
      'sec1',
    ]);
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].conversationId).toBe('sec1');
    expect(h.state.file.inflight?.keys).toHaveLength(2);
  });

  it('发起者正忙时等它，不转投别的秘书会话', async () => {
    const h = relayHarness({ statuses: { sec1: running, sec2: idle } });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.outbox).toHaveLength(2);
    h.state.statuses.sec1 = idle;
    await flushDeliveries(h.ports, 2000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec1']);
  });

  it('没有派发记录时照旧投给最近活跃的秘书会话', async () => {
    const h = relayHarness({ tracked: false });
    expect(h.state.file.outbox.every((update) => !update.secretaryConversationId)).toBe(true);
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
  });

  it('发起者已归档时走现有兜底：改投最近活跃的未归档秘书会话', async () => {
    const h = relayHarness({
      rows: {
        sec1: { id: 'sec1', projectId: 'sec', archived: true, lastActiveAt: 99 },
        sec2: { id: 'sec2', projectId: 'sec', lastActiveAt: 20 },
      },
    });
    await flushDeliveries(h.ports, 1000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
  });
});

describe('成功判定与重投', () => {
  it('秘书这一轮正常结束才算成功：清空在途与已投的批次', async () => {
    const h = harness({ file: { outbox: [update()] } });
    await flushDeliveries(h.ports, 1000);
    settleDelivery(h.ports, 'sec1', 'done', 2000);
    expect(h.state.file.outbox).toEqual([]);
    expect(h.state.file.inflight).toBeUndefined();
  });

  it('这一轮失败时整批重投，间隔逐次拉长，用完 6 次只留工作台', async () => {
    const h = harness({ file: { outbox: [update()] } });
    let now = 1000;
    await flushDeliveries(h.ports, now);
    expect(h.state.prompts).toHaveLength(1);
    const delays = [30_000, 60_000, 120_000, 240_000, 480_000];
    for (const [index, delay] of delays.entries()) {
      settleDelivery(h.ports, 'sec1', 'failed', now);
      expect(h.state.file.inflight?.attempt).toBe(index + 2);
      expect(h.state.file.inflight?.nextAttemptAt).toBe(now + delay);
      expect(h.state.file.outbox).toHaveLength(1);
      now += delay;
      await flushDeliveries(h.ports, now);
      expect(h.state.prompts).toHaveLength(index + 1);
      await flushDeliveries(h.ports, now + DELIVERY_IDLE_GRACE_MS);
      expect(h.state.prompts).toHaveLength(index + 2);
    }
    settleDelivery(h.ports, 'sec1', 'failed', now);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox).toEqual([]);
  });

  it('别的会话结束不影响在途批次', async () => {
    const h = harness({ file: { outbox: [update()] } });
    await flushDeliveries(h.ports, 1000);
    settleDelivery(h.ports, 'c1', 'done', 2000);
    expect(h.state.file.inflight).toBeDefined();
    expect(h.state.file.outbox).toHaveLength(1);
  });

  it('重启后已开始的投递不重发', async () => {
    const h = harness({
      file: {
        outbox: [update()],
        inflight: {
          deliveryId: 'id-1',
          secretaryConversationId: 'sec1',
          keys: ['k1'],
          attempt: 1,
          nextAttemptAt: 1000,
        },
      },
      statuses: { sec1: running },
    });
    recoverDeliveries(h.ports, 5000);
    await flushDeliveries(h.ports, 5000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.inflight).toBeDefined();
  });

  it('重启后没开始过的投递按原批次重发', async () => {
    const h = harness({
      file: {
        outbox: [update()],
        inflight: {
          deliveryId: 'id-1',
          secretaryConversationId: 'sec1',
          keys: ['k1'],
          attempt: 1,
          nextAttemptAt: 5000,
        },
      },
    });
    recoverDeliveries(h.ports, 5000);
    await flushDeliveries(h.ports, 5000);
    expect(h.state.prompts).toHaveLength(1);
  });

  it('到点时会话刚变空闲先等收口，正常结束不重投同一条', async () => {
    const h = harness({ file: { outbox: [update()] } });
    await flushDeliveries(h.ports, 1000);
    await flushDeliveries(h.ports, 31_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.file.inflight?.idleGraceUntil).toBe(31_000 + DELIVERY_IDLE_GRACE_MS);
    settleDelivery(h.ports, 'sec1', 'done', 31_100);
    await flushDeliveries(h.ports, 31_000 + DELIVERY_IDLE_GRACE_MS);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.file.outbox).toEqual([]);
  });

  it('普通更新没到窗口不投，到点后多个会话合成一次', async () => {
    const h = harness({
      file: {
        outbox: [
          update({ key: 'a', conversationId: 'c1', deliverAt: 5_000 }),
          update({ key: 'b', conversationId: 'c2', deliverAt: 5_000, text: '另一条' }),
        ],
      },
    });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(0);
    await flushDeliveries(h.ports, 5_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].text).toContain('line');
    expect(h.state.prompts[0].text).toContain('另一条');
  });

  it('needs-user 立刻投，并把窗口里还没到点的更新一起带走', async () => {
    const h = harness({
      file: {
        outbox: [
          update({ key: 'held', deliverAt: 90_000 }),
          update({ key: 'now', kind: 'needs-user', conversationId: 'c2', text: '要你看' }),
        ],
      },
    });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].text).toContain('要你看');
    expect(h.state.prompts[0].text).toContain('line');
  });
});

describe('在途批次遇到不再运行的目标', () => {
  const error = { state: 'error' as const, pendingAsks: 0, pendingApprovals: 0 };
  const waiting = { state: 'waiting' as const, pendingAsks: 1, pendingApprovals: 0 };
  const stuckInflight = (extra: Partial<NonNullable<SecretaryDispatchFile['inflight']>> = {}) => ({
    deliveryId: 'd0',
    secretaryConversationId: 'sec1',
    keys: ['a'],
    attempt: 2,
    nextAttemptAt: 1_000,
    started: true as const,
    ...extra,
  });

  it('目标变成 error：不再推迟，在途拆掉，别的秘书照常收到', async () => {
    const h = harness({
      file: {
        outbox: [
          update({ key: 'a', kind: 'goal-complete', text: '派出会话 · 完成 · A' }),
          update({
            key: 'b',
            secretaryConversationId: 'sec2',
            conversationId: 'c2',
            kind: 'goal-complete',
            text: '派出会话 · 完成 · B',
          }),
        ],
        inflight: stuckInflight({ attempt: 3, failed: true }),
      },
      statuses: { sec1: error, sec2: idle },
    });
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
    expect(h.state.file.inflight?.secretaryConversationId).toBe('sec2');
    // 卡住的那批不丢：留在队列里等 sec1 恢复
    expect(h.state.file.outbox.map((entry) => entry.key)).toContain('a');
    // 再来几次也不原地推迟
    await flushDeliveries(h.ports, 4_000);
    expect(h.state.prompts).toHaveLength(1);

    settleDelivery(h.ports, 'sec2', 'done', 4_000);
    h.state.statuses.sec1 = idle;
    await flushDeliveries(h.ports, 60_000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2', 'sec1']);
    expect(h.state.prompts[1].text).toContain('完成 · A');
  });

  it('目标已归档：在途拆掉，改投还活着的秘书会话', async () => {
    const h = harness({
      file: { outbox: [update({ key: 'a', kind: 'goal-complete' })], inflight: stuckInflight() },
      rows: {
        sec1: { id: 'sec1', projectId: 'sec', archived: true, lastActiveAt: 99 },
        sec2: { id: 'sec2', projectId: 'sec', lastActiveAt: 20 },
      },
    });
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
    expect(h.state.file.inflight?.secretaryConversationId).toBe('sec2');
    expect(h.state.prompts[0].text).toContain('line');
  });

  it('目标在等审批：不算在等它跑完，别人不被堵，它空下来后照样投', async () => {
    const h = harness({
      file: {
        outbox: [
          update({ key: 'a', kind: 'goal-complete' }),
          update({
            key: 'b',
            secretaryConversationId: 'sec2',
            conversationId: 'c2',
            kind: 'goal-complete',
            text: '另一条',
          }),
        ],
        inflight: stuckInflight({ failed: true }),
      },
      statuses: { sec1: waiting, sec2: idle },
    });
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec2']);
    expect(h.state.file.inflight?.keys).toEqual(['b']);
    expect(h.state.file.outbox.map((entry) => entry.key)).toContain('a');
  });

  it('目标确实在跑：推迟但计数前进，超过上限就拆掉交回队列', async () => {
    const h = harness({
      file: { outbox: [update({ key: 'a', kind: 'goal-complete' })], inflight: stuckInflight() },
      statuses: { sec1: running, sec2: idle },
    });
    let now = 1_000;
    for (let round = 1; round <= DELIVERY_DEFER_MAX; round += 1) {
      await flushDeliveries(h.ports, now);
      expect(h.state.prompts).toHaveLength(0);
      expect(h.state.file.inflight?.deferrals).toBe(round);
      now = h.state.file.inflight?.nextAttemptAt ?? now;
    }
    await flushDeliveries(h.ports, now);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox.map((entry) => entry.key)).toEqual(['a']);
    expect(h.state.prompts).toHaveLength(0);

    h.state.statuses.sec1 = idle;
    await flushDeliveries(h.ports, now + 1);
    expect(h.state.prompts.map((prompt) => prompt.conversationId)).toEqual(['sec1']);
  });

  it('推迟超过最长等待时间就拆掉，即使次数没到上限', async () => {
    const h = harness({
      file: {
        outbox: [update({ key: 'a' })],
        inflight: stuckInflight({ deferrals: 2, deferredSince: 5_000 }),
      },
      statuses: { sec1: running, sec2: idle },
    });
    await flushDeliveries(h.ports, 5_000 + DELIVERY_DEFER_MAX_MS);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox.map((entry) => entry.key)).toEqual(['a']);
  });

  it('重启恢复到在途：目标 error 时不再钉住，交回队列', () => {
    const h = harness({
      file: { outbox: [update({ key: 'a' })], inflight: stuckInflight({ failed: true }) },
      statuses: { sec1: error, sec2: idle },
    });
    recoverDeliveries(h.ports, 5_000);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox.map((entry) => entry.key)).toEqual(['a']);
  });

  it('resume 失败不写 started，目标随后停在 error 也不再钉住队列', async () => {
    const h = harness({
      file: { outbox: [update({ key: 'a', kind: 'goal-complete' })] },
      alive: { sec1: false, sec2: true },
    });
    h.ports.resume = async () => ({ ok: false, error: 'worker gone' });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(0);
    expect(h.state.file.inflight).toMatchObject({ attempt: 2, failed: true });
    expect(h.state.file.inflight?.started).toBeUndefined();

    h.state.statuses.sec1 = error;
    await flushDeliveries(h.ports, 31_000);
    expect(h.state.file.inflight).toBeUndefined();
    expect(h.state.file.outbox.map((entry) => entry.key)).toEqual(['a']);
  });

  it('推迟与拆掉各记一条审计，推迟不刷屏', async () => {
    const h = harness({
      file: { outbox: [update({ key: 'a' })], inflight: stuckInflight() },
      statuses: { sec1: running, sec2: idle },
    });
    const audits: SecretaryAuditEntry[] = [];
    h.ports = { ...h.ports, audit: (entry) => audits.push(entry) };
    let now = 1_000;
    for (let round = 0; round < 3; round += 1) {
      await flushDeliveries(h.ports, now);
      now = h.state.file.inflight?.nextAttemptAt ?? now;
    }
    expect(audits.filter((entry) => entry.op === 'delivery_deferred')).toHaveLength(1);

    h.state.statuses.sec1 = error;
    await flushDeliveries(h.ports, now);
    const abandoned = audits.filter((entry) => entry.op === 'delivery_abandoned');
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]).toMatchObject({ secretaryConversationId: 'sec1', ok: true });
    expect(abandoned[0].detail).toContain('error');
  });
});

describe('只读判断不整份复制派发记录', () => {
  /** dispatch.json 近 1MB：每次 file() 都是一次深拷贝，只有真要写回时才该付这个代价 */
  function counted(h: Harness) {
    const calls = { copies: 0 };
    const ports: DeliveryPorts = {
      ...h.ports,
      file: () => {
        calls.copies += 1;
        return structuredClone(h.state.file);
      },
      peekFile: () => h.state.file,
    };
    return { ports, calls };
  }

  it('没有到点的更新：一次都不复制', async () => {
    const h = harness({ file: { outbox: [update({ key: 'later', deliverAt: 90_000 })] } });
    const { ports, calls } = counted(h);
    await flushDeliveries(ports, 1_000);
    expect(h.state.prompts).toHaveLength(0);
    expect(calls.copies).toBe(0);
  });

  it('投出一批：只为写回在途记录复制一次，结果与不带视图时相同', async () => {
    const h = harness({ file: { outbox: [update(), update({ key: 'k2', text: 'two' })] } });
    const { ports, calls } = counted(h);
    await flushDeliveries(ports, 1_000);
    expect(calls.copies).toBe(1);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.file.inflight).toMatchObject({ keys: ['k1', 'k2'], attempt: 1 });

    const plain = harness({ file: { outbox: [update(), update({ key: 'k2', text: 'two' })] } });
    await flushDeliveries(plain.ports, 1_000);
    expect(plain.state.prompts.map((prompt) => prompt.text)).toEqual(
      h.state.prompts.map((prompt) => prompt.text)
    );
  });

  it('结算别的会话的事件：不复制', () => {
    const h = harness({
      file: {
        outbox: [update()],
        inflight: {
          deliveryId: 'd1',
          secretaryConversationId: 'sec1',
          keys: ['k1'],
          attempt: 1,
          nextAttemptAt: 99_999,
        },
      },
    });
    const { ports, calls } = counted(h);
    settleDelivery(ports, 'sec2', 'done', 1_000);
    expect(calls.copies).toBe(0);
    expect(h.state.file.inflight?.deliveryId).toBe('d1');
  });
});

describe('10 分钟内相同结果不再投', () => {
  function withAudit(h: Harness): SecretaryAuditEntry[] {
    const audits: SecretaryAuditEntry[] = [];
    h.ports = { ...h.ports, audit: (entry) => audits.push(entry) };
    return audits;
  }

  async function deliver(h: Harness, now: number): Promise<void> {
    await flushDeliveries(h.ports, now);
    settleDelivery(h.ports, 'sec1', 'started', now);
    settleDelivery(h.ports, 'sec1', 'done', now);
  }

  it('同一个 key 和同一份正文，差 1 毫秒到 10 分钟就丢掉，整 10 分钟再投', async () => {
    const body = update({ key: 'c1|failed|1', kind: 'failed', text: '派出会话 · 失败 · boom' });
    const remembered = {
      key: body.key,
      hash: updateBodyHash(body),
      at: 1_000,
    };
    const early = harness({
      file: { outbox: [body], deliveredResults: [remembered] },
    });
    const earlyAudit = withAudit(early);
    await flushDeliveries(early.ports, 1_000 + RESULT_DEDUP_MS - 1);
    expect(early.state.prompts).toEqual([]);
    expect(early.state.file.outbox).toEqual([]);
    expect(early.state.file.activity).toBeUndefined();
    expect(earlyAudit).toHaveLength(1);
    expect(earlyAudit[0]).toMatchObject({ op: 'update_dedup', ok: true, targetId: 'c1' });
    expect(earlyAudit[0]?.detail).toContain('window');
    expect(earlyAudit[0]?.detail).toContain(updateBodyHash(body).slice(0, 12));
    expect(earlyAudit[0]?.detail).toContain('派出会话 · 失败 · boom');

    const boundary = harness({
      file: { outbox: [{ ...body }], deliveredResults: [{ ...remembered }] },
    });
    await flushDeliveries(boundary.ports, 1_000 + RESULT_DEDUP_MS);
    expect(boundary.state.prompts).toHaveLength(1);
    expect(boundary.state.prompts[0].text).toContain('boom');
  });

  it('去重审计的正文头和其它审计一样先脱敏', async () => {
    const secret = 'sk-test1234567890abcdef';
    const body = update({ key: 'c1|failed|1', kind: 'failed', text: `用 ${secret} 推送 · 失败` });
    const h = harness({
      file: {
        outbox: [body],
        deliveredResults: [{ key: body.key, hash: updateBodyHash(body), at: 1_000 }],
      },
    });
    const audits = withAudit(h);
    await flushDeliveries(h.ports, 2_000);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).not.toContain(secret);
    expect(audits[0]?.detail).toContain('推送');
  });

  it('正文不同，或 key 不同，10 分钟内也照投', async () => {
    const kept = update({ key: 'c1|failed|1', kind: 'failed', text: '第一次' });
    const differentBody = harness({
      file: {
        outbox: [update({ key: 'c1|failed|1', kind: 'failed', text: '第二次' })],
        deliveredResults: [{ key: kept.key, hash: updateBodyHash(kept), at: 0 }],
      },
    });
    await flushDeliveries(differentBody.ports, 1_000);
    expect(differentBody.state.prompts).toHaveLength(1);
    expect(differentBody.state.prompts[0].text).toContain('第二次');

    const differentKey = harness({
      file: {
        outbox: [update({ key: 'c1|failed|2', kind: 'failed', text: '第一次' })],
        deliveredResults: [{ key: kept.key, hash: updateBodyHash(kept), at: 0 }],
      },
    });
    await flushDeliveries(differentKey.ports, 1_000);
    expect(differentKey.state.prompts).toHaveLength(1);
    expect(differentKey.state.prompts[0].text).toContain('第一次');
  });

  it('一批里既有重复又有新事件：只投新的，动态原样留着', async () => {
    const old = update({ key: 'c1|failed|1', kind: 'failed', text: '旧失败' });
    const h = harness({
      file: {
        outbox: [
          old,
          update({
            key: 'c1|turn-ended|2',
            kind: 'turn-ended',
            text: '新停了',
            conversationId: 'c2',
          }),
        ],
        deliveredResults: [{ key: old.key, hash: updateBodyHash(old), at: 0 }],
        activity: [{ at: 1, conversationId: 'c1', kind: 'failed', text: '看板上的旧失败' }],
        dispatched: {
          c1: {
            conversationId: 'c1',
            projectId: 'p1',
            secretaryConversationId: 'sec1',
            createdAt: 0,
            turn: 1,
            lastState: 'error',
            lastEventAt: 0,
          },
        },
      },
    });
    const audits = withAudit(h);
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].text).toContain('新停了');
    expect(h.state.prompts[0].text).not.toContain('旧失败');
    expect(h.state.file.activity).toEqual([
      { at: 1, conversationId: 'c1', kind: 'failed', text: '看板上的旧失败' },
    ]);
    expect(h.state.file.dispatched.c1?.lastState).toBe('error');
    expect(audits.map((entry) => entry.op)).toEqual(['update_dedup']);
  });

  it('时钟回拨不丢更新，并把未来的记忆剪掉', async () => {
    const body = update({ key: 'c1|failed|1', kind: 'failed', text: '回拨' });
    const h = harness({
      file: {
        outbox: [body],
        deliveredResults: [{ key: body.key, hash: updateBodyHash(body), at: 10_000 }],
      },
    });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.file.deliveredResults).toBeUndefined();
  });

  it('提问、巡检、排队通知投成了也不进记忆，同样的内容还会再投', async () => {
    const relay: SecretaryUpdate = {
      key: 'c1|ask-1',
      at: 0,
      text: '用哪个',
      kind: 'ask-relay',
      conversationId: 'c1',
      askId: 'ask-1',
      status: 'pending',
      secretaryConversationId: 'sec1',
    };
    const h = harness({ file: { outbox: [relay] } });
    await deliver(h, 1_000);
    expect(h.state.file.deliveredResults).toBeUndefined();
    h.state.file.outbox = [{ ...relay }];
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts).toHaveLength(2);
  });

  it('结果投成后记下 key 和正文哈希，同一条在窗口内不再出现', async () => {
    const body = update({ key: 'c1|failed|1', kind: 'failed', text: '记下来' });
    const h = harness({ file: { outbox: [body] } });
    await deliver(h, 1_000);
    expect(h.state.file.deliveredResults).toEqual([
      { key: body.key, hash: updateBodyHash(body), at: 1_000 },
    ]);
    h.state.file.outbox = [{ ...body, at: 2_000 }];
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts).toHaveLength(1);
  });
});

describe('正在执行的提案不单独叫醒', () => {
  function executing(): SecretaryUpdate {
    return {
      key: 'proposal:p1:executing',
      at: 0,
      text: '已确认，正在执行清理',
      kind: 'proposal',
      proposalId: 'p1',
      status: 'executing',
      secretaryConversationId: 'sec1',
    };
  }

  it('队列里只有它时不注入，也不为它新建会话', async () => {
    const alone = harness({ file: { outbox: [executing()] } });
    await flushDeliveries(alone.ports, 1_000);
    expect(alone.state.prompts).toEqual([]);
    expect(alone.state.file.outbox).toHaveLength(1);
    expect(alone.state.file.inflight).toBeUndefined();

    let started = 0;
    const untargeted = harness({ file: { outbox: [executing()] } });
    untargeted.state.rows = {};
    untargeted.ports = {
      ...untargeted.ports,
      projects: () => [],
      conversations: () => [],
      startConversation: async () => {
        started += 1;
        return { ok: true, conversationId: 'sec-new' };
      },
    };
    await flushDeliveries(untargeted.ports, 1_000);
    expect(started).toBe(0);
    expect(untargeted.state.prompts).toEqual([]);
  });

  it('和一条会叫醒的更新一起走，两条在同一次注入里', async () => {
    const h = harness({
      file: {
        outbox: [
          executing(),
          update({ key: 'c1|failed|1', kind: 'failed', text: '派出会话 · 失败' }),
        ],
      },
    });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(1);
    expect(h.state.prompts[0].text).toContain('已确认，正在执行清理');
    expect(h.state.prompts[0].text).toContain('派出会话 · 失败');
    expect(h.state.file.inflight?.keys).toEqual(['proposal:p1:executing', 'c1|failed|1']);
  });

  it('在途批次还没结算时新来的更新，下一次合成一条注入', async () => {
    const h = harness({ file: { outbox: [update({ key: 'k1', text: '第一批' })] } });
    await flushDeliveries(h.ports, 1_000);
    expect(h.state.prompts).toHaveLength(1);
    h.state.file.outbox.push(
      update({ key: 'k2', text: '后到甲', kind: 'needs-user', conversationId: 'c2' }),
      executing(),
      update({ key: 'k3', text: '后到乙', conversationId: 'c3' })
    );
    await flushDeliveries(h.ports, 1_500);
    expect(h.state.prompts).toHaveLength(1);
    settleDelivery(h.ports, 'sec1', 'started', 2_000);
    settleDelivery(h.ports, 'sec1', 'done', 2_000);
    await flushDeliveries(h.ports, 2_000);
    expect(h.state.prompts).toHaveLength(2);
    expect(h.state.prompts[1].text).toContain('后到甲');
    expect(h.state.prompts[1].text).toContain('后到乙');
    expect(h.state.prompts[1].text).toContain('已确认，正在执行清理');
    expect(h.state.prompts[1].text).not.toContain('第一批');
  });
});
