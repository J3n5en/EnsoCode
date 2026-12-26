/** 手指事件也是 60Hz：攒一帧就发，手指一停立刻发完 */
const SCROLL_INTERVAL_MS = 16;
/** 这么多条还没回音，说明电脑跟不上，放慢发送；位移仍照攒，不会丢 */
const BACKLOG_SCROLLS = 4;
const BACKLOG_INTERVAL_MS = 45;

export interface ScrollDelta {
  fx: number;
  fy: number;
  dx: number;
  dy: number;
}

export interface ScreenScrollSender {
  /** 攒下一段位移；空闲时立刻发，手指还没停时按帧合并 */
  push(delta: ScrollDelta): void;
  /** 立刻把攒着的发出去：手势结束、随手势补画面时用 */
  flush(): void;
  /** 手势作废或换了会话：没发的不再发 */
  cancel(): void;
}

/**
 * 滚动是相对位移，攒着不丢；但攒久了画面就会落在手指后面。
 * 所以空闲时第一段立刻发，之后一帧一段，并有回音就发、没回音就慢下来。
 */
export function createScreenScrollSender(
  send: (delta: ScrollDelta) => Promise<unknown>
): ScreenScrollSender {
  let pending: ScrollDelta | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unanswered = new Set<symbol>();

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const schedule = () => {
    if (!pending || timer) return;
    timer = setTimeout(
      flush,
      unanswered.size >= BACKLOG_SCROLLS ? BACKLOG_INTERVAL_MS : SCROLL_INTERVAL_MS
    );
  };

  function flush() {
    clearTimer();
    const delta = pending;
    if (!delta) return;
    pending = null;
    if (delta.dx === 0 && delta.dy === 0) return;
    const id = Symbol();
    unanswered.add(id);
    const answered = () => {
      if (!unanswered.delete(id)) return;
      schedule();
    };
    send(delta).then(answered, answered);
  }

  return {
    push(delta) {
      const queued = pending;
      pending = queued
        ? { fx: delta.fx, fy: delta.fy, dx: queued.dx + delta.dx, dy: queued.dy + delta.dy }
        : { ...delta };
      if (!timer && unanswered.size === 0) {
        flush();
        return;
      }
      schedule();
    },
    flush,
    cancel() {
      clearTimer();
      pending = null;
      unanswered.clear();
    },
  };
}
