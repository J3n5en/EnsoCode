import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROJECTED_FILE_TEXT_LIMIT, type ProjectedFileChange } from '@shared/types/fileChanges';
import { afterEach, describe, expect, it } from 'vitest';
import { executeApplyPatch } from '../../agent/applyPatch';
import { projectMessage } from '../../agent/projection';
import { buildChangeItems } from './changesItems';
import { aggregateSessionChanges, type SessionChangeTool } from './sessionChanges';

const LINE_COUNT = 10_000;
const CHANGED_LINE = 5_000;
const OTHER_LINE = 1_000;

function lineOf(n: number): string {
  const id = String(n).padStart(5, '0');
  return `    const value${id} = "row-${id}-${'x'.repeat(56)}";`;
}

function sourceFile(): string {
  return `${Array.from({ length: LINE_COUNT }, (_, index) => lineOf(index + 1)).join('\n')}\n`;
}

function updatePatch(relative: string, before: string, after: string) {
  return {
    input: [
      '*** Begin Patch',
      `*** Update File: ${relative}`,
      '@@',
      `-${before}`,
      `+${after}`,
      '*** End Patch',
    ].join('\n'),
  };
}

function projectPatch(result: Awaited<ReturnType<typeof executeApplyPatch>>) {
  const projected = projectMessage({
    role: 'toolResult',
    toolCallId: 'apply-patch',
    toolName: 'apply_patch',
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: 1,
  });
  const change = projected?.fileChanges?.[0];
  if (!change) throw new Error('projection dropped the file change');
  return change;
}

function toolOf(change: ProjectedFileChange): SessionChangeTool {
  return { path: change.path, edits: null, writeContent: null, fileChange: change };
}

function hunksOf(change: object): unknown {
  return 'hunks' in change ? change.hunks : undefined;
}

function patchFilesOf(result: object): { path: string; patches: string[] }[] | undefined {
  if (!('patchFiles' in result)) return undefined;
  return result.patchFiles as { path: string; patches: string[] }[];
}

describe('大文件 apply_patch 的会话差异', () => {
  let cwd = '';

  afterEach(async () => {
    if (cwd) await rm(cwd, { recursive: true, force: true });
  });

  async function workspace(): Promise<string> {
    cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), 'enso-hunks-')));
    return cwd;
  }

  it('改一万行文件的一行时，面板给出完整基线和正确行号', async () => {
    const root = await workspace();
    const relative = 'src/wide.ts';
    const original = sourceFile();
    const bytes = Buffer.byteLength(original);
    expect(bytes).toBeGreaterThanOrEqual(400_000);
    expect(bytes).toBeLessThanOrEqual(1_000_000);
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), original);
    const nextLine = lineOf(CHANGED_LINE).replace('row-', 'changed-');
    const applied = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(CHANGED_LINE), nextLine)
    );
    expect(applied.details.status).toBe('success');
    const change = projectPatch(applied);
    const disk = await readFile(path.join(root, relative), 'utf8');
    const aggregated = aggregateSessionChanges({
      tools: [toolOf(change)],
      snapshots: {},
      currentByPath: { [relative]: disk },
    });
    expect(aggregated.incompletePaths).toBeUndefined();
    expect(aggregated.files).toEqual([{ path: relative, oldText: original, newText: disk }]);
    expect(change.oldText.length).toBeGreaterThan(PROJECTED_FILE_TEXT_LIMIT);
    expect(change.oldText.endsWith('\n…')).toBe(true);
    expect(Array.isArray(hunksOf(change))).toBe(true);
    const [item] = buildChangeItems(aggregated.files, new Set(), new Map());
    const hunk = item?.fileDiff.hunks.find(
      (entry) =>
        entry.deletionStart <= CHANGED_LINE &&
        entry.deletionStart + entry.deletionCount > CHANGED_LINE
    );
    expect(hunk?.deletionLines).toBe(1);
    expect(hunk && hunk.deletionStart <= CHANGED_LINE).toBe(true);
    expect(hunk && hunk.deletionStart + hunk.deletionCount > CHANGED_LINE).toBe(true);
  });

  it('同一文件两次 apply_patch 的累计差异是原文对当前文件', async () => {
    const root = await workspace();
    const relative = 'src/wide.ts';
    const original = sourceFile();
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), original);
    const first = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(CHANGED_LINE), lineOf(CHANGED_LINE).replace('row-', 'first-'))
    );
    const second = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(OTHER_LINE), lineOf(OTHER_LINE).replace('row-', 'second-'))
    );
    expect(first.details.status).toBe('success');
    expect(second.details.status).toBe('success');
    const disk = await readFile(path.join(root, relative), 'utf8');
    const aggregated = aggregateSessionChanges({
      tools: [toolOf(projectPatch(first)), toolOf(projectPatch(second))],
      snapshots: {},
      currentByPath: { [relative]: disk },
    });
    expect(aggregated.incompletePaths).toBeUndefined();
    expect(aggregated.files).toEqual([{ path: relative, oldText: original, newText: disk }]);
    const [item] = buildChangeItems(aggregated.files, new Set(), new Map());
    const covers = (line: number) =>
      item?.fileDiff.hunks.some(
        (entry) =>
          entry.deletionLines === 1 &&
          entry.deletionStart <= line &&
          entry.deletionStart + entry.deletionCount > line
      );
    expect(covers(OTHER_LINE)).toBe(true);
    expect(covers(CHANGED_LINE)).toBe(true);
  });

  it('整份重写超过 hunks 上限时仍只显示截断提示', async () => {
    const root = await workspace();
    const relative = 'src/rewrite.ts';
    const oldFirst = 'a'.repeat(20_000);
    const oldSecond = 'b'.repeat(20_000);
    const original = `${oldFirst}\n${oldSecond}\n`;
    expect(original.length).toBeGreaterThan(40_000);
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), original);
    const applied = await executeApplyPatch(root, {
      input: [
        '*** Begin Patch',
        `*** Update File: ${relative}`,
        '@@',
        `-${oldFirst}`,
        `-${oldSecond}`,
        `+${'c'.repeat(20_000)}`,
        `+${'d'.repeat(20_000)}`,
        '*** End Patch',
      ].join('\n'),
    });
    expect(applied.details.status).toBe('success');
    const change = projectPatch(applied);
    expect(hunksOf(change)).toBeUndefined();
    const disk = await readFile(path.join(root, relative), 'utf8');
    const aggregated = aggregateSessionChanges({
      tools: [toolOf(change)],
      snapshots: {},
      currentByPath: { [relative]: disk },
    });
    expect(aggregated.files).toEqual([]);
    expect(aggregated.incompletePaths).toEqual([relative]);
    expect(patchFilesOf(aggregated)).toBeUndefined();
  });

  it('磁盘被外部改过时按次显示每一笔 patch 的行号', async () => {
    const root = await workspace();
    const relative = 'src/wide.ts';
    const original = sourceFile();
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), original);
    const first = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(CHANGED_LINE), lineOf(CHANGED_LINE).replace('row-', 'first-'))
    );
    const second = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(OTHER_LINE), lineOf(OTHER_LINE).replace('row-', 'second-'))
    );
    const disk = (await readFile(path.join(root, relative), 'utf8')).replace('first-', 'external-');
    const aggregated = aggregateSessionChanges({
      tools: [toolOf(projectPatch(first)), toolOf(projectPatch(second))],
      snapshots: {},
      currentByPath: { [relative]: disk },
    });
    expect(aggregated.incompletePaths).toBeUndefined();
    expect(aggregated.files).toEqual([]);
    const patches = patchFilesOf(aggregated);
    expect(patches).toEqual([
      { path: relative, patches: [expect.any(String), expect.any(String)] },
    ]);
    const items = buildChangeItems([], new Set(), new Map(), { patchFiles: patches });
    expect(items.map((item) => item.id)).toEqual([`diff:${relative}#0`, `diff:${relative}#1`]);
    expect(items[0]?.fileDiff.hunks[0]?.deletionStart).toBe(CHANGED_LINE - 3);
    expect(items[1]?.fileDiff.hunks[0]?.deletionStart).toBe(OTHER_LINE - 3);
    expect(items[0]?.fileDiff.hunks[0]?.deletionLines).toBe(1);
    expect(items[1]?.fileDiff.hunks[0]?.deletionLines).toBe(1);
  });

  it('读不到当前文件时同样按次显示，不标截断', async () => {
    const root = await workspace();
    const relative = 'src/wide.ts';
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), sourceFile());
    const applied = await executeApplyPatch(
      root,
      updatePatch(relative, lineOf(CHANGED_LINE), lineOf(CHANGED_LINE).replace('row-', 'first-'))
    );
    const aggregated = aggregateSessionChanges({
      tools: [toolOf(projectPatch(applied))],
      snapshots: {},
      currentByPath: { [relative]: null },
    });
    expect(aggregated.incompletePaths).toBeUndefined();
    expect(aggregated.files).toEqual([]);
    const patches = patchFilesOf(aggregated);
    expect(patches?.[0]?.patches).toHaveLength(1);
    const [item] = buildChangeItems([], new Set(), new Map(), { patchFiles: patches });
    expect(item?.id).toBe(`diff:${relative}#0`);
    expect(item?.fileDiff.name).toBe(relative);
    expect(item?.fileDiff.hunks[0]?.deletionStart).toBe(CHANGED_LINE - 3);
  });
});

describe('投影丢弃畸形 hunks', () => {
  const preview = 'const a = 1;\n';
  const valid = {
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 3,
    lines: [' a', '-b', '+B', ' c'],
  };

  function project(fileChanges: unknown[]) {
    return projectMessage({
      role: 'toolResult',
      toolCallId: 'apply-patch',
      toolName: 'apply_patch',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: 1,
      details: {
        kind: 'apply_patch',
        status: 'success',
        fileChanges,
        applied: fileChanges.map((item) => (item as { path: string }).path),
        failed: [],
        unattempted: [],
        uncertain: [],
      },
    });
  }

  it('合法 hunks 透传，任一字段不合法则整组丢弃', () => {
    const projected = project([
      {
        path: 'ok.ts',
        oldText: preview,
        newText: preview,
        type: 'update',
        hunks: [valid, { ...valid, oldStart: 8, newStart: 8 }],
      },
      {
        path: 'bad-line.ts',
        oldText: preview,
        newText: preview,
        type: 'update',
        hunks: [valid, { ...valid, lines: [' a', 'bogus'] }],
      },
      {
        path: 'bad-number.ts',
        oldText: preview,
        newText: preview,
        type: 'update',
        hunks: [{ ...valid, oldStart: -1 }],
      },
      {
        path: 'too-big.ts',
        oldText: preview,
        newText: preview,
        type: 'update',
        hunks: [{ ...valid, lines: ['+' + 'x'.repeat(65_536)] }],
      },
    ]);
    const changes = projected?.fileChanges ?? [];
    expect(changes.map((change) => change.path)).toEqual([
      'ok.ts',
      'bad-line.ts',
      'bad-number.ts',
      'too-big.ts',
    ]);
    expect(hunksOf(changes[0] ?? {})).toEqual([valid, { ...valid, oldStart: 8, newStart: 8 }]);
    expect(hunksOf(changes[1] ?? {})).toBeUndefined();
    expect(hunksOf(changes[2] ?? {})).toBeUndefined();
    expect(hunksOf(changes[3] ?? {})).toBeUndefined();
  });
});

describe('手写 hunks 还原基线', () => {
  const preview = `${'p'.repeat(PROJECTED_FILE_TEXT_LIMIT)}\n…`;

  it('第一笔 patch 之前的 edit 从 hunks 还原出的锚点继续倒推', () => {
    const aggregated = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: [{ oldText: 'b', newText: 'B' }],
          writeContent: null,
        },
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'a.ts',
            oldText: preview,
            newText: preview,
            type: 'update',
            truncated: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 3,
                newStart: 1,
                newLines: 3,
                lines: [' a', '-B', '+X', ' c'],
              },
            ],
          } as ProjectedFileChange,
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'a\nX\nc\n' },
    });
    expect(aggregated.incompletePaths).toBeUndefined();
    expect(aggregated.files).toEqual([
      { path: 'a.ts', oldText: 'a\nb\nc\n', newText: 'a\nX\nc\n' },
    ]);
  });

  it('校验对不上时不把错误基线写进快照', () => {
    const aggregated = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'a.ts',
            oldText: preview,
            newText: preview,
            type: 'update',
            truncated: true,
            hunks: [
              {
                oldStart: 1,
                oldLines: 3,
                newStart: 1,
                newLines: 3,
                lines: [' a', '-b', '+B', ' c'],
              },
            ],
          } as ProjectedFileChange,
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'a\nNO\nc\n' },
    });
    expect(aggregated.files).toEqual([]);
    expect(aggregated.snapshots['a.ts']).toBeUndefined();
    expect(patchFilesOf(aggregated)?.[0]?.patches).toHaveLength(1);
  });
});

describe('降级分段的范围', () => {
  const preview = `${'p'.repeat(PROJECTED_FILE_TEXT_LIMIT)}\n…`;
  const hunks = [
    {
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 3,
      lines: [' a', '-B', '+X', ' c'],
    },
  ];

  it('edit 与带 hunks 的截断 apply_patch 主路径失败时仍是截断提示', () => {
    const aggregated = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: [{ oldText: 'b', newText: 'missing-from-anchor' }],
          writeContent: null,
        },
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'a.ts',
            oldText: preview,
            newText: preview,
            type: 'update',
            truncated: true,
            hunks,
          },
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'a\nNO\nc\n' },
    });
    expect(aggregated.files).toEqual([]);
    expect(patchFilesOf(aggregated)).toBeUndefined();
    expect(aggregated.incompletePaths).toEqual(['a.ts']);
    expect(aggregated.snapshots['a.ts']).toBeNull();
  });

  it('没有 hunks 时，edit 倒推失败不显示分段', () => {
    const aggregated = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: [{ oldText: 'one', newText: 'missing' }],
          writeContent: null,
        },
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'a.ts', oldText: 'full old', newText: 'full new', type: 'update' },
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'full new' },
    });
    expect(aggregated).toEqual({ files: [], snapshots: {} });
  });
});
