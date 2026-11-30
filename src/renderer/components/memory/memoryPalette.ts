import type { MemoryV2Category, MemoryV2Source, MemoryV2SpaceSummary } from '@shared/memory/v2';

export const CATEGORY_ORDER: readonly MemoryV2Category[] = [
  'profile',
  'preferences',
  'decisions',
  'experiences',
  'context',
];

export interface CategoryTheme {
  label: string;
  shortLabel: string;
  enLabel: string;
  /** 主色（SVG 描边、图表与点缀） */
  hex: string;
  /** Tailwind 文字色 */
  textClass: string;
  /** 柔和标签底色 + 内描边（用 ring 替代 border 遵守无套娃约束） */
  pillClass: string;
  dotClass: string;
  barClass: string;
}

/**
 * 瑞士编辑风高对比语义色板（原生适配浅/深色主题，零紫/零霓虹渐变）：
 * Cobalt / Teal / Amber / Emerald / Terracotta
 */
export const CATEGORY_THEME: Record<MemoryV2Category, CategoryTheme> = {
  profile: {
    label: '画像与常驻规则',
    shortLabel: '画像',
    enLabel: 'PROFILE',
    hex: '#2563eb',
    textClass: 'text-blue-600 dark:text-blue-400',
    pillClass: 'bg-blue-500/10 text-blue-700 dark:text-blue-300 ring-1 ring-inset ring-blue-500/25',
    dotClass: 'bg-blue-600 dark:bg-blue-400',
    barClass: 'bg-blue-600 dark:bg-blue-400',
  },
  preferences: {
    label: '偏好与习惯',
    shortLabel: '偏好',
    enLabel: 'PREFERENCES',
    hex: '#0d9488',
    textClass: 'text-teal-600 dark:text-teal-400',
    pillClass: 'bg-teal-500/10 text-teal-700 dark:text-teal-300 ring-1 ring-inset ring-teal-500/25',
    dotClass: 'bg-teal-600 dark:bg-teal-400',
    barClass: 'bg-teal-600 dark:bg-teal-400',
  },
  decisions: {
    label: '架构与决策',
    shortLabel: '决策',
    enLabel: 'DECISIONS',
    hex: '#d97706',
    textClass: 'text-amber-600 dark:text-amber-400',
    pillClass:
      'bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/25',
    dotClass: 'bg-amber-500 dark:bg-amber-400',
    barClass: 'bg-amber-500 dark:bg-amber-400',
  },
  experiences: {
    label: '踩坑与经验',
    shortLabel: '经验',
    enLabel: 'EXPERIENCES',
    hex: '#059669',
    textClass: 'text-emerald-600 dark:text-emerald-400',
    pillClass:
      'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 ring-1 ring-inset ring-emerald-500/25',
    dotClass: 'bg-emerald-600 dark:bg-emerald-400',
    barClass: 'bg-emerald-600 dark:bg-emerald-400',
  },
  context: {
    label: '背景信息',
    shortLabel: '背景',
    enLabel: 'CONTEXT',
    hex: '#ea580c',
    textClass: 'text-orange-600 dark:text-orange-400',
    pillClass:
      'bg-orange-500/10 text-orange-700 dark:text-orange-300 ring-1 ring-inset ring-orange-500/25',
    dotClass: 'bg-orange-600 dark:bg-orange-400',
    barClass: 'bg-orange-600 dark:bg-orange-400',
  },
};

export const SOURCE_META: Record<MemoryV2Source, { label: string; className: string }> = {
  user_stated: {
    label: '用户声明',
    className: 'bg-blue-500/10 text-blue-700 dark:text-blue-300 ring-1 ring-inset ring-blue-500/20',
  },
  observed: {
    label: '睡眠整理',
    className: 'bg-teal-500/10 text-teal-700 dark:text-teal-300 ring-1 ring-inset ring-teal-500/20',
  },
  inferred: {
    label: '归纳推断',
    className:
      'bg-slate-500/10 text-slate-700 dark:text-slate-300 ring-1 ring-inset ring-slate-500/20',
  },
  migrated: {
    label: 'v1 迁移',
    className:
      'bg-amber-500/10 text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/20',
  },
};

export type SpaceDocSummary = MemoryV2SpaceSummary['docs'][number] & {
  spaceId: string;
  spaceLabel: string;
};

export function flattenSpaceDocs(spaces: readonly MemoryV2SpaceSummary[]): SpaceDocSummary[] {
  const out: SpaceDocSummary[] = [];
  for (const sp of spaces) {
    for (const d of sp.docs) {
      out.push({ ...d, spaceId: sp.spaceId, spaceLabel: sp.label });
    }
  }
  return out;
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function formatCompactBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ---------------------------------------------------------------------------
// 星图拓扑布局与统计计算（纯函数，支持单测与零抖动确定性渲染）
// ---------------------------------------------------------------------------

export interface ConstellationNode {
  id: string;
  kind: 'core' | 'category' | 'doc';
  x: number;
  y: number;
  r: number;
  color: string;
  label: string;
  category?: MemoryV2Category;
  doc?: SpaceDocSummary;
}

export interface ConstellationEdge {
  id: string;
  from: string;
  to: string;
  kind: 'hierarchy' | 'keyword' | 'lineage';
  color: string;
  label?: string;
}

export interface ConstellationGraph {
  width: number;
  height: number;
  cx: number;
  cy: number;
  nodes: ConstellationNode[];
  edges: ConstellationEdge[];
}

export function buildConstellationGraph(
  docs: readonly SpaceDocSummary[],
  centerLabel: string,
  opts: { filterCategory?: MemoryV2Category | 'all'; maxDocs?: number } = {}
): ConstellationGraph {
  const width = 920;
  const height = 540;
  const cx = width / 2;
  const cy = height / 2;
  const filterCat = opts.filterCategory ?? 'all';
  const maxDocs = opts.maxDocs ?? 48;

  const filtered = (
    filterCat === 'all' ? docs : docs.filter((d) => d.category === filterCat)
  ).slice(0, maxDocs);

  const nodes: ConstellationNode[] = [
    {
      id: '__core__',
      kind: 'core',
      x: cx,
      y: cy,
      r: 34,
      color: '#0d9488',
      label: centerLabel,
    },
  ];
  const edges: ConstellationEdge[] = [];

  const activeCategories = CATEGORY_ORDER.filter((cat) => filtered.some((d) => d.category === cat));
  const categoriesToDraw = activeCategories.length > 0 ? activeCategories : CATEGORY_ORDER;

  const hubRadiusX = 165;
  const hubRadiusY = 124;
  const catAngles = new Map<MemoryV2Category, number>();

  categoriesToDraw.forEach((cat, idx) => {
    const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / categoriesToDraw.length;
    const x = cx + Math.cos(angle) * hubRadiusX;
    const y = cy + Math.sin(angle) * hubRadiusY;
    catAngles.set(cat, angle);
    const count = filtered.filter((d) => d.category === cat).length;
    const theme = CATEGORY_THEME[cat];
    nodes.push({
      id: `cat:${cat}`,
      kind: 'category',
      x,
      y,
      r: 17 + Math.min(8, count * 1.1),
      color: theme.hex,
      label: `${theme.shortLabel} (${count})`,
      category: cat,
    });
    edges.push({
      id: `core->${cat}`,
      from: '__core__',
      to: `cat:${cat}`,
      kind: 'hierarchy',
      color: theme.hex,
    });
  });

  const sectorSpan = (2 * Math.PI) / Math.max(1, categoriesToDraw.length);
  const docNodes: ConstellationNode[] = [];

  for (const cat of categoriesToDraw) {
    const group = filtered.filter((d) => d.category === cat);
    if (group.length === 0) continue;
    const baseAngle = catAngles.get(cat) ?? 0;
    const theme = CATEGORY_THEME[cat];
    const maxSpread = Math.min(sectorSpan * 0.82, Math.PI * 0.65);

    group.forEach((doc, idx) => {
      const t = group.length === 1 ? 0 : idx / (group.length - 1) - 0.5;
      const angle = baseAngle + t * maxSpread;
      const ringOffset = idx % 2 === 0 ? 0 : 46;
      const rx = 282 + ringOffset;
      const ry = 198 + ringOffset * 0.72;
      const x = Math.max(52, Math.min(width - 52, cx + Math.cos(angle) * rx));
      const y = Math.max(44, Math.min(height - 44, cy + Math.sin(angle) * ry));
      const r = 7 + Math.min(11, Math.sqrt(Math.max(0, doc.usageCount)) * 3.1);

      const node: ConstellationNode = {
        id: doc.id,
        kind: 'doc',
        x,
        y,
        r,
        color: theme.hex,
        label: doc.title,
        category: doc.category,
        doc,
      };
      nodes.push(node);
      docNodes.push(node);
      edges.push({
        id: `${cat}->${doc.id}`,
        from: `cat:${cat}`,
        to: doc.id,
        kind: 'hierarchy',
        color: theme.hex,
      });
    });
  }

  // 语义共鸣连线（同源会话：钴蓝 #2563eb；关键词共鸣：暖琥珀 #d97706）
  const edgeKeys = new Set<string>();
  let resonanceCount = 0;
  const MAX_RESONANCE = 28;

  for (let i = 0; i < docNodes.length && resonanceCount < MAX_RESONANCE; i++) {
    const a = docNodes[i].doc!;
    const aKws = new Set((a.keywords ?? []).map((k) => k.toLowerCase()));
    const aSrc = new Set(a.derivedFrom ?? []);

    for (let j = i + 1; j < docNodes.length && resonanceCount < MAX_RESONANCE; j++) {
      const b = docNodes[j].doc!;
      const sharedSession = (b.derivedFrom ?? []).find((s) => aSrc.has(s));
      if (sharedSession) {
        const key = `${a.id}<->${b.id}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({
            id: `lin:${key}`,
            from: a.id,
            to: b.id,
            kind: 'lineage',
            color: '#2563eb',
            label: `同源会话 ${sharedSession.slice(0, 8)}`,
          });
          resonanceCount += 1;
          continue;
        }
      }
      const sharedKw = (b.keywords ?? []).find((k) => aKws.has(k.toLowerCase()));
      if (sharedKw) {
        const key = `${a.id}<->${b.id}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push({
            id: `kw:${key}`,
            from: a.id,
            to: b.id,
            kind: 'keyword',
            color: '#d97706',
            label: sharedKw,
          });
          resonanceCount += 1;
        }
      }
    }
  }

  return { width, height, cx, cy, nodes, edges };
}

export interface DailyPulsePoint {
  dateKey: string;
  label: string;
  count: number;
}

export function buildDailyPulse(
  docs: readonly SpaceDocSummary[],
  days = 14,
  now = new Date()
): DailyPulsePoint[] {
  const counts = new Map<string, number>();
  const points: DailyPulsePoint[] = [];

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now.getTime() - i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    counts.set(key, 0);
    points.push({
      dateKey: key,
      label: `${d.getMonth() + 1}/${d.getDate()}`,
      count: 0,
    });
  }

  for (const doc of docs) {
    const key = (doc.updatedAt || doc.createdAt || '').slice(0, 10);
    if (counts.has(key)) {
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  for (const p of points) {
    p.count = counts.get(p.dateKey) ?? 0;
  }
  return points;
}

export function aggregateTopKeywords(
  docs: readonly SpaceDocSummary[],
  limit = 18
): { keyword: string; count: number; color: string }[] {
  const map = new Map<string, { display: string; count: number; color: string }>();
  for (const doc of docs) {
    const color = CATEGORY_THEME[doc.category].hex;
    for (const raw of doc.keywords ?? []) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      const prev = map.get(key);
      if (prev) prev.count += 1;
      else map.set(key, { display: trimmed, count: 1, color });
    }
  }
  return [...map.values()]
    .sort((a, b) => b.count - a.count || a.display.localeCompare(b.display))
    .slice(0, limit)
    .map((x) => ({ keyword: x.display, count: x.count, color: x.color }));
}
