import { REMOTE_SCREEN_DRAG_SILENCE_MS, type SourceRect } from '@shared/computer/remoteScreen';
import type { DesktopBackend } from './backend';

interface ScreenPoint {
  x: number;
  y: number;
}

/** 应用要先处理完「按下」，之后的移动才算拖动 */
const PRESS_SETTLE_MS = 30;
/** 到终点后停一下再松开，接收拖放的窗口才来得及认出落点 */
const DROP_HOLD_MS = 60;
const RELEASE_RETRY_MS = 500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 真人正按着的鼠标左键。按下、移动、松开逐个执行。
 * 太久没有消息就当对方断线，自己松开；系统暂时不收（Windows 锁屏）就一直重试到松开为止。
 */
export class HeldDrag {
  private tail: Promise<void> = Promise.resolve();
  private at: ScreenPoint;
  private down = false;
  private dropped: Promise<void> | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly backend: DesktopBackend,
    private readonly from: ScreenPoint,
    /** 按下那一刻画面源的位置。拖窗口时窗口会跟着走，再按新位置换算，鼠标就越跑越远 */
    readonly rect: SourceRect,
    private readonly mayDropAt: (point: ScreenPoint) => Promise<boolean>
  ) {
    this.at = from;
  }

  press(): Promise<void> {
    this.heard();
    return this.next(async () => {
      await this.backend.dragStep('press', this.from.x, this.from.y);
      this.down = true;
      await sleep(PRESS_SETTLE_MS);
    });
  }

  move(point: ScreenPoint): Promise<void> {
    if (this.dropped) return Promise.resolve();
    this.heard();
    return this.next(() => this.moveTo(point));
  }

  /** 松开，可以重复调用。给了 point 就先走到那里；没给是被打断，在原地松开 */
  drop(point?: ScreenPoint): Promise<void> {
    this.dropped ??= this.release(point);
    return this.dropped;
  }

  /** 用户又按下了：旧的重试不能把新的这次松开 */
  forget(): void {
    clearTimeout(this.retryTimer);
  }

  private heard(): void {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      void this.drop().catch(() => undefined);
    }, REMOTE_SCREEN_DRAG_SILENCE_MS);
  }

  private next(step: () => Promise<void>): Promise<void> {
    const run = this.tail.then(step);
    this.tail = run.catch(() => undefined);
    return run;
  }

  private async moveTo(point: ScreenPoint): Promise<void> {
    // 按下被拒绝（如落在密码管理器上）时，后面的移动也不能发
    if (!this.down || (point.x === this.at.x && point.y === this.at.y)) return;
    await this.backend.dragStep('move', point.x, point.y);
    this.at = point;
  }

  private release(point: ScreenPoint | undefined): Promise<void> {
    clearTimeout(this.silenceTimer);
    return this.next(async () => {
      if (!this.down) return;
      if (point) {
        // 终点去不了（如落在密码管理器上）也要松开
        await this.moveTo(point).catch(() => undefined);
        await sleep(DROP_HOLD_MS);
      }
      if (!(await this.mayDropAt(this.at))) this.at = this.from;
      await this.letGo();
    });
  }

  private async letGo(): Promise<void> {
    try {
      await this.backend.dragStep('release', this.at.x, this.at.y);
    } catch (error) {
      this.retryTimer = setTimeout(() => {
        void this.letGo().catch(() => undefined);
      }, RELEASE_RETRY_MS);
      throw error;
    }
  }
}
