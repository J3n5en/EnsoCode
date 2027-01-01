import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import type { TimelineItem } from '@/stores/sessions/timeline';
import { SessionCollapseProvider, SessionCollapseStore } from './sessionCollapse';

/** 折叠瞬间记下的滚动锚点 */
export interface ThinkingCollapseAnchor {
  scroller: HTMLElement;
  /** 折叠前行头相对滚动容器顶部的位置 */
  offset: number;
  /** 折叠前是否贴底：贴底就该继续钉在底部，不该把行头拉回视口 */
  pinned: boolean;
  /** 视口外锚点是否拉回边距；默认 true。压缩状态切换要原样保留锚点偏移 */
  clampOffscreen?: boolean;
}

/**
 * 折叠后该写的 scrollTop：贴底钉住底部；否则把行头放回折叠前的位置，那位置在视口外就贴边。
 * 目标位置只由折叠前的锚点决定，每帧重算都落在同一处，不会在两个落点之间来回跳。
 */
export function thinkingCollapseScrollTop(input: {
  /** 折叠前行头相对滚动容器顶部的位置 */
  offset: number;
  /** 现在行头相对滚动容器顶部的位置 */
  currentOffset: number;
  /** 折叠前是否贴底 */
  pinned?: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** 拉回视口时留的边距 */
  padding?: number;
  /** 锚点落在视口外时是否拉到边距；缺省 true */
  clampOffscreen?: boolean;
}): number {
  const padding = input.padding ?? 16;
  const max = Math.max(0, input.scrollHeight - input.clientHeight);
  if (input.pinned) return max;
  // 视口外的锚点贴到边距；原本就在视口里的偏移原样保留，避免靠边的行头被推回 16px 边距
  const target =
    input.clampOffscreen === false
      ? input.offset
      : input.offset < 0
        ? padding
        : input.offset > input.clientHeight
          ? input.clientHeight - padding
          : input.offset;
  return Math.min(max, Math.max(0, input.scrollTop + input.currentOffset - target));
}

/** 折叠后滚动补偿的有效期（ms）与最多跟的帧数：多跟一会儿不写值，但别无限期缠着滚动 */
const SETTLE_MS = 800;
const SETTLE_FRAMES = 12;

/** 贴底判定（px）：离底这么多以内仍算贴底 */
const PIN_THRESHOLD = 40;

/** 会滚动视口的按键：用户一动键盘就交还控制权，和 wheel / touchstart 一样 */
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ']);

export function isScrollKey(key: string): boolean {
  return SCROLL_KEYS.has(key);
}

/** 程序改 scrollTop 后同步通知滚动容器；测试渲染器（linkedom）事件不兼容时静默跳过 */
export function notifyScrollerScroll(scroller: HTMLElement): void {
  try {
    const win = scroller.ownerDocument?.defaultView;
    const EventCtor = win?.Event ?? Event;
    scroller.dispatchEvent(new EventCtor('scroll'));
  } catch {
    // 只影响虚拟列表刷新可见范围的时机，不影响纯函数定位逻辑
  }
}

export interface ThinkingCollapseSettleOptions {
  /** 锚点行暂时被虚拟化收走时回调，让调用方按新列表下标重新滚回视野 */
  onMissing?: () => void;
  /** 连续两次 apply 都没再移动，说明锚点已稳，可用于撤掉过渡遮罩 */
  onSettled?: () => void;
  /** 补偿彻底结束（超时、帧数用尽、用户接管或主动停止）时触发一次，用于释放附带观察器 */
  onStop?: () => void;
}

export type ThinkingCollapseSettleHandle = (() => void) & { kick: () => void };

/** 最近的滚动容器；Virtuoso 的滚动容器优先 */
export function findScrollContainer(element: HTMLElement): HTMLElement | null {
  let current = element.parentElement;
  while (current) {
    if (current.hasAttribute('data-virtuoso-scroller')) return current;
    const overflowY =
      typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(current).overflowY
        : current.style.overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') return current;
    current = current.parentElement;
  }
  return null;
}

/** 点「收起」前记锚点：折叠后要按它把滚动位置一次放到位。head 缺省为行内第一个按钮 */
export function captureThinkingCollapseAnchor(
  row: HTMLElement,
  head: HTMLElement | null = row.querySelector('button')
): ThinkingCollapseAnchor | null {
  const scroller = findScrollContainer(row);
  if (!head || !scroller) return null;
  return {
    scroller,
    offset: head.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
    pinned: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= PIN_THRESHOLD,
  };
}

/**
 * 折叠后把滚动位置一次放到位。
 * 折叠本身是一次 React 提交，但 Virtuoso 的高度树只按渲染中的行分批重建，内容高度要跨几帧才落定；
 * 这期间 scrollTop 不跟内容走，视口就会先漂再被贴底纠正弹回来——用户看到的就是上下高度闪烁。
 * 补偿必须和每次高度变化落在同一帧，否则中间态会被画出来。rAF 跑在布局之前、天然落后一帧，
 * 所以另挂 ResizeObserver（布局之后、paint 之前回调）在同帧补一次，rAF 只作兜底。
 * 用户一动（滚轮 / 触摸）就交还控制权。
 * relocate：上方一次长高很多时被点的行会被虚拟化短暂收走再重建，按它找回新节点继续校准。
 */
export function settleThinkingCollapseAnchor(
  anchor: ThinkingCollapseAnchor,
  head: HTMLElement,
  relocate?: () => HTMLElement | null,
  options?: ThinkingCollapseSettleOptions
): ThinkingCollapseSettleHandle {
  const { scroller } = anchor;
  const deadline = Date.now() + SETTLE_MS;
  let frames = SETTLE_FRAMES;
  let finished = false;
  let stableTicks = 0;
  let settledNotified = false;
  let observer: ResizeObserver | null = null;
  const stop = () => {
    if (finished) return;
    finished = true;
    frames = 0;
    observer?.disconnect();
    observer = null;
    scroller.removeEventListener('wheel', stop);
    scroller.removeEventListener('touchstart', stop);
    scroller.removeEventListener('keydown', onKeyDown);
    scroller.ownerDocument?.removeEventListener('keydown', onKeyDown);
    options?.onStop?.();
  };
  const onKeyDown = (event: Event) => {
    if (isScrollKey((event as KeyboardEvent).key)) stop();
  };
  /** 落一次值；返回「还要不要继续跟」 */
  const apply = (): boolean => {
    if (finished) return false;
    // 切换会话后整条时间线已经卸载，不能再按旧 key 在新会话里找回锚点。
    if (!scroller.isConnected) {
      stop();
      return false;
    }
    const current = head.isConnected ? head : (relocate?.() ?? null);
    // 被点的行可能已经被虚拟化收走：行头没了又找不回来就无从校准，收手交回给 Virtuoso
    if ((!current && !relocate) || Date.now() > deadline) {
      stop();
      return false;
    }
    if (!current) {
      stableTicks = 0;
      options?.onMissing?.();
      return true;
    }
    const target = thinkingCollapseScrollTop({
      offset: anchor.offset,
      currentOffset: current.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      pinned: anchor.pinned,
      clampOffscreen: anchor.clampOffscreen,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    const moved = Math.abs(target - scroller.scrollTop) >= 1;
    if (moved) {
      scroller.scrollTop = target;
      // 同步通知虚拟列表刷新可见范围，避免程序改 scrollTop 后要等下一帧 scroll 事件才重算 range
      notifyScrollerScroll(scroller);
      stableTicks = 0;
    } else {
      stableTicks += 1;
      if (stableTicks >= 2 && !settledNotified) {
        settledNotified = true;
        options?.onSettled?.();
      }
    }
    return true;
  };
  const pump = () => {
    if (!apply()) return;
    frames -= 1;
    if (frames <= 0) {
      stop();
      return;
    }
    // Virtuoso 的补偿滚动也在 rAF 里：隔一个任务再排，保证校正跑在它后面，否则会画出一帧错位
    setTimeout(() => {
      // 无 rAF 的环境（部分测试渲染器）只靠同步那一次 + ResizeObserver
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(pump);
      else stop();
    }, 0);
  };
  scroller.addEventListener('wheel', stop, { passive: true, once: true });
  scroller.addEventListener('touchstart', stop, { passive: true, once: true });
  scroller.addEventListener('keydown', onKeyDown);
  scroller.ownerDocument?.addEventListener('keydown', onKeyDown);
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => {
      apply();
    });
    observer.observe(contentOf(scroller));
  }
  // 同一次 layout effect 里先落一次：第一帧就已经是折叠后的正确位置
  pump();
  const handle = stop as ThinkingCollapseSettleHandle;
  handle.kick = () => {
    if (!finished) apply();
  };
  return handle;
}

/** 撑起内容高度的那层：虚拟化时是 Virtuoso 的列表容器，全量渲染时是滚动容器的内容层 */
function contentOf(scroller: HTMLElement): Element {
  return (
    scroller.querySelector('[data-testid="virtuoso-item-list"]') ??
    scroller.firstElementChild ??
    scroller
  );
}

/** 思考块的手动展开态，记下落态时的「收起全部」代数 */
export interface ThinkingToggle {
  toggled: boolean | null;
  epoch: number;
}

/** 落态之后发生过「收起全部」（代数不同）时，手动展开态作废为收起 */
export function thinkingToggleAtEpoch(toggle: ThinkingToggle, epoch: number): boolean | null {
  return toggle.epoch === epoch ? toggle.toggled : false;
}

/**
 * 思考块的身份：所属轮次（用户行的 turnId）+ 轮内第几块。
 * 行 key 是位置性的：回退重发会把新块排到旧块的下标上，老代上滑翻页会整段重编号，都不能当身份。
 * 没有所属用户行（窗口从轮次中间开始）时只能退回行 key。
 */
export function thinkingToggleIds(items: readonly TimelineItem[]): Map<string, string> {
  const ids = new Map<string, string>();
  let turn: string | null = null;
  let ordinal = 0;
  const visit = (rows: readonly TimelineItem[]) => {
    for (const item of rows) {
      if (item.kind === 'user') {
        turn = item.turnId ?? item.key;
        ordinal = 0;
      } else if (item.kind === 'thinking') {
        ids.set(item.key, turn === null ? item.key : `${turn}#${ordinal}`);
        ordinal += 1;
      } else if ('children' in item && Array.isArray(item.children)) {
        visit(item.children);
      }
    }
  };
  visit(items);
  return ids;
}

function sameIds(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, id] of a) if (b.get(key) !== id) return false;
  return true;
}

/**
 * 一条时间线的思考块手动展开态。按块身份存：行被虚拟化收走、组件重建后照样读得回来。
 * 订阅按块分开，点开一块只重渲染那一块，不惊动整条列表。
 */
export class ThinkingToggleStore {
  /** 「收起全部」代数：手动状态记的是落态那一刻的代数 */
  private epoch = 0;
  private readonly entries = new Map<string, ThinkingToggle>();
  private readonly listeners = new Map<string, Set<() => void>>();

  /** 这一块该按什么手动态渲染；没落过态返回 null，交给自动展开规则 */
  get(key: string): boolean | null {
    const entry = this.entries.get(key);
    return entry === undefined ? null : thinkingToggleAtEpoch(entry, this.epoch);
  }

  /** 用户点开或收起一块 */
  set(key: string, toggled: boolean): void {
    this.entries.set(key, { toggled, epoch: this.epoch });
    this.notify(key);
  }

  /**
   * 收起全部：代数 +1，正挂在列表上的行统一记成收起。
   * 只记挂着的行：没挂的行下次挂上时本来就按自动规则重算，与行内 state 时代的语义一致。
   */
  collapseAll(): void {
    this.epoch += 1;
    for (const key of [...this.listeners.keys()]) {
      this.entries.set(key, { toggled: false, epoch: this.epoch });
      this.notify(key);
    }
  }

  subscribe(key: string, listener: () => void): () => void {
    let listeners = this.listeners.get(key);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(key, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(key);
    };
  }

  private notify(key: string): void {
    for (const listener of [...(this.listeners.get(key) ?? [])]) listener();
  }
}

export interface ThinkingCollapse {
  toggles: ThinkingToggleStore;
  collapseAll: () => void;
  /** 行 key → 块身份；store 按身份存取 */
  idOf: (key: string) => string;
}

const ThinkingCollapseContext = createContext<ThinkingCollapse | null>(null);

const ownKey = (key: string) => key;

/** 没有 Provider 时退回这一块自己的 store：展开态跟着组件走，不跨行、不跨会话 */
export function useThinkingCollapse(): ThinkingCollapse {
  const provided = useContext(ThinkingCollapseContext);
  const local = useMemo(() => {
    const toggles = new ThinkingToggleStore();
    return { toggles, collapseAll: () => toggles.collapseAll(), idOf: ownKey };
  }, []);
  return provided ?? local;
}

/** 一块思考块的手动展开态，读写都落在时间线一级的 store 上，行重建不丢 */
export function useThinkingToggle(
  toggles: ThinkingToggleStore,
  key: string
): {
  toggled: boolean | null;
  setToggled: (toggled: boolean) => void;
} {
  const subscribe = useCallback(
    (notify: () => void) => toggles.subscribe(key, notify),
    [toggles, key]
  );
  // 服务端快照恒为「没落过态」：静态渲染没有交互，展开态只可能是默认态
  const toggled = useSyncExternalStore(
    subscribe,
    () => toggles.get(key),
    () => null
  );
  const setToggled = useCallback((next: boolean) => toggles.set(key, next), [toggles, key]);
  return { toggled, setToggled };
}

/** 一条时间线内共享的「收起全部思考过程」与各块手动展开态；只影响思考块，不碰轮次、工具与 diff 折叠 */
export function ThinkingCollapseProvider({
  children,
  items = [],
}: {
  children: ReactNode;
  /** 时间线原始行：从中推出每个思考块的身份 */
  items?: readonly TimelineItem[];
}) {
  const toggles = useMemo(() => new ThinkingToggleStore(), []);
  const sessionCollapse = useMemo(() => new SessionCollapseStore(), []);
  const collapseAll = useCallback(() => toggles.collapseAll(), [toggles]);
  // 流式每个 token 都换 items；身份表没变就沿用旧引用，免得每帧重渲染所有思考行
  const idsRef = useRef<Map<string, string>>(new Map());
  const ids = useMemo(() => {
    const next = thinkingToggleIds(items);
    if (!sameIds(next, idsRef.current)) idsRef.current = next;
    return idsRef.current;
  }, [items]);
  const idOf = useCallback((key: string) => ids.get(key) ?? key, [ids]);
  const value = useMemo(() => ({ toggles, collapseAll, idOf }), [toggles, collapseAll, idOf]);
  return (
    <ThinkingCollapseContext.Provider value={value}>
      <SessionCollapseProvider store={sessionCollapse}>{children}</SessionCollapseProvider>
    </ThinkingCollapseContext.Provider>
  );
}
