import { describe, expect, it } from 'vitest';
import {
  parseMemoryCapture,
  parseMemoryRead,
  parseMemorySearchHits,
  parseMemoryWrite,
  parseSessionSearchHits,
} from './memorySearchHits';

const hit = (over: Record<string, unknown> = {}) => ({
  id: 'm1',
  title: 'RTK 采用官方 prebuilt',
  content: '随应用分发，默认开启',
  unitType: 'decision',
  spaceId: 'proj:3e8d',
  rank: 1,
  relevance: 0.62,
  isLatest: true,
  ...over,
});

describe('parseMemorySearchHits', () => {
  it('把 Main bridge 投影的 JSON 解析为命中列表，并区分全局/项目空间', () => {
    const output = JSON.stringify({
      results: [
        hit(),
        hit({
          id: 'm2',
          spaceId: 'global',
          unitType: 'preference',
          relevance: undefined,
          score: 0.955,
        }),
      ],
    });
    expect(parseMemorySearchHits(output)).toEqual([
      {
        id: 'm1',
        title: 'RTK 采用官方 prebuilt',
        content: '随应用分发，默认开启',
        unitType: 'decision',
        space: 'project',
        relevance: 0.62,
      },
      {
        id: 'm2',
        title: 'RTK 采用官方 prebuilt',
        content: '随应用分发，默认开启',
        unitType: 'preference',
        space: 'global',
        relevance: null,
      },
    ]);
  });

  it('空结果是合法命中列表，而不是解析失败', () => {
    expect(parseMemorySearchHits('{"results":[]}')).toEqual([]);
  });

  it('可选字段缺失或非法时置空，不拖垮整条结果', () => {
    expect(
      parseMemorySearchHits(
        JSON.stringify({
          results: [hit({ unitType: undefined, spaceId: 'team:x', relevance: 'high' })],
        })
      )
    ).toEqual([
      {
        id: 'm1',
        title: 'RTK 采用官方 prebuilt',
        content: '随应用分发，默认开启',
        unitType: null,
        space: null,
        relevance: null,
      },
    ]);
  });

  it.each([
    ['null', null],
    ['空串', ''],
    ['错误文本', 'Memory is disabled'],
    ['超长输出外置回执', '[output externalized: 40000 chars → /tmp/x.txt]'],
    ['非对象', '[1,2]'],
    ['缺 results', '{"error":"no_project"}'],
    ['results 非数组', '{"results":"x"}'],
    ['条目缺 content', JSON.stringify({ results: [hit({ content: undefined })] })],
    ['条目 id 为空', JSON.stringify({ results: [hit({ id: '' })] })],
    ['条目非对象', '{"results":[null]}'],
  ])('形状不符（%s）返回 null，交给调用方回退原文', (_label, output) => {
    expect(parseMemorySearchHits(output)).toBeNull();
  });
});

describe('parseMemoryCapture', () => {
  const inserted = (over: Record<string, unknown> = {}) =>
    JSON.stringify({
      status: 'inserted',
      memory: {
        id: 'm9',
        title: '工具行不能整段隐藏输出',
        unitType: 'learning',
        spaceId: 'proj:3e8d',
        importance: 0.75,
      },
      ...over,
    });

  it('写入成功：回执不带正文，正文取自调用参数', () => {
    expect(parseMemoryCapture(inserted(), '捎带提醒会被一起藏掉')).toEqual({
      written: true,
      deduplicated: false,
      memory: {
        id: 'm9',
        title: '工具行不能整段隐藏输出',
        content: '捎带提醒会被一起藏掉',
        unitType: 'learning',
        space: 'project',
        relevance: null,
      },
    });
    expect(parseMemoryCapture(inserted({ deduplicated: true }), 'x')).toMatchObject({
      written: true,
      deduplicated: true,
    });
  });

  it('发现相似记忆时未写入：列出候选，以相似度作相关度', () => {
    const output = JSON.stringify({
      status: 'candidates_found',
      written: false,
      message: 'Nothing was written: similar memories already exist.',
      candidates: [
        hit({
          id: 'c1',
          spaceId: undefined,
          relevance: undefined,
          similarity: 0.9312,
          bm25Top1: true,
        }),
      ],
    });
    expect(parseMemoryCapture(output, '新正文')).toEqual({
      written: false,
      candidates: [
        {
          id: 'c1',
          title: 'RTK 采用官方 prebuilt',
          content: '随应用分发，默认开启',
          unitType: 'decision',
          space: null,
          relevance: 0.9312,
        },
      ],
    });
  });

  it.each([
    ['错误文本', 'Memory is disabled', 'x'],
    ['写入成功但缺正文参数', inserted(), undefined],
    ['memory 非对象', inserted({ memory: null }), 'x'],
    ['候选非数组', '{"status":"candidates_found","candidates":null}', 'x'],
    ['未知状态', '{"status":"skipped"}', 'x'],
  ])('形状不符（%s）返回 null，交给调用方回退原文', (_label, output, content) => {
    expect(parseMemoryCapture(output, content)).toBeNull();
  });
});

describe('Memory v2 parsers (search hits / read / write / session_search)', () => {
  it('parseMemorySearchHits 兼容 v2 { hits, total } 输出并保留路径、分类与关键词', () => {
    const out = JSON.stringify({
      hits: [
        {
          id: 'proj:enso/decisions/storage.md',
          spaceId: 'proj:enso',
          path: 'decisions/storage.md',
          category: 'decisions',
          title: 'Markdown 权威源',
          abstract: '本地 Markdown + FTS5',
          content: '主库改为本地 Markdown。',
          keywords: ['Markdown', 'FTS5'],
          score: 8.42,
        },
      ],
      total: 1,
    });
    expect(parseMemorySearchHits(out)).toEqual([
      {
        id: 'proj:enso/decisions/storage.md',
        title: 'Markdown 权威源',
        content: '主库改为本地 Markdown。',
        unitType: 'decisions',
        space: 'project',
        relevance: 8.42,
        path: 'decisions/storage.md',
        abstract: '本地 Markdown + FTS5',
        keywords: ['Markdown', 'FTS5'],
        category: 'decisions',
      },
    ]);
    expect(parseMemorySearchHits('{"hits":[],"total":0}')).toEqual([]);
  });

  it('v2 摘要命中没有 content 时仍解析，并用 abstract 作为展示文本', () => {
    const out = JSON.stringify({
      hits: [
        {
          id: 'proj:enso/experiences/zephyr.md',
          spaceId: 'proj:enso',
          path: 'experiences/zephyr.md',
          category: 'experiences',
          title: 'Zephyr relay note',
          abstract: 'Index line for the zephyr relay',
          keywords: ['zephyrquartz'],
          space: 'project',
          score: 3.5,
        },
      ],
      total: 1,
    });
    expect(parseMemorySearchHits(out)).toEqual([
      {
        id: 'proj:enso/experiences/zephyr.md',
        title: 'Zephyr relay note',
        content: 'Index line for the zephyr relay',
        unitType: 'experiences',
        space: 'project',
        relevance: 3.5,
        path: 'experiences/zephyr.md',
        abstract: 'Index line for the zephyr relay',
        keywords: ['zephyrquartz'],
        category: 'experiences',
      },
    ]);
  });

  it('v2 摘要命中 abstract 为空时不让整组结果解析失败', () => {
    const out = JSON.stringify({
      hits: [
        {
          id: 'global/experiences/a.md',
          spaceId: 'global',
          path: 'experiences/a.md',
          title: 'A',
          abstract: '',
          score: 2,
        },
        {
          id: 'global/experiences/b.md',
          spaceId: 'global',
          path: 'experiences/b.md',
          title: 'B',
          abstract: 'B summary',
          score: 1,
        },
      ],
      total: 2,
    });
    expect(parseMemorySearchHits(out)?.map((h) => [h.title, h.content])).toEqual([
      ['A', ''],
      ['B', 'B summary'],
    ]);
  });

  it('parseMemoryRead 解析已找到与未找到两种回执', () => {
    const found = parseMemoryRead(
      JSON.stringify({
        found: true,
        id: 'global/profile.md',
        spaceId: 'global',
        path: 'profile.md',
        title: '用户画像',
        abstract: '偏好简洁中文',
        keywords: ['中文'],
        source: 'user_stated',
        updatedAt: '2026-11-30T00:00:00.000Z',
        content: '默认用中文回复。',
      })
    );
    expect(found).toMatchObject({
      found: true,
      path: 'profile.md',
      category: 'profile',
      space: 'global',
      keywords: ['中文'],
    });

    expect(parseMemoryRead(JSON.stringify({ found: false, path: 'decisions/none.md' }))).toEqual({
      found: false,
      path: 'decisions/none.md',
    });

    // 带前后系统提醒与尾部 <source_reference> 的真实输出也能稳定解析，不退回裸 JSON 源码
    const wrapped =
      '<system-reminder>\n后台任务已完成\n</system-reminder>\n\n' +
      JSON.stringify({
        found: true,
        spaceId: 'proj:enso',
        path: 'preferences/pr-watch-loop.md',
        title: 'PR 监听流程',
        abstract: '自动监听并评审',
        keywords: ['PR监听', 'github'],
        content: '## 规则\n- 自动评审并合入',
        truncated: true,
        totalChars: 21533,
      }) +
      '\n<source_reference type="file" path="preferences/pr-watch-loop.md" />\n';
    expect(parseMemoryRead(wrapped)).toMatchObject({
      found: true,
      id: 'preferences/pr-watch-loop.md',
      path: 'preferences/pr-watch-loop.md',
      title: 'PR 监听流程',
      category: 'preferences',
      space: 'project',
      truncated: true,
      totalChars: 21533,
    });
  });

  it('parseMemoryWrite 解析新增、覆写与 Tombstone 删除', () => {
    const created = parseMemoryWrite(
      JSON.stringify({
        status: 'created',
        id: 'proj:p1/decisions/lock.md',
        spaceId: 'proj:p1',
        path: 'decisions/lock.md',
        title: '会话锁改 SQLite',
      }),
      '改用 dream_leases 表。'
    );
    expect(created).toMatchObject({
      status: 'created',
      path: 'decisions/lock.md',
      category: 'decisions',
      space: 'project',
      content: '改用 dream_leases 表。',
    });

    const deleted = parseMemoryWrite(
      JSON.stringify({
        status: 'deleted',
        spaceId: 'global',
        path: 'preferences/proxy.md',
        snapshotInvalidated: true,
      }),
      undefined
    );
    expect(deleted).toEqual({
      status: 'deleted',
      path: 'preferences/proxy.md',
      space: 'global',
      snapshotInvalidated: true,
    });
  });

  it('parseSessionSearchHits 解析 L2 原始会话片段列表', () => {
    const hits = parseSessionSearchHits(
      JSON.stringify({
        hits: [
          {
            sessionId: 'sess-1234567890',
            projectId: 'p1',
            role: 'user',
            snippet: '上次公证报错是 Apple ID 密码过期',
            timestamp: '2026-11-28T10:20:00.000Z',
          },
        ],
        total: 1,
      })
    );
    expect(hits).toHaveLength(1);
    expect(hits?.[0].role).toBe('user');
    expect(hits?.[0].snippet).toContain('Apple ID');
  });
});
