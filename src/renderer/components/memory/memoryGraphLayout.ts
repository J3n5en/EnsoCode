import {
  isDatedLogMemoryPath,
  type MemoryV2Category,
  type MemoryV2SpaceSummary,
  normalizeMemoryRelPath,
  topFolderFromRelPath,
} from '@shared/memory/v2';
import { CATEGORY_ORDER, CATEGORY_THEME, type SpaceDocSummary } from './memoryPalette';

export interface MemoryFileTreeNode {
  kind: 'dir' | 'file';
  name: string;
  /** 经典目录的中文友好提示（如 decisions -> 架构与决策） */
  hint?: string;
  path: string;
  docCount: number;
  children?: MemoryFileTreeNode[];
  doc?: MemoryV2SpaceSummary['docs'][number];
}

const CLASSIC_DIR_HINTS: Record<string, string> = {
  preferences: '偏好与习惯',
  decisions: '架构与决策',
  experiences: '踩坑与经验',
};

/** 将空间内所有 Markdown 文档按真实相对路径（支持 1-3 级语义目录）构建成可折叠文件树 */
export function buildMemoryFileTree(
  docs: readonly MemoryV2SpaceSummary['docs'][number][]
): MemoryFileTreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: MemoryFileTreeNode[];
  }
  const root: MutableDir = { name: '', path: '', dirs: new Map(), files: [] };

  for (const doc of docs) {
    const segs = doc.relPath.split('/').filter(Boolean);
    if (segs.length === 0) continue;
    let cursor = root;
    for (let i = 0; i < segs.length - 1; i++) {
      const seg = segs[i];
      const nextPath = cursor.path ? `${cursor.path}/${seg}` : seg;
      let child = cursor.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: nextPath, dirs: new Map(), files: [] };
        cursor.dirs.set(seg, child);
      }
      cursor = child;
    }
    cursor.files.push({
      kind: 'file',
      name: segs[segs.length - 1],
      path: doc.relPath,
      docCount: 1,
      doc,
    });
  }

  const finalize = (dir: MutableDir, depth: number): MemoryFileTreeNode[] => {
    const dirNodes: MemoryFileTreeNode[] = [...dir.dirs.values()]
      .map((sub) => {
        const children = finalize(sub, depth + 1);
        const docCount = children.reduce((sum, c) => sum + c.docCount, 0);
        return {
          kind: 'dir' as const,
          name: sub.name,
          hint: depth === 0 ? CLASSIC_DIR_HINTS[sub.name] : undefined,
          path: sub.path,
          docCount,
          children,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const fileNodes = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
    return depth === 0 ? [...fileNodes, ...dirNodes] : [...dirNodes, ...fileNodes];
  };

  return finalize(root, 0);
}

export type GraphLayoutMode = 'clustered' | 'nebula';
export type ConstellationViewMode = 'layered' | GraphLayoutMode;

export interface MemoryLayeredColumn {
  key: string;
  label: string;
  docs: SpaceDocSummary[];
}

export interface MemoryLayeredEdge {
  key: string;
  sourceId: string;
  targetId: string;
  kind: 'wiki' | 'governance' | 'supersedes';
}

export interface MemoryLayeredMapData {
  domainColumns: MemoryLayeredColumn[];
  governanceDocs: SpaceDocSummary[];
  deprecatedDocs: SpaceDocSummary[];
  edges: MemoryLayeredEdge[];
  neighborsById: Map<string, Set<string>>;
  datedLogCount: number;
  datedLogSpaceIds: string[];
}

const DOMAIN_FOLDER_ORDER: readonly string[] = [
  'architecture',
  'decisions',
  'experiences',
  'release',
  'infra',
  'context',
];

const DOMAIN_FOLDER_LABELS: Record<string, string> = {
  architecture: '架构与系统',
  decisions: '架构与决策',
  experiences: '踩坑与经验',
  release: '发布与交付',
  infra: '基础设施',
  context: '背景与总览',
};

/**
 * 构建三层结构分层图数据（核心主题域分列 + 横向治理与常驻规范 + 废弃降权库），
 * 让零出链的记忆也能按清晰领域结构一目了然，并保留显式 Wiki / 替代连线。
 */
export function buildMemoryLayeredMap(
  docs: readonly SpaceDocSummary[],
  opts: {
    groupBy?: 'folder' | 'space';
    filterCategory?: MemoryV2Category | 'all';
  } = {}
): MemoryLayeredMapData {
  const groupBy = opts.groupBy ?? 'folder';
  const filterCat = opts.filterCategory ?? 'all';
  const filtered =
    filterCat === 'all' ? [...docs] : docs.filter((doc) => doc.category === filterCat);

  const deprecatedDocs: SpaceDocSummary[] = [];
  const governanceDocs: SpaceDocSummary[] = [];
  const domainDocs: SpaceDocSummary[] = [];
  const governanceIds = new Set<string>();
  let datedLogCount = 0;
  const datedLogSpaceSet = new Set<string>();

  for (const doc of filtered) {
    if (doc.status === 'deprecated') {
      deprecatedDocs.push(doc);
      continue;
    }
    if (isDatedLogMemoryPath(doc.relPath)) {
      datedLogCount += 1;
      datedLogSpaceSet.add(doc.spaceId);
    }
    if (
      doc.category === 'profile' ||
      doc.category === 'preferences' ||
      doc.relPath === 'profile.md' ||
      doc.relPath.startsWith('preferences/')
    ) {
      governanceDocs.push(doc);
      governanceIds.add(doc.id);
    } else {
      domainDocs.push(doc);
    }
  }

  const sortTopicDocs = (a: SpaceDocSummary, b: SpaceDocSummary) => {
    const aDated = isDatedLogMemoryPath(a.relPath) ? 1 : 0;
    const bDated = isDatedLogMemoryPath(b.relPath) ? 1 : 0;
    if (aDated !== bDated) return aDated - bDated;
    if (b.usageCount !== a.usageCount) return b.usageCount - a.usageCount;
    return a.title.localeCompare(b.title);
  };

  governanceDocs.sort((a, b) => {
    if (a.relPath === 'profile.md' && b.relPath !== 'profile.md') return -1;
    if (b.relPath === 'profile.md' && a.relPath !== 'profile.md') return 1;
    return sortTopicDocs(a, b);
  });
  deprecatedDocs.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : -1));

  const columnMap = new Map<string, MemoryLayeredColumn>();
  for (const doc of domainDocs) {
    const key = groupBy === 'space' ? doc.spaceId : topFolderFromRelPath(doc.relPath) || 'context';
    const label = groupBy === 'space' ? doc.spaceLabel : (DOMAIN_FOLDER_LABELS[key] ?? key);
    let col = columnMap.get(key);
    if (!col) {
      col = { key, label, docs: [] };
      columnMap.set(key, col);
    }
    col.docs.push(doc);
  }

  for (const col of columnMap.values()) {
    col.docs.sort(sortTopicDocs);
  }

  const domainColumns = [...columnMap.values()].sort((a, b) => {
    if (groupBy === 'space') {
      if (a.key === 'global') return -1;
      if (b.key === 'global') return 1;
      return b.docs.length - a.docs.length || a.label.localeCompare(b.label);
    }
    const ai = DOMAIN_FOLDER_ORDER.indexOf(a.key);
    const bi = DOMAIN_FOLDER_ORDER.indexOf(b.key);
    if (ai >= 0 && bi >= 0) return ai - bi;
    if (ai >= 0) return -1;
    if (bi >= 0) return 1;
    return b.docs.length - a.docs.length || a.label.localeCompare(b.label);
  });

  // 构建同空间显式关系边（[[Wiki]] 互链 + superseded_by 替代边）
  const docBySpaceRel = new Map<string, SpaceDocSummary>();
  for (const doc of filtered) {
    docBySpaceRel.set(`${doc.spaceId}/${doc.relPath}`, doc);
  }

  const edges: MemoryLayeredEdge[] = [];
  const seenUndirected = new Set<string>();
  const neighborsById = new Map<string, Set<string>>();
  const addNeighbor = (a: string, b: string) => {
    let sa = neighborsById.get(a);
    if (!sa) {
      sa = new Set<string>();
      neighborsById.set(a, sa);
    }
    sa.add(b);
    let sb = neighborsById.get(b);
    if (!sb) {
      sb = new Set<string>();
      neighborsById.set(b, sb);
    }
    sb.add(a);
  };

  for (const doc of filtered) {
    if (doc.status === 'deprecated' && doc.supersededBy) {
      const supRel = normalizeMemoryRelPath(doc.supersededBy);
      const target = supRel ? docBySpaceRel.get(`${doc.spaceId}/${supRel}`) : undefined;
      if (target && target.id !== doc.id) {
        edges.push({
          key: `sup:${doc.id}->${target.id}`,
          sourceId: doc.id,
          targetId: target.id,
          kind: 'supersedes',
        });
        addNeighbor(doc.id, target.id);
      }
    }

    for (const rawTarget of doc.links ?? []) {
      const targetRel = normalizeMemoryRelPath(rawTarget);
      if (!targetRel || targetRel === doc.relPath) continue;
      const target = docBySpaceRel.get(`${doc.spaceId}/${targetRel}`);
      if (!target || target.id === doc.id) continue;
      const pairKey = doc.id < target.id ? `${doc.id}|${target.id}` : `${target.id}|${doc.id}`;
      if (seenUndirected.has(pairKey)) continue;
      seenUndirected.add(pairKey);
      const isGov = governanceIds.has(doc.id) || governanceIds.has(target.id);
      edges.push({
        key: `link:${pairKey}`,
        sourceId: doc.id,
        targetId: target.id,
        kind: isGov ? 'governance' : 'wiki',
      });
      addNeighbor(doc.id, target.id);
    }
  }

  return {
    domainColumns,
    governanceDocs,
    deprecatedDocs,
    edges,
    neighborsById,
    datedLogCount,
    datedLogSpaceIds: [...datedLogSpaceSet],
  };
}
export type CosmosRelationKind = 'wikilink' | 'lineage' | 'keyword' | 'concept';

export const COSMOS_SPACE_SIZE = 4096;

export interface MemoryCosmosCluster {
  index: number;
  key: string;
  label: string;
  category: MemoryV2Category;
  color: string;
  memberPointIndices: number[];
  docCount: number;
}

export interface MemoryCosmosNode {
  index: number;
  id: string;
  kind: 'doc' | 'keyword';
  label: string;
  category: MemoryV2Category;
  clusterIndex: number;
  color: string;
  /** 屏幕恒定直径（px，配合 scalePointsOnZoom: false 保持 Cosmograph 精致星点比例） */
  size: number;
  degree: number;
  count?: number;
  keyword?: string;
  doc?: SpaceDocSummary;
}

export interface MemoryCosmosLink {
  index: number;
  id: string;
  sourceIndex: number;
  targetIndex: number;
  sourceId: string;
  targetId: string;
  relationKind: CosmosRelationKind;
  relationLabel?: string;
  color: string;
}

export interface BuildMemoryCosmosGraphOptions {
  mode?: GraphLayoutMode;
  /** 按目录/分类聚类（单空间）或按空间聚类（全空间联视） */
  clusterBy?: 'folder' | 'space';
  filterCategory?: MemoryV2Category | 'all';
  showResonance?: boolean;
  /** 是否把高频关键词/概念实体展开成环绕主星的卫星星点 */
  showConceptSatellites?: boolean;
  maxDocs?: number;
}

export interface MemoryCosmosGraphData {
  nodes: MemoryCosmosNode[];
  links: MemoryCosmosLink[];
  /** 有机星团元信息（无人工枢纽假节点，仅用于 GPU 集群力场 + 质心簇浮标） */
  clusters: MemoryCosmosCluster[];
  /** Float32Array 供 @cosmos.gl/graph GPU 直传 */
  pointPositions: Float32Array;
  pointColors: Float32Array;
  pointSizes: Float32Array;
  pointClusters: (number | undefined)[];
  clusterPositions: (number | undefined)[];
  linkIndices: Float32Array;
  linkColors: Float32Array;
  linkWidths: Float32Array;
  /** 0 = Solid, 1 = Dashed, 2 = Dotted */
  linkStyles: Float32Array;
  linkStrengths: Float32Array;
  /** 带细外环的权威记忆 */
  outlinedPointIndices: number[];
  resonanceCount: number;
  wikiLinkCount: number;
  conceptCount: number;
  /** 点下标 -> 一跳相邻点下标列表（含自身） */
  neighborPointIndices: Map<number, number[]>;
  /** 点下标 -> 相连边下标列表 */
  incidentLinkIndices: Map<number, number[]>;
}

/** 瑞士编辑色系（零紫色）：钴蓝 / 苍青 / 翠绿 / 暖琥珀 / 赤陶 / 天青 */
const CLUSTER_PALETTE = ['#2563eb', '#0d9488', '#059669', '#d97706', '#ea580c', '#0284c7'] as const;

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function colorForKey(key: string): string {
  return CLUSTER_PALETTE[hashString(key) % CLUSTER_PALETTE.length];
}

export function hexToRgba01(hex: string, alpha = 1): [number, number, number, number] {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return [0.4, 0.5, 0.6, alpha];
  return [
    Number.parseInt(clean.slice(0, 2), 16) / 255,
    Number.parseInt(clean.slice(2, 4), 16) / 255,
    Number.parseInt(clean.slice(4, 6), 16) / 255,
    alpha,
  ];
}

/**
 * 同簇微色差（宝石层次）：在主色周围做 ±12% 的确定性亮度偏移，
 * 让同簇星点聚在一起有细腻的视觉纵深感，而不是完全相同的纯色圆点。
 */
function jitterToneHex(hex: string, seed: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  // 映射到 [-0.14, +0.16]
  const t = ((hashString(seed) % 1000) / 1000) * 0.3 - 0.14;
  const shift = (c: number) =>
    Math.max(0, Math.min(255, Math.round(t >= 0 ? c + (255 - c) * t : c * (1 + t))));
  const toHex = (c: number) => shift(c).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

interface ClusterBucket {
  key: string;
  category: MemoryV2Category;
  label: string;
  hex: string;
  docs: SpaceDocSummary[];
}

function groupDocsIntoClusters(
  filtered: SpaceDocSummary[],
  clusterBy: 'folder' | 'space'
): ClusterBucket[] {
  const byKey = new Map<string, ClusterBucket>();
  for (const doc of filtered) {
    if (clusterBy === 'space') {
      const key = `sp:${doc.spaceId}`;
      const existing = byKey.get(key);
      if (existing) existing.docs.push(doc);
      else {
        byKey.set(key, {
          key,
          category: doc.category,
          label: doc.spaceLabel || doc.spaceId,
          hex: doc.spaceId === 'global' ? '#0d9488' : colorForKey(doc.spaceId),
          docs: [doc],
        });
      }
      continue;
    }

    const folder = topFolderFromRelPath(doc.relPath);
    if (!folder || folder === 'preferences' || folder === 'decisions' || folder === 'experiences') {
      const cat = folder ? (folder as MemoryV2Category) : doc.category;
      const theme = CATEGORY_THEME[cat];
      const key = `cat:${cat}`;
      const existing = byKey.get(key);
      if (existing) existing.docs.push(doc);
      else {
        byKey.set(key, {
          key,
          category: cat,
          label: theme.label,
          hex: theme.hex,
          docs: [doc],
        });
      }
      continue;
    }

    const key = `dir:${folder}`;
    const existing = byKey.get(key);
    if (existing) existing.docs.push(doc);
    else {
      byKey.set(key, {
        key,
        category: doc.category,
        label: `${folder}/`,
        hex: colorForKey(folder),
        docs: [doc],
      });
    }
  }

  if (clusterBy === 'space') {
    return [...byKey.values()].sort((a, b) => {
      if (a.key === 'sp:global') return -1;
      if (b.key === 'sp:global') return 1;
      return b.docs.length - a.docs.length || a.label.localeCompare(b.label);
    });
  }

  const classicOrder = new Map(CATEGORY_ORDER.map((c, idx) => [`cat:${c}`, idx]));
  return [...byKey.values()].sort((a, b) => {
    const ai = classicOrder.get(a.key);
    const bi = classicOrder.get(b.key);
    if (ai !== undefined && bi !== undefined) return ai - bi;
    if (ai !== undefined) return -1;
    if (bi !== undefined) return 1;
    return a.label.localeCompare(b.label);
  });
}

/**
 * Cosmograph 风格 GPU 星图缓冲区构建器：
 * - 零人工“目录假节点”与生硬放射线：同类记忆直接靠 GPU 集群力场自然聚簇，每团仅在质心展示簇标签；
 * - 同簇微色差宝石质感 + 极克制低透明度弧形丝线 + 可选语义概念卫星桥接；
 * - 支持单空间（按目录聚类）与全部空间联视（按空间聚类，展示跨项目知识关联）。
 */
export function buildMemoryCosmosGraph(
  docs: readonly SpaceDocSummary[],
  opts: BuildMemoryCosmosGraphOptions = {}
): MemoryCosmosGraphData {
  const mode: GraphLayoutMode = opts.mode ?? 'clustered';
  const clusterBy = opts.clusterBy ?? 'folder';
  const filterCat = opts.filterCategory ?? 'all';
  const showResonance = opts.showResonance ?? true;
  const showConceptSatellites = opts.showConceptSatellites ?? true;
  const maxDocs = opts.maxDocs ?? 240;

  const filtered = (
    filterCat === 'all' ? docs : docs.filter((d) => d.category === filterCat)
  ).slice(0, maxDocs);

  const neighborPointIndices = new Map<number, number[]>();
  const incidentLinkIndices = new Map<number, number[]>();

  if (filtered.length === 0) {
    return {
      nodes: [],
      links: [],
      clusters: [],
      pointPositions: new Float32Array(0),
      pointColors: new Float32Array(0),
      pointSizes: new Float32Array(0),
      pointClusters: [],
      clusterPositions: [],
      linkIndices: new Float32Array(0),
      linkColors: new Float32Array(0),
      linkWidths: new Float32Array(0),
      linkStyles: new Float32Array(0),
      linkStrengths: new Float32Array(0),
      outlinedPointIndices: [],
      resonanceCount: 0,
      wikiLinkCount: 0,
      conceptCount: 0,
      neighborPointIndices,
      incidentLinkIndices,
    };
  }

  const buckets = groupDocsIntoClusters(filtered, clusterBy);
  const center = COSMOS_SPACE_SIZE / 2;
  const clusterCount = buckets.length;
  const isSmallGraph = filtered.length <= 18;
  // 按规模动态收紧簇间轨道：小图让各簇紧密呼应而非散落画布四角，fitView 后主体饱满可读
  const clusterRadius =
    clusterCount <= 1
      ? 0
      : isSmallGraph
        ? Math.min(135, 52 + clusterCount * 14 + Math.sqrt(filtered.length) * 6)
        : Math.min(360, 105 + clusterCount * 30 + Math.sqrt(filtered.length) * 14);

  const clusterPositions: (number | undefined)[] = [];
  const clusters: MemoryCosmosCluster[] = [];
  const bucketCoords = new Map<string, { cx: number; cy: number; clusterIndex: number }>();

  buckets.forEach((b, idx) => {
    // 2 个簇时左右水平展开（贴合宽屏画布），多簇按略扁椭圆排布充分利用水平空间
    const angle =
      clusterCount === 2
        ? idx * Math.PI
        : (idx / Math.max(1, clusterCount)) * Math.PI * 2 - Math.PI / 2;
    const rx = clusterRadius * (clusterCount === 2 ? 1.15 : 1.18);
    const ry = clusterRadius * (clusterCount === 2 ? 0.5 : 0.86);
    const cx = center + Math.cos(angle) * rx;
    const cy = center + Math.sin(angle) * ry;
    clusterPositions.push(cx, cy);
    bucketCoords.set(b.key, { cx, cy, clusterIndex: idx });
    clusters.push({
      index: idx,
      key: b.key,
      label: b.label,
      category: b.category,
      color: b.hex,
      memberPointIndices: [],
      docCount: b.docs.length,
    });
  });

  interface RawLink {
    id: string;
    sourceId: string;
    targetId: string;
    relationKind: CosmosRelationKind;
    relationLabel?: string;
    color: string;
    alpha: number;
    width: number;
    style: number;
    strength: number;
  }

  // 1. 收集语义边（[[Wiki]] 互链 > 同源会话 > 共享关键词）——低透明克制背景丝线
  const edgeKeys = new Set<string>();
  const rawResonanceLinks: RawLink[] = [];
  const degreeById = new Map<string, number>();
  const bumpDegree = (id: string) => degreeById.set(id, (degreeById.get(id) ?? 0) + 1);
  const MAX_RESONANCE = 200;
  let wikiLinkCount = 0;

  const docByRelPath = new Map(filtered.map((d) => [`${d.spaceId}/${d.relPath}`, d]));
  for (const src of filtered) {
    if (rawResonanceLinks.length >= MAX_RESONANCE) break;
    for (const targetRel of src.links ?? []) {
      const dst = docByRelPath.get(`${src.spaceId}/${targetRel}`);
      if (!dst || dst.id === src.id) continue;
      const key = `wiki:${src.id}->${dst.id}`;
      if (edgeKeys.has(key)) continue;
      edgeKeys.add(key);
      edgeKeys.add(`${src.id}<->${dst.id}`);
      edgeKeys.add(`${dst.id}<->${src.id}`);
      bumpDegree(src.id);
      bumpDegree(dst.id);
      wikiLinkCount += 1;
      rawResonanceLinks.push({
        id: key,
        sourceId: src.id,
        targetId: dst.id,
        relationKind: 'wikilink',
        relationLabel: 'Wiki 互链',
        color: '#059669',
        alpha: 0.48,
        width: 1.5,
        style: 0,
        strength: 1.4,
      });
    }
  }

  for (let i = 0; i < filtered.length && rawResonanceLinks.length < MAX_RESONANCE; i++) {
    const a = filtered[i];
    const aKws = new Set((a.keywords ?? []).map((k) => k.toLowerCase()));
    const aSrc = new Set(a.derivedFrom ?? []);

    for (let j = i + 1; j < filtered.length && rawResonanceLinks.length < MAX_RESONANCE; j++) {
      const b = filtered[j];
      const key = `${a.id}<->${b.id}`;
      if (edgeKeys.has(key)) continue;

      const sharedSession = (b.derivedFrom ?? []).find((s) => aSrc.has(s));
      if (sharedSession) {
        edgeKeys.add(key);
        bumpDegree(a.id);
        bumpDegree(b.id);
        rawResonanceLinks.push({
          id: `lin:${key}`,
          sourceId: a.id,
          targetId: b.id,
          relationKind: 'lineage',
          relationLabel: `同源 ${sharedSession.slice(0, 6)}`,
          color: '#2563eb',
          alpha: 0.28,
          width: 1.0,
          style: 0,
          strength: 0.9,
        });
        continue;
      }

      if (!showConceptSatellites) {
        const sharedKw = (b.keywords ?? []).find((k) => aKws.has(k.toLowerCase()));
        if (sharedKw) {
          edgeKeys.add(key);
          bumpDegree(a.id);
          bumpDegree(b.id);
          rawResonanceLinks.push({
            id: `kw:${key}`,
            sourceId: a.id,
            targetId: b.id,
            relationKind: 'keyword',
            relationLabel: `#${sharedKw}`,
            color: '#d97706',
            alpha: 0.24,
            width: 0.9,
            style: 1,
            strength: 0.6,
          });
        }
      }
    }
  }

  // 2. 构建记忆主星节点（零人工枢纽节点！同簇微色差，彼此紧挨成有机星团）
  const nodes: MemoryCosmosNode[] = [];
  const indexById = new Map<string, number>();
  const rawPositions: number[] = [];
  const rawColors: number[] = [];
  const rawSizes: number[] = [];
  const pointClusters: (number | undefined)[] = [];
  const outlinedPointIndices: number[] = [];

  const GOLDEN_ANGLE = 2.399963229728653;
  const docAnchorPos = new Map<string, { x: number; y: number; clusterIndex: number }>();

  for (const b of buckets) {
    const meta = bucketCoords.get(b.key)!;
    const clusterObj = clusters[meta.clusterIndex];

    b.docs.forEach((doc, localIdx) => {
      const idx = nodes.length;
      indexById.set(doc.id, idx);
      clusterObj.memberPointIndices.push(idx);

      const deg = degreeById.get(doc.id) ?? 0;
      const size = Number(
        Math.min(13.5, 6.4 + Math.log1p(doc.usageCount) * 1.7 + Math.min(5, deg) * 0.75).toFixed(2)
      );
      const h = hashString(doc.id);
      const theta = localIdx * GOLDEN_ANGLE + ((h % 360) * Math.PI) / 1800;
      const spread =
        mode === 'clustered'
          ? isSmallGraph
            ? 28 + Math.sqrt(localIdx + 1) * 26
            : 22 + Math.sqrt(localIdx + 1) * 28
          : 52 + Math.sqrt(idx + 1) * 44;
      const baseX = mode === 'clustered' ? meta.cx : center;
      const baseY = mode === 'clustered' ? meta.cy : center;
      const px = baseX + Math.cos(theta) * spread;
      const py = baseY + Math.sin(theta) * spread;
      const tonedHex = jitterToneHex(b.hex, doc.id);

      docAnchorPos.set(doc.id, { x: px, y: py, clusterIndex: meta.clusterIndex });
      nodes.push({
        index: idx,
        id: doc.id,
        kind: 'doc',
        label: doc.title,
        category: doc.category,
        clusterIndex: meta.clusterIndex,
        color: tonedHex,
        size,
        degree: deg,
        doc,
      });
      rawPositions.push(px, py);
      rawColors.push(...hexToRgba01(tonedHex, 0.96));
      rawSizes.push(size);
      pointClusters.push(mode === 'clustered' ? meta.clusterIndex : undefined);
      if (doc.source === 'user_stated') {
        outlinedPointIndices.push(idx);
      }
    });
  }

  // 3. 语义概念卫星星点（环绕主星的细腻小星点，共享概念自动拉起星团桥梁）
  const rawConceptLinks: RawLink[] = [];
  let conceptCount = 0;

  if (showConceptSatellites && showResonance) {
    const kwBuckets = new Map<
      string,
      { label: string; docIds: string[]; primaryCat: MemoryV2Category }
    >();
    const maxKwPerDoc = filtered.length <= 20 ? 5 : filtered.length <= 50 ? 3 : 2;
    for (const doc of filtered) {
      for (const rawKw of (doc.keywords ?? []).slice(0, maxKwPerDoc)) {
        const clean = rawKw.trim();
        if (clean.length < 2) continue;
        const norm = clean.toLowerCase();
        const existing = kwBuckets.get(norm);
        if (existing) {
          if (!existing.docIds.includes(doc.id)) existing.docIds.push(doc.id);
        } else {
          kwBuckets.set(norm, {
            label: clean,
            docIds: [doc.id],
            primaryCat: doc.category,
          });
        }
      }
    }

    const sortedKws = [...kwBuckets.entries()]
      .sort(
        (a, b) => b[1].docIds.length - a[1].docIds.length || a[1].label.localeCompare(b[1].label)
      )
      .slice(0, 72);

    sortedKws.forEach(([norm, info], kwIdx) => {
      const isBridge = info.docIds.length >= 2;
      const kwId = `kw:${norm}`;
      const idx = nodes.length;
      indexById.set(kwId, idx);
      conceptCount += 1;

      let ax = 0;
      let ay = 0;
      let firstCluster = 0;
      for (const did of info.docIds) {
        const p = docAnchorPos.get(did);
        if (p) {
          ax += p.x;
          ay += p.y;
          firstCluster = p.clusterIndex;
        }
      }
      ax /= Math.max(1, info.docIds.length);
      ay /= Math.max(1, info.docIds.length);
      const orbitTheta = kwIdx * GOLDEN_ANGLE;
      const orbitDist = isSmallGraph
        ? isBridge
          ? 34
          : 44 + (kwIdx % 3) * 14
        : isBridge
          ? 22
          : 34 + (kwIdx % 3) * 12;
      const px = ax + Math.cos(orbitTheta) * orbitDist;
      const py = ay + Math.sin(orbitTheta) * orbitDist;

      const baseColor = isBridge ? '#d97706' : (clusters[firstCluster]?.color ?? '#0891b2');
      const tonedColor = jitterToneHex(baseColor, kwId);
      const size = isBridge ? Math.min(6.4, 4.0 + info.docIds.length * 0.65) : 3.1;

      nodes.push({
        index: idx,
        id: kwId,
        kind: 'keyword',
        label: `#${info.label}`,
        keyword: info.label,
        category: info.primaryCat,
        clusterIndex: firstCluster,
        color: tonedColor,
        size,
        degree: info.docIds.length,
        count: info.docIds.length,
      });
      rawPositions.push(px, py);
      rawColors.push(...hexToRgba01(tonedColor, isBridge ? 0.9 : 0.56));
      rawSizes.push(size);
      pointClusters.push(mode === 'clustered' && !isBridge ? firstCluster : undefined);

      for (const did of info.docIds) {
        rawConceptLinks.push({
          id: `c:${did}->${kwId}`,
          sourceId: did,
          targetId: kwId,
          relationKind: 'concept',
          relationLabel: `#${info.label}`,
          color: tonedColor,
          alpha: isBridge ? 0.34 : 0.16,
          width: isBridge ? 1.05 : 0.65,
          style: isBridge ? 0 : 1,
          strength: isBridge ? 0.95 : 0.65,
        });
      }
    });
  }

  // 4. 拼装全部连线 TypedArrays 与一跳高亮索引表
  const chosenRawLinks = [
    ...(showResonance ? rawResonanceLinks : []),
    ...(showResonance && showConceptSatellites ? rawConceptLinks : []),
  ];

  const links: MemoryCosmosLink[] = [];
  const rawLinkIndices: number[] = [];
  const rawLinkColors: number[] = [];
  const rawLinkWidths: number[] = [];
  const rawLinkStyles: number[] = [];
  const rawLinkStrengths: number[] = [];

  const neighborSets = new Map<number, Set<number>>();
  const incidentSets = new Map<number, Set<number>>();
  for (let i = 0; i < nodes.length; i++) {
    neighborSets.set(i, new Set([i]));
    incidentSets.set(i, new Set());
  }

  for (const rl of chosenRawLinks) {
    const sIdx = indexById.get(rl.sourceId);
    const tIdx = indexById.get(rl.targetId);
    if (sIdx === undefined || tIdx === undefined) continue;
    const linkIndex = links.length;
    links.push({
      index: linkIndex,
      id: rl.id,
      sourceIndex: sIdx,
      targetIndex: tIdx,
      sourceId: rl.sourceId,
      targetId: rl.targetId,
      relationKind: rl.relationKind,
      relationLabel: rl.relationLabel,
      color: rl.color,
    });
    rawLinkIndices.push(sIdx, tIdx);
    rawLinkColors.push(...hexToRgba01(rl.color, rl.alpha));
    rawLinkWidths.push(rl.width);
    rawLinkStyles.push(rl.style);
    rawLinkStrengths.push(rl.strength);

    neighborSets.get(sIdx)!.add(tIdx);
    neighborSets.get(tIdx)!.add(sIdx);
    incidentSets.get(sIdx)!.add(linkIndex);
    incidentSets.get(tIdx)!.add(linkIndex);
  }

  for (const [pt, set] of neighborSets) {
    neighborPointIndices.set(pt, [...set]);
  }
  for (const [pt, set] of incidentSets) {
    incidentLinkIndices.set(pt, [...set]);
  }

  return {
    nodes,
    links,
    clusters,
    pointPositions: new Float32Array(rawPositions),
    pointColors: new Float32Array(rawColors),
    pointSizes: new Float32Array(rawSizes),
    pointClusters,
    clusterPositions,
    linkIndices: new Float32Array(rawLinkIndices),
    linkColors: new Float32Array(rawLinkColors),
    linkWidths: new Float32Array(rawLinkWidths),
    linkStyles: new Float32Array(rawLinkStyles),
    linkStrengths: new Float32Array(rawLinkStrengths),
    outlinedPointIndices,
    resonanceCount: rawResonanceLinks.length + rawConceptLinks.length,
    wikiLinkCount,
    conceptCount,
    neighborPointIndices,
    incidentLinkIndices,
  };
}
