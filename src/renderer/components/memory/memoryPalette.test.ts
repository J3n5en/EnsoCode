import { describe, expect, it } from 'vitest';
import { buildMemoryCosmosGraph, buildMemoryFileTree } from './memoryGraphLayout';
import {
  aggregateTopKeywords,
  buildConstellationGraph,
  buildDailyPulse,
  type SpaceDocSummary,
} from './memoryPalette';

const SAMPLE_DOCS: SpaceDocSummary[] = [
  {
    id: 'proj:enso/decisions/storage.md',
    spaceId: 'proj:enso',
    spaceLabel: 'EnsoCode',
    relPath: 'decisions/storage.md',
    category: 'decisions',
    title: 'Markdown 权威源',
    abstract: '本地 Markdown + FTS5 替代向量',
    keywords: ['Markdown', 'FTS5', 'SQLite'],
    source: 'user_stated',
    createdAt: '2026-11-28T08:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
    usageCount: 9,
    derivedFrom: ['sess-alpha'],
  },
  {
    id: 'proj:enso/experiences/fts-cjk.md',
    spaceId: 'proj:enso',
    spaceLabel: 'EnsoCode',
    relPath: 'experiences/fts-cjk.md',
    category: 'experiences',
    title: '中文 FTS5 分词经验',
    abstract: '2/3-gram 预分词解决中文检索',
    keywords: ['FTS5', 'CJK', '分词'],
    source: 'observed',
    createdAt: '2026-11-29T09:00:00.000Z',
    updatedAt: '2026-11-29T12:00:00.000Z',
    usageCount: 4,
    derivedFrom: ['sess-beta'],
  },
  {
    id: 'proj:enso/preferences/workflow.md',
    spaceId: 'proj:enso',
    spaceLabel: 'EnsoCode',
    relPath: 'preferences/workflow.md',
    category: 'preferences',
    title: '开发与测试习惯',
    abstract: '默认跑 pnpm test:changed',
    keywords: ['pnpm', '测试'],
    source: 'observed',
    createdAt: '2026-11-29T09:30:00.000Z',
    updatedAt: '2026-11-29T15:00:00.000Z',
    usageCount: 2,
    derivedFrom: ['sess-alpha'],
  },
];

describe('Memory Studio pure layout & analytics helpers', () => {
  it('buildConstellationGraph 生成中心恒星、分类枢纽、星辰节点与关键词/同源会话共鸣边', () => {
    const graph = buildConstellationGraph(SAMPLE_DOCS, 'EnsoCode');
    expect(graph.nodes.find((n) => n.kind === 'core')?.label).toBe('EnsoCode');
    expect(graph.nodes.filter((n) => n.kind === 'doc')).toHaveLength(3);

    const kwEdge = graph.edges.find((e) => e.kind === 'keyword' && e.label === 'FTS5');
    expect(kwEdge).toBeTruthy();

    const lineageEdge = graph.edges.find((e) => e.kind === 'lineage');
    expect(lineageEdge).toBeTruthy();

    const onlyDecisions = buildConstellationGraph(SAMPLE_DOCS, 'EnsoCode', {
      filterCategory: 'decisions',
    });
    expect(onlyDecisions.nodes.filter((n) => n.kind === 'doc')).toHaveLength(1);
  });

  it('buildDailyPulse 与 aggregateTopKeywords 准确聚合 14 天趋势与高频关键词', () => {
    const pulse = buildDailyPulse(SAMPLE_DOCS, 14, new Date('2026-11-30T00:00:00.000Z'));
    expect(pulse).toHaveLength(14);
    const nov29 = pulse.find((p) => p.dateKey === '2026-11-29');
    expect(nov29?.count).toBe(3);

    const kws = aggregateTopKeywords(SAMPLE_DOCS, 5);
    expect(kws[0].keyword).toBe('FTS5');
    expect(kws[0].count).toBe(2);
  });

  it('buildMemoryCosmosGraph 去人工枢纽、生成有机簇元数据与概念卫星缓冲区', () => {
    const clustered = buildMemoryCosmosGraph(SAMPLE_DOCS, {
      mode: 'clustered',
      showConceptSatellites: true,
    });
    // 零人工假枢纽节点，全部是真实记忆主星 + 概念卫星，簇元数据独立给质心浮标使用
    expect(clustered.clusters).toHaveLength(3);
    expect(clustered.nodes.filter((n) => n.kind === 'doc')).toHaveLength(3);
    expect(clustered.nodes.filter((n) => n.kind === 'keyword').length).toBeGreaterThan(0);
    expect(clustered.pointPositions).toHaveLength(clustered.nodes.length * 2);
    expect(clustered.pointColors).toHaveLength(clustered.nodes.length * 4);
    expect(clustered.pointSizes).toHaveLength(clustered.nodes.length);
    expect(clustered.linkIndices).toHaveLength(clustered.links.length * 2);
    expect(clustered.linkColors).toHaveLength(clustered.links.length * 4);

    // 高频文档（usageCount=9）星点尺寸应大于低频文档（usageCount=2）
    const hot = clustered.nodes.find((n) => n.id === 'proj:enso/decisions/storage.md')!;
    const cold = clustered.nodes.find((n) => n.id === 'proj:enso/preferences/workflow.md')!;
    expect(hot.size).toBeGreaterThan(cold.size);

    // 共享关键词 FTS5 成为桥接两篇主星的概念卫星
    const ftsSatellite = clustered.nodes.find((n) => n.id === 'kw:fts5')!;
    expect(ftsSatellite.kind).toBe('keyword');
    expect(ftsSatellite.count).toBe(2);

    // 自由星云模式关闭概念卫星时，仅保留主星与直连语义丝线
    const nebula = buildMemoryCosmosGraph(SAMPLE_DOCS, {
      mode: 'nebula',
      showResonance: true,
      showConceptSatellites: false,
    });
    expect(nebula.nodes).toHaveLength(3);
    const hotNebula = nebula.nodes.find((n) => n.id === 'proj:enso/decisions/storage.md')!;
    const ftsNebula = nebula.nodes.find((n) => n.id === 'proj:enso/experiences/fts-cjk.md')!;
    expect(nebula.neighborPointIndices.get(hotNebula.index)).toContain(ftsNebula.index);
  });

  it('buildMemoryFileTree 按真实多级路径构建树状结构且根目录文件置顶', () => {
    const tree = buildMemoryFileTree([
      ...SAMPLE_DOCS,
      {
        ...SAMPLE_DOCS[0],
        id: 'proj:enso/profile.md',
        relPath: 'profile.md',
        category: 'profile',
        title: '画像与规则',
      },
      {
        ...SAMPLE_DOCS[0],
        id: 'proj:enso/infra/k8s/ingress.md',
        relPath: 'infra/k8s/ingress.md',
        category: 'context',
        title: 'Ingress 路由',
      },
    ]);
    // 根目录 profile.md 排在文件夹之前
    expect(tree[0].kind).toBe('file');
    expect(tree[0].name).toBe('profile.md');
    const infra = tree.find((n) => n.kind === 'dir' && n.name === 'infra');
    expect(infra?.docCount).toBe(1);
    expect(infra?.children?.[0].name).toBe('k8s');
    expect(infra?.children?.[0].children?.[0].name).toBe('ingress.md');
  });

  it('buildMemoryCosmosGraph 为自由语义目录生成独立星团并建立 [[Wiki]] 互链', () => {
    const wikiDocs: SpaceDocSummary[] = [
      {
        ...SAMPLE_DOCS[0],
        links: ['release/notarization.md'],
      },
      {
        id: 'proj:enso/release/notarization.md',
        spaceId: 'proj:enso',
        spaceLabel: 'EnsoCode',
        relPath: 'release/notarization.md',
        category: 'context',
        title: 'macOS 公证流程',
        abstract: 'Developer ID 公证步骤',
        keywords: ['notarization', '公证'],
        links: [],
        source: 'user_stated',
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T10:00:00.000Z',
        usageCount: 3,
        derivedFrom: [],
      },
    ];
    const graph = buildMemoryCosmosGraph(wikiDocs, { mode: 'clustered' });
    expect(graph.clusters.find((c) => c.key === 'dir:release')).toBeTruthy();
    expect(graph.wikiLinkCount).toBe(1);
    const wikiLink = graph.links.find((l) => l.relationKind === 'wikilink');
    expect(wikiLink).toBeTruthy();
    expect(wikiLink?.sourceId).toBe('proj:enso/decisions/storage.md');
    expect(wikiLink?.targetId).toBe('proj:enso/release/notarization.md');
  });
});
