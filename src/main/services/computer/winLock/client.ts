import type { Duplex } from 'node:stream';
import type { LockServiceState, RemoteScreenLockInputCommand } from '@shared/computer/remoteScreen';
import type { LockInputAllowance } from '../lockInputLimiter';
import type {
  LockPreviewFrame,
  LockPreviewHandlers,
  LockPreviewSource,
  LockPreviewStartOptions,
} from '../remoteScreenLockPreview';
import { isWinSecureDesktopActive } from '../winSecureDesktop';
import { openLockServicePipe, type PipeErrorCode, startInstalledService } from './pipe';
import {
  encodeDesktopKey,
  encodeDesktopMouse,
  encodeHello,
  encodeKey,
  encodeStart,
  encodeStartSecureDesktop,
  encodeStop,
  encodeStopSecureDesktop,
  LOCK_SERVICE_PROTOCOL,
  type LockServiceEvent,
  LockServiceReader,
} from './protocol';

const HELLO_TIMEOUT_MS = 5_000;
/** 服务最多等 worker 2 秒，再晚就当没送到 */
const KEY_TIMEOUT_MS = 3_000;
/** 画面不变时服务也每秒发一张 */
const FRAME_GAP_MS = 10_000;
/** 没有 EnsoCode 连着 10 秒服务就退出，所以断了要马上重连 */
const RECONNECT_MS = 1_000;
/** 连不上时隔多久再试；要去设置里处理的情况不必勤试 */
const RETRY_MS = 10_000;
const RETRY_SETTLED_MS = 60_000;
/**
 * 拉起服务并连上最多等这么久。服务恰好在退出时，要等它退完才能再启动；
 * 刚启动和正退出的瞬间也核实不了身份（untrusted），这时什么都没发出去，可以放心再试
 */
const CONNECT_MS = 10_000;
/** 刚重开的 EnsoCode 可能赶上服务还在收拾上一条连接 */
const BUSY_MS = 3_000;
const POLL_MS = 200;
const START_AGAIN_MS = 2_000;
/** Computer-Use 在安全桌面下抓帧与输入共用同一档位，避免输入先建一个过小的会话 */
const COMPUTER_SECURE_DESKTOP_OPTIONS = { maxWidth: 1280, maxHeight: 896, quality: 85 };

export interface LockKeyResult {
  sent: boolean;
  /** 服务答了才有 */
  allowance?: LockInputAllowance;
}

/** absent 是管道不存在，broken 是连上又断了 */
type DialOutcome = LockServiceState | 'absent' | 'broken';

const RETRY_FOR: Partial<Record<DialOutcome, number>> = {
  absent: CONNECT_MS,
  broken: CONNECT_MS,
  untrusted: CONNECT_MS,
  busy: BUSY_MS,
};

const OUTCOME_OF_ERROR: Readonly<Record<PipeErrorCode, DialOutcome>> = {
  ENOENT: 'absent',
  EIO: 'broken',
  EACCES: 'refused',
  EBUSY: 'busy',
  EUNTRUSTED: 'untrusted',
};

/** 重装也没用的情况：别的程序暂时连着，或屏幕前的不是这个会话 */
const PASSING: ReadonlySet<LockServiceState> = new Set(['busy', 'away']);
const needsReinstall = (state: LockServiceState) => state !== 'ready' && !PASSING.has(state);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface SecureDesktopHandlers {
  onFrame: (frame: LockPreviewFrame) => void;
  onInactive: () => void;
}

export interface SecureDesktopPreviewSource {
  start: (
    options: { maxWidth: number; maxHeight: number; quality: number },
    handlers: SecureDesktopHandlers
  ) => void;
  stop: () => void;
}

interface Preview {
  handlers: LockPreviewHandlers;
  options: LockPreviewStartOptions;
  seq: number;
  /** 这次连上之后出过画面；没出过又断了就不再接 */
  live: boolean;
}

interface SecureDesktopPreview {
  handlers: SecureDesktopHandlers;
  options: { maxWidth: number; maxHeight: number; quality: number };
  seq: number;
  /** 只有远控预览需要逐帧回调；Computer-Use 只取下一次抓帧 */
  forwardFrames: boolean;
}

/** 到锁屏服务的唯一一条连接。服务靠它知道 EnsoCode 还在，所以开关打开期间一直连着 */
export class LockServiceClient {
  private socket: Duplex | null = null;
  private connecting: Promise<LockServiceState> | null = null;
  /** 加一就让还在进行的连接作废 */
  private round = 0;
  private wanted = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private preview: Preview | null = null;
  private secureDesktop: SecureDesktopPreview | null = null;
  private readonly secureDesktopFrameWaiters = new Set<(jpeg: Buffer | null) => void>();
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private nextKeyId = 1;
  private readonly keys = new Map<number, (result: LockKeyResult) => void>();
  private readonly desktopInputs = new Map<number, (sent: boolean) => void>();

  constructor(
    private readonly open: () => Duplex = () => openLockServicePipe(),
    private readonly startService: typeof startInstalledService = startInstalledService,
    /** 测试用：最多重试多久 */
    private readonly patience = CONNECT_MS
  ) {}

  /** 开关开着 */
  get active(): boolean {
    return this.wanted;
  }

  /** 服务管道当前已就绪，可用于解锁桌面管理员窗口鼠键注入 */
  get ready(): boolean {
    return Boolean(this.socket && !this.socket.destroyed);
  }

  /** 跟随「锁屏时查看画面」开关 */
  keepConnected(on: boolean): void {
    this.wanted = on;
    clearTimeout(this.retry);
    if (on) {
      void this.state();
      return;
    }
    this.round += 1;
    this.connecting = null;
    this.socket?.destroy();
  }

  /** 需要时先把服务拉起来 */
  state(): Promise<LockServiceState> {
    this.connecting ??= this.connect();
    return this.connecting;
  }

  private async connect(): Promise<LockServiceState> {
    this.round += 1;
    const { round } = this;
    const began = Date.now();
    let startedAt = 0;
    for (;;) {
      const { socket, outcome } = await this.dial();
      if (round !== this.round) {
        socket.destroy();
        return 'missing';
      }
      const waited = Date.now() - began;
      const limit = RETRY_FOR[outcome];
      const again = limit !== undefined && waited < Math.min(limit, this.patience);
      if (!again) {
        const state = outcome === 'absent' || outcome === 'broken' ? 'missing' : outcome;
        return this.settled(state, socket);
      }
      if (outcome === 'absent' && Date.now() - startedAt >= START_AGAIN_MS) {
        const result = await this.startService().catch(() => 'missing' as const);
        startedAt = Date.now();
        if (result !== 'started') {
          return round === this.round ? this.settled(result, socket) : 'missing';
        }
      }
      await delay(POLL_MS);
      if (round !== this.round) return 'missing';
    }
  }

  private settled(state: LockServiceState, socket: Duplex): LockServiceState {
    if (state === 'ready' && !socket.destroyed) {
      this.socket = socket;
      socket.once('close', () => this.lost(socket));
      return state;
    }
    this.connecting = null;
    this.reconnectAfter(state === 'missing' || PASSING.has(state) ? RETRY_MS : RETRY_SETTLED_MS);
    return state === 'ready' ? 'missing' : state;
  }

  private reconnectAfter(ms: number): void {
    clearTimeout(this.retry);
    if (!this.wanted) return;
    this.retry = setTimeout(() => void this.state(), ms);
    this.retry.unref?.();
  }

  /** 连一次并打招呼；不是 ready 的都已经关掉 */
  private dial(): Promise<{ socket: Duplex; outcome: DialOutcome }> {
    const socket = this.open();
    const reader = new LockServiceReader();
    return new Promise((resolve) => {
      let settled = false;
      const settle = (outcome: DialOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (outcome !== 'ready') socket.destroy();
        resolve({ socket, outcome });
      };
      const timer = setTimeout(() => settle('missing'), HELLO_TIMEOUT_MS);
      socket.on('data', (chunk: Buffer) => {
        try {
          for (const event of reader.push(chunk)) {
            if (event.kind === 'hello') {
              const current = event.protocol === LOCK_SERVICE_PROTOCOL;
              settle(current ? event.answer : 'outdated');
            } else if (this.socket === socket) {
              this.receive(event);
            }
          }
        } catch {
          settle('outdated');
          socket.destroy();
        }
      });
      socket.on('error', (error: NodeJS.ErrnoException) =>
        settle(OUTCOME_OF_ERROR[error.code as PipeErrorCode] ?? 'broken')
      );
      socket.on('close', () => settle('broken'));
      // 流会先核实对端，核实过了才真的写出去
      socket.write(encodeHello());
    });
  }

  private lost(socket: Duplex): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.connecting = null;
    for (const done of [...this.keys.values()]) done({ sent: false });
    for (const done of [...this.desktopInputs.values()]) done(false);
    const { preview } = this;
    if (this.wanted && preview?.live) void this.beginPreview(preview);
    else this.previewLost();
    this.secureDesktopLost();
    this.reconnectAfter(RECONNECT_MS);
  }

  private receive(event: LockServiceEvent): void {
    switch (event.kind) {
      case 'frame': {
        if (this.secureDesktop) {
          this.secureDesktop.seq += 1;
          this.settleSecureDesktopWaiters(Buffer.from(event.jpeg));
          if (this.secureDesktop.forwardFrames) {
            this.secureDesktop.handlers.onFrame({
              seq: this.secureDesktop.seq,
              data: event.jpeg.toString('base64'),
              width: event.width,
              height: event.height,
              ts: Date.now(),
            });
          }
          return;
        }
        const { preview } = this;
        if (!preview) return;
        this.watchPreview();
        preview.live = true;
        preview.seq += 1;
        preview.handlers.onFrame({
          seq: preview.seq,
          data: event.jpeg.toString('base64'),
          width: event.width,
          height: event.height,
          ts: Date.now(),
        });
        return;
      }
      case 'unavailable':
        this.previewLost();
        return;
      case 'secure-desktop-inactive':
        this.secureDesktopLost();
        return;
      case 'key-result': {
        const { id, sent, attemptsRemaining, retryAfterMs } = event;
        this.keys.get(id)?.({
          sent,
          allowance: { attemptsRemaining, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) },
        });
        return;
      }
      case 'desktop-input-done':
        this.desktopInputs.get(event.id)?.(event.sent);
        return;
    }
  }

  private watchPreview(): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.socket?.write(encodeStop());
      this.previewLost();
    }, FRAME_GAP_MS);
    this.watchdog.unref?.();
  }

  private previewLost(reinstall = false): void {
    clearTimeout(this.watchdog);
    const { preview } = this;
    this.preview = null;
    preview?.handlers.onUnavailable(reinstall);
  }

  private secureDesktopLost(): void {
    const { secureDesktop } = this;
    this.secureDesktop = null;
    this.settleSecureDesktopWaiters(null);
    secureDesktop?.handlers.onInactive();
  }

  private settleSecureDesktopWaiters(jpeg: Buffer | null): void {
    const waiters = [...this.secureDesktopFrameWaiters];
    this.secureDesktopFrameWaiters.clear();
    for (const resolve of waiters) resolve(jpeg);
  }

  private async beginPreview(preview: Preview): Promise<void> {
    preview.live = false;
    clearTimeout(this.watchdog);
    const state = await this.state();
    if (this.preview !== preview) return;
    if (state !== 'ready' || !this.socket) {
      console.log(`[remote-screen] lock screen service: ${state}`);
      this.previewLost(needsReinstall(state));
      return;
    }
    this.socket.write(encodeStart(preview.options));
    this.watchPreview();
  }

  createPreview(): LockPreviewSource {
    let mine: Preview | null = null;
    return {
      start: (options: LockPreviewStartOptions, handlers: LockPreviewHandlers) => {
        mine = { handlers, options, seq: 0, live: false };
        this.preview = mine;
        void this.beginPreview(mine);
      },
      stop: () => {
        // 换画面源时新的已经开始，旧的再停不能把它停掉
        if (!mine || this.preview !== mine) return;
        this.preview = null;
        clearTimeout(this.watchdog);
        this.socket?.write(encodeStop());
      },
    };
  }

  /** 不排队也不重发。只有画面正在显示时才送得出去 */
  async press(
    command: RemoteScreenLockInputCommand,
    stillLocked: () => boolean
  ): Promise<LockKeyResult> {
    const { socket } = this;
    const id = this.nextKeyId;
    const message = encodeKey(id, command);
    if (!socket || !this.preview || !message || !stillLocked()) return { sent: false };
    this.nextKeyId = (id % 0xffff_ffff) + 1;
    return new Promise((resolve) => {
      const done = (result: LockKeyResult) => {
        clearTimeout(timer);
        this.keys.delete(id);
        resolve(result);
      };
      const timer = setTimeout(() => done({ sent: false }), KEY_TIMEOUT_MS);
      this.keys.set(id, done);
      socket.write(message);
    });
  }

  private sendDesktopPayload(build: (id: number) => Buffer): Promise<boolean> {
    const { socket } = this;
    if (!socket || socket.destroyed) return Promise.resolve(false);
    // 安全桌面下电脑上的 Elevated 输入与 Computer-Use 共用服务会话：先起会话再发命令，
    // 否则服务会把 DesktopMouse/DesktopKey 送进 Default 桌面 worker 并被拒绝
    if (!this.preview && !this.secureDesktop && isWinSecureDesktopActive()) {
      this.openSecureDesktop(
        COMPUTER_SECURE_DESKTOP_OPTIONS,
        {
          onFrame: () => {},
          onInactive: () => {},
        },
        false
      );
    }
    const id = this.nextKeyId;
    this.nextKeyId = (id % 0xffff_ffff) + 1;
    const message = build(id);
    return new Promise((resolve) => {
      const done = (sent: boolean) => {
        clearTimeout(timer);
        this.desktopInputs.delete(id);
        resolve(sent);
      };
      const timer = setTimeout(() => done(false), KEY_TIMEOUT_MS);
      this.desktopInputs.set(id, done);
      socket.write(message);
    });
  }

  sendDesktopMouse(x: number, y: number, flags: number, data = 0): Promise<boolean> {
    return this.sendDesktopPayload((id) => encodeDesktopMouse(id, { x, y, flags, data }));
  }

  sendDesktopKey(vk: number, scan: number, flags: number): Promise<boolean> {
    return this.sendDesktopPayload((id) => encodeDesktopKey(id, { vk, scan, flags }));
  }

  /** 解锁状态切入 UAC 安全桌面时拉起 Winlogon 画面与鼠键通道 */
  createSecureDesktopPreview(): SecureDesktopPreviewSource {
    let mine: SecureDesktopPreview | null = null;
    return {
      start: (options, handlers) => {
        mine = this.openSecureDesktop(options, handlers, true);
      },
      stop: () => {
        if (!mine || this.secureDesktop !== mine) return;
        this.secureDesktop = null;
        this.settleSecureDesktopWaiters(null);
        this.socket?.write(encodeStopSecureDesktop());
      },
    };
  }

  private openSecureDesktop(
    options: { maxWidth: number; maxHeight: number; quality: number },
    handlers: SecureDesktopHandlers,
    forwardFrames: boolean
  ): SecureDesktopPreview {
    const mine: SecureDesktopPreview = { handlers, options, seq: 0, forwardFrames };
    this.secureDesktop = mine;
    const clamped = {
      maxWidth: Math.min(3840, Math.max(320, Math.round(options.maxWidth))),
      maxHeight: Math.min(3840, Math.max(240, Math.round(options.maxHeight))),
      quality: Math.min(95, Math.max(20, Math.round(options.quality))),
    };
    if (this.socket && !this.socket.destroyed) {
      this.socket.write(encodeStartSecureDesktop(clamped));
    } else {
      void this.state().then((status) => {
        if (this.secureDesktop !== mine) return;
        if (status !== 'ready' || !this.socket || this.socket.destroyed) {
          this.secureDesktopLost();
          return;
        }
        this.socket.write(encodeStartSecureDesktop(clamped));
      });
    }
    return mine;
  }

  /** AI 操控电脑在 UAC 安全桌面下抓取单帧 JPEG（无正在进行的远控预览时） */
  captureSecureDesktopFrame(
    options: { maxWidth: number; maxHeight: number; quality: number },
    timeoutMs = 2_500
  ): Promise<Buffer | null> {
    if (!this.ready || this.preview) return Promise.resolve(null);
    // 保留会话给随后的 Computer-Use 输入复用；UAC 关闭时服务会发 secure-desktop-inactive 清掉它
    if (!this.secureDesktop) {
      this.openSecureDesktop(
        options,
        {
          onFrame: () => {},
          onInactive: () => {},
        },
        false
      );
    }
    return this.waitForSecureDesktopFrame(timeoutMs);
  }

  private waitForSecureDesktopFrame(timeoutMs: number): Promise<Buffer | null> {
    if (!this.secureDesktop) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (jpeg: Buffer | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.secureDesktopFrameWaiters.delete(finish);
        resolve(jpeg);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      this.secureDesktopFrameWaiters.add(finish);
    });
  }
}
