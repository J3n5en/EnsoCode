/**
 * 自适应滑动窗口流控器（256KB → 16MB，RTT 驱动 + 32KB 分片 + 控制帧无阻塞插队）：
 *
 * - 大载荷（快照、图片、文件资产）切成固定小块（默认 32KB）走 bulk 队列，受滑动窗口背压约束；
 * - 高优先级控制帧（心跳、审批交互、信令、小 RPC）绕过 bulk 窗口立即发出，杜绝队头阻塞；
 * - 根据 RTT 与 ACK 交付速率动态调节窗口：窗口小于链路带宽延迟积时扩窗（上限 16MB），
 *   检测到 RTT 膨胀或停滞超时时乘性缩窗回落（下限 256KB）排空缓冲队列。
 */

export const ADAPTIVE_WINDOW_MIN_BYTES = 256 * 1024;
export const ADAPTIVE_WINDOW_INITIAL_BYTES = 256 * 1024;
export const ADAPTIVE_WINDOW_MAX_BYTES = 16 * 1024 * 1024;
export const ADAPTIVE_CHUNK_BYTES = 32 * 1024;
export const ADAPTIVE_STALL_MS = 15_000;

export type FlowPriority = 'control' | 'bulk';

export interface AdaptiveFlowOptions {
  /** 最小窗口（字节），默认 256KB */
  minWindowBytes?: number;
  /** 初始窗口（字节），默认 256KB */
  initialWindowBytes?: number;
  /** 最大窗口（字节），默认 16MB */
  maxWindowBytes?: number;
  /** 默认分片大小（字节），默认 32KB */
  chunkBytes?: number;
  /** 无 ACK 进度时触发缩窗与恢复的超时，默认 15s */
  stallMs?: number;
  /** 是否启动即启用窗口限流（默认 false：兼容旧端，收到首次 ack 后开启） */
  enabled?: boolean;
  /** 自定义时钟（单测用） */
  now?: () => number;
}

export interface AdaptiveFlowStats {
  enabled: boolean;
  windowBytes: number;
  inflightBytes: number;
  queuedBytes: number;
  queuedCount: number;
  srttMs: number | null;
  minRttMs: number | null;
  controlDispatched: number;
  bulkDispatched: number;
}

interface QueuedBulk<T> {
  item: T;
  bytes: number;
  group?: string;
}

/** 将二进制大载荷切分为不超过 chunkSize（默认 32KB）的连续视图，避免单次写入霸占通道 */
export function chunkBytes(data: Uint8Array, chunkSize = ADAPTIVE_CHUNK_BYTES): Uint8Array[] {
  const size = Math.max(1, Math.floor(chunkSize));
  if (data.byteLength === 0) return [data.subarray(0, 0)];
  if (data.byteLength <= size) return [data];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += size) {
    chunks.push(data.subarray(offset, Math.min(data.byteLength, offset + size)));
  }
  return chunks;
}

/** 将文本载荷切分为不超过 chunkSize 字符的片段 */
export function chunkText(text: string, chunkSize = ADAPTIVE_CHUNK_BYTES): string[] {
  const size = Math.max(1, Math.floor(chunkSize));
  if (text.length <= size) return [text];
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += size) {
    chunks.push(text.slice(offset, offset + size));
  }
  return chunks;
}

export class AdaptiveFlowController<T> {
  private enabled: boolean;
  private windowBytes: number;
  private inflightBytes = 0;
  private queuedBytes = 0;
  private ackedBytes = 0;
  private lastProgressAt = 0;
  /** 满载期交付速率采样的起点与期间确认字节；0 表示未在采样 */
  private deliveryStartedAt = 0;
  private deliveredBytes = 0;
  private srttMs: number | null = null;
  private minRttMs: number | null = null;
  private congested = false;
  private controlDispatched = 0;
  private bulkDispatched = 0;
  private queue: QueuedBulk<T>[] = [];
  private stallTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly minWindowBytes: number;
  private readonly initialWindowBytes: number;
  private readonly maxWindowBytes: number;
  private readonly defaultChunkBytes: number;
  private readonly stallMs: number;
  private readonly now: () => number;

  constructor(
    private readonly send: (item: T) => void,
    options: AdaptiveFlowOptions = {}
  ) {
    this.minWindowBytes = Math.max(1024, options.minWindowBytes ?? ADAPTIVE_WINDOW_MIN_BYTES);
    this.maxWindowBytes = Math.max(
      this.minWindowBytes,
      options.maxWindowBytes ?? ADAPTIVE_WINDOW_MAX_BYTES
    );
    this.initialWindowBytes = this.clampWindow(
      options.initialWindowBytes ?? ADAPTIVE_WINDOW_INITIAL_BYTES
    );
    this.windowBytes = this.initialWindowBytes;
    this.defaultChunkBytes = Math.max(1024, options.chunkBytes ?? ADAPTIVE_CHUNK_BYTES);
    this.stallMs = Math.max(50, options.stallMs ?? ADAPTIVE_STALL_MS);
    this.enabled = options.enabled ?? false;
    this.now = options.now ?? (() => Date.now());
  }

  /** 发送高优先级控制帧（心跳、审批、信令、交互命令）：绝不受 bulk 窗口背压阻塞 */
  sendControl(item: T): void {
    this.controlDispatched += 1;
    this.send(item);
  }

  /**
   * 投递一帧（默认 bulk 优先级，兼容 BulkWindow.push 签名）。
   * 当 priority 为 'control' 时立即插队发出，不占用 bulk 滑动窗口。
   */
  push(
    item: T,
    bytes: number,
    groupOrOpts?: string | { group?: string; priority?: FlowPriority }
  ): void {
    const opts = typeof groupOrOpts === 'string' ? { group: groupOrOpts } : groupOrOpts;
    if (opts?.priority === 'control') {
      this.sendControl(item);
      return;
    }
    const size = Math.max(0, Math.floor(bytes));
    if (!this.enabled) {
      this.bulkDispatched += 1;
      this.send(item);
      return;
    }
    this.queue.push({ item, bytes: size, group: opts?.group });
    this.queuedBytes += size;
    this.pump();
  }

  /** 将二进制大载荷按 32KB（可配）分片后排入 bulk 滑动窗口 */
  pushChunked(
    data: Uint8Array,
    buildItem: (chunk: Uint8Array, index: number, total: number) => T,
    options: { group?: string; chunkSize?: number } = {}
  ): number {
    const chunks = chunkBytes(data, options.chunkSize ?? this.defaultChunkBytes);
    const total = chunks.length;
    for (let index = 0; index < total; index += 1) {
      const chunk = chunks[index]!;
      this.push(buildItem(chunk, index, total), chunk.byteLength, options.group);
    }
    return total;
  }

  /** 同一逻辑帧补发前清掉队里尚未发出的旧分片 */
  dropGroup(group: string): void {
    if (this.queue.length === 0) return;
    const next: QueuedBulk<T>[] = [];
    let nextBytes = 0;
    for (const entry of this.queue) {
      if (entry.group === group) continue;
      next.push(entry);
      nextBytes += entry.bytes;
    }
    this.queue = next;
    this.queuedBytes = nextBytes;
    if (this.queue.length === 0) this.clearStall();
  }

  /** slot 重同步或关闭时，清掉队里尚未发出的该 slot 旧分片 */
  dropPrefix(prefix: string): void {
    if (this.queue.length === 0) return;
    const next: QueuedBulk<T>[] = [];
    let nextBytes = 0;
    for (const entry of this.queue) {
      if (entry.group?.startsWith(prefix)) continue;
      next.push(entry);
      nextBytes += entry.bytes;
    }
    this.queue = next;
    this.queuedBytes = nextBytes;
    if (this.queue.length === 0) this.clearStall();
  }

  /**
   * 喂入 RTT 样本（ms）：
   * - 持续低延迟（接近最小 RTT）清除拥塞标记，允许窗口随 ACK 增长；
   * - RTT 相比基线明显膨胀（缓冲膨胀/排队拥塞）时乘性缩窗，尽快释放排队延迟。
   */
  noteRtt(rttMs: number): void {
    if (!Number.isFinite(rttMs) || rttMs < 0) return;
    const sample = Math.max(1, rttMs);
    if (this.minRttMs === null || sample < this.minRttMs) {
      this.minRttMs = sample;
    }
    this.srttMs = this.srttMs === null ? sample : this.srttMs * 0.75 + sample * 0.25;

    const inflationThreshold = Math.max(this.minRttMs * 2.5, this.minRttMs + 120);
    const healthyThreshold = Math.max(this.minRttMs * 1.5, this.minRttMs + 40);
    if (sample > inflationThreshold) {
      this.congested = true;
      this.windowBytes = this.clampWindow(Math.floor(this.windowBytes * 0.6));
    } else if (sample <= healthyThreshold) {
      this.congested = false;
      // 若当前有待发积压且链路明显空闲/低延迟，按单步温和扩窗以便立刻释放排队
      if (this.enabled && this.queue.length > 0 && this.inflightBytes >= this.windowBytes) {
        this.windowBytes = this.clampWindow(this.windowBytes + this.defaultChunkBytes);
        this.pump();
      }
    }
  }

  /** 换到另一条链路（中继/直连切换、重连）：旧链路的 RTT 基线不再可比 */
  forgetRtt(): void {
    this.srttMs = null;
    this.minRttMs = null;
    this.congested = false;
    this.deliveryStartedAt = 0;
  }

  /**
   * 收到对端累计已收字节回报：释放对应在途配额，并在链路健康时按交付速率与 RTT 扩窗。
   * bytes 比上次小说明对端换了新页面，按新页面从 0 计。
   */
  ack(bytes: number): void {
    this.enabled = true;
    const t = this.now();
    const delta = bytes >= this.ackedBytes ? bytes - this.ackedBytes : bytes;
    this.ackedBytes = bytes;
    if (delta > 0) {
      const wasLoaded = this.inflightBytes >= this.windowBytes * 0.5 || this.queue.length > 0;
      this.lastProgressAt = t;
      this.inflightBytes = Math.max(0, this.inflightBytes - delta);
      this.clearStall();
      if (wasLoaded) this.noteDelivery(delta, t);
      else this.deliveryStartedAt = 0;
    }
    this.pump();
  }

  /** 对端重同步催补发时，若窗口已满且长时间无进展则立刻解除阻塞 */
  unblock(minStaleMs = 2_000): void {
    if (!this.enabled || this.inflightBytes === 0) return;
    if (this.now() - this.lastProgressAt < minStaleMs) return;
    this.inflightBytes = 0;
    this.clearStall();
    this.pump();
  }

  /** 链路断开：清空排队与在途计数，窗口回落到初始值 */
  reset(): void {
    this.queue = [];
    this.queuedBytes = 0;
    this.inflightBytes = 0;
    this.lastProgressAt = 0;
    this.deliveryStartedAt = 0;
    this.congested = false;
    this.windowBytes = this.initialWindowBytes;
    this.clearStall();
  }

  stats(): AdaptiveFlowStats {
    return {
      enabled: this.enabled,
      windowBytes: this.windowBytes,
      inflightBytes: this.inflightBytes,
      queuedBytes: this.queuedBytes,
      queuedCount: this.queue.length,
      srttMs: this.srttMs,
      minRttMs: this.minRttMs,
      controlDispatched: this.controlDispatched,
      bulkDispatched: this.bulkDispatched,
    };
  }

  /**
   * 只在窗口确实卡住吞吐时扩窗：实测交付速率 × 最小往返就是链路装得下的量（BDP），窗口最多到它的两倍。
   * 不能「有 ACK 就扩」：慢上行同样一直有 ACK，多放的数据只会堆在系统 TCP 缓冲里，
   * 后发的审批与交互帧全排在后面；而传输期间不发心跳，没有 RTT 样本来触发缩窗。
   */
  private noteDelivery(ackedDelta: number, t: number): void {
    if (this.deliveryStartedAt === 0) {
      this.deliveryStartedAt = t;
      this.deliveredBytes = 0;
      return;
    }
    this.deliveredBytes += ackedDelta;
    const elapsedMs = t - this.deliveryStartedAt;
    // 至少跨一个往返：成串到达的 ACK 会让瞬时速率虚高
    if (this.minRttMs === null || elapsedMs < this.minRttMs) return;
    const bdpTarget = Math.floor((this.deliveredBytes / elapsedMs) * this.minRttMs * 2);
    this.deliveryStartedAt = t;
    this.deliveredBytes = 0;
    if (this.congested || bdpTarget <= this.windowBytes) return;
    this.windowBytes = this.clampWindow(Math.min(bdpTarget, this.windowBytes * 2));
  }

  private clampWindow(bytes: number): number {
    return Math.min(this.maxWindowBytes, Math.max(this.minWindowBytes, bytes));
  }

  private pump(): void {
    while (this.queue.length > 0 && this.inflightBytes < this.windowBytes) {
      const next = this.queue.shift()!;
      this.queuedBytes = Math.max(0, this.queuedBytes - next.bytes);
      this.lastProgressAt = this.now();
      this.inflightBytes += next.bytes;
      this.bulkDispatched += 1;
      this.send(next.item);
    }
    if (this.queue.length > 0 && !this.stallTimer) {
      // 停滞超时：视为丢包或拥塞，减半窗口并清空在途配额防止死锁
      this.stallTimer = setTimeout(() => {
        this.stallTimer = null;
        this.inflightBytes = 0;
        this.congested = true;
        this.windowBytes = this.clampWindow(Math.floor(this.windowBytes * 0.5));
        this.pump();
      }, this.stallMs);
    }
  }

  private clearStall(): void {
    if (this.stallTimer) clearTimeout(this.stallTimer);
    this.stallTimer = null;
  }
}
