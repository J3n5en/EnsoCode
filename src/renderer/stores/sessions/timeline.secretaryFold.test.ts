import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline } from './timeline';
import { user } from './timeline.testUtils';

const read = (id: string): ProjectedMessage => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id, name: 'session_read', arguments: { conversationId: id } }],
});
const result = (id: string): ProjectedMessage => ({
  role: 'toolResult',
  toolCallId: id,
  toolName: 'session_read',
  content: [{ type: 'text', text: 'ok' }],
});
const plugin = (text: string): ProjectedMessage => ({
  role: 'custom',
  pluginSource: { pluginId: 'enso.github', pluginName: 'GitHub' },
  content: [{ type: 'text', text }],
});
const silence = (id: string): ProjectedMessage[] => [
  { role: 'assistant', content: [{ type: 'toolCall', id, name: 'silence_turn' }] },
  {
    role: 'toolResult',
    toolCallId: id,
    toolName: 'silence_turn',
    content: [{ type: 'text', text: 'Silenced.' }],
  },
];

describe('秘书回合折叠', () => {
  it('只有工具、没有实质回复时收成一行，有回复则展开', () => {
    const quiet = foldTimeline(
      buildTimeline([user('看看'), read('a'), result('a'), read('b'), result('b')], false),
      false,
      new Set(),
      { foldToolOnlyTurns: true }
    );
    expect(quiet.map((item) => item.kind)).toEqual(['user', 'tool-group']);
    expect(quiet[1]).toMatchObject({ count: 2, expanded: false });

    const answered = foldTimeline(
      buildTimeline(
        [
          user('看看'),
          read('a'),
          result('a'),
          { role: 'assistant', content: [{ type: 'text', text: '登录修好了' }] },
        ],
        false
      ),
      false,
      new Set(),
      { foldToolOnlyTurns: true }
    );
    expect(answered.map((item) => item.kind)).toEqual(['user', 'tool', 'text']);
  });

  it('普通会话不把单张工具卡片折起来', () => {
    const rows = foldTimeline(
      buildTimeline([user('看看'), read('a'), result('a')], false),
      false,
      new Set()
    );
    expect(rows.map((item) => item.kind)).toEqual(['user', 'tool']);
  });

  it('系统回传调用 silence_turn 收成巡检行，用户消息不吞', () => {
    const schedule = '<secretary-schedule>\n- [schedule] 巡检\n</secretary-schedule>';
    const silent = foldTimeline(
      buildTimeline(
        [
          user(schedule),
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 's', name: 'silence_turn' }],
          },
          {
            role: 'toolResult',
            toolCallId: 's',
            toolName: 'silence_turn',
            content: [{ type: 'text', text: 'Silenced.' }],
          },
        ],
        false
      ),
      false,
      new Set()
    );
    expect(silent).toHaveLength(1);
    expect(silent[0]).toMatchObject({ kind: 'tool-group', notice: 'patrol', expanded: false });

    const spoken = foldTimeline(
      buildTimeline(
        [
          user('帮我看看'),
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 's', name: 'silence_turn' },
              { type: 'text', text: '还在跑' },
            ],
          },
        ],
        false
      ),
      false,
      new Set(),
      { foldToolOnlyTurns: true }
    );
    expect(spoken.map((item) => item.kind)).toEqual(['user', 'tool', 'text']);
    expect(spoken.some((item) => item.kind === 'tool-group' && item.notice)).toBe(false);
  });

  it('系统回传以无输出哨兵收口时同样收成巡检行，用户问出来的同一句话照常展示', () => {
    const schedule = '<secretary-schedule>\n- [schedule] 巡检\n</secretary-schedule>';
    const reply = {
      role: 'assistant',
      content: [{ type: 'text', text: '(no output)' }],
    } satisfies ProjectedMessage;
    const quiet = foldTimeline(
      buildTimeline([user(schedule), read('a'), result('a'), reply], false),
      false,
      new Set()
    );
    expect(quiet).toHaveLength(1);
    expect(quiet[0]).toMatchObject({ kind: 'tool-group', notice: 'patrol' });

    const asked = foldTimeline(buildTimeline([user('输出了什么'), reply], false), false, new Set());
    expect(asked.map((item) => item.kind)).toEqual(['user', 'text']);
  });

  it('插件投递被 silence_turn 收尾时连同卡片收成一行，展开能看原文', () => {
    const messages = [
      user('在吗'),
      { role: 'assistant', content: [{ type: 'text', text: '在' }] },
      plugin('J3n5en/enso-plugins 轮询连续失败 3 次'),
      ...silence('s'),
    ] satisfies ProjectedMessage[];
    const folded = foldTimeline(buildTimeline(messages, false), false, new Set(), {
      foldToolOnlyTurns: true,
    });
    expect(folded.map((item) => item.kind)).toEqual(['user', 'text', 'tool-group']);
    const group = folded[2];
    expect(group).toMatchObject({ notice: 'seen', expanded: false });
    if (group.kind !== 'tool-group') throw new Error('expected group');

    const opened = foldTimeline(buildTimeline(messages, false), false, new Set([group.key]), {
      foldToolOnlyTurns: true,
    });
    expect(opened.find((item) => item.kind === 'plugin-message')).toMatchObject({
      text: 'J3n5en/enso-plugins 轮询连续失败 3 次',
    });
  });

  it('连续几条插件投递一起被静默时合成一行，没静默的投递照常展示', () => {
    const merged = foldTimeline(
      buildTimeline([plugin('第一条'), plugin('第二条'), ...silence('s')], false),
      false,
      new Set()
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ kind: 'tool-group', notice: 'seen' });
    if (merged[0].kind !== 'tool-group') throw new Error('expected group');
    expect(merged[0].children.filter((item) => item.kind === 'plugin-message')).toHaveLength(2);

    const shown = foldTimeline(
      buildTimeline(
        [plugin('有新 PR'), { role: 'assistant', content: [{ type: 'text', text: '已派会话' }] }],
        false
      ),
      false,
      new Set(),
      { foldToolOnlyTurns: true }
    );
    expect(shown.map((item) => item.kind)).toEqual(['plugin-message', 'text']);
  });

  it('静默的系统回传之后来的插件投递不被吞进上一轮', () => {
    const updates = '<session-updates>\n- [turn-ended session:c1] 结束了\n</session-updates>';
    const folded = foldTimeline(
      buildTimeline(
        [
          user(updates),
          ...silence('a'),
          plugin('有新 PR'),
          { role: 'assistant', content: [{ type: 'text', text: '已派会话' }] },
        ],
        false
      ),
      false,
      new Set()
    );
    expect(folded.map((item) => item.kind)).toEqual(['tool-group', 'plugin-message', 'text']);
  });

  it('相邻几轮都被静默时合成一条静默行，开着「收起已完成过程」也不变成「已工作」', () => {
    const updates = '<session-updates>\n- [turn-ended session:c1] 结束了\n</session-updates>';
    const folded = foldTimeline(
      buildTimeline(
        [
          user('在吗'),
          { role: 'assistant', content: [{ type: 'text', text: '在' }] },
          plugin('轮询失败'),
          ...silence('a'),
          user(updates),
          ...silence('b'),
          plugin('PR 已合并'),
          ...silence('c'),
          plugin('有新 PR'),
          { role: 'assistant', content: [{ type: 'text', text: '已派会话' }] },
        ],
        false
      ),
      false,
      new Set(),
      { foldToolOnlyTurns: true, collapseCompletedActivity: true }
    );
    expect(folded.map((item) => item.kind)).toEqual([
      'user',
      'text',
      'tool-group',
      'plugin-message',
      'text',
    ]);
    const group = folded[2];
    expect(group).toMatchObject({ notice: 'seen', expanded: false, count: 3 });
    if (group.kind !== 'tool-group') throw new Error('expected group');
    expect(group.children.filter((item) => item.kind === 'plugin-message')).toHaveLength(2);
  });
});
