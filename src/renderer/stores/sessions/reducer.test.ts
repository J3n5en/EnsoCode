import { shouldAbortStalledGeneration } from '@shared/stallTimeout';
import type { RendererAgentEvent, SessionSnapshot } from '@shared/types/agent';
import { PROJECTED_FILE_TEXT_LIMIT } from '@shared/types/fileChanges';
import { describe, expect, it } from 'vitest';
import {
  applyAgentEvent,
  applyDispatchEvent,
  applyHistoryPage,
  emptyProjection,
  joinsMidStream,
  retainedOptimisticTail,
  rewindTruncatedNeedsSnapshotResync,
  type SessionProjection,
  truncatedNeedsSnapshotResync,
  upsertOutOfRange,
} from './reducer';
import { buildTimeline } from './timeline';

const identity = (generation = 'g1') => ({ sessionId: 's1', generation });
const base: SessionProjection = { ...emptyProjection };
type TailProjection = SessionProjection & { historyBaseIndex?: number };
const assistant = (text: string): SessionProjection['messages'][number] => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
});
const tail = (messages: SessionProjection['messages'] = []): TailProjection => ({
  ...base,
  messages,
  historyBaseIndex: 40,
});
const snapshot = (baseIndex?: number): SessionSnapshot => ({
  identity: identity(),
  status: 'idle',
  messages: [],
  commands: [],
  ...(baseIndex === undefined ? {} : { baseIndex }),
});
const status = (
  seq: number,
  value: 'idle' | 'running' | 'failed',
  generation = 'g1'
): RendererAgentEvent => ({
  type: 'status',
  identity: identity(generation),
  seq,
  status: value,
});

describe('applyHistoryPage', () => {
  it('空页不改变投影对象', () => {
    const state = tail([assistant('m40')]);
    expect(applyHistoryPage(state, { baseIndex: 40, messages: [] })).toBe(state);
  });
  it('未与当前历史起点相接时不改变投影对象', () => {
    const state = tail([assistant('m40')]);
    expect(applyHistoryPage(state, { baseIndex: 20, messages: [assistant('m20')] })).toBe(state);
  });
  it('相接页前置到权威区且保留状态、审批和乐观尾巴', () => {
    const approval = {
      requestId: 'a1',
      tool: 'write',
      kind: 'file-write' as const,
      summary: '/tmp/x',
      toolCallId: 't1',
      phase: 'reviewing' as const,
    };
    const optimistic = { ...assistant('pending'), optimistic: true as const };
    const state = {
      ...tail([assistant('m40'), optimistic]),
      status: 'running' as const,
      pendingApprovals: [approval],
    };
    const next = applyHistoryPage(state, { baseIndex: 39, messages: [assistant('m39')] });
    expect(next.messages).toEqual([assistant('m39'), assistant('m40'), optimistic]);
    expect(next.historyBaseIndex).toBe(39);
    expect(next.status).toBe('running');
    expect(next.pendingApprovals).toBe(state.pendingApprovals);
  });

  it('上滑分页合并 customEntries 并按 callId 去重 tool-batch-label', () => {
    const existing = { kind: 'tool-batch-label' as const, callId: 'c2', label: 'Tail', at: 2 };
    const older = { kind: 'tool-batch-label' as const, callId: 'c1', label: 'Older', at: 1 };
    const state = { ...tail([assistant('m40')]), customEntries: [existing] };
    const next = applyHistoryPage(state, {
      baseIndex: 39,
      messages: [assistant('m39')],
      customEntries: [older, existing],
    });
    expect(next.customEntries).toEqual([older, existing]);
  });
});

describe('applyAgentEvent', () => {
  it('完整保留 subagent 的结构化活动投影', () => {
    const event: RendererAgentEvent = {
      type: 'subagent-update',
      identity: identity(),
      seq: 1,
      agent: {
        id: 'agent-1',
        description: 'inspect',
        status: 'running',
        steps: 1,
        currentActivity: 'read src/a.ts',
        startedAt: 1,
        activities: [
          {
            id: 'tool-1',
            type: 'tool',
            toolName: 'read',
            argumentsText: '{"path":"src/a.ts"}',
            outputText: 'body',
            status: 'done',
          },
        ],
      },
    };
    const next = applyAgentEvent(base, 's1', event);
    expect(next.subagents[0]).toEqual(event.agent);
  });

  it('drops low seq and events for another session', () => {
    const advanced = applyAgentEvent(base, 's1', status(5, 'running'));
    expect(applyAgentEvent(advanced, 's1', status(3, 'idle'))).toBe(advanced);
    expect(
      applyAgentEvent(advanced, 's1', {
        type: 'status',
        identity: { sessionId: 's2', generation: 'g1' },
        seq: 6,
        status: 'idle',
      })
    ).toBe(advanced);
  });

  it('parent-rejected at seq 0 lands failed with reason even when lastSeq is 0', () => {
    // 回归锈定：拒绝事件恒以 seq:0 发出（worker 侧被拒时尚未建会话），
    // 若被 event.seq <= lastSeq 单调门吞掉，spawn 失败在 UI 上完全无声。
    const next = applyAgentEvent(base, 's1', {
      type: 'parent-rejected',
      identity: identity(),
      seq: 0,
      reason: 'no api key',
    });
    expect(next.status).toBe('failed');
    expect(next.error).toBe('no api key');
    // generation 重置为 undefined：重试 spawn 的新代事件才能被干净领养，
    // 否则钉在被拒代上会把重试的全部合法事件永久吞掉。
    expect(next.generation).toBeUndefined();
  });

  it('child-rejected at seq 0 lands failed with reason', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'child-rejected',
      identity: {
        sessionId: 's1',
        generation: 'g1',
        parent: { sessionId: 'p1', generation: 'pg1' },
        instanceId: 'i1',
        instanceName: 'Scout · a1',
        typeKey: 'builtin:scout',
      },
      seq: 0,
      reason: 'spawn denied',
    });
    expect(next.status).toBe('failed');
    expect(next.error).toBe('spawn denied');
    expect(next.generation).toBeUndefined();
  });

  it('child-ended marks the persisted ended flag so restart-side restore skips it', () => {
    // R6：「已结束」必须落盘，否则重启后 Main 级联恢复无法区分
    // 「跑完的一次性派发 child」与「关机时还活着的 coworker」。
    const next = applyAgentEvent(base, 's1', {
      type: 'child-ended',
      identity: {
        sessionId: 's1',
        generation: 'g1',
        parent: { sessionId: 'p1', generation: 'pg1' },
        instanceId: 'i1',
        instanceName: 'Scout · a1',
        typeKey: 'builtin:scout',
      },
      seq: 1,
      reason: 'turn terminal',
    });
    expect(next.ended).toBe(true);
    expect(next.status).toBe('idle');
  });

  it('child-rejected also marks ended (terminal for that generation)', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'child-rejected',
      identity: {
        sessionId: 's1',
        generation: 'g1',
        parent: { sessionId: 'p1', generation: 'pg1' },
        instanceId: 'i1',
        instanceName: 'Scout · a1',
        typeKey: 'builtin:scout',
      },
      seq: 0,
      reason: 'spawn denied',
    });
    expect(next.ended).toBe(true);
  });

  it('parent-ended / worker-exited reset the seq guard: a revived session restarts at seq 1', () => {
    // worker 每次重建会话 seq 从 0 起；驱逐后 resume 若仍持旧 lastSeq，新会话的所有事件都会被丢
    const advanced = applyAgentEvent(base, 's1', status(50, 'running'));
    const ended = applyAgentEvent(advanced, 's1', {
      type: 'parent-ended',
      identity: identity(),
      seq: 51,
      reason: 'evicted',
    });
    const revived = applyAgentEvent(ended, 's1', status(1, 'running'));
    expect(revived.status).toBe('running');
    expect(revived.lastSeq).toBe(1);

    const exited = applyAgentEvent(advanced, 's1', { type: 'worker-exited' });
    const restarted = applyAgentEvent(exited, 's1', status(1, 'running'));
    expect(restarted.status).toBe('running');
  });

  it('parent-rejected resets the seq guard so a same-generation retry starting at seq 1 is accepted', () => {
    const advanced = applyAgentEvent(base, 's1', status(50, 'running'));
    const rejected = applyAgentEvent(advanced, 's1', {
      type: 'parent-rejected',
      identity: identity(),
      seq: 0,
      reason: 'gone',
    });
    expect(rejected.status).toBe('failed');
    const revived = applyAgentEvent(rejected, 's1', status(1, 'running'));
    expect(revived.status).toBe('running');
  });

  it('parent-ended does not mark ended (flag is child-only)', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'parent-ended',
      identity: identity(),
      seq: 1,
      reason: 'closed',
    });
    expect(next.ended).toBeUndefined();
  });

  it('child-ready on a new generation clears ended (successful resume revives)', () => {
    const endedState: SessionProjection = { ...emptyProjection, ended: true };
    const next = applyAgentEvent(endedState, 's1', {
      type: 'child-ready',
      identity: {
        sessionId: 's1',
        generation: 'g2',
        parent: { sessionId: 'p1', generation: 'pg2' },
        instanceId: 'i1',
        instanceName: 'Scout · a1',
        typeKey: 'builtin:scout',
      },
      seq: 1,
      sessionFile: '/tmp/child.jsonl',
    });
    expect(next.ended).toBeUndefined();
  });

  it('retry after rejection: new-generation parent-ready still applies', () => {
    const rejected = applyAgentEvent(base, 's1', {
      type: 'parent-rejected',
      identity: identity('g1'),
      seq: 0,
      reason: 'no api key',
    });
    const retried = applyAgentEvent(rejected, 's1', {
      type: 'parent-ready',
      identity: identity('g2'),
      seq: 1,
      sessionFile: '/tmp/s1.jsonl',
      model: { providerId: 'p', modelId: 'm' },
    });
    expect(retried.status).toBe('idle');
    expect(retried.error).toBeUndefined();
    expect(retried.generation).toBe('g2');
  });

  it('stale old-generation rejection does not clobber a live newer generation', () => {
    const live = applyAgentEvent(base, 's1', status(3, 'running', 'g2'));
    const next = applyAgentEvent(live, 's1', {
      type: 'parent-rejected',
      identity: identity('g1'),
      seq: 0,
      reason: 'late rejection',
    });
    expect(next).toBe(live);
  });

  it('same-generation rejection after events applies (second spawn failure)', () => {
    const live = applyAgentEvent(base, 's1', status(3, 'running', 'g1'));
    const next = applyAgentEvent(live, 's1', {
      type: 'parent-rejected',
      identity: identity('g1'),
      seq: 0,
      reason: 'worker refused',
    });
    expect(next.status).toBe('failed');
    expect(next.error).toBe('worker refused');
    expect(next.generation).toBeUndefined();
  });

  it('message-upsert writes by index without duplicating the message', () => {
    const first = applyAgentEvent(base, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    });
    const updated = applyAgentEvent(first, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 2,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: 'hi!' }] },
    });
    expect(updated.messages).toHaveLength(1);
    expect(updated.messages[0].content).toEqual([{ type: 'text', text: 'hi!' }]);
  });

  it('message-upsert maps an absolute worker index into the tail window', () => {
    const next = applyAgentEvent(tail([assistant('old')]), 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 40,
      message: assistant('updated'),
    });
    expect(next.messages[0]).toEqual(assistant('updated'));
  });

  it('message-upsert appends at the absolute tail-window end', () => {
    const next = applyAgentEvent(tail([assistant('m40')]), 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 41,
      message: assistant('m41'),
    });
    expect(next.messages).toEqual([assistant('m40'), assistant('m41')]);
  });

  it('message-upsert before the tail base drops the body but advances seq', () => {
    expect(upsertOutOfRange([], 39, 40)).toBe(true);
    expect(upsertOutOfRange([], 40, 40)).toBe(false);
    const next = applyAgentEvent(tail(), 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 7,
      index: 39,
      message: assistant('old'),
    });
    expect(next.messages).toEqual([]);
    expect(next.lastSeq).toBe(7);
  });

  it('message-upsert beyond the known tail never leaves holes (cold-evicted body awaiting snapshot)', () => {
    // 复现：冷会话正文被清空后重新查看，snapshot 回来前流式 upsert 以原 index 到达，
    // 直接按 index 写会产生稀疏空洞 → 后续 .optimistic / .role 读 undefined 崩溃
    const next = applyAgentEvent(base, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 7,
      index: 5,
      message: { role: 'assistant', content: [{ type: 'text', text: 'late' }] },
    });
    expect(next.messages.every((message) => message !== undefined)).toBe(true);
    expect(next.messages).toHaveLength(0);
    expect(next.lastSeq).toBe(7);
  });

  it('upsert beyond the tail with only an optimistic echo drops body but flags upsertOutOfRange', () => {
    // 复现：冷会话正文被清空后用户先发了一句（乐观回显 length=1），worker 推来的
    // assistant upsert 带原 index（一百多）→ 对不上整段丢弃，界面只剩那一句 + 计时器
    const withEcho: SessionProjection = {
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '怎么又卡住了' }], optimistic: true },
      ],
    };
    expect(upsertOutOfRange(withEcho.messages, 123)).toBe(true);
    expect(upsertOutOfRange(withEcho.messages, 0)).toBe(false);
    const next = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 9,
      index: 123,
      message: { role: 'assistant', content: [{ type: 'text', text: 'running bash' }] },
    });
    expect(next.messages).toEqual(withEcho.messages);
    expect(next.lastSeq).toBe(9);
  });

  it('role 前缀的 user upsert 消费同文乐观回显，后续助手可上屏', () => {
    const withEcho: SessionProjection = {
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '刚刚聊到什么工具' }], optimistic: true },
      ],
    };
    const afterUser = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<role>\nYou are aside\n</role>\n\n刚刚聊到什么工具',
          },
        ],
      },
    });
    expect(afterUser.messages).toHaveLength(1);
    expect(afterUser.messages[0]?.optimistic).toBeUndefined();
    const afterAssistant = applyAgentEvent(afterUser, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 2,
      index: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: '用的是 bash' }] },
    });
    expect(afterAssistant.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(afterAssistant.messages.some((message) => message.optimistic)).toBe(false);
  });

  it('tail snapshot records its absolute base and keeps the optimistic tail', () => {
    const optimistic = {
      ...assistant('in flight'),
      role: 'user' as const,
      optimistic: true as const,
    };
    const next = applyAgentEvent({ ...base, messages: [optimistic] }, 's1', {
      type: 'snapshot',
      sessions: [snapshot(40)],
    }) as TailProjection;
    expect(next.messages).toEqual([optimistic]);
    expect(next.historyBaseIndex).toBe(40);
  });

  it('尾窗 snapshot 保留已加载的更早前缀并从自身起点替换', () => {
    const history = Array.from({ length: 40 }, (_, i) => assistant(`m${i + 20}`));
    const next = applyAgentEvent({ ...tail(history), historyBaseIndex: 20 }, 's1', {
      type: 'snapshot',
      sessions: [{ ...snapshot(40), messages: [assistant('new40'), assistant('new41')] }],
    });
    expect(next.messages.slice(0, 20)).toEqual(history.slice(0, 20));
    expect(next.messages.slice(20)).toEqual([assistant('new40'), assistant('new41')]);
    expect(next.historyBaseIndex).toBe(20);
  });

  it('full snapshot clears an earlier tail base when baseIndex is missing or zero', () => {
    const tailed = applyAgentEvent(base, 's1', { type: 'snapshot', sessions: [snapshot(40)] });
    expect((tailed as TailProjection).historyBaseIndex).toBe(40);
    const missing = applyAgentEvent(tailed, 's1', {
      type: 'snapshot',
      sessions: [{ ...snapshot(), messages: [assistant('full')] }],
    });
    const zero = applyAgentEvent(tailed, 's1', { type: 'snapshot', sessions: [snapshot(0)] });
    expect(missing.messages).toEqual([assistant('full')]);
    expect((missing as TailProjection).historyBaseIndex).toBeUndefined();
    expect((zero as TailProjection).historyBaseIndex).toBeUndefined();
    // patch 是浅合并：缺 key 会把尾巴 base 留下，全量 800 条后 upsert 写到本地 60。
    expect(Object.hasOwn(missing, 'historyBaseIndex')).toBe(true);
    expect(Object.hasOwn(zero, 'historyBaseIndex')).toBe(true);
    expect({ ...tailed, ...zero }.historyBaseIndex).toBeUndefined();
  });

  it('snapshot keeps optimistic echoes the worker has not delivered yet', () => {
    const withEcho: SessionProjection = {
      ...base,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'delivered' }], optimistic: true },
        { role: 'user', content: [{ type: 'text', text: 'in flight' }], optimistic: true },
      ],
    };
    const snapshot: SessionSnapshot = {
      identity: identity(),
      status: 'running',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'old' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        { role: 'user', content: [{ type: 'text', text: 'delivered' }] },
      ],
      commands: [],
    };
    const next = applyAgentEvent(withEcho, 's1', { type: 'snapshot', sessions: [snapshot] });
    expect(next.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual([
      'old',
      'ok',
      'delivered',
      'in flight',
    ]);
    expect(next.messages[3]).toHaveProperty('optimistic', true);
  });

  it('snapshot 不因窗口里更早的同文 user 吃掉尚未送达的乐观回显', () => {
    const withEcho: SessionProjection = {
      ...base,
      historyBaseIndex: 40,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
        { role: 'user', content: [{ type: 'text', text: 'hi' }], optimistic: true },
      ],
    };
    const next = applyAgentEvent(withEcho, 's1', {
      type: 'snapshot',
      sessions: [
        {
          identity: identity(),
          status: 'running',
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
          ],
          commands: [],
          baseIndex: 40,
        },
      ],
    });
    expect(next.messages.map((m) => (m.content[0] as { text: string }).text)).toEqual([
      'hi',
      'hello',
      'hi',
    ]);
    expect(next.messages[2]).toHaveProperty('optimistic', true);
  });

  it('乐观尾巴不被同 index 的 assistant upsert 覆盖，同文本 user upsert 将其消费', () => {
    // 复现：running 中“立即发送”乐观回显在本地尾部，当前轮的 assistant
    // upsert 撞同 index 把它覆盖 → 用户看到消息凭空消失，轮次结束后又出现。
    const withHistory = applyAgentEvent(base, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: 'first' }] },
    });
    const withEcho = {
      ...withHistory,
      messages: [
        ...withHistory.messages,
        {
          role: 'user',
          content: [{ type: 'text' as const, text: 'steer me' }],
          optimistic: true as const,
        },
      ],
    };

    // 当前轮的 assistant 消息撞上乐观回显的 index：回显必须浮到它之后而非被覆盖
    const collided = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 2,
      index: 1,
      message: { role: 'assistant', content: [{ type: 'text', text: 'working...' }] },
    });
    expect(collided.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(collided.messages[2].content).toEqual([{ type: 'text', text: 'steer me' }]);

    // steer 真正送达：同文本的 user upsert 消费掉乐观回显，不产生重复
    const delivered = applyAgentEvent(collided, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 3,
      index: 2,
      message: { role: 'user', content: [{ type: 'text', text: 'steer me' }] },
    });
    expect(delivered.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(delivered.messages[2]).not.toHaveProperty('optimistic', true);

    // 历史区（index < 权威长度）的 upsert 仍是就地覆盖
    const rewrite = applyAgentEvent(delivered, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 4,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: 'first!' }] },
    });
    expect(rewrite.messages).toHaveLength(3);
    expect(rewrite.messages[0].content).toEqual([{ type: 'text', text: 'first!' }]);
  });

  it('consumes /skill: optimistic echo when upsert lands as expanded skill XML', () => {
    const rest = '看看是不是利用 diffs，能够简单地添加一个侧边栏类型';
    const expanded =
      '<skill name="diffs" location="/tmp/diffs/SKILL.md">\n# diffs\n\nUse diffs.\n</skill>\n\n' +
      rest;
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: `/skill:diffs ${rest}` }],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: expanded }] },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
    expect(delivered.messages[0].content).toEqual([{ type: 'text', text: expanded }]);
  });

  it('多个 /skill: 的乐观回显被展开后的多个技能块消费', () => {
    const expanded =
      '<skill name="a" location="/s/a/SKILL.md">\n# a\n</skill>\n\n' +
      '<skill name="b" location="/s/b/SKILL.md">\n# b\n</skill>\n\n做事';
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: '/skill:a /skill:b 做事' }],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: expanded }] },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
  });

  it('技能块后跟无人值守提示时仍消费 /skill: 乐观回显', () => {
    const expanded =
      '<skill name="a" location="/s/a/SKILL.md">\n# a\n</skill>\n\n' +
      '<unattended>\nUnattended mode is ON: x\n</unattended>\n\n做事';
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: '/skill:a 做事' }],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: expanded }] },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
  });

  it.each([
    ['带文字', '加个按钮', '加个按钮\n\n'],
    ['纯图片', '', '\n\n'],
  ])('pi 追加图片缩放提示的 user upsert 消费乐观回显（%s）', (_, typed, prefix) => {
    const image = { type: 'image' as const, data: 'x', mimeType: 'image/png' };
    const hints =
      '[Image converted from image/webp to image/png.]\n' +
      '[Image: original 3773x1017, displayed at 2000x539. Multiply coordinates by 1.89 to map to original image.]';
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: typed }, image],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: prefix + hints }, image] },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
  });

  it.each([
    ['带文字', '加个按钮', '加个按钮\n\n'],
    ['纯图片', '', ''],
  ])('秘书会话由 Main 追加了图片路径行的 user upsert 消费乐观回显（%s）', (_, typed, prefix) => {
    const image = { type: 'image' as const, data: 'x', mimeType: 'image/png' };
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: typed }, image],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${prefix}[图片 1] /u/bot-chats/secretary-images/c/a.png\n[图片 2 未收下] 超过 10MB，没有保存\n\n[Image converted from image/webp to image/png.]`,
          },
          image,
        ],
      },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
    // 存下的正文仍是 worker 原文，路径行只在界面上换形态
    expect(JSON.stringify(delivered.messages[0]?.content)).toContain(
      '[图片 1] /u/bot-chats/secretary-images/c/a.png'
    );
  });

  it('超长 user 正文投影被截断后仍消费乐观回显（upsert 与 snapshot）', () => {
    const typed = 'log line\n'.repeat(8000);
    const truncated = `${typed.slice(0, PROJECTED_FILE_TEXT_LIMIT)}\n…`;
    const withEcho = {
      ...base,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: typed }],
          optimistic: true as const,
        },
      ],
    };
    const delivered = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: truncated }] },
    });
    expect(delivered.messages).toHaveLength(1);
    expect(delivered.messages[0]).not.toHaveProperty('optimistic', true);
    expect(
      retainedOptimisticTail(withEcho.messages, [
        { role: 'user', content: [{ type: 'text', text: truncated }] },
      ])
    ).toEqual([]);
  });

  it('明确拒收按 deliveryId 标记，重复正文、旧事件和已落盘消息不可误标', () => {
    const echo = (deliveryId: string) => ({
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'same' }],
      optimistic: true,
      deliveryId,
    });
    const persisted = { ...echo('persisted'), optimistic: false, entryId: 'entry' };
    const before = { ...base, messages: [echo('d1'), echo('d2'), persisted] };
    const event = {
      type: 'delivery-rejected' as const,
      identity: identity(),
      seq: 1,
      deliveryId: 'd2',
    };
    const after = applyAgentEvent(before, 's1', event);
    expect(after.messages).toEqual([
      before.messages[0],
      { ...before.messages[1], deliveryRejected: true },
      persisted,
    ]);
    expect(applyAgentEvent(after, 's1', { ...event, deliveryId: 'd1' })).toBe(after);
    expect(
      applyAgentEvent(after, 's1', { ...event, seq: 2, deliveryId: 'persisted' }).messages
    ).toEqual(after.messages);
    expect(
      applyAgentEvent(after, 's1', {
        ...event,
        seq: 2,
        identity: { ...identity(), generation: 'stale' },
      })
    ).toBe(after);
  });

  it('上一轮卡住导致的拒收带上原因，时间线据此提示先重启会话', () => {
    const echo = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'hi' }],
      optimistic: true,
      deliveryId: 'd1',
    };
    const after = applyAgentEvent({ ...base, messages: [echo] }, 's1', {
      type: 'delivery-rejected',
      identity: identity(),
      seq: 1,
      deliveryId: 'd1',
      reason: 'turn-stuck',
    });
    expect(after.messages).toEqual([
      { ...echo, deliveryRejected: true, rejectedReason: 'turn-stuck' },
    ]);
    expect(buildTimeline(after.messages, false, [])).toEqual([
      expect.objectContaining({ kind: 'user', deliveryState: 'stuck' }),
    ]);
  });

  it('用户请求撤回的回显收到拒收回执即移除，同文其他回显不受影响', () => {
    const echo = (deliveryId: string, withdrawRequested?: true) => ({
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'same' }],
      optimistic: true,
      deliveryId,
      ...(withdrawRequested ? { withdrawRequested } : {}),
    });
    const before = { ...base, messages: [echo('d1'), echo('d2', true)] };
    const after = applyAgentEvent(before, 's1', {
      type: 'delivery-rejected',
      identity: identity(),
      seq: 1,
      deliveryId: 'd2',
    });
    expect(after.messages).toEqual([before.messages[0]]);
    expect(after.lastSeq).toBe(1);
  });

  it('拒收气泡不被另一条同文消息上屏或快照匹配吞掉', () => {
    const rejected = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: 'continue' }],
      optimistic: true,
      deliveryId: 'bad',
      deliveryRejected: true,
    };
    const pending = { ...rejected, deliveryId: 'new', deliveryRejected: false };
    const before = { ...base, messages: [rejected, pending] };
    const delivered = { role: 'user' as const, content: rejected.content };
    const after = applyAgentEvent(before, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: delivered,
    });
    expect(after.messages).toEqual([delivered, rejected]);
    expect(retainedOptimisticTail(before.messages, [delivered])).toEqual([rejected]);
  });

  it('delivery-settled 按 deliveryId 收回文本对不上的乐观回显', () => {
    const echo = (text: string, deliveryId: string) => ({
      role: 'user' as const,
      content: [{ type: 'text' as const, text }],
      optimistic: true as const,
      deliveryId,
    });
    const withEcho = { ...base, messages: [echo('原文', 'd1'), echo('另一条', 'd2')] };
    const upserted = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: { role: 'user', content: [{ type: 'text', text: '改写后的原文' }] },
    });
    expect(upserted.messages.filter((message) => message.optimistic)).toHaveLength(2);
    const settled = applyAgentEvent(upserted, 's1', {
      type: 'delivery-settled',
      identity: identity(),
      seq: 2,
      deliveryId: 'd1',
    });
    expect(
      settled.messages.map((message) => (message.content[0] as { text: string }).text)
    ).toEqual(['改写后的原文', '另一条']);
    expect(settled.lastSeq).toBe(2);
    const unknown = applyAgentEvent(settled, 's1', {
      type: 'delivery-settled',
      identity: identity(),
      seq: 3,
      deliveryId: 'gone',
    });
    expect(unknown.messages).toBe(settled.messages);
    expect(unknown.lastSeq).toBe(3);
  });

  it('restored generation replaces the projection and rejects stale generation events', () => {
    const g1 = applyAgentEvent(base, 's1', status(5, 'running', 'g1'));
    const snapshot: SessionSnapshot = {
      identity: identity('g2'),
      status: 'idle',
      messages: [{ role: 'assistant', content: [{ type: 'text', text: 'restored' }] }],
      commands: [],
      customEntries: [],
    };
    const restored = applyAgentEvent(g1, 's1', {
      type: 'snapshot',
      sessions: [snapshot],
      partial: true,
    });
    expect(restored.generation).toBe('g2');
    expect(restored.messages[0].content).toEqual([{ type: 'text', text: 'restored' }]);
    expect(applyAgentEvent(restored, 's1', status(99, 'failed', 'g1'))).toBe(restored);
    const g2 = applyAgentEvent(restored, 's1', status(1, 'running', 'g2'));
    expect(g2.status).toBe('running');
  });

  it('keeps parent custom notifications separate from messages and restores both from snapshot', () => {
    const entry = {
      kind: 'agent-completed' as const,
      child: {
        sessionId: 's1::cw-child',
        generation: 'child-g1',
        instanceId: '123e4567-e89b-42d3-a456-426614174000',
        instanceName: 'Scout · a1',
        typeKey: 'builtin:scout' as const,
      },
      receiptSummary: 'Read-only review completed',
      at: 20,
    };
    const next = applyAgentEvent(base, 's1', {
      type: 'session-custom-entry',
      identity: identity(),
      seq: 1,
      entry,
    });
    expect(next.customEntries).toEqual([entry]);
    expect(next.messages).toEqual([]);

    const restored = applyAgentEvent(next, 's1', {
      type: 'snapshot',
      sessions: [
        {
          identity: identity('g2'),
          status: 'idle',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'parent message' }] }],
          commands: [],
          customEntries: [entry],
        },
      ],
    });
    expect(restored.messages).toHaveLength(1);
    expect(restored.customEntries).toEqual([entry]);
  });

  it('side-question atomic fork snapshot keeps optimistic user echo and lands first upsert at baseIndex', () => {
    const optimistic = {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '做了什么功能?' }],
      optimistic: true as const,
      deliveryId: 'd-btw-1',
    };
    const initial = { ...base, messages: [optimistic] };
    const boundary = {
      kind: 'side-question-boundary' as const,
      parentConversationId: 'parent-1',
      inheritedMessageCount: 612,
      at: 1000,
    };
    const afterSnapshot = applyAgentEvent(initial, 's1', {
      type: 'snapshot',
      partial: true,
      sessions: [
        {
          identity: identity('g1'),
          status: 'idle',
          messages: [],
          baseIndex: 612,
          commands: [],
          customEntries: [boundary],
        },
      ],
    });
    expect(afterSnapshot.historyBaseIndex).toBe(612);
    expect(afterSnapshot.customEntries).toEqual([boundary]);
    expect(afterSnapshot.messages).toEqual([optimistic]);

    const afterUpsert = applyAgentEvent(afterSnapshot, 's1', {
      type: 'message-upsert',
      identity: identity('g1'),
      seq: 1,
      index: 612,
      message: { role: 'user', content: [{ type: 'text', text: '做了什么功能?' }] },
    });
    expect(afterUpsert.messages).toHaveLength(1);
    expect(afterUpsert.messages[0].role).toBe('user');
    expect(afterUpsert.messages[0].optimistic).toBeUndefined();
  });

  it('turn-failed records the terminal error and running time settles', () => {
    const running = applyAgentEvent(base, 's1', status(1, 'running'), 1000);
    const failed = applyAgentEvent(
      running,
      's1',
      {
        type: 'turn-failed',
        identity: identity(),
        seq: 2,
        turnId: 'turn-1',
        error: 'boom',
      },
      4500
    );
    expect(failed).toMatchObject({ status: 'failed', error: 'boom', activeMs: 3500 });
  });

  it('turn-retry records retry info while status stays running', () => {
    const running = applyAgentEvent(base, 's1', status(1, 'running'), 1000);
    const retrying = applyAgentEvent(
      running,
      's1',
      {
        type: 'turn-retry',
        identity: identity(),
        seq: 2,
        attempt: 1,
        maxAttempts: 3,
        delayMs: 4000,
        error: '503 status code (no body)',
      },
      2000
    );
    expect(retrying.status).toBe('running');
    expect(retrying.retry).toEqual({
      attempt: 1,
      maxAttempts: 3,
      delayMs: 4000,
      error: '503 status code (no body)',
      at: 2000,
    });
    // 重试真正开跑后 agent_start 会再发 status running，横幅应消失
    const resumed = applyAgentEvent(retrying, 's1', status(3, 'running'), 6000);
    expect(resumed.retry).toBeUndefined();
  });

  it('turn-failed clears retry info', () => {
    const retrying = applyAgentEvent(base, 's1', {
      type: 'turn-retry',
      identity: identity(),
      seq: 1,
      attempt: 3,
      maxAttempts: 3,
      delayMs: 4000,
      error: 'boom',
    });
    const failed = applyAgentEvent(retrying, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
    });
    expect(failed.retry).toBeUndefined();
    expect(failed.status).toBe('failed');
  });

  it('worker-exited has no seq threshold and fails the live projection', () => {
    const next = applyAgentEvent(base, 's1', { type: 'worker-exited' });
    expect(next.status).toBe('failed');
    expect(next.error).toBe('agent worker exited');
  });

  it('worker-exited 带退出详情时写进错误', () => {
    const next = applyAgentEvent(base, 's1', { type: 'worker-exited', detail: 'code=1' });
    expect(next.error).toBe('agent worker exited: code=1');
  });

  it('applies only increasing Main seq for one exact dispatch/child and never reopens terminal', () => {
    const child = {
      sessionId: 's1',
      generation: '11111111-1111-4111-8111-111111111111',
      parent: {
        sessionId: 'parent',
        generation: '22222222-2222-4222-8222-222222222222',
      },
      instanceId: '123e4567-e89b-42d3-a456-426614174000',
      instanceName: 'Scout · a1',
      typeKey: 'builtin:scout' as const,
    };
    const dispatchId = '123e4567-e89b-42d3-a456-426614174001';
    const running = applyDispatchEvent(base, 's1', {
      dispatchId,
      child,
      mainSeq: 4,
      phase: 'running',
    });
    const low = applyDispatchEvent(running, 's1', {
      dispatchId,
      child,
      mainSeq: 3,
      phase: 'waiting-user',
    });
    const terminal = applyDispatchEvent(running, 's1', {
      dispatchId,
      child,
      mainSeq: 5,
      phase: 'terminal',
      terminal: 'completed',
      receiptSummary: 'Done after receipts settled',
    });
    const reopened = applyDispatchEvent(terminal, 's1', {
      dispatchId,
      child,
      mainSeq: 6,
      phase: 'running',
    });
    const staleGeneration = applyDispatchEvent(terminal, 's1', {
      dispatchId,
      child: { ...child, generation: '33333333-3333-4333-8333-333333333333' },
      mainSeq: 7,
      phase: 'terminal',
      terminal: 'failed',
    });

    expect(low).toBe(running);
    expect(terminal).toMatchObject({
      status: 'idle',
      dispatchMainEvents: {
        [dispatchId]: { mainSeq: 5, phase: 'terminal', terminal: 'completed' },
      },
    });
    expect(reopened).toBe(terminal);
    expect(staleGeneration).toBe(terminal);
  });
});

describe('applyAgentEvent approval-request reviewing', () => {
  it('reviewing 进入 pendingApprovals，resolved 后清掉', () => {
    const request = {
      requestId: 'apr-1',
      tool: 'write',
      kind: 'file-write' as const,
      summary: '/tmp/x',
      toolCallId: 't1',
      phase: 'reviewing' as const,
    };
    const reviewing = applyAgentEvent(base, 's1', {
      type: 'approval-request',
      identity: identity(),
      seq: 1,
      request,
    });
    expect(reviewing.pendingApprovals).toEqual([request]);
    const resolved = applyAgentEvent(reviewing, 's1', {
      type: 'approval-resolved',
      identity: identity(),
      seq: 2,
      requestId: 'apr-1',
    });
    expect(resolved.pendingApprovals).toEqual([]);
  });
});

describe('applyAgentEvent tool-output', () => {
  const toolOutput = (seq: number, output: string, startedAt?: number): RendererAgentEvent => ({
    type: 'tool-output',
    identity: identity(),
    seq,
    toolCallId: 't1',
    output,
    ...(startedAt === undefined ? {} : { startedAt }),
  });

  it('累积工具增量输出快照（后到覆盖先到）', () => {
    const first = applyAgentEvent(base, 's1', toolOutput(1, 'line 1'));
    const second = applyAgentEvent(first, 's1', toolOutput(2, 'line 1\nline 2'));
    expect(second.toolOutputs).toEqual({ t1: 'line 1\nline 2' });
    expect(second.lastOutputAt).toBeDefined();
  });

  it('startedAt 只在首次出现时记下，后续增量覆盖不改起点', () => {
    const first = applyAgentEvent(base, 's1', toolOutput(1, '', 1_000));
    expect(first.toolStartedAt).toEqual({ t1: 1_000 });
    const second = applyAgentEvent(first, 's1', toolOutput(2, 'line'));
    expect(second.toolOutputs).toEqual({ t1: 'line' });
    expect(second.toolStartedAt).toEqual({ t1: 1_000 });
  });

  it('轮次收口后清空增量快照，避免残留与无限增长', () => {
    const withOutput = applyAgentEvent(base, 's1', toolOutput(1, 'partial'));
    const done = applyAgentEvent(withOutput, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
    });
    expect(done.toolOutputs).toEqual({});
    expect(done.toolStartedAt).toEqual({});

    const failed = applyAgentEvent(withOutput, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
    });
    expect(failed.toolOutputs).toEqual({});
  });

  it('toolResult 落地即清掉该工具的流式输出与起点，避免残留增量', () => {
    const withOutput = applyAgentEvent(
      applyAgentEvent(base, 's1', toolOutput(1, 'partial', 1_000)),
      's1',
      { ...toolOutput(2, 'other'), toolCallId: 't2' } as RendererAgentEvent
    );
    const done = applyAgentEvent(withOutput, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 3,
      index: 0,
      message: {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
      },
    });
    expect(done.toolOutputs).toEqual({ t2: 'other' });
    expect(done.toolStartedAt).toEqual({});
  });

  it('deadlineAt 随工具起止记录与清除，轮次收口清空', () => {
    const started = applyAgentEvent(base, 's1', {
      ...toolOutput(1, '', 1_000),
      deadlineAt: 601_000,
    } as RendererAgentEvent);
    expect(started.toolDeadlineAt).toEqual({ t1: 601_000 });
    expect(applyAgentEvent(started, 's1', toolOutput(2, 'line')).toolDeadlineAt).toEqual({
      t1: 601_000,
    });
    const settled = applyAgentEvent(started, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 3,
      index: 0,
      message: {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'done' }],
      },
    });
    expect(settled.toolDeadlineAt).toEqual({});
    const done = applyAgentEvent(started, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 3,
      turnId: 'turn-1',
    });
    expect(done.toolDeadlineAt).toEqual({});
  });

  it('ended 记下工具收口结果（toolResult 尚未落地时卡片据此转完成），toolResult / 轮次收口清掉', () => {
    const running = applyAgentEvent(base, 's1', toolOutput(1, 'partial', 1_000));
    const ended = applyAgentEvent(running, 's1', {
      ...toolOutput(2, 'file body'),
      ended: 'ok',
    } as RendererAgentEvent);
    expect(ended.toolEnded).toEqual({ t1: 'ok' });
    expect(ended.toolOutputs).toEqual({ t1: 'file body' });
    // 收口事件没带正文时保留已有快照，不把可展开的输出抹成空
    const emptyEnd = applyAgentEvent(running, 's1', {
      ...toolOutput(2, ''),
      ended: 'error',
    } as RendererAgentEvent);
    expect(emptyEnd.toolEnded).toEqual({ t1: 'error' });
    expect(emptyEnd.toolOutputs).toEqual({ t1: 'partial' });
    // 过期 seq 不生效
    expect(
      applyAgentEvent(ended, 's1', { ...toolOutput(1, 'x'), ended: 'error' } as RendererAgentEvent)
        .toolEnded
    ).toEqual({ t1: 'ok' });
    const settled = applyAgentEvent(ended, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 3,
      index: 0,
      message: {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'read_file',
        content: [{ type: 'text', text: 'file body' }],
      },
    });
    expect(settled.toolEnded).toEqual({});
    const completed = applyAgentEvent(ended, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 3,
      turnId: 'turn-1',
    });
    expect(completed.toolEnded).toEqual({});
    const failed = applyAgentEvent(ended, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 3,
      turnId: 'turn-1',
      error: 'boom',
    });
    expect(failed.toolEnded).toEqual({});
  });

  it('收口事件带的 todo 清单记进 toolTodos，生命周期同 toolEnded（toolResult / 轮次收口 / 快照即清）', () => {
    const todos = [
      { content: 'a', status: 'in_progress' as const },
      { content: 'b', status: 'pending' as const },
    ];
    const plain = applyAgentEvent(base, 's1', {
      ...toolOutput(1, 'x'),
      ended: 'ok',
    } as RendererAgentEvent);
    expect(plain.toolTodos ?? {}).toEqual({});
    const ended = applyAgentEvent(base, 's1', {
      ...toolOutput(1, 'Todos (0/2 done)'),
      ended: 'ok',
      todos,
    } as RendererAgentEvent);
    expect(ended.toolTodos).toEqual({ t1: todos });
    // 过期 seq 不生效
    expect(
      applyAgentEvent(ended, 's1', {
        ...toolOutput(1, 'x'),
        ended: 'ok',
        todos: [],
      } as RendererAgentEvent).toolTodos
    ).toEqual({ t1: todos });
    const settled = applyAgentEvent(ended, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 2,
      index: 0,
      message: { role: 'toolResult', toolCallId: 't1', toolName: 'todo', todos, content: [] },
    });
    expect(settled.toolTodos).toEqual({});
    const completed = applyAgentEvent(ended, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
    });
    expect(completed.toolTodos).toEqual({});
    const failed = applyAgentEvent(ended, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
    });
    expect(failed.toolTodos).toEqual({});
    const interrupted = applyAgentEvent(ended, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
      interrupted: { at: 1, kind: 'quit' },
    } as RendererAgentEvent);
    expect(interrupted.toolTodos).toEqual({});
  });

  it('手机端中途首次通过 snapshot 接入运行中的 agy 会话时，接手快照里的 toolEnded 与 toolTodos（已落盘的剔除）', () => {
    const todos = [{ content: 'step 1', status: 'completed' as const }];
    const freshPhoneState = {
      ...base,
      generation: undefined,
      status: 'idle' as const,
      toolEnded: {},
      toolTodos: {},
    };
    const hydrated = applyAgentEvent(freshPhoneState, 's1', {
      type: 'snapshot',
      partial: true,
      sessionId: 's1',
      sessions: [
        {
          identity: identity(),
          status: 'running',
          commands: [],
          messages: [
            {
              role: 'assistant',
              stopReason: 'pending',
              content: [
                { type: 'toolCall', id: 'settled-call', name: 'read', arguments: {} },
                { type: 'toolCall', id: 'agy-done', name: 'bash', arguments: {} },
                { type: 'toolCall', id: 'agy-todo', name: 'todo', arguments: {} },
                { type: 'toolCall', id: 'agy-live', name: 'bash', arguments: {} },
              ],
            },
            {
              role: 'toolResult',
              toolCallId: 'settled-call',
              toolName: 'read',
              content: [],
            },
          ],
          toolEnded: {
            'settled-call': 'ok',
            'agy-done': 'ok',
            'agy-todo': 'ok',
          },
          toolTodos: {
            'settled-call': todos,
            'agy-todo': todos,
          },
        },
      ],
    });
    expect(hydrated.toolEnded).toEqual({
      'agy-done': 'ok',
      'agy-todo': 'ok',
    });
    expect(hydrated.toolTodos).toEqual({
      'agy-todo': todos,
    });
  });

  it('收口事件带的 apply_patch fileChanges 记进 toolFileChanges，生命周期同 toolEnded（toolResult / 轮次收口 / 快照即清）', () => {
    const changes = [{ path: 'a.ts', oldText: 'a', newText: 'b', type: 'update' as const }];
    const plain = applyAgentEvent(base, 's1', {
      ...toolOutput(1, 'x'),
      ended: 'ok',
    } as RendererAgentEvent);
    expect(plain.toolFileChanges ?? {}).toEqual({});
    const ended = applyAgentEvent(base, 's1', {
      ...toolOutput(1, 'Applied patch successfully:\n- a.ts'),
      ended: 'ok',
      fileChanges: changes,
    } as RendererAgentEvent);
    expect(ended.toolFileChanges).toEqual({ t1: changes });
    // 过期 seq 不生效
    expect(
      applyAgentEvent(ended, 's1', {
        ...toolOutput(1, 'x'),
        ended: 'ok',
        fileChanges: [],
      } as RendererAgentEvent).toolFileChanges
    ).toEqual({ t1: changes });
    const settled = applyAgentEvent(ended, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 2,
      index: 0,
      message: {
        role: 'toolResult',
        toolCallId: 't1',
        toolName: 'apply_patch',
        fileChanges: changes,
        content: [],
      },
    });
    expect(settled.toolFileChanges).toEqual({});
    const completed = applyAgentEvent(ended, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
    });
    expect(completed.toolFileChanges).toEqual({});
    const failed = applyAgentEvent(ended, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
    });
    expect(failed.toolFileChanges).toEqual({});
    const interrupted = applyAgentEvent(ended, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 2,
      turnId: 'turn-1',
      error: 'boom',
      interrupted: { at: 1, kind: 'quit' },
    } as RendererAgentEvent);
    expect(interrupted.toolFileChanges).toEqual({});

    const hydrated = applyAgentEvent(
      { ...base, generation: undefined, status: 'idle' as const, toolFileChanges: {} },
      's1',
      {
        type: 'snapshot',
        partial: true,
        sessionId: 's1',
        sessions: [
          {
            identity: identity(),
            status: 'running',
            commands: [],
            messages: [
              {
                role: 'toolResult',
                toolCallId: 'settled-patch',
                toolName: 'apply_patch',
                content: [],
                fileChanges: changes,
              },
            ],
            toolFileChanges: {
              'settled-patch': changes,
              'agy-patch': changes,
            },
          },
        ],
      } as RendererAgentEvent
    );
    expect(hydrated.toolFileChanges).toEqual({ 'agy-patch': changes });
  });

  it('同 toolCallId 重试/重放时不串旧 toolFileChanges（重新 startedAt 或二次收口无 fileChanges 均清旧值）', () => {
    const first = [{ path: 'a.ts', oldText: 'old', newText: 'v1', type: 'update' as const }];
    const second = [{ path: 'b.ts', oldText: '', newText: 'v2', type: 'add' as const }];
    const afterFirst = applyAgentEvent(base, 's1', {
      ...toolOutput(1, 'Applied patch successfully:\n- a.ts'),
      ended: 'ok',
      fileChanges: first,
    } as RendererAgentEvent);
    expect(afterFirst.toolFileChanges).toEqual({ t1: first });

    // 同 id 重新开始执行（startedAt 且无 ended）：不能继续显示上次收口状态与旧 diff
    const restarted = applyAgentEvent(afterFirst, 's1', {
      ...toolOutput(2, ''),
      startedAt: 5_000,
    } as RendererAgentEvent);
    expect(restarted.toolEnded).toEqual({});
    expect(restarted.toolFileChanges).toEqual({});

    // 同 id 再次收口失败且无 fileChanges：不能残留第一次的 fileChanges
    const failedRetry = applyAgentEvent(afterFirst, 's1', {
      ...toolOutput(2, 'preflight failed'),
      ended: 'error',
    } as RendererAgentEvent);
    expect(failedRetry.toolEnded).toEqual({ t1: 'error' });
    expect(failedRetry.toolFileChanges).toEqual({});

    // 同 id 再次收口带空数组 fileChanges: []：清掉旧值且不留空数组
    const emptyRetry = applyAgentEvent(afterFirst, 's1', {
      ...toolOutput(2, 'no changes'),
      ended: 'ok',
      fileChanges: [],
    } as RendererAgentEvent);
    expect(emptyRetry.toolFileChanges).toEqual({});

    // 同 id 再次收口带新 fileChanges：以新值覆盖
    const replaced = applyAgentEvent(afterFirst, 's1', {
      ...toolOutput(2, 'Applied patch successfully:\n- b.ts'),
      ended: 'ok',
      fileChanges: second,
    } as RendererAgentEvent);
    expect(replaced.toolFileChanges).toEqual({ t1: second });
  });

  it('同轮快照只清掉已落 toolResult 的 toolFileChanges，idle 或新代快照全清', () => {
    const changes = [{ path: 'a.ts', oldText: 'a', newText: 'b', type: 'update' as const }];
    const calls: SessionProjection['messages'][number] = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'apply_patch' },
        { type: 'toolCall', id: 'c2', name: 'apply_patch' },
      ],
    };
    const running: SessionProjection = {
      ...base,
      generation: 'g1',
      status: 'running',
      runStartedAt: 1_000,
      messages: [calls],
      toolOutputs: {},
      toolFileChanges: { c1: changes, c2: changes },
    };
    const snap = (over: Record<string, unknown>) =>
      applyAgentEvent(running, 's1', {
        type: 'snapshot',
        sessions: [
          { identity: identity('g1'), status: 'running', commands: [], messages: [calls], ...over },
        ],
      } as RendererAgentEvent);
    const restored = snap({
      messages: [
        calls,
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'apply_patch',
          fileChanges: changes,
          content: [],
        },
      ],
    });
    expect(restored.toolFileChanges).toEqual({ c2: changes });
    expect(snap({ status: 'idle' }).toolFileChanges).toEqual({});
    expect(snap({ identity: identity('g2') }).toolFileChanges).toEqual({});
  });

  it('session-rotated 换代时清空 toolFileChanges/toolEnded/toolTodos/toolOutputs', () => {
    const changes = [{ path: 'a.ts', oldText: 'a', newText: 'b', type: 'update' as const }];
    const dirty: SessionProjection = {
      ...base,
      generation: 'g1',
      lastSeq: 3,
      status: 'idle',
      toolOutputs: { t1: 'out' },
      toolStartedAt: { t1: 10 },
      toolDeadlineAt: { t1: 20 },
      toolEnded: { t1: 'ok' },
      toolTodos: { t1: [{ content: 'a', status: 'pending' }] },
      toolFileChanges: { t1: changes },
    };
    const rotated = applyAgentEvent(dirty, 's1', {
      type: 'session-rotated',
      identity: identity('g1'),
      seq: 4,
      sessionFile: '/tmp/g2.jsonl',
      previousSessionFile: '/tmp/g1.jsonl',
      at: 500,
    });
    expect(rotated.toolOutputs).toEqual({});
    expect(rotated.toolStartedAt).toEqual({});
    expect(rotated.toolDeadlineAt).toEqual({});
    expect(rotated.toolEnded).toEqual({});
    expect(rotated.toolTodos).toEqual({});
    expect(rotated.toolFileChanges).toEqual({});
  });
});

describe('lastOutputAt stall heartbeat', () => {
  const NOW = 50_000;
  const upsert = (
    seq: number,
    index: number,
    message: SessionProjection['messages'][number]
  ): RendererAgentEvent => ({
    type: 'message-upsert',
    identity: identity(),
    seq,
    index,
    message,
  });

  it('越界 upsert 只推 seq，不续命 lastOutputAt', () => {
    const seeded: SessionProjection = { ...base, lastOutputAt: 1_000 };
    const next = applyAgentEvent(
      seeded,
      's1',
      upsert(1, 5, { role: 'assistant', content: [{ type: 'text', text: 'late' }] }),
      NOW
    );
    expect(next.lastSeq).toBe(1);
    expect(next.messages).toHaveLength(0);
    expect(next.lastOutputAt).toBe(1_000);
  });

  it('非空 assistant text 刷新 lastOutputAt', () => {
    const next = applyAgentEvent(
      base,
      's1',
      upsert(1, 0, { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }),
      NOW
    );
    expect(next.lastOutputAt).toBe(NOW);
  });

  it('空 assistant / Connection error 不刷新', () => {
    const seeded: SessionProjection = { ...base, lastOutputAt: 1_000 };
    const next = applyAgentEvent(
      seeded,
      's1',
      upsert(1, 0, {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'Connection error.',
      }),
      NOW
    );
    expect(next.lastOutputAt).toBe(1_000);
  });

  it('非空 thinking 刷新，空 thinking 与仅 toolCall 不刷新', () => {
    const thinking = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, { role: 'assistant', content: [{ type: 'thinking', text: 'plan' }] }),
      NOW
    );
    expect(thinking.lastOutputAt).toBe(NOW);

    const emptyThinking = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, { role: 'assistant', content: [{ type: 'thinking', text: '  ' }] }),
      NOW
    );
    expect(emptyThinking.lastOutputAt).toBe(1_000);

    const toolCallOnly = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.md' } }],
      }),
      NOW
    );
    expect(toolCallOnly.lastOutputAt).toBe(1_000);
  });

  it('toolResult 刷新 lastOutputAt', () => {
    const next = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'read',
        content: [{ type: 'text', text: '# guide' }],
      }),
      NOW
    );
    expect(next.lastOutputAt).toBe(NOW);
  });

  it('用户消息不刷新 lastOutputAt', () => {
    const next = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, { role: 'user', content: [{ type: 'text', text: 'hi' }] }),
      NOW
    );
    expect(next.lastOutputAt).toBe(1_000);
  });

  it('非空 tool-output 刷新，空快照不刷新', () => {
    const live = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      {
        type: 'tool-output',
        identity: identity(),
        seq: 1,
        toolCallId: 't1',
        output: 'line 1',
      },
      NOW
    );
    expect(live.lastOutputAt).toBe(NOW);

    const empty = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      {
        type: 'tool-output',
        identity: identity(),
        seq: 1,
        toolCallId: 't1',
        output: '  ',
      },
      NOW
    );
    expect(empty.lastOutputAt).toBe(1_000);
  });

  it.each(['text', 'thinking'] as const)(
    '尾窗内重复 %s 即使 seq 和无关工具参数变化也不续命，新增正文才刷新',
    (type) => {
      const message = (text: string, offset: number): SessionProjection['messages'][number] => ({
        role: 'assistant',
        content: [
          { type, text },
          {
            type: 'toolCall',
            id: 'c1',
            name: 'read',
            arguments: { path: '/workspace/guide.md', offset },
          },
        ],
      });
      const first = applyAgentEvent(tail(), 's1', upsert(1, 40, message('plan', 1)), 1_000);
      const replay = message('plan', 2);
      const repeated = applyAgentEvent(first, 's1', upsert(2, 40, replay), NOW);
      expect(repeated.lastSeq).toBe(2);
      expect(repeated.messages).toEqual([replay]);
      expect.soft(repeated.lastOutputAt).toBe(1_000);

      const growing = applyAgentEvent(
        repeated,
        's1',
        upsert(3, 40, message('plan next step', 2)),
        NOW + 1_000
      );
      expect(growing.lastOutputAt).toBe(NOW + 1_000);
    }
  );

  it('同位置重复 toolResult 不续命，工具结果正文变化才刷新', () => {
    const result = (text: string): SessionProjection['messages'][number] => ({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'read',
      content: [{ type: 'text', text }],
    });
    const first = applyAgentEvent(base, 's1', upsert(1, 0, result('# guide')), 1_000);
    const repeated = applyAgentEvent(first, 's1', upsert(2, 0, result('# guide')), NOW);
    expect(repeated.lastSeq).toBe(2);
    expect(repeated.messages).toEqual([result('# guide')]);
    expect.soft(repeated.lastOutputAt).toBe(1_000);

    const changed = applyAgentEvent(
      repeated,
      's1',
      upsert(3, 0, result('# guide\nnext section')),
      NOW + 1_000
    );
    expect(changed.lastOutputAt).toBe(NOW + 1_000);
  });

  it('同一工具的非空 tool-output 重复快照不续命，变化的非空快照才刷新', () => {
    const output = (seq: number, text: string): RendererAgentEvent => ({
      type: 'tool-output',
      identity: identity(),
      seq,
      toolCallId: 't1',
      output: text,
    });
    const first = applyAgentEvent(base, 's1', output(1, 'line 1'), 1_000);
    const repeated = applyAgentEvent(first, 's1', output(2, 'line 1'), NOW);
    expect(repeated.lastSeq).toBe(2);
    expect(repeated.toolOutputs).toEqual({ t1: 'line 1' });
    expect.soft(repeated.lastOutputAt).toBe(1_000);

    const changed = applyAgentEvent(repeated, 's1', output(3, 'line 2'), NOW + 1_000);
    expect(changed.toolOutputs).toEqual({ t1: 'line 2' });
    expect(changed.lastOutputAt).toBe(NOW + 1_000);
  });

  it.each(['write', 'edit'] as const)('%s 可见预览静止时不续命，预览继续增长才刷新', (name) => {
    // 时间线从 write.content 或 edit.edits[] 提取可见内容，不是整个 arguments JSON。
    const message = (text: string, path: string): SessionProjection['messages'][number] => ({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'c1',
          name,
          arguments:
            name === 'write'
              ? { path, content: text }
              : { path, edits: [{ oldText: 'const previous = 0;', newText: text }] },
        },
      ],
    });
    const first = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, message('const next =', '/workspace/a.ts')),
      1_000
    );
    const replay = message('const next =', '/workspace/b.ts');
    const repeated = applyAgentEvent(first, 's1', upsert(2, 0, replay), NOW);
    expect(repeated.lastSeq).toBe(2);
    expect(repeated.messages).toEqual([replay]);
    expect(repeated.lastOutputAt).toBe(1_000);

    const preview = message('const next = 1;', '/workspace/b.ts');
    const growing = applyAgentEvent(repeated, 's1', upsert(3, 0, preview), NOW + 1_000);
    expect(growing.messages).toEqual([preview]);
    expect(growing.lastOutputAt).toBe(NOW + 1_000);
  });

  it.each(['write', 'edit'] as const)('%s 只有路径的工具占位变化不续命', (name) => {
    const message = (path: string): SessionProjection['messages'][number] => ({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name, arguments: { path } }],
    });
    const first = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, message('/workspace/a.ts')),
      NOW
    );
    expect(first.lastOutputAt).toBe(1_000);

    const placeholder = message('/workspace/b.ts');
    const changed = applyAgentEvent(first, 's1', upsert(2, 0, placeholder), NOW + 1_000);
    expect(changed.lastSeq).toBe(2);
    expect(changed.messages).toEqual([placeholder]);
    expect(changed.lastOutputAt).toBe(1_000);
  });

  it('edit 预览相同但块字段顺序或额外元数据变化不续命', () => {
    const message = (edit: {
      oldText: string;
      newText: string;
      note: number;
    }): SessionProjection['messages'][number] => ({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'c1',
          name: 'edit',
          arguments: { path: '/workspace/a.ts', edits: [edit] },
        },
      ],
    });
    const first = applyAgentEvent(
      base,
      's1',
      upsert(1, 0, message({ oldText: 'old', newText: 'new', note: 1 })),
      1_000
    );
    const reordered = applyAgentEvent(
      first,
      's1',
      upsert(2, 0, message({ newText: 'new', oldText: 'old', note: 1 })),
      NOW
    );
    expect.soft(reordered.lastOutputAt).toBe(1_000);
    const changedMetadata = message({ newText: 'new', oldText: 'old', note: 2 });
    const repeated = applyAgentEvent(reordered, 's1', upsert(3, 0, changedMetadata), NOW + 1_000);
    expect(repeated.lastSeq).toBe(3);
    expect(repeated.messages).toEqual([changedMetadata]);
    expect(repeated.lastOutputAt).toBe(1_000);
  });

  it('edit 空 oldText/newText 占位不续命，真实删除的非空 oldText 算可见预览', () => {
    const message = (oldText: string): SessionProjection['messages'][number] => ({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: 'c1',
          name: 'edit',
          arguments: { path: '/workspace/a.ts', edits: [{ oldText, newText: '' }] },
        },
      ],
    });
    const empty = applyAgentEvent(
      { ...base, lastOutputAt: 1_000 },
      's1',
      upsert(1, 0, message('')),
      NOW
    );
    expect.soft(empty.lastOutputAt).toBe(1_000);
    const deletion = applyAgentEvent(
      empty,
      's1',
      upsert(2, 0, message('const obsolete = true;')),
      NOW + 1_000
    );
    expect(deletion.lastOutputAt).toBe(NOW + 1_000);
  });
});

describe('snapshot running clocks', () => {
  const NOW = 50_000;
  const restore = (
    state: SessionProjection,
    overrides: Partial<SessionSnapshot> = {},
    now = NOW
  ): SessionProjection =>
    applyAgentEvent(
      state,
      's1',
      { type: 'snapshot', sessions: [{ ...snapshot(), status: 'running', ...overrides }] },
      now
    );

  it('首次 running 快照从接收时间计时，历史正文与后续空 assistant 不续命', () => {
    const restored = restore(base, { messages: [assistant('historical answer')] });
    expect.soft(restored.runStartedAt).toBe(NOW);
    expect(restored.lastOutputAt).toBeUndefined();
    const empty = applyAgentEvent(
      restored,
      's1',
      {
        type: 'message-upsert',
        identity: identity(),
        seq: 1,
        index: 1,
        message: { role: 'assistant', content: [] },
      },
      NOW + 1_000
    );
    expect.soft(empty.runStartedAt).toBe(NOW);
    expect(empty.lastOutputAt).toBeUndefined();
    expect(
      shouldAbortStalledGeneration({
        ...empty,
        now: NOW + 120_000,
        timeoutMs: 120_000,
        hasLiveWork: false,
      })
    ).toBe(true);
  });

  it.each([undefined, 2_000])(
    '同代连续 running 快照保留开始时间和既有心跳 %s，不把历史当新输出',
    (lastOutputAt) => {
      const running = {
        ...applyAgentEvent({ ...base, activeMs: 500 }, 's1', status(1, 'running'), 1_000),
        lastOutputAt,
      };
      const first = restore(running, { messages: [assistant('history')] });
      const second = restore(first, { messages: [assistant('history updated')] }, NOW + 1_000);
      for (const restored of [first, second]) {
        expect.soft(restored.runStartedAt).toBe(1_000);
        expect.soft(restored.lastOutputAt).toBe(lastOutputAt);
        expect(restored.activeMs).toBe(500);
      }
    }
  );

  it('新代 running 快照重建基准并清除旧代心跳与累计时间', () => {
    const running = {
      ...applyAgentEvent({ ...base, activeMs: 500 }, 's1', status(1, 'running'), 1_000),
      lastOutputAt: 2_000,
    };
    const restored = restore(running, {
      identity: identity('g2'),
      messages: [assistant('new generation history')],
    });
    expect(restored.generation).toBe('g2');
    expect.soft(restored.runStartedAt).toBe(NOW);
    expect(restored.activeMs).toBe(0);
    // store 浅合并投影；只省略字段会把旧代心跳留在会话里。
    expect({ ...running, ...restored }.lastOutputAt).toBeUndefined();
  });

  it.each(['idle', 'failed'] as const)('%s 快照显式清除运行时钟，浅合并也不残留', (status) => {
    const running: SessionProjection = {
      ...base,
      generation: 'g1',
      status: 'running',
      runStartedAt: 1_000,
      lastOutputAt: 2_000,
    };
    const restored = restore(running, { status });
    expect(restored.status).toBe(status);
    const merged = { ...running, ...restored };
    expect.soft(merged.runStartedAt).toBeUndefined();
    expect(merged.lastOutputAt).toBeUndefined();
  });

  it('同代 idle 快照结算运行时长，重复 idle 快照不重复累计', () => {
    const running = applyAgentEvent({ ...base, activeMs: 500 }, 's1', status(1, 'running'), 1_000);
    const idle = restore(running, { status: 'idle' }, 4_000);
    expect.soft(idle.activeMs).toBe(3_500);
    expect(restore(idle, { status: 'idle' }, 5_000).activeMs).toBe(3_500);
  });

  it('running 尾窗快照保留基准，窗口前后越界 upsert 只推进 seq 不续命', () => {
    const running = {
      ...applyAgentEvent(base, 's1', status(1, 'running'), 1_000),
      lastOutputAt: 2_000,
    };
    const restored = restore(running, {
      ...snapshot(40),
      status: 'running',
      messages: [assistant('m40')],
    });
    let next = restored;
    for (const [seq, index] of [
      [1, 39],
      [2, 42],
    ]) {
      next = applyAgentEvent(
        next,
        's1',
        { type: 'message-upsert', identity: identity(), seq, index, message: assistant('late') },
        NOW + seq * 1_000
      );
      expect(next.lastSeq).toBe(seq);
      expect(next.historyBaseIndex).toBe(40);
      expect(next.messages).toEqual([assistant('m40')]);
      expect.soft(next.runStartedAt).toBe(1_000);
      expect.soft(next.lastOutputAt).toBe(2_000);
    }
  });

  it('同轮 running 快照保留进行中工具输出，重复输出仍使用快照前的去重基准', () => {
    const message: SessionProjection['messages'][number] = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'build' } }],
    };
    const running = applyAgentEvent(
      { ...base, messages: [message] },
      's1',
      status(1, 'running'),
      1_000
    );
    const output = (seq: number): RendererAgentEvent => ({
      type: 'tool-output',
      identity: identity(),
      seq,
      toolCallId: 'c1',
      output: 'building',
    });
    const live = applyAgentEvent(running, 's1', output(2), 2_000);
    const restored = restore(live, { messages: [message] });
    expect.soft(restored.toolOutputs).toEqual({ c1: 'building' });
    expect(restored.lastOutputAt).toBe(2_000);
    const repeated = applyAgentEvent(restored, 's1', output(3), NOW + 1_000);
    expect(repeated.lastSeq).toBe(3);
    expect(repeated.toolOutputs).toEqual({ c1: 'building' });
    expect(repeated.lastOutputAt).toBe(2_000);
  });

  it('同轮快照只清掉已完成工具的旧输出，idle 或新代快照清掉其余输出', () => {
    const calls: SessionProjection['messages'][number] = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'bash' },
        { type: 'toolCall', id: 'c2', name: 'bash' },
      ],
    };
    const running: SessionProjection = {
      ...base,
      generation: 'g1',
      status: 'running',
      runStartedAt: 1_000,
      lastOutputAt: 2_000,
      messages: [calls],
      toolOutputs: { c1: 'old partial', c2: 'still building' },
    };
    const restored = restore(running, {
      messages: [
        calls,
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'bash',
          content: [{ type: 'text', text: 'done' }],
        },
      ],
    });
    expect.soft(restored.toolOutputs).toEqual({ c2: 'still building' });
    expect(restored.lastOutputAt).toBe(2_000);
    expect(restore(running, { status: 'idle' }).toolOutputs).toEqual({});
    expect(restore(running, { identity: identity('g2') }).toolOutputs).toEqual({});
  });

  it('同轮快照只清掉已落 toolResult 的 todo 清单，idle 或新代快照全清', () => {
    const todos = [{ content: 'a', status: 'pending' as const }];
    const calls: SessionProjection['messages'][number] = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'c1', name: 'todo' },
        { type: 'toolCall', id: 'c2', name: 'todo' },
      ],
    };
    const running: SessionProjection = {
      ...base,
      generation: 'g1',
      status: 'running',
      runStartedAt: 1_000,
      messages: [calls],
      toolOutputs: {},
      toolTodos: { c1: todos, c2: todos },
    };
    const restored = restore(running, {
      messages: [
        calls,
        { role: 'toolResult', toolCallId: 'c1', toolName: 'todo', todos, content: [] },
      ],
    });
    expect(restored.toolTodos).toEqual({ c2: todos });
    expect(restore(running, { status: 'idle' }).toolTodos).toEqual({});
    expect(restore(running, { identity: identity('g2') }).toolTodos).toEqual({});
  });

  it('messages-truncated 按绝对 length 减去 historyBaseIndex 裁局部窗口', () => {
    const state = tail([assistant('m40'), assistant('m41'), assistant('m42')]);
    const next = applyAgentEvent(state, 's1', {
      type: 'messages-truncated',
      identity: identity(),
      seq: 1,
      length: 42,
    }) as TailProjection;
    expect(next.messages).toEqual([assistant('m40'), assistant('m41')]);
    expect(next.historyBaseIndex).toBe(40);
  });

  it('messages-truncated length<=base 丢弃尾窗权威正文并清 historyBaseIndex', () => {
    const optimistic = { ...assistant('pending'), optimistic: true as const };
    const state = tail([assistant('m40'), assistant('m41'), optimistic]);
    const next = applyAgentEvent(state, 's1', {
      type: 'messages-truncated',
      identity: identity(),
      seq: 1,
      length: 10,
    }) as TailProjection;
    expect(next.messages).toEqual([optimistic]);
    expect(next.historyBaseIndex).toBeUndefined();
    expect(Object.hasOwn(next, 'historyBaseIndex')).toBe(true);
  });

  // 真实场景：运行中对排队消息「立即发送」走 steer，乐观气泡在尾部；请求遇瞬态错误 pi 进入
  // willRetry，worker 截掉末条错误消息发 messages-truncated(N-1)，steer 气泡不能被一起删
  it('willRetry 截掉末条错误消息时保留尾部乐观 steer，投递回执仍能按 id 找到它', () => {
    const user: SessionProjection['messages'][number] = {
      role: 'user',
      entryId: 'u0',
      content: [{ type: 'text', text: '开始' }],
    };
    const failed = { ...assistant(''), stopReason: 'error', errorMessage: '503' };
    const steer = {
      role: 'user',
      content: [{ type: 'text' as const, text: '插话' }],
      optimistic: true,
      deliveryId: 'd1',
    };
    const state: SessionProjection = {
      ...base,
      generation: 'g1',
      status: 'running',
      messages: [user, failed, steer],
    };
    const next = applyAgentEvent(state, 's1', {
      type: 'messages-truncated',
      identity: identity(),
      seq: 1,
      length: 1,
    });
    expect(next.messages).toEqual([user, steer]);
    const rejected = applyAgentEvent(next, 's1', {
      type: 'delivery-rejected',
      identity: identity(),
      seq: 2,
      deliveryId: 'd1',
    });
    expect(rejected.messages).toHaveLength(2);
    expect(rejected.messages[1]).toMatchObject({ deliveryId: 'd1', deliveryRejected: true });
  });

  it('裁剪长度不小于权威区长度时只推进 seq，乐观尾巴原样保留', () => {
    const optimistic = { ...assistant('pending'), optimistic: true as const };
    const state = tail([assistant('m40'), assistant('m41'), optimistic]);
    const next = applyAgentEvent(state, 's1', {
      type: 'messages-truncated',
      identity: identity(),
      seq: 1,
      length: 42,
    });
    expect(next.messages).toEqual([assistant('m40'), assistant('m41'), optimistic]);
    expect(next.lastSeq).toBe(1);
  });

  it('truncatedNeedsSnapshotResync：裁到尾窗起点之前才要补快照', () => {
    expect(truncatedNeedsSnapshotResync(40, 10)).toBe(true);
    expect(truncatedNeedsSnapshotResync(40, 40)).toBe(true);
    expect(truncatedNeedsSnapshotResync(40, 41)).toBe(false);
    expect(truncatedNeedsSnapshotResync(undefined, 1)).toBe(false);
    expect(truncatedNeedsSnapshotResync(undefined, 0)).toBe(false);
    expect(truncatedNeedsSnapshotResync(0, 0)).toBe(false);
  });

  it('rewindTruncatedNeedsSnapshotResync：回退中尾窗也要补前缀', () => {
    expect(rewindTruncatedNeedsSnapshotResync(40, 42, true)).toBe(true);
    expect(rewindTruncatedNeedsSnapshotResync(40, 42, false)).toBe(false);
    expect(rewindTruncatedNeedsSnapshotResync(undefined, 2, true)).toBe(false);
    expect(rewindTruncatedNeedsSnapshotResync(40, 10, false)).toBe(true);
  });
});

describe('Plan 模式投影', () => {
  const planState = { active: true, resolutions: {} };

  it('plan-state 事件写入投影，过期 seq 丢弃', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'plan-state',
      identity: identity(),
      seq: 2,
      state: planState,
    });
    expect(next.planState).toEqual(planState);
    const stale = applyAgentEvent(next, 's1', {
      type: 'plan-state',
      identity: identity(),
      seq: 1,
      state: { active: false, resolutions: {} },
    });
    expect(stale.planState).toEqual(planState);
  });

  it('快照带 planState 时覆盖投影', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'snapshot',
      sessions: [{ ...snapshot(), planState }],
    });
    expect(next.planState).toEqual(planState);
  });

  it('Plan 提示前缀的 user upsert 消费同文乐观回显', () => {
    const withEcho: SessionProjection = {
      ...base,
      messages: [{ role: 'user', content: [{ type: 'text', text: '帮我重构' }], optimistic: true }],
    };
    const next = applyAgentEvent(withEcho, 's1', {
      type: 'message-upsert',
      identity: identity(),
      seq: 1,
      index: 0,
      message: {
        role: 'user',
        content: [
          { type: 'text', text: '<plan-mode>\nPlan mode is ON.\n</plan-mode>\n\n帮我重构' },
        ],
      },
    });
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]?.optimistic).toBeUndefined();
  });
});

describe('background-tasks-level', () => {
  const task = (taskId: string, value: 'running' | 'done' | 'failed') => ({
    taskId,
    command: `cmd ${taskId}`,
    status: value,
    tail: '',
    startedAt: 1,
  });

  it('漏掉 task-ended 后，level 快照整体替换收敛到真实状态', () => {
    let state = applyAgentEvent(base, 's1', {
      type: 'task-started',
      identity: identity(),
      seq: 1,
      task: task('t1', 'running'),
    });
    state = applyAgentEvent(state, 's1', {
      type: 'task-started',
      identity: identity(),
      seq: 2,
      task: task('t2', 'running'),
    });
    // t1 的 task-ended 丢了，之后 t2 被清理；level 只含 t1 的终态
    state = applyAgentEvent(state, 's1', {
      type: 'background-tasks-level',
      identity: identity(),
      seq: 4,
      tasks: [task('t1', 'done')],
    });
    expect(state.backgroundTasks).toEqual([task('t1', 'done')]);
  });

  it('task-output 带上累计输出字节数，面板据此区分「没输出」和「有输出没加载」', () => {
    const state = applyAgentEvent(
      { ...base, lastSeq: 1, backgroundTasks: [task('t1', 'running')] },
      's1',
      {
        type: 'task-output',
        identity: identity(),
        seq: 2,
        taskId: 't1',
        tail: 'x\n',
        status: 'running',
        outputBytes: 4096,
      }
    );
    expect(state.backgroundTasks[0]).toMatchObject({ tail: 'x\n', outputBytes: 4096 });
  });

  it('过期 seq 的 level 被丢弃', () => {
    const state = applyAgentEvent(
      { ...base, lastSeq: 5, backgroundTasks: [task('t1', 'running')] },
      's1',
      { type: 'background-tasks-level', identity: identity(), seq: 3, tasks: [] }
    );
    expect(state.backgroundTasks).toEqual([task('t1', 'running')]);
  });

  it('冷会话（worker 没打开）收到认回的任务：直接上任务条，不领养 generation、不动 seq', () => {
    const cold = { ...base, generation: undefined, lastSeq: 0 };
    const state = applyAgentEvent(cold, 's1', {
      type: 'unopened-background-tasks',
      sessionId: 's1',
      tasks: [task('t1', 'running')],
    });
    expect(state.backgroundTasks).toEqual([task('t1', 'running')]);
    expect(state.generation).toBeUndefined();
    expect(state.lastSeq).toBe(0);
    const done = applyAgentEvent(state, 's1', {
      type: 'unopened-background-tasks',
      sessionId: 's1',
      tasks: [task('t1', 'done')],
    });
    expect(done.backgroundTasks).toEqual([task('t1', 'done')]);
    expect(
      applyAgentEvent(cold, 's2', {
        type: 'unopened-background-tasks',
        sessionId: 's1',
        tasks: [task('t1', 'running')],
      })
    ).toBe(cold);
  });
});

describe('转交提问在原会话里的状态', () => {
  const relayedAsk = (seq: number): RendererAgentEvent => ({
    type: 'ask-request',
    identity: identity(),
    seq,
    ask: {
      requestId: 'ask-1',
      question: '用哪个方案？',
      options: ['A', 'B'],
      relay: { name: '小秘' },
    },
  });

  it('秘书代答后留一行「已回答」，这一轮结束再清掉', () => {
    const asked = applyAgentEvent(base, 's1', relayedAsk(1));
    expect(asked.pendingAsks).toMatchObject([{ requestId: 'ask-1', relay: { name: '小秘' } }]);
    const answered = applyAgentEvent(asked, 's1', {
      type: 'ask-resolved',
      identity: identity(),
      seq: 2,
      requestId: 'ask-1',
      by: 'relay',
      answer: 'A',
      name: '小秘',
    });
    expect(answered.pendingAsks).toMatchObject([
      { requestId: 'ask-1', answered: { by: 'relay', answer: 'A', name: '小秘' } },
    ]);
    const done = applyAgentEvent(answered, 's1', {
      type: 'turn-completed',
      identity: identity(),
      seq: 3,
      turnId: 't1',
    });
    expect(done.pendingAsks).toEqual([]);
  });

  it('普通会话的提问收尾后直接消失，不留状态行', () => {
    const asked = applyAgentEvent(base, 's1', {
      type: 'ask-request',
      identity: identity(),
      seq: 1,
      ask: { requestId: 'ask-2', question: '继续吗？' },
    });
    const resolved = applyAgentEvent(asked, 's1', {
      type: 'ask-resolved',
      identity: identity(),
      seq: 2,
      requestId: 'ask-2',
      by: 'user',
      answer: '继续',
    });
    expect(resolved.pendingAsks).toEqual([]);
  });
});

describe('应用退出打断的一轮', () => {
  it('退出窗口内的断流被改判成 interrupted：不写 error、不落 failed', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 1,
      turnId: 't1',
      error: 'OpenAI Responses stream ended before a terminal response event',
      interrupted: { at: 5_000, kind: 'update' },
    });
    expect(next.status).toBe('interrupted');
    expect(next.error).toBeUndefined();
    expect(next.interrupted).toEqual({ at: 5_000, kind: 'update', unfinishedTools: [] });
  });

  it('窗口外的同一类错误仍按失败处理', () => {
    const next = applyAgentEvent(base, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 1,
      turnId: 't1',
      error: 'socket hang up',
    });
    expect(next.status).toBe('failed');
    expect(next.error).toBe('socket hang up');
    expect(next.interrupted).toBeUndefined();
  });

  it('新一轮开始就收掉中断提示', () => {
    const interrupted = applyAgentEvent(base, 's1', {
      type: 'turn-failed',
      identity: identity(),
      seq: 1,
      turnId: 't1',
      error: 'socket hang up',
      interrupted: { at: 5_000, kind: 'quit' },
    });
    const running = applyAgentEvent(interrupted, 's1', status(2, 'running'));
    expect(running.status).toBe('running');
    expect(running.interrupted).toBeUndefined();
  });
});

describe('joinsMidStream', () => {
  it('flags adopting a generation after earlier events were missed', () => {
    // 另一个窗口建的会话经补丁才到：status:running 等早期事件已因会话不存在被丢
    expect(joinsMidStream({ generation: undefined, lastSeq: 0 }, { seq: 7 })).toBe(true);
  });

  it('does not flag the first event of a fresh spawn or an already adopted generation', () => {
    expect(joinsMidStream({ generation: undefined, lastSeq: 0 }, { seq: 1 })).toBe(false);
    expect(joinsMidStream({ generation: 'g1', lastSeq: 3 }, { seq: 9 })).toBe(false);
  });
});

describe('snapshot messagesOmitted 与 parent-ended 清理', () => {
  it('snapshot 带 messagesOmitted=true 时保留已有 messages 与 historyBaseIndex 并更新运行态元数据', () => {
    const existing = {
      ...base,
      generation: 'g1',
      status: 'idle' as const,
      messages: [
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: 'hello' }],
          timestamp: 1,
        },
      ],
      historyBaseIndex: 12,
    };
    const next = applyAgentEvent(existing, 's1', {
      type: 'snapshot',
      sessions: [
        {
          identity: identity('g1'),
          status: 'running',
          messages: [],
          messagesOmitted: true,
          commands: [],
          pendingApprovals: [
            {
              requestId: 'req-1',
              toolName: 'bash',
              summary: 'ls',
              input: {},
            },
          ],
          pendingAsks: [],
          backgroundTasks: [],
          subagents: [],
          planState: { active: true },
        } as never,
      ],
    });
    expect(next.messages).toBe(existing.messages);
    expect(next.historyBaseIndex).toBe(12);
    expect(next.status).toBe('running');
    expect(next.pendingApprovals).toHaveLength(1);
    expect(next.planState).toEqual({ active: true });
  });

  it('parent-ended 清空 toolOutputs/toolTodos/toolStartedAt/toolDeadlineAt/toolEnded/dispatchMainEvents', () => {
    const dirty = {
      ...base,
      generation: 'g1',
      status: 'running' as const,
      toolOutputs: { c1: 'out' },
      toolTodos: { c1: [{ content: 'a', status: 'in_progress' as const }] },
      toolFileChanges: {
        c1: [{ path: 'a.ts', oldText: 'a', newText: 'b', type: 'update' as const }],
      },
      toolStartedAt: { c1: 10 },
      toolDeadlineAt: { c1: 20 },
      toolEnded: { c1: 'ok' as const },
      dispatchMainEvents: {
        d1: {
          dispatchId: 'd1',
          sessionId: 's1',
          phase: 'started' as const,
          at: 1,
        } as never,
      },
    };
    const next = applyAgentEvent(dirty, 's1', {
      type: 'parent-ended',
      identity: identity('g1'),
      seq: 2,
      reason: 'idle-evict',
    });
    expect(next.toolOutputs).toEqual({});
    expect(next.toolTodos).toEqual({});
    expect(next.toolFileChanges).toEqual({});
    expect(next.toolStartedAt).toEqual({});
    expect(next.toolDeadlineAt).toEqual({});
    expect(next.toolEnded).toEqual({});
    expect(next.dispatchMainEvents).toEqual({});
  });
});
