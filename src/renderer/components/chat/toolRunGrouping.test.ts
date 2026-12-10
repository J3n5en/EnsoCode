import { describe, expect, it } from 'vitest';
import {
  classifyToolRun,
  groupToolRuns,
  summarizeReadGroup,
  type ToolRunEntry,
} from './toolRunGrouping';

describe('classifyToolRun', () => {
  it('准确识别只读工具、文件写入/执行工具与子代理启停工具', () => {
    for (const name of [
      'read',
      'grep',
      'find',
      'ls',
      'search',
      'glob',
      'web_search',
      'memory_read',
      'session_search',
      'Read_File',
    ]) {
      expect(classifyToolRun(name), name).toBe('read');
    }

    for (const name of [
      'edit',
      'write',
      'apply_patch',
      'bash',
      'shell',
      'exec',
      'memory_write',
      'file_delete',
    ]) {
      expect(classifyToolRun(name), name).toBe('write');
    }

    for (const name of [
      'subagent',
      'coworker',
      'workflow',
      'spawn_agent',
      'stop_agent',
      'task_stop',
      'message_coworker',
    ]) {
      expect(classifyToolRun(name), name).toBe('subagent');
    }
  });

  it('未知或空工具名保守归为 other，避免被误折叠', () => {
    expect(classifyToolRun('')).toBe('other');
    expect(classifyToolRun('   ')).toBe('other');
    expect(classifyToolRun('custom_plugin_action')).toBe('other');
  });

  it('bash 默认归为 write；开启 treatReadOnlyBashAsRead 时仅纯只读命令归为 read', () => {
    expect(classifyToolRun({ name: 'bash', summary: 'git status' })).toBe('write');
    expect(
      classifyToolRun({ name: 'bash', summary: 'git status' }, { treatReadOnlyBashAsRead: true })
    ).toBe('read');
    expect(
      classifyToolRun(
        { name: 'bash', summary: 'rm -rf tmp && echo done' },
        { treatReadOnlyBashAsRead: true }
      )
    ).toBe('write');
  });
});

describe('groupToolRuns', () => {
  it('合并连续只读调用为可折叠组，文件写入与子代理启停独立成行并严格保留顺序', () => {
    const entries: ToolRunEntry[] = [
      { id: '1', name: 'read', summary: 'a.ts', state: 'ok' },
      { id: '2', name: 'grep', summary: 'foo', state: 'ok' },
      { id: '3', name: 'find', summary: '*.ts', state: 'ok' },
      { id: '4', name: 'edit', summary: 'a.ts', state: 'ok' },
      { id: '5', name: 'ls', summary: 'src', state: 'ok' },
      { id: '6', name: 'subagent', summary: 'spawn verifier', state: 'ok' },
      { id: '7', name: 'write', summary: 'b.ts', state: 'ok' },
      { id: '8', name: 'search', summary: 'bar', state: 'ok' },
      { id: '9', name: 'read', summary: 'c.ts', state: 'ok' },
      { id: '10', name: 'bash', summary: 'pnpm test', state: 'ok' },
    ];

    const grouped = groupToolRuns(entries);
    expect(grouped).toHaveLength(7);

    // 1..3 合并为只读组
    expect(grouped[0]).toMatchObject({
      kind: 'read-group',
      id: 'read-group:1',
      category: 'read',
      state: 'ok',
      defaultCollapsed: true,
    });
    if (grouped[0].kind === 'read-group') {
      expect(grouped[0].items.map((item) => item.id)).toEqual(['1', '2', '3']);
    }

    // 4: edit 独立
    expect(grouped[1]).toMatchObject({ kind: 'single', id: '4', category: 'write' });
    // 5: 单个 ls 独立（未达默认阈值 2）
    expect(grouped[2]).toMatchObject({ kind: 'single', id: '5', category: 'read' });
    // 6: subagent 独立
    expect(grouped[3]).toMatchObject({ kind: 'single', id: '6', category: 'subagent' });
    // 7: write 独立
    expect(grouped[4]).toMatchObject({ kind: 'single', id: '7', category: 'write' });
    // 8..9: 连续只读合并
    expect(grouped[5]).toMatchObject({ kind: 'read-group', id: 'read-group:8', category: 'read' });
    if (grouped[5].kind === 'read-group') {
      expect(grouped[5].items.map((item) => item.id)).toEqual(['8', '9']);
    }
    // 10: bash 独立
    expect(grouped[6]).toMatchObject({ kind: 'single', id: '10', category: 'write' });

    // 展平后与原始顺序完全一致
    const flattenedIds = grouped.flatMap((row) =>
      row.kind === 'read-group' ? row.items.map((item) => item.id) : [row.item.id]
    );
    expect(flattenedIds).toEqual(entries.map((entry) => entry.id));
  });

  it('组内有 running / reviewing / error 时按优先级聚合状态且默认展开', () => {
    const runningGroup = groupToolRuns([
      { id: 'r1', name: 'read', state: 'ok' },
      { id: 'r2', name: 'grep', state: 'running' },
    ]);
    expect(runningGroup[0]).toMatchObject({
      kind: 'read-group',
      state: 'running',
      defaultCollapsed: false,
    });

    const errorGroup = groupToolRuns([
      { id: 'e1', name: 'read', state: 'error' },
      { id: 'e2', name: 'ls', state: 'ok' },
    ]);
    expect(errorGroup[0]).toMatchObject({
      kind: 'read-group',
      state: 'error',
      defaultCollapsed: false,
    });

    const reviewingGroup = groupToolRuns([
      { id: 'v1', name: 'read', state: 'error' },
      { id: 'v2', name: 'find', state: 'reviewing' },
    ]);
    expect(reviewingGroup[0]).toMatchObject({
      kind: 'read-group',
      state: 'reviewing',
      defaultCollapsed: false,
    });
  });

  it('连续写入或连续子代理永远不会合并', () => {
    const grouped = groupToolRuns([
      { id: 'w1', name: 'edit' },
      { id: 'w2', name: 'write' },
      { id: 'w3', name: 'apply_patch' },
      { id: 's1', name: 'subagent' },
      { id: 's2', name: 'task_stop' },
    ]);
    expect(grouped.every((row) => row.kind === 'single')).toBe(true);
    expect(grouped.map((row) => row.category)).toEqual([
      'write',
      'write',
      'write',
      'subagent',
      'subagent',
    ]);
  });

  it('summarizeReadGroup 按首次出现顺序统计工具频次', () => {
    const summary = summarizeReadGroup([
      { name: 'read' },
      { name: 'grep' },
      { name: 'read' },
      { name: 'find' },
    ]);
    expect(summary).toEqual({
      count: 4,
      toolCounts: [
        { name: 'read', count: 2 },
        { name: 'grep', count: 1 },
        { name: 'find', count: 1 },
      ],
    });
  });
});
