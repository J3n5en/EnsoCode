/** 同一会话两次「可整理」信号的最短间隔：Main 每次只登记待整理，频繁发没有意义 */
export const MEMORY_DISTILL_SIGNAL_INTERVAL_MS = 10 * 60_000;

/** 首个信号立即发出，间隔内的其余信号丢弃 */
export function throttledMemoryDistillSignal(
  fire: () => void,
  now: () => number = Date.now,
  intervalMs = MEMORY_DISTILL_SIGNAL_INTERVAL_MS
): () => void {
  let lastAt: number | undefined;
  return () => {
    const at = now();
    // 时钟回拨（at < lastAt）当作已过间隔，否则要等时钟追回原值才会再发
    if (lastAt !== undefined && at >= lastAt && at - lastAt < intervalMs) return;
    lastAt = at;
    fire();
  };
}
