const MOVE_INTERVAL_MS = 16;
const SLOW_MOVE_INTERVAL_MS = 45;
/** 这么多条移动还没回音，说明链路或电脑跟不上，放慢发送免得越堆越多 */
const MAX_UNANSWERED_MOVES = 8;
/** 再多就先停发，有回音了才发当时最新的位置；链路堵住时不会越积越多 */
const STALLED_MOVES = 24;

export interface CursorPoint {
  fx: number;
  fy: number;
}

export interface ScreenMoveSender {
  /** 光标的新位置；来不及发的旧位置直接被它盖掉 */
  push(point: CursorPoint): void;
  /** 立刻发出还攒着的位置。发点击、按键等其它操作前必须先调用 */
  flush(): void;
  /** 手势作废或换了会话：没发的不再发，旧会话没回音的也不再算数 */
  cancel(): void;
}

/** 位置是绝对坐标，只发最新的不丢位移；手指停下后最后一个位置也一定会发出去 */
export function createScreenMoveSender(
  send: (point: CursorPoint) => Promise<unknown>
): ScreenMoveSender {
  let pending: CursorPoint | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sentAt = Number.NEGATIVE_INFINITY;
  let unanswered = new Set<symbol>();

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const flush = () => {
    clearTimer();
    const point = pending;
    if (!point) return;
    pending = null;
    sentAt = performance.now();
    const id = Symbol();
    unanswered.add(id);
    const answered = () => {
      if (unanswered.delete(id)) schedule();
    };
    send(point).then(answered, answered);
  };

  const schedule = () => {
    if (!pending || timer || unanswered.size >= STALLED_MOVES) return;
    const interval =
      unanswered.size < MAX_UNANSWERED_MOVES ? MOVE_INTERVAL_MS : SLOW_MOVE_INTERVAL_MS;
    const wait = sentAt + interval - performance.now();
    // 手指事件与屏幕刷新同步，间隔会有不到 1 毫秒的抖动；差这一点不值得再等一轮
    if (wait <= 1) flush();
    else timer = setTimeout(flush, wait);
  };

  return {
    push(point) {
      pending = point;
      schedule();
    },
    flush,
    cancel() {
      clearTimer();
      pending = null;
      unanswered = new Set();
    },
  };
}
