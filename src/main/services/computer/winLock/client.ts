import type { Duplex } from 'node:stream';
import type { LockServiceState, RemoteScreenLockInputCommand } from '@shared/computer/remoteScreen';
import type { LockInputAllowance } from '../lockInputLimiter';
import type {
  LockPreviewHandlers,
  LockPreviewSource,
  LockPreviewStartOptions,
} from '../remoteScreenLockPreview';
import { openLockServicePipe, type PipeErrorCode } from './pipe';
import {
  encodeHello,
  encodeKey,
  encodeStart,
  encodeStop,
  LOCK_SERVICE_PROTOCOL,
  type LockServiceEvent,
  LockServiceReader,
} from './protocol';

const HELLO_TIMEOUT_MS = 5_000;
/** 服务最多等 worker 2 秒，再晚就当没送到 */
const KEY_TIMEOUT_MS = 3_000;
/** 画面不变时服务也每秒发一张 */
const FRAME_GAP_MS = 10_000;
const RECONNECT_MS = 10_000;

export interface LockKeyResult {
  sent: boolean;
  /** 服务答了才有 */
  allowance?: LockInputAllowance;
}

interface Connection {
  socket: Duplex;
  state: Promise<LockServiceState>;
}

const STATE_OF_ERROR: Readonly<Record<PipeErrorCode, LockServiceState>> = {
  ENOENT: 'missing',
  EIO: 'missing',
  EACCES: 'refused',
  EBUSY: 'busy',
  EUNTRUSTED: 'untrusted',
};

/** 连不上或版本不合才要重装。busy 是别的程序暂时连着，不是组件坏了 */
function needsReinstall(state: LockServiceState | undefined): boolean {
  return state !== undefined && state !== 'ready' && state !== 'busy';
}

/** 到锁屏服务的唯一一条连接。服务同时只接一个，所以开关打开期间一直占着它 */
export class LockServiceClient {
  private connection: Connection | null = null;
  private wanted = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private preview: { handlers: LockPreviewHandlers; seq: number } | null = null;
  private watchdog: ReturnType<typeof setTimeout> | undefined;
  private nextKeyId = 1;
  private readonly keys = new Map<number, (result: LockKeyResult) => void>();

  constructor(private readonly open: () => Duplex = () => openLockServicePipe()) {}

  /** 跟随「锁屏时查看画面」开关 */
  keepConnected(on: boolean): void {
    this.wanted = on;
    clearTimeout(this.retry);
    if (on) void this.state();
    else this.connection?.socket.destroy();
  }

  state(): Promise<LockServiceState> {
    this.connection ??= this.dial();
    return this.connection.state;
  }

  private dial(): Connection {
    const socket = this.open();
    const reader = new LockServiceReader();
    const state = new Promise<LockServiceState>((resolve) => {
      let outcome: LockServiceState | undefined;
      const settle = (found: LockServiceState) => {
        if (outcome) return;
        outcome = found;
        clearTimeout(timer);
        resolve(found);
        if (found !== 'ready') socket.destroy();
      };
      const timer = setTimeout(() => settle('missing'), HELLO_TIMEOUT_MS);
      socket.on('data', (chunk: Buffer) => {
        try {
          for (const event of reader.push(chunk)) {
            if (event.kind === 'hello') {
              const current = event.protocol === LOCK_SERVICE_PROTOCOL;
              settle(!current ? 'outdated' : event.accepted ? 'ready' : 'refused');
            } else if (this.connection === connection) {
              this.receive(event);
            }
          }
        } catch {
          settle('outdated');
          socket.destroy();
        }
      });
      socket.on('error', (error: NodeJS.ErrnoException) =>
        settle(STATE_OF_ERROR[error.code as PipeErrorCode] ?? 'missing')
      );
      socket.on('close', () => {
        settle('missing');
        if (this.connection === connection) this.disconnected(outcome);
      });
      // 流会先核实对端，核实过了才真的写出去
      socket.write(encodeHello());
    });
    const connection: Connection = { socket, state };
    return connection;
  }

  private disconnected(outcome: LockServiceState | undefined): void {
    this.connection = null;
    for (const done of [...this.keys.values()]) done({ sent: false });
    this.previewLost(needsReinstall(outcome));
    clearTimeout(this.retry);
    if (!this.wanted) return;
    this.retry = setTimeout(() => void this.state(), RECONNECT_MS);
    this.retry.unref?.();
  }

  private receive(event: LockServiceEvent): void {
    switch (event.kind) {
      case 'frame': {
        const { preview } = this;
        if (!preview) return;
        this.watchPreview();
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
      case 'key-result': {
        const { id, sent, attemptsRemaining, retryAfterMs } = event;
        this.keys.get(id)?.({
          sent,
          allowance: { attemptsRemaining, ...(retryAfterMs > 0 ? { retryAfterMs } : {}) },
        });
        return;
      }
    }
  }

  private watchPreview(): void {
    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      this.connection?.socket.write(encodeStop());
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

  createPreview(): LockPreviewSource {
    let mine: typeof this.preview = null;
    return {
      start: (opts: LockPreviewStartOptions, handlers: LockPreviewHandlers) => {
        const current = { handlers, seq: 0 };
        mine = current;
        this.preview = current;
        void this.state().then((state) => {
          if (this.preview !== current) return;
          if (state !== 'ready') {
            console.log(`[remote-screen] lock screen service: ${state}`);
            this.previewLost(needsReinstall(state));
            return;
          }
          this.connection?.socket.write(encodeStart(opts));
          this.watchPreview();
        });
      },
      stop: () => {
        // 换画面源时新的已经开始，旧的再停不能把它停掉
        if (!mine || this.preview !== mine) return;
        this.preview = null;
        clearTimeout(this.watchdog);
        this.connection?.socket.write(encodeStop());
      },
    };
  }

  /** 不排队也不重发。只有画面正在显示时才送得出去 */
  async press(
    command: RemoteScreenLockInputCommand,
    stillLocked: () => boolean
  ): Promise<LockKeyResult> {
    const socket = this.connection?.socket;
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
}
