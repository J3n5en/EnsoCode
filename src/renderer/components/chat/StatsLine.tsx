import { GOOGLE_AI_ULTRA_PROVIDER_ID } from '@shared/providers/googleAiUltra';
import { lastStepInputSplit, type SessionStats, toUsageTotals } from '@shared/sessionStats';
import {
  DEFAULT_STATUS_LINE_SEGMENTS,
  STATUS_LINE_SEGMENT_IDS,
  type StatusLineSegmentId,
  statusLinePresetOf,
} from '@shared/statusLine';
import type { ModelProvider, OauthAccountUsage, Project } from '@shared/types';
import type { ApprovalMode, ProjectedMessage, ThinkingLevel } from '@shared/types/agent';
import type { ProviderMonthlyUsage } from '@shared/usage/types';
import { VIRTUAL_PROVIDER_ID } from '@shared/virtualModels';
import {
  Clock,
  Coins,
  Cpu,
  Database,
  Ellipsis,
  FolderOpen,
  Gauge,
  Hourglass,
  type LucideIcon,
  Package,
  Repeat,
  Settings2,
  Shield,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Tag,
  Users,
  Wallet,
  Zap,
} from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Popover, PopoverPopup, PopoverTrigger } from '@/components/ui/popover';
import { fetchAccountUsage, USAGE_CACHE_TTL_MS, usageCache } from '@/hooks/useAccountUsage';
import { useProviderMonthlyUsage } from '@/hooks/useProviderMonthlyUsage';
import { useIsMobile } from '@/hooks/useViewport';
import { type TFunction, useI18n } from '@/i18n';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import { useMaterializedProviders } from '@/stores/modelDirectory/useProviders';
import type { Conversation } from '@/stores/sessions';
import { useSessionsStore } from '@/stores/sessions';
import { chatProjectRoot } from '@/stores/sessions/chatChrome';
import { computeStats, formatDuration, formatTokens } from '@/stores/sessions/stats';
import { useSettingsStore } from '@/stores/settings';
import { ContextInspector } from './ContextInspector';
import { CONTEXT_BAR_WARN_PERCENT, ContextBar, ContextMeter } from './ContextMeter';
import { contextBarSegments } from './contextBreakdown';
import { buildRequestBodySegment } from './requestBodySegment';
import { CostDetail, GoogleAiUltraUsageDetail, ThroughputDetail } from './StatsDetails';
import { StatusLineSettings } from './StatusLineSettings';
import { isGoogleAiUltraSession, resolveSessionUsageAccount } from './sessionUsageAccount';
import {
  fitStatusLine,
  STATUS_LINE_GEAR_RESERVE_PX,
  statusLineLayoutSegments,
} from './statusLineFit';
import {
  buildUsageSegmentValues,
  CRITICAL_PERCENT,
  formatTtftFull,
  resolveContextUsage,
  type SegmentValue,
  toSessionUsageStats,
} from './usageSegments';

export type { SegmentValue };

type SegmentWidths = Partial<Record<StatusLineSegmentId, number>>;

interface StatusLineMetrics {
  available: number;
  triggerWidth: number;
  moreWidth: number;
  widths: SegmentWidths;
}

function sameMetrics(a: StatusLineMetrics | undefined, b: StatusLineMetrics): boolean {
  if (
    !a ||
    a.available !== b.available ||
    a.triggerWidth !== b.triggerWidth ||
    a.moreWidth !== b.moreWidth
  )
    return false;
  const keys = Object.keys(b.widths) as StatusLineSegmentId[];
  return (
    keys.length === Object.keys(a.widths).length &&
    keys.every((id) => a.widths[id] === b.widths[id])
  );
}

function segmentTone(id: StatusLineSegmentId, value: SegmentValue): string {
  if (value.critical) return 'text-destructive';
  if (id === 'context' && value.percent !== undefined && value.percent >= CONTEXT_BAR_WARN_PERCENT)
    return 'text-warning';
  return 'text-subtle-foreground';
}

interface StatsLineProps {
  conversationId: string;
  /** 会话工作目录：上下文明细里的文件按它打开 */
  cwd?: string;
}

/**
 * 渲染层第二道防线：`statusLineSegments` 持久化后可能被手改/损坏（非数组、混入非法 id、
 * 重复项）。主归一化在 settings 的 rehydrate 边界，这里独立兜底——任何非法输入都收敛成
 * 一个只含权威 id、按首次出现去重、保序的安全数组，防止 `icons[id]` 取到 `undefined`
 * 再渲染 `<Icon/>` 而白屏。
 */
export function sanitizeStatusLineSegments(segments: unknown): StatusLineSegmentId[] {
  const source = Array.isArray(segments) ? segments : DEFAULT_STATUS_LINE_SEGMENTS;
  const validIds = new Set<string>(STATUS_LINE_SEGMENT_IDS);
  const seen = new Set<StatusLineSegmentId>();
  const result: StatusLineSegmentId[] = [];
  for (const id of source) {
    if (typeof id === 'string' && validIds.has(id) && !seen.has(id as StatusLineSegmentId)) {
      seen.add(id as StatusLineSegmentId);
      result.push(id as StatusLineSegmentId);
    }
  }
  return result;
}

/** 段名文案，状态栏 hover title 与设置弹层的行标签共用同一份，⛔ 不要抄第二份 */
export const SEGMENT_LABEL_KEYS: Record<StatusLineSegmentId, string> = {
  model: 'Model',
  approval: 'Approval mode',
  cwd: 'Working directory',
  sessionName: 'Session name',
  coworkers: 'Coworkers',
  tokens: 'Tokens',
  cache: 'Cache hit rate',
  context: 'Context window',
  requestBody: 'Recent request body',
  turns: 'Turns',
  speed: 'Speed',
  duration: 'Duration',
  sessionTime: 'Session time',
  usage: 'Subscription usage',
};

const THINKING_LEVEL_SHORT_KEYS: Record<ThinkingLevel, string> = {
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'Extra',
  max: 'Max',
};

const THINKING_LEVEL_FULL_KEYS: Record<ThinkingLevel, string> = {
  minimal: 'Min',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

// 与 ApprovalModePicker.tsx 的 MODE_META 用同一份英文原文 + 同一套 icon 语义，翻译词条已存在
const APPROVAL_LABEL_KEYS: Record<ApprovalMode, string> = {
  supervised: 'Supervised',
  'auto-edits': 'Auto-accept edits',
  full: 'Full access',
  assistant: 'Assistant approval',
};

const APPROVAL_ICONS: Record<ApprovalMode, LucideIcon> = {
  supervised: ShieldCheck,
  'auto-edits': Shield,
  full: ShieldOff,
  assistant: Sparkles,
};

/** 设置弹层里代表每段的 icon（全部 13 段恒有值），`approval` 的 icon 随档位变化；
 *  状态栏本体的 `context` 段在窗口已知时用进度条代替图标。 */
const SEGMENT_ICONS: Record<Exclude<StatusLineSegmentId, 'approval'>, LucideIcon> = {
  model: Cpu,
  context: Gauge,
  requestBody: Package,
  turns: Repeat,
  duration: Clock,
  sessionTime: Hourglass,
  speed: Zap,
  tokens: Coins,
  cache: Database,
  cwd: FolderOpen,
  sessionName: Tag,
  coworkers: Users,
  usage: Wallet,
};

// 订阅额度的缓存/去重已提取到 hooks/useAccountUsage，与 ModelPicker/ProvidersSettings 共享同一份缓存

/** agent 当前正在跑的那一段（还没落进 computeStats 的已完成消息里）的实时时长归属：
 *  最后一条 assistant 消息还没 completedMs → 正在等 LLM；已经 completedMs → 正在等工具/下一步。
 *  非 running 状态不计（空闲时间不算），停跑后这段立即归零、改由 computeStats 的已完成数据接管。 */
function liveRunningDelta(
  conversation: Conversation,
  messages: ProjectedMessage[],
  now: number
): { llm: number; tool: number } {
  if (conversation.status !== 'running') return { llm: 0, tool: 0 };
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant' || !message.timing) continue;
    if (message.timing.completedMs === undefined) {
      return { llm: Math.max(0, now - message.timing.stepStartMs), tool: 0 };
    }
    return { llm: 0, tool: Math.max(0, now - message.timing.completedMs) };
  }
  return { llm: 0, tool: 0 };
}

function projectBasename(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) ?? path;
}

function truncateTitle(title: string, max: number): string {
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

/** 紧凑倒计时：42m / 3h12m / 4d5h（分钟级精度，够用于「距重置还剩多久」） */
function formatRemaining(ms: number): string {
  if (ms <= 0) return '0m';
  const totalMinutes = Math.round(ms / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${minutes}m`;
}

/** 紧凑墙钟计时：45s / 2m30s / 3h12m / 4d5h（秒级精度，用于「这件事做了多久」，含空闲） */
function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m${totalSeconds % 60}s`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) return `${totalHours}h${totalMinutes % 60}m`;
  const days = Math.floor(totalHours / 24);
  return `${days}d${totalHours % 24}h`;
}

/** 每段的 icon（全部 13 段恒有值，供设置弹层无数据时也能画图标）。 */
export function resolveSegmentIcons(
  conversation: Conversation
): Record<StatusLineSegmentId, LucideIcon> {
  return {
    ...SEGMENT_ICONS,
    approval: APPROVAL_ICONS[conversation.approvalMode ?? 'full'],
  };
}

/** 订阅额度：按 auth accountKey 拉取，模块级缓存 + in-flight 去重节流，⛔ 不每次 render 都发 IPC。
 *  拉取失败或没有账号时返回 undefined，段位在上层整段隐藏。
 *
 * ⚠️ 两条正确性要求（评审 P0/P1）：
 * 1. 返回值与请求它的 accountKey 绑定存储（`{ key, data }`），只在 `state.key === accountKey`
 *    时才对外暴露——账号从 A 切到未命中缓存的 B 时不会继续显示 A 的旧数据，对乱序到达的
 *    历史请求结果同样成立（`cancelled` 只保证不写入，key 校验保证读取侧也不会读错账号）。
 * 2. `now`（调用方共享的 1s tick）进依赖数组，让 TTL 到期后真的会重新检查并刷新，而不是
 *    只在 accountKey 变化那一刻生效一次；每次检查是否过期很便宜，真正的网络请求由
 *    `fetchAccountUsage` 的 in-flight 表去重，不会因为高频检查就并发多次打端点。 */
function useOauthAccountUsage(
  accountKey: string | undefined,
  now: number
): OauthAccountUsage | undefined {
  const [state, setState] = useState<{ key: string; data: OauthAccountUsage } | undefined>(() => {
    if (!accountKey) return undefined;
    const cached = usageCache.get(accountKey);
    return cached ? { key: accountKey, data: cached.data } : undefined;
  });

  // now 只当触发器用（1s tick 到就重新检查 TTL 是否过期），effect 内部不读它的值——
  // biome-ignore lint/correctness/useExhaustiveDependencies: now 是有意的触发依赖，见上
  useEffect(() => {
    if (!accountKey) return;
    let cancelled = false;
    const cached = usageCache.get(accountKey);
    if (cached && Date.now() - cached.fetchedAt < USAGE_CACHE_TTL_MS) {
      setState({ key: accountKey, data: cached.data });
      return;
    }
    fetchAccountUsage(accountKey)
      .then((result) => {
        if (!cancelled) setState({ key: accountKey, data: result });
      })
      .catch(() => {
        if (!cancelled) {
          setState((current) => (current?.key === accountKey ? undefined : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [accountKey, now]);

  return accountKey && state?.key === accountKey ? state.data : undefined;
}

/**
 * 每段当前值。用完整 `Record`（值允许 `undefined`）而不是 `Partial`——新增段位时如果这里
 * 漏了对应初始化，TS 会因为缺属性报错，而不是像 `Partial` 那样悄悄放过、运行时才发现该段
 * 静默不显示。`undefined` = 该段暂无数据（渲染时整段消失）。
 * Popover 预览展示全部 13 段（用 `icons` 兜底），不看开关状态；
 * 主状态栏按 `statusLineSegments` 数组自身顺序渲染（用户可拖拽排序）。
 */
function buildSegmentValues(
  t: TFunction,
  conversation: Conversation,
  messages: ProjectedMessage[],
  stats: SessionStats,
  providers: readonly ModelProvider[],
  projects: readonly Project[],
  now: number,
  usageData: OauthAccountUsage | undefined,
  ultraUsage: ProviderMonthlyUsage | undefined
): Record<StatusLineSegmentId, SegmentValue | undefined> {
  const values: Record<StatusLineSegmentId, SegmentValue | undefined> = {
    model: undefined,
    requestBody: buildRequestBodySegment(t, conversation.requestBody),
    turns: undefined,
    duration: undefined,
    sessionTime: undefined,
    cwd: undefined,
    sessionName: undefined,
    approval: undefined,
    coworkers: undefined,
    usage: undefined,
    ...buildUsageSegmentValues(
      t,
      toSessionUsageStats(
        toUsageTotals(stats),
        resolveContextUsage(conversation.occupancy, conversation.contextWindow)
      )
    ),
  };

  if (conversation.lastModelId) {
    const provider = providers.find((p) => p.id === conversation.lastProviderId);
    const label =
      provider?.models.find((m) => m.id === conversation.lastModelId)?.label ??
      conversation.lastModelId;
    const level = conversation.reasoningEnabled ? conversation.thinkingLevel : undefined;
    values.model = {
      compact: level ? `${label} · ${t(THINKING_LEVEL_SHORT_KEYS[level])}` : label,
      full: level ? `${label} · ${t(THINKING_LEVEL_FULL_KEYS[level])}` : label,
    };
  }

  if (stats.steps > 0) {
    values.turns = {
      compact: `${stats.turns}·${stats.steps}`,
      full: t('{{turns}} turns · {{steps}} steps', { turns: stats.turns, steps: stats.steps }),
    };
  }

  const live = liveRunningDelta(conversation, messages, now);
  const totalLlmMs = stats.llmMs + live.llm;
  const totalToolMs = stats.toolMs + live.tool;
  const durationCompact: string[] = [];
  const durationFull: string[] = [];
  if (totalLlmMs >= 1000) {
    durationCompact.push(formatDuration(totalLlmMs));
    durationFull.push(t('LLM {{duration}}', { duration: formatDuration(totalLlmMs) }));
  }
  if (totalToolMs >= 1000) {
    durationCompact.push(formatDuration(totalToolMs));
    durationFull.push(t('Tool calls {{duration}}', { duration: formatDuration(totalToolMs) }));
  }
  if (durationCompact.length > 0) {
    values.duration = { compact: durationCompact.join(' · '), full: durationFull.join(' · ') };
  }

  // 会话墙钟：createdAt 只在创建/导入时写一次、resume 不重写，是稳定的「会话开始」时刻；
  // 与 duration（只算 LLM+工具的活跃时长）是两个独立指标，空闲也计入，恒有值
  const sessionElapsed = Math.max(0, now - conversation.createdAt);
  values.sessionTime = {
    compact: formatElapsed(sessionElapsed),
    full: formatElapsed(sessionElapsed),
  };

  const project = projects.find((p) => p.id === conversation.projectId);
  const root = project && chatProjectRoot(conversation.parentId ?? conversation.id, project);
  if (root) {
    values.cwd = { compact: projectBasename(root), full: root };
  }

  if (conversation.title.trim().length > 0) {
    values.sessionName = {
      compact: truncateTitle(conversation.title, 16),
      full: truncateTitle(conversation.title, 60),
    };
  }

  // 恒有值：approvalMode 缺省即 full，纯 icon 展示，无内联文字
  values.approval = {
    compact: '',
    full: t(APPROVAL_LABEL_KEYS[conversation.approvalMode ?? 'full']),
  };

  const coworkerCount = conversation.coworkerIds?.length ?? 0;
  if (coworkerCount > 0) {
    values.coworkers = {
      compact: String(coworkerCount),
      full: t('{{count}} coworkers', { count: coworkerCount }),
    };
  }

  // API-key 条目没有额度概念、拉取失败也不报错在状态栏上，两种情况都整段不产值
  if (ultraUsage) {
    values.usage = {
      compact: t('Mo {{tokens}}', { tokens: formatTokens(ultraUsage.totals.tokens) }),
      full: t('{{month}} · {{tokens}} (local estimate)', {
        month: ultraUsage.month,
        tokens: formatTokens(ultraUsage.totals.tokens),
      }),
    };
  } else if (usageData && !usageData.error && usageData.windows.length > 0) {
    const windows = usageData.windows;
    const maxPercent = Math.max(...windows.map((w) => w.usedPercent));
    const primary = windows[0];
    // label 来自厂商探测器（外部数据），长度不受我们控制——渲染前先截断，
    // 避免一段没有空格的超长字符串撑破状态栏/浮层的布局
    const primaryLabel = truncateTitle(primary.label, 24);
    const remaining =
      primary.resetsAt !== undefined ? formatRemaining(primary.resetsAt - now) : undefined;
    const extra = windows.length > 1 ? ` +${windows.length - 1}` : '';
    values.usage = {
      compact: `${primaryLabel} ${Math.round(primary.usedPercent)}%${remaining ? `·${remaining}` : ''}${extra}`,
      full: windows
        .map((w) => {
          const rem =
            w.resetsAt !== undefined
              ? ` · ${t('resets in {{remaining}}', { remaining: formatRemaining(w.resetsAt - now) })}`
              : '';
          return `${truncateTitle(w.label, 24)} ${Math.round(w.usedPercent)}%${rem}`;
        })
        .join(' · '),
      critical: maxPercent >= CRITICAL_PERCENT,
    };
  }

  return values;
}

/** composer 下方的会话统计条：段位驱动、每段「图标 + 值」的紧凑呈现，段名只在悬停提示与设置弹层里。
 *  段位顺序 = `statusLineSegments` 数组自身顺序（用户可在设置弹层拖拽），预设不进存储，
 *  见 `statusLinePresetOf`。外层恒占一行高度（h-7）：避免统计从无到有时输入框跳动；
 *  全部段位关掉时仍渲染空容器 + hover 齿轮，否则用户关完就再也打不开设置。
 *  段位从不压缩：放不下的整段收进行尾详情弹层（见 fitStatusLine），手机同样逐项放置、上下文保底。 */
export function StatsLine({ conversationId, cwd }: StatsLineProps) {
  const { t } = useI18n();
  const conversation = useSessionsStore((state) => state.conversations[conversationId]);
  const messages = conversation?.messages ?? [];
  const providers = useMaterializedProviders();
  const virtualModels = useSettingsStore((state) => state.virtualModels);
  // 虚拟模型按名称显示：以伪 provider 参与模型名查找
  const labelProviders = useMemo(
    () =>
      virtualModels.length === 0
        ? providers
        : [
            ...providers,
            {
              id: VIRTUAL_PROVIDER_ID,
              models: virtualModels.map((entry) => ({ id: entry.id, label: entry.name })),
            } as ModelProvider,
          ],
    [providers, virtualModels]
  );
  const projects = useSettingsStore((state) => state.projects);
  const rawSegments = useSettingsStore((state) => state.statusLineSegments);
  // 渲染层第二道防线：见 sanitizeStatusLineSegments 注释；useMemo 保持引用稳定，
  // 只在 store 里的原始值真的变化时才重新计算，不会每次 render 都产生新数组打断记忆化。
  const enabledSegments = useMemo(() => sanitizeStatusLineSegments(rawSegments), [rawSegments]);
  const isUltraSession = isGoogleAiUltraSession(providers, conversation);
  const [hoveredId, setHoveredId] = useState<StatusLineSegmentId | null>(null);
  // 上下文弹层打开期间保持展开：否则鼠标移向弹层时悬停段收起，居中的锚点横移，弹层跟着跳
  const [contextOpen, setContextOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const isMobile = useIsMobile();
  const containerRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [metrics, setMetrics] = useState<StatusLineMetrics>();

  const accountKey = useMemo(() => {
    if (isUltraSession) return undefined;
    if (!enabledSegments.includes('usage')) return undefined;
    return resolveSessionUsageAccount(providers, conversation)?.accountKey;
  }, [isUltraSession, enabledSegments, providers, conversation]);

  // 只在真的需要走时钟的时候起 interval：duration 要 running 中才跳，sessionTime 只要启用就跳
  // （含空闲），usage 只要启用且能解析出账号就跳（驱动 TTL 到期重新拉取，不依赖"已经有数据"，
  // 否则第一次拉取失败/无数据后就再也没有机会重试）；三者共用同一个 1s tick，全不满足时不起
  // 定时器，避免每个会话常驻空转的计时器。
  const [now, setNow] = useState(() => Date.now());
  const needsDurationTick =
    conversation?.status === 'running' && enabledSegments.includes('duration');
  const needsSessionTimeTick = enabledSegments.includes('sessionTime');
  const needsUsageTick = enabledSegments.includes('usage') && accountKey !== undefined;
  useEffect(() => {
    if (!needsDurationTick && !needsSessionTimeTick && !needsUsageTick) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [needsDurationTick, needsSessionTimeTick, needsUsageTick]);

  const usageData = useOauthAccountUsage(accountKey, now);

  const icons = useMemo(
    () => (conversation ? resolveSegmentIcons(conversation) : null),
    [conversation]
  );
  const stats = useMemo(() => computeStats(messages), [messages]);
  const shouldShowUltra =
    isUltraSession &&
    (enabledSegments.includes('usage') || statusLinePresetOf(enabledSegments) === 'default');
  const ultraUsage = useProviderMonthlyUsage(
    shouldShowUltra ? GOOGLE_AI_ULTRA_PROVIDER_ID : undefined,
    stats.steps
  );
  const inputSplit = useMemo(() => lastStepInputSplit(messages), [messages]);
  const values = useMemo(
    () =>
      conversation
        ? buildSegmentValues(
            t,
            conversation,
            messages,
            stats,
            labelProviders,
            projects,
            now,
            usageData,
            ultraUsage
          )
        : null,
    [t, conversation, messages, stats, labelProviders, projects, now, usageData, ultraUsage]
  );
  const baseLayout = statusLineLayoutSegments(enabledSegments, isMobile);
  const layoutSegments: readonly StatusLineSegmentId[] =
    isUltraSession &&
    !baseLayout.includes('usage') &&
    statusLinePresetOf(enabledSegments) === 'default'
      ? [...baseLayout, 'usage']
      : baseLayout;
  const visibleKey = values ? layoutSegments.filter((id) => values[id]).join(',') : '';

  // 隐藏测量层给出每段自然宽度；容器或文字宽度变化时重算，绘制前生效不闪
  useLayoutEffect(() => {
    const container = containerRef.current;
    const layer = measureRef.current;
    if (!visibleKey || !container || !layer) return;
    const read = () => {
      const widths: SegmentWidths = {};
      let triggerWidth = 0;
      let moreWidth = 0;
      for (const child of Array.from(layer.children)) {
        const key = (child as HTMLElement).dataset.measure;
        const width = Math.ceil(child.getBoundingClientRect().width);
        if (key === 'trigger') triggerWidth = width;
        else if (key === 'more') moreWidth = width;
        else if (key) widths[key as StatusLineSegmentId] = width;
      }
      const next = {
        available: container.clientWidth - 2 * STATUS_LINE_GEAR_RESERVE_PX,
        triggerWidth,
        moreWidth,
        widths,
      };
      setMetrics((prev) => (sameMetrics(prev, next) ? prev : next));
    };
    read();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(read);
    observer.observe(container);
    observer.observe(layer);
    return () => observer.disconnect();
  }, [visibleKey]);

  if (!conversation || !icons || !values) return null;

  // 渲染顺序恒按 statusLineSegments 数组自身顺序（用户拖拽排序的落点），⛔ 不要改回按
  // STATUS_LINE_SEGMENT_IDS 声明序 filter —— 那是旧契约，已被拖拽排序需求反转。
  const contextSegments = conversation.occupancy ? contextBarSegments(conversation.occupancy) : [];
  const visibleSegments = layoutSegments.filter((id) => values[id]);
  const fit = fitStatusLine({
    segments: visibleSegments,
    widths: metrics?.widths,
    available: metrics?.available,
    triggerWidth: metrics?.triggerWidth,
    moreWidth: metrics?.moreWidth,
    mobile: isMobile,
    pinned: isUltraSession && values.usage ? ['usage'] : undefined,
  });
  const rowSegments = visibleSegments.filter(
    (id) => fit.inline.includes(id) || fit.hoverable.includes(id)
  );
  const showDetails = fit.collapsed && visibleSegments.length > 0;
  // 上下文没在行内时，详情按钮直接带上下文百分比，否则只是一个「更多」图标
  const summary = values.context && !fit.inline.includes('context') ? values.context : undefined;

  // 速度段与 token 段在悬停提示/会话统计里多一块详情；速度的平均值已在详情里，行内只留首 token
  const segmentDetail = (id: StatusLineSegmentId): ReactNode => {
    if (id === 'speed' && stats.throughput.avg !== undefined)
      return <ThroughputDetail throughput={stats.throughput} />;
    if (id === 'tokens' && stats.costUsd !== undefined)
      return <CostDetail costUsd={stats.costUsd} />;
    if (id === 'usage' && ultraUsage) return <GoogleAiUltraUsageDetail usage={ultraUsage} />;
    return null;
  };
  const segmentText = (id: StatusLineSegmentId, value: SegmentValue, detail: ReactNode) => {
    if (id === 'usage' && ultraUsage && detail) return formatTokens(ultraUsage.totals.tokens);
    if (id !== 'speed' || !detail) return value.full;
    return stats.ttftAvgMs !== null ? formatTtftFull(t, stats.ttftAvgMs) : '';
  };

  const segmentBody = (id: StatusLineSegmentId, value: SegmentValue) => {
    const Icon = icons[id];
    return (
      <>
        {id === 'context' && value.percent !== undefined ? (
          contextSegments.length > 0 ? (
            <ContextBar segments={contextSegments} />
          ) : (
            <ContextMeter percent={value.percent} critical={Boolean(value.critical)} />
          )
        ) : (
          <Icon className="h-3 w-3 shrink-0 opacity-75" />
        )}
        {value.compact && <span className="truncate">{value.compact}</span>}
      </>
    );
  };
  const segmentClass = (id: StatusLineSegmentId, value: SegmentValue) =>
    cn('relative flex items-center gap-1 text-[11px] tabular-nums', segmentTone(id, value));
  const triggerClass = (value: SegmentValue | undefined) =>
    cn(
      'flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] tabular-nums outline-none hover:bg-muted',
      value ? segmentTone('context', value) : 'text-subtle-foreground'
    );
  const triggerBody = (value: SegmentValue | undefined) =>
    value ? (
      <>
        <Gauge className="h-3 w-3 shrink-0 opacity-75" />
        <span>{value.compact}</span>
      </>
    ) : (
      <Ellipsis className="h-3.5 w-3.5 shrink-0" />
    );

  return (
    <div
      ref={containerRef}
      data-slot="stats-line"
      data-enso="status-line"
      className="group relative flex h-7 items-center justify-center px-1"
    >
      {visibleSegments.length > 0 && (
        <div aria-hidden className="pointer-events-none invisible absolute inset-0 overflow-hidden">
          <div ref={measureRef} className="absolute top-0 left-0 flex w-max">
            {visibleSegments.map((id) => {
              const value = values[id];
              return value ? (
                <span key={id} data-measure={id} className={segmentClass(id, value)}>
                  {segmentBody(id, value)}
                </span>
              ) : null;
            })}
            <span data-measure="trigger" className={triggerClass(values.context)}>
              {triggerBody(values.context)}
            </span>
            <span data-measure="more" className={triggerClass(undefined)}>
              {triggerBody(undefined)}
            </span>
          </div>
        </div>
      )}
      {(rowSegments.length > 0 || showDetails) && (
        <div className="flex min-w-0 flex-nowrap items-center gap-3">
          {rowSegments.map((id) => {
            const value = values[id];
            if (!value) return null;
            const detail = hoveredId === id ? segmentDetail(id) : null;
            const alignEnd = rowSegments.length > 1 && id === rowSegments[rowSegments.length - 1];
            const segment = (
              <span
                title={`${t(SEGMENT_LABEL_KEYS[id])} · ${value.full}`}
                onMouseEnter={() => setHoveredId(id)}
                onMouseLeave={() => setHoveredId((current) => (current === id ? null : current))}
                className={segmentClass(id, value)}
              >
                {segmentBody(id, value)}
                {hoveredId === id && id !== 'context' && (
                  <div
                    style={{ zIndex: Z_INDEX.TOOLTIP }}
                    className={cn(
                      'pointer-events-none absolute bottom-full mb-1.5 overflow-hidden rounded-md border bg-popover px-2.5 py-1.5 text-popover-foreground shadow-md',
                      alignEnd ? 'right-0' : '-translate-x-1/2 left-1/2',
                      detail ? 'w-64' : 'w-max max-w-56'
                    )}
                  >
                    <span className="break-words font-medium">{t(SEGMENT_LABEL_KEYS[id])}</span>
                    <span className="ml-1 break-words text-muted-foreground">
                      {segmentText(id, value, detail)}
                    </span>
                    {detail && <div className="mt-1">{detail}</div>}
                  </div>
                )}
              </span>
            );
            return (
              // 常驻段见 isStatusLineSegmentPinned，其余悬停/聚焦时展开（只展开放得下的），降低常驻噪音
              <span
                key={id}
                className={cn(
                  'shrink-0 items-center',
                  contextOpen || fit.inline.includes(id)
                    ? 'flex'
                    : 'hidden group-focus-within:flex group-hover:flex'
                )}
              >
                {id === 'context' ? (
                  <Popover open={contextOpen} onOpenChange={setContextOpen}>
                    <PopoverTrigger className="rounded-sm outline-none">{segment}</PopoverTrigger>
                    <PopoverPopup side="top" className="w-72 [&_[data-slot=popover-viewport]]:p-0">
                      <ContextInspector
                        occupancy={conversation.occupancy}
                        conversationId={conversation.id}
                        cwd={cwd}
                        inputSplit={inputSplit}
                        onNavigate={() => setContextOpen(false)}
                      />
                    </PopoverPopup>
                  </Popover>
                ) : (
                  segment
                )}
              </span>
            );
          })}
          {showDetails && (
            <Popover open={detailsOpen} onOpenChange={setDetailsOpen}>
              <PopoverTrigger
                data-slot="status-line-details"
                aria-label={t('Session stats')}
                title={t('Session stats')}
                className={triggerClass(summary)}
              >
                {triggerBody(summary)}
              </PopoverTrigger>
              <PopoverPopup side="top" className="w-72 [&_[data-slot=popover-viewport]]:p-0">
                <div data-slot="status-line-details-list" className="py-1">
                  {visibleSegments
                    .filter((id) => id !== 'context')
                    .map((id) => {
                      const value = values[id];
                      if (!value) return null;
                      const Icon = icons[id];
                      const detail = segmentDetail(id);
                      return (
                        <div key={id} className="px-3 py-1.5 text-xs">
                          <div className="flex items-start gap-2">
                            <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                            <span className="shrink-0 text-muted-foreground">
                              {t(SEGMENT_LABEL_KEYS[id])}
                            </span>
                            <span
                              className={cn(
                                'ml-auto min-w-0 break-words text-right tabular-nums',
                                value.critical && 'text-destructive'
                              )}
                            >
                              {segmentText(id, value, detail)}
                            </span>
                          </div>
                          {detail && <div className="mt-1 pl-5.5">{detail}</div>}
                        </div>
                      );
                    })}
                </div>
                {visibleSegments.includes('context') && (
                  <div className="border-t">
                    <ContextInspector
                      occupancy={conversation.occupancy}
                      conversationId={conversation.id}
                      cwd={cwd}
                      inputSplit={inputSplit}
                      onNavigate={() => setDetailsOpen(false)}
                    />
                  </div>
                )}
              </PopoverPopup>
            </Popover>
          )}
        </div>
      )}
      <Popover>
        <PopoverTrigger
          aria-label={t('Status line settings')}
          className="-translate-y-1/2 absolute top-1/2 right-1 flex h-5.5 w-5.5 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground group-hover:opacity-100"
        >
          <Settings2 className="h-3.5 w-3.5" />
        </PopoverTrigger>
        <PopoverPopup side="top" align="end" className="w-72 [&_[data-slot=popover-viewport]]:p-0">
          <StatusLineSettings icons={icons} values={values} />
        </PopoverPopup>
      </Popover>
    </div>
  );
}
