import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';

/** 折叠瞬间记下的滚动锚点 */
export interface ThinkingCollapseAnchor {
  scroller: HTMLElement;
  /** 折叠前行头相对滚动容器顶部的位置 */
  offset: number;
  /** 折叠前是否贴底：贴底就该继续钉在底部，不该把行头拉回视口 */
  pinned: boolean;
}

/** 折叠后该写的 scrollTop：贴底钉住底部；否则行头还在视口里就钉住它，被挤出去了就贴边拉回 */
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
}): number {
  const padding = input.padding ?? 16;
  const max = Math.max(0, input.scrollHeight - input.clientHeight);
  if (input.pinned) return max;
  // 行头在视口里：按折叠前的偏移钉住，避免内容变短把正在读的那行挤走
  const visible =
    input.currentOffset >= padding && input.currentOffset <= input.clientHeight - padding;
  if (visible) {
    return Math.min(max, Math.max(0, input.scrollTop + input.currentOffset - input.offset));
  }
  const edge =
    input.currentOffset < padding
      ? input.currentOffset - padding
      : input.currentOffset - input.clientHeight + padding;
  return Math.min(max, Math.max(0, input.scrollTop + edge));
}

/** 折叠后滚动补偿的有效期（ms）与最多跟的帧数：多跟一会儿不写值，但别无限期缠着滚动 */
const SETTLE_MS = 800;
const SETTLE_FRAMES = 12;

/** 贴底判定（px）：离底这么多以内仍算贴底 */
const PIN_THRESHOLD = 40;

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

/** 点「收起」前记锚点：折叠后要按它把滚动位置一次放到位 */
export function captureThinkingCollapseAnchor(row: HTMLElement): ThinkingCollapseAnchor | null {
  const head = row.querySelector('button');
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
 */
export function settleThinkingCollapseAnchor(
  anchor: ThinkingCollapseAnchor,
  head: HTMLElement
): void {
  const { scroller } = anchor;
  const deadline = Date.now() + SETTLE_MS;
  let frames = SETTLE_FRAMES;
  let finished = false;
  let observer: ResizeObserver | null = null;
  const stop = () => {
    if (finished) return;
    finished = true;
    frames = 0;
    observer?.disconnect();
    observer = null;
    scroller.removeEventListener('wheel', stop);
    scroller.removeEventListener('touchstart', stop);
  };
  /** 落一次值；返回「还要不要继续跟」 */
  const apply = (): boolean => {
    if (finished) return false;
    // 被点的行可能已经被虚拟化收走：行头没了就无从校准，收手交回给 Virtuoso
    if (!head.isConnected || Date.now() > deadline) {
      stop();
      return false;
    }
    const target = thinkingCollapseScrollTop({
      offset: anchor.offset,
      currentOffset: head.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      pinned: anchor.pinned,
      scrollTop: scroller.scrollTop,
      scrollHeight: scroller.scrollHeight,
      clientHeight: scroller.clientHeight,
    });
    const moved = Math.abs(target - scroller.scrollTop) >= 1;
    if (moved) scroller.scrollTop = target;
    return true;
  };
  const pump = () => {
    if (!apply()) return;
    frames -= 1;
    // 无 rAF 的环境（部分测试渲染器）只靠同步那一次 + ResizeObserver
    if (frames <= 0 || typeof requestAnimationFrame !== 'function') {
      stop();
      return;
    }
    requestAnimationFrame(pump);
  };
  scroller.addEventListener('wheel', stop, { passive: true, once: true });
  scroller.addEventListener('touchstart', stop, { passive: true, once: true });
  if (typeof ResizeObserver === 'function') {
    observer = new ResizeObserver(() => {
      apply();
    });
    observer.observe(contentOf(scroller));
  }
  // 同一次 layout effect 里先落一次：第一帧就已经是折叠后的正确位置
  pump();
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

export interface ThinkingCollapse {
  epoch: number;
  collapseAll: () => void;
}

const ThinkingCollapseContext = createContext<ThinkingCollapse>({
  epoch: 0,
  collapseAll: () => {},
});

export function useThinkingCollapse(): ThinkingCollapse {
  return useContext(ThinkingCollapseContext);
}

/** 一条时间线内共享的「收起全部思考过程」代数；只影响思考块，不碰轮次、工具与 diff 折叠 */
export function ThinkingCollapseProvider({ children }: { children: ReactNode }) {
  const [epoch, setEpoch] = useState(0);
  const collapseAll = useCallback(() => setEpoch((n) => n + 1), []);
  const value = useMemo(() => ({ epoch, collapseAll }), [epoch, collapseAll]);
  return (
    <ThinkingCollapseContext.Provider value={value}>{children}</ThinkingCollapseContext.Provider>
  );
}
