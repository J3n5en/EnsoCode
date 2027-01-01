import type { AgentSessionCustomEntry, ProjectedMessage } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { buildTimeline, foldTimeline, type TimelineItem } from './timeline';
import { thinkingItem, toolItem, turnOverrides, userItem } from './timeline.testUtils';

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
    expect(byKey.has('err1')).toBe(false);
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

  it('阈值外的轮次裁掉失败的工具行：错误信息不再进纯净视图，非纯净折叠保持原样', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      toolItem('okTool', 'bash'),
      { ...toolItem('failedTool', 'bash'), state: 'error' } as TimelineItem,
      { ...toolItem('failedPatch', 'apply_patch'), state: 'error' } as TimelineItem,
      { ...artifactTool('failedArtifact'), state: 'error' } as TimelineItem,
      { ...toolItem('failedSandbox', 'codemode'), state: 'error' } as TimelineItem,
      errorRow('err1'),
      namedText('final1', '结论一'),
      userItem('u2'),
      namedText('final2', '结论二'),
    ];
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    expect(folded.map((item) => item.key)).toEqual(['u1', 'final1', 'u2', 'final2']);
    expect(folded.some((item) => item.key === 'failedTool')).toBe(false);
    expect(folded.some((item) => item.key === 'failedPatch')).toBe(false);
    expect(folded.some((item) => item.key === 'failedArtifact')).toBe(false);
    expect(folded.some((item) => item.key === 'failedSandbox')).toBe(false);
    expect(folded.some((item) => item.key === 'err1')).toBe(false);
    // 非纯净路径不裁：失败工具行仍在
    const plain = foldTimeline(items, false, new Set(), { collapseCompletedActivity: false });
    const plainKeys = new Set<string>();
    for (const item of plain) {
      plainKeys.add(item.key);
      if (item.kind === 'tool-group') {
        for (const child of item.children) plainKeys.add(child.key);
      }
    }
    for (const key of [
      'okTool',
      'failedTool',
      'failedPatch',
      'failedArtifact',
      'failedSandbox',
      'err1',
    ]) {
      expect(plainKeys.has(key)).toBe(true);
    }
  });

  it('纯净裁剪不保留任何 error / 失败 / 警告类行，正常交付物与待交互行仍保留', () => {
    const approval = { model: 'm', allow: 0.1, ask: 0.2, block: 0.7 } as const;
    const items: TimelineItem[] = [
      userItem('u1'),
      {
        ...toolItem('dcg', 'bash'),
        dcgWarning: { ruleId: 'r1', reason: 'warn', severity: 'low' },
      } as TimelineItem,
      {
        ...toolItem('shellFail', 'bash'),
        shellFailure: { kind: 'exit_nonzero', retryable: true, exitCode: 1 },
      } as TimelineItem,
      {
        ...toolItem('sandboxFail', 'codemode'),
        sandbox: {
          status: 'failed',
          error: 'boom',
          calls: [{ name: 'write', ok: false, error: 'denied' }],
        },
      } as TimelineItem,
      {
        ...toolItem('sandboxCallFail', 'exec'),
        sandbox: {
          status: 'completed',
          calls: [{ name: 'write', ok: false, error: 'denied' }],
        },
      } as TimelineItem,
      {
        ...toolItem('denied', 'bash'),
        approvalReview: { ...approval, verdict: 'deny' },
      } as TimelineItem,
      {
        ...artifactTool('allowedArtifact'),
        approvalReview: { ...approval, verdict: 'allow' },
      } as TimelineItem,
      { ...toolItem('nested', 'codemode'), nestedPending: 1, state: 'running' } as TimelineItem,
      toolItem('goalBlocked', 'goal_blocked'),
      toolItem('goalFailed', 'goal_failed'),
      toolItem('goalComplete', 'goal_complete'),
      toolItem('goalWait', 'goal_wait'),
      toolItem('badPlan', 'submit_plan'),
      planTool('goodPlan'),
      artifactTool('art1'),
      { ...toolItem('failedPatch', 'apply_patch'), state: 'error' } as TimelineItem,
      { ...toolItem('failedEdit', 'edit'), state: 'error' } as TimelineItem,
      { ...toolItem('failedWrite', 'write'), state: 'error' } as TimelineItem,
      { kind: 'error', key: 'err1', text: 'boom' },
      {
        kind: 'interrupted',
        key: 'intr',
        at: 1,
        exitKind: 'quit',
        unfinishedTools: [],
      } as unknown as TimelineItem,
      {
        kind: 'session-custom',
        key: 'custom-failed',
        entry: {
          kind: 'agent-failed',
          child: { childSessionId: 'c', instanceName: 'worker' },
          errorCode: 'x',
          message: 'bad',
          at: 1,
        },
      } as unknown as TimelineItem,
      namedText('final1', '结论一'),
      userItem('u2'),
      namedText('final2', '最新结论'),
    ];
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const keys = new Set(folded.map((item) => item.key));
    for (const key of [
      'dcg',
      'shellFail',
      'sandboxFail',
      'sandboxCallFail',
      'denied',
      'nested',
      'goalBlocked',
      'goalFailed',
      'badPlan',
      'failedPatch',
      'failedEdit',
      'failedWrite',
      'err1',
      'intr',
      'custom-failed',
    ]) {
      expect(keys.has(key)).toBe(false);
    }
    expect(keys.has('allowedArtifact')).toBe(true);
    expect(keys.has('goodPlan')).toBe(true);
    expect(keys.has('goalComplete')).toBe(true);
    expect(keys.has('goalWait')).toBe(true);
    expect(keys.has('art1')).toBe(true);
    expect(keys.has('final1')).toBe(true);
    expect(keys.has('final2')).toBe(true);
    // 非纯净路径不裁掉这些 error/失败/警告行
    const plain = foldTimeline(items, false, new Set(), { collapseCompletedActivity: false });
    const plainKeys = new Set<string>();
    for (const item of plain) {
      plainKeys.add(item.key);
      if (item.kind === 'tool-group') {
        for (const child of item.children) plainKeys.add(child.key);
      }
    }
    for (const key of ['dcg', 'shellFail', 'sandboxFail', 'denied', 'goalBlocked', 'err1']) {
      expect(plainKeys.has(key)).toBe(true);
    }
  });

  it('显式展开的旧轮次跳过纯净裁剪并标记 pureExpanded', () => {
    const items = fourTurns();
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      turnOverrides: turnOverrides([['u1', false]]),
    });
    const byKey = new Map(folded.map((item) => [item.key, item]));
    expect(byKey.has('mid1')).toBe(true);
    expect(byKey.has('tool1')).toBe(true);
    expect(byKey.has('think1')).toBe(true);
    expect(byKey.get('u1')).toMatchObject({ kind: 'user', pureExpanded: true });
    expect(byKey.get('u1')?.kind === 'user' && byKey.get('u1')).not.toMatchObject({
      pureTrimmed: true,
    });
    expect(byKey.get('u2')).toMatchObject({ kind: 'user', pureTrimmed: true });
  });

  it('显式展开但本轮没有任何可裁剪行时不标记 pureExpanded', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      namedText('final1', '仅结论'),
      userItem('u2'),
      namedText('final2', '最新结论'),
    ];
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      turnOverrides: turnOverrides([['u1', false]]),
    });
    const u1 = folded.find((item) => item.key === 'u1');
    expect(u1?.kind === 'user' && u1.pureExpanded).toBeUndefined();
  });

  it('批量与跳转来源的展开不算纯模式显式展开', () => {
    for (const source of ['batch', 'jump'] as const) {
      const folded = foldTimeline(fourTurns(), false, new Set(), {
        collapseCompletedActivity: false,
        pureModeKeepTurns: 1,
        turnOverrides: turnOverrides([['u1', false]], source),
      });
      const u1 = folded.find((item) => item.key === 'u1');
      expect(u1).toMatchObject({ kind: 'user', pureTrimmed: true });
      expect(u1).not.toMatchObject({ pureExpanded: true });
      expect(folded.some((item) => item.key === 'think1')).toBe(false);
    }
  });

  it('临时跳转展开旧轮显示过程行但只标记 pureJumpExpanded', () => {
    const folded = foldTimeline(fourTurns(), false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      temporaryExpandedTurnIds: new Set(['u1']),
    });
    const u1 = folded.find((item) => item.key === 'u1');
    expect(u1).toMatchObject({ kind: 'user', pureJumpExpanded: true });
    expect(u1).not.toMatchObject({ pureExpanded: true });
    expect(folded.some((item) => item.key === 'think1')).toBe(true);
    expect(folded.some((item) => item.key === 'mid1')).toBe(true);
  });

  it('旧 plugin-message 轮次可临时展开且仍过滤失败 shell 行', () => {
    const items: TimelineItem[] = [
      {
        kind: 'plugin-message',
        key: 'pm1',
        text: '插件投递',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      thinkingItem('pm-think'),
      { ...toolItem('pm-fail', 'bash'), output: 'Command exited with code 1' },
      namedText('pm-reply', '插件回复'),
      userItem('u1'),
      namedText('final1', '结论1'),
      userItem('u2'),
      namedText('final2', '结论2'),
    ];
    const trimmed = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(trimmed.some((item) => item.key === 'pm-think')).toBe(false);
    expect(trimmed.some((item) => item.key === 'pm-fail')).toBe(false);
    expect(trimmed.some((item) => item.key === 'pm-reply')).toBe(true);

    const expanded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      temporaryExpandedTurnIds: new Set(['pm1']),
    });
    expect(expanded.some((item) => item.key === 'pm-think')).toBe(true);
    expect(expanded.some((item) => item.key === 'pm-fail')).toBe(false);
    expect(expanded.some((item) => item.key === 'pm-reply')).toBe(true);
  });

  it('旧提醒轮次可临时展开，只展开目标轮次的过程行', () => {
    const injection = (id: string) =>
      `<agent-notification>\nReminder ${id} "巡检" is due: you set it yourself with remind_me ` +
      'at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. Your note:\n巡检\n</agent-notification>';
    const reminderUser = (key: string, id: string): TimelineItem => ({
      ...userItem(key),
      text: injection(id),
      timestamp: 1000,
    });
    const items: TimelineItem[] = [
      reminderUser('r1', 'r0000000a'),
      thinkingItem('r-think1'),
      namedText('r-final1', '巡检完成1'),
      reminderUser('r2', 'r0000000b'),
      thinkingItem('r-think2'),
      namedText('r-final2', '巡检完成2'),
      userItem('u3'),
      namedText('final3', '结论3'),
    ];
    const groupKey = 'reminder-turns:r2';
    const trimmed = foldTimeline(items, false, new Set([groupKey]), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(trimmed.some((item) => item.key === 'r-think1')).toBe(false);
    expect(trimmed.some((item) => item.key === 'r-think2')).toBe(false);
    expect(trimmed.some((item) => item.key === 'r-final1')).toBe(true);
    expect(trimmed.some((item) => item.key === 'r-final2')).toBe(true);

    const expanded = foldTimeline(items, false, new Set([groupKey]), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      temporaryExpandedTurnIds: new Set(['r1']),
    });
    expect(expanded.some((item) => item.key === 'r-think1')).toBe(true);
    expect(expanded.some((item) => item.key === 'r-think2')).toBe(false);
    expect(expanded.some((item) => item.key === 'r-final1')).toBe(true);
    expect(expanded.some((item) => item.key === 'r-final2')).toBe(true);
  });

  it('被裁轮次标记 pureTrimmed，最近保留轮次不标记', () => {
    const items = fourTurns();
    const folded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
    });
    const users = folded.filter(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    expect(users.map((user) => [user.key, user.pureTrimmed === true])).toEqual([
      ['u1', true],
      ['u2', true],
      ['u3', false],
      ['u4', false],
    ]);
  });

  it('阈值外轮次里的 generation 分隔行不被纯净裁剪吞掉', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      namedText('final1', '结论一'),
      { kind: 'generation', key: 'g1', at: 100 },
      userItem('u2'),
      namedText('final2', '结论二'),
      userItem('u3'),
      namedText('final3', '结论三'),
    ];
    const folded = foldTimeline(items, false, new Set(), { pureModeKeepTurns: 1 });
    expect(folded.map((item) => item.key)).toEqual([
      'u1',
      'final1',
      'g1',
      'u2',
      'final2',
      'u3',
      'final3',
    ]);
  });

  it('暂缓边界：新轮追加时不把原边界内的完整轮次裁掉，旧页前置后仍按同一边界轮次裁剪', () => {
    const fullTurn = (n: string, text: string): TimelineItem[] => [
      userItem(n),
      thinkingItem(`think${n}`),
      namedText(`final${n}`, text),
    ];
    const base = [
      ...fullTurn('u1', '一'),
      ...fullTurn('u2', '二'),
      ...fullTurn('u3', '三'),
      ...fullTurn('u4', '四'),
    ];
    const frozen = 'u3';
    const appended = foldTimeline([...base, ...fullTurn('u5', '五')], false, new Set(), {
      pureModeKeepTurns: 2,
      pureModeTrimStartTurnId: frozen,
    });
    expect(appended.map((item) => item.key)).not.toContain('thinku1');
    expect(appended.map((item) => item.key)).not.toContain('thinku2');
    // 冻结边界 u3 后新到的 u5 不会把 u3 挤进裁剪区
    expect(appended.map((item) => item.key)).toEqual(
      expect.arrayContaining(['thinku3', 'thinku4', 'thinku5'])
    );
    const prepended = foldTimeline([...fullTurn('u0', '零'), ...base], false, new Set(), {
      pureModeKeepTurns: 2,
      pureModeTrimStartTurnId: frozen,
    });
    const prependedKeys = prepended.map((item) => item.key);
    expect(prependedKeys).not.toContain('thinku0');
    expect(prependedKeys).not.toContain('thinku1');
    expect(prependedKeys).not.toContain('thinku2');
    expect(prependedKeys).toEqual(expect.arrayContaining(['thinku3', 'thinku4']));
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

  it('纯净模式旧轮由纯裁剪接管，不再被自动折叠吞成收起条；关闭纯净模式恢复自动折叠', () => {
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
    // 阈值外旧轮保持纯裁剪（问题/结论），不生成隐藏结论的收起条
    expect(users.map((user) => user.collapsed)).toEqual([undefined, undefined, undefined]);
    expect(users[0]).toMatchObject({ pureTrimmed: true });
    expect(folded.some((item) => item.kind === 'text' && item.text === 'answer1')).toBe(true);
    expect(folded.some((item) => item.kind === 'text' && item.text === 'answer2')).toBe(true);
    expect(folded.some((item) => item.kind === 'text' && item.text === 'answer3')).toBe(true);
    expect(folded.some((item) => item.kind === 'thinking')).toBe(false);

    // 阈值内最近轮次仍按自动折叠规则处理
    const recent = foldTimeline(items, false, new Set(), {
      autoCollapseCompletedTurns: true,
      pureModeKeepTurns: 2,
    });
    expect(recent.find((item) => item.kind === 'user' && item.turnId === 'u2')).toMatchObject({
      collapsed: true,
    });
    expect(recent.find((item) => item.kind === 'user' && item.turnId === 'u1')).not.toMatchObject({
      collapsed: true,
    });

    // 关闭纯净模式：恢复原有自动折叠行为
    const plain = foldTimeline(items, false, new Set(), { autoCollapseCompletedTurns: true });
    const plainUsers = plain.filter(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    expect(plainUsers.map((user) => user.collapsed)).toEqual([true, true, undefined]);
    expect(plain.some((item) => item.kind === 'text' && item.text === 'answer1')).toBe(false);
  });

  it('真实消息链路：apply_patch/edit/write/bash/沙箱失败、后台任务提醒与错误行都被纯净裁剪', () => {
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const userText = (text: string, timestamp: number) =>
      msg('user', [{ type: 'text', text }], timestamp);
    const messages: ProjectedMessage[] = [
      userText('q1', 1000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'false' } },
          { type: 'toolCall', id: 'b2', name: 'bash', arguments: { command: 'git reset --hard' } },
          { type: 'toolCall', id: 'p1', name: 'apply_patch', arguments: { input: 'bad' } },
          { type: 'toolCall', id: 'p2', name: 'apply_patch', arguments: { input: 'bad2' } },
          { type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'a.ts' } },
          { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'b.ts', content: 'x' } },
          { type: 'toolCall', id: 'c1', name: 'codemode', arguments: { code: 'throw 1' } },
        ],
        1100
      ),
      msg('toolResult', [{ type: 'text', text: 'Command exited with code 1' }], 1110, {
        toolCallId: 'b1',
        toolName: 'bash',
        isError: true,
        shellFailure: { kind: 'exit_nonzero', retryable: true, exitCode: 1 },
      }),
      msg('toolResult', [{ type: 'text', text: 'warn text' }], 1120, {
        toolCallId: 'b2',
        toolName: 'bash',
        isError: false,
        dcgWarning: { ruleId: 'core.git:reset-hard', reason: 'warn', severity: 'low' },
      }),
      msg('toolResult', [{ type: 'text', text: 'Patch failed.\nError: bad' }], 1130, {
        toolCallId: 'p1',
        toolName: 'apply_patch',
        isError: true,
        applyPatchOutcome: {
          status: 'failed',
          applied: [],
          failed: ['a.ts'],
          unattempted: [],
          uncertain: [],
          error: 'bad',
        },
      }),
      msg('toolResult', [{ type: 'text', text: 'Patch partial.\nError: part' }], 1140, {
        toolCallId: 'p2',
        toolName: 'apply_patch',
        isError: true,
        applyPatchOutcome: {
          status: 'partial',
          applied: ['ok.ts'],
          failed: ['bad.ts'],
          unattempted: [],
          uncertain: [],
          error: 'part',
        },
      }),
      msg('toolResult', [{ type: 'text', text: 'edit failed' }], 1150, {
        toolCallId: 'e1',
        toolName: 'edit',
        isError: true,
      }),
      msg('toolResult', [{ type: 'text', text: 'write failed' }], 1160, {
        toolCallId: 'w1',
        toolName: 'write',
        isError: true,
      }),
      msg('toolResult', [{ type: 'text', text: 'boom' }], 1170, {
        toolCallId: 'c1',
        toolName: 'codemode',
        isError: true,
      }),
      userText('<background-task-update>\n后台完成\n</background-task-update>', 1200),
      msg('assistant', [{ type: 'text', text: 'final1' }], 1300, {
        errorMessage: 'model exploded',
      }),
      userText('q2', 3000),
      msg('assistant', [{ type: 'text', text: 'final2' }], 3100),
      userText('q3', 4000),
      msg('assistant', [{ type: 'text', text: 'final3' }], 4100),
    ];
    const entries: AgentSessionCustomEntry[] = [
      { kind: 'task-wrap-up-nudge', count: 2, at: 1250 },
      {
        kind: 'agent-failed',
        child: {
          sessionId: 's',
          generation: 'g',
          instanceId: 'i',
          instanceName: 'w',
          typeKey: 'builtin:worker',
        },
        errorCode: 'x',
        message: 'bad',
        at: 1260,
      },
    ];
    const built = buildTimeline(messages, false, entries);
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const rows = folded.map((item) =>
      item.kind === 'tool'
        ? `tool:${item.name}:${item.state}`
        : item.kind === 'session-custom'
          ? `custom:${item.entry.kind}`
          : item.kind === 'text'
            ? `text:${item.text}`
            : item.kind === 'user'
              ? `user:${item.text}`
              : item.kind
    );
    expect(rows).toEqual([
      'user:q1',
      'text:final1',
      'user:q2',
      'text:final2',
      'user:q3',
      'text:final3',
    ]);
    expect(JSON.stringify(folded)).not.toContain('model exploded');
    expect(JSON.stringify(folded)).not.toContain('Command exited with code 1');
    expect(JSON.stringify(folded)).not.toContain('task-wrap-up-nudge');
    expect(JSON.stringify(folded)).not.toContain('后台完成');

    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: false });
    const plainJson = JSON.stringify(plain);
    expect(plainJson).toContain('model exploded');
    expect(plainJson).toContain('Command exited with code 1');
    expect(plainJson).toContain('task-wrap-up-nudge');
    expect(plainJson).toContain('后台完成');
    expect(plainJson).toContain('Patch partial.');
  });

  it('提醒轮次聚合行里的旧轮次同样裁掉错误工具、后台任务提醒与完成通知', () => {
    const injection = (id: string, label: string) =>
      `<agent-notification>\nReminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const messages: ProjectedMessage[] = [
      msg('user', [{ type: 'text', text: injection('r0000000a', '巡检') }], 1000),
      msg('assistant', [{ type: 'text', text: '巡检完成1' }], 2000),
      msg('user', [{ type: 'text', text: injection('r0000000b', '巡检') }], 3000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'false' } },
          { type: 'text', text: '巡检完成2' },
        ],
        4000
      ),
      msg('toolResult', [{ type: 'text', text: 'Command exited with code 1' }], 4100, {
        toolCallId: 'b1',
        toolName: 'bash',
        isError: true,
        shellFailure: { kind: 'exit_nonzero', retryable: true, exitCode: 1 },
      }),
      msg(
        'user',
        [{ type: 'text', text: '<background-task-update>\n后台完成\n</background-task-update>' }],
        4200
      ),
      msg('user', [{ type: 'text', text: 'q2' }], 5000),
      msg('assistant', [{ type: 'text', text: 'final2' }], 6000),
    ];
    const entries: AgentSessionCustomEntry[] = [{ kind: 'task-wrap-up-nudge', count: 2, at: 4150 }];
    const built = buildTimeline(messages, false, entries);
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const group = folded.find((item) => item.kind === 'reminder-turns');
    expect(group?.kind).toBe('reminder-turns');
    if (group?.kind !== 'reminder-turns') return;
    expect(group.turns.map((turn) => turn.rows.map((row) => row.kind))).toEqual([
      ['text'],
      ['text'],
    ]);
    expect(JSON.stringify(group)).not.toContain('Command exited with code 1');
    expect(JSON.stringify(group)).not.toContain('task-wrap-up-nudge');
    expect(JSON.stringify(group)).not.toContain('后台完成');
    // 展开聚合组时，平铺在组外的旧行同样按纯净谓词裁剪
    const expanded = foldTimeline(built, false, new Set([group.key]), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(expanded.some((item) => item.kind === 'tool' && item.state === 'error')).toBe(false);
    expect(expanded.some((item) => item.kind === 'session-custom')).toBe(false);
    expect(expanded.some((item) => item.kind === 'task-note')).toBe(false);
    expect(expanded.some((item) => item.kind === 'text' && item.text === '巡检完成2')).toBe(true);
    // 阈值覆盖提醒轮次时保留完整历史
    const kept = foldTimeline(built, false, new Set(), { pureModeKeepTurns: 8 });
    expect(JSON.stringify(kept)).toContain('Command exited with code 1');
    expect(JSON.stringify(kept)).toContain('task-wrap-up-nudge');
    // 非纯净路径不变
    const plain = foldTimeline(built, false, new Set());
    expect(JSON.stringify(plain)).toContain('Command exited with code 1');
    expect(JSON.stringify(plain)).toContain('task-wrap-up-nudge');
    expect(JSON.stringify(plain)).toContain('后台完成');
  });

  it('旧轮次用户行上由宿主搭的后台任务收尾清单在纯净模式下剥掉，保留提问正文', () => {
    const W = [
      '<background-tasks-wrap-up>',
      'These background tasks are still running and you have not said what happens to them:',
      '- task-1-a: pnpm dev (running 0m)',
      'Call task_settle once for all of them.',
      '</background-tasks-wrap-up>',
    ].join('\n');
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const messages: ProjectedMessage[] = [
      msg('user', [{ type: 'text', text: 'q1' }], 1000),
      msg('assistant', [{ type: 'text', text: 'final1' }], 2000),
      msg('user', [{ type: 'text', text: `${W}\n\nnext question` }], 3000),
      msg('assistant', [{ type: 'text', text: 'final2' }], 4000),
      msg('user', [{ type: 'text', text: 'q3' }], 5000),
      msg('assistant', [{ type: 'text', text: 'final3' }], 6000),
    ];
    const built = buildTimeline(messages, false, [
      { kind: 'task-wrap-up-nudge', count: 1, at: 2500 },
    ]);
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const users = folded.filter(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    const oldQuestion = users.find((user) => user.text.includes('next question'));
    expect(oldQuestion?.hostTaskWrapUp).toBeUndefined();
    expect(oldQuestion?.text).toBe('next question');
    // 非纯净路径保留宿主收尾清单
    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: false });
    expect(plain.some((item) => item.kind === 'user' && item.hostTaskWrapUp === true)).toBe(true);
  });

  it('/skill 块后的后台任务收尾清单同样在纯净旧轮次剥掉，非纯净保留', () => {
    const text = [
      '<skill name="demo" location="/tmp/demo.md">\nReferences are relative to /tmp.\n\nbody\n</skill>',
      '',
      '<background-tasks-wrap-up>',
      'These background tasks are still running and you have not said what happens to them:',
      '- task-1-a: pnpm dev (running 0m)',
      'Call task_settle once for all of them.',
      '</background-tasks-wrap-up>',
      '',
      'run demo',
    ].join('\n');
    const msg = (role: string, content: unknown[], timestamp: number) =>
      ({ role, content, timestamp }) as unknown as ProjectedMessage;
    const built = buildTimeline(
      [
        msg('user', [{ type: 'text', text: 'q1' }], 1000),
        msg('assistant', [{ type: 'text', text: 'final1' }], 2000),
        msg('user', [{ type: 'text', text }], 3000),
        msg('assistant', [{ type: 'text', text: 'final2' }], 4000),
        msg('user', [{ type: 'text', text: 'q3' }], 5000),
        msg('assistant', [{ type: 'text', text: 'final3' }], 6000),
      ],
      false,
      [{ kind: 'task-wrap-up-nudge', count: 1, at: 2500 }]
    );
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const oldQuestion = folded.find(
      (item): item is Extract<TimelineItem, { kind: 'user' }> =>
        item.kind === 'user' && item.text.includes('run demo')
    );
    expect(oldQuestion?.hostTaskWrapUp).toBeUndefined();
    expect(oldQuestion?.text).not.toContain('background-tasks-wrap-up');
    expect(oldQuestion?.text).toContain('run demo');
    expect(oldQuestion?.text).toContain('<skill name="demo"');
    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: false });
    expect(plain.some((item) => item.kind === 'user' && item.hostTaskWrapUp === true)).toBe(true);
  });

  it('自动折叠旧轮在纯净模式下由纯裁剪接管并去掉错误/打断行，普通折叠仍保留', () => {
    const messages = [
      { role: 'user', entryId: 'u1', content: [{ type: 'text', text: 'q1' }] },
      {
        role: 'assistant',
        content: [{ type: 'text', text: 'answer1' }],
        errorMessage: 'model exploded',
      },
      { role: 'user', entryId: 'u2', content: [{ type: 'text', text: 'q2' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'answer2' }] },
    ] as unknown as ProjectedMessage[];
    const items = buildTimeline(messages, false);
    const pure = foldTimeline(items, false, new Set(), {
      autoCollapseCompletedTurns: true,
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(pure.some((item) => item.kind === 'error')).toBe(false);
    const collapsed = pure.find(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    expect(collapsed?.collapsed).toBeUndefined();
    expect(collapsed).toMatchObject({ pureTrimmed: true });
    const plain = foldTimeline(items, false, new Set(), {
      autoCollapseCompletedTurns: true,
      collapseCompletedActivity: false,
    });
    expect(plain.some((item) => item.kind === 'error')).toBe(true);
  });

  it('提醒轮次与普通用户轮次按同一时间序计入最近 N 轮，不会留下比已裁提醒更老的未裁用户轮次', () => {
    const injection = (id: string, label: string) =>
      `<agent-notification>\nReminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const messages: ProjectedMessage[] = [
      msg('user', [{ type: 'text', text: 'q1' }], 1000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'echo 1' } },
          { type: 'text', text: 'final1' },
        ],
        1100
      ),
      msg('toolResult', [{ type: 'text', text: '1' }], 1110, {
        toolCallId: 't1',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: 'q2' }], 2000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'echo 2' } },
          { type: 'text', text: 'final2' },
        ],
        2100
      ),
      msg('toolResult', [{ type: 'text', text: '2' }], 2110, {
        toolCallId: 't2',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: injection('r00000001', '巡检') }], 3000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'tr1', name: 'bash', arguments: { command: 'echo r1' } },
          { type: 'text', text: '巡检1' },
        ],
        3100
      ),
      msg('toolResult', [{ type: 'text', text: 'r1' }], 3110, {
        toolCallId: 'tr1',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: injection('r00000002', '巡检') }], 4000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'tr2', name: 'bash', arguments: { command: 'echo r2' } },
          { type: 'text', text: '巡检2' },
        ],
        4100
      ),
      msg('toolResult', [{ type: 'text', text: 'r2' }], 4110, {
        toolCallId: 'tr2',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: 'q3' }], 5000),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 't3', name: 'bash', arguments: { command: 'echo 3' } },
          { type: 'text', text: 'final3' },
        ],
        5100
      ),
      msg('toolResult', [{ type: 'text', text: '3' }], 5110, {
        toolCallId: 't3',
        toolName: 'bash',
      }),
    ];
    const built = buildTimeline(messages, false);
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
    });
    // 总共 5 轮（q1, q2, r1, r2, q3），保留最近 2 轮（r2, q3），更老的 q1/q2/r1 全部裁剪
    const q2 = folded.find(
      (item): item is Extract<TimelineItem, { kind: 'user' }> =>
        item.kind === 'user' && item.text === 'q2'
    );
    expect(q2?.pureTrimmed).toBe(true);
    expect(folded.some((item) => item.kind === 'tool' && item.summary === 'echo 2')).toBe(false);
    expect(folded.some((item) => item.kind === 'tool' && item.summary === 'echo 3')).toBe(true);
    const group = folded.find((item) => item.kind === 'reminder-turns');
    expect(group?.kind).toBe('reminder-turns');
    if (group?.kind !== 'reminder-turns') return;
    expect(group.turns[0]?.rows.some((row) => row.kind === 'tool')).toBe(false);
    expect(group.turns[1]?.rows.some((row) => row.kind === 'tool')).toBe(true);
  });

  it('离底暂缓边界对提醒轮次同样生效：未捕获边界不裁剪，已冻结边界不被新轮次推进', () => {
    const injection = (id: string, label: string) =>
      `<agent-notification>\nReminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const baseMessages: ProjectedMessage[] = [
      msg('user', [{ type: 'text', text: injection('r00000011', '巡检') }], 1000, {
        entryId: 'rem-1',
      }),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'echo r1' } },
          { type: 'text', text: '巡检1' },
        ],
        1100
      ),
      msg('toolResult', [{ type: 'text', text: 'r1' }], 1110, {
        toolCallId: 'b1',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: injection('r00000012', '巡检') }], 2000, {
        entryId: 'rem-2',
      }),
      msg(
        'assistant',
        [
          { type: 'toolCall', id: 'b2', name: 'bash', arguments: { command: 'echo r2' } },
          { type: 'text', text: '巡检2' },
        ],
        2100
      ),
      msg('toolResult', [{ type: 'text', text: 'r2' }], 2110, {
        toolCallId: 'b2',
        toolName: 'bash',
      }),
      msg('user', [{ type: 'text', text: 'q3' }], 3000, { entryId: 'u-3' }),
      msg('assistant', [{ type: 'text', text: 'final3' }], 3100),
    ];
    const builtBase = buildTimeline(baseMessages, false);
    const initialMeta = { pureTrimStartTurnId: null as string | null };
    const initial = foldTimeline(
      builtBase,
      false,
      new Set(),
      { collapseCompletedActivity: false, pureModeKeepTurns: 2 },
      initialMeta
    );
    const groupKey = initial.find((item) => item.kind === 'reminder-turns')?.key;
    expect(groupKey).toBeDefined();
    // 暂缓边界且未捕获时，提醒轮次同样不裁剪
    const heldUnbound = foldTimeline(builtBase, false, new Set([groupKey!]), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      pureModeHoldTrimBoundary: true,
      pureModeTrimStartTurnId: null,
    });
    expect(heldUnbound.some((item) => item.kind === 'tool' && item.summary === 'echo r1')).toBe(
      true
    );
    expect(heldUnbound.some((item) => item.kind === 'tool' && item.summary === 'echo r2')).toBe(
      true
    );
    // 捕获到 rem-2 为最早完整保留轮次后，新追加 q4 不得把展开中的 rem-2 裁掉
    expect(initialMeta.pureTrimStartTurnId).toBe('rem-2');
    const appended = buildTimeline(
      [
        ...baseMessages,
        msg('user', [{ type: 'text', text: 'q4' }], 4000, { entryId: 'u-4' }),
        msg('assistant', [{ type: 'text', text: 'final4' }], 4100),
      ],
      false
    );
    const held = foldTimeline(appended, false, new Set([groupKey!]), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
      pureModeHoldTrimBoundary: true,
      pureModeTrimStartTurnId: initialMeta.pureTrimStartTurnId,
    });
    expect(held.some((item) => item.kind === 'tool' && item.summary === 'echo r1')).toBe(false);
    expect(held.some((item) => item.kind === 'tool' && item.summary === 'echo r2')).toBe(true);
    // 最新提醒轮次曾作为普通 user 行被冻结为边界，随后下一轮提醒到达把它并进 reminder-turns 时仍保持冻结
    const twoReminders = buildTimeline(baseMessages.slice(0, 6), false);
    const remMeta = { pureTrimStartTurnId: null as string | null };
    foldTimeline(
      twoReminders,
      false,
      new Set(),
      { collapseCompletedActivity: false, pureModeKeepTurns: 1 },
      remMeta
    );
    expect(remMeta.pureTrimStartTurnId).toBe('rem-2');
    const threeReminders = buildTimeline(
      [
        ...baseMessages.slice(0, 6),
        msg('user', [{ type: 'text', text: injection('r00000013', '巡检') }], 3000, {
          entryId: 'rem-3',
        }),
        msg('assistant', [{ type: 'text', text: '巡检3' }], 3100),
      ],
      false
    );
    const foldedThree = foldTimeline(threeReminders, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      pureModeHoldTrimBoundary: true,
      pureModeTrimStartTurnId: remMeta.pureTrimStartTurnId,
    });
    const remGroup = foldedThree.find((item) => item.kind === 'reminder-turns');
    expect(remGroup?.kind).toBe('reminder-turns');
    if (remGroup?.kind !== 'reminder-turns') return;
    expect(remGroup.turns[1]?.rows.some((row) => row.kind === 'tool')).toBe(true);
  });

  it('展开的旧提醒轮次仅有交付物工具且无被裁行时，交付物也不被过程折叠吞进 tool-group', () => {
    const items: TimelineItem[] = [
      {
        kind: 'reminder-turns',
        key: 'reminder-turns:r2',
        label: '巡检',
        expanded: true,
        turns: [
          {
            key: 'r1',
            text: '巡检 1',
            rows: [askTool('ask-r1'), pluginArtifactTool('plug-r1'), namedText('txt-r1', '结论1')],
          },
          {
            key: 'r2',
            text: '巡检 2',
            rows: [namedText('txt-r2', '结论2')],
          },
        ],
      },
      { kind: 'reminder-turn', key: 'r1', text: '巡检 1' },
      askTool('ask-r1'),
      pluginArtifactTool('plug-r1'),
      namedText('txt-r1', '结论1'),
      { kind: 'reminder-turn', key: 'r2', text: '巡检 2' },
      namedText('txt-r2', '结论2'),
      userItem('u3'),
      namedText('txt-u3', '结论3'),
    ];
    const folded = foldTimeline(items, false, new Set(['reminder-turns:r2']), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    expect(folded.some((item) => item.kind === 'tool' && item.key === 'ask-r1')).toBe(true);
    expect(folded.some((item) => item.kind === 'tool' && item.key === 'plug-r1')).toBe(true);
    expect(folded.some((item) => item.kind === 'tool-group')).toBe(false);
  });

  it('旧提醒聚合行末尾被 error 打断时，紧跟聚合行后的错误行在纯净模式下也会被裁掉', () => {
    const injection = (id: string, label: string) =>
      `<agent-notification>\nReminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const built = buildTimeline(
      [
        msg('user', [{ type: 'text', text: injection('r00000021', '巡检') }], 1000),
        msg('assistant', [{ type: 'text', text: '巡检1' }], 1100),
        msg('user', [{ type: 'text', text: injection('r00000022', '巡检') }], 2000),
        msg('assistant', [{ type: 'text', text: '巡检2' }], 2100, {
          errorMessage: 'model exploded',
        }),
        msg('user', [{ type: 'text', text: 'q3' }], 3000),
        msg('assistant', [{ type: 'text', text: 'final3' }], 3100),
      ],
      false
    );
    const pureOld = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(pureOld.some((item) => item.kind === 'error')).toBe(false);
    // 末轮提醒在最近保留窗口内时，错误行仍保留
    const pureKept = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
    });
    expect(pureKept.some((item) => item.kind === 'error')).toBe(true);
    // 非纯净路径保留错误行
    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: false });
    expect(plain.some((item) => item.kind === 'error')).toBe(true);
  });

  it('/skill 块后的收尾清单带尾部空白或无额外正文时剥离不损坏正文，且普通用户输入不被误剥', () => {
    const W = [
      '<background-tasks-wrap-up>',
      'These background tasks are still running and you have not said what happens to them:',
      '- task-1-a: pnpm dev (running 0m)',
      'Call task_settle once for all of them.',
      '</background-tasks-wrap-up>',
    ].join('\n');
    const skill =
      '<skill name="demo" location="/tmp/demo.md">\nReferences are relative to /tmp.\n\nbody\n</skill>';
    const msg = (role: string, content: unknown[], timestamp: number) =>
      ({ role, content, timestamp }) as unknown as ProjectedMessage;
    const built = buildTimeline(
      [
        msg('user', [{ type: 'text', text: `${skill}\n\n${W}\n\nrun demo  \n` }], 1000),
        msg('assistant', [{ type: 'text', text: 'final1' }], 1100),
        msg('user', [{ type: 'text', text: `${skill}\n\n${W}\n` }], 2000),
        msg('assistant', [{ type: 'text', text: 'final2' }], 2100),
        msg('user', [{ type: 'text', text: `${W}\n\nuser pasted literally` }], 3000),
        msg('assistant', [{ type: 'text', text: 'final3' }], 3100),
        msg('user', [{ type: 'text', text: 'q4' }], 4000),
        msg('assistant', [{ type: 'text', text: 'final4' }], 4100),
      ],
      false,
      [
        { kind: 'task-wrap-up-nudge', count: 1, at: 500 },
        { kind: 'task-wrap-up-nudge', count: 1, at: 1500 },
      ]
    );
    const folded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    const users = folded.filter(
      (item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user'
    );
    expect(users[0]?.hostTaskWrapUp).toBeUndefined();
    expect(users[0]?.text).toBe(`${skill}\n\nrun demo  \n`);
    expect(users[1]?.hostTaskWrapUp).toBeUndefined();
    expect(users[1]?.text).toBe(skill);
    // 第 3 条没有对应宿主收尾提醒，属于用户自己贴的文本，不得误剥
    expect(users[2]?.text).toBe(`${W}\n\nuser pasted literally`);
  });

  it('首读尾窗首轮之前游离的旧 session-custom / task-note / error / interrupted 在纯净模式阈值外被裁掉，保留 generation 与最近轮次', () => {
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const tailMessages: ProjectedMessage[] = [
      msg(
        'user',
        [{ type: 'text', text: '<background-task-update>\n旧后台完成\n</background-task-update>' }],
        400
      ),
      msg('assistant', [], 450, { errorMessage: 'earlier boom' }),
      msg('user', [{ type: 'text', text: 'q1' }], 1000, { entryId: 'u1' }),
      msg('assistant', [{ type: 'text', text: 'final1' }], 1100),
      msg('user', [{ type: 'text', text: 'q2' }], 2000, { entryId: 'u2' }),
      msg('assistant', [{ type: 'text', text: 'final2' }], 2100),
      msg('user', [{ type: 'text', text: 'q3' }], 3000, { entryId: 'u3' }),
      msg('assistant', [{ type: 'text', text: 'final3' }], 3100),
    ];
    const entries: AgentSessionCustomEntry[] = [
      { kind: 'task-wrap-up-nudge', count: 2, at: 200 },
      {
        kind: 'agent-failed',
        child: {
          sessionId: 's',
          generation: 'g',
          instanceId: 'i',
          instanceName: 'w',
          typeKey: 'builtin:worker',
        },
        errorCode: 'x',
        message: 'old child fail',
        at: 300,
      },
      { kind: 'task-wrap-up-nudge', count: 1, at: 3050 },
    ];
    const built = buildTimeline(tailMessages, false, entries, undefined, {
      historyBaseIndex: 20,
      priorGenerations: [{ kind: 'generation', at: 150, generationIndex: 1 }],
    });
    const withLeadingInterrupted: TimelineItem[] = [
      {
        kind: 'interrupted',
        key: 'pre-intr',
        at: 480,
        exitKind: 'quit',
        unfinishedTools: [],
      } as unknown as TimelineItem,
      ...built,
    ];

    // 3 轮对话，keepTurns=1 与边界 keepTurns=3 时，allTurns[0] 之前的游离旧行均在阈值外，应被裁掉
    for (const keepTurns of [1, 3]) {
      const folded = foldTimeline(withLeadingInterrupted, false, new Set(), {
        collapseCompletedActivity: false,
        pureModeKeepTurns: keepTurns,
      });
      expect(folded.some((item) => item.kind === 'generation')).toBe(true);
      expect(folded.some((item) => item.kind === 'task-note')).toBe(false);
      expect(folded.some((item) => item.kind === 'error')).toBe(false);
      expect(folded.some((item) => item.kind === 'interrupted')).toBe(false);
      const customs = folded.filter((item) => item.kind === 'session-custom');
      // 早于首轮的 task-wrap-up-nudge(at=200) 与 agent-failed(at=300) 被裁掉；最近轮 q3 内的 nudge(at=3050) 保留
      expect(customs).toHaveLength(1);
      expect(customs[0]?.kind === 'session-custom' && customs[0].entry).toEqual({
        kind: 'task-wrap-up-nudge',
        count: 1,
        at: 3050,
      });
      expect(
        folded
          .filter((item): item is Extract<TimelineItem, { kind: 'user' }> => item.kind === 'user')
          .map((item) => item.text)
      ).toEqual(['q1', 'q2', 'q3']);
    }

    // 轮次数未达阈值（3 < 5）或离底未捕获边界时，不裁剪前缀
    const underThreshold = foldTimeline(withLeadingInterrupted, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 5,
    });
    expect(underThreshold.filter((item) => item.kind === 'session-custom')).toHaveLength(3);
    expect(underThreshold.some((item) => item.kind === 'task-note')).toBe(true);
    expect(underThreshold.some((item) => item.kind === 'error')).toBe(true);

    const heldUnbound = foldTimeline(withLeadingInterrupted, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
      pureModeHoldTrimBoundary: true,
      pureModeTrimStartTurnId: null,
    });
    expect(heldUnbound.filter((item) => item.kind === 'session-custom')).toHaveLength(3);

    // 非纯净模式保持原样
    const plain = foldTimeline(withLeadingInterrupted, false, new Set(), {
      collapseCompletedActivity: false,
    });
    expect(plain.filter((item) => item.kind === 'session-custom')).toHaveLength(3);
    expect(plain.some((item) => item.kind === 'task-note')).toBe(true);
    expect(plain.some((item) => item.kind === 'error')).toBe(true);
    expect(plain.some((item) => item.kind === 'interrupted')).toBe(true);
  });

  it('游离前缀位于提醒聚合行之前、含半截轮次交付物、或紧接 plugin-message 轮次时边界正确', () => {
    const injection = (id: string, label: string) =>
      `<agent-notification>\nReminder ${id} "${label}" is due: you set it yourself with remind_me at 2026-01-01T06:00:00+08:00, due 2026-01-01T06:30:00+08:00. The note:\n巡检\n</agent-notification>`;
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;

    // 1. 首轮是 reminder-turns 聚合行，其前的游离 session-custom 同样被裁掉
    const reminderBuilt = buildTimeline(
      [
        msg('user', [{ type: 'text', text: injection('r00000031', '巡检') }], 1000),
        msg('assistant', [{ type: 'text', text: '巡检1' }], 1100),
        msg('user', [{ type: 'text', text: injection('r00000032', '巡检') }], 2000),
        msg('assistant', [{ type: 'text', text: '巡检2' }], 2100),
        msg('user', [{ type: 'text', text: 'q3' }], 3000),
        msg('assistant', [{ type: 'text', text: 'final3' }], 3100),
      ],
      false,
      [{ kind: 'task-wrap-up-nudge', count: 1, at: 500 }]
    );
    const reminderFolded = foldTimeline(reminderBuilt, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
    });
    expect(reminderFolded.some((item) => item.kind === 'session-custom')).toBe(false);

    // 2. 半截前置轮次只留最终正文与交付物，交付物不被过程折叠吞进 tool-group
    const fragmentItems: TimelineItem[] = [
      {
        kind: 'session-custom',
        key: 'pre-nudge',
        entry: { kind: 'task-wrap-up-nudge', count: 1, at: 100 },
      },
      thinkingItem('pre-think'),
      toolItem('pre-bash', 'bash'),
      artifactTool('pre-art'),
      namedText('pre-mid', '中间进度'),
      namedText('pre-final', '半截最终结论'),
      errorRow('pre-err'),
      userItem('u1'),
      namedText('final1', '结论1'),
      userItem('u2'),
      namedText('final2', '结论2'),
    ];
    const fragmentFolded = foldTimeline(fragmentItems, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    expect(fragmentFolded.map((item) => item.key)).toEqual([
      'pre-art',
      'pre-final',
      'u1',
      'final1',
      'u2',
      'final2',
    ]);

    // 3. 前缀里出现旧 plugin-message 轮次时，投递与结论保留、过程行按纯净谓词裁剪
    const withPlugin: TimelineItem[] = [
      {
        kind: 'session-custom',
        key: 'pre-nudge',
        entry: { kind: 'task-wrap-up-nudge', count: 1, at: 100 },
      },
      {
        kind: 'plugin-message',
        key: 'pm1',
        text: '来自插件的投递',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      thinkingItem('pm-think'),
      namedText('pm-reply', '插件回复'),
      userItem('u1'),
      namedText('final1', '结论1'),
      userItem('u2'),
      namedText('final2', '结论2'),
    ];
    const pluginFolded = foldTimeline(withPlugin, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(pluginFolded.map((item) => item.key)).toEqual([
      'pm1',
      'pm-reply',
      'u1',
      'final1',
      'u2',
      'final2',
    ]);
  });

  it('旧 plugin-message 轮次里的 bash 失败行、工作过程摘要与后台任务提醒在纯净模式被裁掉，非纯净与阈值内保留', () => {
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const built = buildTimeline(
      [
        msg('custom', [{ type: 'text', text: '插件/同伴投递' }], 500, {
          pluginSource: { pluginId: 'test.plugin', pluginName: 'Plugin' },
        }),
        msg(
          'assistant',
          [
            { type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'toolCall', id: 'r2', name: 'read', arguments: { path: 'b.ts' } },
            { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'false' } },
            { type: 'toolCall', id: 'b2', name: 'bash', arguments: { command: 'exit 2' } },
            { type: 'text', text: '插件轮结论' },
          ],
          600
        ),
        msg('toolResult', [{ type: 'text', text: 'a' }], 610, {
          toolCallId: 'r1',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'b' }], 620, {
          toolCallId: 'r2',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'Command exited with code 1' }], 630, {
          toolCallId: 'b1',
          toolName: 'bash',
          isError: true,
          shellFailure: { kind: 'exit_nonzero', exitCode: 1, retryable: true },
        }),
        msg('toolResult', [{ type: 'text', text: 'Command exited with code 2' }], 640, {
          toolCallId: 'b2',
          toolName: 'bash',
          isError: true,
          shellFailure: { kind: 'exit_nonzero', exitCode: 2, retryable: true },
        }),
        msg('user', [{ type: 'text', text: 'Q1' }], 1000),
        msg('assistant', [{ type: 'text', text: 'A1' }], 1100),
        msg('user', [{ type: 'text', text: 'Q2' }], 2000),
        msg('assistant', [{ type: 'text', text: 'A2' }], 2100),
      ],
      false,
      [
        {
          kind: 'tool-batch-label',
          callId: 'r1',
          label: 'Checked workspace-file-guard · Listed EnsoCode directory',
          at: 605,
        },
        { kind: 'task-wrap-up-nudge', count: 2, at: 650 },
      ]
    );
    const pure = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    const pureJson = JSON.stringify(pure);
    expect(pureJson).toContain('插件/同伴投递');
    expect(pureJson).toContain('插件轮结论');
    expect(pureJson).not.toContain('workspace-file-guard');
    expect(pureJson).not.toContain('Command exited with code 1');
    expect(pureJson).not.toContain('Command exited with code 2');
    expect(pureJson).not.toContain('task-wrap-up-nudge');
    expect(pure.some((item) => item.kind === 'tool-group')).toBe(false);
    expect(pure.some((item) => item.kind === 'tool')).toBe(false);

    // 阈值覆盖时保留完整历史
    const kept = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 5,
    });
    const keptJson = JSON.stringify(kept);
    expect(keptJson).toContain('workspace-file-guard');
    expect(keptJson).toContain('Command exited with code 1');
    expect(keptJson).toContain('task-wrap-up-nudge');

    // 非纯净过程折叠不变：工作摘要与失败 bash 行仍可见
    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: true });
    const plainJson = JSON.stringify(plain);
    expect(plainJson).toContain('workspace-file-guard');
    expect(plainJson).toContain('Command exited with code 1');
    expect(plain.some((item) => item.kind === 'tool-group')).toBe(true);
    expect(plain.some((item) => item.kind === 'tool' && item.name === 'bash')).toBe(true);
  });

  it('纯净保留谓词不会保留任何 bash/powershell 行（含 state=running）或已有工作过程摘要行', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      {
        ...(toolItem('bash-run', 'bash') as Extract<TimelineItem, { kind: 'tool' }>),
        state: 'running',
      },
      {
        ...(toolItem('ps-ok', 'powershell') as Extract<TimelineItem, { kind: 'tool' }>),
        state: 'ok',
      },
      {
        kind: 'tool-group',
        key: 'summary1',
        expanded: false,
        count: 2,
        stats: { commands: 1, reads: 1, searches: 0, others: 0 },
        exploring: false,
        activity: { thinking: 0, workedMs: 10 },
        summary: 'Checked workspace-file-guard · Listed EnsoCode directory',
        children: [],
      },
      namedText('final1', '结论1'),
      userItem('u2'),
      namedText('final2', '结论2'),
    ];
    const pure = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(pure.map((item) => item.key)).toEqual(['u1', 'final1', 'u2', 'final2']);
    const plain = foldTimeline(items, false, new Set(), { collapseCompletedActivity: false });
    expect(plain.map((item) => item.key)).toEqual([
      'u1',
      'bash-run',
      'ps-ok',
      'summary1',
      'final1',
      'u2',
      'final2',
    ]);
  });

  it('普通旧轮次与显式展开旧轮次里都不保留工作过程摘要与失败 bash 行，最近轮次与非纯净不变', () => {
    const msg = (
      role: string,
      content: unknown[],
      timestamp: number,
      extra: Record<string, unknown> = {}
    ) => ({ role, content, timestamp, ...extra }) as unknown as ProjectedMessage;
    const built = buildTimeline(
      [
        msg('user', [{ type: 'text', text: 'Q1' }], 1000, { entryId: 'u1' }),
        msg(
          'assistant',
          [
            { type: 'toolCall', id: 'r1', name: 'read', arguments: { path: 'a.ts' } },
            { type: 'toolCall', id: 'r2', name: 'read', arguments: { path: 'b.ts' } },
            { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'false' } },
            { type: 'text', text: 'A1' },
          ],
          1100
        ),
        msg('toolResult', [{ type: 'text', text: 'a' }], 1110, {
          toolCallId: 'r1',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'b' }], 1120, {
          toolCallId: 'r2',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'Command exited with code 1' }], 1130, {
          toolCallId: 'b1',
          toolName: 'bash',
          isError: true,
          shellFailure: { kind: 'exit_nonzero', exitCode: 1, retryable: true },
        }),
        msg('user', [{ type: 'text', text: 'Q2' }], 2000, { entryId: 'u2' }),
        msg(
          'assistant',
          [
            { type: 'toolCall', id: 'r3', name: 'read', arguments: { path: 'c.ts' } },
            { type: 'toolCall', id: 'r4', name: 'read', arguments: { path: 'd.ts' } },
            { type: 'toolCall', id: 'b2', name: 'bash', arguments: { command: 'bad' } },
            { type: 'text', text: 'A2' },
          ],
          2100
        ),
        msg('toolResult', [{ type: 'text', text: 'c' }], 2110, {
          toolCallId: 'r3',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'd' }], 2120, {
          toolCallId: 'r4',
          toolName: 'read',
          isError: false,
        }),
        msg('toolResult', [{ type: 'text', text: 'Command exited with code 2' }], 2130, {
          toolCallId: 'b2',
          toolName: 'bash',
          isError: true,
          shellFailure: { kind: 'exit_nonzero', exitCode: 2, retryable: true },
        }),
      ],
      false,
      [
        {
          kind: 'tool-batch-label',
          callId: 'r1',
          label: 'Checked workspace-file-guard · Listed EnsoCode directory',
          at: 1105,
        },
        {
          kind: 'tool-batch-label',
          callId: 'r3',
          label: 'Checked workspace-file-guard · Listed EnsoCode directory',
          at: 2105,
        },
      ]
    );
    const pure = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
    });
    const pureQ2 = pure.findIndex((item) => item.kind === 'user' && item.key === '5');
    const oldPure = pure.slice(0, pureQ2);
    const recentPure = pure.slice(pureQ2);
    expect(oldPure.some((item) => item.kind === 'tool-group')).toBe(false);
    expect(JSON.stringify(oldPure)).not.toContain('workspace-file-guard');
    expect(JSON.stringify(oldPure)).not.toContain('Command exited with code 1');
    expect(recentPure.some((item) => item.kind === 'tool-group')).toBe(true);
    expect(JSON.stringify(recentPure)).toContain('Command exited with code 2');

    // 显式展开旧轮次：不显示失败 bash 行，也不把剩余工具折成工作过程摘要
    const expanded = foldTimeline(built, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
      turnOverrides: turnOverrides([['u1', false]]),
    });
    const expandedQ2 = expanded.findIndex((item) => item.kind === 'user' && item.key === '5');
    const oldExpanded = expanded.slice(0, expandedQ2);
    expect(oldExpanded.some((item) => item.kind === 'tool-group')).toBe(false);
    expect(JSON.stringify(oldExpanded)).not.toContain('Command exited with code 1');
    expect(oldExpanded.some((item) => item.kind === 'tool' && item.name === 'bash')).toBe(false);
    expect(
      oldExpanded.some(
        (item) => item.kind === 'tool' && item.name === 'read' && item.state === 'ok'
      )
    ).toBe(true);

    // 非纯净过程折叠不变
    const plain = foldTimeline(built, false, new Set(), { collapseCompletedActivity: true });
    const plainJson = JSON.stringify(plain);
    expect(plainJson).toContain('workspace-file-guard');
    expect(plainJson).toContain('Command exited with code 1');
    expect(plain.some((item) => item.kind === 'tool-group')).toBe(true);
  });

  it('连续多条 plugin-message 合并计为一轮：不挤占 keepTurns 名额，旧轮保留全部投递行并裁过程行', () => {
    const keptTwo: TimelineItem[] = [
      userItem('u1'),
      thinkingItem('u1-think'),
      namedText('u1-final', '结论1'),
      {
        kind: 'plugin-message',
        key: 'pm1',
        text: '插件投递1',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      {
        kind: 'plugin-message',
        key: 'pm2',
        text: '插件投递2',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      thinkingItem('pm-think'),
      namedText('pm-reply', '合并插件结论'),
    ];
    const foldedTwo = foldTimeline(keptTwo, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 2,
    });
    expect(foldedTwo.map((item) => item.key)).toEqual([
      'u1',
      'u1-think',
      'u1-final',
      'pm1',
      'pm2',
      'pm-think',
      'pm-reply',
    ]);

    const trimmedOld: TimelineItem[] = [
      {
        kind: 'plugin-message',
        key: 'pm1',
        text: '插件投递1',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      {
        kind: 'plugin-message',
        key: 'pm2',
        text: '插件投递2',
        pluginId: 'p1',
        pluginName: 'Plugin',
      },
      thinkingItem('pm-think'),
      namedText('pm-reply', '合并插件结论'),
      userItem('u2'),
      namedText('u2-final', '结论2'),
    ];
    const foldedOld = foldTimeline(trimmedOld, false, new Set(), {
      collapseCompletedActivity: false,
      pureModeKeepTurns: 1,
    });
    expect(foldedOld.map((item) => item.key)).toEqual(['pm1', 'pm2', 'pm-reply', 'u2', 'u2-final']);
  });

  it('显式展开旧轮次时，仅按末尾独立命令结局行过滤失败 bash，不误杀正文提及退出码的成功命令', () => {
    const items: TimelineItem[] = [
      userItem('u1'),
      {
        ...(toolItem('bash-ok-body', 'bash') as Extract<TimelineItem, { kind: 'tool' }>),
        state: 'ok',
        output:
          "src/test.ts:12: expect(out).toContain('Command exited with code 1')\nExit code 1 in docs\n退出码 2 说明\nCommand exited with code 0",
      },
      {
        ...(toolItem('bash-fail-colon', 'bash') as Extract<TimelineItem, { kind: 'tool' }>),
        state: 'ok',
        output: 'fatal: bad ref\nExit code: 2',
      },
      {
        ...(toolItem('bash-fail-timeout', 'bash') as Extract<TimelineItem, { kind: 'tool' }>),
        state: 'ok',
        output: 'running...\n\nCommand timed out after 0.3 seconds\n\n[deadline] killed',
      },
      namedText('final1', '结论1'),
      userItem('u2'),
      namedText('final2', '结论2'),
    ];
    const expanded = foldTimeline(items, false, new Set(), {
      collapseCompletedActivity: true,
      pureModeKeepTurns: 1,
      turnOverrides: turnOverrides([['u1', false]]),
    });
    const keys = expanded.map((item) => item.key);
    expect(keys).toContain('bash-ok-body');
    expect(keys).not.toContain('bash-fail-colon');
    expect(keys).not.toContain('bash-fail-timeout');
  });
});
