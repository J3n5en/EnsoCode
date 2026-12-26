/** 中继一个来回超过这么久就不提前切换：排队等回执会比继续走中继更慢 */
export const RELAY_DRAIN_LIMIT_MS = 500;

/**
 * 从中继切到直连前的排空：经中继发一个探测，它之后的业务帧先在本端排队，收到回执再改走直连。
 * 中继保序，所以回执证明之前经中继发出的帧（含防重放重置后、还没带锁定前缀的那些）对端都收齐了，
 * 直连上的帧不会越过它们，也不会让它们被对端的防重放丢掉。
 */
export class RelayDrain {
  private active: {
    nonce: number;
    settle: (drained: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  get pending(): boolean {
    return this.active !== null;
  }

  /** true = 已排空，可以切直连；false = 超时或被取消，按原路发 */
  start(nonce: number): Promise<boolean> {
    this.cancel();
    return new Promise((settle) => {
      this.active = {
        nonce,
        settle,
        timer: setTimeout(() => this.finish(false), RELAY_DRAIN_LIMIT_MS),
      };
    });
  }

  /** 返回这个回执是否完成了当前这次排空 */
  ack(nonce: number): boolean {
    if (this.active?.nonce !== nonce) return false;
    this.finish(true);
    return true;
  }

  cancel(): void {
    this.finish(false);
  }

  private finish(drained: boolean): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    clearTimeout(active.timer);
    active.settle(drained);
  }
}
