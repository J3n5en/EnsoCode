/**
 * 远程桌面：壳页面（packages/phone desk、桌面的远程节点界面）与其中桌面 renderer 之间的同源桥。
 * 壳持有加密隧道；renderer 的 web-preload 经 `window.parent.__ensoRemote` 调用（顶层文档时 parent 即自身）。
 */

export type RemoteFrameKind = 'main';

/** 桌面远程节点层里改由所在电脑 main 处理的通道前缀：本机窗口、节点切换、系统通知 */
export const REMOTE_LOCAL_PREFIXES = ['nodes:', 'window:', 'notification:'] as const;

/**
 * 跨 iframe 只传 JSON 字符串（encodeRemoteValue 之后的值）：对象若直接跨 realm 传递，
 * renderer 里 instanceof Array/Uint8Array/Map 会失效，必须在 iframe 自己的 realm 里解码。
 */
export interface RemoteBridgeFrame {
  invoke(channel: string, payload: string): Promise<string>;
  send(channel: string, payload: string): void;
  on(channel: string, listener: (payload: string) => void): () => void;
  /** renderer 帧卸载 */
  close(): void;
}

export interface RemotePrefetchController {
  take(key: string, expectedHash: string): Promise<unknown> | null;
}

export interface RemoteOptimisticController {
  /** 开启冷启动乐观缓存水合：仅在父壳有持久化读缓存时启用 */
  enabled: boolean;
  /** 首次从本地缓存乐观返回核心只读通道时通知父壳 */
  onHydrated?(channel: string): void;
  /** 后台与宿主校对完成后通知父壳；changed=true 表示线上版本与缓存不同 */
  onVerified?(channel: string, changed: boolean): void;
}

export interface RemoteOutboxEntry {
  readonly clientMsgId: string;
  readonly sessionId: string;
  readonly text: string;
  readonly createdAt: number;
  readonly status: 'pending' | 'sending' | 'failed';
  readonly attempts: number;
  readonly lastError?: string;
}

export interface RemoteOutboxController {
  list(sessionId?: string): RemoteOutboxEntry[];
  subscribe(listener: (entries: readonly RemoteOutboxEntry[]) => void): () => void;
  retry(clientMsgId: string): void;
  discard(clientMsgId: string): void;
}

export interface RemoteBridge {
  /** 宿主平台（快捷键、路径展示随宿主） */
  platform: string;
  attach(kind: RemoteFrameKind): RemoteBridgeFrame;
  leader(): boolean;
  /** 启动只读预取控制器：命中 rpc-hello prefetch 时免发首轮重读 RPC */
  prefetch?: RemotePrefetchController;
  /** 乐观缓存水合控制：启动时先用本地缓存渲染，后台校对前禁止写回对应设置键 */
  optimistic?: RemoteOptimisticController;
  /** 手机壳离线持久化发件箱：暴露待发送/失败消息供 UI 展示、手动重试或丢弃 */
  outbox?: RemoteOutboxController;
  /** 打开壳里的「电脑与通知」抽屉（推送、已配对电脑）；只有手机壳提供 */
  openDevices?(): void;
  /**
   * 桌面远程节点层专属：所在电脑（guest）main 的通道。REMOTE_LOCAL_PREFIXES 前缀的调用改走这里，
   * 由 guest main 白名单裁决；invoke 回 `{ ok, value | error }` 的 JSON。
   */
  local?: Omit<RemoteBridgeFrame, 'close'>;
  /** 与 local 同时提供：所在电脑的平台（窗口外观随它） */
  localPlatform?: string;
  /** 与 local 同时提供：节点层当前的页面缩放倍数；旧版本没有 */
  zoomFactor?(): number;
  /**
   * 手机壳专属：手机到桌面的链路与浏览器推送。桌面远程节点层同样实现本接口，
   * 但那侧没有这条链路，因此这组方法与 RemoteApi 一致按可选处理。
   */
  linkStatus?(): RemoteLinkStatus;
  onLinkStatus?(callback: (status: RemoteLinkStatus) => void): () => void;
  vapidPublicKey?(): string | null;
  setPushSubscription?(subscription: RemotePushSubscription | null): void;
  setPushPending?(pending: RemotePushPending): void;
  /** 通知父壳当前正在查看的会话（供 iOS 画中画「跟随当前打开」模式实时切换） */
  setViewedSession?(sessionId: string | null): void;
  /** 手机原生系统入口（App Intents / Share Extension）投递给桌面 renderer 的 JSON 字符串 */
  onSystemAction?(callback: (payloadJson: string) => void): () => void;
  /** 桌面 renderer 消费完系统动作后回执给父壳 / 原生（清理 ShareInbox 或结束后台任务） */
  ackSystemAction?(id: string, ok: boolean, error?: string): void;
}

/** web-preload 额外挂到 window.electronAPI.remote；桌面 preload 不提供 */
export interface RemoteApi {
  isLeader(): boolean;
  onLeaderChanged(callback: (leader: boolean) => void): () => void;
  /** 浏览器文件落到宿主临时目录，返回宿主绝对路径 */
  upload(file: File): Promise<string | null>;
  /** 本地图片 URL 前缀：`local-image://…` 在浏览器里改走壳的 SW 代理 */
  localImagePrefix: string;
  /** 有它时侧栏用电脑标签打开壳里的抽屉；没有时保留 Info 弹层 */
  openDevices?(): void;
  /** 跑在另一台桌面的原生窗口里（远程节点层）：所在电脑的平台；窗口按钮与节点切换器可用 */
  nativePlatform?: string;
  /** 与 nativePlatform 同时提供：页面缩放倍数；所在电脑是旧版本时没有 */
  zoomFactor?(): number;
  /** 旧壳没有这组方法：renderer 据此保留原来的节点切换器 */
  linkStatus?(): RemoteLinkStatus;
  onLinkStatus?(callback: (status: RemoteLinkStatus) => void): () => void;
  vapidPublicKey?(): string | null;
  /** 本页已经订好的订阅；null = 退订。权限申请发生在调用方的点击里 */
  setPushSubscription?(subscription: RemotePushSubscription | null): void;
  setPushPending?(pending: RemotePushPending): void;
  /** iOS App Intents / Share Extension 投递到渲染层的系统动作 */
  onSystemAction?(callback: (action: RemoteSystemAction) => void): () => void;
  ackSystemAction?(id: string, ok: boolean, error?: string): void;
}

export interface RemoteShareAttachment {
  fileName: string;
  mimeType: string;
  byteSize: number;
  isImage: boolean;
  url: string;
}

export type RemoteAppIntentKind = 'open-secretary' | 'new-chat' | 'open-approvals' | 'send-message';

export type RemoteSystemAction =
  | {
      id: string;
      type: 'app-intent';
      intent: RemoteAppIntentKind;
      secretaryId?: string;
      text?: string;
      /** 仅用户亲手运行的系统快捷指令会带；链接等外部来源的文字只能填进输入框 */
      autoSend?: true;
    }
  | {
      id: string;
      type: 'share-handoff';
      shareId: string;
      text?: string;
      urls: string[];
      attachments: RemoteShareAttachment[];
    };

export type RemoteLinkState =
  | 'connecting'
  | 'online'
  | 'host-offline'
  | 'unauthorized'
  /** 同一配对已被另一个页面连上，本端停链不重连 */
  | 'replaced'
  | 'offline';

export type RemotePushError =
  | 'unsupported'
  | 'permission-denied'
  | 'service-unreachable'
  | 'subscribe-failed';

export interface RemotePushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface RemotePushPending {
  busy: boolean;
  enabled: boolean;
  error: RemotePushError | null;
}

/** 手机到这台桌面的链路，供完整版侧栏替换「连接到节点」 */
export interface RemoteLinkStatus {
  deviceLabel: string;
  state: RemoteLinkState;
  transport: 'relay' | 'direct';
  /** 中继底层协议（原生 iOS QUIC 或标准 WebSocket），供界面展示 */
  relayKind?: 'ws' | 'quic' | null;
  rttMs: number | null;
  pushReady: boolean;
  pushEnabled: boolean;
  pushBusy: boolean;
  pushAvailability: 'ok' | 'needs-install' | 'unsupported';
  pushError: RemotePushError | null;
}
