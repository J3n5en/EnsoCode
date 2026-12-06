import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MemoryLayeredMap } from './MemoryLayeredMap';
import { buildMemoryLayeredMap } from './memoryGraphLayout';
import type { SpaceDocSummary } from './memoryPalette';

const BASE_TIME = '2026-12-06T08:00:00.000Z';

function makeDoc(overrides: Partial<SpaceDocSummary> & { relPath: string }): SpaceDocSummary {
  const spaceId = overrides.spaceId ?? 'proj:enso';
  return {
    id: `${spaceId}/${overrides.relPath}`,
    spaceId,
    spaceLabel: overrides.spaceLabel ?? 'EnsoCode',
    category: overrides.category ?? 'context',
    title: overrides.title ?? overrides.relPath,
    abstract: `${overrides.relPath} summary`,
    keywords: ['memory'],
    source: overrides.source ?? 'observed',
    updatedAt: overrides.updatedAt ?? BASE_TIME,
    usageCount: overrides.usageCount ?? 0,
    appearances: overrides.appearances ?? 0,
    lastUsedAt: null,
    ...overrides,
  };
}

describe('MemoryLayeredMap & buildMemoryLayeredMap', () => {
  const SAMPLE_DOCS: SpaceDocSummary[] = [
    makeDoc({
      relPath: 'architecture/memory-system.md',
      title: '记忆系统架构',
      links: ['decisions/storage.md', 'preferences/pr-workflow.md'],
      usageCount: 5,
    }),
    makeDoc({
      relPath: 'decisions/storage.md',
      category: 'decisions',
      title: 'Markdown + BM25F 存储',
      verifiedAt: BASE_TIME,
    }),
    makeDoc({
      relPath: 'experiences/2026-12-05-pr-batch.md',
      category: 'experiences',
      title: '12-05 流水账',
    }),
    makeDoc({
      relPath: 'profile.md',
      category: 'profile',
      title: '用户档案',
      source: 'user_stated',
    }),
    makeDoc({
      relPath: 'preferences/pr-workflow.md',
      category: 'preferences',
      title: 'PR 协作规范',
      source: 'user_stated',
    }),
    makeDoc({
      relPath: 'decisions/legacy-v1.md',
      category: 'decisions',
      title: '旧版 v1 向量方案',
      status: 'deprecated',
      supersededBy: 'decisions/storage.md',
    }),
  ];

  it('按核心主题域、横向治理规范、废弃降权库三层切分，并生成 wiki / governance / supersedes 边', () => {
    const layered = buildMemoryLayeredMap(SAMPLE_DOCS, { groupBy: 'folder' });

    expect(layered.domainColumns.map((c) => c.key)).toEqual([
      'architecture',
      'decisions',
      'experiences',
    ]);
    expect(layered.governanceDocs.map((d) => d.relPath)).toEqual([
      'profile.md',
      'preferences/pr-workflow.md',
    ]);
    expect(layered.deprecatedDocs.map((d) => d.relPath)).toEqual(['decisions/legacy-v1.md']);
    expect(layered.datedLogCount).toBe(1);
    expect(layered.datedLogSpaceIds).toEqual(['proj:enso']);

    const edgeKinds = layered.edges.map((e) => e.kind).sort();
    expect(edgeKinds).toEqual(['governance', 'supersedes', 'wiki']);
  });

  it('渲染三层结构视图并展示存量流水账一键归并按钮与废弃降权库', () => {
    const html = renderToStaticMarkup(
      createElement(MemoryLayeredMap, {
        docs: SAMPLE_DOCS,
        groupBy: 'folder',
        filterCategory: 'all',
        onConsolidateDatedLogs: () => {},
        onOpenDoc: () => {},
        onSearchKeyword: () => {},
      })
    );

    expect(html).toContain('架构与系统');
    expect(html).toContain('架构与决策');
    expect(html).toContain('踩坑与经验');
    expect(html).toContain('横向治理与常驻规范（2 张）');
    expect(html).toContain('废弃降权库（1 张 · 0.25× 降权并指向替代活笔记）');
    expect(html).toContain('流水账');
    expect(html).toContain('检测到 1 篇历史按日期命名的流水账笔记');
    expect(html).toContain('AI 自动归并流水账');
  });
});
