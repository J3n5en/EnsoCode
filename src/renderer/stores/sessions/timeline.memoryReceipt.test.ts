import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import type { TimelineMessage } from './reducer';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';

let clock = 1_000;
const at = () => {
  clock += 1_000;
  return clock;
};
const user = (text: string): TimelineMessage => ({
  role: 'user',
  content: [{ type: 'text', text }],
  timestamp: at(),
});
const say = (text: string, stopReason = 'stop'): ProjectedMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  stopReason,
  timestamp: at(),
});
const tool = (
  name: string,
  id: string,
  text: string,
  extra: Partial<ProjectedMessage> = {}
): ProjectedMessage[] => [
  {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: {} }],
    stopReason: 'toolUse',
    timestamp: at(),
  },
  {
    role: 'toolResult',
    toolCallId: id,
    toolName: name,
    content: [{ type: 'text', text }],
    timestamp: at(),
    ...extra,
  },
];
const write = (diffId: string) =>
  tool('memory_write', `call-${diffId}`, JSON.stringify({ status: 'updated', diffId }));
const plugin = (text: string): ProjectedMessage => ({
  role: 'custom',
  pluginSource: { pluginId: 'enso.github', pluginName: 'GitHub' },
  content: [{ type: 'text', text }],
  timestamp: at(),
});
const UPDATE = '<session-updates>\n- done\n</session-updates>';

/** 只看用户行、正文和卡片的先后；卡片写成它带的变更 id */
const outline = (items: TimelineItem[]): string[] =>
  items.flatMap((item) =>
    item.kind === 'memory-receipt'
      ? [`[${item.diffIds.join(',')}]`]
      : item.kind === 'user' || item.kind === 'text'
        ? [item.text]
        : []
  );
const turns = () => [
  user('q1'),
  ...write('d1'),
  say('a1'),
  user('q2'),
  say('a2'),
  user('q3'),
  ...write('d3'),
  ...write('d4'),
  say('a3'),
];

describe('记忆卡片按轮归位', () => {
  it('每轮只带自己写的，没写的轮次没有卡片', () => {
    expect(outline(buildTimeline(turns(), false))).toEqual([
      'q1',
      'a1',
      '[d1]',
      'q2',
      'a2',
      'q3',
      'a3',
      '[d3,d4]',
    ]);
  });

  it('发出新消息、开始新一轮后，旧卡片的位置和 key 都不变', () => {
    const history = turns();
    const cards = (messages: TimelineMessage[], running: boolean) =>
      buildTimeline(messages, running)
        .map((item, index) => ({ item, index }))
        .filter(({ item }) => item.kind === 'memory-receipt');
    const before = cards(history, false);
    expect(before).toHaveLength(2);
    const pending: TimelineMessage = { ...user('q4'), optimistic: true };
    expect(cards([...history, pending], true)).toEqual(before);
    expect(cards([...history, user('q4')], true)).toEqual(before);
    expect(cards([...history, user('q4'), say('a', 'pending')], true)).toEqual(before);
  });

  it('本轮还在跑时先不出卡片，结束后和重新载入一致', () => {
    const wrote = [user('q'), ...write('d1')];
    expect(outline(buildTimeline(wrote, true))).toEqual(['q']);
    const streaming = say('part', 'pending');
    expect(outline(buildTimeline([...wrote, streaming], true))).toEqual(['q', 'part']);
    const done = [...wrote, say('done')];
    expect(buildTimeline(done, true).at(-1)).toEqual(buildTimeline(done, false).at(-1));
    expect(outline(buildTimeline(done, false))).toEqual(['q', 'done', '[d1]']);
  });

  it('写入失败、被拒绝和没有变更 id 的旧结果不算；同一 id 只算一次', () => {
    const messages = [
      user('q'),
      ...tool('memory_write', 'c1', '{"diffId":"bad"}', { isError: true }),
      ...tool('memory_write', 'c2', '{"status":"rejected","error":"nope"}'),
      ...tool('bash', 'c3', '{"diffId":"other-tool"}'),
      say('a'),
    ];
    expect(outline(buildTimeline(messages, false))).toEqual(['q', 'a']);
    expect(
      outline(buildTimeline([user('q'), ...write('d1'), ...write('d1'), say('a')], false))
    ).toEqual(['q', 'a', '[d1]']);
  });

  it('脚本里写的记忆按脚本结果带出的变更 id 归位', () => {
    const messages = [
      user('q'),
      ...tool('codemode', 'c1', 'ok', { memoryDiffIds: ['n1', 'n2'] }),
      say('a'),
    ];
    expect(outline(buildTimeline(messages, false))).toEqual(['q', 'a', '[n1,n2]']);
  });

  it('插话前后写的各归各的轮次', () => {
    const messages = [user('q1'), ...write('d1'), user('插话'), ...write('d2'), say('a')];
    expect(outline(buildTimeline(messages, false))).toEqual(['q1', '[d1]', '插话', 'a', '[d2]']);
    expect(outline(buildTimeline(messages.slice(0, 4), true))).toEqual(['q1', '[d1]', '插话']);
  });

  it('分叉只带走分叉点之前的卡片', () => {
    expect(outline(buildTimeline(turns().slice(0, 4), false))).toEqual(['q1', 'a1', '[d1]']);
  });

  it('换代前的旧轮次也各有卡片', () => {
    const items = buildTimeline([user('now'), say('ok')], false, [], undefined, {
      priorGenerations: [user('old'), ...write('d0'), say('old a'), { kind: 'generation', at: 1 }],
    });
    expect(outline(items)).toEqual(['old', 'old a', '[d0]', 'now', 'ok']);
  });

  it('按时间并入的状态行不会把卡片挤出本轮', () => {
    const messages = [user('q1'), ...write('d1'), say('a1')];
    const later = at();
    const next = [user('q2'), say('a2')];
    const items = buildTimeline([...messages, ...next], false, [
      { kind: 'task-wrap-up-nudge', at: later },
    ] as never);
    expect(items.map((item) => item.kind)).toEqual([
      'user',
      'tool',
      'text',
      'memory-receipt',
      'session-custom',
      'user',
      'text',
    ]);
  });
});

describe('记忆卡片与折叠', () => {
  const secretary = { foldToolOnlyTurns: true, readableToolCards: true };
  const fold = (messages: TimelineMessage[], expanded: string[] = [], options = {}) =>
    foldTimeline(buildTimeline(messages, false), false, new Set(expanded), options);
  const silence = () => tool('silence_turn', 'quiet', 'Silenced.');

  it('静默收起的系统回传和插件投递把卡片一起收进去，展开才看得到', () => {
    for (const head of [user(UPDATE), plugin('merged')]) {
      const messages = [head, ...write('d1'), ...silence()];
      const folded = fold(messages, [], secretary);
      expect(folded.map((item) => item.kind)).toEqual(['tool-group']);
      expect(outline(fold(messages, [folded[0].key], secretary))).toContain('[d1]');
    }
  });

  it('秘书会话：后台轮次没有正文时卡片随组收起，用户发起的轮次卡片留在组外', () => {
    const background = fold([user(UPDATE), ...write('d1')], [], secretary);
    expect(background.map((item) => item.kind)).toEqual(['user', 'tool-group']);
    const asked = fold([user('记一下'), ...write('d1')], [], secretary);
    expect(asked.map((item) => item.kind)).toEqual(['user', 'tool-group', 'memory-receipt']);
  });

  it('普通会话没有正文的轮次，卡片跟在过程组后面', () => {
    const rows = fold([user('q'), ...write('d1'), ...write('d2'), user('q2'), say('a')], [], {
      collapseCompletedActivity: true,
    });
    expect(rows.map((item) => item.kind)).toEqual([
      'user',
      'tool-group',
      'memory-receipt',
      'user',
      'text',
    ]);
  });

  it('收起的历史轮次连同卡片一起收起', () => {
    const rows = fold(turns(), [], { autoCollapseCompletedTurns: true });
    expect(outline(rows)).toEqual(['q1', 'q2', 'q3', 'a3', '[d3,d4]']);
  });
});
