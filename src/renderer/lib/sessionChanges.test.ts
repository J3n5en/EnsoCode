import { PROJECTED_FILE_TEXT_LIMIT } from '@shared/types/fileChanges';
import { describe, expect, it } from 'vitest';
import {
  aggregateSessionChanges,
  decodeGitQuotedPath,
  normalizeChangePath,
  reconstructOld,
  sameRecord,
  sameTools,
  toChangeRelativePath,
} from './sessionChanges';

/** 与 projection 的 capText 同形状：截断文本恒为 LIMIT + 2 个字符（前 LIMIT 字符 + "\n…"） */
const capped = (mark: string): string => mark.repeat(PROJECTED_FILE_TEXT_LIMIT + 2);

describe('reconstructOld', () => {
  it('逆序 undo 多块 edit', () => {
    expect(
      reconstructOld('hello world', [
        { oldText: 'hi', newText: 'hello' },
        { oldText: 'there', newText: 'world' },
      ])
    ).toBe('hi there');
  });

  it('当前内容对不上则失败', () => {
    expect(reconstructOld('nope', [{ oldText: 'a', newText: 'b' }])).toBeNull();
  });

  // 真实场景：newText 为空时 indexOf('') 恒为 0，被删的行会被插回文件开头，
  // Changes「Session」模式再把这份错误的 old 永久落盘。
  it('纯删除的 edit 无法定位删除位置时放弃还原，不把删掉的内容插到文件开头', () => {
    expect(reconstructOld('l1\nl2\nl4\n', [{ oldText: 'DEL\n', newText: '' }])).toBeNull();
  });

  // 删空整个文件时空串只有一个位置，还原结果是确定的，不应一并放弃
  it('删空整个文件的 edit 删除位置唯一，仍可还原', () => {
    expect(reconstructOld('', [{ oldText: 'all\n', newText: '' }])).toBe('all\n');
  });
});

describe('sameTools / sameRecord', () => {
  const edits = [{ oldText: 'a', newText: 'b' }];
  it('逐项 path/edits/writeContent 引用相同则视为未变', () => {
    const prev = [{ path: 'a.ts', edits, writeContent: null }];
    expect(sameTools(prev, [{ path: 'a.ts', edits, writeContent: null }])).toBe(true);
    expect(sameTools(prev, [{ path: 'a.ts', edits: [...edits], writeContent: null }])).toBe(false);
    expect(sameTools(prev, [])).toBe(false);
    expect(sameTools(prev, [{ path: 'b.ts', edits, writeContent: null }])).toBe(false);
  });

  it('sameRecord 比较键集与值', () => {
    expect(sameRecord({ a: 'x', b: null }, { a: 'x', b: null })).toBe(true);
    expect(sameRecord({ a: 'x' }, { a: 'y' })).toBe(false);
    expect(sameRecord({ a: 'x' }, { a: 'x', b: 'y' })).toBe(false);
  });
});

describe('aggregateSessionChanges', () => {
  it('同一 path 多次 edit 合成一条，留下 old 快照', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: [{ oldText: 'one', newText: 'two' }],
          writeContent: null,
        },
        {
          path: 'a.ts',
          edits: [{ oldText: 'two', newText: 'three' }],
          writeContent: null,
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'three' },
    });
    expect(result.files).toEqual([{ path: 'a.ts', oldText: 'one', newText: 'three' }]);
    expect(result.createdPaths).toBeUndefined();
    expect(result.snapshots).toEqual({ 'a.ts': 'one' });
  });

  it('已有快照时 commit 后仍用快照作 old', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'a.ts', edits: [{ oldText: 'one', newText: 'two' }], writeContent: null }],
      snapshots: { 'a.ts': 'one' },
      currentByPath: { 'a.ts': 'two' },
    });
    expect(result.files[0]).toEqual({ path: 'a.ts', oldText: 'one', newText: 'two' });
  });

  it('write 新文件 old 为空', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'n.ts', edits: null, writeContent: 'export {}' }],
      snapshots: {},
      currentByPath: { 'n.ts': 'export {}' },
    });
    // write 工具写的全新文件没有 apply_patch add 事实，基线承认是空但不宣称“新建”
    expect(result.files).toEqual([{ path: 'n.ts', oldText: '', newText: 'export {}' }]);
    expect(result.createdPaths).toBeUndefined();
    expect(result.snapshots).toEqual({ 'n.ts': '' });
  });

  // 真实场景：纯删除的 edit 被还原到文件开头后，错误快照经 saveSnapshots 永久落盘
  it('纯删除 edit 无法还原时不写入错误的 Session 快照', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'a.ts', edits: [{ oldText: 'DEL\n', newText: '' }], writeContent: null }],
      snapshots: {},
      currentByPath: { 'a.ts': 'l1\nl2\nl4\n' },
    });
    expect(result.snapshots).toEqual({});
  });

  it('读盘失败且无法还原时跳过该文件', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'gone.ts', edits: [{ oldText: 'a', newText: 'b' }], writeContent: null }],
      snapshots: {},
      currentByPath: { 'gone.ts': null },
    });
    expect(result.files).toEqual([]);
  });

  it('apply_patch 多文件按各自完整历史聚合，不把 blocks 串到同一路径', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'a.ts', oldText: 'a0', newText: 'a1', type: 'update' },
        },
        {
          path: 'b.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'b.ts', oldText: 'b0', newText: 'b1', type: 'update' },
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'a1', 'b.ts': 'b1' },
    });
    expect(result.files).toEqual([
      { path: 'a.ts', oldText: 'a0', newText: 'a1' },
      { path: 'b.ts', oldText: 'b0', newText: 'b1' },
    ]);
    expect(result.snapshots).toEqual({ 'a.ts': 'a0', 'b.ts': 'b0' });
  });

  it('move 展开的源 delete 与目标 add 都展示，删除读不到时回退历史 newText', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'old.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'old.ts', oldText: 'source', newText: '', type: 'delete' },
        },
        {
          path: 'new.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'new.ts', oldText: '', newText: 'source', type: 'add' },
        },
      ],
      snapshots: {},
      currentByPath: { 'old.ts': null, 'new.ts': 'source' },
    });
    expect(result.files).toEqual([
      { path: 'old.ts', oldText: 'source', newText: '' },
      { path: 'new.ts', oldText: '', newText: 'source' },
    ]);
    expect(result.createdPaths).toEqual(['new.ts']);
  });

  it('move 目标写成但源删除失败时，只聚合实际目标 add', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'new.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'new.ts', oldText: '', newText: 'source', type: 'add' },
        },
      ],
      snapshots: {},
      currentByPath: { 'new.ts': 'source' },
    });
    expect(result.files).toEqual([{ path: 'new.ts', oldText: '', newText: 'source' }]);
    expect(result.createdPaths).toEqual(['new.ts']);
    expect(result.files.some((file) => file.path === 'old.ts')).toBe(false);
  });

  // 只有这条路径的第一笔操作就是 add 才能断定会话前不存在；之前有 write/edit 时，
  // 文件在会话开始时可能已存在（write 覆盖、外部再删掉），还原成「删除」会删掉用户原有文件
  it('add 之前已有 write 时不算会话新建', () => {
    const result = aggregateSessionChanges({
      tools: [
        { path: 'x.ts', edits: null, writeContent: 'v1' },
        {
          path: 'x.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'x.ts', oldText: '', newText: 'v2', type: 'add' },
        },
      ],
      snapshots: {},
      currentByPath: { 'x.ts': 'v2' },
    });
    expect(result.files).toEqual([{ path: 'x.ts', oldText: '', newText: 'v2' }]);
    expect(result.createdPaths).toBeUndefined();
  });

  it('会话先删后建：基线是删除前的原文，不算新建', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'x.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'x.ts', oldText: 'orig', newText: '', type: 'delete' },
        },
        {
          path: 'x.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'x.ts', oldText: '', newText: 'fresh', type: 'add' },
        },
      ],
      snapshots: {},
      currentByPath: { 'x.ts': 'fresh' },
    });
    expect(result.files).toEqual([{ path: 'x.ts', oldText: 'orig', newText: 'fresh' }]);
    expect(result.createdPaths).toBeUndefined();
  });

  it('空文件 add/delete 仍保留操作事实，不因 oldText===newText 丢弃', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'empty-added.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'empty-added.ts', oldText: '', newText: '', type: 'add' },
        },
        {
          path: 'empty-deleted.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'empty-deleted.ts', oldText: '', newText: '', type: 'delete' },
        },
      ],
      snapshots: {},
      currentByPath: { 'empty-added.ts': '', 'empty-deleted.ts': null },
    });
    expect(result.files.map((file) => file.path)).toEqual(['empty-added.ts', 'empty-deleted.ts']);
    // 空的 add 也算会话新建；delete 不是
    expect(result.createdPaths).toEqual(['empty-added.ts']);
  });

  // 记录里的 path 就是工具真正落盘的名字：pi write / apply_patch 都不解 git 引号，
  // 模型传 `"notes.md"` 时磁盘上新建的是带引号的那个文件。把它解成 notes.md，
  // 「删除文件」就会删掉用户原有的 notes.md
  it('引号包住的记录路径按字面归一化，新建判定落在工具写出的那个文件上', () => {
    const quoted = '"notes.md"';
    const result = aggregateSessionChanges({
      tools: [
        {
          path: quoted,
          edits: null,
          writeContent: null,
          fileChange: { path: quoted, oldText: '', newText: 'x', type: 'add' },
        },
      ],
      snapshots: {},
      currentByPath: { [quoted]: 'x' },
      workspaceRoot: '/ws',
    });
    expect(result.files.map((file) => file.path)).toEqual([quoted]);
    expect(result.createdPaths).toEqual([quoted]);
  });

  it('引号写法与真实写法折成同一行，快照 key 一起归一化', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: '"PHP-\\351\\253\\230.md"',
          edits: [{ oldText: 'a', newText: 'b' }],
          writeContent: null,
        },
        { path: 'PHP-高.md', edits: [{ oldText: 'b', newText: 'c' }], writeContent: null },
      ],
      snapshots: {},
      currentByPath: { '"PHP-\\351\\253\\230.md"': 'c', 'PHP-高.md': 'c' },
    });
    // 显示、打开、还原共用这条 path：解不开就永远定位不到文件
    expect(result.files).toEqual([{ path: 'PHP-高.md', oldText: 'a', newText: 'c' }]);
    expect(result.snapshots).toEqual({ 'PHP-高.md': 'a' });
  });

  // 缺陷现场：write('') 让 old/new 都是 ''，用「内容相等」推断「没变化」就把整条吞掉，
  // 文件在列表里彻底消失，与文件名是 ASCII 还是中文无关
  it('write 空内容的新建空文件仍列出，不因新旧都是空串而消失', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'empty.txt', edits: null, writeContent: '' }],
      snapshots: {},
      currentByPath: { 'empty.txt': '' },
    });
    expect(result.files).toEqual([{ path: 'empty.txt', oldText: '', newText: '' }]);
    expect(result.incompletePaths).toBeUndefined();
  });

  it('非 ASCII 名字的空文件同样列出', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: '空文件.md', edits: null, writeContent: '' }],
      snapshots: {},
      currentByPath: { '空文件.md': '' },
    });
    expect(result.files.map((file) => file.path)).toEqual(['空文件.md']);
  });

  // 第一次聚合会把 '' 快照落盘；第二次聚合不能因此又把它判成「没变化」
  it('空快照落盘后再次聚合仍然列出', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'empty.txt', edits: null, writeContent: '' }],
      snapshots: { 'empty.txt': '' },
      currentByPath: { 'empty.txt': '' },
    });
    expect(result.files.map((file) => file.path)).toEqual(['empty.txt']);
  });

  // 反方向：不能把所有空内容都当变化。基线出自记录、内容真的没变时仍然不列
  it('基线出自记录且内容真没变时不列出', () => {
    const result = aggregateSessionChanges({
      tools: [{ path: 'same.ts', edits: [{ oldText: 'x', newText: 'x' }], writeContent: null }],
      snapshots: {},
      currentByPath: { 'same.ts': 'x' },
    });
    expect(result).toEqual({ files: [], snapshots: {} });
  });

  it('truncated 预览不作为完整 snapshot 聚合，也不污染持久快照', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'large.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'large.ts',
            oldText: 'partial-old…',
            newText: 'partial-new…',
            type: 'update',
            truncated: true,
          },
        },
      ],
      snapshots: {},
      currentByPath: { 'large.ts': 'current full text' },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'large.ts': null },
      incompletePaths: ['large.ts'],
    });
  });

  it('新建文件的截断预览不挡完整差异：基线本就是空，当前全文可直接当新文本', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'big-new.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'big-new.ts',
            oldText: '',
            newText: 'partial…',
            type: 'add',
            truncated: true,
          },
        },
      ],
      snapshots: {},
      currentByPath: { 'big-new.ts': 'full new text' },
    });
    expect(result).toEqual({
      files: [{ path: 'big-new.ts', oldText: '', newText: 'full new text' }],
      snapshots: { 'big-new.ts': '' },
      createdPaths: ['big-new.ts'],
    });
  });

  it('旧版本留下的 null 标记在该路径其实是新建文件时按空基线恢复', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'big-new.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'big-new.ts',
            oldText: '',
            newText: 'partial…',
            type: 'add',
            truncated: true,
          },
        },
      ],
      snapshots: { 'big-new.ts': null },
      currentByPath: { 'big-new.ts': 'full new text' },
    });
    expect(result).toEqual({
      files: [{ path: 'big-new.ts', oldText: '', newText: 'full new text' }],
      snapshots: { 'big-new.ts': '' },
      createdPaths: ['big-new.ts'],
    });
  });

  it('新建文件但当前全文读不到时仍报不完整，不凭空造 diff', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'big-new.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'big-new.ts',
            oldText: '',
            newText: 'partial…',
            type: 'add',
            truncated: true,
          },
        },
      ],
      snapshots: {},
      currentByPath: {},
    });
    expect(result).toEqual({ files: [], snapshots: {}, incompletePaths: ['big-new.ts'] });
  });

  it('先截断新建后又被改：新建这一步就定下空基线，后续改动照常显示差异', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'big-new.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'big-new.ts',
            oldText: '',
            newText: 'partial…',
            type: 'add',
            truncated: true,
          },
        },
        {
          path: 'big-new.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'big-new.ts', oldText: 'a', newText: 'b', type: 'update' },
        },
      ],
      snapshots: {},
      currentByPath: { 'big-new.ts': 'current' },
    });
    expect(result).toEqual({
      files: [{ path: 'big-new.ts', oldText: '', newText: 'current' }],
      snapshots: { 'big-new.ts': '' },
      createdPaths: ['big-new.ts'],
    });
  });

  it('持久 null 标记在时间线还能给出完整基线时撤销，差异照常显示', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'large.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'large.ts', oldText: 'middle', newText: 'final', type: 'update' },
        },
      ],
      snapshots: { 'large.ts': null },
      currentByPath: { 'large.ts': 'final' },
    });
    expect(result).toEqual({
      files: [{ path: 'large.ts', oldText: 'middle', newText: 'final' }],
      snapshots: { 'large.ts': 'middle' },
    });
  });

  it('时间线第一笔本身就截断时，中途的完整 oldText 不冒充会话初始快照', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'large.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'large.ts',
            oldText: capped('o'),
            newText: capped('n'),
            type: 'update',
            truncated: true,
          },
        },
        {
          path: 'large.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'large.ts', oldText: 'middle', newText: 'final', type: 'update' },
        },
      ],
      snapshots: { 'large.ts': null },
      currentByPath: { 'large.ts': 'final' },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'large.ts': null },
      incompletePaths: ['large.ts'],
    });
  });

  it('unknown baseline 后的 legacy edit/write 也不能覆盖 null 或伪造初始快照', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'large.ts',
          edits: [{ oldText: 'middle', newText: 'edited' }],
          writeContent: null,
        },
        { path: 'large.ts', edits: null, writeContent: 'written' },
      ],
      snapshots: { 'large.ts': null },
      currentByPath: { 'large.ts': 'written' },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'large.ts': null },
      incompletePaths: ['large.ts'],
    });
  });

  it('持久 unknown marker 不再为已不在时间线里的路径挂提示', () => {
    expect(
      aggregateSessionChanges({
        tools: [],
        snapshots: { 'large.ts': null },
        currentByPath: {},
      })
    ).toEqual({
      files: [],
      snapshots: { 'large.ts': null },
    });
  });

  it('已有可靠 snapshot 但末次 truncated 且当前全文不可读时仍显示不完整路径', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'a.ts',
            oldText: 'old',
            newText: 'new\n…',
            type: 'update',
            truncated: true,
          },
        },
      ],
      snapshots: { 'a.ts': 'old' },
      currentByPath: { 'a.ts': null },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'a.ts': 'old' },
      incompletePaths: ['a.ts'],
    });
  });

  it('truncated 路径已有可靠 snapshot 时，只用 snapshot 与当前全文聚合', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'large.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'large.ts',
            oldText: 'partial-old…',
            newText: 'partial-new…',
            type: 'update',
            truncated: true,
          },
        },
      ],
      snapshots: { 'large.ts': 'trusted original' },
      currentByPath: { 'large.ts': 'trusted current' },
    });
    expect(result.files).toEqual([
      { path: 'large.ts', oldText: 'trusted original', newText: 'trusted current' },
    ]);
    expect(result.snapshots).toEqual({ 'large.ts': 'trusted original' });
  });

  // 真实场景：小的改动让文件长过 32K，被裁的只有新文本；会话基线其实完整，面板必须照常显示差异
  it('只有新文本被截断时用完整的 oldText 当基线，不再误报快照已截断', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'grow.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'grow.ts',
            oldText: 'const a = 1;\n',
            newText: capped('n'),
            type: 'update',
            truncated: true,
          },
        },
      ],
      snapshots: {},
      currentByPath: { 'grow.ts': 'current full text' },
    });
    expect(result).toEqual({
      files: [{ path: 'grow.ts', oldText: 'const a = 1;\n', newText: 'current full text' }],
      snapshots: { 'grow.ts': 'const a = 1;\n' },
    });
  });

  it('旧逻辑留下的 null 标记在时间线给出完整基线后撤销', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'a.ts', oldText: 'origin', newText: 'next', type: 'update' },
        },
      ],
      snapshots: { 'a.ts': null },
      currentByPath: { 'a.ts': 'next' },
    });
    expect(result).toEqual({
      files: [{ path: 'a.ts', oldText: 'origin', newText: 'next' }],
      snapshots: { 'a.ts': 'origin' },
    });
  });

  it('同一个文件的绝对路径与相对路径合并成一条，快照只留归一化 key', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: '/ws/src/a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: '/ws/src/a.ts', oldText: 'a0', newText: 'a1', type: 'update' },
        },
        {
          path: 'src/a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'src/a.ts', oldText: 'a1', newText: 'a2', type: 'update' },
        },
      ],
      snapshots: {},
      currentByPath: { '/ws/src/a.ts': 'a2', 'src/a.ts': 'a2' },
      workspaceRoot: '/ws',
    });
    expect(result).toEqual({
      files: [{ path: 'src/a.ts', oldText: 'a0', newText: 'a2' }],
      snapshots: { 'src/a.ts': 'a0' },
    });
  });

  // 反斜杠 key 只可能来自 Windows 会话：POSIX 落盘前 normalizePatchPath 已把 `\` 换成 `/`
  it('旧快照里的绝对路径与反斜杠 key 在 Windows 根下迁移成归一化 key', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'src/a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'src/a.ts', oldText: 'a1', newText: 'a2', type: 'update' },
        },
      ],
      snapshots: { 'C:/ws/src/a.ts': 'a0', 'src\\a.ts': null, 'gone.ts': 'stale' },
      currentByPath: { 'src/a.ts': 'a2' },
      workspaceRoot: 'C:/ws',
    });
    expect(result).toEqual({
      files: [{ path: 'src/a.ts', oldText: 'a0', newText: 'a2' }],
      snapshots: { 'src/a.ts': 'a0', 'gone.ts': 'stale' },
    });
  });

  // POSIX 根下 `src\a.ts` 是一个文件名，不是 `src/a.ts`；改写成目录会指向不存在的路径
  it('POSIX 根下反斜杠 key 不迁移，保留为独立文件名', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'src/a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'src/a.ts', oldText: 'a1', newText: 'a2', type: 'update' },
        },
      ],
      snapshots: { '/ws/src/a.ts': 'a0', 'src\\a.ts': null, 'gone.ts': 'stale' },
      currentByPath: { 'src/a.ts': 'a2' },
      workspaceRoot: '/ws',
    });
    expect(result).toEqual({
      files: [{ path: 'src/a.ts', oldText: 'a0', newText: 'a2' }],
      snapshots: { 'src/a.ts': 'a0', 'src\\a.ts': null, 'gone.ts': 'stale' },
    });
  });

  it('hashline edit 的前后全文被截断时给出提示，而不是静默消失', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'huge.ts',
          edits: [{ oldText: capped('o'), newText: capped('n') }],
          writeContent: null,
        },
      ],
      snapshots: {},
      currentByPath: { 'huge.ts': 'current full text' },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'huge.ts': null },
      incompletePaths: ['huge.ts'],
    });
  });

  // 第一笔 apply_patch 的 oldText 被裁，后面的 hashline edit 只能倒推它自己那几块，倒推结果不是会话初始内容
  it('第一笔 apply_patch 基线被截断时，后续 edit 不能倒推出假基线落盘', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: 'big.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: 'big.ts',
            oldText: capped('o'),
            newText: capped('n'),
            type: 'update',
            truncated: true,
          },
        },
        { path: 'big.ts', edits: [{ oldText: 'x', newText: 'y' }], writeContent: null },
      ],
      snapshots: {},
      currentByPath: { 'big.ts': 'pre y post' },
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'big.ts': null },
      incompletePaths: ['big.ts'],
    });
  });

  it('先 edit 再 apply_patch 时，基线从 apply_patch 的 oldText 倒推回第一笔 edit 之前', () => {
    const result = aggregateSessionChanges({
      tools: [
        { path: 'a.ts', edits: [{ oldText: 'one', newText: 'two' }], writeContent: null },
        {
          path: 'a.ts',
          edits: null,
          writeContent: null,
          fileChange: { path: 'a.ts', oldText: 'a two', newText: 'a three', type: 'update' },
        },
      ],
      snapshots: {},
      currentByPath: { 'a.ts': 'a three' },
    });
    expect(result).toEqual({
      files: [{ path: 'a.ts', oldText: 'a one', newText: 'a three' }],
      snapshots: { 'a.ts': 'a one' },
    });
  });

  // 旧版按原始写法分 key：绝对路径那条先出现且基线已不可知，相对路径那条是中途状态
  it('迁移旧 key 时按先出现的写法取快照，中途记下的字符串不压过更早的 null', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: '/ws/big.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: '/ws/big.ts',
            oldText: capped('o'),
            newText: capped('n'),
            type: 'update',
            truncated: true,
          },
        },
        { path: 'big.ts', edits: [{ oldText: 'x', newText: 'y' }], writeContent: null },
      ],
      snapshots: { '/ws/big.ts': null, 'big.ts': 'pre x post' },
      currentByPath: { '/ws/big.ts': 'pre y post', 'big.ts': 'pre y post' },
      workspaceRoot: '/ws',
    });
    expect(result).toEqual({
      files: [],
      snapshots: { 'big.ts': null },
      incompletePaths: ['big.ts'],
    });
  });
});

describe('decodeGitQuotedPath', () => {
  // 旧记录里 git 会给非 ASCII 文件名套引号并写八进制：不解码就显示转义、点开/还原都定位不到
  it('整串带引号且转义合法时解成真实文件名', () => {
    expect(decodeGitQuotedPath('"PHP-\\351\\253\\230.md"')).toBe('PHP-高.md');
    expect(decodeGitQuotedPath('"a\\351\\253\\230"')).toBe('a高');
    expect(decodeGitQuotedPath('"\\346\\265\\213.md"')).toBe('测.md');
    expect(decodeGitQuotedPath('"/ws/dir/\\360\\237\\232\\200.md"')).toBe('/ws/dir/🚀.md');
  });

  // 这是 #862 锁定的场景：裸形态是合法的 POSIX 文件名，解码等于把用户文件改名
  it('裸形态不改写', () => {
    expect(decodeGitQuotedPath('PHP-\\351\\253\\230')).toBe('PHP-\\351\\253\\230');
    expect(decodeGitQuotedPath('PHP-\\351\\253\\230.md')).toBe('PHP-\\351\\253\\230.md');
  });

  it('不是整串带引号就不动，文件名中间的引号属于名字本身', () => {
    expect(decodeGitQuotedPath('dir/a "b" c.md')).toBe('dir/a "b" c.md');
    expect(decodeGitQuotedPath('"a"b"')).toBe('"a"b"');
    expect(decodeGitQuotedPath('"a')).toBe('"a');
    expect(decodeGitQuotedPath('"')).toBe('"');
    expect(decodeGitQuotedPath('')).toBe('');
  });

  it('单字符转义按 C 风格还原', () => {
    expect(decodeGitQuotedPath('"a\\\\b.txt"')).toBe('a\\b.txt');
    expect(decodeGitQuotedPath('"\\\\"')).toBe('\\');
    expect(decodeGitQuotedPath('"a\\"b"')).toBe('a"b');
    expect(decodeGitQuotedPath('"\\a\\b\\f\\n\\r\\t\\v"')).toBe('\x07\b\f\n\r\t\v');
    expect(decodeGitQuotedPath('""')).toBe('');
  });

  it('空格与中文混排的整串照常解码', () => {
    expect(decodeGitQuotedPath('"dir/a \\"b\\" \\346\\265\\213.md"')).toBe('dir/a "b" 测.md');
  });

  it('超长路径照样只受同样判定约束', () => {
    const quoted = `"dir/${'\\346\\265\\213'.repeat(50)}.md"`;
    expect(decodeGitQuotedPath(quoted)).toBe(`dir/${'测'.repeat(50)}.md`);
    const bare = `dir/${'\\346\\265\\213'.repeat(50)}.md`;
    expect(decodeGitQuotedPath(bare)).toBe(bare);
  });

  it.each([
    ['非法转义', '"a\\9zz"'],
    ['不足三位的八进制', '"a\\35"'],
    ['结尾孤立的反斜杠', '"a\\"'],
    ['八进制超出单字节', '"\\777"'],
    ['非法 UTF-8 字节', '"\\351"'],
    ['一半合法一半非法的 UTF-8', '"\\346\\265x"'],
  ])('%s 时整串原样不动', (_label, raw) => {
    expect(decodeGitQuotedPath(raw)).toBe(raw);
  });
});

describe('normalizeChangePath', () => {
  it('已经是 `/` 分隔的仓库相对路径原样返回', () => {
    expect(normalizeChangePath('a/b/中文.md', '/ws')).toBe('a/b/中文.md');
    expect(normalizeChangePath('a/b/中文.md')).toBe('a/b/中文.md');
  });

  it('记录里的 git 引号形态先解成真实文件名，再折成 key', () => {
    expect(normalizeChangePath('"PHP-\\351\\253\\230.md"', '/ws')).toBe('PHP-高.md');
    // 工作区内的绝对路径被引号整串包住时也要先解，否则根前缀对不上、折不出相对路径
    expect(normalizeChangePath('"/ws/PHP-\\351\\253\\230.md"', '/ws')).toBe('PHP-高.md');
  });

  it('文件名里的字面反斜杠不改写（POSIX 允许文件名含 ``）', () => {
    const literal = 'dir/file\\ with\\ backslash.txt';
    expect(normalizeChangePath(literal, '/ws')).toBe(literal);
    expect(normalizeChangePath(literal)).toBe(literal);
  });

  it('遇到已转义的八进制名字面串不改写', () => {
    // 用户磁盘上真有这种名字时，面板必须原样显示，否则打开/还原定位不到
    const escaped = 'PHP-\\351\\253\\230\\346\\230\\237';
    expect(normalizeChangePath(escaped, '/ws')).toBe(escaped);
  });

  it('Windows 形态仍统一成 `/`，盘符统一小写', () => {
    expect(normalizeChangePath('C:\\proj\\src\\a.ts', '/ws')).toBe('c:/proj/src/a.ts');
    expect(normalizeChangePath('C:\\proj\\src\\a.ts')).toBe('c:/proj/src/a.ts');
    expect(normalizeChangePath('h:\\code\\app\\a.ts', 'H:/code/app')).toBe('a.ts');
  });

  it('Windows 工作区里的相对反斜杠路径仍当分隔符', () => {
    // 工作区本身在 Windows 上：那里的文件名不可能含 `\`，出现即分隔符
    expect(normalizeChangePath('src\\lib\\a.ts', 'H:/code/app')).toBe('src/lib/a.ts');
    expect(normalizeChangePath('src\\lib\\a.ts', 'C:\\ws')).toBe('src/lib/a.ts');
  });

  it('UNC 路径按分隔符统一', () => {
    expect(normalizeChangePath('\\\\server\\share\\a.ts')).toBe('//server/share/a.ts');
  });

  it.each([
    ['单字符文件名', 'a'],
    ['含引号与空格', 'dir/a "b" c.md'],
    ['含 emoji', 'dir/报告🚀.md'],
  ])('%s 不受分隔符统一影响', (_label, raw) => {
    expect(normalizeChangePath(raw, '/ws')).toBe(raw);
  });

  it('纯反斜杠与连续反斜杠不被当成路径分隔符拼坏', () => {
    const gibberish = '\\\\';
    expect(normalizeChangePath(gibberish, '/ws')).toBe(gibberish);
  });

  it('超长路径不被改写', () => {
    const longName = `dir/${'x'.repeat(4000)}\\ tail.md`;
    expect(normalizeChangePath(longName, '/ws')).toBe(longName);
  });
});

describe('degraded 补丁与行标签用同一套路径判定', () => {
  // 同一份数据在两处解析出不同路径，用户看到两个名字、只有一个能打开
  it('工作区内绝对路径在补丁头和行标签里都折成同一个相对路径', () => {
    const result = aggregateSessionChanges({
      tools: [
        {
          path: '/ws/dir/a.ts',
          edits: null,
          writeContent: null,
          fileChange: {
            path: '/ws/dir/a.ts',
            oldText: capped('o'),
            newText: capped('n'),
            type: 'update',
            truncated: true,
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' x'] }],
          },
        },
      ],
      snapshots: {},
      currentByPath: {},
      workspaceRoot: '/ws',
    });
    expect(result.files).toEqual([]);
    const [file] = result.patchFiles ?? [];
    expect(file?.path).toBe('dir/a.ts');
    expect(file?.patches[0]?.split('\n').slice(0, 2)).toEqual(['--- dir/a.ts', '+++ dir/a.ts']);
  });

  it('POSIX 文件名里的字面反斜杠在补丁头里原样保留', () => {
    const literal = 'dir/file\\ with\\ backslash.ts';
    const result = aggregateSessionChanges({
      tools: [
        {
          path: literal,
          edits: null,
          writeContent: null,
          fileChange: {
            path: literal,
            oldText: capped('o'),
            newText: capped('n'),
            type: 'update',
            truncated: true,
            hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' x'] }],
          },
        },
      ],
      snapshots: {},
      currentByPath: {},
      workspaceRoot: '/ws',
    });
    const [file] = result.patchFiles ?? [];
    expect(file?.path).toBe(literal);
    expect(file?.patches[0]?.split('\n').slice(0, 2)).toEqual([`--- ${literal}`, `+++ ${literal}`]);
  });
});

describe('toChangeRelativePath', () => {
  // 打开 / 还原 / 读盘都走这里：路径必须和面板显示的那一行逐字节一致，否则定位失败
  it('POSIX 根下字面反斜杠文件名的相对路径原样返回', () => {
    const literal = 'dir/file\\ with\\ backslash.txt';
    expect(toChangeRelativePath(literal, '/ws')).toBe(literal);
    expect(toChangeRelativePath(`/ws/${literal}`, '/ws')).toBe(literal);
    expect(toChangeRelativePath('PHP-\\351\\253\\230', '/ws')).toBe('PHP-\\351\\253\\230');
  });

  // pi write 收到 `"PHP-\351\253\230.md"` 会在磁盘上建一个名字就是这串字符的文件，
  // 读盘/打开/还原必须指向它，而不是另一个叫 PHP-高.md 的文件
  it('整串带引号的记录路径同样按字面返回', () => {
    expect(toChangeRelativePath('"PHP-\\351\\253\\230.md"', '/ws')).toBe(
      '"PHP-\\351\\253\\230.md"'
    );
    expect(toChangeRelativePath('"notes.md"', '/ws')).toBe('"notes.md"');
  });

  // 读盘也走这里：引号形态不解开，读 current 全文就永远拿不到内容
  it('git 引号形态在读盘路径上也解成真实名字', () => {
    expect(toChangeRelativePath('"PHP-\\351\\253\\230.md"', '/ws')).toBe('PHP-高.md');
    expect(toChangeRelativePath('"/ws/dir/\\346\\265\\213.md"', '/ws')).toBe('dir/测.md');
  });

  it('Windows 根下反斜杠仍折成 `/` 以便命中同一行', () => {
    expect(toChangeRelativePath('src\\lib\\a.ts', 'H:/code/app')).toBe('src/lib/a.ts');
    expect(toChangeRelativePath('H:\\code\\app\\src\\a.ts', 'H:/code/app')).toBe('src/a.ts');
  });

  // 根也是 POSIX 名字：根折叠了、目标没折叠，两边对不上就折不出相对路径
  it('POSIX 根自身含反斜杠时不能折叠根', () => {
    expect(toChangeRelativePath('/home/u/my\\proj/src/a.ts', '/home/u/my\\proj')).toBe('src/a.ts');
    expect(toChangeRelativePath('/home/u/my\\proj/dir/f\\ x.ts', '/home/u/my\\proj')).toBe(
      'dir/f\\ x.ts'
    );
  });

  it.each([
    ['盘符正斜杠根', 'C:/ws'],
    ['盘符反斜杠根', 'c:\\ws'],
    ['UNC 根', '\\\\server\\share\\ws'],
    ['WSL 根', '\\\\wsl$\\Ubuntu\\home\\j\\ws'],
  ])('%s 下相对反斜杠路径仍折成 `/`', (_label, root) => {
    expect(toChangeRelativePath('src\\lib\\a.ts', root)).toBe('src/lib/a.ts');
    expect(normalizeChangePath('src\\lib\\a.ts', root)).toBe('src/lib/a.ts');
  });

  it('工作区外与越界路径仍返回 null', () => {
    expect(toChangeRelativePath('/other/a.ts', '/ws')).toBeNull();
    expect(toChangeRelativePath('../a.ts', '/ws')).toBeNull();
  });
});
