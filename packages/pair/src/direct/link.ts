import type { HostToPhone, IceServerEntry, PhoneToHost } from '../protocol';
import { createReassembler, encodeChunks, type Reassembler } from './chunk';
import {
  DIRECT_NEGOTIATE_TIMEOUT_MS,
  type DirectAction,
  type DirectEvent,
  type DirectRole,
  type DirectState,
  type DirectTransport,
  directBackoffDelay,
  initialDirectState,
  reduceDirect,
} from './directSession';
import { describeCandidates } from './nat';
import {
  DIRECT_BUFFER_LIMIT,
  DIRECT_BULK_THRESHOLD_BYTES,
  type DirectChannelKind,
  type DirectPeer,
  type DirectPeerFactory,
  isAllowedCandidate,
  normalizeCandidate,
} from './peer';
import { DIRECT_QUALITY_TIMEOUT_MS, directClearlyFaster, shouldPreferRelay } from './rttPrefer';

/** 经中继 E2E 帧交换的直连信令（上下行并集） */
export type DirectSignal = Extract<
  PhoneToHost | HostToPhone,
  { type: 'direct-offer' | 'direct-answer' | 'direct-ice' | 'direct-close' }
>;

export interface DirectLinkDeps {
  role: DirectRole;
  /** null = 本端没有 WebRTC 实现（原生模块加载失败等），永远走中继 */
  factory: DirectPeerFactory | null;
  /** host 自用常量；guest 以 host-info 下发值覆盖 */
  iceServers?: IceServerEntry[];
  /** 把信令帧加密后经中继发出（调用方负责 sealFrame + ws.send） */
  sendSignal(signal: DirectSignal): void;
  /** 直连上收到的完整密文帧 → 调用方走同一 handleFrame */
  onFrame(frame: Uint8Array): void;
  onTransportChange(transport: DirectTransport): void;
  /** 切通道后修复缝隙：guest 重发 snapshot/subscribe，host 重推 meta */
  onResync(): void;
  /** 每代协商的结果与双方候选摘要（NAT 类型 / 地址族），供日志判断为何打不通 */
  onDiagnostic?(line: string): void;
  /** DataChannel ping→pong 往返（ms）；仅直连通道 */
  onRtt?(ms: number): void;
  /** guest：DC 刚开时测中继 E2E；缺省则跳过比速、打开即切直连 */
  onNeedRelayProbe?(): void;
}

/** DataChannel 心跳字节：与分片头（0x00/0x01）区分，在拆片之前拦截 */
const PING = 0x02;
const PONG = 0x03;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 10_000;
/** 回前台探活：对端在局域网/直连上，正常几十毫秒内回 pong */
const PROBE_TIMEOUT_MS = 600;
/** 回前台探活下限：按最近直连往返放宽，但不低于这个值，免得唤醒瞬间的主线程抖动误杀活通道 */
const RESUME_PROBE_MIN_MS = 200;
/** 回前台后这段时间内的直连断开视为后台挂起所致：不退避立刻重连 */
const RESUME_WINDOW_MS = 10_000;
/** 恢复结果（ok/fail）最多追踪这么久：覆盖 15s 协商超时 */
const RESUME_TRACE_MS = 20_000;
const MAX_ACCEPTED_OFFERS = 16;

/** 候选自带 ufrag（浏览器都带）且与当前 offer 对不上：来自页面重开前的旧连接，gen 相同也不能用 */
function isFromOtherOffer(candidate: string, offer: string | undefined): boolean {
  const ufrag = /\sufrag\s+(\S+)/.exec(candidate)?.[1];
  const offered = offer?.match(/^a=ice-ufrag:\S+/gm);
  return Boolean(ufrag && offered && !offered.includes(`a=ice-ufrag:${ufrag}`));
}

/**
 * 状态机 + peer 生命周期 + 定时器 + 分片 + 心跳的胶水，三端共用。
 * 调用方只需：把 host-info / 直连信令 / 在线态 / 网络变化喂进来，并在发送前问 transport()。
 */
export class DirectLink {
  private state: DirectState;
  private peer: DirectPeer | null = null;
  private peerGen = 0;
  private dcOpen = false;
  private iceServers: IceServerEntry[];
  private reassembler: Reassembler = createReassembler();
  private bulkReassembler: Reassembler = createReassembler();
  private negotiateTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatDeadline: ReturnType<typeof setTimeout> | null = null;
  /** 已发出、还没等到 pong 的 ping 发出时刻（有序可靠通道，pong 按序一一对应） */
  private pingQueue: number[] = [];
  /** 回前台探活：还差几个 pong 才轮到本轮探活 ping 的回应；null = 没在探活 */
  private probeAhead: number | null = null;
  private probeDeadline: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private qualityGen: number | null = null;
  private qualityTimer: ReturnType<typeof setTimeout> | null = null;
  private lastDirectRtt: number | null = null;
  private lastRelayRtt: number | null = null;
  /** 跨代保留的最近往返：恢复时据此决定能否免测速，也给诊断看 */
  private recentDirectRtt: number | null = null;
  private recentRelayRtt: number | null = null;
  /** guest 最近一次回前台的时刻；出结果或超时后清空 */
  private resumeAt: number | null = null;
  /** 本次回前台时业务正走直连：上次已选中直连，新通道一开就切，测速事后照做 */
  private resumeFromDirect = false;
  private resumeSkippedQuality = false;

  constructor(private deps: DirectLinkDeps) {
    this.state = initialDirectState(deps.role);
    this.iceServers = deps.iceServers ?? [];
  }

  // ── 输入 ──────────────────────────────────────────────────────────

  /** guest：收到 host-info，读能力与 STUN 列表 */
  hostInfo(info: { capabilities?: string[]; iceServers?: IceServerEntry[] }): void {
    if (info.iceServers) this.iceServers = info.iceServers;
    const capable = this.deps.factory !== null && (info.capabilities ?? []).includes('direct-v1');
    this.dispatch({ type: 'peer-capable', capable });
  }

  peerOnline(online: boolean): void {
    this.dispatch({ type: 'peer-online', online });
  }

  handleSignal(signal: DirectSignal): void {
    switch (signal.type) {
      case 'direct-offer':
        this.pendingOffer = signal.sdp;
        this.dispatch({
          type: 'offer',
          gen: signal.gen,
          duplicate: this.acceptedOffers.includes(signal.sdp),
        });
        break;
      case 'direct-answer':
        if (signal.gen === this.state.gen && this.state.phase === 'negotiating') {
          this.traceResumeStage(`answer gen=${signal.gen}`);
        }
        this.pendingAnswer = signal.sdp;
        this.dispatch({ type: 'answer', gen: signal.gen });
        break;
      case 'direct-ice':
        if (isFromOtherOffer(signal.candidate, this.acceptedOffers.at(-1))) break;
        if (signal.gen === this.state.gen) this.remoteCandidates.push(signal.candidate);
        this.pendingIce = { candidate: signal.candidate, sdpMid: signal.sdpMid };
        this.dispatch({ type: 'ice', gen: signal.gen });
        break;
      case 'direct-close':
        this.dispatch({ type: 'remote-close', gen: signal.gen });
        break;
    }
  }

  networkChange(): void {
    this.dispatch({ type: 'network-change' });
  }

  /**
   * guest 回前台：iOS 后台会掐掉直连 UDP，旧通道要等好几秒才自己报断开。仍显示已连通时按最近往返
   * 短超时探活，没回音当场重协商；冷却中立刻重连；窗口内的断开不计失败、不退避。
   * 信令照旧经中继 E2E，新一代照常 DTLS 握手，不复用旧通道。
   */
  resume(): void {
    if (this.deps.role !== 'guest' || this.closed) return;
    this.resumeAt = Date.now();
    this.resumeFromDirect = this.transport() === 'direct';
    this.deps.onDiagnostic?.(`direct-resume start phase=${this.state.phase}`);
    if (this.resumeFromDirect) {
      const rtt = this.recentDirectRtt;
      this.probe(
        rtt === null
          ? PROBE_TIMEOUT_MS
          : Math.min(PROBE_TIMEOUT_MS, Math.max(RESUME_PROBE_MIN_MS, rtt * 3 + 100))
      );
    }
    this.dispatch({ type: 'resume' });
  }

  /**
   * 回前台只探活：通道还通就继续用，免得拆掉重协商时在途帧全丢；短时间无回音才判死切回中继。
   * 未连通时返回 false，由调用方按网络变化重建。
   */
  probe(timeoutMs = PROBE_TIMEOUT_MS): boolean {
    const peer = this.peer;
    const gen = this.peerGen;
    if (this.transport() !== 'direct' || !peer) return false;
    // 只认这次 ping 的 pong：唤醒时缓冲着的旧帧、退后台前那次心跳迟到的 pong 都不能证明通道现在还通
    this.sendPing(peer);
    this.probeAhead = this.pingQueue.length;
    this.clearProbe();
    this.probeDeadline = setTimeout(() => {
      this.probeDeadline = null;
      this.probeAhead = null;
      if (this.peerGen === gen) this.dcClose(gen);
    }, timeoutMs);
    return true;
  }

  /** 额外测一次直连往返，结果走 onRtt；没回音不判死 */
  ping(): void {
    if (this.transport() === 'direct' && this.peer) this.sendPing(this.peer);
  }

  /** 中继业务 probe 往返（ms）；仅 guest 比速窗口消费 */
  noteRelayRtt(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.lastRelayRtt = ms;
    this.recentRelayRtt = ms;
    this.maybeFinishQuality();
  }

  /** 最近一次直连 ping 与中继 E2E probe 往返（ms），未测过为 null */
  rtt(): { directMs: number | null; relayMs: number | null } {
    return { directMs: this.recentDirectRtt, relayMs: this.recentRelayRtt };
  }

  /** 对端解绑 / 本端遗忘设备：拆干净但对象仍可复用 */
  peerGone(): void {
    this.dispatch({ type: 'peer-gone' });
  }

  close(): void {
    if (this.closed) return;
    this.dispatch({ type: 'peer-gone' });
    this.closed = true;
    // idle/cooldown 态 teardown 为空：定时器与 peer 无条件清干净
    this.clearRetry();
    this.destroyPeer();
  }

  // ── 输出 ──────────────────────────────────────────────────────────

  transport(): DirectTransport {
    return this.state.phase === 'connected' && this.dcOpen ? 'direct' : 'relay';
  }

  hasBulk(): boolean {
    return (
      this.transport() === 'direct' && Boolean(this.peer?.sendBulk && this.peer?.isBulkOpen?.())
    );
  }

  /** 直连可用时分片发出；大帧或 bulk 标记优先走独立 bulk DataChannel，返回 false 表示调用方应改走中继 */
  send(frame: Uint8Array, opts?: { bulk?: boolean }): boolean {
    if (this.transport() !== 'direct' || !this.peer) return false;
    const wantBulk = opts?.bulk === true || frame.byteLength >= DIRECT_BULK_THRESHOLD_BYTES;
    const useBulk = wantBulk && Boolean(this.peer.sendBulk && this.peer.isBulkOpen?.());
    if (useBulk) {
      // bulk 独立缓冲上限判断：背压打满时直接退回中继，绝不阻塞或作废 ctrl 通道
      if ((this.peer.bufferedBulk?.() ?? 0) + frame.byteLength > DIRECT_BUFFER_LIMIT) return false;
      const chunks = encodeChunks(frame);
      for (let i = 0; i < chunks.length; i++) {
        if (!this.peer.sendBulk!(chunks[i])) {
          if (i > 0) this.failGen(this.peerGen);
          return false;
        }
      }
      return true;
    }
    // 余量放不下整帧就整帧走中继：大帧连发时若中途背压，半帧会污染对端拼帧器而作废整条直连
    if ((this.peer.buffered?.() ?? 0) + frame.byteLength > DIRECT_BUFFER_LIMIT) return false;
    const chunks = encodeChunks(frame);
    for (let i = 0; i < chunks.length; i++) {
      if (!this.peer.send(chunks[i])) {
        // 半帧已出：对端拼帧器已污染，本代通道作废重协商，别让下一帧拼到残片后面
        if (i > 0) this.failGen(this.peerGen);
        return false;
      }
    }
    return true;
  }

  // ── 内部：状态机驱动 ──────────────────────────────────────────────

  private pendingOffer = '';
  /** host 最近受理过的 offer，末尾是当前这条。每条的 ICE 凭据都是新生成的，内容相同就是重复投递 */
  private acceptedOffers: string[] = [];
  private pendingAnswer = '';
  private pendingIce: { candidate: string; sdpMid: string | null } | null = null;
  private localCandidates: string[] = [];
  private remoteCandidates: string[] = [];
  private attempt = { trigger: '', startedAt: 0 };
  private lastEnd = 'none';

  private dispatch(event: DirectEvent): void {
    if (this.closed) return;
    const prev = this.state;
    const wasDirect = this.transport() === 'direct';
    const { state, actions } = reduceDirect(this.state, event);
    this.state = state;
    const restarted = actions.some((a) => a.type === 'create-offer' || a.type === 'accept-offer');
    this.diagnose(prev, event, restarted);
    if (restarted) this.attempt = { trigger: this.triggerOf(event), startedAt: Date.now() };
    for (const action of actions) this.run(action);
    this.traceResume(prev, wasDirect, event);
  }

  /** 回前台恢复仍在追踪：超过追踪时长即作废，免得很久以后的普通协商被记成恢复、跳过测速 */
  private resuming(): boolean {
    if (this.resumeAt !== null && Date.now() - this.resumeAt > RESUME_TRACE_MS)
      this.resumeAt = null;
    return this.resumeAt !== null;
  }

  private dcClose(gen: number): void {
    const resumed = this.resuming() && Date.now() - this.resumeAt! <= RESUME_WINDOW_MS;
    this.dispatch({ type: 'dc-close', gen, resumed });
  }

  /** 恢复路径的结果打点：开始见 resume()，这里补 ok / fail / slower 与距回前台的耗时 */
  private traceResume(prev: DirectState, wasDirect: boolean, event: DirectEvent): void {
    if (!this.resuming()) return;
    const ms = Date.now() - this.resumeAt!;
    let outcome: string | null = null;
    if (!wasDirect && this.transport() === 'direct') {
      outcome = `ok gen=${this.state.gen} +${ms}ms ${this.resumeSkippedQuality ? 'fast' : 'measured'}`;
    } else if (prev.phase === 'negotiating' && this.state.phase === 'cooldown') {
      outcome = `fail gen=${prev.gen} +${ms}ms`;
    } else if (event.type === 'prefer-relay' && prev.phase === 'negotiating') {
      outcome = `slower gen=${prev.gen} +${ms}ms`;
    }
    if (!outcome) return;
    this.resumeAt = null;
    this.deps.onDiagnostic?.(`direct-resume ${outcome}`);
  }

  /** 恢复路径的中间阶段（offer 发出、answer 收到、通道 open），带距回前台的毫秒数 */
  private traceResumeStage(stage: string): void {
    if (!this.resuming()) return;
    this.deps.onDiagnostic?.(`direct-resume ${stage} +${Date.now() - this.resumeAt!}ms`);
  }

  /** 每次协商结束恰好记一行；被对端关闭、被新一代顶替的也记，否则日志里只剩一半失败 */
  private diagnose(prev: DirectState, event: DirectEvent, restarted: boolean): void {
    const active = prev.phase === 'negotiating' || prev.phase === 'connected';
    if (!active || (this.state.phase === prev.phase && !restarted)) return;
    const { trigger, startedAt } = this.attempt;
    const end = event.type === 'offer' ? 'superseded' : event.type;
    this.lastEnd = end;
    const onDiagnostic = this.deps.onDiagnostic;
    if (!onDiagnostic || prev.phase !== 'negotiating') return;
    const open = this.state.phase === 'connected';
    const failed = end === 'negotiate-timeout' || end === 'dc-close';
    onDiagnostic(
      [
        `direct ${open ? 'open' : failed ? 'failed' : 'aborted'} gen=${prev.gen}`,
        ...(open ? [] : [`end=${end}`]),
        `trigger=${trigger}`,
        `start=${new Date(startedAt).toISOString()}`,
        `took=${Date.now() - startedAt}ms`,
        ...(this.peer?.stun ? [`stun=${this.peer.stun}`] : []),
        `local[${describeCandidates(this.localCandidates)}]`,
        `remote[${describeCandidates(this.remoteCandidates)}]`,
      ].join(' ')
    );
    if (!open) return;
    void this.peer?.describePath?.().then((path) => {
      if (path) onDiagnostic(`direct path gen=${prev.gen} ${path}`);
    });
  }

  /** host 只看得到对端发来 offer，看不到对端为什么发；写明是新页面，还是上一次怎么结束之后又来的 */
  private triggerOf(event: DirectEvent): string {
    if (event.type !== 'offer') return event.type;
    return event.gen === 1 ? 'page-open' : `after:${this.lastEnd}`;
  }

  private run(action: DirectAction): void {
    switch (action.type) {
      case 'create-offer':
        // 新一代取代任何待发的退避重试（回前台从冷却中提前重连时旧定时器不能再多发一代）
        this.clearRetry();
        this.spawnPeer(action.gen, (peer) =>
          peer.createOffer().then((sdp) => {
            if (this.peer === peer) {
              this.deps.sendSignal({ type: 'direct-offer', gen: action.gen, sdp });
              this.traceResumeStage(`offer gen=${action.gen}`);
            }
          })
        );
        break;
      case 'accept-offer': {
        const offer = this.pendingOffer;
        this.acceptedOffers = [...this.acceptedOffers.slice(1 - MAX_ACCEPTED_OFFERS), offer];
        this.spawnPeer(action.gen, (peer) =>
          peer.acceptOffer(offer).then((sdp) => {
            if (this.peer === peer) {
              this.deps.sendSignal({ type: 'direct-answer', gen: action.gen, sdp });
            }
          })
        );
        break;
      }
      case 'apply-answer':
        void this.peer?.acceptAnswer(this.pendingAnswer).catch(() => this.failGen(action.gen));
        break;
      case 'apply-ice':
        if (this.pendingIce) void this.peer?.addIceCandidate(this.pendingIce).catch(() => {});
        break;
      case 'start-timeout':
        this.clearNegotiateTimer();
        // spawnPeer 建不出 peer 时已在同批 action 内回 idle：不留空转定时器
        if (!this.peer) break;
        this.negotiateTimer = setTimeout(() => {
          this.negotiateTimer = null;
          this.dispatch({ type: 'negotiate-timeout', gen: action.gen });
        }, DIRECT_NEGOTIATE_TIMEOUT_MS);
        break;
      case 'destroy-peer':
        this.destroyPeer();
        break;
      case 'send-close':
        this.deps.sendSignal({ type: 'direct-close', gen: action.gen });
        break;
      case 'switch':
        this.deps.onTransportChange(action.transport);
        break;
      case 'resync':
        this.deps.onResync();
        break;
      case 'schedule-retry':
        this.clearRetry();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.dispatch({ type: 'cooldown-elapsed' });
        }, directBackoffDelay(action.attempt));
        break;
    }
  }

  private spawnPeer(gen: number, start: (peer: DirectPeer) => Promise<void>): void {
    this.destroyPeer();
    const peer = this.deps.factory?.(this.iceServers) ?? null;
    if (!peer) {
      // 本端建不出 peer（原生模块缺失等）：guest 视为不具备能力静默回 idle；
      // host 对 peer-capable 不响应，按本代关闭处理，免得空等 15s
      if (this.deps.role === 'guest') this.dispatch({ type: 'peer-capable', capable: false });
      else this.dispatch({ type: 'dc-close', gen });
      return;
    }
    // 页面重开后 gen 会重复，迟到的回调按 peer 本身认，不按 gen
    this.peer = peer;
    this.peerGen = gen;
    this.reassembler = createReassembler();
    this.bulkReassembler = createReassembler();
    this.localCandidates = [];
    this.remoteCandidates = [];
    peer.onIceCandidate((c) => {
      if (this.peer !== peer) return;
      this.localCandidates.push(c.candidate);
      if (!isAllowedCandidate(c.candidate)) return;
      this.deps.sendSignal({
        type: 'direct-ice',
        gen,
        candidate: normalizeCandidate(c.candidate),
        sdpMid: c.sdpMid,
      });
    });
    peer.onOpen(() => {
      if (this.peer !== peer) return;
      this.dcOpen = true;
      this.clearNegotiateTimer();
      this.startHeartbeat(peer, gen);
      const measure = this.deps.role === 'guest' && Boolean(this.deps.onNeedRelayProbe);
      // 恢复且上次直连远快于中继：先切过去，测速照做，事后变差再由 prefer-relay 退回中继
      const skip =
        measure &&
        this.resuming() &&
        (this.resumeFromDirect || directClearlyFaster(this.recentDirectRtt, this.recentRelayRtt));
      this.resumeSkippedQuality = !measure || skip;
      this.traceResumeStage(`open gen=${gen}`);
      if (measure) {
        if (skip) this.dispatch({ type: 'dc-open', gen });
        this.beginQuality(gen);
        return;
      }
      this.dispatch({ type: 'dc-open', gen });
    });
    peer.onMessage((bytes, channel?: DirectChannelKind) => {
      if (this.peer !== peer) return;
      this.alive();
      if (channel === 'bulk') {
        const frame = this.bulkReassembler.push(bytes);
        if (frame) this.deps.onFrame(frame);
        return;
      }
      if (bytes.byteLength === 1 && bytes[0] === PING) {
        peer.send(new Uint8Array([PONG]));
        return;
      }
      if (bytes.byteLength === 1 && bytes[0] === PONG) {
        this.pong(gen);
        return;
      }
      const frame = this.reassembler.push(bytes);
      if (frame) this.deps.onFrame(frame);
    });
    peer.onClose(() => {
      if (this.peer === peer) this.dcClose(gen);
    });
    void start(peer).catch(() => {
      if (this.peer === peer) this.dcClose(gen);
    });
  }

  /** 建 peer / SDP 阶段抛错：等价于本代通道关闭 */
  private failGen(gen: number): void {
    if (this.peerGen === gen || this.state.gen === gen) {
      this.dcClose(gen);
    }
  }

  private destroyPeer(): void {
    this.clearNegotiateTimer();
    this.clearQuality();
    this.stopHeartbeat();
    this.dcOpen = false;
    const peer = this.peer;
    this.peer = null;
    this.peerGen = -1;
    try {
      peer?.close();
    } catch {}
  }

  // ── 心跳 ──────────────────────────────────────────────────────────

  private startHeartbeat(peer: DirectPeer, gen: number): void {
    this.stopHeartbeat();
    const ping = (): void => {
      if (this.peerGen !== gen) return;
      this.sendPing(peer);
      this.heartbeatDeadline ??= setTimeout(() => {
        this.heartbeatDeadline = null;
        if (this.peerGen === gen) this.dcClose(gen);
      }, HEARTBEAT_TIMEOUT_MS);
    };
    ping();
    this.heartbeatTimer = setInterval(ping, HEARTBEAT_INTERVAL_MS);
  }

  private sendPing(peer: DirectPeer): void {
    this.pingQueue.push(Date.now());
    peer.send(new Uint8Array([PING]));
  }

  /** pong 与 ping 按序一一对应：往返按对应那次 ping 计，轮到探活 ping 的回应才算判活 */
  private pong(gen: number): void {
    const sentAt = this.pingQueue.shift();
    if (sentAt === undefined) return;
    const rtt = Date.now() - sentAt;
    this.deps.onRtt?.(rtt);
    this.lastDirectRtt = rtt;
    this.recentDirectRtt = rtt;
    if (this.probeAhead !== null && --this.probeAhead === 0) {
      this.probeAhead = null;
      this.clearProbe();
      if (this.resumeFromDirect && this.resuming()) this.traceResumeStage(`alive gen=${gen}`);
    }
    this.maybeFinishQuality();
  }

  private clearProbe(): void {
    if (this.probeDeadline) clearTimeout(this.probeDeadline);
    this.probeDeadline = null;
  }

  private alive(): void {
    if (this.heartbeatDeadline) clearTimeout(this.heartbeatDeadline);
    this.heartbeatDeadline = null;
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.pingQueue = [];
    this.probeAhead = null;
    this.clearProbe();
    this.alive();
  }

  private clearNegotiateTimer(): void {
    if (this.negotiateTimer) clearTimeout(this.negotiateTimer);
    this.negotiateTimer = null;
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private beginQuality(gen: number): void {
    this.clearQuality();
    this.qualityGen = gen;
    this.lastDirectRtt = null;
    this.lastRelayRtt = null;
    this.deps.onNeedRelayProbe?.();
    this.qualityTimer = setTimeout(() => this.finishQuality(gen), DIRECT_QUALITY_TIMEOUT_MS);
  }

  private maybeFinishQuality(): void {
    if (this.qualityGen === null || this.qualityGen !== this.peerGen) return;
    if (this.lastDirectRtt === null || this.lastRelayRtt === null) return;
    this.finishQuality(this.qualityGen);
  }

  private finishQuality(gen: number): void {
    if (this.qualityGen !== gen) return;
    this.clearQuality();
    if (this.peerGen !== gen || !this.dcOpen) return;
    if (
      this.lastDirectRtt !== null &&
      this.lastRelayRtt !== null &&
      shouldPreferRelay(this.lastDirectRtt, this.lastRelayRtt)
    ) {
      this.deps.onDiagnostic?.(
        `direct slower than relay ${Math.round(this.lastDirectRtt)}ms>${Math.round(this.lastRelayRtt)}ms, stay relay`
      );
      this.dispatch({ type: 'prefer-relay' });
      return;
    }
    this.dispatch({ type: 'dc-open', gen });
  }

  private clearQuality(): void {
    if (this.qualityTimer) clearTimeout(this.qualityTimer);
    this.qualityTimer = null;
    this.qualityGen = null;
  }
}
