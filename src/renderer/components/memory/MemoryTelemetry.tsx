import {
  collectActionableLintSpaces,
  countActionableLintIssues,
  lintMemoryWorkspace,
} from '@shared/memory/lint';
import type {
  MemoryV2DiffRecordWithProvenance,
  MemoryV2StatsWithTrust,
  MemoryV2UndoConflict,
} from '@shared/memory/trust';
import {
  computeEffectiveMemoryWeight,
  isLowAdoptionNoiseDoc,
  type MemoryV2Category,
} from '@shared/memory/v2';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Flame,
  GitCommitHorizontal,
  Link2Off,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Tag,
  Zap,
} from 'lucide-react';
import * as React from 'react';
import { cn } from '@/lib/utils';
import { MemoryDiffOperationsList } from './MemoryDiffOperationsList';
import {
  aggregateTopKeywords,
  buildDailyPulse,
  CATEGORY_ORDER,
  CATEGORY_THEME,
  formatCompactBytes,
  formatShortTime,
  type SpaceDocSummary,
} from './memoryPalette';

export interface MemoryTelemetryProps {
  docs: readonly SpaceDocSummary[];
  stats: MemoryV2StatsWithTrust | null;
  diffs: readonly MemoryV2DiffRecordWithProvenance[];
  undoingId: string | null;
  undoingOpKey?: string | null;
  undoConflictsByDiff?: Readonly<Record<string, MemoryV2UndoConflict[]>>;
  fixingLint?: boolean;
  cleaningBrokenLinks?: boolean;
  onUndoDiff: (diffId: string, opts?: { force?: boolean }) => void;
  onUndoDiffOp?: (diffId: string, opIndex: number, opts?: { force?: boolean }) => void;
  onOpenDoc: (spaceId: string, relPath: string) => void;
  onSearchKeyword: (keyword: string) => void;
  onJumpCategory: (category: MemoryV2Category) => void;
  onAutoFixLint?: (spaceIds: string[]) => void;
  onCleanBrokenLinks?: () => void;
}

type LintFilterKind = 'actionable' | 'broken' | 'verify' | 'dep' | 'synth' | 'orphan';

function formatVerificationMismatch(verifiedAt: string, updatedAt: string): string {
  const vDate = verifiedAt.slice(0, 10);
  const uDate = updatedAt.slice(0, 10);
  if (vDate !== uDate) {
    return `核验于 ${vDate}，早于文档更新 (${uDate})`;
  }
  const fmtTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(11, 16) || iso.slice(0, 10);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${vDate.slice(5)} ${hh}:${mm}`;
  };
  return `核验于 ${fmtTime(verifiedAt)}，早于同日更新 (${fmtTime(updatedAt)})`;
}

interface PipelineStage {
  id: string;
  step: string;
  title: string;
  subtitle: string;
  metric: string;
  color: string;
  detail: string;
  x: number;
}

export function MemoryTelemetry({
  docs,
  stats,
  diffs,
  undoingId,
  undoingOpKey = null,
  undoConflictsByDiff = {},
  fixingLint = false,
  cleaningBrokenLinks = false,
  onUndoDiff,
  onUndoDiffOp,
  onOpenDoc,
  onSearchKeyword,
  onJumpCategory,
  onAutoFixLint,
  onCleanBrokenLinks,
}: MemoryTelemetryProps) {
  const [activeStageId, setActiveStageId] = React.useState<string>('store');
  const [hoveredCat, setHoveredCat] = React.useState<MemoryV2Category | null>(null);
  const [hoveredDay, setHoveredDay] = React.useState<number | null>(null);
  const [expandedDiffId, setExpandedDiffId] = React.useState<string | null>(diffs[0]?.id ?? null);
  const [lintFilter, setLintFilter] = React.useState<LintFilterKind>('actionable');
  const [lintExpanded, setLintExpanded] = React.useState(false);

  const totalReads = React.useMemo(() => docs.reduce((sum, d) => sum + d.usageCount, 0), [docs]);
  const totalRetrievals = React.useMemo(
    () => docs.reduce((sum, d) => sum + (d.appearances ?? 0), 0),
    [docs]
  );

  const stages: PipelineStage[] = React.useMemo(
    () => [
      {
        id: 'l2',
        step: '01',
        title: 'L2 原始会话',
        subtitle: '.jsonl 对话证据',
        metric: `${stats?.pendingSessions ?? 0} 待整理`,
        color: '#2563eb',
        detail:
          '会话结束、闲置回收或压缩后自动登记 session_cursors 游标（零 LLM 记账）；随时可通过 session_search 只读回溯原始报错与措辞。',
        x: 92,
      },
      {
        id: 'stage1',
        step: '02',
        title: 'Stage 1 信号门控',
        subtitle: '剥离注入 · NO-OP 过滤',
        metric: '零反馈环',
        color: '#0d9488',
        detail:
          '自动剥离会话中已注入的 <long_term_memory> 块切断召回回声，仅提取高信号偏好、拍板决策与排障经验，闲聊直接 NO-OP 跳过。',
        x: 274,
      },
      {
        id: 'stage2',
        step: '03',
        title: 'Stage 2 睡眠整合',
        subtitle: '单锁覆写 · Tombstone',
        metric: `${stats?.tombstoneCount ?? 0} 免疫盾`,
        color: '#059669',
        detail:
          '通过 dream_leases 单锁串行整合，带着现有主题文件原地更新/淘汰旧结论；严格校验 Tombstone 防止已删记忆复活，并留存可撤回 Diff。',
        x: 456,
      },
      {
        id: 'store',
        step: '04',
        title: 'Markdown + BM25F',
        subtitle: '唯一权威源 · 毫秒检索',
        metric: `${stats?.totalDocs ?? docs.length} 篇 · ${formatCompactBytes(stats?.diskBytes ?? 0)}`,
        color: '#d97706',
        detail:
          '所有记忆以纯 Markdown + YAML Frontmatter 落地磁盘，1ms 纯模板渲染 INDEX.md；index.db 随时可删并在百毫秒内从磁盘无损重建。',
        x: 638,
      },
      {
        id: 'snapshot',
        step: '05',
        title: 'Frozen Snapshot',
        subtitle: '热前缀 · Cache 友好',
        metric: `精读 ${totalReads} · 曝光 ${totalRetrievals}`,
        color: '#ea580c',
        detail:
          '会话启动以 <2ms 读取 L0/L1 热前缀注入 System Prompt，会话期间保持冻结最大化命中 Prompt Cache；区分检索曝光与主动精读，识别高曝光低采纳噪声。',
        x: 820,
      },
    ],
    [stats, docs.length, totalReads, totalRetrievals]
  );

  const activeStage = stages.find((s) => s.id === activeStageId) ?? stages[3];

  // 分类环形图数据
  const categoryStats = React.useMemo(() => {
    const total = Math.max(1, docs.length);
    let offset = 0;
    const radius = 56;
    const circumference = 2 * Math.PI * radius;
    return CATEGORY_ORDER.map((cat) => {
      const count = docs.filter((d) => d.category === cat).length;
      const ratio = docs.length === 0 ? 0 : count / total;
      const length = ratio * circumference;
      const item = {
        cat,
        count,
        ratio,
        length,
        offset,
        circumference,
        radius,
        theme: CATEGORY_THEME[cat],
      };
      offset += length;
      return item;
    });
  }, [docs]);

  const activeDonut =
    hoveredCat !== null ? (categoryStats.find((c) => c.cat === hoveredCat) ?? null) : null;

  // 14 天趋势数据
  const dailyPulse = React.useMemo(() => buildDailyPulse(docs, 14), [docs]);
  const maxDayCount = Math.max(1, ...dailyPulse.map((p) => p.count));
  const chartW = 420;
  const chartH = 148;
  const padX = 16;
  const padY = 18;
  const plotCoords = dailyPulse.map((p, idx) => {
    const x = padX + (idx * (chartW - padX * 2)) / Math.max(1, dailyPulse.length - 1);
    const y = chartH - padY - (p.count / maxDayCount) * (chartH - padY * 2 - 8);
    return { ...p, x, y };
  });
  const linePath = plotCoords
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(' ');
  const areaPath =
    plotCoords.length > 0
      ? `${linePath} L ${plotCoords[plotCoords.length - 1].x.toFixed(1)} ${(chartH - padY).toFixed(1)} L ${plotCoords[0].x.toFixed(1)} ${(chartH - padY).toFixed(1)} Z`
      : '';

  // 高频记忆 Top 6（精读优先于检索曝光）& 关键词云
  const hotDocs = React.useMemo(
    () =>
      [...docs]
        .sort(
          (a, b) =>
            computeEffectiveMemoryWeight(b.usageCount, b.appearances) -
              computeEffectiveMemoryWeight(a.usageCount, a.appearances) ||
            (b.updatedAt > a.updatedAt ? 1 : -1)
        )
        .slice(0, 6),
    [docs]
  );
  const maxWeight = Math.max(
    1,
    ...hotDocs.map((d) => computeEffectiveMemoryWeight(d.usageCount, d.appearances))
  );
  const topKeywords = React.useMemo(() => aggregateTopKeywords(docs, 20), [docs]);
  const spaceLabelById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const d of docs) {
      if (!map.has(d.spaceId)) map.set(d.spaceId, d.spaceLabel);
    }
    return map;
  }, [docs]);
  const lint = React.useMemo(() => lintMemoryWorkspace(docs), [docs]);
  const actionableLintCount = React.useMemo(() => countActionableLintIssues(lint), [lint]);
  const actionableLintSpaces = React.useMemo(() => collectActionableLintSpaces(lint), [lint]);
  const backgroundLintCount = lint.staleSyntheses.length + lint.orphans.length;
  const allLintItems = React.useMemo(() => {
    const items: {
      key: string;
      kind: Exclude<LintFilterKind, 'actionable'>;
      actionable: boolean;
      spaceId: string;
      spaceLabel: string;
      relPath: string;
      title: string;
      badge: string;
      badgeClass: string;
      detail: string;
    }[] = [];
    for (const item of lint.brokenLinks) {
      items.push({
        key: `broken:${item.spaceId}:${item.relPath}:${item.target}`,
        kind: 'broken',
        actionable: true,
        spaceId: item.spaceId,
        spaceLabel: spaceLabelById.get(item.spaceId) ?? item.spaceId,
        relPath: item.relPath,
        title: item.title,
        badge: item.kind === 'superseded_by' ? '替代断链' : '断链',
        badgeClass: 'bg-rose-500/12 text-rose-700 dark:text-rose-300',
        detail: `指向不存在的路径 ${item.target}`,
      });
    }
    for (const item of lint.staleVerifications) {
      items.push({
        key: `verify:${item.spaceId}:${item.relPath}`,
        kind: 'verify',
        actionable: true,
        spaceId: item.spaceId,
        spaceLabel: spaceLabelById.get(item.spaceId) ?? item.spaceId,
        relPath: item.relPath,
        title: item.title,
        badge: '核验过期',
        badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
        detail: formatVerificationMismatch(item.verifiedAt, item.updatedAt),
      });
    }
    for (const item of lint.deprecatedWithoutReplacement) {
      items.push({
        key: `dep:${item.spaceId}:${item.relPath}`,
        kind: 'dep',
        actionable: true,
        spaceId: item.spaceId,
        spaceLabel: spaceLabelById.get(item.spaceId) ?? item.spaceId,
        relPath: item.relPath,
        title: item.title,
        badge: '缺替代路径',
        badgeClass: 'bg-amber-500/12 text-amber-700 dark:text-amber-300',
        detail: '已标记为 deprecated 但未指明 superseded_by',
      });
    }
    for (const item of lint.staleSyntheses) {
      items.push({
        key: `synth:${item.spaceId}:${item.relPath}:${item.targetRelPath}`,
        kind: 'synth',
        actionable: false,
        spaceId: item.spaceId,
        spaceLabel: spaceLabelById.get(item.spaceId) ?? item.spaceId,
        relPath: item.relPath,
        title: item.title,
        badge: '汇总漂移',
        badgeClass: 'bg-slate-500/12 text-slate-700 dark:text-slate-300',
        detail: `引用的 ${item.targetRelPath} 更新于 ${item.targetUpdatedAt.slice(0, 10)}`,
      });
    }
    for (const item of lint.orphans) {
      items.push({
        key: `orphan:${item.spaceId}:${item.relPath}`,
        kind: 'orphan',
        actionable: false,
        spaceId: item.spaceId,
        spaceLabel: spaceLabelById.get(item.spaceId) ?? item.spaceId,
        relPath: item.relPath,
        title: item.title,
        badge: '孤岛笔记',
        badgeClass: 'bg-slate-500/12 text-slate-700 dark:text-slate-300',
        detail: '同空间暂无入链与出链（后台整理自动补链）',
      });
    }
    return items;
  }, [lint, spaceLabelById]);
  const filteredLintItems = React.useMemo(
    () =>
      lintFilter === 'actionable'
        ? allLintItems.filter((item) => item.actionable)
        : allLintItems.filter((item) => item.kind === lintFilter),
    [allLintItems, lintFilter]
  );
  const visibleLintItems = lintExpanded ? filteredLintItems : filteredLintItems.slice(0, 8);

  return (
    <div className="space-y-4 p-4" data-enso="memory-telemetry">
      {/* 1. 全生命周期记忆链路动态管线（原生浅/深自适应，零紫色、零闪烁） */}
      <div className="overflow-hidden rounded-xl bg-muted/25 dark:bg-muted/15 p-4 text-foreground ring-1 ring-inset ring-border/75">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="inline-flex h-2 w-2 rounded-full bg-emerald-500" />
              <span className="text-[12.5px] font-semibold text-foreground">
                记忆全生命周期链路（Live Pipeline）
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              点击任意阶段节点查看该环节实时运行机制与指标
            </p>
          </div>
          <div className="inline-flex items-center gap-1.5 rounded-full bg-background px-2.5 py-1 text-[10.5px] font-mono text-teal-700 dark:text-teal-300 ring-1 ring-inset ring-border/75">
            <Zap className="h-3 w-3" />
            <span>ZERO-EMBEDDING · BM25F</span>
          </div>
        </div>

        <div className="overflow-x-auto">
          <svg
            role="img"
            aria-label="记忆全生命周期链路图"
            viewBox="0 0 912 156"
            className="h-[152px] min-w-[740px] w-full"
          >
            {/* 底层连接轨 + 平滑流线 */}
            {stages.slice(0, -1).map((st, idx) => {
              const next = stages[idx + 1];
              const x1 = st.x + 68;
              const x2 = next.x - 68;
              const y = 74;
              return (
                <g key={`${st.id}->${next.id}`}>
                  <line
                    x1={x1}
                    y1={y}
                    x2={x2}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity="0.16"
                    strokeWidth={1.8}
                  />
                  <line
                    x1={x1}
                    y1={y}
                    x2={x2}
                    y2={y}
                    stroke={st.color}
                    strokeWidth={2}
                    strokeOpacity="0.8"
                    className="memory-studio-flow"
                  />
                  <polygon
                    points={`${x2},${y} ${x2 - 6},${y - 3.5} ${x2 - 6},${y + 3.5}`}
                    fill={next.color}
                  />
                </g>
              );
            })}

            {/* 5 个交互链路节点 */}
            {stages.map((st) => {
              const selected = st.id === activeStageId;
              return (
                <g key={st.id} onClick={() => setActiveStageId(st.id)} className="cursor-pointer">
                  {selected && (
                    <rect
                      x={st.x - 71}
                      y={25}
                      width={142}
                      height={98}
                      rx={14}
                      fill={st.color}
                      fillOpacity={0.1}
                    />
                  )}
                  <rect
                    x={st.x - 68}
                    y={28}
                    width={136}
                    height={92}
                    rx={12}
                    fill="var(--background)"
                    stroke={st.color}
                    strokeWidth={selected ? 2 : 1.1}
                    strokeOpacity={selected ? 1 : 0.45}
                  />
                  <text
                    x={st.x - 56}
                    y={47}
                    fontSize={9}
                    className="font-mono font-semibold"
                    fill={st.color}
                  >
                    STAGE {st.step}
                  </text>
                  <circle cx={st.x + 54} cy={44} r={3.5} fill={st.color} />
                  <text
                    x={st.x}
                    y={70}
                    textAnchor="middle"
                    fontSize={12}
                    className="fill-foreground font-semibold"
                  >
                    {st.title}
                  </text>
                  <text
                    x={st.x}
                    y={87}
                    textAnchor="middle"
                    fontSize={9.5}
                    className="fill-muted-foreground"
                  >
                    {st.subtitle}
                  </text>
                  <rect
                    x={st.x - 54}
                    y={95}
                    width={108}
                    height={18}
                    rx={9}
                    fill={st.color}
                    fillOpacity={0.12}
                  />
                  <text
                    x={st.x}
                    y={107}
                    textAnchor="middle"
                    fontSize={9.5}
                    className="font-mono font-medium"
                    fill={st.color}
                  >
                    {st.metric}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* 选中阶段详情解读条 */}
        <div
          className="mt-2 flex items-start gap-3 rounded-lg bg-background/90 px-3.5 py-2.5 text-[12px]"
          style={{
            boxShadow: `inset 0 0 0 1px ${activeStage.color}40`,
          }}
        >
          <span
            className="mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold"
            style={{ color: activeStage.color, backgroundColor: `${activeStage.color}18` }}
          >
            {activeStage.step} · {activeStage.title}
          </span>
          <p className="leading-relaxed text-muted-foreground">{activeStage.detail}</p>
        </div>
      </div>

      {/* 2. 双栏可视化图表：语义分类玫瑰环 + 14 天沉淀脉冲曲线 */}
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        {/* 语义分类玫瑰环形图 */}
        <div className="lg:col-span-5 rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75">
          <div className="flex items-center justify-between">
            <div className="text-[12px] font-semibold text-foreground">语义分类结构</div>
            <span className="text-[10px] text-muted-foreground">悬停查看 · 点击入图谱</span>
          </div>

          <div className="mt-3 flex items-center gap-4">
            <div className="relative size-[calc(146*var(--ui-px))] shrink-0">
              <svg
                role="img"
                aria-label="语义分类占比环图"
                viewBox="0 0 146 146"
                className="h-full w-full -rotate-90"
              >
                <circle
                  cx="73"
                  cy="73"
                  r="56"
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity="0.1"
                  strokeWidth="14"
                />
                {categoryStats.map((seg) =>
                  seg.count > 0 ? (
                    <circle
                      key={seg.cat}
                      cx="73"
                      cy="73"
                      r={seg.radius}
                      fill="none"
                      stroke={seg.theme.hex}
                      strokeWidth={hoveredCat === seg.cat ? 18 : 14}
                      strokeDasharray={`${Math.max(2, seg.length - 2)} ${seg.circumference}`}
                      strokeDashoffset={-seg.offset}
                      strokeLinecap="round"
                      className="cursor-pointer transition-all duration-150"
                      onMouseEnter={() => setHoveredCat(seg.cat)}
                      onMouseLeave={() => setHoveredCat(null)}
                      onClick={() => onJumpCategory(seg.cat)}
                    />
                  ) : null
                )}
              </svg>
              <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
                <div className="text-[20px] font-bold tracking-tight text-foreground">
                  {activeDonut ? activeDonut.count : docs.length}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {activeDonut
                    ? `${activeDonut.theme.shortLabel} · ${Math.round(activeDonut.ratio * 100)}%`
                    : '总记忆篇数'}
                </div>
              </div>
            </div>

            <div className="flex-1 space-y-1.5 min-w-0">
              {categoryStats.map((seg) => (
                <button
                  key={seg.cat}
                  type="button"
                  onMouseEnter={() => setHoveredCat(seg.cat)}
                  onMouseLeave={() => setHoveredCat(null)}
                  onClick={() => onJumpCategory(seg.cat)}
                  className={cn(
                    'flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11px] transition-colors',
                    hoveredCat === seg.cat ? 'bg-muted/80' : 'hover:bg-muted/50'
                  )}
                >
                  <span className="flex items-center gap-1.5 truncate">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', seg.theme.dotClass)} />
                    <span className="truncate text-foreground">{seg.theme.shortLabel}</span>
                  </span>
                  <span className="font-mono text-muted-foreground">
                    {seg.count} <span className="opacity-65">({Math.round(seg.ratio * 100)}%)</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* 14 天记忆沉淀活跃趋势图（纯青碧单色面积图） */}
        <div className="lg:col-span-7 rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
              <Activity className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />近 14
              天记忆沉淀趋势
            </div>
            <div className="text-[11px] font-mono text-muted-foreground">
              {hoveredDay !== null
                ? `${dailyPulse[hoveredDay].dateKey} · ${dailyPulse[hoveredDay].count} 篇更新`
                : `累计 ${dailyPulse.reduce((s, d) => s + d.count, 0)} 篇更新`}
            </div>
          </div>

          <div className="mt-2">
            <svg
              role="img"
              aria-label="近 14 天记忆沉淀趋势图"
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="h-[154px] w-full"
            >
              <defs>
                <linearGradient id="pulse-area-fill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#0d9488" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="#0d9488" stopOpacity="0" />
                </linearGradient>
              </defs>

              {[0.25, 0.5, 0.75].map((ratio) => {
                const y = padY + ratio * (chartH - padY * 2);
                return (
                  <line
                    key={ratio}
                    x1={padX}
                    y1={y}
                    x2={chartW - padX}
                    y2={y}
                    stroke="currentColor"
                    strokeOpacity="0.09"
                    strokeDasharray="3 4"
                  />
                );
              })}

              {areaPath && <path d={areaPath} fill="url(#pulse-area-fill)" />}
              {linePath && (
                <path
                  d={linePath}
                  fill="none"
                  stroke="#0d9488"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}

              {plotCoords.map((pt, idx) => {
                const active = hoveredDay === idx;
                return (
                  <g
                    key={pt.dateKey}
                    onMouseEnter={() => setHoveredDay(idx)}
                    onMouseLeave={() => setHoveredDay(null)}
                    className="cursor-pointer"
                  >
                    <rect x={pt.x - 14} y={0} width={28} height={chartH} fill="transparent" />
                    {active && (
                      <line
                        x1={pt.x}
                        y1={padY}
                        x2={pt.x}
                        y2={chartH - padY}
                        stroke="#0d9488"
                        strokeOpacity="0.4"
                        strokeDasharray="2 3"
                      />
                    )}
                    <circle
                      cx={pt.x}
                      cy={pt.y}
                      r={active ? 4.8 : pt.count > 0 ? 3.2 : 2}
                      fill={active ? '#0d9488' : pt.count > 0 ? '#0d9488' : '#94a3b8'}
                      stroke="var(--background)"
                      strokeWidth={1.6}
                    />
                    {(idx === 0 || idx === 4 || idx === 9 || idx === plotCoords.length - 1) && (
                      <text
                        x={pt.x}
                        y={chartH - 3}
                        textAnchor="middle"
                        fontSize={9}
                        className="fill-muted-foreground font-mono"
                      >
                        {pt.label}
                      </text>
                    )}
                  </g>
                );
              })}
            </svg>
          </div>
        </div>
      </div>

      {/* 3. 高频核心记忆榜 + 双语关键词标签云 */}
      <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
        <div className="lg:col-span-7 rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
              <Flame className="h-3.5 w-3.5 text-amber-500" />
              核心记忆热度榜（点击直达编辑）
            </div>
            <span className="text-[10px] text-muted-foreground">按精读采纳权重排序</span>
          </div>

          {hotDocs.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-muted-foreground">暂无记忆数据</div>
          ) : (
            <div className="space-y-2">
              {hotDocs.map((doc, idx) => {
                const theme = CATEGORY_THEME[doc.category];
                const appearances = doc.appearances ?? 0;
                const weight = computeEffectiveMemoryWeight(doc.usageCount, appearances);
                const pct = Math.max(8, Math.round((weight / maxWeight) * 100));
                const lowAdoption = isLowAdoptionNoiseDoc(doc);
                return (
                  <button
                    key={doc.id}
                    type="button"
                    onClick={() => onOpenDoc(doc.spaceId, doc.relPath)}
                    className="group block w-full rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/65"
                  >
                    <div className="flex items-center justify-between gap-2 text-[12px]">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="w-4 font-mono text-[10px] text-muted-foreground">
                          0{idx + 1}
                        </span>
                        <span className={cn('h-2 w-2 shrink-0 rounded-full', theme.dotClass)} />
                        <span className="truncate font-medium text-foreground group-hover:text-teal-700 dark:group-hover:text-teal-300">
                          {doc.title}
                        </span>
                        {lowAdoption && (
                          <span className="shrink-0 rounded-full bg-amber-500/12 px-1.5 py-0.2 text-[9.5px] font-medium text-amber-700 dark:text-amber-300">
                            高曝光未精读
                          </span>
                        )}
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        精读 {doc.usageCount} · 曝光 {appearances}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted/85">
                      <div
                        className={cn(
                          'h-full rounded-full transition-all duration-300',
                          theme.barClass
                        )}
                        style={{ width: `${weight === 0 ? 6 : pct}%` }}
                      />
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div className="lg:col-span-5 rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75">
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
              <Tag className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              高频双语关键词云
            </div>
            <span className="text-[10px] text-muted-foreground">点击秒搜</span>
          </div>

          {topKeywords.length === 0 ? (
            <div className="py-8 text-center text-[12px] text-muted-foreground">
              给笔记添加 keywords 后，这里会自动聚合高频语义关键词。
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {topKeywords.map((item) => (
                <button
                  key={item.keyword}
                  type="button"
                  onClick={() => onSearchKeyword(item.keyword)}
                  className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-transform hover:-translate-y-0.5"
                  style={{
                    color: item.color,
                    backgroundColor: `${item.color}14`,
                    boxShadow: `inset 0 0 0 1px ${item.color}33`,
                  }}
                >
                  <span>#{item.keyword}</span>
                  {item.count > 1 && (
                    <span className="font-mono text-[10px] opacity-70">{item.count}</span>
                  )}
                </button>
              ))}
            </div>
          )}

          {/* 免疫盾牌状态 */}
          <div className="mt-4 flex items-center justify-between rounded-lg bg-emerald-500/[0.08] px-3 py-2 text-[11px] ring-1 ring-inset ring-emerald-500/25">
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              Tombstone 防复活免疫
            </span>
            <span className="font-mono text-emerald-700 dark:text-emerald-300">
              {stats?.tombstoneCount ?? 0} 条受保护
            </span>
          </div>
        </div>
      </div>

      {/* 3.5. 静态健康体检（零 LLM Token，仅暴露硬故障，提供一键自动修复） */}
      <div
        className="rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75"
        data-enso="memory-static-lint"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
              {actionableLintCount === 0 ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
              )}
              <span>静态健康体检（零 Token）</span>
            </div>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 font-mono text-[10px] font-medium',
                actionableLintCount === 0
                  ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
              )}
            >
              {actionableLintCount === 0 ? '核心健康' : `${actionableLintCount} 项待修复`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {lint.brokenLinks.length > 0 && onCleanBrokenLinks && (
              <button
                type="button"
                disabled={cleaningBrokenLinks || fixingLint}
                onClick={onCleanBrokenLinks}
                className="inline-flex items-center gap-1 rounded-lg bg-background px-2.5 py-1 text-[11px] font-medium text-foreground ring-1 ring-inset ring-border transition-colors hover:bg-muted disabled:opacity-50"
                title="零 Token 本地清理：去掉失效 [[断链]] 链接语法保留原文，可一键撤回"
              >
                {cleaningBrokenLinks ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Link2Off className="h-3 w-3 text-rose-600 dark:text-rose-400" />
                )}
                <span>
                  {cleaningBrokenLinks ? '清理中…' : `清理断链 (${lint.brokenLinks.length})`}
                </span>
              </button>
            )}
            {actionableLintCount > 0 && onAutoFixLint && (
              <button
                type="button"
                disabled={fixingLint || cleaningBrokenLinks}
                onClick={() => onAutoFixLint(actionableLintSpaces)}
                className="inline-flex items-center gap-1 rounded-lg bg-teal-600 px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-teal-700 disabled:opacity-50 dark:bg-teal-600 dark:hover:bg-teal-500"
                title={`对受影响的 ${actionableLintSpaces.length} 个空间运行深度整理（AI 核验并尝试修复断链与过期核验，所有改动可撤回）`}
              >
                {fixingLint ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                <span>{fixingLint ? 'AI 修复中…' : 'AI 自动修复'}</span>
              </button>
            )}
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                {
                  kind: 'actionable' as const,
                  label: '待修复',
                  count: actionableLintCount,
                  warn: false,
                },
                {
                  kind: 'broken' as const,
                  label: '断链',
                  count: lint.brokenLinks.length,
                  warn: true,
                },
                {
                  kind: 'verify' as const,
                  label: '核验过期',
                  count: lint.staleVerifications.length,
                  warn: true,
                },
                {
                  kind: 'dep' as const,
                  label: '缺替代路径',
                  count: lint.deprecatedWithoutReplacement.length,
                  warn: false,
                },
              ] as const
            ).map((m) => {
              const active = lintFilter === m.kind;
              return (
                <button
                  key={m.kind}
                  type="button"
                  onClick={() => {
                    setLintFilter(m.kind);
                    setLintExpanded(false);
                  }}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 ring-1 ring-inset transition-colors',
                    active
                      ? 'bg-background text-foreground ring-foreground/30 shadow-xs'
                      : m.count > 0
                        ? m.warn
                          ? 'bg-rose-500/[0.08] text-rose-700 ring-rose-500/25 hover:bg-rose-500/[0.14] dark:text-rose-300'
                          : 'bg-amber-500/[0.08] text-amber-700 ring-amber-500/25 hover:bg-amber-500/[0.14] dark:text-amber-300'
                        : 'bg-background/70 text-muted-foreground ring-border/65 hover:bg-muted/50'
                  )}
                >
                  <span>{m.label}</span>
                  <span className="font-mono font-semibold">{m.count}</span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-muted-foreground">
            <span>后台参考（深度整理自动优化）：</span>
            {(
              [
                { kind: 'synth' as const, label: '汇总漂移', count: lint.staleSyntheses.length },
                { kind: 'orphan' as const, label: '孤岛笔记', count: lint.orphans.length },
              ] as const
            ).map((m) => {
              const active = lintFilter === m.kind;
              return (
                <button
                  key={m.kind}
                  type="button"
                  onClick={() => {
                    setLintFilter(active ? 'actionable' : m.kind);
                    setLintExpanded(false);
                  }}
                  className={cn(
                    'inline-flex items-center gap-1 rounded-md px-2 py-0.5 ring-1 ring-inset transition-colors',
                    active
                      ? 'bg-background text-foreground ring-foreground/30'
                      : 'bg-background/50 text-muted-foreground ring-border/60 hover:bg-muted/60 hover:text-foreground'
                  )}
                >
                  <span>{m.label}</span>
                  <span className="font-mono">{m.count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {visibleLintItems.length === 0 ? (
          <div className="mt-3 rounded-lg bg-background/60 px-3 py-2 text-[11px] text-muted-foreground ring-1 ring-inset ring-border/50">
            {lintFilter === 'actionable' ? (
              backgroundLintCount > 0 ? (
                <>
                  核心记忆无断链或核验异常；另有 {lint.staleSyntheses.length} 项汇总漂移、
                  {lint.orphans.length} 篇孤岛笔记将在后续深度整理时自动优化，无需手动处理。
                </>
              ) : (
                '所有记忆链接与核验状态均保持健康，无需处理。'
              )
            ) : (
              '当前分类下暂无项目。'
            )}
          </div>
        ) : (
          <div className="mt-3 space-y-1">
            {visibleLintItems.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => onOpenDoc(item.spaceId, item.relPath)}
                className="flex w-full items-center justify-between gap-2 rounded-lg bg-background/80 px-2.5 py-1.5 text-left text-[11.5px] ring-1 ring-inset ring-border/60 transition-colors hover:bg-muted/65"
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      'shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px] font-medium',
                      item.badgeClass
                    )}
                  >
                    {item.badge}
                  </span>
                  <span className="hidden shrink-0 rounded bg-muted/80 px-1.5 py-0.5 text-[9.5px] text-muted-foreground sm:inline">
                    {item.spaceLabel}
                  </span>
                  <span className="truncate font-medium text-foreground">{item.title}</span>
                  <span className="hidden truncate font-mono text-[10px] text-muted-foreground md:inline">
                    {item.relPath}
                  </span>
                </span>
                <span className="shrink-0 truncate text-[10.5px] text-muted-foreground">
                  {item.detail}
                </span>
              </button>
            ))}
            {filteredLintItems.length > 8 && (
              <button
                type="button"
                onClick={() => setLintExpanded((prev) => !prev)}
                className="mt-1 w-full rounded-lg py-1 text-center text-[11px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
              >
                {lintExpanded
                  ? '收起列表'
                  : `展开全部 ${filteredLintItems.length} 项（还有 ${filteredLintItems.length - 8} 项）`}
              </button>
            )}
          </div>
        )}
      </div>

      {/* 4. 记忆演化与 Dream Diff 时间轴 */}
      <div className="rounded-xl bg-muted/20 p-4 ring-1 ring-inset ring-border/75">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
            <GitCommitHorizontal className="h-4 w-4 text-blue-600 dark:text-blue-400" />
            记忆演化与睡眠整理时间轴（Dream Diffs）
          </div>
          <span className="text-[10px] text-muted-foreground">
            上次整理：{formatShortTime(stats?.lastDreamAt)}
          </span>
        </div>

        {diffs.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-6 text-[12px] text-muted-foreground">
            <Sparkles className="h-4 w-4 text-teal-600 dark:text-teal-400" />
            <span>暂无后台整理或迁移演化记录，触发一次「立即整理」后即可在这里追溯变更链路。</span>
          </div>
        ) : (
          <div className="space-y-2">
            {diffs.slice(0, 8).map((diff) => {
              const expanded = expandedDiffId === diff.id;
              return (
                <div
                  key={diff.id}
                  className="rounded-lg bg-background/85 px-3 py-2.5 ring-1 ring-inset ring-border/65"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setExpandedDiffId(expanded ? null : diff.id)}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      {expanded ? (
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium',
                          diff.trigger === 'dream'
                            ? 'bg-teal-500/12 text-teal-700 dark:text-teal-300'
                            : diff.trigger === 'migration'
                              ? 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                              : 'bg-blue-500/12 text-blue-700 dark:text-blue-300'
                        )}
                      >
                        {diff.trigger === 'dream'
                          ? '睡眠整理'
                          : diff.trigger === 'migration'
                            ? 'v1 迁移'
                            : '手动'}
                      </span>
                      <span className="truncate text-[12px] font-medium text-foreground">
                        {diff.summary}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        {formatShortTime(diff.createdAt)} · {diff.operations.length} 项
                      </span>
                    </button>

                    {diff.revertedAt ? (
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                        已撤回
                      </span>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        {(undoConflictsByDiff[diff.id]?.length ?? 0) > 0 && (
                          <button
                            type="button"
                            disabled={undoingId === diff.id}
                            onClick={() => onUndoDiff(diff.id, { force: true })}
                            className="inline-flex items-center gap-1 rounded-md bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
                          >
                            <RotateCcw className="h-3 w-3" />
                            强制撤回跳过项
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={undoingId === diff.id}
                          onClick={() => onUndoDiff(diff.id)}
                          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-muted-foreground ring-1 ring-inset ring-border hover:bg-muted hover:text-foreground disabled:opacity-50"
                        >
                          {undoingId === diff.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3 w-3" />
                          )}
                          撤回
                        </button>
                      </div>
                    )}
                  </div>

                  {(expanded || (undoConflictsByDiff[diff.id]?.length ?? 0) > 0) && (
                    <div className="mt-2">
                      <MemoryDiffOperationsList
                        diffId={diff.id}
                        operations={diff.operations}
                        labels={{ add: '+新增', update: '~覆写', delete: '-遗忘' }}
                        diffReverted={Boolean(diff.revertedAt)}
                        revertedOpIndices={diff.revertedOpIndices}
                        undoingOpIndex={
                          undoingOpKey?.startsWith(`${diff.id}:`)
                            ? Number(undoingOpKey.slice(diff.id.length + 1))
                            : null
                        }
                        conflicts={undoConflictsByDiff[diff.id]}
                        onUndoOp={
                          onUndoDiffOp
                            ? (opIndex, opts) => onUndoDiffOp(diff.id, opIndex, opts)
                            : undefined
                        }
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
