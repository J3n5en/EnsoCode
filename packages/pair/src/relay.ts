import type { RevocationProof } from './protocol';

/** 中继默认地址与连接工具。域名可在设置里改，此处仅作缺省值。 */

import { type HedgedDialAttempt, HedgedDialError, hedgedDial } from './hedgedDial';
import { RELAY_CONNECT_TIMEOUT_MS } from './revive';
import type {
  RelayConnectParams,
  RelaySocketFactory,
  RelaySocketLike,
  RelayTransportKind,
  RelayTransportLane,
} from './transport';

export const DEFAULT_RELAY_URL = 'https://enso-relay.j3.do';
export const HEDGED_WS_STAGGER_MS = 2_500;
export const HEDGED_WS_MAX_ATTEMPTS = 2;
export const HEDGED_RACE_REPLACED_GRACE_MS = 5_000;

/** http(s) → ws(s)，并去掉尾部斜杠 */
export function toWebSocketUrl(relayUrl: string): string {
  return relayUrl.trim().replace(/\/+$/, '').replace(/^http/, 'ws');
}

export function normalizeRelayUrl(relayUrl: string): string {
  return relayUrl.trim().replace(/\/+$/, '');
}

/** 指数退避 + 抖动：1s → 2s → 4s… 上限 30s，避免 DO 回收后重连风暴 */
export function backoffDelay(attempt: number): number {
  if (attempt <= 0) return 0;
  const base = Math.min(30_000, 1000 * 2 ** (attempt - 1));
  return Math.round(base * (0.7 + Math.random() * 0.6));
}

/** 配对成功后两端各自持久化的凭据 */
export interface PairedDevice {
  pairId: string;
  /** host 侧存 hostToken，phone 侧存 deviceToken */
  token: string;
  /** base64url 编码的 32 字节 contentKey */
  contentKey: string;
  deviceName: string;
  relayUrl: string;
  pairedAt: number;
}

/**
 * 解绑：清中继房间（含 DO storage token），两端重连即被拒。需持本端 token 鉴权。
 * `fetchImpl` 由调用方注入：桌面端在中继允许自签证书时传只作用于该中继的 fetch。
 */
export async function revokePairing(
  relayUrl: string,
  pairId: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
  proof?: RevocationProof
): Promise<void> {
  const url = `${normalizeRelayUrl(relayUrl)}/v1/pair/${encodeURIComponent(pairId)}?token=${encodeURIComponent(token)}`;
  const init: RequestInit = proof
    ? {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proof }),
      }
    : { method: 'DELETE' };
  await fetchImpl(url, init);
}

export interface HedgedRelaySocketOptions {
  /** 后续对冲尝试错峰延迟（ms），默认 2500ms */
  readonly staggerMs?: number;
  /** 整次建连严格外层超时（ms），默认 RELAY_CONNECT_TIMEOUT_MS (8000ms) */
  readonly deadlineMs?: number;
  /** 最大并行对冲尝试次数，默认 2 */
  readonly maxAttempts?: number;
}

function isTerminalClose(code: number, reason: string): boolean {
  return code === 1008 || reason === 'revoked' || code === 4001 || reason === 'replaced';
}

class SocketCloseError extends Error {
  constructor(
    readonly code: number,
    readonly reason: string
  ) {
    super(`ws closed ${code}${reason ? `: ${reason}` : ''}`);
  }
}

/**
 * 带对冲拨号与硬截止时间的 RelaySocketLike 包装器：
 * 解决蜂窝 + 代理软件（如 Surge）将单条 WebSocket 握手无限卡死在 CONNECTING 的问题。
 * 首路按正常路径立即拨号；超过 staggerMs 仍未 open 时错峰发起备份尝试，谁先 open 用谁，
 * 输家立即关闭；若输家已注册到中继并在宽限期内把胜者 4001 顶掉，降级为普通断线重连。
 */
class HedgedRelaySocket implements RelaySocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  private active: RelaySocketLike | null = null;
  private closed = false;
  private dialAbort = new AbortController();
  private raceGraceUntil = 0;
  private detail = 'hedged-init';
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(
    private baseFactory: RelaySocketFactory,
    private params: RelayConnectParams,
    options: HedgedRelaySocketOptions = {}
  ) {
    const staggerMs = options.staggerMs ?? HEDGED_WS_STAGGER_MS;
    const deadlineMs = options.deadlineMs ?? RELAY_CONNECT_TIMEOUT_MS;
    const maxAttempts = Math.max(1, options.maxAttempts ?? HEDGED_WS_MAX_ATTEMPTS);

    const attempts: HedgedDialAttempt<{
      ws: RelaySocketLike;
      earlyMessages: { data: unknown }[];
    }>[] = Array.from({ length: maxAttempts }, (_, index) => ({
      id: `ws-${index + 1}`,
      delayMs: index * staggerMs,
      dial: (signal) => this.dialOnce(signal),
    }));

    const startedAt = Date.now();
    void hedgedDial(attempts, {
      deadlineMs,
      signal: this.dialAbort.signal,
      onDiscard: ({ ws }) => this.disposeSocket(ws, 1000, 'hedged-loser'),
    }).then(
      (result) => {
        if (this.closed) {
          this.disposeSocket(result.value.ws, 1000, 'hedged-closed');
          return;
        }
        if (result.startedCount > 1) {
          this.raceGraceUntil = Date.now() + HEDGED_RACE_REPLACED_GRACE_MS;
        }
        this.active = result.value.ws;
        this.detail =
          result.startedCount > 1
            ? `hedged-ok(#${result.attemptIndex + 1}/${result.startedCount},${Date.now() - startedAt}ms)`
            : `ws-ok(${Date.now() - startedAt}ms)`;
        this.attachWinner(result.value.ws);
        this.readyState = 1;
        this.onopen?.();
        this.dispatch('open', { type: 'open' });
        for (const msg of result.value.earlyMessages) {
          if (this.closed || this.active !== result.value.ws) break;
          this.onmessage?.(msg);
          this.dispatch('message', msg);
        }
      },
      (err) => {
        if (this.closed) return;
        const dialErr = err instanceof HedgedDialError ? err : null;
        const terminal = dialErr?.errors.find(
          (e): e is SocketCloseError =>
            e instanceof SocketCloseError && isTerminalClose(e.code, e.reason)
        );
        if (terminal) {
          this.detail = `ws-terminal(${terminal.code},${terminal.reason})`;
          this.finishClose(terminal.code, terminal.reason);
          return;
        }
        const reason =
          dialErr?.code === 'deadline'
            ? `hedged-deadline(${deadlineMs}ms)`
            : `hedged-${dialErr?.code ?? 'failed'}`;
        this.detail = reason;
        this.params.onTransportEvent?.({
          cause: dialErr?.code === 'deadline' ? 'handshake' : 'dial-failed',
          transport: 'wss',
          code: 1006,
          detail: reason,
        });
        this.finishClose(1006, reason);
      }
    );
  }

  get transportKind(): RelayTransportKind {
    return this.active?.transportKind ?? 'ws';
  }

  get transportDetail(): string {
    return this.active?.transportDetail ?? this.detail;
  }

  private dialOnce(
    signal: AbortSignal
  ): Promise<{ ws: RelaySocketLike; earlyMessages: { data: unknown }[] }> {
    if (signal.aborted || this.closed) {
      return Promise.reject(new Error('dial aborted'));
    }
    return new Promise<{ ws: RelaySocketLike; earlyMessages: { data: unknown }[] }>(
      (resolve, reject) => {
        let ws: RelaySocketLike;
        try {
          ws = this.baseFactory(this.params);
        } catch (err) {
          reject(err);
          return;
        }
        ws.binaryType = this.binaryType;
        let done = false;
        const earlyMessages: { data: unknown }[] = [];

        const detach = (): void => {
          signal.removeEventListener('abort', onAbort);
          ws.onopen = null;
          ws.onclose = null;
          ws.onerror = null;
        };

        const onAbort = (): void => {
          if (done) return;
          done = true;
          detach();
          this.disposeSocket(ws, 1000, 'hedged-abort');
          reject(new Error('dial aborted'));
        };

        signal.addEventListener('abort', onAbort, { once: true });

        ws.onopen = () => {
          if (done) return;
          done = true;
          detach();
          // 缓存 onopen 到胜者接管微任务之间同步到达的消息，避免丢掉首条 host-online
          ws.onmessage = (event) => {
            earlyMessages.push(event);
          };
          resolve({ ws, earlyMessages });
        };

        ws.onclose = (ev) => {
          if (done) return;
          done = true;
          detach();
          // 凭据失效（1008）立即终止整个对冲，不再白跑其他尝试
          if (ev.code === 1008 || ev.reason === 'revoked') {
            this.finishClose(ev.code, ev.reason);
          }
          reject(new SocketCloseError(ev.code, ev.reason));
        };

        ws.onerror = () => {
          if (done) return;
          try {
            ws.close();
          } catch {}
          if (!done) {
            done = true;
            detach();
            reject(new SocketCloseError(1006, 'ws-error'));
          }
        };
      }
    );
  }

  private attachWinner(ws: RelaySocketLike): void {
    ws.binaryType = this.binaryType;
    ws.onmessage = (event) => {
      if (this.active !== ws || this.closed) return;
      this.onmessage?.(event);
      this.dispatch('message', event);
    };
    ws.onclose = (event) => {
      if (this.active !== ws || this.closed) return;
      this.active = null;
      let code = event.code;
      let reason = event.reason;
      if ((code === 4001 || reason === 'replaced') && Date.now() < this.raceGraceUntil) {
        code = 1006;
        reason = 'race-replaced';
      }
      this.finishClose(code, reason);
    };
    ws.onerror = () => {
      if (this.active !== ws || this.closed) return;
      this.onerror?.();
      this.dispatch('error', { type: 'error' });
    };
  }

  private disposeSocket(ws: RelaySocketLike, code: number, reason: string): void {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    try {
      ws.close(code, reason);
    } catch {}
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    if (!this.dialAbort.signal.aborted) this.dialAbort.abort();
    const active = this.active;
    this.active = null;
    if (active) this.disposeSocket(active, code, reason);
    const event = { code, reason };
    this.onclose?.(event);
    this.dispatch('close', event);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch {}
    }
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.closed || !this.active) return;
    this.active.send(data);
  }

  sendOnLane(data: ArrayBuffer | Uint8Array, lane: RelayTransportLane): void {
    if (this.closed || !this.active) return;
    if (this.active.sendOnLane) {
      this.active.sendOnLane(data, lane);
      return;
    }
    this.active.send(data);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    if (!this.dialAbort.signal.aborted) this.dialAbort.abort();
    const active = this.active;
    this.active = null;
    if (active) this.disposeSocket(active, code, reason);
  }
}

export function createHedgedRelaySocket(
  baseFactory: RelaySocketFactory,
  params: RelayConnectParams,
  options?: HedgedRelaySocketOptions
): RelaySocketLike {
  return new HedgedRelaySocket(baseFactory, params, options);
}
