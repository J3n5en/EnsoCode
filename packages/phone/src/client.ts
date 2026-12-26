import {
  adaptiveProbeTimeoutMs,
  attachHeartbeat,
  backoffDelay,
  createBrowserDirectPeerFactory,
  createFrameReplay,
  DirectLink,
  type DirectPeerFactory,
  type DirectTransport,
  type FrameReplay,
  fromBase64Url,
  type Heartbeat,
  type HostToPhone,
  type HostToRemote,
  isConnectStuck,
  isForegroundSocketStale,
  isHostRemoteFrame,
  isReplayHello,
  type NudgeReason,
  openFrame,
  type PairedDevice,
  type PhoneToHost,
  RELAY_CONNECT_TIMEOUT_MS,
  RELAY_DRAIN_LIMIT_MS,
  RelayDrain,
  type RelaySocketFactory,
  type RelaySocketLike,
  sealFrame,
  sealFrameV2,
  shouldReplaceOnNudge,
  toWebSocketUrl,
  verifyRevocationProof,
} from '@enso/pair';
import {
  classifyLinkDrop,
  isLinkDropCause,
  type LinkDropInput,
  type LinkDropTransport,
} from './desk/linkDropJournal';
import { createResilientRelaySocket } from './nativeBridge';

/**
 * 与中继的长连接：自动重连（指数退避 + 抖动）、端到端加解密、防重放与 WebRTC 直连升级。
 */

export type ConnState =
  | 'connecting'
  | 'online'
  | 'host-offline'
  | 'unauthorized'
  /** 同一配对已被另一个页面连上：停链，刷新页面可再连 */
  | 'replaced'
  | 'offline';

/** 与 pairHost / pairGuest 同口径的单帧预检，留出中继 1MB 上限的余量（直连拼帧同限） */
const RELAY_FRAME_LIMIT = 1_000_000;
/** host 处理 peer-joined 最多落后中继这么久；直连可用时由 releaseRelayOnly 提前结束，这里只兜底 */
const RESET_RELAY_ONLY_MS = 3_000;
const RELAY_HEARTBEAT_NORMAL_MS = 15_000;
const RELAY_HEARTBEAT_DIRECT_MS = 35_000;

export interface ClientEvents {
  onState(state: ConnState): void;
  /** 桌面下发 VAPID 公钥：有它才能 pushManager.subscribe */
  onPushConfig?(vapidPublicKey: string): void;
  /** 业务帧出口切换：直连（WebRTC）↔ 中继 */
  onTransport?(transport: DirectTransport): void;
  /** 当前业务通道 ping→pong 往返（ms） */
  onRtt?(ms: number): void;
  /** 直连诊断行（协商结果、回前台恢复 start/open/ok/fail 及耗时），给诊断 trace 用 */
  onDirectDiagnostic?(line: string): void;
  /** 桌面支持桌面模式（host-info.remoteDesktop）；旧桌面缺省 */
  onRemoteDesktop?(available: boolean): void;
  /** 超过中继单帧上限被本地拦下 */
  onCommandRejected?(command: string, error: string): void;
  /** 远程桌面隧道帧（rpc-* / asset / part） */
  onRemoteFrame?(frame: HostToRemote): void;
  /** 结构化断链/回落/换链事件，供 LinkDropJournal 落盘与上报 */
  onLinkDrop?(drop: LinkDropInput): void;
}

export class PairClient {
  private ws: RelaySocketLike | null = null;
  private heartbeat: Heartbeat | null = null;
  private contentKey: Uint8Array;
  /** 直连和中继共用这一份：帧只封一次，再选路 */
  private hostFrameV2 = false;
  private replay: FrameReplay = createFrameReplay(
    (key, payload, nonce) =>
      this.hostFrameV2 ? sealFrameV2(key, payload, { nonce }) : sealFrame(key, payload, nonce),
    (key, frame) => openFrame(key, frame)
  );
  /**
   * 防重放刚因 host-online 重置：此时发的帧不带锁定前缀。经直连会先于中继的 peer-joined
   * 到达 host，被它仍锁定的旧前缀静默丢弃；这段时间改走中继，保证排在 peer-joined 之后。
   */
  private relayOnlyUntil = 0;
  /** 最近一次 host-online 的时刻，及那之后桌面多久回了 replay-hello、直连是否应答过 */
  private relayOnlySince = 0;
  private relayOnlyRtt: number | null = null;
  private directAlive = false;
  private drain = new RelayDrain();
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** 中继已告知配对被解除：与 closed（本端主动关闭）区分，前者要提示用户重新配对 */
  private revoked = false;
  /** 被同角色新连接顶替：与 revoked 区分，配对没坏，只是这个页面不该再占着 */
  private replaced = false;
  private direct: DirectLink;
  private receiveQueue = Promise.resolve();
  /** 严格 FIFO：bulk 只有桌面隧道的分片在用，它后面的小帧（如粘贴后的回车）不能插队 */
  private sendQueue = Promise.resolve();
  private lastRelayRtt: number | null = null;
  /** 当前这条 WS 已经发过进房 snapshot；host-online 立刻再来时不再打第二遍 */
  private roomPrimed = false;
  /**
   * 当前这条 WS 已收到中继进房时回的首条在线状态帧。此后再来 host-online 说明 host 换了新连接
   * 重新进房（顶替半开旧连接时中继不发 host-offline），必须重新进房。
   */
  private roomStatusSeen = false;
  /** 上次退到后台的时刻；回前台用来判断 TCP 是否多半已被冻死 */
  private hiddenAt: number | null = null;
  /** 换中继 socket 期间先别发 offer，等 host-online 再 ICE restart */
  private pendingDirectRestart = false;
  private probeNonce = 0;
  private probeSentAt: number | null = null;
  private relayEpoch: string | null = null;
  private relaySeq = 0;
  private lastReplayedFrom: number | null = null;
  private lastDirectTransport: DirectTransport = 'relay';

  constructor(
    private device: PairedDevice,
    private events: ClientEvents,
    directFactory: DirectPeerFactory | null = createBrowserDirectPeerFactory(),
    private socketFactory: RelaySocketFactory = createResilientRelaySocket
  ) {
    this.contentKey = fromBase64Url(device.contentKey);
    this.direct = new DirectLink({
      role: 'guest',
      factory: directFactory,
      sendSignal: (signal) => this.sendViaRelay(signal as PhoneToHost),
      onFrame: (frame) => this.enqueueFrame(frame),
      onTransportChange: (t) => {
        const prev = this.lastDirectTransport;
        this.lastDirectTransport = t;
        if (t === 'relay') {
          this.directAlive = false;
          this.drain.cancel();
        } else {
          this.releaseRelayOnly();
        }
        this.heartbeat?.setIntervalMs?.(
          t === 'direct' ? RELAY_HEARTBEAT_DIRECT_MS : RELAY_HEARTBEAT_NORMAL_MS
        );
        if (prev === 'direct' && t === 'relay' && !this.closed && !this.revoked) {
          this.events.onLinkDrop?.({
            cause: 'route-switch',
            transport: 'direct',
            detail: 'direct-to-relay',
          });
        }
        if (t === 'relay' && this.ws?.readyState !== 1 && !this.revoked && !this.closed) {
          this.events.onState('offline');
        }
        this.events.onTransport?.(t);
      },
      onResync: () => {
        this.roomPrimed = false;
        this.primeRoom();
      },
      onDiagnostic: (line) => {
        console.info(`[pair] ${line}`);
        this.events.onDirectDiagnostic?.(line);
      },
      onRtt: (ms) => {
        // 只认 host-online 之后发出的 ping：更早的应答不能证明通道现在还通
        if (Date.now() - ms >= this.relayOnlySince) {
          this.directAlive = true;
          this.releaseRelayOnly();
        }
        this.events.onRtt?.(ms);
      },
      onNeedRelayProbe: () => this.sendRelayProbe(),
    });
  }

  get hostV2(): boolean {
    return this.hostFrameV2;
  }

  /** 当前会话握手质询 nonce，用于绑定认证撤销证明 */
  sessionNonce(): string {
    return this.replay.localChallenge();
  }

  private acceptedRevocationNonces(): string[] {
    const challenge = this.replay.localChallenge();
    return this.relayEpoch ? [challenge, this.relayEpoch] : [challenge];
  }

  private verifyRevocation(control: unknown): Promise<boolean> {
    return verifyRevocationProof(this.contentKey, control, {
      pairId: this.device.pairId,
      acceptedNonces: this.acceptedRevocationNonces(),
    });
  }

  transport(): DirectTransport {
    return this.direct.transport();
  }

  diagnostics(): {
    relayKind: string | null;
    relayDetail: string | null;
    hostV2: boolean;
    relayEpoch: string | null;
    relaySeq: number;
    replayedFrom: number | null;
    directRttMs: number | null;
    relayRttMs: number | null;
    relayPingMs: number | null;
  } {
    const rtt = this.direct.rtt();
    return {
      relayKind: this.ws?.transportKind ?? null,
      relayDetail: this.ws?.transportDetail ?? null,
      hostV2: this.hostFrameV2,
      relayEpoch: this.relayEpoch,
      relaySeq: this.relaySeq,
      replayedFrom: this.lastReplayedFrom,
      directRttMs: rtt.directMs,
      relayRttMs: rtt.relayMs,
      relayPingMs: this.lastRelayRtt,
    };
  }

  connect(): void {
    if (this.closed || this.revoked || this.replaced || (this.ws && this.ws.readyState < 2)) return;
    // 直连还通（回前台换中继 socket）不算断：报连接中会让上层把请求全部挂起，等新中继进房
    if (this.direct.transport() !== 'direct') this.events.onState('connecting');
    const base = toWebSocketUrl(this.device.relayUrl);
    const resume =
      this.relayEpoch !== null
        ? `&relayEpoch=${encodeURIComponent(this.relayEpoch)}&sinceRelaySeq=${this.relaySeq}`
        : '';
    const url = `${base}/v1/pair/${encodeURIComponent(this.device.pairId)}?role=guest&token=${encodeURIComponent(this.device.token)}${resume}`;
    let ws: RelaySocketLike;
    try {
      ws = this.socketFactory({
        relayUrl: this.device.relayUrl,
        wsUrl: url,
        pairId: this.device.pairId,
        role: 'guest',
        token: this.device.token,
        ...(this.relayEpoch !== null
          ? { relayEpoch: this.relayEpoch, sinceRelaySeq: this.relaySeq }
          : {}),
        onTransportEvent: (event) => {
          this.events.onLinkDrop?.({
            cause: isLinkDropCause(event.cause) ? event.cause : 'dial-failed',
            transport: event.transport,
            ...(event.code !== undefined ? { code: event.code } : {}),
            ...(event.detail ? { detail: event.detail } : {}),
            ...(event.posixError !== undefined ? { posixError: event.posixError } : {}),
          });
        },
        verifyRevocation: (control) => this.verifyRevocation(control),
      });
    } catch (error) {
      this.events.onLinkDrop?.({
        cause: 'dial-failed',
        transport: 'wss',
        detail: error instanceof Error ? error.message : String(error),
      });
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.roomPrimed = false;
    this.roomStatusSeen = false;

    // 半开死链的 close 事件可能永不到达：心跳判死后直接走关闭路径，幂等防双跑
    let settled = false;
    let wasOpen = false;
    let hadError = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    const transportOf = (): LinkDropTransport => (ws.transportKind === 'quic' ? 'quic' : 'wss');
    const closed = (
      code: number | null,
      reason = '',
      overrideCause?: LinkDropInput['cause']
    ): void => {
      if (settled) return;
      settled = true;
      if (connectTimer) clearTimeout(connectTimer);
      if (this.ws !== ws) return;
      const transport = transportOf();
      this.heartbeat?.stop();
      this.heartbeat = null;
      this.ws = null;
      this.roomPrimed = false;
      this.drain.cancel();
      // 信令通道没了：协商中的一代中止，等新中继 host-online 再发起
      this.direct.peerOnline(false);
      // 4001 = 同角色被新连接顶替：另一个页面打开了同一配对
      if (code === 4001 || reason === 'replaced') {
        this.events.onLinkDrop?.({
          cause: 'server-closed',
          transport,
          code: 4001,
          detail: reason || 'replaced',
        });
        this.suspendReplaced();
        return;
      }
      // 1008 = 中继判定凭据已失效（解绑时下发，或带失效凭据重连时下发，都不带证明）：停止重连并提示重新配对
      if (code === 1008 || this.revoked) {
        this.events.onLinkDrop?.({
          cause: 'server-closed',
          transport,
          code: code ?? 1008,
          detail: reason || 'revoked',
        });
        this.revoke();
        return;
      }
      if (this.closed) return;
      if (overrideCause) {
        this.events.onLinkDrop?.({
          cause: overrideCause,
          transport,
          ...(code !== null ? { code } : {}),
          ...(reason ? { detail: reason } : {}),
        });
      } else {
        const classified = classifyLinkDrop({
          code,
          reason,
          transport,
          wasOpen,
          fallbackCause: hadError ? 'socket-error' : 'server-closed',
        });
        this.events.onLinkDrop?.({
          cause: classified.cause,
          transport,
          ...(code !== null ? { code } : {}),
          ...(classified.detail ? { detail: classified.detail } : {}),
          ...(classified.posixError !== undefined ? { posixError: classified.posixError } : {}),
        });
      }
      if (this.direct.transport() !== 'direct') {
        this.events.onState('offline');
      }
      this.scheduleReconnect();
    };
    this.heartbeat = attachHeartbeat(
      ws as unknown as WebSocket,
      () => {
        closed(null, 'heartbeat-timeout', 'heartbeat');
        try {
          ws.close();
        } catch {}
      },
      (ms) => {
        this.lastRelayRtt = ms;
        if (this.direct.transport() === 'relay') this.events.onRtt?.(ms);
      },
      {
        intervalMs:
          this.direct.transport() === 'direct'
            ? RELAY_HEARTBEAT_DIRECT_MS
            : RELAY_HEARTBEAT_NORMAL_MS,
      }
    );
    connectTimer = setTimeout(() => {
      if (isConnectStuck(ws.readyState, RELAY_CONNECT_TIMEOUT_MS)) {
        closed(null, `connect-timeout(${RELAY_CONNECT_TIMEOUT_MS}ms)`, 'handshake');
        try {
          ws.close();
        } catch {}
      }
    }, RELAY_CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.closed || this.revoked || this.ws !== ws) return;
      wasOpen = true;
      clearTimeout(connectTimer);
      this.attempt = 0;
      if (this.direct.transport() !== 'direct') this.primeRoom();
    };

    ws.onmessage = (event) => {
      if (this.closed || this.revoked || this.ws !== ws) return;
      if (typeof event.data === 'string') {
        try {
          const control = JSON.parse(event.data) as {
            type?: string;
            relayEpoch?: unknown;
            relaySeq?: unknown;
            replayedFrom?: unknown;
          };
          if (control.type === 'host-online') {
            if (this.roomStatusSeen) this.roomPrimed = false;
            this.roomStatusSeen = true;
            if (
              typeof control.relayEpoch === 'string' &&
              control.relayEpoch.length > 0 &&
              typeof control.relaySeq === 'number' &&
              Number.isSafeInteger(control.relaySeq) &&
              control.relaySeq >= 0
            ) {
              const replayed =
                typeof control.replayedFrom === 'number' &&
                Number.isSafeInteger(control.replayedFrom) &&
                control.replayedFrom >= 0
                  ? control.replayedFrom
                  : null;
              this.relayEpoch = control.relayEpoch;
              this.lastReplayedFrom = replayed;
              this.relaySeq = replayed ?? control.relaySeq;
            } else {
              this.relayEpoch = null;
              this.relaySeq = 0;
              this.lastReplayedFrom = null;
            }
            this.replay.peerReset();
            this.relayOnlySince = Date.now();
            this.relayOnlyUntil = this.relayOnlySince + RESET_RELAY_ONLY_MS;
            this.relayOnlyRtt = null;
            this.directAlive = false;
            this.drain.cancel();
            this.events.onState('online');
            this.flushDirectRestart();
            // 先落待办的网络变化再置在线：只发起一代协商
            this.direct.peerOnline(true);
            this.primeRoom();
            this.direct.ping();
          } else if (control.type === 'host-offline') {
            this.roomStatusSeen = true;
            this.relayEpoch = null;
            this.relaySeq = 0;
            this.lastReplayedFrom = null;
            this.events.onState('host-offline');
            this.direct.peerOnline(false);
            this.roomPrimed = false;
          } else if (control.type === 'revoked') {
            void this.verifyRevocation(control).then((ok) => {
              if (this.closed || this.revoked || this.replaced) return;
              if (ok) {
                this.revoke();
              } else {
                console.warn('[pair] rejected unauthenticated plaintext revoked control frame');
              }
            });
          }
        } catch {}
        return;
      }
      if (this.relayEpoch !== null) this.relaySeq += 1;
      this.enqueueFrame(new Uint8Array(event.data as ArrayBuffer), ws);
    };

    ws.onclose = (event) => closed(event.code, event.reason);

    ws.onerror = () => {
      hadError = true;
      try {
        ws.close();
      } catch {}
    };
  }

  /** 回前台只探活；网络恢复拆半开链，死链立即重连；QUIC 优先短探活以保留连接迁移 */
  nudge(reason: NudgeReason = 'visibility'): void {
    if (this.closed || this.revoked) return;
    const foreground = reason === 'visibility' || reason === 'resume';
    // 只有从后台回来才算一次恢复：同一次回前台接连到达的 visible / native-fg / focus 不重复恢复、不重置计时
    const returning = foreground && this.hiddenAt !== null;
    if (this.ws?.readyState === 0) {
      if (reason === 'online' || reason === 'network-change') this.pendingDirectRestart = true;
      else if (returning) {
        this.hiddenAt = null;
        this.direct.resume();
      }
      return;
    }
    const hiddenMs = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt;
    this.hiddenAt = null;
    const kind = this.ws?.transportKind ?? null;
    const stale = foreground && isForegroundSocketStale(hiddenMs, undefined, kind);
    const replace =
      stale || shouldReplaceOnNudge(reason, this.ws !== null, this.ws?.readyState ?? null, kind);
    // 直连还显示已连通时由 resume() 探活；不在直连上而中继又旧了，等新中继就绪重新协商
    if (
      reason === 'online' ||
      reason === 'network-change' ||
      (stale && this.direct.transport() !== 'direct')
    ) {
      if (replace) this.pendingDirectRestart = true;
      else this.direct.networkChange();
    }
    if (replace) {
      const replaceCause: LinkDropInput['cause'] =
        reason === 'online' || reason === 'network-change' ? 'network-change' : 'resume-check';
      this.replaceRelay(replaceCause, stale ? `${reason}:stale(${hiddenMs}ms)` : reason);
    } else {
      const probeMs =
        foreground || kind === 'quic' ? adaptiveProbeTimeoutMs(this.lastRelayRtt) : undefined;
      this.heartbeat?.probe(probeMs);
    }
    // 与中继探活/换链并行：中继就绪（peer-online）时直连立刻重来，不等退避
    if (returning) this.direct.resume();
  }

  private flushDirectRestart(): void {
    if (!this.pendingDirectRestart) return;
    this.pendingDirectRestart = false;
    this.direct.networkChange();
  }

  /** 退后台瞬间记下时刻，回前台判断是否该直接换链 */
  conceal(): void {
    this.hiddenAt ??= Date.now();
    // 页面随时会被冻结：别扣着排队的帧，紧接着的 presence / rpc-bye 要立刻发出去
    this.drain.cancel();
  }

  close(): void {
    const active = this.ws;
    this.closed = true;
    this.pendingDirectRestart = false;
    this.relayEpoch = null;
    this.relaySeq = 0;
    if (this.timer) clearTimeout(this.timer);
    if (active) {
      this.events.onLinkDrop?.({
        cause: 'client',
        transport: active.transportKind === 'quic' ? 'quic' : 'wss',
        detail: 'client-close',
      });
    }
    this.drain.cancel();
    this.direct.close();
    this.heartbeat?.stop();
    this.heartbeat = null;
    try {
      active?.close();
    } catch {}
  }

  private scheduleReconnect(): void {
    if (this.closed || this.revoked) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), backoffDelay(this.attempt++));
  }

  private replaceRelay(
    cause: LinkDropInput['cause'] = 'resume-check',
    detail = 'replace-relay'
  ): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.attempt = 0;
    this.direct.peerOnline(false);
    const old = this.ws;
    if (old) {
      this.events.onLinkDrop?.({
        cause,
        transport: old.transportKind === 'quic' ? 'quic' : 'wss',
        detail,
      });
      this.heartbeat?.stop();
      this.heartbeat = null;
      this.ws = null;
      this.roomPrimed = false;
      this.drain.cancel();
      try {
        old.close();
      } catch {}
    }
    this.connect();
  }

  private enqueueFrame(frame: Uint8Array, socket?: RelaySocketLike): void {
    this.receiveQueue = this.receiveQueue
      .then(async () => {
        if (this.closed || this.revoked || (socket && socket !== this.ws)) return;
        await this.handleFrame(frame, socket);
      })
      .catch(() => {});
  }

  private async handleFrame(frame: Uint8Array, socket?: RelaySocketLike): Promise<void> {
    let payload: HostToPhone;
    try {
      const opened = await this.replay.open(this.contentKey, frame);
      if (opened === undefined) return;
      payload = opened as HostToPhone;
    } catch {
      return;
    }
    if (this.closed || this.revoked || (socket && socket !== this.ws)) return;
    if (this.replay.takeHello()) this.send({ type: 'replay-hello' } as PhoneToHost);
    if (isReplayHello(payload)) {
      if (socket) {
        this.relayOnlyRtt ??= Date.now() - this.relayOnlySince;
        this.releaseRelayOnly();
      }
      return;
    }
    if (isHostRemoteFrame(payload)) {
      this.events.onRemoteFrame?.(payload);
      return;
    }
    switch (payload.type) {
      case 'push-config':
        this.events.onPushConfig?.(payload.vapidPublicKey);
        break;
      case 'host-info':
        this.hostFrameV2 =
          Array.isArray(payload.capabilities) && payload.capabilities.includes('frame-v2');
        this.direct.hostInfo(payload);
        this.events.onRemoteDesktop?.(payload.remoteDesktop === true);
        break;
      case 'direct-answer':
      case 'direct-ice':
        this.direct.handleSignal(payload);
        break;
      case 'probe-ack':
        if (payload.nonce === this.probeNonce && this.probeSentAt !== null) {
          const rtt = Date.now() - this.probeSentAt;
          this.probeSentAt = null;
          if (this.drain.ack(payload.nonce)) this.relayOnlyUntil = 0;
          this.direct.noteRelayRtt(rtt);
        }
        break;
      case 'probe':
        this.send({ type: 'probe-ack', nonce: payload.nonce });
        break;
      case 'revoked':
        if (await this.verifyRevocation(payload.proof)) {
          this.revoke();
        } else {
          console.warn('[pair] rejected E2E revoked frame with invalid proof');
        }
        break;
      default:
        break;
    }
  }

  private canSend(): boolean {
    return (
      !this.closed &&
      !this.revoked &&
      (this.direct.transport() === 'direct' || this.ws?.readyState === 1)
    );
  }

  private enqueueSend(task: () => Promise<void>): void {
    this.sendQueue = this.sendQueue.then(task).catch(() => {});
  }

  /** bulk：直连具备独立 pair-bulk DataChannel 时优先走直连 bulk，否则走中继 bulk 车道避免堵主通道 */
  send(command: PhoneToHost, opts?: { bulk?: boolean }): void {
    if (!this.canSend()) return;
    this.enqueueSend(() => this.transmit(command, opts?.bulk === true));
  }

  private async transmit(command: PhoneToHost, bulk: boolean): Promise<void> {
    if (this.closed || this.revoked) return;
    const frame = await this.replay.seal(this.contentKey, command);
    if (this.closed || this.revoked || this.overRelayLimit(frame, command)) return;
    // 出口在封好之后才定：排队期间防重放可能刚重置，或刚允许走直连
    const relayOnly = this.inRelayOnly() || (bulk && !this.direct.hasBulk());
    if (!(relayOnly && this.ws?.readyState === 1)) {
      if (this.direct.send(frame, bulk ? { bulk: true } : undefined)) return;
    }
    this.sendFrameViaRelay(frame, bulk ? 'bulk' : 'ctrl');
  }

  private inRelayOnly(): boolean {
    return Date.now() < this.relayOnlyUntil;
  }

  /**
   * 直连已通时提前结束仅走中继：桌面的 replay-hello 和直连的应答都到了，就排空中继、改走直连，
   * 并告诉桌面它也可以切。任何一步没等到就维持到 relayOnlyUntil。
   * 必须先等 replay-hello：它排在桌面重置后未带锁定前缀的帧后面，而 probe-ack 会插队，
   * 先收到 probe-ack 会提前锁定、丢掉那些帧。
   */
  private releaseRelayOnly(): void {
    if (!this.inRelayOnly() || this.ws?.readyState !== 1 || this.drain.pending) return;
    if (this.direct.transport() !== 'direct') return;
    if (this.relayOnlyRtt === null || this.relayOnlyRtt > RELAY_DRAIN_LIMIT_MS) return;
    if (!this.directAlive) return;
    this.sendRelayProbe();
    const drained = this.drain.start(this.probeNonce);
    this.enqueueSend(async () => {
      if (!(await drained)) return;
      const challenge = this.replay.peerChallenge();
      if (challenge) await this.transmit({ type: 'replay-hello', drained: challenge }, false);
    });
  }

  /** 超限帧本地拦下并回报：中继 CF 版会静默丢弃、Go 版直接断连 */
  private overRelayLimit(frame: Uint8Array, command: PhoneToHost): boolean {
    if (frame.byteLength <= RELAY_FRAME_LIMIT) return false;
    console.warn(`[pair] ${command.type} frame ${frame.byteLength}B over relay limit, dropped`);
    this.events.onCommandRejected?.(command.type, 'frame over relay limit');
    return true;
  }

  private sendFrameViaRelay(frame: Uint8Array, lane: 'ctrl' | 'bulk' = 'ctrl'): void {
    if (this.ws?.readyState !== 1) return;
    const buf =
      frame.byteOffset === 0 && frame.byteLength === frame.buffer.byteLength
        ? (frame.buffer as ArrayBuffer)
        : (frame.slice().buffer as ArrayBuffer);
    if (this.ws.sendOnLane) {
      this.ws.sendOnLane(buf, lane);
      return;
    }
    this.ws.send(buf);
  }

  private sendRelayProbe(): void {
    this.probeNonce = (this.probeNonce + 1) >>> 0;
    this.probeSentAt = Date.now();
    this.sendViaRelay({ type: 'probe', nonce: this.probeNonce });
  }

  private sendViaRelay(command: PhoneToHost, lane: 'ctrl' | 'bulk' = 'ctrl'): void {
    this.enqueueSend(async () => {
      if (this.closed || this.revoked) return;
      const frame = await this.replay.seal(this.contentKey, command);
      if (this.closed || this.revoked || this.overRelayLimit(frame, command)) return;
      this.sendFrameViaRelay(frame, lane);
    });
  }

  /** onopen 与紧随其后的首条 host-online 只进房一次；host 掉线后再上线或换连接重新进房才重拉。 */
  private primeRoom(): void {
    if (this.closed || this.revoked || this.roomPrimed) return;
    if (this.ws?.readyState !== 1) return;
    this.roomPrimed = true;
    const canV2 = typeof DecompressionStream === 'function';
    this.send({ type: 'snapshot', desk: true, ...(canV2 ? { v2: true } : {}) });
  }

  private suspendReplaced(): void {
    this.replaced = true;
    this.pendingDirectRestart = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.drain.cancel();
    this.direct.close();
    this.heartbeat?.stop();
    this.heartbeat = null;
    this.events.onState('replaced');
  }

  private revoke(): void {
    const alreadyRevoked = this.revoked;
    this.revoked = true;
    this.pendingDirectRestart = false;
    this.relayEpoch = null;
    this.relaySeq = 0;
    if (this.timer) clearTimeout(this.timer);
    this.drain.cancel();
    this.direct.close();
    this.heartbeat?.stop();
    this.heartbeat = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try {
        ws.close(1000, 'revoked');
      } catch {}
    }
    if (!alreadyRevoked) this.events.onState('unauthorized');
  }
}
