import type { ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';
import { thinkingItem, toolItem, userItem } from './timeline.testUtils';

const kinds = (items: TimelineItem[]) =>
  items.map((item) => (item.kind === 'tool' ? `${item.kind}:${item.name}` : item.kind));

const namedText = (key: string, text: string): TimelineItem => ({
  kind: 'text',
  key,
  text,
  streaming: false,
});

const artifactTool = (key: string): TimelineItem =>
  ({
    ...toolItem(key, 'artifact'),
    artifactCard: { action: 'create', path: 'report.html', title: 'Report' },
  }) as TimelineItem;

const askTool = (key: string): TimelineItem =>
  ({
    ...toolItem(key, 'ask_user'),
    ask: { question: 'Proceed?', options: [], answer: '' },
  }) as unknown as TimelineItem;

const planTool = (key: string): TimelineItem =>
  ({
    ...toolItem(key, 'submit_plan'),
    plan: { title: 'Plan', text: 'Do the thing' },
  }) as TimelineItem;

const generatedImageTool = (key: string): TimelineItem =>
  ({
    ...toolItem(key, 'image_generate'),
    generatedImages: ['/tmp/generated.png'],
  }) as TimelineItem;

const pluginArtifactTool = (key: string): TimelineItem =>
  ({
    ...toolItem(key, 'plugin_tool'),
    pluginArtifacts: [{ path: '/tmp/out.html', title: 'Out' }],
  }) as unknown as TimelineItem;

const pendingPlanRow = (key: string): TimelineItem =>
  ({ ...toolItem(key, 'custom_tool'), state: 'reviewing' }) as TimelineItem;

const errorRow = (key: string): TimelineItem => ({ kind: 'error', key, text: 'boom' });

function fourTurns(): TimelineItem[] {
  return [
    userItem('u1'),
    thinkingItem('think1'),
    namedText('mid1', 'intermediate progress'),
    toolItem('tool1', 'bash'),
    artifactTool('art1'),
    askTool('ask1'),
    planTool('plan1'),
    generatedImageTool('gen1'),
    pluginArtifactTool('plug1'),
    pendingPlanRow('pend1'),
    errorRow('err1'),
    namedText('final1', 'final conclusion one'),
    userItem('u2'),
    toolItem('tool2', 'read'),
    namedText('final2', 'final conclusion two'),
    userItem('u3'),
    toolItem('tool3', 'bash'),
    namedText('final3', 'final conclusion three'),
    userItem('u4'),
    toolItem('tool4', 'bash'),
    namedText('final4', 'final conclusion four'),
  ];
}

describe('foldTimeline 纯净裁剪（pureModeKeepTurns）', () => {
  it('关闭时不裁剪：缺省选项与显式 0 保持原行为一致', () => {
    const items = fourTurns();
    const opts = { collapseCompletedActivity: true } as const;
    const baseline = foldTimeline(items, false, new Set(), opts);
    const off = foldTimeline(items, false, new Set(), { ...opts, pureModeKeepTurns: undefined });
    const zero = foldTimeline(items, false, new Set(), { ...opts, pureModeKeepTurns: 0 });
    expect(off).toEqual(baseline);
    expect(zero).toEqual(baseline);
    expect(kinds(off)).toEqual(kinds(baseline));
  });

  it('轮次数不超过阈值时完全不裁剪', () => {
    const items = fourTurns();
    const opts = { collapseCompletedActivity: false } as const;
    const baseline = foldTimeline(items, false, new Set(), opts);
    const same = foldTimeline(items, false, new Set(), { ...opts, pureModeKeepTurns: 4 });
    expect(same).toEqual(baseline);
  });

  it('只裁剪阈值外的历史轮次，保留问题、最终结论、交付物与待交互行', () => {
    const items = fourTurns();
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 2,
      pendingPlanKey: 'pend1',
    });
    expect(kinds(folded)).toEqual([
      'user',
      'tool:artifact',
      'tool:ask_user',
      'tool:submit_plan',
      'tool:image_generate',
      'tool:plugin_tool',
      'tool:custom_tool',
      'error',
      'text',
      'user',
      'text',
      'user',
      'tool:bash',
      'text',
      'user',
      'tool:bash',
      'text',
    ]);
    const byKey = new Map(folded.map((item) => [item.key, item]));
    expect(byKey.has('mid1')).toBe(false);
    expect(byKey.has('think1')).toBe(false);
    expect(byKey.has('tool1')).toBe(false);
    expect(byKey.get('final1')).toBeDefined();
    // 裁剪后的保留行不被过程折叠吞进 tool-group
    expect(byKey.get('art1')).toMatchObject({ kind: 'tool', name: 'artifact' });
    expect(byKey.get('ask1')).toMatchObject({ kind: 'tool', name: 'ask_user' });
    expect(byKey.get('plan1')).toMatchObject({ kind: 'tool', name: 'submit_plan' });
    // 最近两轮保持完整
    expect(byKey.get('tool3')).toBeDefined();
    expect(byKey.get('tool4')).toBeDefined();
  });

  it('最终结论后紧跟保留交付物行时，结论正文和交付物都不被过程折叠吞掉', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      toolItem('t1', 'bash'),
      namedText('final1', '最终结论'),
      artifactTool('art1'),
      userItem('u2'),
      namedText('final2', '最新结论'),
    ];
    for (const extra of [
      {},
      { collapseLiveActivity: true, liveActivityFoldDelaySec: 0 },
    ] as const) {
      const folded = foldTimeline(items, false, new Set(), {
        collapseCompletedActivity: true,
        pureModeKeepTurns: 1,
        ...extra,
      });
      expect(folded.map((item) => item.key)).toEqual(['u1', 'final1', 'art1', 'u2', 'final2']);
    }
  });

  it('阈值外的轮次保留失败的工具行，不把它当普通过程裁掉', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      toolItem('okTool', 'bash'),
      { ...toolItem('failedTool', 'bash'), state: 'error' } as TimelineItem,
      namedText('final1', '结论一'),
      userItem('u2'),
      namedText('final2', '结论二'),
    ];
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    expect(folded.map((item) => item.key)).toEqual(['u1', 'failedTool', 'final1', 'u2', 'final2']);
    expect(folded.find((item) => item.key === 'failedTool')).toMatchObject({
      kind: 'tool',
      state: 'error',
    });
  });

  it('阈值外的轮次只留最后一条正文，中间进度正文被裁掉', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      namedText('a1', '第一段'),
      namedText('a2', '第二段'),
      namedText('a3', '最终结论'),
      userItem('u2'),
      namedText('b1', '最近一轮'),
      userItem('u3'),
      namedText('c1', '最近二轮'),
    ];
    const folded = foldTimeline(items, false, new Set(), { pureModeKeepTurns: 2 });
    expect(folded.map((item) => item.key)).toEqual(['u1', 'a3', 'u2', 'b1', 'u3', 'c1']);
  });

  it('已由现有自动折叠收起的轮次保持收起条，不因纯净模式展开', () => {
    const messages = [
      { role: 'user', entryId: 'u1', content: [{ type: 'text', text: 'q1' }] },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', text: 't1' },
          { type: 'text', text: 'answer1' },
        ],
        stopReason: 'stop',
      },
      { role: 'user', entryId: 'u2', content: [{ type: 'text', text: 'q2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer2' }], stopReason: 'stop' },
      { role: 'user', entryId: 'u3', content: [{ type: 'text', text: 'q3' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer3' }], stopReason: 'stop' },
    ] as unknown as ProjectedMessage[];
    const items = buildTimeline(messages, false);
    const folded = foldTimeline(items, false, new Set(), {
      autoCollapseCompletedTurns: true,
      pureModeKeepTurns: 1,
    });
    const users = folded.filter(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    expect(users.map((user) => user.collapsed)).toEqual([true, true, undefined]);
    expect(folded.some((item) => item.kind === 'text' && item.text === 'answer1')).toBe(false);
    expect(folded.some((item) => item.kind === 'text' && item.text === 'answer3')).toBe(true);
  });
});
