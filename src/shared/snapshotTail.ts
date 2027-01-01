/** 桌面 resume 与手机 pair 共用的尾窗条数上限 */
export const SNAPSHOT_TAIL_MESSAGES = 60;
/** UTF-8 JSON 字节预算（pair 加密封帧还会膨胀） */
export const SNAPSHOT_BYTE_BUDGET = 600_000;
/** 远端全量概览快照：只供侧栏状态和预览，正文在打开会话时另要定向快照 */
export const OVERVIEW_TAIL_MESSAGES = 10;
export const OVERVIEW_BYTE_BUDGET = 64_000;

/** 单条消息的 UTF-8 JSON 字节数；历史缓存与尾窗预算共用这一口径 */
export function messageByteSize(message: unknown): number {
  return Buffer.byteLength(JSON.stringify(message), 'utf8');
}

/**
 * 从 endIndex 往前取，直到条数或字节预算耗尽。
 * 至少保留 1 条（单条超预算也发）。endIndex=0 返回空窗。
 * byteSizes 是调用方预计算好的逐条字节数（与 messages 同下标），传入后不再逐条 JSON.stringify。
 */
export function takeSnapshotTail(
  messages: unknown[],
  endIndex: number,
  limits: { messages?: number; bytes?: number } = {},
  byteSizes?: readonly number[]
): { messages: unknown[]; baseIndex: number } {
  const maxMessages = limits.messages ?? SNAPSHOT_TAIL_MESSAGES;
  const budget = limits.bytes ?? SNAPSHOT_BYTE_BUDGET;
  let bytes = 0;
  let start = endIndex;
  while (start > 0 && endIndex - start < maxMessages) {
    const index = start - 1;
    const cached = byteSizes?.[index];
    const size =
      typeof cached === 'number' && Number.isFinite(cached) && cached >= 0
        ? cached
        : messageByteSize(messages[index]);
    if (bytes + size > budget && start < endIndex) break;
    bytes += size;
    start--;
    if (bytes > budget) break;
  }
  return { messages: messages.slice(start, endIndex), baseIndex: start };
}

/** resume 下行：长历史先尾窗再全量；短历史只发全量避免重复帧 */
export function resumeSnapshotPayloads<T>(
  messages: T[]
): Array<{ messages: T[]; baseIndex: number }> {
  const tail = takeSnapshotTail(messages, messages.length);
  if (tail.baseIndex === 0 && tail.messages.length === messages.length) {
    return [{ messages, baseIndex: 0 }];
  }
  return [
    { messages: tail.messages as T[], baseIndex: tail.baseIndex },
    { messages, baseIndex: 0 },
  ];
}
