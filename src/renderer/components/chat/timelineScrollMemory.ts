export interface TimelineScrollAnchor {
  key: string;
  /** 行顶部相对滚动容器视口顶部的像素偏移（通常 <= 0） */
  offset: number;
}

export type TimelineScrollState =
  | { atBottom: true }
  | {
      atBottom: false;
      anchor: TimelineScrollAnchor | null;
      /** 当前视口内依次可见的行，锚点行消失时用来找最近的仍然存在的行 */
      candidates?: TimelineScrollAnchor[];
      scrollTop: number;
    };

const scrollMemory = new Map<string, TimelineScrollState>();

export function readTimelineScrollState(key: string | undefined): TimelineScrollState | undefined {
  if (!key) return undefined;
  return scrollMemory.get(key);
}

export function writeTimelineScrollState(
  key: string | undefined,
  state: TimelineScrollState
): void {
  if (!key) return;
  scrollMemory.set(key, state);
}

export function clearTimelineScrollMemory(): void {
  scrollMemory.clear();
}

export interface ScrollRowMetrics {
  key: string;
  top: number;
  bottom: number;
}

/** 取视口顶部第一行作为锚点；没有可见行返回 null */
export function pickScrollAnchor(
  rows: readonly ScrollRowMetrics[],
  viewportTop: number
): TimelineScrollAnchor | null {
  for (const row of rows) {
    if (row.bottom <= viewportTop) continue;
    return { key: row.key, offset: row.top - viewportTop };
  }
  return null;
}

export function captureScrollAnchor(scroller: HTMLElement): TimelineScrollAnchor | null {
  return captureScrollAnchors(scroller, 1)[0] ?? null;
}

/** 视口里从顶部开始依次可见的行（最多 limit 条），每条带它当时相对视口顶部的偏移 */
export function captureScrollAnchors(scroller: HTMLElement, limit = 16): TimelineScrollAnchor[] {
  const viewportTop = scroller.getBoundingClientRect().top;
  const anchors: TimelineScrollAnchor[] = [];
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-nav-key]')) {
    const key = row.getAttribute('data-nav-key');
    if (!key) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewportTop) continue;
    anchors.push({ key, offset: rect.top - viewportTop });
    if (anchors.length >= limit) break;
  }
  return anchors;
}

/** 按顺序取第一个仍存在于时间线里的锚点 */
export function pickExistingScrollAnchor(
  saved: readonly (TimelineScrollAnchor | null | undefined)[],
  indexOf: (key: string) => number
): { anchor: TimelineScrollAnchor; index: number } | null {
  for (const anchor of saved) {
    if (!anchor) continue;
    const index = indexOf(anchor.key);
    if (index >= 0) return { anchor, index };
  }
  return null;
}

/** 让锚点行回到保存时的视口偏移所需的 scrollTop；锚点行不在 DOM 时返回 null */
export function scrollTopForAnchor(
  scroller: HTMLElement,
  anchor: TimelineScrollAnchor
): number | null {
  const row = [...scroller.querySelectorAll<HTMLElement>('[data-nav-key]')].find(
    (candidate) => candidate.getAttribute('data-nav-key') === anchor.key
  );
  if (!row) return null;
  const currentOffset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return Math.max(0, scroller.scrollTop + currentOffset - anchor.offset);
}
