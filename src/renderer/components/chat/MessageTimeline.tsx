import {
  autoCollapseOldTurnsCutoff,
  normalizeAutoCollapseOldTurnsHours,
} from '@shared/autoCollapseOldTurns';
import type { PlanDoc } from '@shared/planMode';
import {
  formatSessionErrorMessage,
  matchGoogleAiUltraMonthlyQuotaError,
} from '@shared/providers/googleAiUltra';
import { normalizePureModeKeepTurns } from '@shared/pureMode';
import { withoutQuoteBlocks } from '@shared/quoteBlock';
import { ArrowDown, LoaderCircle } from 'lucide-react';
import type { CSSProperties, KeyboardEvent, ReactNode, Ref } from 'react';
import {
  Component,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type IndexLocationWithAlign,
  type ListProps,
  Virtuoso,
  type VirtuosoHandle,
} from 'react-virtuoso';
import { SecretaryAvatar } from '@/components/secretary/SecretaryAvatar';
import type { SecretaryFaceModel } from '@/components/secretary/useSecretaryFace';
import { useSecretaryFace } from '@/components/secretary/useSecretaryFace';
import { Button } from '@/components/ui/button';
import { useIsMobile } from '@/hooks/useViewport';
import { useI18n } from '@/i18n';
import { overlayGuardActive } from '@/lib/overlayGuard';
import { cn } from '@/lib/utils';
import { Z_INDEX } from '@/lib/z-index';
import { isLayoutAnimating, useLayoutAnimationStore } from '@/stores/layoutAnimation';
import {
  type HistoryPageChrome,
  historyPageChrome,
  pendingPlanRowKey,
  shouldPrefetchOlderHistory,
  type TimelineItem,
} from '@/stores/sessions/timeline';
import { useSettingsStore } from '@/stores/settings';
import {
  isManualTurnExpansion,
  readAutoCollapseFirstPaint,
  readAutoCollapseOldTurnsFirstPaint,
  readPureModeFirstPaint,
  type TurnCollapseMap,
  turnOverridesFor,
  useTurnCollapseStore,
} from '@/stores/turnCollapse';
import { useChatHost } from './chatHost';
import { EnsoMark } from './EnsoMark';
import { diffFoldMotion, EMPTY_FOLD_MOTION } from './foldMotion';
import { generationElapsedOrigin } from './generationElapsed';
import { ChatSearchHighlightContext } from './highlightQuery';
import { ImageViewBulkButton, ImageViewBulkContext } from './ImageViewBulkMenu';
import {
  imageViewBulkState,
  imageViewCollapseTargets,
  imageViewGroupEnds,
} from './imageViewCollapse';
import { NavRail } from './NavRail';
import { QuoteSelectionButton } from './QuoteSelectionButton';
import {
  isCompactRow,
  isToolStepRow,
  ReplyHeader,
  RetryTurnButton,
  restoreRowIntoView,
  TimelineRow,
  TurnCollapseFooter,
} from './TimelineRow';
import {
  isScrollKey,
  notifyScrollerScroll,
  settleThinkingCollapseAnchor,
  type ThinkingCollapseAnchor,
  ThinkingCollapseProvider,
  type ThinkingCollapseSettleHandle,
} from './thinkingCollapse';
import { HoldTimelinePositionContext } from './timelineFollow';
import { nextTimelineReveal } from './timelineReveal';
import {
  nextTimelineRowOrigin,
  type TimelineRowAnchor,
  virtuosoScrollIndex,
} from './timelineRowOrigin';
import {
  captureScrollAnchor,
  captureScrollAnchors,
  pickExistingScrollAnchor,
  readTimelineScrollState,
  scrollTopForAnchor,
  type TimelineScrollAnchor,
  type TimelineScrollState,
  writeTimelineScrollState,
} from './timelineScrollMemory';
import { type ToolHoldApi, ToolHoldProvider } from './toolHold';
import { REPLY_ROW_KINDS } from './turnMeta';
import { useFoldedTimeline } from './useFoldedTimeline';
import { WelcomeSuggestions } from './WelcomeSuggestions';

/** 消息列/输入区共用的列：阶梯 max-w + 水平 padding。padding 必须在列上而不是 @container 上，否则两侧查询宽度差 2rem，会在断点附近上下错位。宽模式由 globals.css 去掉 max-w。 */
export const CHAT_COL =
  'enso-chat-col mx-auto w-full max-w-2xl px-4 @min-[56rem]:max-w-3xl @min-[72rem]:max-w-4xl @min-[84rem]:max-w-5xl @min-[96rem]:max-w-6xl @min-[112rem]:max-w-7xl';

/** 探后折叠组动效窗口：超过后行重挂（虚拟化滚回）不再重播 */
const FOLD_MOTION_MS = 1000;

/** 压缩状态切换前的锚点：贴底就继续钉底，否则锁住视口顶部第一条可见行。 */
function pickCompactionAnchor(scroller: HTMLElement): {
  anchor: ThinkingCollapseAnchor;
  head: HTMLElement;
  relocate: () => HTMLElement | null;
} | null {
  const captured = captureScrollAnchor(scroller);
  if (!captured) return null;
  const findRow = () =>
    [...scroller.querySelectorAll<HTMLElement>('[data-nav-key]')].find(
      (row) => row.getAttribute('data-nav-key') === captured.key
    ) ?? null;
  const head = findRow();
  if (!head) return null;
  return {
    anchor: {
      scroller,
      offset: captured.offset,
      pinned: false,
      clampOffscreen: false,
    },
    head,
    relocate: findRow,
  };
}

interface FreezeSnapshot {
  clone: HTMLElement;
  rect: { left: number; top: number; width: number; height: number };
  contentWidth: number;
  contentHeight: number;
  scrollTop: number;
  background: string;
}

/** 克隆当前可见滚动视口，供重排期间在帧内遮住旧画面 */
function captureFreezeSnapshot(scroller: HTMLElement): FreezeSnapshot | null {
  const rect = scroller.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const clone = scroller.cloneNode(true) as HTMLElement;
  clone.removeAttribute('data-virtuoso-scroller');
  clone.removeAttribute('data-testid');
  clone.setAttribute('aria-hidden', 'true');
  clone.setAttribute('inert', '');
  clone.querySelectorAll('[id]').forEach((node) => {
    node.removeAttribute('id');
  });
  // 克隆 iframe 会重新加载；遮罩只作静态占位
  clone.querySelectorAll('iframe').forEach((node) => {
    node.removeAttribute('src');
    node.removeAttribute('srcdoc');
  });
  let background = '';
  for (let node: HTMLElement | null = scroller; node; node = node.parentElement) {
    const color = window.getComputedStyle(node).backgroundColor;
    if (color && color !== 'transparent' && color !== 'rgba(0, 0, 0, 0)') {
      background = color;
      break;
    }
  }
  return {
    clone,
    rect: { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
    contentWidth: scroller.clientWidth,
    contentHeight: scroller.clientHeight,
    scrollTop: scroller.scrollTop,
    background: background || 'var(--background, #fff)',
  };
}

function mountFreezeOverlay(
  scroller: HTMLElement,
  freeze: FreezeSnapshot,
  dataEnso: string,
  timeoutMs: number,
  clear: () => void
): { overlay: HTMLElement; timeout: number; cleanup: () => void } {
  const view = scroller.ownerDocument.defaultView ?? window;
  const overlay = scroller.ownerDocument.createElement('div');
  overlay.setAttribute('data-enso', dataEnso);
  overlay.setAttribute('aria-hidden', 'true');
  Object.assign(overlay.style, {
    position: 'fixed',
    left: `${freeze.rect.left}px`,
    top: `${freeze.rect.top}px`,
    width: `${freeze.rect.width}px`,
    height: `${freeze.rect.height}px`,
    zIndex: String(Z_INDEX.MODAL_BACKDROP - 1),
    overflow: 'hidden',
    pointerEvents: 'none',
    containerType: 'inline-size',
    background: freeze.background,
  });
  const inner = freeze.clone;
  Object.assign(inner.style, {
    position: 'absolute',
    left: '0',
    top: '0',
    width: `${freeze.contentWidth}px`,
    height: `${freeze.contentHeight}px`,
    margin: '0',
    overflow: 'hidden',
    pointerEvents: 'none',
  });
  overlay.append(inner);
  scroller.ownerDocument.body.append(overlay);
  inner.scrollTop = freeze.scrollTop;
  const onUser = () => clear();
  const onKeyDown = (event: Event) => {
    if (isScrollKey((event as unknown as { key?: string }).key ?? '')) onUser();
  };
  scroller.addEventListener('wheel', onUser, { passive: true, once: true });
  scroller.addEventListener('touchstart', onUser, { passive: true, once: true });
  scroller.addEventListener('keydown', onKeyDown);
  scroller.ownerDocument?.addEventListener('keydown', onKeyDown);
  return {
    overlay,
    timeout: view.setTimeout(clear, timeoutMs),
    cleanup: () => {
      scroller.removeEventListener('wheel', onUser);
      scroller.removeEventListener('touchstart', onUser);
      scroller.removeEventListener('keydown', onKeyDown);
      scroller.ownerDocument?.removeEventListener('keydown', onKeyDown);
    },
  };
}

/** 空状态容器：挂载后播放错峰入场（texts-reveal，rAF 后加 is-shown 触发过渡） */
function EmptyReveal({ className, children }: { className?: string; children: ReactNode }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setShown(true));
    return () => cancelAnimationFrame(raf);
  }, []);
  return <div className={cn('t-stagger', shown && 'is-shown', className)}>{children}</div>;
}

function SessionErrorText({ error, className }: { error: string; className: string }) {
  const { t } = useI18n();
  const monthly = matchGoogleAiUltraMonthlyQuotaError(error);
  return (
    <p
      className={className}
      data-enso={monthly ? 'google-ultra-quota-error' : undefined}
      title={monthly ? error : undefined}
    >
      {formatSessionErrorMessage(error, t)}
    </p>
  );
}

/** 贴底判定阈值（px）：与旧实现一致，离底 40px 内视为贴底 */
const AT_BOTTOM_THRESHOLD = 40;
/** 滚动纠正的最长时间（ms），与 Virtuoso 滚动重试的上限一致 */
const SCROLL_SETTLE_MS = 1200;
/** 到达顶部一次最多自动连拉几页；纯模式每页行少，避免一拉就是 3-7 页且头部文案反复闪 */
const MAX_AUTO_OLDER_PAGES = 2;

const isScrolledToEnd = (el: HTMLElement) =>
  el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_THRESHOLD;

// 稳定引用。库每次渲染都重发 props；按引用去重的输入不能每次都是新对象。
const INITIAL_TOP_MOST_ITEM_INDEX = { index: 'LAST', align: 'end' } as const;
const VIEWPORT_OVERSCAN = { top: 250, bottom: 250 };

interface TurnSpans {
  /** 行 key → 所属轮次 key */
  owners: ReadonlyMap<string, string>;
  /** 轮次末行 key → 轮次 key */
  ends: ReadonlyMap<string, string>;
}
const NO_TURN_SPANS: TurnSpans = { owners: new Map(), ends: new Map() };
const EMPTY_JUMP_TURN_IDS: ReadonlySet<string> = new Set();

/** 纯模式已接管且当前未展开的旧轮（含无过程行可裁的纯问答旧轮）：不可再按自动折叠收起 */
function isPureStaticTurn(item: Extract<TimelineItem, { kind: 'user' }>): boolean {
  return (
    item.pureTrimmed === true ||
    (item.pureManaged === true && item.pureExpanded !== true && item.pureJumpExpanded !== true)
  );
}

/** 找 key 所在的折叠后行下标；展开工具组里的子行归到组头，提醒聚合里的行不可直接跳 */
function foldedIndexForKey(folded: TimelineItem[], key: string): number {
  const direct = folded.findIndex((item) => item.kind !== 'reminder-turns' && item.key === key);
  if (direct >= 0) return direct;
  return folded.findIndex(
    (item) => item.kind === 'tool-group' && !item.expanded && groupContainsKey(item, key)
  );
}

/** 已展开且可折叠的轮次范围：从该用户行到下一条用户行之前（与 prepareTimeline 的折叠范围一致） */
function expandedCollapsibleTurns(folded: TimelineItem[]): TurnSpans {
  const owners = new Map<string, string>();
  const ends = new Map<string, string>();
  let turn: string | null = null;
  let last: string | null = null;
  const close = () => {
    if (turn && last) ends.set(last, turn);
  };
  for (const item of folded) {
    if (item.kind === 'user' || item.kind === 'reminder-turns' || item.kind === 'plugin-message') {
      // 提醒聚合行与插件投递都是独立轮次边界：它们和回复不属于上面的 user 轮
      close();
      turn =
        item.kind === 'user' &&
        !item.collapsed &&
        item.canCollapse === true &&
        !isPureStaticTurn(item)
          ? item.key
          : null;
      last = null;
      if (turn) owners.set(item.key, turn);
    } else if (turn) {
      owners.set(item.key, turn);
      last = item.key;
    }
  }
  close();
  return { owners, ends };
}

const EDITABLE_TARGET = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';

function TimelineList({ style, ...props }: ListProps) {
  const hidden = style?.visibility === 'hidden';
  const [reveal, setReveal] = useState(false);
  const hiddenSince = useRef<number | null>(null);
  useEffect(() => {
    const next = nextTimelineReveal(Date.now(), hiddenSince.current, hidden, reveal);
    hiddenSince.current = next.hiddenSince;
    if (next.delayMs === null) return;
    const timer = window.setTimeout(() => setReveal(true), next.delayMs);
    return () => window.clearTimeout(timer);
  }, [hidden, reveal]);
  return <div {...props} style={hidden && reveal ? { ...style, visibility: 'visible' } : style} />;
}

export interface MessageTimelineHandle {
  /** 滚到底并恢复跟随（发送消息 / 点回到底部按钮） */
  scrollToBottom(): void;
  /** 单次贴底，不起循环（流式输出跟随，每次内容更新调一次） */
  pinToBottom(): void;
  /** 当前是否贴底（Virtuoso 的判定，比自己算 scrollHeight 可靠） */
  isAtBottom(): boolean;
  /** 非虚拟化模式的滚动容器（手机端分页需要读写 scrollTop 补偿锚点）；虚拟化下为 null */
  getScroller(): HTMLElement | null;
  /** 滚到指定时间线行（会话内搜索） */
  scrollToKey(key: string): void;
}

interface MessageTimelineProps {
  ref?: Ref<MessageTimelineHandle>;
  items: TimelineItem[];
  busy: boolean;
  /** busy 来自加载（冷会话恢复 / 读历史 / 等快照），脚点显示「加载中」而非「生成中」 */
  loading?: boolean;
  /** 会话 running：进行中的最后一轮工具行不折叠 */
  running: boolean;
  /** 本次 running 的起点：脚点「生成中」从这里连续读秒，思考与正文不重置 */
  runStartedAt?: number;
  /** 最近一次可见进展。脚点计时不使用：思考 token 会不断刷新它 */
  lastOutputAt?: number;
  error?: string;
  /** 空态标题（项目名） */
  emptyTitle: string;
  /** 空态副标题；默认「Ask the agent…」，传 '' 隐藏（如委派排队中） */
  emptyDescription?: string;
  /** 空会话建议卡片的点击回调；不传则不显示建议 */
  onSuggestion?: (prompt: string) => void;
  /** 空态语境：秘书会话用秘书的副标题和建议卡片 */
  emptyVariant?: 'project' | 'secretary';
  /** 空时间线且 resume 失败时：再走一遍 jsonl 回放 */
  onRetryResume?: () => void;
  /** 准备超时降级：空态说明「暂无可显示的历史」并给重试入口，不冒充已同步 */
  onRetrySync?: () => void;
  /**
   * 是否虚拟化。移动端置 false：真机实测 Virtuoso 在 WebKit 上跳转到底时，
   * 渲染范围切换的中间态列表变短会被浏览器钳位滚动位置，之后模型再也涨不回去，
   * 末条消息永远差一截露不出来（表现为点「回到底部」滚不到底、画面来回跳）。
   * 手机一次只看一个会话、条数有限，直接全量渲染更可靠。
   */
  virtualize?: boolean;
  /**
   * 滚动接近顶部时回调（带锁存，离开顶部区域后才会再次触发）。
   * 桌面 Virtuoso / 手机全量渲染都走这条：上滑加载更早的历史分页。
   */
  onStartReached?: () => void;
  /** 上滑翻页在途：顶部转圈 */
  historyLoading?: boolean;
  /** 还有更早一页；false = 已到第 0 条，顶部给出到头提示 */
  hasOlder?: boolean;
  /** 翻页游标（已加载的最早绝对下标）：变化即新页已落地 */
  olderCursor?: string | number;
  searchQuery?: string;
  activeHit?: { key: string; nth: number } | null;
  /**
   * 这条时间线自己的会话属于秘书项目。由上层按 conversationId 判定后传进来：
   * 读全局「当前打开的会话」会在切标签的一瞬间与 buildTimeline 的判断不一致。
   */
  secretarySession?: boolean;
  /** 这条时间线所属秘书的脸；不传就用当前聚焦的秘书 */
  secretaryFace?: SecretaryFaceModel;
  /** 这条时间线正在渲染的会话，用来取所属秘书的脸 */
  conversationId?: string;
  /** 按 conversationId 记住并恢复滚动位置；弹窗旁观关掉，免得和主视图互相改位置 */
  rememberScroll?: boolean;
  /** 选中文字可引用到主输入框（只有带主 Composer 的会话视图开） */
  quotable?: boolean;
  /** 是否允许划词发起支线提问 */
  canSideQuestion?: boolean;
  /** 当前待审批计划：开启全文设置时让时间线里对应计划行展开全文 */
  pendingPlan?: PlanDoc;
}

/**
 * 虚拟化消息时间线：Virtuoso 动态测高 + 贴底跟随。
 * 跟随语义（ref-chat-b）：贴底时内容更新自动滚底；用户上滚脱离后停止，滚回底部恢复。
 */
export function MessageTimeline({
  ref,
  items,
  busy,
  loading = false,
  running,
  runStartedAt,
  lastOutputAt,
  error,
  emptyTitle,
  emptyDescription,
  onSuggestion,
  emptyVariant,
  onRetryResume,
  onRetrySync,
  virtualize = true,
  onStartReached,
  historyLoading = false,
  hasOlder,
  olderCursor,
  searchQuery = '',
  activeHit = null,
  secretarySession = false,
  secretaryFace,
  conversationId,
  rememberScroll = true,
  quotable = false,
  canSideQuestion = true,
  pendingPlan,
}: MessageTimelineProps) {
  const { t } = useI18n();
  const host = useChatHost();
  const face = useSecretaryFace(conversationId);
  const secretarySpeaker = secretarySession ? (secretaryFace ?? face) : null;
  const secretaryMark = !host && secretarySpeaker ? secretarySpeaker : null;
  const secretaryChat = secretarySession;
  const virtuosoRef = useRef<VirtuosoHandle>(null);
  const scrollMemoryKey = rememberScroll ? conversationId : undefined;
  const initialScrollState = useRef<TimelineScrollState | undefined>(
    readTimelineScrollState(scrollMemoryKey)
  );
  const savedScroll = initialScrollState.current;
  const initialAtBottom = savedScroll ? savedScroll.atBottom : true;
  const [atBottom, setAtBottom] = useState(initialAtBottom);
  const [positionHeld, setPositionHeld] = useState(false);
  const [fitsViewport, setFitsViewport] = useState(false);
  // ref 镜像：imperative handle 里读，避免闭包拿到旧值
  const atBottomRef = useRef(initialAtBottom);
  /** 还在恢复离开前的位置：此时 DOM 里的位置和贴底判定都不可信 */
  const restorePendingRef = useRef(savedScroll ? !savedScroll.atBottom : false);
  const restoreAnchorRef = useRef<TimelineScrollAnchor | null>(
    savedScroll && !savedScroll.atBottom ? savedScroll.anchor : null
  );
  const initialPositionAppliedRef = useRef(false);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const settleRef = useRef(0);
  const followSettleRef = useRef(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  /** 内容长高贴底纠正中：忽略这段期间的 scroll 误判，避免展开瞬间被当成用户上滚 */
  const pinningRef = useRef(false);
  /** 用户正在/刚触摸过滚动容器：只有这时才允许解除跟随 */
  const userScrollingRef = useRef(false);
  const userScrollTimerRef = useRef(0);
  const holdPositionTimerRef = useRef(0);
  /** 压缩状态行（排队/压缩中/摘要/提示）签名变化时，暂停贴底并按旧锚点补偿布局变化 */
  const compactionChromeRef = useRef<string | null>(null);
  const pendingCompactionSettleRef = useRef<{
    signature: string;
    anchor: ThinkingCollapseAnchor;
    head: HTMLElement;
    relocate?: () => HTMLElement | null;
  } | null>(null);
  const compactionSettleStopRef = useRef<(() => void) | null>(null);
  /** 纯净模式开关/阈值变化时同样暂停贴底并按旧锚点补偿布局变化 */
  const pureModeSignatureRef = useRef<string | null>(null);
  const pureModeLayoutSignatureRef = useRef<string | null>(null);
  const pendingPureModeSettleRef = useRef<{
    signature: string;
    scroller: HTMLElement;
    candidates: { key: string; offset: number }[];
    pinned: boolean;
    oldKeys: string[];
  } | null>(null);
  const previousFoldedKeysRef = useRef<string[]>([]);
  const pureModeSettleStopRef = useRef<ThinkingCollapseSettleHandle | null>(null);
  /**
   * 纯净模式切换会增删大量虚拟行，Virtuoso 的估算/测高要跨帧落定；先冻结旧视口遮盖这 1-3 帧，
   * 等锚点补偿连续稳定后再撤掉，避免中间帧闪动或内容漂移。
   */
  const pendingPureModeFreezeRef = useRef<FreezeSnapshot | null>(null);
  const pureModeOverlayRef = useRef<{
    overlay: HTMLElement;
    timeout: number;
    cleanup: () => void;
  } | null>(null);
  const previousOlderCursorRef = useRef<string | null>(null);
  const pendingPagePrependRef = useRef<{
    scroller: HTMLElement;
    candidates: { key: string; offset: number }[];
    freeze: FreezeSnapshot | null;
  } | null>(null);
  const pagePrependSettleStopRef = useRef<ThinkingCollapseSettleHandle | null>(null);
  const pagePrependCleanupRef = useRef<(() => void) | null>(null);
  const pagePrependOverlayRef = useRef<{
    overlay: HTMLElement;
    timeout: number;
    cleanup: () => void;
  } | null>(null);
  /** 面板宽度动画期间被压下的「非用户离底」：动画结束后补一次单次贴底 */
  const layoutDriftRef = useRef(false);
  const [activeNavKey, setActiveNavKey] = useState<string | null>(null);
  /**
   * 贴底跟随同时受两个条件约束：面板宽度动画期间不跟随（逐帧重排时 Virtuoso 的滚动纠正会与测高互相拉扯），
   * 行内展开/收起暂停贴底（atBottomRef=false）期间也不跟随，否则异步落定的内容仍会把被点行拉走。
   */
  const followChatOutput = useCallback(
    (isAtBottom: boolean) =>
      isAtBottom && atBottomRef.current && !isLayoutAnimating() ? 'auto' : false,
    []
  );

  /*
   * 导航条高亮必须 rAF 合帧后再落状态：Virtuoso 的 rangeChanged 在测量/布局的
   * 同步阶段触发，大会话恢复（初始定位 LAST + 动态测高 + 回放追加）时 startIndex
   * 会在相邻值间震荡，同步 setState 使每次都触发嵌套重渲染→再测量→再回调，
   * 嵌套更新超过 React 上限直接 #185 崩整棵树（启动黑屏）。rAF 回调不在
   * React 更新流程内，天然斩断嵌套链；一帧内多次 rangeChanged 也只落一次。
   */
  const navFrameRef = useRef(0);
  const scheduleActiveNavKey = useCallback((compute: () => string | null) => {
    cancelAnimationFrame(navFrameRef.current);
    navFrameRef.current = requestAnimationFrame(() => setActiveNavKey(compute()));
  }, []);
  useEffect(() => () => cancelAnimationFrame(navFrameRef.current), []);

  // 工具组展开态：会话内记忆（组件随会话 key 重挂自动清零）
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const heldToolsRef = useRef(new Set<string>());
  const [heldOpenTools, setHeldOpenTools] = useState<ReadonlySet<string>>(() => new Set());
  const reportToolHold = useCallback((key: string, held: boolean) => {
    const current = heldToolsRef.current;
    if (held === current.has(key)) return;
    if (held) current.add(key);
    else current.delete(key);
    setHeldOpenTools(new Set(current));
  }, []);
  const toolHold = useRef<ToolHoldApi>({ report: reportToolHold, scroller: scrollerRef });
  toolHold.current.report = reportToolHold;
  const toggleGroup = useCallback((key: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const collapseAllGroups = useCallback(() => {
    setExpandedGroups((prev) => (prev.size === 0 ? prev : new Set()));
  }, []);
  /*
   * 轮次折叠态：用户显式展开/收起过的轮次，按会话存进 localStorage 里的 store。
   * 不能留在本组件 state：切走会话、重开会话、Bot 模式来回切都会重挂整棵时间线，
   * 局部 state 归零后上次的展开/收起就丢了。没有 conversationId 的只读时间线
   *（历史弹窗、旁观预览）仍然只记在本次挂载里，不写进别的会话。
   */
  const storedTurnOverrides = useTurnCollapseStore((s) => s.byConversation[conversationId ?? '']);
  const [localTurnOverrides, setLocalTurnOverrides] = useState<TurnCollapseMap>({});
  const turnOverrides = useMemo(
    () => turnOverridesFor(conversationId ? storedTurnOverrides : localTurnOverrides),
    [conversationId, localTurnOverrides, storedTurnOverrides]
  );
  // 搜索/导航跳转的临时展开只留在本次挂载里：不写 localStorage，也不算纯模式显式展开
  const [jumpExpandedState, setJumpExpandedState] = useState<{
    conversationId: string | undefined;
    ids: ReadonlySet<string>;
  }>(() => ({ conversationId, ids: EMPTY_JUMP_TURN_IDS }));
  const jumpExpandedTurnIds =
    jumpExpandedState.conversationId === conversationId
      ? jumpExpandedState.ids
      : EMPTY_JUMP_TURN_IDS;
  const updateJumpExpanded = useCallback(
    (turnIds: readonly string[], expanded: boolean) => {
      if (turnIds.length === 0) return;
      setJumpExpandedState((prev) => {
        const base = prev.conversationId === conversationId ? prev.ids : EMPTY_JUMP_TURN_IDS;
        const next = new Set(base);
        let changed = false;
        for (const turnId of turnIds) {
          if (expanded) {
            if (!next.has(turnId)) {
              next.add(turnId);
              changed = true;
            }
          } else if (next.delete(turnId)) {
            changed = true;
          }
        }
        if (!changed) return prev;
        return { conversationId, ids: next.size === 0 ? EMPTY_JUMP_TURN_IDS : next };
      });
    },
    [conversationId]
  );
  const effectiveTurnOverrides = useMemo(() => {
    if (jumpExpandedTurnIds.size === 0) return turnOverrides;
    const map = new Map(turnOverrides);
    for (const turnId of jumpExpandedTurnIds) {
      if (!isManualTurnExpansion(map.get(turnId))) {
        map.set(turnId, { collapsed: false, source: 'jump', updatedAt: 0 });
      }
    }
    return map;
  }, [jumpExpandedTurnIds, turnOverrides]);
  /*
   * 自动折叠开关来自 settings，而 settings 走 IPC 异步水合：水合前内存里是默认值 false，
   * 照它渲染会让历史轮次先全部展开、等设置回包再收起——重开会话时那一下闪烁。
   * 首个渲染帧改用 localStorage 里同步镜像的上次值。
   */
  const autoCollapseTurns = useSettingsStore((s) => s.autoCollapseTurns);
  const settingsHydrated = useSyncExternalStore(
    (onChange) => useSettingsStore.persist?.onFinishHydration?.(onChange) ?? (() => {}),
    () => useSettingsStore.persist?.hasHydrated?.() ?? true
  );
  const [autoCollapseFirstPaint, setAutoCollapseFirstPaint] = useState(readAutoCollapseFirstPaint);
  // 快照只管首次水合前：之后别处改设置会触发重读，hasHydrated 在途期间回到 false，不能退回挂载时的旧值
  if (settingsHydrated && autoCollapseFirstPaint !== null) setAutoCollapseFirstPaint(null);
  const collapseCompletedTurns =
    settingsHydrated || autoCollapseFirstPaint === null
      ? autoCollapseTurns
      : autoCollapseFirstPaint;
  const autoCollapseOldTurns = useSettingsStore((s) => s.autoCollapseOldTurns === true);
  const autoCollapseOldTurnsHoursSetting = normalizeAutoCollapseOldTurnsHours(
    useSettingsStore((s) => s.autoCollapseOldTurnsHours)
  );
  const [oldTurnsFirstPaint, setOldTurnsFirstPaint] = useState(readAutoCollapseOldTurnsFirstPaint);
  if (settingsHydrated && oldTurnsFirstPaint !== null) setOldTurnsFirstPaint(null);
  const collapseOldTurns =
    settingsHydrated || oldTurnsFirstPaint === null
      ? autoCollapseOldTurns
      : oldTurnsFirstPaint.enabled;
  const collapseOldTurnsHours =
    settingsHydrated || oldTurnsFirstPaint === null
      ? autoCollapseOldTurnsHoursSetting
      : oldTurnsFirstPaint.hours;
  /*
   * 纯净模式开关与保留轮次同样走 settings 异步水合：首帧先按 localStorage 镜像值渲染，
   * 否则重开会话会先展开全部历史轮次、等设置回包再裁剪闪一下。
   */
  const pureModeEnabledSetting = useSettingsStore((s) => s.pureModeEnabled === true);
  const pureModeKeepTurnsSetting = normalizePureModeKeepTurns(
    useSettingsStore((s) => s.pureModeKeepTurns)
  );
  const [pureModeFirstPaint, setPureModeFirstPaint] = useState(readPureModeFirstPaint);
  if (settingsHydrated && pureModeFirstPaint !== null) setPureModeFirstPaint(null);
  const pureModeEnabled =
    settingsHydrated || pureModeFirstPaint === null
      ? pureModeEnabledSetting
      : pureModeFirstPaint.enabled;
  const pureModeKeepTurns =
    settingsHydrated || pureModeFirstPaint === null
      ? pureModeKeepTurnsSetting
      : pureModeFirstPaint.keepTurns;
  const storedPureModeOverride = useTurnCollapseStore(
    (s) => s.pureModeByConversation[conversationId ?? '']
  );
  const pureModeActive = pureModeEnabled && (storedPureModeOverride ?? true);
  const pureModeSignature = pureModeActive ? `on:${pureModeKeepTurns}` : 'off';
  // 挂载 / 切会话 / 改开关或时限时算一次快照；之后不随新消息重算，也不起实时计时器
  // biome-ignore lint/correctness/useExhaustiveDependencies: conversationId 是切会话时重算快照的信号
  const oldTurnCutoff = useMemo(
    () =>
      collapseOldTurns ? autoCollapseOldTurnsCutoff(Date.now(), collapseOldTurnsHours) : undefined,
    [conversationId, collapseOldTurns, collapseOldTurnsHours]
  );
  const turnCollapseEnabled = collapseCompletedTurns || collapseOldTurns;
  const collapseCompletedActivity = useSettingsStore((s) => s.collapseCompletedActivity);
  const collapseLiveActivity = useSettingsStore((s) => s.collapseLiveActivity);
  const liveActivityFoldDelaySec = useSettingsStore((s) => s.liveActivityFoldDelaySec);
  const compact = useSettingsStore((s) => s.compactReadOnlyTools);
  const autoExpandImageViews = useSettingsStore((s) => s.autoExpandImageViews) !== false;
  const toolRowOverrides = useTurnCollapseStore((s) =>
    conversationId ? s.toolRowsByConversation[conversationId] : undefined
  );
  const imageDefaultCollapsed = !autoExpandImageViews;
  const planPendingKey = useMemo(() => pendingPlanRowKey(items, pendingPlan), [items, pendingPlan]);
  const folded = useFoldedTimeline(items, running, expandedGroups, {
    compact,
    autoCollapseCompletedTurns: collapseCompletedTurns,
    oldTurnCutoff,
    pureModeKeepTurns: pureModeActive ? pureModeKeepTurns : undefined,
    temporaryExpandedTurnIds: jumpExpandedTurnIds,
    pureModeHoldTrimBoundary: pureModeActive && !atBottom && !restorePendingRef.current,
    pendingPlanKey: planPendingKey,
    collapseCompletedActivity,
    collapseLiveActivity,
    liveActivityFoldDelaySec,
    heldOpenTools,
    turnOverrides: effectiveTurnOverrides,
    foldToolOnlyTurns: !host && secretaryChat,
    // 必须与 TimelineRow 的卡片判断同源：卡片不进过程组，工具行照旧折
    readableToolCards: secretaryChat,
  });
  const compactionChromeSignature = useMemo(
    () =>
      items
        .filter(
          (item) =>
            item.kind === 'compaction' ||
            item.kind === 'compaction-notice' ||
            item.kind === 'compaction-progress'
        )
        .map((item) =>
          item.kind === 'compaction-progress'
            ? `${item.kind}:${item.state}`
            : `${item.kind}:${item.key}`
        )
        .join('|'),
    [items]
  );
  // 提交前读旧 DOM：压缩状态行出现/切换/完成时记下贴底或顶部可见行锚点
  if (compactionChromeRef.current === null) {
    compactionChromeRef.current = compactionChromeSignature;
  } else if (compactionChromeRef.current !== compactionChromeSignature) {
    compactionChromeRef.current = compactionChromeSignature;
    const scroller = scrollerRef.current;
    if (scroller && !restorePendingRef.current) {
      const pinned = atBottomRef.current || isScrolledToEnd(scroller);
      const captured = pinned
        ? { anchor: { scroller, offset: 0, pinned: true }, head: scroller }
        : pickCompactionAnchor(scroller);
      pendingCompactionSettleRef.current = captured
        ? { ...captured, signature: compactionChromeSignature }
        : null;
    }
  }
  const collapsibleTurns = useMemo(() => {
    if (!turnCollapseEnabled && !pureModeEnabled) return [];
    // 与 prepareTimeline 的折叠边界保持一致：跳过待投递气泡与 running 中的最后一轮，
    // 避免瞬态 canCollapse=true 时把进行中轮次写入持久化
    const lastUserIndex = running
      ? folded.findLastIndex((item) => item.kind === 'user' && !item.deliveryState)
      : -1;
    const turns: Extract<TimelineItem, { kind: 'user' }>[] = [];
    for (let i = 0; i < folded.length; i++) {
      const item = folded[i];
      if (item.kind !== 'user' || item.canCollapse !== true || item.deliveryState) continue;
      if (isPureStaticTurn(item)) continue;
      if (running && i === lastUserIndex) continue;
      turns.push(item);
    }
    return turns;
  }, [turnCollapseEnabled, pureModeEnabled, folded, running]);
  const collapsibleTurnKeys = useMemo(
    () => collapsibleTurns.map((item) => item.key),
    [collapsibleTurns]
  );
  const lastCollapsibleTurnKey = collapsibleTurns.at(-1)?.key;
  const allTurnsCollapsed =
    collapsibleTurns.length > 0 && collapsibleTurns.every((item) => item.collapsed === true);
  const imageViewTargets = useMemo(
    () => imageViewCollapseTargets(folded, imageDefaultCollapsed),
    [folded, imageDefaultCollapsed]
  );
  const isMobile = useIsMobile();
  const { canExpand, canCollapse } = imageViewBulkState(imageViewTargets, toolRowOverrides);
  const setAllImagesCollapsed = useCallback(
    (targetCollapsed: boolean) => {
      if (!conversationId || imageViewTargets.length === 0) return;
      const byOverride = new Map<boolean | null, string[]>();
      for (const target of imageViewTargets) {
        const override = targetCollapsed === target.defaultCollapsed ? null : targetCollapsed;
        const ids = byOverride.get(override) ?? [];
        ids.push(target.id);
        byOverride.set(override, ids);
      }
      const store = useTurnCollapseStore.getState();
      for (const [override, ids] of byOverride) {
        store.setToolRowsCollapsed(conversationId, ids, override);
      }
    },
    [conversationId, imageViewTargets]
  );
  // 手机由占位条和标题行的长按菜单提供，宽屏由每组图片下面的按钮提供
  const imageBulkActions = useMemo(
    () =>
      isMobile && conversationId
        ? { canExpand, canCollapse, setAllCollapsed: setAllImagesCollapsed }
        : null,
    [isMobile, conversationId, canExpand, canCollapse, setAllImagesCollapsed]
  );
  const imageGroupEnds = useMemo(
    () =>
      isMobile || !conversationId
        ? null
        : imageViewGroupEnds(folded, imageDefaultCollapsed, toolRowOverrides),
    [isMobile, conversationId, folded, imageDefaultCollapsed, toolRowOverrides]
  );
  // 探后折叠组动效：渲染期读上一帧 DOM 量折前跨度（提交后旧行已卸载）
  const foldMotionRef = useRef({
    state: EMPTY_FOLD_MOTION,
    collapse: new Map<string, { at: number; height: number; pair: boolean }>(),
    reveal: new Map<string, number>(),
  });
  const foldChildren = useMemo(() => {
    const motion = foldMotionRef.current;
    const row = (key: string) =>
      scrollerRef.current?.querySelector(`[data-nav-key="${CSS.escape(key)}"]`);
    const diff = diffFoldMotion(motion.state, folded, (from, to) => {
      const top = row(from)?.getBoundingClientRect().top;
      const bottom = row(to)?.getBoundingClientRect().bottom;
      return top === undefined || bottom === undefined ? 0 : bottom - top;
    });
    const now = Date.now();
    motion.state = diff.next;
    for (const { key, ...rest } of diff.collapses) motion.collapse.set(key, { at: now, ...rest });
    for (const key of diff.expands) motion.reveal.set(key, now);
    return diff.children;
  }, [folded]);
  // 原点必须用折叠后的行。未折叠的 key 还在，但 Virtuoso 的 data 已经把它们收进组里。
  const rowAnchor = useRef<TimelineRowAnchor | null>(null);
  const rowEpoch = useRef(0);
  /** Virtuoso 最近一次渲染范围的起点（绝对下标）；重挂后作废 */
  const renderedStartRef = useRef<number | null>(null);
  const foldedKeys = useMemo(() => folded.map((item) => item.key), [folded]);
  const rowOrigin = nextTimelineRowOrigin(rowAnchor.current, foldedKeys);
  rowAnchor.current = rowOrigin.anchor;
  if (rowOrigin.remount) {
    rowEpoch.current += 1;
    renderedStartRef.current = null;
  }
  const firstItemIndex = rowOrigin.firstItemIndex;
  // 虚拟列表翻页前置新行时 Virtuoso 只按 defaultItemHeight 估算补偿，实际行高更高会留下锚点漂移。
  // 渲染期（DOM 还是旧页）记下当前可见行与偏移，提交后按真实 DOM 位置补偿。
  const cursorKey = olderCursor === undefined ? '' : String(olderCursor);
  if (previousOlderCursorRef.current === null) {
    previousOlderCursorRef.current = cursorKey;
  } else if (previousOlderCursorRef.current !== cursorKey) {
    previousOlderCursorRef.current = cursorKey;
    const scroller = scrollerRef.current;
    if (virtualize && scroller && !restorePendingRef.current) {
      const viewTop = scroller.getBoundingClientRect().top;
      const candidates: { key: string; offset: number }[] = [];
      for (const row of scroller.querySelectorAll<HTMLElement>('[data-nav-key]')) {
        const rect = row.getBoundingClientRect();
        if (rect.bottom <= viewTop) continue;
        const key = row.getAttribute('data-nav-key');
        if (!key) continue;
        candidates.push({ key, offset: rect.top - viewTop });
        if (candidates.length >= 16) break;
      }
      if (candidates.length > 0) {
        pendingPagePrependRef.current = {
          scroller,
          candidates,
          freeze: virtualize ? captureFreezeSnapshot(scroller) : null,
        };
      }
    }
  }
  /*
   * 虚拟化列表的初始定位：底部会话/首次打开仍用 LAST；从非底部位置切回时用锚点行
   * （找不到锚点就退回保存的像素位置），避免 LAST 把用户拉回底部。
   * 只在本次挂载首次有内容时算一次，后续 rowEpoch 重挂恢复默认 LAST。
   */
  const initialVirtualIndexRef = useRef<{
    epoch: number;
    value: IndexLocationWithAlign | number;
  } | null>(null);
  if (!initialVirtualIndexRef.current && folded.length > 0) {
    const saved = initialScrollState.current;
    if (saved && !saved.atBottom) {
      const anchor = saved.anchor;
      const resolved = pickExistingScrollAnchor([anchor, ...(saved.candidates ?? [])], (key) =>
        foldedIndexForKey(folded, key)
      );
      let target: { index: number; offset: number } | null = resolved
        ? { index: resolved.index, offset: resolved.anchor.offset }
        : null;
      if (!target && anchor) {
        // 锚点行被纯净裁剪/折叠吃掉时，回到原始时间线里找它前后最近的仍然存在的行
        const rawIndex = items.findIndex((item) => item.key === anchor.key);
        if (rawIndex >= 0) {
          for (let delta = 1; delta < items.length && !target; delta += 1) {
            for (const candidate of [rawIndex + delta, rawIndex - delta]) {
              if (candidate < 0 || candidate >= items.length) continue;
              const index = foldedIndexForKey(folded, items[candidate].key);
              if (index < 0) continue;
              target = { index, offset: anchor.offset };
              break;
            }
          }
        }
      }
      initialVirtualIndexRef.current = {
        epoch: rowEpoch.current,
        value: target
          ? {
              index: virtuosoScrollIndex(firstItemIndex, target.index),
              align: 'start',
              offset: -target.offset,
            }
          : { index: 0, align: 'start', offset: saved.scrollTop },
      };
    } else {
      initialVirtualIndexRef.current = {
        epoch: rowEpoch.current,
        value: INITIAL_TOP_MOST_ITEM_INDEX,
      };
    }
  }
  const initialTopMostItemIndex =
    initialVirtualIndexRef.current && initialVirtualIndexRef.current.epoch === rowEpoch.current
      ? initialVirtualIndexRef.current.value
      : INITIAL_TOP_MOST_ITEM_INDEX;
  // 提交前读旧 DOM：纯净模式开关/阈值变化时记下锚点，供提交后帧内补偿
  if (pureModeSignatureRef.current === null) {
    pureModeSignatureRef.current = pureModeSignature;
  } else if (pureModeSignatureRef.current !== pureModeSignature) {
    pureModeSignatureRef.current = pureModeSignature;
    let captured: Omit<
      NonNullable<typeof pendingPureModeSettleRef.current>,
      'signature' | 'oldKeys'
    > | null = null;
    const scroller = scrollerRef.current;
    if (scroller && !restorePendingRef.current) {
      const pinned = atBottomRef.current || isScrolledToEnd(scroller);
      const viewTop = scroller.getBoundingClientRect().top;
      const candidates: { key: string; offset: number }[] = [];
      for (const row of scroller.querySelectorAll<HTMLElement>('[data-nav-key]')) {
        const rect = row.getBoundingClientRect();
        const key = row.getAttribute('data-nav-key');
        if (rect.bottom <= viewTop || !key) continue;
        candidates.push({ key, offset: rect.top - viewTop });
        if (candidates.length >= 16) break;
      }
      if (candidates.length > 0) captured = { scroller, candidates, pinned: false };
      else if (pinned) captured = { scroller, candidates: [], pinned: true };
    }
    pendingPureModeSettleRef.current = captured
      ? { ...captured, signature: pureModeSignature, oldKeys: previousFoldedKeysRef.current }
      : null;
    pendingPureModeFreezeRef.current = null;
    // 虚拟列表：先克隆当前可见滚动视口（连同 @container 容器尺寸），提交后在帧内遮住重排
    if (captured && virtualize) {
      pendingPureModeFreezeRef.current = captureFreezeSnapshot(captured.scroller);
    }
  }
  previousFoldedKeysRef.current = foldedKeys;
  /** 行 key → 轮次标识。折叠态按轮次标识存：老代轮次的行 key 会随上滑翻页重新编号 */
  const turnIdByRow = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) {
      if (item.kind === 'user') map.set(item.key, item.turnId ?? item.key);
    }
    return map;
  }, [items]);
  const turnIdByRowRef = useRef(turnIdByRow);
  turnIdByRowRef.current = turnIdByRow;
  // 引用必须稳定：TimelineRow 的 memo 比较不含回调
  const setTurnCollapsed = useCallback(
    (key: string, collapsed: boolean | null, source: 'manual' | 'jump' | 'batch' = 'manual') => {
      const turnId = turnIdByRowRef.current.get(key) ?? key;
      updateJumpExpanded([turnId], false);
      if (conversationId) {
        const store = useTurnCollapseStore.getState();
        if (collapsed === null) store.clearTurnCollapsed(conversationId, turnId);
        else store.setTurnCollapsed(conversationId, turnId, collapsed, source);
        return;
      }
      setLocalTurnOverrides((prev) => {
        if (collapsed === null) {
          if (!(turnId in prev)) return prev;
          const next = { ...prev };
          delete next[turnId];
          return next;
        }
        const existing = prev[turnId];
        if (existing?.collapsed === collapsed && existing.source === source) return prev;
        return {
          ...prev,
          [turnId]: { collapsed, source, updatedAt: Date.now() },
        };
      });
    },
    [conversationId, updateJumpExpanded]
  );
  const setTurnsCollapsed = useCallback(
    (keys: readonly string[], collapsed: boolean) => {
      if (keys.length === 0) return;
      const turnIds = keys.map((key) => turnIdByRowRef.current.get(key) ?? key);
      updateJumpExpanded(turnIds, false);
      if (conversationId) {
        useTurnCollapseStore
          .getState()
          .setTurnsCollapsed(conversationId, turnIds, collapsed, 'batch');
        return;
      }
      setLocalTurnOverrides((prev) => {
        let changed = false;
        const next = { ...prev };
        const now = Date.now();
        for (const turnId of turnIds) {
          const existing = next[turnId];
          if (existing?.collapsed === collapsed && existing.source === 'batch') continue;
          next[turnId] = { collapsed, source: 'batch', updatedAt: now };
          changed = true;
        }
        return changed ? next : prev;
      });
    },
    [conversationId, updateJumpExpanded]
  );
  const turnSpans = useMemo(
    () =>
      turnCollapseEnabled || pureModeEnabled ? expandedCollapsibleTurns(folded) : NO_TURN_SPANS,
    [turnCollapseEnabled, pureModeEnabled, folded]
  );
  /** 从轮次末尾或 Esc 收起后，待把该轮用户行拉回视口 */
  const restoreTurnRef = useRef<{ key: string; align: 'nearest' | 'start' } | null>(null);

  // 导航条数据：每条 user 轮次 + 其后首个回答摘要
  const navItems = useMemo(() => {
    const result: { key: string; question: string; answer: string }[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind !== 'user') continue;
      let answer = '';
      for (let j = i + 1; j < items.length; j++) {
        const next = items[j];
        if (next.kind === 'user') break;
        if (next.kind === 'text') {
          answer = next.text;
          break;
        }
      }
      result.push({ key: item.key, question: withoutQuoteBlocks(item.text) || '[image]', answer });
    }
    return result;
  }, [items]);

  /** 单次贴底：只在确实没贴底时写，贴住后不再碰 scrollTop（反复写会与 Virtuoso 自身的滚动纠正打架） */
  const pinToBottom = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2) {
      pinningRef.current = true;
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, []);

  const applySavedScroll = useCallback(
    (
      state: Extract<TimelineScrollState, { atBottom: false }>,
      scrollerOverride?: HTMLElement | null
    ): boolean => {
      const scroller = scrollerOverride ?? scrollerRef.current;
      if (!scroller) return false;
      for (const anchor of [state.anchor, ...(state.candidates ?? [])]) {
        if (!anchor) continue;
        const target = scrollTopForAnchor(scroller, anchor);
        if (target === null) continue;
        scroller.scrollTop = target;
        restoreAnchorRef.current = anchor;
        return true;
      }
      scroller.scrollTop = state.scrollTop;
      restoreAnchorRef.current = null;
      return true;
    },
    []
  );

  const saveScrollState = useCallback(() => {
    // 位置还没恢复完就又切走：之前记住的仍然有效
    if (!scrollMemoryKey || restorePendingRef.current) return;
    const scroller = scrollerRef.current;
    // 内容还没挂载（加载态）时不要把之前记住的位置覆盖成默认值
    if (!scroller) return;
    if (atBottomRef.current) {
      writeTimelineScrollState(scrollMemoryKey, { atBottom: true });
      return;
    }
    const candidates = captureScrollAnchors(scroller);
    writeTimelineScrollState(scrollMemoryKey, {
      atBottom: false,
      anchor: candidates[0] ?? captureScrollAnchor(scroller),
      candidates,
      scrollTop: scroller.scrollTop,
    });
  }, [scrollMemoryKey]);
  useLayoutEffect(() => () => saveScrollState(), [saveScrollState]);

  /*
   * 滚到底：Virtuoso 动态测高会在滚动后继续修正总高（窄屏换行远多于估算、iOS 测量更慢），
   * 一次写不到位，得持续纠正到高度稳定。三个约束缺一不可，否则表现为屏幕闪烁：
   * 单飞——不取消旧循环的话，流式输出期间每次更新都起一个，叠在一起抢同一个 scrollTop；
   * 只在没贴底时写——贴住后循环空转也不会再动画面；
   * 不混用 scrollToIndex——它算出的落点与直接写 scrollTop 不一致，同帧调用会来回拉扯。
   */
  const scrollToBottom = useCallback(() => {
    restoreAnchorRef.current = null;
    restorePendingRef.current = false;
    cancelAnimationFrame(settleRef.current);
    const deadline = Date.now() + SCROLL_SETTLE_MS;
    // 用户一碰屏幕就交还控制权：真机上 iOS 的惯性滚动与我们的纠正会互相打架，
    // 表现为持续闪烁；有这道闸，最坏情况下一次触摸即可终止。
    // scroller 惰性读取：换会话重挂时子节点 ref 先于父级赋值，首帧可能还是 null。
    let bound: HTMLElement | null = null;
    const abort = () => {
      cancelAnimationFrame(settleRef.current);
      pinningRef.current = false;
      bound?.removeEventListener('touchstart', abort);
      bound?.removeEventListener('wheel', abort);
    };

    const settle = () => {
      if (userScrollingRef.current) {
        abort();
        return;
      }
      if (!bound && scrollerRef.current) {
        bound = scrollerRef.current;
        bound.addEventListener('touchstart', abort, { passive: true, once: true });
        bound.addEventListener('wheel', abort, { passive: true, once: true });
      }
      pinToBottom();
      // 纠正期间保持贴底判定：iOS 首帧写 scrollTop 会被布局钳位，
      // 钳位触发的 scroll 事件会把 atBottom 误判成 false、中断跟随。
      // ref 与状态必须一起归位：只改 ref 会留下幽灵「回到底部」按钮
      // （状态驱动按钮，同值 setState 被 React 跳过，无额外重渲染）。
      atBottomRef.current = true;
      setAtBottom(true);
      if (Date.now() < deadline) settleRef.current = requestAnimationFrame(settle);
      else abort();
    };
    settle();

    setAtBottom(true);
    atBottomRef.current = true;
  }, [pinToBottom]);
  useEffect(
    () => () => {
      cancelAnimationFrame(settleRef.current);
      cancelAnimationFrame(followSettleRef.current);
      window.clearTimeout(userScrollTimerRef.current);
      window.clearTimeout(holdPositionTimerRef.current);
      compactionSettleStopRef.current?.();
      compactionSettleStopRef.current = null;
      pureModeSettleStopRef.current?.();
      pureModeSettleStopRef.current = null;
      pagePrependSettleStopRef.current?.();
      pagePrependSettleStopRef.current = null;
      pagePrependCleanupRef.current?.();
      pagePrependCleanupRef.current = null;
      const overlay = pureModeOverlayRef.current;
      if (overlay) {
        pureModeOverlayRef.current = null;
        window.clearTimeout(overlay.timeout);
        overlay.cleanup();
        overlay.overlay.remove();
      }
      const pageOverlay = pagePrependOverlayRef.current;
      if (pageOverlay) {
        pagePrependOverlayRef.current = null;
        window.clearTimeout(pageOverlay.timeout);
        pageOverlay.cleanup();
        pageOverlay.overlay.remove();
      }
    },
    []
  );

  /*
   * 右侧面板开合时聊天区逐帧变宽/变窄，Virtuoso 每帧重测行高；此时再起贴底循环就是闪烁源。
   * 动画开始停掉进行中的纠正；结束后若期间被挤离底且仍贴底，按流式跟随的单次贴底归位，
   * 否则 Virtuoso 内部已判离底，后续输出不再跟随，也不会出现「回到底部」。
   */
  useEffect(
    () =>
      useLayoutAnimationStore.subscribe(({ active }, prev) => {
        if (active === prev.active) return;
        if (active) {
          cancelAnimationFrame(settleRef.current);
          cancelAnimationFrame(followSettleRef.current);
          pinningRef.current = false;
          return;
        }
        const drifted = layoutDriftRef.current;
        layoutDriftRef.current = false;
        if (drifted && atBottomRef.current && !userScrollingRef.current) pinToBottom();
      }),
    [pinToBottom]
  );

  /** 用户滚动意图（滚轮/触摸/键盘/拖滚动条）：只有这期间的离底才算用户上滚，两条渲染路径共用 */
  const holdUserScroll = () => {
    restoreAnchorRef.current = null;
    restorePendingRef.current = false;
    userScrollingRef.current = true;
    window.clearTimeout(userScrollTimerRef.current);
  };
  const releaseUserScroll = () => {
    window.clearTimeout(userScrollTimerRef.current);
    userScrollTimerRef.current = window.setTimeout(() => {
      userScrollingRef.current = false;
    }, 400);
  };
  const markUserScroll = () => {
    holdUserScroll();
    releaseUserScroll();
  };
  const navRows = (): HTMLElement[] => [
    ...(scrollerRef.current?.querySelectorAll<HTMLElement>('[data-nav-key]') ?? []),
  ];
  const collapseTurn = (key: string) => {
    // 收起后的回位滚动属于用户操作，不能被贴底纠正拉回去
    markUserScroll();
    restoreTurnRef.current = { key, align: 'nearest' };
    const row = folded.find(
      (item): item is Extract<TimelineItem, { kind: 'user' }> =>
        item.kind === 'user' && item.key === key
    );
    // 纯净展开/跳转临时展开的收起回到纯裁剪，不写成折叠条把结论藏掉
    if (row && (row.pureManaged || row.pureExpanded || row.pureJumpExpanded || row.pureTrimmed)) {
      setTurnCollapsed(key, null);
      return;
    }
    setTurnCollapsed(key, true);
  };
  const turnCollapseAllRef = useRef({
    keys: collapsibleTurnKeys,
    allCollapsed: allTurnsCollapsed,
    lastKey: lastCollapsibleTurnKey,
  });
  turnCollapseAllRef.current = {
    keys: collapsibleTurnKeys,
    allCollapsed: allTurnsCollapsed,
    lastKey: lastCollapsibleTurnKey,
  };
  const collapseTurnOnEscape = (e: KeyboardEvent<HTMLDivElement>) => {
    if (
      !turnCollapseEnabled ||
      e.key !== 'Escape' ||
      e.defaultPrevented ||
      turnSpans.owners.size === 0
    )
      return;
    const scroller = scrollerRef.current;
    const target = e.target as HTMLElement;
    if (!scroller?.contains(target) || target.closest?.(EDITABLE_TARGET)) return;
    // 图片预览、Mermaid 全屏等模态浮层持有 overlay guard，Esc 归它们
    if (overlayGuardActive() || document.querySelector('[role="dialog"], [role="alertdialog"]')) {
      return;
    }
    const viewport = scroller.getBoundingClientRect();
    for (const row of navRows()) {
      const turn = turnSpans.owners.get(row.getAttribute('data-nav-key') ?? '');
      if (!turn) continue;
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      // 会话内搜索、侧栏全屏等窗口级 Esc 在 React 之后才执行：排到窗口监听最后，没人认领再收起
      const native = e.nativeEvent;
      window.addEventListener(
        'keydown',
        (event) => {
          if (event !== native || event.defaultPrevented) return;
          event.preventDefault();
          collapseTurn(turn);
        },
        { once: true }
      );
      return;
    }
  };
  /** 程序跳转（导航/搜索）主动离底：先解除跟随，否则离底会被当成内容收缩拉回底部 */
  const releaseFollow = () => {
    restoreAnchorRef.current = null;
    restorePendingRef.current = false;
    cancelAnimationFrame(settleRef.current);
    cancelAnimationFrame(followSettleRef.current);
    pinningRef.current = false;
    atBottomRef.current = false;
    setAtBottom(false);
  };
  /** 行内展开/收起期间停掉贴底，刚点的那一行留在原位；高度落定后再按实际位置决定要不要继续跟随 */
  const holdPosition = useCallback((holdMs = 1000) => {
    restoreAnchorRef.current = null;
    cancelAnimationFrame(settleRef.current);
    cancelAnimationFrame(followSettleRef.current);
    pinningRef.current = false;
    atBottomRef.current = false;
    setPositionHeld(true);
    window.clearTimeout(holdPositionTimerRef.current);
    holdPositionTimerRef.current = window.setTimeout(() => {
      setPositionHeld(false);
      const scroller = scrollerRef.current;
      if (!scroller) return;
      atBottomRef.current = isScrolledToEnd(scroller);
      setAtBottom(atBottomRef.current);
    }, holdMs);
  }, []);
  const clearPureModeOverlay = useCallback(() => {
    const current = pureModeOverlayRef.current;
    if (!current) return;
    pureModeOverlayRef.current = null;
    window.clearTimeout(current.timeout);
    current.cleanup();
    current.overlay.remove();
  }, []);
  const clearPagePrependOverlay = useCallback(() => {
    const current = pagePrependOverlayRef.current;
    if (!current) return;
    pagePrependOverlayRef.current = null;
    window.clearTimeout(current.timeout);
    current.cleanup();
    current.overlay.remove();
  }, []);
  useLayoutEffect(() => {
    const pending = pendingCompactionSettleRef.current;
    if (!pending || pending.signature !== compactionChromeSignature) return;
    pendingCompactionSettleRef.current = null;
    holdPosition(350);
    compactionSettleStopRef.current?.();
    compactionSettleStopRef.current = settleThinkingCollapseAnchor(
      pending.anchor,
      pending.head,
      pending.relocate
    );
  }, [compactionChromeSignature, holdPosition]);
  useLayoutEffect(() => {
    if (pureModeLayoutSignatureRef.current !== pureModeSignature) {
      pureModeLayoutSignatureRef.current = pureModeSignature;
      pureModeSettleStopRef.current?.();
      pureModeSettleStopRef.current = null;
      clearPureModeOverlay();
      pagePrependCleanupRef.current?.();
      pagePrependCleanupRef.current = null;
      clearPagePrependOverlay();
    }
    const pending = pendingPureModeSettleRef.current;
    if (!pending || pending.signature !== pureModeSignature) return;
    pendingPureModeSettleRef.current = null;
    const scroller = scrollerRef.current ?? pending.scroller;
    const freeze = pendingPureModeFreezeRef.current;
    pendingPureModeFreezeRef.current = null;
    const settleOptions = freeze ? { onSettled: clearPureModeOverlay } : undefined;
    if (freeze) {
      pureModeOverlayRef.current = mountFreezeOverlay(
        scroller,
        freeze,
        'pure-mode-freeze',
        350,
        clearPureModeOverlay
      );
    }
    if (pending.pinned && pending.candidates.length === 0) {
      holdPosition();
      pureModeSettleStopRef.current = settleThinkingCollapseAnchor(
        { scroller, offset: 0, pinned: true },
        scroller,
        undefined,
        settleOptions
      );
      return;
    }
    holdPosition();
    const indexByKey = new Map(foldedKeys.map((key, index) => [key, index]));
    let candidate = pending.candidates.find((entry) => indexByKey.has(entry.key));
    if (!candidate) {
      const oldKeys = pending.oldKeys;
      const oldIndexByKey = new Map(oldKeys.map((key, index) => [key, index]));
      let fallbackKey: string | null = null;
      for (const entry of pending.candidates) {
        const oldIndex = oldIndexByKey.get(entry.key);
        if (oldIndex === undefined) continue;
        for (let i = oldIndex + 1; i < oldKeys.length && !fallbackKey; i++) {
          if (indexByKey.has(oldKeys[i])) fallbackKey = oldKeys[i];
        }
        for (let i = oldIndex - 1; i >= 0 && !fallbackKey; i--) {
          if (indexByKey.has(oldKeys[i])) fallbackKey = oldKeys[i];
        }
        if (fallbackKey) break;
      }
      if (fallbackKey) candidate = { key: fallbackKey, offset: 16 };
    }
    if (!candidate) {
      pureModeSettleStopRef.current = settleThinkingCollapseAnchor(
        { scroller, offset: 0, pinned: true },
        scroller,
        undefined,
        settleOptions
      );
      return;
    }
    const targetKey = candidate.key;
    const targetOffset = candidate.offset;
    const targetIndex = indexByKey.get(targetKey) ?? -1;
    const findRow = () =>
      [...scroller.querySelectorAll<HTMLElement>('[data-nav-key]')].find(
        (row) => row.getAttribute('data-nav-key') === targetKey
      ) ?? null;
    if (virtualize) {
      let lastScrollCall = 0;
      const requestScroll = () => {
        if (targetIndex < 0) return;
        const now = Date.now();
        if (now - lastScrollCall < 80) return;
        lastScrollCall = now;
        virtuosoRef.current?.scrollToIndex({
          index: virtuosoScrollIndex(firstItemIndex, targetIndex),
          align: 'start',
          offset: -targetOffset,
        });
      };
      const row = findRow();
      pureModeSettleStopRef.current = settleThinkingCollapseAnchor(
        { scroller, offset: targetOffset, pinned: false, clampOffscreen: false },
        row ?? scroller.ownerDocument.createElement('div'),
        findRow,
        { ...settleOptions, onMissing: requestScroll }
      );
      if (!row) requestScroll();
      notifyScrollerScroll(scroller);
      return;
    }
    const row = findRow();
    if (row) {
      pureModeSettleStopRef.current = settleThinkingCollapseAnchor(
        { scroller, offset: targetOffset, pinned: false, clampOffscreen: false },
        row,
        findRow,
        settleOptions
      );
    }
  }, [
    pureModeSignature,
    holdPosition,
    foldedKeys,
    virtualize,
    firstItemIndex,
    clearPureModeOverlay,
    clearPagePrependOverlay,
  ]);
  // 新页提交后按旧视口锚点把行放回原位；Virtuoso 的估算滚动在 rAF 里，settle 会隔任务跟上并等测高落定
  useLayoutEffect(() => {
    const pending = pendingPagePrependRef.current;
    if (!pending) return;
    pendingPagePrependRef.current = null;
    pagePrependCleanupRef.current?.();
    pagePrependCleanupRef.current = null;
    clearPagePrependOverlay();
    pureModeSettleStopRef.current?.();
    pureModeSettleStopRef.current = null;
    clearPureModeOverlay();
    if (!virtualize) return;
    const scroller = scrollerRef.current ?? pending.scroller;
    if (!scroller) return;
    const target = pending.candidates.find(
      (candidate) => foldedIndexForKey(folded, candidate.key) >= 0
    );
    if (!target) return;
    const targetIndex = foldedIndexForKey(folded, target.key);
    const findRow = () =>
      [...scroller.querySelectorAll<HTMLElement>('[data-nav-key]')].find(
        (row) => row.getAttribute('data-nav-key') === target.key
      ) ?? null;
    let lastScrollCall = 0;
    const requestScroll = () => {
      if (targetIndex < 0) return;
      const now = Date.now();
      if (now - lastScrollCall < 80) return;
      lastScrollCall = now;
      virtuosoRef.current?.scrollToIndex({
        index: virtuosoScrollIndex(firstItemIndex, targetIndex),
        align: 'start',
        offset: -target.offset,
      });
    };
    const row = findRow();
    if (pending.freeze) {
      pagePrependOverlayRef.current = mountFreezeOverlay(
        scroller,
        pending.freeze,
        'pure-mode-page-freeze',
        600,
        clearPagePrependOverlay
      );
    }
    let mutationObserver: MutationObserver | null = null;
    let observerNeeded = true;
    const disconnectObserver = () => {
      observerNeeded = false;
      mutationObserver?.disconnect();
      mutationObserver = null;
    };
    const handleSettled = () => {
      disconnectObserver();
      if (pending.freeze) clearPagePrependOverlay();
    };
    const handleStop = () => {
      disconnectObserver();
      clearPagePrependOverlay();
    };
    pagePrependSettleStopRef.current = settleThinkingCollapseAnchor(
      { scroller, offset: target.offset, pinned: false, clampOffscreen: false },
      row ?? scroller.ownerDocument.createElement('div'),
      findRow,
      {
        onMissing: requestScroll,
        onSettled: handleSettled,
        onStop: handleStop,
      }
    );
    // Virtuoso 的 data 更新可能晚于父级 layout effect 一帧；DOM 变更微任务里再校准一次，赶在绘制前
    if (observerNeeded && typeof MutationObserver === 'function') {
      mutationObserver = new MutationObserver(() => {
        pagePrependSettleStopRef.current?.kick();
      });
      mutationObserver.observe(scroller, { childList: true, subtree: true });
    }
    pagePrependCleanupRef.current = () => {
      disconnectObserver();
      pagePrependSettleStopRef.current?.();
      pagePrependSettleStopRef.current = null;
    };
    if (!row) requestScroll();
    notifyScrollerScroll(scroller);
  }, [folded, firstItemIndex, virtualize, clearPagePrependOverlay, clearPureModeOverlay]);
  const toggleAllTurns = () => {
    const { keys, allCollapsed, lastKey } = turnCollapseAllRef.current;
    if (keys.length === 0) return;
    markUserScroll();
    holdPosition();
    restoreTurnRef.current = lastKey
      ? { key: lastKey, align: allCollapsed ? 'start' : 'nearest' }
      : null;
    const targetCollapsed = !allCollapsed;
    if (pureModeActive) {
      // 纯净模式批量操作：旧轮保持纯裁剪，只展开/收起最近完整轮次；手动纯展开也回到纯裁剪
      const pureKeys: string[] = [];
      const normalKeys: string[] = [];
      for (const key of keys) {
        const item = folded.find(
          (row): row is Extract<TimelineItem, { kind: 'user' }> =>
            row.kind === 'user' && row.key === key
        );
        if (
          item &&
          (item.pureManaged || item.pureTrimmed || item.pureExpanded || item.pureJumpExpanded)
        ) {
          pureKeys.push(key);
        } else {
          normalKeys.push(key);
        }
      }
      for (const key of pureKeys) setTurnCollapsed(key, null);
      if (normalKeys.length > 0) setTurnsCollapsed(normalKeys, targetCollapsed);
      return;
    }
    setTurnsCollapsed(keys, targetCollapsed);
  };
  /*
   * 全量渲染下的跟随：内容常在提交之后才继续长高（markdown 渲染、代码高亮、图片），
   * 只在数据变化时贴一次会漏掉这部分，一旦漏出超过贴底阈值就判定为“用户已上滚”，
   * 跟随就此中断。盯住内容高度，长高即补贴底。
   * 用回调 ref 而非 effect：挂载时快照往往还没到（列表是加载态、节点不存在），
   * effect 只跑一次会永远绑不上。
   */
  const attachContent = useCallback(
    (el: HTMLDivElement | null) => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      if (!el) return;
      const observer = new ResizeObserver(() => {
        if (!atBottomRef.current && !pinningRef.current) {
          // 恢复非底部位置后，上方内容（图片/markdown）异步撑高时按锚点补正，避免视口漂移
          const anchor = restoreAnchorRef.current;
          if (anchor && !userScrollingRef.current) {
            const scroller = scrollerRef.current;
            if (scroller) {
              const target = scrollTopForAnchor(scroller, anchor);
              if (target !== null) scroller.scrollTop = target;
            }
          }
          return;
        }
        /*
         * 末条 edit/write 默认展开时高度一次涨几百 px。overflow-anchor 会钉住工具头，
         * 单次写 scrollTop 又可能被 iOS 钳在半截；钳位 scroll 再把 atBottom 打成 false，
         * 跟随停在工具开头、底下还露一截。短帧跟贴，避免每次流式增高都重启 1.2s 循环。
         */
        cancelAnimationFrame(followSettleRef.current);
        let frames = 8;
        const tick = () => {
          pinToBottom();
          const scroller = scrollerRef.current;
          const leftover = scroller
            ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
            : 0;
          if (leftover <= 2) return;
          if (--frames > 0) followSettleRef.current = requestAnimationFrame(tick);
          else scrollToBottom();
        };
        tick();
      });
      observer.observe(el);
      observerRef.current = observer;
    },
    [pinToBottom, scrollToBottom]
  );
  /*
   * 内容挂载 = 换会话重挂或快照首次到达。放在 layout effect 而不是子 ref 回调：
   * 此时父滚动容器 ref 已赋值，可直接定位；StrictMode 双调用时只执行一次。
   * 非底部会话恢复原位置，其余仍用纠正循环贴底（iOS 首帧钳位后靠循环补到位）。
   */
  useLayoutEffect(() => {
    if (virtualize || items.length === 0) {
      initialPositionAppliedRef.current = false;
      return;
    }
    if (initialPositionAppliedRef.current) return;
    const saved = initialScrollState.current;
    if (restorePendingRef.current && saved && !saved.atBottom) {
      if (!applySavedScroll(saved, scrollerRef.current)) return;
      restorePendingRef.current = false;
      // 锚点行没了、内容也变短：旧像素位置落到了底部，按贴底继续跟随
      if (!restoreAnchorRef.current && scrollerRef.current && isScrolledToEnd(scrollerRef.current))
        scrollToBottom();
    } else {
      scrollToBottom();
    }
    initialPositionAppliedRef.current = true;
  }, [virtualize, items.length, applySavedScroll, scrollToBottom]);
  /*
   * 虚拟列表自己分几帧定位，期间按估算行高算出的贴底不可信（见 atBottomStateChange）。
   * 等它定位完再按真实高度判定一次。
   */
  const hasItems = items.length > 0;
  useEffect(() => {
    if (!virtualize || !hasItems || !restorePendingRef.current) return;
    const timer = window.setTimeout(() => {
      if (!restorePendingRef.current) return;
      restorePendingRef.current = false;
      const atEnd = !!scrollerRef.current && isScrolledToEnd(scrollerRef.current);
      atBottomRef.current = atEnd;
      setAtBottom(atEnd);
    }, SCROLL_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [virtualize, hasItems]);
  useEffect(() => () => observerRef.current?.disconnect(), []);
  /** 展开后的子行优先命中自身。否则虚拟列表会停在前面几十行的工作摘要。 */
  const foldedIndexOf = (key: string): number => {
    const direct = folded.findIndex((item) => item.kind !== 'reminder-turns' && item.key === key);
    return direct >= 0
      ? direct
      : folded.findIndex(
          (item) => item.kind === 'tool-group' && !item.expanded && groupContainsKey(item, key)
        );
  };
  const revealWorkStep = (key: string): boolean => {
    const row = folded[foldedIndexOf(key)];
    if (row?.kind !== 'tool-group' || !row.activity || row.key === key || row.expanded)
      return false;
    toggleGroup(row.key);
    return true;
  };
  const scrollToFoldedKey = (key: string): void => {
    if (!virtualize) {
      scrollerRef.current
        ?.querySelector(`[data-nav-key="${CSS.escape(key)}"]`)
        ?.scrollIntoView({ block: 'center' });
      return;
    }
    const index = foldedIndexOf(key);
    if (index >= 0) {
      // scrollToIndex 吃 data 相对下标（详见 virtuosoScrollIndex）；叠 firstItemIndex 会被钳到末行
      virtuosoRef.current?.scrollToIndex({
        index: virtuosoScrollIndex(firstItemIndex, index),
        align: 'center',
      });
    }
  };
  /** 目标藏在折叠轮次里：先展开，等 folded 重算后再滚动（同步滚动拿到的是旧 folded / 旧 DOM） */
  const pendingJumpRef = useRef<string | null>(null);
  const jumpTo = (key: string) => {
    releaseFollow();
    const owner = findJumpOwner(items, key);
    // 目标在那串提醒里且还收着：先展开，等 folded 重算后滚到那一行（那一次触发或它的回复）
    const reminderGroup = folded.find(
      (item): item is Extract<TimelineItem, { kind: 'reminder-turns' }> =>
        item.kind === 'reminder-turns' &&
        (reminderGroupHoldsKey(item, key) ||
          (owner?.kind === 'user' &&
            item.turns.some((turn) => turn.key === owner.userKey || turn.turnId === owner.turnId)))
    );
    if (reminderGroup) {
      const turn =
        reminderGroup.turns.find(
          (candidate) =>
            candidate.key === key ||
            candidate.turnId === key ||
            (owner?.kind === 'user' &&
              (candidate.key === owner.userKey || candidate.turnId === owner.turnId))
        ) ??
        reminderGroup.turns.find((candidate) =>
          candidate.rows.some(
            (row) => row.key === key || (row.kind === 'tool-group' && groupContainsKey(row, key))
          )
        );
      const turnKey = turn?.turnId ?? turn?.key;
      const targetIsTurnKey = turn ? turn.key === key || turn.turnId === key : false;
      const targetInTurnRows = turn
        ? turn.rows.some(
            (row) => row.key === key || (row.kind === 'tool-group' && groupContainsKey(row, key))
          )
        : false;
      const needsTemporaryExpand = Boolean(turnKey) && !targetIsTurnKey && !targetInTurnRows;
      if (
        needsTemporaryExpand &&
        turnKey &&
        !jumpExpandedTurnIds.has(turnKey) &&
        !isManualTurnExpansion(turnOverrides.get(turnKey))
      ) {
        updateJumpExpanded([turnKey], true);
        pendingJumpRef.current = key;
        if (!reminderGroup.expanded) toggleGroup(reminderGroup.key);
        return;
      }
      if (!reminderGroup.expanded) {
        pendingJumpRef.current = key;
        toggleGroup(reminderGroup.key);
        return;
      }
      if (foldedIndexOf(key) >= 0) {
        pendingJumpRef.current = null;
        scrollToFoldedKey(key);
        return;
      }
      pendingJumpRef.current = null;
      return;
    }
    if (revealWorkStep(key)) {
      pendingJumpRef.current = key;
      return;
    }
    if (foldedIndexOf(key) >= 0) {
      pendingJumpRef.current = null;
      scrollToFoldedKey(key);
      return;
    }
    if (!owner) {
      pendingJumpRef.current = null;
      return;
    }
    const targetTurnId = owner.kind === 'plugin' ? owner.pluginKey : owner.turnId;
    if (
      jumpExpandedTurnIds.has(targetTurnId) ||
      isManualTurnExpansion(turnOverrides.get(targetTurnId))
    ) {
      // 已展开仍找不到目标（例如失败 shell 行被纯裁剪过滤）：明确 no-op，不覆盖 manual 也不留悬挂 pending
      pendingJumpRef.current = null;
      return;
    }
    updateJumpExpanded([targetTurnId], true);
    pendingJumpRef.current = key;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在 folded 重算后消费待跳转 key
  useLayoutEffect(() => {
    const key = pendingJumpRef.current;
    if (!key) return;
    if (revealWorkStep(key)) return;
    if (foldedIndexOf(key) < 0) {
      pendingJumpRef.current = null;
      return;
    }
    pendingJumpRef.current = null;
    scrollToFoldedKey(key);
  }, [folded]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在 folded 重算后消费待回位轮次
  useLayoutEffect(() => {
    const pending = restoreTurnRef.current;
    if (!pending) return;
    restoreTurnRef.current = null;
    const { key, align } = pending;
    if (virtualize && align === 'start') {
      // 批量展开会在目标轮次上方插入多轮回复，Virtuoso 尚未测完新高度；直接按新下标锚定
      const index = folded.findIndex((item) => item.key === key);
      if (index >= 0) {
        virtuosoRef.current?.scrollToIndex({
          index: virtuosoScrollIndex(firstItemIndex, index),
          align: 'start',
        });
      }
      return;
    }
    const row = navRows().find((el) => el.getAttribute('data-nav-key') === key);
    if (row) {
      if (align === 'start') {
        const scroller = scrollerRef.current;
        if (scroller) {
          const rowRect = row.getBoundingClientRect();
          const viewRect = scroller.getBoundingClientRect();
          if (rowRect.top < viewRect.top || rowRect.bottom > viewRect.bottom) {
            scroller.scrollTop = Math.max(0, scroller.scrollTop + rowRect.top - viewRect.top - 16);
          }
        } else {
          row.scrollIntoView?.({ block: 'start' });
        }
      } else {
        restoreRowIntoView(row, scrollerRef.current);
      }
      return;
    }
    const index = folded.findIndex((item) => item.key === key);
    if (virtualize && index >= 0) {
      virtuosoRef.current?.scrollToIndex({
        index: virtuosoScrollIndex(firstItemIndex, index),
        align: 'start',
      });
    }
  }, [folded]);

  useImperativeHandle(ref, () => ({
    scrollToBottom,
    pinToBottom,
    isAtBottom: () => atBottomRef.current,
    getScroller: () => (virtualize ? null : scrollerRef.current),
    scrollToKey: jumpTo,
  }));

  // 顶部触发锁存：进入顶部区域只触发一次，滚离后解锁（避免加载期间连环触发）。
  // 游标或 firstItemIndex 变了 = 新页已落地，必须立刻解锁，否则停在第一页。
  const startReachedLatch = useRef(false);
  const [autoChainLoading, setAutoChainLoading] = useState(false);
  const autoChainRef = useRef({ active: false, remaining: 0 });
  const pageKey = `${olderCursor}:${firstItemIndex}`;
  const latchedPageKey = useRef(pageKey);
  if (latchedPageKey.current !== pageKey) {
    latchedPageKey.current = pageKey;
    startReachedLatch.current = false;
  }
  const resetAutoChain = useCallback(() => {
    autoChainRef.current.active = false;
    autoChainRef.current.remaining = 0;
    setAutoChainLoading(false);
  }, []);
  const resetAutoChainIfIdle = () => {
    if (!autoChainRef.current.active || historyLoading || startReachedLatch.current) return;
    resetAutoChain();
  };
  const issueOlder = (): boolean => {
    if (!onStartReached || historyLoading || startReachedLatch.current) return false;
    startReachedLatch.current = true;
    onStartReached();
    return true;
  };
  /** 顶部自动/首拉：开始一次新的到顶链，或消耗本链剩余自动页数 */
  const requestOlder = () => {
    if (!onStartReached || historyLoading) return;
    const chain = autoChainRef.current;
    if (!chain.active) {
      chain.active = true;
      chain.remaining = MAX_AUTO_OLDER_PAGES - 1;
      setAutoChainLoading(true);
    } else if (chain.remaining > 0) {
      chain.remaining -= 1;
      setAutoChainLoading(true);
    } else {
      setAutoChainLoading(false);
      return;
    }
    if (!issueOlder()) {
      chain.remaining = 0;
      setAutoChainLoading(false);
    }
  };
  /** 用户主动触达顶部（滚轮/键盘/点按钮）：重新给一次到顶链的预算 */
  const forceRequestOlder = () => {
    if (!onStartReached || historyLoading) return;
    startReachedLatch.current = false;
    autoChainRef.current.active = true;
    autoChainRef.current.remaining = MAX_AUTO_OLDER_PAGES - 1;
    setAutoChainLoading(true);
    if (!issueOlder()) {
      autoChainRef.current.remaining = 0;
      setAutoChainLoading(false);
    }
  };
  const olderFrameRef = useRef(0);
  const requestOlderRef = useRef(requestOlder);
  requestOlderRef.current = requestOlder;
  const scheduleRequestOlder = useCallback(() => {
    cancelAnimationFrame(olderFrameRef.current);
    olderFrameRef.current = requestAnimationFrame(() => requestOlderRef.current());
  }, []);
  useEffect(() => () => cancelAnimationFrame(olderFrameRef.current), []);
  const atTopForOlder = (): boolean => {
    const scroller = scrollerRef.current;
    if (scroller && scroller.scrollTop <= 80) return true;
    return virtualize && renderedStartRef.current === firstItemIndex;
  };
  const scrollbarDragCleanupRef = useRef<(() => void) | null>(null);
  const tryLoadOlderAtTop = (target: EventTarget | null) => {
    if (!onStartReached || historyLoading || !atTopForOlder()) return;
    let node =
      target && typeof target === 'object' && 'parentElement' in target
        ? (target as HTMLElement)
        : null;
    while (node && node !== scrollerRef.current) {
      if (node.scrollTop > 0) return;
      node = node.parentElement;
    }
    forceRequestOlder();
  };
  const startScrollbarDrag = (target: EventTarget | null) => {
    if (target !== scrollerRef.current) return;
    scrollbarDragCleanupRef.current?.();
    resetAutoChainIfIdle();
    holdUserScroll();
    const done = () => {
      scrollbarDragCleanupRef.current = null;
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      window.removeEventListener('mouseup', done);
      releaseUserScroll();
    };
    scrollbarDragCleanupRef.current = () => {
      window.removeEventListener('pointerup', done);
      window.removeEventListener('pointercancel', done);
      window.removeEventListener('mouseup', done);
    };
    window.addEventListener('pointerup', done, { once: true });
    window.addEventListener('pointercancel', done, { once: true });
    window.addEventListener('mouseup', done, { once: true });
  };
  useEffect(() => () => scrollbarDragCleanupRef.current?.(), []);
  /*
   * Virtuoso 的 startReached 按首行绝对下标去重：新页整段并进首行过程组、或整页只有孤立
   * toolResult 时 firstItemIndex 不动，它不会再报，停在半截。落页后首行仍在渲染范围就接着翻。
   */
  const hasOnStartReached = Boolean(onStartReached);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只在新页落地 / 加载结束 / 游标可用时判定
  useEffect(() => {
    if (historyLoading) return;
    if (hasOlder === false || !onStartReached) {
      resetAutoChain();
      return;
    }
    const scroller = scrollerRef.current;
    const fitsViewport =
      !!scroller && scroller.scrollHeight <= scroller.clientHeight + AT_BOTTOM_THRESHOLD;
    const atTop = virtualize
      ? renderedStartRef.current !== null &&
        (fitsViewport || renderedStartRef.current === firstItemIndex)
      : (scroller?.scrollTop ?? Number.POSITIVE_INFINITY) < 80;
    if (!atTop) {
      // 不再自动续拉，但保留到顶链的已耗尽状态，避免 rangeChanged 再开启一条新链
      autoChainRef.current.remaining = 0;
      setAutoChainLoading(false);
      return;
    }
    requestOlder();
  }, [virtualize, olderCursor, historyLoading, firstItemIndex, hasOlder, hasOnStartReached]);

  // 两条渲染路径（虚拟化 / 全量）共用，保证外观完全一致
  const searchHighlight = useMemo(
    () => ({
      query: searchQuery,
      activeKey: activeHit?.key ?? '',
      activeNth: activeHit?.nth ?? -1,
    }),
    [searchQuery, activeHit?.key, activeHit?.nth]
  );

  // 精简模式：探索类行（组头/只读/思考）之间贴紧排；正文→探索 也收紧（正文自带 hover 操作条占位），
  // 探索→正文留一点距离
  const rowGap = (item: TimelineItem, index: number): string => {
    const next = folded[index + 1];
    // 相邻的工具行贴紧，连成一段日志
    if (next !== undefined && isToolStepRow(item) && isToolStepRow(next)) return 'pb-0';
    // 正文自带的操作条已占一行，记忆卡片紧跟其后
    if (item.kind === 'text' && next?.kind === 'memory-receipt') return 'pb-0';
    if (!compact) return 'pb-4';
    const nextCompact = next !== undefined && isCompactRow(next);
    if (isCompactRow(item)) return nextCompact ? 'pb-1' : 'pb-2';
    return item.kind === 'text' && nextCompact ? 'pb-1' : 'pb-4';
  };
  const scrollRowBottomTo = (index: number, bottom: number) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    virtuosoRef.current?.scrollToIndex({
      index: virtuosoScrollIndex(firstItemIndex, index),
      align: 'end',
      offset: scroller.getBoundingClientRect().top + scroller.clientHeight - bottom,
    });
  };
  const renderRow = (item: TimelineItem, index: number) => {
    const prev = folded[index - 1];
    const replyHead =
      prev?.kind === 'user' && !prev.collapsed && REPLY_ROW_KINDS.has(item.kind) ? prev : undefined;
    const now = Date.now();
    const collapse = foldMotionRef.current.collapse.get(item.key);
    const folding = collapse && now - collapse.at < FOLD_MOTION_MS ? collapse : undefined;
    const child = foldChildren.get(item.key);
    const revealAt = child && foldMotionRef.current.reveal.get(child.group);
    const revealing = child && revealAt !== undefined && now - revealAt < FOLD_MOTION_MS;
    const endOfTurn = turnSpans.ends.get(item.key);
    const showTurnCollapseAll =
      item.kind === 'user' && item.collapsed === true && item.key === lastCollapsibleTurnKey;
    const imagesCollapsed = imageGroupEnds?.get(item.key);
    return (
      <div
        key={item.key}
        data-nav-key={item.key}
        data-fold-collapse={folding ? (folding.pair ? 'pair' : 'toggle') : undefined}
        style={
          folding
            ? ({ '--fold-from': `${folding.height}px` } as CSSProperties)
            : revealing
              ? ({ '--fold-i': child.index } as CSSProperties)
              : undefined
        }
        className={cn(
          CHAT_COL,
          rowGap(item, index),
          // 卡片查到变更前没有内容，不留空隙；Virtuoso 不接受零高行
          item.kind === 'memory-receipt' && 'empty:h-px empty:pb-0',
          revealing && 't-fold-reveal',
          '[overflow-wrap:anywhere]'
        )}
      >
        {replyHead && (
          <ReplyHeader
            model={replyHead.replyModel}
            at={replyHead.replyAt}
            privacyMask={replyHead.replyPrivacyMask}
            secretarySession={secretaryChat}
            face={secretarySpeaker}
            conversationId={conversationId}
          />
        )}
        <RowErrorBoundary itemKey={item.key}>
          <HoldTimelinePositionContext.Provider value={holdPosition}>
            <ImageViewBulkContext.Provider value={imageBulkActions}>
              <TimelineRow
                item={item}
                secretarySession={secretaryChat}
                conversationId={conversationId}
                planPending={item.key === planPendingKey}
                onToggleGroup={toggleGroup}
                onToggleTurn={setTurnCollapsed}
                showTurnCollapseAll={showTurnCollapseAll}
                allTurnsCollapsed={showTurnCollapseAll ? allTurnsCollapsed : undefined}
                onToggleAllTurns={toggleAllTurns}
                onCollapseGroups={collapseAllGroups}
              />
            </ImageViewBulkContext.Provider>
            {imagesCollapsed !== undefined && (
              <ImageViewBulkButton
                collapsed={imagesCollapsed}
                setAllCollapsed={setAllImagesCollapsed}
                restoreRow={(bottom) => scrollRowBottomTo(index, bottom)}
              />
            )}
          </HoldTimelinePositionContext.Provider>
        </RowErrorBoundary>
        {endOfTurn && (
          <TurnCollapseFooter
            turnKey={endOfTurn}
            canCollapse
            collapsed={false}
            onToggleTurn={collapseTurn}
            showCollapseAll={endOfTurn === lastCollapsibleTurnKey}
            allTurnsCollapsed={allTurnsCollapsed}
            onToggleAllTurns={toggleAllTurns}
            conversationId={conversationId}
            onCollapseGroups={collapseAllGroups}
          />
        )}
      </div>
    );
  };
  const everHadOlderRef = useRef(false);
  if (hasOlder === true) everHadOlderRef.current = true;
  const pageChrome = historyPageChrome(
    items.length > 0,
    historyLoading || autoChainLoading,
    hasOlder,
    everHadOlderRef.current,
    virtualize || fitsViewport
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: firstItemIndex / 行数只作「内容变了」信号，effect 内重测 scroller
  useLayoutEffect(() => {
    if (virtualize) {
      setFitsViewport(false);
      return;
    }
    const el = scrollerRef.current;
    setFitsViewport(
      !!el &&
        shouldPrefetchOlderHistory(
          hasOlder === true,
          historyLoading || autoChainLoading,
          el.scrollHeight,
          el.clientHeight
        )
    );
  }, [virtualize, hasOlder, historyLoading, firstItemIndex, folded.length, items.length]);
  const chrome: TimelineChrome = {
    pageChrome,
    onLoadMore: pageChrome === 'more' ? forceRequestOlder : undefined,
    busy,
    loading: !!loading,
    since: generationElapsedOrigin({ loading: !!loading, runStartedAt, lastOutputAt }),
    error,
    onRetryResume,
  };

  return (
    <ChatSearchHighlightContext.Provider value={searchHighlight}>
      <ToolHoldProvider value={toolHold.current}>
        <ThinkingCollapseProvider items={items}>
          <div
            ref={rootRef}
            data-enso="timeline"
            className="@container relative min-h-24 flex-1"
            onWheel={(e) => {
              markUserScroll();
              resetAutoChainIfIdle();
              if (e.deltaY < 0) tryLoadOlderAtTop(e.target);
            }}
            onKeyDown={(e) => {
              markUserScroll();
              if (isScrollKey(e.key)) {
                resetAutoChainIfIdle();
                clearPureModeOverlay();
                pureModeSettleStopRef.current?.();
                pureModeSettleStopRef.current = null;
                clearPagePrependOverlay();
                pagePrependCleanupRef.current?.();
                pagePrependCleanupRef.current = null;
              }
              collapseTurnOnEscape(e);
              if (
                !e.defaultPrevented &&
                (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') &&
                !(e.target as HTMLElement)?.closest?.(EDITABLE_TARGET)
              ) {
                tryLoadOlderAtTop(e.target);
              }
            }}
            // 捕获阶段：行内长按菜单的触发器会拦下 touchstart 冒泡
            onTouchStartCapture={(e) => {
              // 只认落在滚动容器内的触摸；点「回到底部」等浮层按钮不算，否则纠正循环首帧即中止
              if (scrollerRef.current?.contains(e.target as Node)) {
                holdUserScroll();
                resetAutoChainIfIdle();
              }
            }}
            onTouchEnd={releaseUserScroll}
            onPointerDown={(e) => startScrollbarDrag(e.target)}
            onMouseDown={(e) => startScrollbarDrag(e.target)}
          >
            <NavRail items={navItems} activeKey={activeNavKey} onJump={jumpTo} />
            {quotable && (
              <QuoteSelectionButton
                containerRef={rootRef}
                conversationId={conversationId}
                canSideQuestion={canSideQuestion && !secretarySession}
              />
            )}
            {items.length === 0 && !busy ? (
              <EmptyReveal className="flex h-full flex-col items-center justify-center gap-2 overflow-y-auto px-4 text-center">
                <span className="t-stagger-line t-stagger-line--1 mb-3">
                  {secretaryMark ? (
                    <SecretaryAvatar
                      name={secretaryMark.name}
                      color={secretaryMark.color}
                      image={secretaryMark.image}
                      needsYou={0}
                      running={0}
                      size="lg"
                      enso="secretary-chat-avatar"
                    />
                  ) : (
                    <span className="flex size-11 items-center justify-center rounded-[13px] border border-brand/20 bg-brand/8 text-brand dark:bg-brand/14">
                      <EnsoMark className="size-6" />
                    </span>
                  )}
                </span>
                <p className="t-stagger-line t-stagger-line--1 text-[22px] font-semibold tracking-tight">
                  {emptyTitle}
                </p>
                {error ? (
                  <>
                    <SessionErrorText
                      error={error}
                      className="t-stagger-line t-stagger-line--2 max-w-md text-sm text-destructive whitespace-pre-wrap"
                    />
                    {onRetryResume && (
                      <Button size="sm" variant="outline" onClick={onRetryResume}>
                        {t('Retry resume')}
                      </Button>
                    )}
                  </>
                ) : (
                  <>
                    {onRetrySync ? (
                      <>
                        <p className="t-stagger-line t-stagger-line--2 max-w-md text-sm text-muted-foreground">
                          {t('Session is not ready yet — no history to show.')}
                        </p>
                        <Button size="sm" variant="outline" onClick={onRetrySync}>
                          {t('Retry sync')}
                        </Button>
                      </>
                    ) : emptyDescription !== '' ? (
                      <p className="t-stagger-line t-stagger-line--2 text-sm text-muted-foreground">
                        {emptyDescription ??
                          (emptyVariant === 'secretary'
                            ? t('Tell the secretary what to take care of…')
                            : t('Ask the agent…'))}
                      </p>
                    ) : null}
                    {onSuggestion && (
                      <div className="t-stagger-line t-stagger-line--3 mt-5 w-full">
                        <WelcomeSuggestions onPick={onSuggestion} variant={emptyVariant} />
                      </div>
                    )}
                  </>
                )}
              </EmptyReveal>
            ) : items.length === 0 && error ? (
              <EmptyReveal className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <SessionErrorText
                  error={error}
                  className="t-stagger-line t-stagger-line--1 max-w-md text-sm text-destructive whitespace-pre-wrap"
                />
                {onRetryResume && (
                  <Button size="sm" variant="outline" onClick={onRetryResume}>
                    {t('Retry resume')}
                  </Button>
                )}
              </EmptyReveal>
            ) : items.length === 0 ? (
              // spawn/resume 期间（历史消息尚未回放）：明确的加载态，不留空白页
              <div
                data-timeline-loading=""
                className="flex h-full flex-col items-center justify-center gap-2.5 text-center"
              >
                <LoaderCircle className="h-5 w-5 animate-spin text-muted-foreground" />
                <p className="text-sm text-muted-foreground">{t('Preparing session…')}</p>
              </div>
            ) : !virtualize ? (
              <div
                ref={(el) => {
                  scrollerRef.current = el;
                }}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  if (pinningRef.current) {
                    pinningRef.current = false;
                    atBottomRef.current = true;
                    setAtBottom(true);
                    return;
                  }
                  /*
                   * 进行中的 write/edit 会先以标题贴底、再突然插入 max-h-96 正文。
                   * 浏览器会为这次长高发一次非用户 scroll（钉住工具头），若据此解除跟随，
                   * 画面就停在工具开头。完成态不再默认展开，所以只有 loading 才复现。
                   */
                  if (!userScrollingRef.current) {
                    if (atBottomRef.current) {
                      pinToBottom();
                      return;
                    }
                  } else {
                    const value = isScrolledToEnd(el);
                    if (value !== atBottomRef.current) {
                      atBottomRef.current = value;
                      setAtBottom(value);
                    }
                  }
                  if (onStartReached) {
                    if (el.scrollTop < 80 && !startReachedLatch.current) {
                      requestOlder();
                    } else if (el.scrollTop > 240) {
                      startReachedLatch.current = false;
                    }
                  }
                }}
                className="h-full select-text overflow-y-auto [overflow-anchor:none]"
              >
                <div ref={attachContent}>
                  <TimelineHeader context={chrome} />
                  {folded.map((item, index) => renderRow(item, index))}
                  <TimelineFooter context={chrome} />
                </div>
              </div>
            ) : (
              <Virtuoso
                key={rowEpoch.current}
                ref={virtuosoRef}
                data={folded}
                // 不用首条长消息探测整段高度，否则初始定位反复校正，正文隐藏只剩脚点。
                defaultItemHeight={80}
                computeItemKey={(_, item) => item.key}
                firstItemIndex={firstItemIndex}
                startReached={requestOlder}
                // 贴底时新内容自动跟随（含流式增高）；非贴底不抢滚
                // Virtuoso 的 SIZE_INCREASED 自动贴底只看 followOutput 是否为 false，不调用函数返回值；
                // 暂停贴底必须传 false，否则异步长高（工具详情懒加载）仍会把被点行滚走。
                followOutput={positionHeld ? false : followChatOutput}
                totalListHeightChanged={() => {
                  pureModeSettleStopRef.current?.kick();
                  pagePrependSettleStopRef.current?.kick();
                }}
                atBottomThreshold={AT_BOTTOM_THRESHOLD}
                atBottomStateChange={(value) => {
                  // 少量长消息按估算行高能装进视口，会先报贴底再报离底，照做就把用户拉回底部
                  if (restorePendingRef.current) return;
                  /*
                   * 非用户滚动导致的离底 = 内容高度变化：流式思考单次增高超过阈值，或思考收起后
                   * 浏览器钳位 scrollTop、Virtuoso 再按「上滚」补偿一整段，视口落到本轮开头。
                   * 此前贴底就重新贴回去，不解除跟随。
                   */
                  if (!value && atBottomRef.current && !userScrollingRef.current) {
                    if (isLayoutAnimating()) {
                      layoutDriftRef.current = true;
                      return;
                    }
                    scrollToBottom();
                    return;
                  }
                  setAtBottom(value);
                  atBottomRef.current = value;
                }}
                increaseViewportBy={VIEWPORT_OVERSCAN}
                initialTopMostItemIndex={initialTopMostItemIndex}
                // 可视范围起点附近的 user 轮次作为导航条高亮
                rangeChanged={({ startIndex }) => {
                  renderedStartRef.current = startIndex;
                  if (startIndex > firstItemIndex + 4) {
                    startReachedLatch.current = false;
                  }
                  if (startIndex === firstItemIndex) {
                    if (!historyLoading && !startReachedLatch.current) scheduleRequestOlder();
                  }
                  scheduleActiveNavKey(() => {
                    const dataIndex = Math.max(0, startIndex - firstItemIndex);
                    let current: string | null = null;
                    for (let i = 0; i <= Math.min(dataIndex + 1, folded.length - 1); i++) {
                      if (folded[i]?.kind === 'user') current = folded[i].key;
                    }
                    return current;
                  });
                }}
                scrollerRef={(el) => {
                  scrollerRef.current = el instanceof HTMLElement ? el : null;
                }}
                className="h-full select-text"
                context={chrome}
                components={TIMELINE_COMPONENTS}
                // Virtuoso 传入的是含 firstItemIndex 的绝对下标，换算回 folded 下标
                itemContent={(index, item) => renderRow(item, index - firstItemIndex)}
              />
            )}
            {!atBottom && items.length > 0 && (
              <button
                type="button"
                data-ui-slot="scroll-to-bottom"
                onClick={scrollToBottom}
                className="absolute bottom-4 left-1/2 z-10 inline-flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full border bg-card px-3 text-xs text-muted-foreground shadow-float transition-colors hover:text-foreground"
              >
                <ArrowDown className="h-3 w-3" />
                {t('Scroll to bottom')}
              </button>
            )}
          </div>
        </ThinkingCollapseProvider>
      </ToolHoldProvider>
    </ChatSearchHighlightContext.Provider>
  );
}

function groupContainsKey(
  group: Extract<TimelineItem, { kind: 'tool-group' }>,
  key: string
): boolean {
  return group.children.some(
    (child) => child.key === key || (child.kind === 'tool-group' && groupContainsKey(child, key))
  );
}

/** 提醒聚合行收着这个 key：某一次触发的行，或那一轮的回复行 */
function reminderGroupHoldsKey(
  group: Extract<TimelineItem, { kind: 'reminder-turns' }>,
  key: string
): boolean {
  return group.turns.some(
    (turn) =>
      turn.key === key ||
      turn.rows.some(
        (row) => row.key === key || (row.kind === 'tool-group' && groupContainsKey(row, key))
      )
  );
}

type JumpOwner =
  | { kind: 'user'; userKey: string; turnId: string }
  | { kind: 'plugin'; pluginKey: string };

/**
 * 按原始时间线找 key 所属轮次：user 行开一轮，连续 plugin-message 合并成 plugin 轮。
 * 不把 plugin 轮误归给前一个 user 轮，也不把提醒轮次当成普通 user 轮写覆盖。
 */
function findJumpOwner(items: readonly TimelineItem[], key: string): JumpOwner | null {
  let owner: JumpOwner | null = null;
  let previousKind: TimelineItem['kind'] | null = null;
  for (const item of items) {
    if (item.kind === 'user' && !item.deliveryState) {
      owner = { kind: 'user', userKey: item.key, turnId: item.turnId ?? item.key };
    } else if (item.kind === 'plugin-message' && previousKind !== 'plugin-message') {
      owner = { kind: 'plugin', pluginKey: item.key };
    }
    if (item.key === key) return owner;
    previousKind = item.kind;
  }
  return null;
}

function HistoryPageHeader({
  chrome,
  onLoadMore,
}: {
  chrome: HistoryPageChrome;
  onLoadMore?: () => void;
}) {
  const { t } = useI18n();
  if (chrome === 'none') return <div className="h-6" />;
  return (
    <div className={cn(CHAT_COL, 'flex items-center justify-center gap-2 py-3')}>
      {chrome === 'loading' ? (
        <>
          <LoaderCircle className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          <p className="text-xs text-muted-foreground">{t('Loading earlier messages…')}</p>
        </>
      ) : chrome === 'more' ? (
        <button
          type="button"
          className="text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={onLoadMore}
        >
          {t('Load earlier messages')}
        </button>
      ) : (
        <p className="text-xs text-muted-foreground">{t('Beginning of conversation')}</p>
      )}
    </div>
  );
}

type TimelineChrome = {
  pageChrome: HistoryPageChrome;
  onLoadMore?: () => void;
  busy: boolean;
  loading: boolean;
  since?: number;
  error?: string;
  onRetryResume?: () => void;
};

function TimelineHeader({ context }: { context: TimelineChrome }) {
  return <HistoryPageHeader chrome={context.pageChrome} onLoadMore={context.onLoadMore} />;
}

function TimelineFooter({ context }: { context: TimelineChrome }) {
  const { t } = useI18n();
  const { busy, loading, since, error, onRetryResume } = context;
  return (
    <div className={cn(CHAT_COL, 'pb-6 [overflow-wrap:anywhere]')}>
      {busy && (
        <div className="flex min-h-[26px] items-center gap-2 text-[13px]">
          <LoadingDots />
          <span className="animate-pulse text-foreground motion-reduce:animate-none">
            {loading ? t('Loading…') : t('Working…')}
          </span>
          {since !== undefined && <ElapsedTimer since={since} />}
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2">
          <SessionErrorText
            error={error}
            className="min-w-0 flex-1 text-sm text-destructive whitespace-pre-wrap"
          />
          <RetryTurnButton />
          {onRetryResume && (
            <Button size="sm" variant="outline" onClick={onRetryResume}>
              {t('Retry resume')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// Virtuoso 把 components 当组件类型，每次渲染换新函数会整段重挂，运行中的动画随之重头开始
const TIMELINE_COMPONENTS = { List: TimelineList, Header: TimelineHeader, Footer: TimelineFooter };

function LoadingDots() {
  return (
    <span className="relative flex size-[22px] shrink-0 items-center justify-center">
      <span className="absolute size-2 animate-ping rounded-full bg-brand/50" />
      <span className="relative size-2 rounded-full bg-brand" />
    </span>
  );
}

/** 秒级时长：45s / 2m42s */
const formatElapsed = (ms: number): string => {
  const whole = Math.max(0, Math.round(ms / 1000));
  if (whole < 60) return `${whole}s`;
  return `${Math.floor(whole / 60)}m${whole % 60}s`;
};

/** 运行中计时器：memo 隔离，每秒只重渲染这一个小组件，不波及 Virtuoso 列表 */
const ElapsedTimer = memo(function ElapsedTimer({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
      {formatElapsed(Date.now() - since)}
    </span>
  );
});

/** 单行渲染兜底：一条消息渲染崩溃不拖垮整个时间线 */
class RowErrorBoundary extends Component<
  { itemKey: string; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidUpdate(prev: { itemKey: string }): void {
    // 行内容更换（同槽位新消息）时给新内容重试机会
    if (prev.itemKey !== this.props.itemKey && this.state.failed) {
      this.setState({ failed: false });
    }
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <p className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs text-destructive">
          message render failed · {this.props.itemKey}
        </p>
      );
    }
    return this.props.children;
  }
}
