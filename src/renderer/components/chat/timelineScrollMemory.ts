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
  const viewportTop = scroller.getBoundingClientRect().top;
  const rows: ScrollRowMetrics[] = [];
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-nav-key]')) {
    const key = row.getAttribute('data-nav-key');
    if (!key) continue;
    const rect = row.getBoundingClientRect();
    rows.push({ key, top: rect.top, bottom: rect.bottom });
  }
  return pickScrollAnchor(rows, viewportTop);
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
