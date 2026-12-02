import { parseDiffFromFile } from '@pierre/diffs';
import { describe, expect, it } from 'vitest';
import {
  type ChangeFileMenuEntry,
  changeDiffText,
  changeFileDiscard,
  changeFileMenuItems,
  changeFileName,
  discardChangeFile,
} from './changeFileActions';

const t = (key: string) => key;

/** 分隔线记作 '|'，一眼能看出分组 */
function ids(entries: ChangeFileMenuEntry[]): string[] {
  return entries.map((entry) => (entry === 'separator' ? '|' : entry.id));
}

const FULL = {
  collapsed: false,
  rel: 'src/a.ts',
  revealLabel: 'Reveal in Finder',
  canOpen: true,
  discard: { kind: 'restore', content: 'old\n' } as const,
  t,
};

describe('changeFileName', () => {
  it('取最后一段，正反斜杠都认', () => {
    expect(changeFileName('src/components/a.ts')).toBe('a.ts');
    expect(changeFileName('C:\\repo\\src\\a.ts')).toBe('a.ts');
    expect(changeFileName('a.ts')).toBe('a.ts');
  });
});

describe('changeFileDiscard', () => {
  it('会话新建的文件，还原就是删除', () => {
    expect(changeFileDiscard({ created: true, oldText: '', incomplete: false })).toEqual({
      kind: 'delete',
    });
  });

  it('有原文就把原文写回', () => {
    expect(changeFileDiscard({ created: false, oldText: 'old\n', incomplete: false })).toEqual({
      kind: 'restore',
      content: 'old\n',
    });
  });

  it('基线被截断时不提供还原', () => {
    expect(changeFileDiscard({ created: false, oldText: 'old\n', incomplete: true })).toBeNull();
    expect(changeFileDiscard({ created: true, oldText: '', incomplete: true })).toBeNull();
  });

  it('原内容未知（空基线但不是新建）时不提供还原，避免把文件清空', () => {
    expect(changeFileDiscard({ created: false, oldText: '', incomplete: false })).toBeNull();
  });
});

describe('changeFileMenuItems', () => {
  it('完整上下文下的条目顺序', () => {
    expect(ids(changeFileMenuItems(FULL))).toEqual([
      'toggle',
      '|',
      'copyPath',
      'copyRelativePath',
      'copyName',
      'copyDiff',
      '|',
      'reveal',
      'open',
      '|',
      'discard',
    ]);
  });

  it('折叠中的文件第一项是展开', () => {
    const [first] = changeFileMenuItems({ ...FULL, collapsed: true });
    expect(first).toMatchObject({ id: 'toggle', label: 'Expand diff' });
  });

  it('工作区外：没有相对路径，也不能在面板里打开，仍可定位', () => {
    const list = ids(changeFileMenuItems({ ...FULL, rel: null, canOpen: false }));
    expect(list).not.toContain('copyRelativePath');
    expect(list).not.toContain('open');
    expect(list).toContain('reveal');
  });

  it('SSH 项目或路径无法定位：宿主桌面动作整段隐藏，复制仍保留', () => {
    const list = ids(changeFileMenuItems({ ...FULL, revealLabel: null, canOpen: false }));
    expect(list).toEqual([
      'toggle',
      '|',
      'copyPath',
      'copyRelativePath',
      'copyName',
      'copyDiff',
      '|',
      'discard',
    ]);
  });

  it('没有可信基线时没有还原项，也就没有危险项', () => {
    const entries = changeFileMenuItems({ ...FULL, discard: null });
    expect(ids(entries)).not.toContain('discard');
    expect(entries.some((entry) => entry !== 'separator' && entry.variant === 'destructive')).toBe(
      false
    );
  });

  it('新建文件的还原项说「删除」，并标成危险动作', () => {
    const last = changeFileMenuItems({ ...FULL, discard: { kind: 'delete' } }).at(-1);
    expect(last).toMatchObject({ id: 'discard', label: 'Delete file', variant: 'destructive' });
  });
});

describe('changeDiffText', () => {
  it('改动还原成 unified diff 文本', () => {
    const diff = parseDiffFromFile(
      { name: 'src/a.ts', contents: 'const a = 1;\nconst b = 2;\n' },
      { name: 'src/a.ts', contents: 'const a = 1;\nconst b = 3;\nconst c = 4;\n' }
    );
    expect(changeDiffText(diff)).toBe(
      '--- a/src/a.ts\n' +
        '+++ b/src/a.ts\n' +
        '@@ -1,2 +1,3 @@\n' +
        ' const a = 1;\n' +
        '-const b = 2;\n' +
        '+const b = 3;\n' +
        '+const c = 4;\n'
    );
  });

  it('新建文件时旧侧为空', () => {
    const diff = parseDiffFromFile(
      { name: 'new.ts', contents: '' },
      { name: 'new.ts', contents: 'hi\n' }
    );
    expect(changeDiffText(diff)).toBe('--- a/new.ts\n+++ b/new.ts\n@@ -0,0 +1,1 @@\n+hi\n');
  });

  it('多个 hunk 各自带自己的 header', () => {
    const oldLines = Array.from({ length: 40 }, (_, i) => `line${i}\n`).join('');
    const newLines = Array.from({ length: 40 }, (_, i) =>
      i === 2 || i === 30 ? `changed${i}\n` : `line${i}\n`
    ).join('');
    const text = changeDiffText(
      parseDiffFromFile({ name: 'm.ts', contents: oldLines }, { name: 'm.ts', contents: newLines })
    );
    expect(text.match(/^@@ /gm)).toHaveLength(2);
    expect(text).toContain('-line2\n+changed2\n');
    expect(text).toContain('-line30\n+changed30\n');
  });

  // 少了 "\ No newline at end of file"，git apply 会因上下文对不上而拒绝，或给文件补上换行
  it('无尾换行的一侧在最后一行后标注 No newline', () => {
    const diff = (oldText: string, newText: string) =>
      changeDiffText(
        parseDiffFromFile({ name: 'f', contents: oldText }, { name: 'f', contents: newText })
      );
    const marker = '\\ No newline at end of file';
    expect(diff('a\nb', 'a\nc')).toBe(
      `--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n${marker}\n+c\n${marker}\n`
    );
    expect(diff('a\nb\n', 'a\nc')).toBe(
      `--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n${marker}\n`
    );
    expect(diff('', 'x')).toBe(`--- a/f\n+++ b/f\n@@ -0,0 +1,1 @@\n+x\n${marker}\n`);
    expect(diff('a\nb\nc', 'A\nb\nc')).toBe(
      `--- a/f\n+++ b/f\n@@ -1,3 +1,3 @@\n-a\n+A\n b\n c\n${marker}\n`
    );
  });
});

describe('discardChangeFile', () => {
  function io(current: string | null, create: 'ok' | 'exists' = 'ok') {
    const calls: string[] = [];
    return {
      calls,
      read: async () => current,
      write: async (content: string) => {
        calls.push(`write:${content}`);
        return { ok: true as const };
      },
      remove: async () => {
        calls.push('remove');
        return { ok: true as const };
      },
      create: async () => {
        calls.push('create');
        return create === 'ok' ? { ok: true as const } : { ok: false as const, error: 'exists' };
      },
    };
  }
  const restore = { kind: 'restore', content: 'orig\n' } as const;

  it('磁盘内容与 diff 展示的一致才写回原文', async () => {
    const fs = io('session\n');
    expect(await discardChangeFile(restore, 'session\n', fs)).toEqual({ ok: true });
    expect(fs.calls).toEqual(['write:orig\n']);
  });

  it('展示之后磁盘又被改过（用户或别的会话）时拒绝，什么都不写', async () => {
    const fs = io('session\nuser edit\n');
    expect(await discardChangeFile(restore, 'session\n', fs)).toEqual({
      ok: false,
      error: 'changed',
    });
    expect(fs.calls).toEqual([]);
  });

  it('删除会话新建的文件同样先核对内容', async () => {
    const same = io('new\n');
    expect(await discardChangeFile({ kind: 'delete' }, 'new\n', same)).toEqual({ ok: true });
    expect(same.calls).toEqual(['remove']);
    const edited = io('new\nmore\n');
    expect(await discardChangeFile({ kind: 'delete' }, 'new\n', edited)).toEqual({
      ok: false,
      error: 'changed',
    });
    expect(edited.calls).toEqual([]);
  });

  it('读不到当前内容时不删除', async () => {
    const fs = io(null);
    expect(await discardChangeFile({ kind: 'delete' }, 'new\n', fs)).toEqual({
      ok: false,
      error: 'changed',
    });
    expect(fs.calls).toEqual([]);
  });

  it('读不到时只在文件确实不存在（独占新建成功）才写回原文', async () => {
    const missing = io(null);
    expect(await discardChangeFile(restore, '', missing)).toEqual({ ok: true });
    expect(missing.calls).toEqual(['create', 'write:orig\n']);
    // 存在但读不到（过大/二进制）：不能盲写覆盖
    const unreadable = io(null, 'exists');
    expect(await discardChangeFile(restore, '', unreadable)).toEqual({
      ok: false,
      error: 'changed',
    });
    expect(unreadable.calls).toEqual(['create']);
  });
});
