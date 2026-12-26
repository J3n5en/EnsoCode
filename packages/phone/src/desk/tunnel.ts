import {
  createRemoteBinaryPartAssembler,
  createRemoteOrderedStream,
  createRemotePartAssembler,
  decodeBase64,
  gunzipRemoteFrame,
  type HostToRemote,
  isHostRemoteFrame,
  isRemoteBinaryPart,
  isRemotePart,
  type NudgeReason,
  type PairedDevice,
  type PhoneToHost,
  REMOTE_PART_CHARS,
  type RemoteKind,
  type RemotePrefetchItem,
  type RemoteToHost,
  splitRemoteBinaryFrame,
  splitRemoteFrame,
} from '@enso/pair';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { type ConnState, PairClient } from '../client';
import { attachPageLifecycle } from '../pageLifecycle';
import { type LinkDropEntry, type LinkDropInput, LinkDropJournal } from './linkDropJournal';
import { gapResyncDelay, needsRehello, stallDelay } from './stall';

export interface DeskLinkHooks {
  onTransport?(transport: 'relay' | 'direct'): void;
  onRtt?(rttMs: number): void;
  onPushConfig?(key: string): void;
  /** 在线但有 renderer 还没续上 */
  onResuming?(active: boolean): void;
  /** 握手报的桌面构建；返回 true 表示页面要换构建重载，这次握手不再处理 */
  onBuild?(version: string, platform: string): boolean;
  /** 冷启动时收集可附带在 rpc-hello 里的只读预校验请求 */
  getPrefetch?(): RemotePrefetchItem[];
  /** renderer slot 就绪（冷接入或断线续连成功）时回调，供发件箱自动冲洗 */
  onSlotReady?(kind: RemoteKind): void;
  /** 记录到断链日志时通知上层状态模型 */
  onLinkDrop?(entry: LinkDropEntry): void;
  /** 可选注入自定义 LinkDropJournal（便于单测） */
  journal?: LinkDropJournal;
}

export interface DeskAsset {
  status: number;
  mime: string;
  body: Uint8Array;
}

type Sequenced = Extract<HostToRemote, { type: 'rpc-result' | 'rpc-event' }>;
type Request = Extract<RemoteToHost, { type: 'rpc-invoke' | 'rpc-send' }>;

interface Slot {
  cid: string;
  kind: RemoteKind;
  ready: boolean;
  everReady: boolean;
  helloAt: number;
  /** 上次按序应用推进的时刻：宿主仍在送达 */
  appliedAt?: number;
  queue: RemoteToHost[];
  /** 冷启动首屏核心加载窗口内暂缓发出的低优后台请求 */
  deferredBg: Request[];
  bgDeferActive: boolean;
  bgDeferTimer: ReturnType<typeof setTimeout> | null;
  pending: Map<
    number,
    {
      message: Request;
      at: number;
      rehellos: number;
      resolve: (payload: string) => void;
      reject: (error: Error) => void;
    }
  >;
  /** 最近发出的 rpc-send：链路可能在察觉前已断，续上后重发（宿主按 id 去重） */
  sends: Request[];
  /** 宿主帧按 seq 顺序应用；缺口久未补齐则重新 hello 让宿主补发 */
  stream: ReturnType<typeof createRemoteOrderedStream<Sequenced | null>>;
  gapTimer: ReturnType<typeof setTimeout> | null;
  /** 当前缺口从何时开始、开始时的位置（诊断） */
  gap?: { at: number; where: string };
  listeners: Map<string, Set<(payload: string) => void>>;
  /** 宿主已丢失该 renderer（重启/缓冲溢出/超时）：壳重载对应 iframe */
  onReset: () => void;
  /** attach 早于 online 时预挂好的只读预校验清单，首次 hello 复用而不清空 */
  armedPrefetch?: RemotePrefetchItem[];
}

export interface DeskFrame {
  invoke(
    channel: string,
    payload: string,
    opts?: { clientMsgId?: string; signal?: AbortSignal }
  ): Promise<string>;
  send(channel: string, payload: string): void;
  on(channel: string, listener: (payload: string) => void): () => void;
  emit(channel: string, args: unknown[]): void;
  close(): void;
}

const encodedArgs = (args: unknown[]) => JSON.stringify(args);
/**
 * 资源请求丢失（通道切换、宿主中继重连）时补发。只在宿主一段时间没有任何下行时才补：
 * 中继下行可能只有几 Mbps，大资源正在传时补发只会让同一份数据再排一遍队。
 */
const ASSET_RETRY_MS = 10_000;
const MAX_RECENT_SENDS = 200;
/** 实时操作只对当下的画面有意义：断线时立即失败，绝不排队到重连后再执行 */
const LIVE_INPUT_CHANNELS: ReadonlySet<string> = new Set([
  IPC_CHANNELS.BROWSER_LIVE_INPUT,
  IPC_CHANNELS.REMOTE_SCREEN_INPUT,
  IPC_CHANNELS.REMOTE_SCREEN_LOCK_INPUT,
]);
const WATCH_MS = 2_000;
/** 连续多少轮 rehello-watch 后仍无回包的挂死请求直接超时收口，避免每 60s 无限空转 */
const MAX_PENDING_REHELLOS = 3;
/**
 * 低优后台通道（worktree:list 等）单次超时：按墙钟直接收口，不看链路与 slot 是否就绪。
 * 不因慢 git 命令逼迫整个主 slot 反复 rehello，也不让切后台/离线期间的请求无限挂着。
 */
const BACKGROUND_INVOKE_TIMEOUT_MS = 30_000;
/** 不阻塞首屏内容可读的低优后台通道：仍在途时不拖住快照遮罩揭开 */
const BACKGROUND_IDLE_CHANNELS: ReadonlySet<string> = new Set([
  'worktree:list',
  'worktree:statuses',
  IPC_CHANNELS.WORKTREE_BRANCHES,
  'projects:get-icon',
  'projects:get-icons',
  'projects:code-sources',
  'updater:getState',
  'agy:cachedModels',
  'memory:v2-migration-status',
  'extension-plugins:session-badges',
  'extension-plugins:call',
  'oauth:credential-keys-list',
  'elevation:pending',
  'agent:reminders-list',
  'agent:upstream-health-list',
  'agent:child-runs-list',
  'secretary:list',
  'secretary:get-state',
  'secretary:schedules-list',
]);
/** 每收这么多分片字节回报一次，宿主据此放行下一段（窗口 512KB） */
const ACK_STEP = 128 * 1024;
/** 请求超过这么久才回来记进诊断 */
const SLOW_INVOKE_MS = 1_000;
/** 缺口超过这么久才补齐的记进诊断；短缺口是大帧走中继、小帧走直连的正常乱序 */
const SLOW_GAP_MS = 300;
const CAN_GUNZIP = typeof DecompressionStream === 'function';
const PREFETCH_TIMEOUT_MS = 4_000;
/** 大帧分片仍在持续到达时顺延预取超时，避免传到一半掐断触发双倍重传 */
const PREFETCH_BULK_GRACE_MS = 3_000;
const PREFETCH_MAX_TIMEOUT_MS = 15_000;
/** 冷启动首屏保护窗口：核心请求或预取在途时暂缓后台通道，最多延迟此时长即放行 */
const COLD_BG_DEFER_MS = 1_500;
const PREFETCH_READY_TTL_MS = 30_000;

/**
 * 远程桌面隧道：复用手机 PairClient 的中继/直连/重连，承载 rpc-* 与 asset 帧。
 * 每个 renderer iframe 一个 cid；断线重连后逐个重新 hello，宿主能续上就补发缓冲，否则重载 iframe。
 */
export class DeskTunnel {
  private client: PairClient;
  private online = false;
  private transport: 'relay' | 'direct' = 'relay';
  private seq = 0;
  private slots = new Map<string, Slot>();
  /** 离线期间关闭的 slot：重连上线后补发 rpc-bye，避免宿主残留幽灵 slot */
  private pendingByes = new Set<string>();
  /** 在途资源请求：断线重连后整批重发（应答丢了也能补回） */
  private assets = new Map<
    number,
    {
      message: RemoteToHost;
      resolve: (asset: DeskAsset) => void;
      retry: ReturnType<typeof setInterval>;
    }
  >();
  private parts = createRemotePartAssembler();
  private binaryParts = createRemoteBinaryPartAssembler();
  private postTail: Promise<void> | null = null;
  /** 同一路径在途只请求一次（modulepreload 与 import 会同时向 SW 取同一个大文件） */
  private assetPaths = new Map<string, Promise<DeskAsset>>();
  /** 最近一次收到大帧（分片、资源）：小帧刷屏不代表缺失的那一帧还在路上 */
  private lastBulk = 0;
  /** 最近一次链路切换：前后几秒的缺口与挂起请求从快补发 */
  private linkAt = Number.NEGATIVE_INFINITY;
  /** 已收到的分片字符数（流控 ack 用） */
  receivedBytes = 0;
  /** 线上收到的大帧字符数（分片、整帧资源、整帧压缩）：启动画面据此显示首次下载进度 */
  downloadedBytes = 0;
  private ackedBytes = 0;
  private resuming = false;
  leader = false;
  private prefetchPending = new Map<
    string,
    Map<
      string,
      {
        h: string;
        promise: Promise<unknown>;
        resolve: (data: unknown) => void;
        settled: boolean;
        taken: boolean;
        timer: ReturnType<typeof setTimeout>;
      }
    >
  >();
  private prefetchReady = new Map<string, Map<string, { h: string; data: unknown; at: number }>>();
  /** 超时后已从 pending 摘除但宿主仍可能在途的预取项哈希：晚到时回填 prefetchReady 不丢弃 */
  private prefetchLateHashes = new Map<string, Map<string, string>>();
  private prefetchHits = 0;
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private stopLifecycle: (() => void) | null = null;
  /** 本次页面加载：宿主据此回收旧页面遗留的 renderer */
  private readonly page = crypto.randomUUID();
  /** 链路诊断：缺口、重新 hello、换链等关键时刻（壳挂到 window.__deskTrace，排查卡顿用） */
  readonly trace: string[] = [];
  readonly bornAt = Date.now();
  private readonly journal: LinkDropJournal;

  note(text: string): void {
    this.trace.push(`${Date.now() - this.bornAt} ${text}`);
    if (this.trace.length > 300) this.trace.splice(0, this.trace.length - 300);
  }

  private recordLinkDrop(drop: LinkDropInput): void {
    const entry = this.journal.record(drop);
    const posix = entry.posixError !== undefined ? ` posix=${entry.posixError}` : '';
    const detail = entry.detail ? ` ${entry.detail}` : '';
    this.note(`drop ${entry.transport} ${entry.cause}${posix}${detail}`);
    this.link.onLinkDrop?.(entry);
  }

  private flushLinkDrops(): void {
    if (!this.online) return;
    const pending = this.journal.pendingUpload();
    if (pending.length === 0) return;
    const reports = this.journal.toReports(pending);
    this.client.send({ type: 'link-diagnostics', drops: reports });
    this.journal.markUploaded(pending.map((entry) => entry.id));
  }

  linkDrops(): LinkDropEntry[] {
    return this.journal.entries();
  }

  isOnline(): boolean {
    return this.online;
  }

  isSlotReady(kind: RemoteKind): boolean {
    if (!this.online) return false;
    for (const slot of this.slots.values()) {
      if (slot.kind === kind && slot.ready) return true;
    }
    return false;
  }

  constructor(
    device: PairedDevice,
    private onState: (state: ConnState) => void,
    private onFatal: (error: string) => void,
    private link: DeskLinkHooks = {}
  ) {
    this.journal = link.journal ?? new LinkDropJournal(device.pairId);
    this.client = new PairClient(device, {
      onState: (state) => this.setState(state),
      onRemoteFrame: (frame) => this.receive(frame),
      onLinkDrop: (drop) => this.recordLinkDrop(drop),
      onTransport: (transport) => {
        this.transport = transport;
        this.note(`transport ${transport}`);
        this.link.onTransport?.(transport);
        // 直连掉了，在途帧可能丢在上面：立即按 seq 补。升级到直连时中继仍在送、没丢东西，
        // 补发会让宿主把在途大帧再排一遍（启动期实测 500KB 结果被重放两遍）
        if (this.online && transport === 'relay') this.resync();
        if (this.online && transport === 'direct') {
          for (const slot of this.slots.values()) this.flushDeferredBg(slot);
        }
      },
      onRtt: (rttMs) => this.link.onRtt?.(rttMs),
      onDirectDiagnostic: (line) => this.note(line),
      onPushConfig: (key) => this.link.onPushConfig?.(key),
      onRemoteDesktop: (available) => {
        if (!available) this.onFatal('host-outdated');
      },
    });
  }

  /** 推送订阅帧走手机协议，不进 renderer 隧道 */
  sendGuest(message: PhoneToHost): void {
    this.client.send(message);
  }

  /** 后台系统动作（推送快捷操作等）主动唤醒隧道连接 */
  nudge(reason: NudgeReason = 'resume'): void {
    this.note(`nudge ${reason}`);
    this.client.nudge(reason);
  }

  /** 取消配对前停链：不再重连、清理定时器与监听，也不再往这台的存储里写 */
  stop(): void {
    if (this.watchTimer) {
      clearInterval(this.watchTimer);
      this.watchTimer = null;
    }
    this.stopLifecycle?.();
    this.stopLifecycle = null;
    for (const pending of this.assets.values()) clearInterval(pending.retry);
    this.assets.clear();
    this.client.close();
  }

  diagnostics(): Record<string, unknown> {
    return {
      ...this.client.diagnostics(),
      prefetchHits: this.prefetchHits,
    };
  }

  start(): void {
    const client = this.client;
    client.connect();
    if (!this.watchTimer) this.watchTimer = setInterval(() => this.watch(), WATCH_MS);
    this.stopLifecycle?.();
    this.stopLifecycle = attachPageLifecycle({
      onForeground: (reason, source) => {
        this.note(source);
        client.nudge(reason);
        client.send({ type: 'presence', visible: true });
      },
      onBackground: (source) => {
        this.note(source);
        client.conceal();
        if (source !== 'pagehide') client.send({ type: 'presence', visible: false });
      },
      onPageHide: (persisted) => {
        // 真卸载（刷新/离开）尽力告别；进 bfcache 的页面可能回来，不发
        if (!persisted && this.online) {
          for (const cid of this.slots.keys()) this.post({ type: 'rpc-bye', cid });
        }
      },
    });
  }

  private setState(state: ConnState): void {
    const diag = typeof this.client.diagnostics === 'function' ? this.client.diagnostics() : null;
    const extra =
      diag && (state === 'online' || state === 'offline')
        ? ` ${diag.relayKind ?? '-'}${diag.relayDetail ? `(${diag.relayDetail})` : ''}`
        : '';
    this.note(`state ${state}${extra}`);
    this.onState(state);
    const was = this.online;
    this.online = state === 'online';
    if (this.online && was) {
      // 已在线又收到 host-online：桌面到中继的连接重建过，之前发过去的请求、发过来的帧可能都丢在旧连接上。
      this.flushByes();
      this.flushLinkDrops();
      this.resync();
      return;
    }
    if (this.online !== was) {
      for (const slot of this.slots.values()) slot.ready = false;
      if (this.online) {
        // 重连才可能把帧丢在旧链路上；首次上线的缺口只是大帧分片与小帧乱序
        if ([...this.slots.values()].some((slot) => slot.everReady)) this.linkAt = Date.now();
        // 先声明会回报进度，宿主随即对大帧限流
        this.ack();
        this.flushByes();
        this.flushLinkDrops();
        for (const slot of this.slots.values()) this.hello(slot);
        for (const { message } of this.assets.values()) this.post(message);
      }
    }
    this.reportResuming();
  }

  /**
   * 按 seq 重新 hello 让宿主补发，在途资源重新请求；宿主换链时清了 gzip/流控，先重新声明。
   * 还没 ready 的也要重发：之前的 hello 可能就丢在旧链路上
   */
  private resync(): void {
    this.linkAt = Date.now();
    this.ack();
    for (const slot of this.slots.values()) this.hello(slot);
    for (const { message } of this.assets.values()) this.post(message);
  }

  private watch(): void {
    this.expireBackground(Date.now());
    if (this.online) {
      const now = Date.now();
      let acked = false;
      for (const slot of this.slots.values()) {
        let oldestId: number | undefined;
        let oldest:
          | {
              message: Request;
              at: number;
              rehellos: number;
              resolve: (payload: string) => void;
              reject: (error: Error) => void;
            }
          | undefined;
        for (const [id, entry] of slot.pending) {
          if (BACKGROUND_IDLE_CHANNELS.has(entry.message.ch ?? '')) continue;
          if (!oldest || entry.at < oldest.at) {
            oldest = entry;
            oldestId = id;
          }
        }
        const pendingAt = oldest?.at;
        if (
          !needsRehello(
            now,
            { ready: slot.ready, helloAt: slot.helloAt, pendingAt, appliedAt: slot.appliedAt },
            this.lastBulk,
            this.linkAt
          )
        )
          continue;
        if (
          slot.ready &&
          oldest &&
          oldestId !== undefined &&
          oldest.rehellos >= MAX_PENDING_REHELLOS
        ) {
          slot.pending.delete(oldestId);
          this.note(`timeout ${slot.cid.slice(0, 4)} ${oldest.message.ch} ${now - oldest.at}ms`);
          const diag =
            typeof this.client.diagnostics === 'function' ? this.client.diagnostics() : null;
          this.recordLinkDrop({
            cause: 'stalled',
            transport:
              this.transport === 'direct' ? 'direct' : diag?.relayKind === 'quic' ? 'quic' : 'wss',
            detail: `invoke-timeout:${oldest.message.ch}(${now - oldest.at}ms)`,
          });
          oldest.reject(new Error('remote-invoke-timeout'));
          continue;
        }
        if (slot.ready && oldest) oldest.rehellos += 1;
        if (!acked) this.ack();
        acked = true;
        const detail = oldest
          ? ` oldest=${oldest.message.ch} ${now - oldest.at}ms n=${slot.pending.size}`
          : '';
        this.note(`rehello-watch ${slot.cid.slice(0, 4)} ready=${slot.ready}${detail}`);
        this.hello(slot);
      }
    }
    this.reportResuming();
  }

  /**
   * 独立收口超时的低优后台请求（worktree:list 等）：不论在线、slot 是否就绪都按墙钟判断，
   * 同时从离线队列摘掉，续上后不再补发，宿主迟到的回包按 id 找不到而被忽略
   */
  private expireBackground(now: number): void {
    for (const slot of this.slots.values()) {
      for (const [id, entry] of [...slot.pending]) {
        const ch = entry.message.ch ?? '';
        if (!BACKGROUND_IDLE_CHANNELS.has(ch) || now - entry.at < BACKGROUND_INVOKE_TIMEOUT_MS)
          continue;
        slot.pending.delete(id);
        slot.queue = slot.queue.filter(
          (message) => message !== entry.message && !('id' in message && message.id === id)
        );
        slot.deferredBg = slot.deferredBg.filter(
          (message) => message !== entry.message && message.id !== id
        );
        this.note(`bg-timeout ${slot.cid.slice(0, 4)} ${ch} ${now - entry.at}ms`);
        entry.reject(new Error('remote-invoke-timeout'));
      }
    }
  }

  private reportResuming(): void {
    const active =
      this.online && [...this.slots.values()].some((slot) => slot.everReady && !slot.ready);
    if (active === this.resuming) return;
    this.resuming = active;
    this.link.onResuming?.(active);
  }

  private post(message: RemoteToHost): void {
    if (this.postTail) {
      const next = this.postTail.then(() => this.sendPost(message));
      this.postTail = next.finally(() => {
        if (this.postTail === next) this.postTail = null;
      });
      return;
    }
    const pending = this.sendPost(message);
    if (pending) {
      this.postTail = pending.finally(() => {
        if (this.postTail === pending) this.postTail = null;
      });
    }
  }

  private sendPost(message: RemoteToHost): Promise<void> | undefined {
    const hasBin = 'bin' in message && message.bin instanceof Uint8Array;
    if (!hasBin) {
      const text = JSON.stringify(message);
      if (text.length <= REMOTE_PART_CHARS) {
        this.client.send(message as PhoneToHost);
        return undefined;
      }
    }
    if (this.client.hostV2) {
      return splitRemoteBinaryFrame(message, () => crypto.randomUUID())
        .then((frames) => {
          for (const frame of frames) {
            this.client.send(frame as PhoneToHost, { bulk: frame.type === 'bpart' });
          }
        })
        .catch(() => {});
    }
    for (const frame of splitRemoteFrame(message, () => crypto.randomUUID())) {
      this.client.send(frame as PhoneToHost, { bulk: frame.type === 'part' });
    }
    return undefined;
  }

  private ack(): void {
    this.ackedBytes = this.receivedBytes;
    this.client.send({
      type: 'remote-ack',
      bytes: this.receivedBytes,
      ...(CAN_GUNZIP ? { gzip: true as const, v2: true as const } : {}),
    });
  }

  private schedulePrefetchTimeout(
    cid: string,
    map: Map<
      string,
      {
        h: string;
        promise: Promise<unknown>;
        resolve: (data: unknown) => void;
        settled: boolean;
        taken: boolean;
        timer: ReturnType<typeof setTimeout>;
      }
    >,
    key: string,
    entry: {
      h: string;
      promise: Promise<unknown>;
      resolve: (data: unknown) => void;
      settled: boolean;
      taken: boolean;
      timer: ReturnType<typeof setTimeout>;
    },
    delayMs: number,
    deadlineAt: number
  ): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (entry.settled) return;
      const now = Date.now();
      if (now < deadlineAt && now - this.lastBulk < PREFETCH_BULK_GRACE_MS) {
        this.schedulePrefetchTimeout(
          cid,
          map,
          key,
          entry,
          Math.min(PREFETCH_BULK_GRACE_MS, deadlineAt - now),
          deadlineAt
        );
        return;
      }
      entry.settled = true;
      map.delete(key);
      let lateMap = this.prefetchLateHashes.get(cid);
      if (!lateMap) {
        lateMap = new Map();
        this.prefetchLateHashes.set(cid, lateMap);
      }
      lateMap.set(key, entry.h);
      entry.resolve(null);
    }, delayMs);
  }

  private refreshPrefetchTimers(cid: string, timeoutMs = PREFETCH_TIMEOUT_MS): void {
    const existingMap = this.prefetchPending.get(cid);
    if (!existingMap || existingMap.size === 0) return;
    const deadlineAt = Date.now() + Math.max(timeoutMs, PREFETCH_MAX_TIMEOUT_MS);
    for (const [key, entry] of existingMap) {
      if (entry.settled) continue;
      this.schedulePrefetchTimeout(cid, existingMap, key, entry, timeoutMs, deadlineAt);
    }
  }

  private armPrefetch(slot: Slot, armTimeoutMs: number): RemotePrefetchItem[] {
    if (slot.everReady || slot.kind !== 'main') return [];
    const prefetch = this.link.getPrefetch?.() ?? [];
    this.clearPrefetch(slot.cid);
    slot.armedPrefetch = undefined;
    if (prefetch.length === 0) return [];
    const map = new Map<
      string,
      {
        h: string;
        promise: Promise<unknown>;
        resolve: (data: unknown) => void;
        settled: boolean;
        taken: boolean;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    const deadlineAt = Date.now() + Math.max(armTimeoutMs, PREFETCH_MAX_TIMEOUT_MS);
    for (const item of prefetch) {
      const key = `${item.ch}\0${JSON.stringify(item.args)}`;
      if (map.has(key)) continue;
      let resolve!: (data: unknown) => void;
      const promise = new Promise<unknown>((res) => {
        resolve = res;
      });
      const entry = {
        h: item.h,
        promise,
        resolve,
        settled: false,
        taken: false,
        timer: setTimeout(() => {}, 0),
      };
      this.schedulePrefetchTimeout(slot.cid, map, key, entry, armTimeoutMs, deadlineAt);
      map.set(key, entry);
    }
    this.prefetchPending.set(slot.cid, map);
    slot.armedPrefetch = prefetch;
    return prefetch;
  }

  private hello(slot: Slot): void {
    slot.helloAt = Date.now();
    // 外部路径（resync / watch / online）已发补发请求时，推迟正在计时的缺口重发，避免 1 秒内叠发两遍
    if (slot.gapTimer) {
      clearTimeout(slot.gapTimer);
      slot.gapTimer = null;
      this.watchGap(slot, slot.helloAt, false);
    }
    let prefetch: RemotePrefetchItem[] = [];
    if (!slot.everReady && slot.kind === 'main') {
      const existingMap = this.prefetchPending.get(slot.cid);
      if (slot.armedPrefetch && existingMap && existingMap.size > 0) {
        // attach 早于 online 预挂好的 pending：保留已有 promise 让早到的 takePrefetch 直接命中，并重置超时
        prefetch = slot.armedPrefetch;
        slot.armedPrefetch = undefined;
        this.refreshPrefetchTimers(slot.cid, PREFETCH_TIMEOUT_MS);
      } else {
        prefetch = this.armPrefetch(slot, PREFETCH_TIMEOUT_MS);
        slot.armedPrefetch = undefined;
      }
    } else {
      this.clearPrefetch(slot.cid);
      slot.armedPrefetch = undefined;
    }
    this.post({
      type: 'rpc-hello',
      cid: slot.cid,
      kind: slot.kind,
      seq: slot.stream.applied,
      page: this.page,
      ...(prefetch.length > 0 ? { prefetch } : {}),
    });
  }

  /** 消费冷启动 rpc-hello 捎带的只读预校验结果；无匹配或已消费过时返回 null */
  takePrefetch(key: string, expectedHash: string): Promise<unknown> | null {
    const now = Date.now();
    for (const [cid, readyMap] of this.prefetchReady) {
      const hit = readyMap.get(key);
      if (!hit) continue;
      readyMap.delete(key);
      if (readyMap.size === 0) this.prefetchReady.delete(cid);
      if (hit.h === expectedHash && now - hit.at <= PREFETCH_READY_TTL_MS) {
        this.prefetchHits += 1;
        return Promise.resolve(hit.data);
      }
      return null;
    }
    for (const pendingMap of this.prefetchPending.values()) {
      const entry = pendingMap.get(key);
      if (!entry || entry.h !== expectedHash || entry.settled || entry.taken) continue;
      entry.taken = true;
      this.prefetchHits += 1;
      return entry.promise;
    }
    return null;
  }

  private resolvePendingPrefetch(cid: string): void {
    const pendingMap = this.prefetchPending.get(cid);
    if (!pendingMap) return;
    this.prefetchPending.delete(cid);
    for (const entry of pendingMap.values()) {
      clearTimeout(entry.timer);
      if (!entry.settled) {
        entry.settled = true;
        entry.resolve(null);
      }
    }
  }

  private clearPrefetch(cid: string): void {
    this.resolvePendingPrefetch(cid);
    this.prefetchReady.delete(cid);
    this.prefetchLateHashes.delete(cid);
  }

  /** 续上后重发宿主可能没收到的请求：未决 invoke 与最近的 send，按发出顺序，排在离线队列之前 */
  private resend(slot: Slot): Request[] {
    for (const [id, entry] of slot.pending) {
      if (!LIVE_INPUT_CHANNELS.has(entry.message.ch)) continue;
      slot.pending.delete(id);
      entry.reject(new Error('remote-offline'));
    }
    const queued = new Set(slot.queue.map((message) => ('id' in message ? message.id : undefined)));
    const deferred = new Set(slot.deferredBg.map((message) => message.id));
    return [...[...slot.pending.values()].map((entry) => entry.message), ...slot.sends]
      .filter(
        (message) =>
          message.id === undefined || (!queued.has(message.id) && !deferred.has(message.id))
      )
      .sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
  }

  private ordered(slot: Slot, frame: Sequenced): void {
    const before = slot.stream.applied;
    // rpc-result 按 req id 一一对应，不等前置 rpc-event 补齐即可先兑现 invoke，避开队头阻塞；
    // 无 seq 的结果（宿主拒绝或旧宿主）也必须立即应用，否则落入 null 占位会被静默吞掉
    if (
      frame.type === 'rpc-result' &&
      (frame.seq === undefined || frame.seq > slot.stream.applied)
    ) {
      this.apply(slot, frame);
    }
    const item = frame.type === 'rpc-result' ? null : frame;
    for (const ready of slot.stream.push(frame.seq, item)) {
      if (ready) this.apply(slot, ready);
    }
    if (slot.stream.applied > before) slot.appliedAt = Date.now();
    if (slot.stream.overflowed) {
      this.reset(slot);
      return;
    }
    if (!slot.stream.gap) {
      if (slot.gap) {
        const took = Date.now() - slot.gap.at;
        if (took >= SLOW_GAP_MS) this.note(`gap ${slot.gap.where} ${took}ms`);
        slot.gap = undefined;
      }
      if (slot.gapTimer) clearTimeout(slot.gapTimer);
      slot.gapTimer = null;
    } else if (!slot.gapTimer) {
      slot.gap ??= {
        at: Date.now(),
        where: `${slot.cid.slice(0, 4)} applied=${slot.stream.applied} got=${frame.seq}`,
      };
      this.watchGap(slot, Date.now());
    }
  }

  /** 缺口持续且这段时间没收到大帧才判丢帧、重新 hello；大帧还在传时继续等，但有上限 */
  private watchGap(slot: Slot, since: number, fast = true): void {
    const linkAt = fast ? this.linkAt : Number.NEGATIVE_INFINITY;
    const delay = gapResyncDelay(Date.now(), since, this.lastBulk, linkAt);
    slot.gapTimer = setTimeout(() => {
      slot.gapTimer = null;
      if (!slot.stream.gap || !this.slots.has(slot.cid)) return;
      if (gapResyncDelay(Date.now(), since, this.lastBulk, linkAt) > 0) {
        this.watchGap(slot, since, fast);
        return;
      }
      this.note(`rehello-gap ${slot.cid.slice(0, 4)} applied=${slot.stream.applied}`);
      if (this.online) this.hello(slot);
      // 链路切换后的 1.5s 快速补发只触发一次，之后退回常规窗口，免得反复灌入重放帧
      this.watchGap(slot, Date.now(), false);
    }, delay);
  }

  /** 无法续上：通知宿主释放旧 renderer（否则它仍算在线主界面），重载 iframe 以新 cid 接入 */
  private reset(slot: Slot): void {
    this.note(`reset ${slot.cid.slice(0, 4)}`);
    this.drop(slot, 'remote-session-lost');
    this.slots.delete(slot.cid);
    this.sendBye(slot.cid);
    slot.onReset();
  }

  private sendBye(cid: string): void {
    if (this.online) this.post({ type: 'rpc-bye', cid });
    else this.pendingByes.add(cid);
  }

  private flushByes(): void {
    if (this.pendingByes.size === 0) return;
    for (const cid of this.pendingByes) this.post({ type: 'rpc-bye', cid });
    this.pendingByes.clear();
  }

  private apply(slot: Slot, frame: Sequenced): void {
    if (frame.type === 'rpc-result') {
      const pending = slot.pending.get(frame.id);
      if (!pending) return;
      slot.pending.delete(frame.id);
      const elapsed = Date.now() - pending.at;
      const result = frame.ok ? JSON.stringify(frame.data ?? null) : '';
      if (elapsed >= SLOW_INVOKE_MS) {
        const { ch, args } = pending.message;
        const sent = JSON.stringify(args ?? null).length;
        // 写设置时带上键名：区分整份会话记录上传和普通设置
        const key =
          ch === IPC_CHANNELS.SETTINGS_WRITE_KEY &&
          Array.isArray(args) &&
          typeof args[0] === 'string'
            ? ` ${args[0]}`
            : '';
        this.note(`slow ${ch}${key} ${elapsed}ms up=${sent} down=${result.length}`);
      }
      if (frame.ok) pending.resolve(result);
      else pending.reject(new Error(frame.error));
      this.maybeFlushDeferredBg(slot);
      return;
    }
    if (slot.kind === 'main' && frame.ch === IPC_CHANNELS.REMOTE_LEADER_CHANGED) {
      this.leader = Array.isArray(frame.args) && frame.args[0] === true;
    }
    this.dispatch(slot, frame.ch, JSON.stringify(frame.args ?? []));
  }

  private dispatch(slot: Slot, channel: string, payload: string): void {
    for (const listener of [...(slot.listeners.get(channel) ?? [])]) {
      try {
        listener(payload);
      } catch (error) {
        console.error('[desk] listener failed', channel, error);
      }
    }
  }

  private receive(frame: HostToRemote, nested = false): void {
    if (isRemoteBinaryPart(frame)) {
      this.lastBulk = Date.now();
      if (!nested) {
        this.downloadedBytes += frame.bin.byteLength;
        this.receivedBytes += frame.bin.byteLength;
        if (this.receivedBytes - this.ackedBytes >= ACK_STEP) this.ack();
      }
      void this.binaryParts.push(frame).then((assembled) => {
        const type = (assembled as { type?: unknown } | null)?.type;
        if (typeof type !== 'string' || type === 'gzip' || type === 'part' || type === 'bpart') {
          return;
        }
        if (isHostRemoteFrame({ type })) this.receive(assembled as HostToRemote, true);
      });
      return;
    }
    if (isRemotePart(frame) || frame.type === 'asset') this.lastBulk = Date.now();
    if (!nested && (isRemotePart(frame) || frame.type === 'asset' || frame.type === 'gzip')) {
      this.downloadedBytes +=
        frame.type === 'asset'
          ? (frame.bin?.byteLength ?? frame.data?.length ?? 0)
          : frame.data.length;
    }
    if (isRemotePart(frame)) {
      this.receivedBytes += frame.data.length;
      if (this.receivedBytes - this.ackedBytes >= ACK_STEP) this.ack();
      const assembled = this.parts.push(frame);
      if (
        assembled &&
        typeof assembled === 'object' &&
        typeof (assembled as { type?: unknown }).type === 'string' &&
        isHostRemoteFrame(assembled as { type: string }) &&
        !isRemotePart(assembled) &&
        !isRemoteBinaryPart(assembled)
      ) {
        this.receive(assembled as HostToRemote, true);
      }
      return;
    }
    switch (frame.type) {
      case 'gzip':
        void gunzipRemoteFrame(frame).then((inner) => {
          const type = (inner as { type?: unknown } | null)?.type;
          if (typeof type !== 'string' || type === 'gzip' || type === 'part' || type === 'bpart') {
            return;
          }
          if (isHostRemoteFrame({ type })) this.receive(inner as HostToRemote, true);
        });
        return;
      case 'asset': {
        const pending = this.assets.get(frame.id);
        if (!pending) return;
        this.assets.delete(frame.id);
        clearInterval(pending.retry);
        const body = frame.bin instanceof Uint8Array ? frame.bin : decodeBase64(frame.data ?? '');
        pending.resolve({ status: frame.status, mime: frame.mime, body });
        return;
      }
      case 'rpc-ready': {
        const slot = this.slots.get(frame.cid);
        if (!slot) return;
        if (!frame.ok) {
          this.onFatal(frame.error);
          return;
        }
        if (this.link.onBuild?.(frame.version, frame.platform)) return;
        if (frame.prefetch !== true) this.resolvePendingPrefetch(frame.cid);
        else this.refreshPrefetchTimers(frame.cid, PREFETCH_TIMEOUT_MS);
        const lost = slot.everReady && !frame.resumed;
        const resumed = slot.everReady && frame.resumed;
        this.note(`ready ${slot.cid.slice(0, 4)} resumed=${frame.resumed}`);
        slot.everReady = true;
        if (lost) {
          this.reset(slot);
          return;
        }
        // 不看 frame.replay：它与 E2E 防重放层的 replay 戳同名，开帧时总被剥掉；
        // 能续上（resumed）的宿主都按 id 去重，重发是安全的
        const resent = resumed ? this.resend(slot) : [];
        for (const message of resent) this.post(message);
        if (slot.kind === 'main') {
          this.leader = frame.leader;
          this.dispatch(slot, IPC_CHANNELS.REMOTE_LEADER_CHANGED, encodedArgs([frame.leader]));
        }
        slot.ready = true;
        const queued = slot.queue;
        slot.queue = [];
        const hasPendingPrefetch = (this.prefetchPending.get(slot.cid)?.size ?? 0) > 0;
        const canDeferBg = slot.kind === 'main' && (!resumed || this.transport === 'relay');
        const coreQueued: RemoteToHost[] = [];
        const bgQueued: Request[] = [];
        for (const message of queued) {
          if (
            canDeferBg &&
            message.type === 'rpc-invoke' &&
            BACKGROUND_IDLE_CHANNELS.has(message.ch)
          ) {
            bgQueued.push(message);
          } else {
            coreQueued.push(message);
          }
        }
        if (canDeferBg && (coreQueued.length > 0 || hasPendingPrefetch)) {
          slot.bgDeferActive = true;
          slot.deferredBg.push(...bgQueued);
          if (slot.bgDeferTimer) clearTimeout(slot.bgDeferTimer);
          slot.bgDeferTimer = setTimeout(() => this.flushDeferredBg(slot), COLD_BG_DEFER_MS);
          for (const message of coreQueued) this.post(message);
        } else {
          for (const message of queued) this.post(message);
        }
        this.reportResuming();
        this.link.onSlotReady?.(slot.kind);
        return;
      }
      case 'rpc-result':
      case 'rpc-event': {
        const slot = this.slots.get(frame.cid);
        if (slot) this.ordered(slot, frame);
        return;
      }
      case 'rpc-batch': {
        if (!Array.isArray(frame.frames)) return;
        for (const item of frame.frames) {
          if (!item || typeof item !== 'object') continue;
          if (item.type !== 'rpc-result' && item.type !== 'rpc-event') continue;
          const slot = this.slots.get(item.cid);
          if (slot) this.ordered(slot, item);
        }
        return;
      }
      case 'rpc-prefetch': {
        const slot = this.slots.get(frame.cid);
        if (!slot || !Array.isArray(frame.items)) {
          this.clearPrefetch(frame.cid);
          return;
        }
        const pendingMap = this.prefetchPending.get(frame.cid);
        const lateMap = this.prefetchLateHashes.get(frame.cid);
        let readyMap = this.prefetchReady.get(frame.cid);
        const now = Date.now();
        for (const item of frame.items) {
          if (!item || typeof item.ch !== 'string' || !Array.isArray(item.args)) continue;
          const key = `${item.ch}\0${JSON.stringify(item.args)}`;
          const entry = pendingMap?.get(key);
          if (!entry) {
            const lateHash = lateMap?.get(key);
            if (!lateHash) continue;
            lateMap?.delete(key);
            if (!readyMap) {
              readyMap = new Map();
              this.prefetchReady.set(frame.cid, readyMap);
            }
            readyMap.set(key, { h: lateHash, data: item.data, at: now });
            this.note(`prefetch-late ${item.ch}`);
            continue;
          }
          clearTimeout(entry.timer);
          pendingMap?.delete(key);
          this.note(`prefetch ${item.ch}`);
          if (entry.taken) {
            if (!entry.settled) {
              entry.settled = true;
              entry.resolve(item.data);
            }
          } else {
            if (!readyMap) {
              readyMap = new Map();
              this.prefetchReady.set(frame.cid, readyMap);
            }
            readyMap.set(key, { h: entry.h, data: item.data, at: now });
            if (!entry.settled) {
              entry.settled = true;
              entry.resolve(null);
            }
          }
        }
        if (frame.more !== true) {
          this.resolvePendingPrefetch(frame.cid);
          this.prefetchLateHashes.delete(frame.cid);
          this.maybeFlushDeferredBg(slot);
        }
        return;
      }
    }
  }

  private flushDeferredBg(slot: Slot): void {
    if (slot.bgDeferTimer) {
      clearTimeout(slot.bgDeferTimer);
      slot.bgDeferTimer = null;
    }
    slot.bgDeferActive = false;
    if (slot.deferredBg.length === 0) return;
    const deferred = slot.deferredBg;
    slot.deferredBg = [];
    for (const message of deferred) {
      if (slot.ready && this.online) this.post(message);
      else slot.queue.push(message);
    }
  }

  private maybeFlushDeferredBg(slot: Slot): void {
    if (!slot.bgDeferActive) return;
    if ((this.prefetchPending.get(slot.cid)?.size ?? 0) > 0) return;
    for (const entry of slot.pending.values()) {
      if (!BACKGROUND_IDLE_CHANNELS.has(entry.message.ch)) return;
    }
    this.flushDeferredBg(slot);
  }

  private drop(slot: Slot, reason: string): void {
    this.clearPrefetch(slot.cid);
    if (slot.bgDeferTimer) {
      clearTimeout(slot.bgDeferTimer);
      slot.bgDeferTimer = null;
    }
    slot.bgDeferActive = false;
    slot.deferredBg = [];
    for (const pending of slot.pending.values()) pending.reject(new Error(reason));
    slot.pending.clear();
    slot.queue = [];
    slot.sends = [];
    if (slot.gapTimer) clearTimeout(slot.gapTimer);
    slot.gapTimer = null;
  }

  private enqueue(slot: Slot, message: RemoteToHost): void {
    if (slot.ready && this.online) {
      if (
        slot.bgDeferActive &&
        message.type === 'rpc-invoke' &&
        BACKGROUND_IDLE_CHANNELS.has(message.ch)
      ) {
        slot.deferredBg.push(message);
        return;
      }
      this.post(message);
    } else slot.queue.push(message);
  }

  attach(kind: RemoteKind, onReset: () => void): DeskFrame {
    const slot: Slot = {
      cid: crypto.randomUUID(),
      kind,
      ready: false,
      everReady: false,
      helloAt: 0,
      queue: [],
      deferredBg: [],
      bgDeferActive: false,
      bgDeferTimer: null,
      pending: new Map(),
      sends: [],
      stream: createRemoteOrderedStream<Sequenced | null>(),
      gapTimer: null,
      listeners: new Map(),
      onReset,
    };
    this.slots.set(slot.cid, slot);
    this.note(`attach ${kind} ${slot.cid.slice(0, 4)}`);
    if (this.online) this.hello(slot);
    else this.armPrefetch(slot, PREFETCH_TIMEOUT_MS * 2);
    return {
      invoke: (channel, payload, opts) =>
        new Promise<string>((resolve, reject) => {
          if (LIVE_INPUT_CHANNELS.has(channel) && !(slot.ready && this.online)) {
            reject(new Error('remote-offline'));
            return;
          }
          if (opts?.signal?.aborted) {
            reject(new Error('remote-invoke-cancelled'));
            return;
          }
          const message: Request = {
            type: 'rpc-invoke',
            cid: slot.cid,
            id: ++this.seq,
            ch: channel,
            args: JSON.parse(payload),
            ...(opts?.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}),
          };
          slot.pending.set(message.id as number, {
            message,
            at: Date.now(),
            rehellos: 0,
            resolve,
            reject,
          });
          this.enqueue(slot, message);
          opts?.signal?.addEventListener(
            'abort',
            () => {
              if (!slot.pending.delete(message.id as number)) return;
              slot.queue = slot.queue.filter((item) => item !== message);
              slot.deferredBg = slot.deferredBg.filter((item) => item !== message);
              reject(new Error('remote-invoke-cancelled'));
            },
            { once: true }
          );
        }),
      send: (channel, payload) => {
        const message: Request = {
          type: 'rpc-send',
          cid: slot.cid,
          id: ++this.seq,
          ch: channel,
          args: JSON.parse(payload),
        };
        slot.sends.push(message);
        if (slot.sends.length > MAX_RECENT_SENDS) slot.sends.shift();
        this.enqueue(slot, message);
      },
      on: (channel, listener) => {
        let set = slot.listeners.get(channel);
        if (!set) {
          set = new Set();
          slot.listeners.set(channel, set);
        }
        set.add(listener);
        return () => set.delete(listener);
      },
      emit: (channel, args) => this.dispatch(slot, channel, encodedArgs(args)),
      close: () => {
        if (!this.slots.has(slot.cid)) return;
        this.slots.delete(slot.cid);
        this.drop(slot, 'remote-frame-closed');
        this.sendBye(slot.cid);
        this.reportResuming();
      },
    };
  }

  /** 该类 renderer 都已续上、没有核心在途请求、宿主帧没有缺口（启动遮罩据此判断数据到齐） */
  idle(kind: RemoteKind): boolean {
    if (!this.online) return false;
    for (const slot of this.slots.values()) {
      if (slot.kind !== kind) continue;
      if (!slot.ready || slot.stream.gap) return false;
      for (const entry of slot.pending.values()) {
        if (!BACKGROUND_IDLE_CHANNELS.has(entry.message.ch)) return false;
      }
    }
    return true;
  }

  fetchAsset(path: string): Promise<DeskAsset> {
    const inflight = this.assetPaths.get(path);
    if (inflight) return inflight;
    const promise = new Promise<DeskAsset>((resolve) => {
      const id = ++this.seq;
      const message: RemoteToHost = { type: 'asset-get', id, path };
      let sentAt = Date.now();
      const retry = setInterval(() => {
        if (!this.online || stallDelay(Date.now(), ASSET_RETRY_MS, this.lastBulk, sentAt) > 0)
          return;
        sentAt = Date.now();
        this.post(message);
      }, ASSET_RETRY_MS / 2);
      this.assets.set(id, { message, resolve, retry });
      if (this.online) this.post(message);
    }).finally(() => this.assetPaths.delete(path));
    this.assetPaths.set(path, promise);
    return promise;
  }
}
