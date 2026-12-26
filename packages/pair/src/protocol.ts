/**
 * 线协议类型：手机 / 远程节点 ↔ Electron 经中继或直连交换的帧。
 * pair 包自包含，不反向依赖应用源码；完整版全部业务走 RemoteToHost / HostToRemote 隧道。
 */

import type { HostToRemote, RemoteToHost } from './remote';

// ── 中继明文控制帧（中继可见，不加密）──────────────────────────────────
/**
 * 对端签名的配对撤销证明：用共享 contentKey 对 (pairId, nonce) 做域隔离 HMAC-SHA256，
 * 防止不可信中继或伪造控制帧/裸 WS 1008 抹除本地配对凭据。
 */
export interface RevocationProof {
  pairId: string;
  nonce: string;
  mac: string;
}

export type PairControl =
  | { type: 'host-online' }
  | { type: 'host-offline' }
  | { type: 'peer-joined' }
  | { type: 'peer-left' }
  /** 配对已被对端解除：必须附带通过校验的 RevocationProof 才清本地凭据、停止重连 */
  | { type: 'revoked'; proof?: RevocationProof; pairId?: string; nonce?: string; mac?: string };

/** 从控制帧或证明对象提取结构完整的 RevocationProof；缺字段或类型不符返回 null */
export function extractRevocationProof(value: unknown): RevocationProof | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const candidate =
    typeof record.proof === 'object' && record.proof !== null
      ? (record.proof as Record<string, unknown>)
      : record;
  const { pairId, nonce, mac } = candidate;
  if (
    typeof pairId !== 'string' ||
    pairId.length === 0 ||
    pairId.length > 128 ||
    typeof nonce !== 'string' ||
    nonce.length === 0 ||
    nonce.length > 128 ||
    typeof mac !== 'string' ||
    mac.length === 0 ||
    mac.length > 128
  ) {
    return null;
  }
  return { pairId, nonce, mac };
}

/**
 * Web Push 订阅（PushSubscription.toJSON() 的结构子集）。
 * 手机经加密信道交给桌面，桌面 main 用 web-push 直发，中继不参与。
 */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

// ── 直连（WebRTC DataChannel）信令：经中继 E2E 帧交换，中继不感知 ──────────────

/** host 声明的直连能力；guest 只在看到它时才发起 offer */
export type DirectCapability = 'direct-v1';
/** host 能力集合：直连与二进制加密帧 v2 */
export type HostCapability = DirectCapability | 'frame-v2';

export interface IceServerEntry {
  urls: string[];
}

export interface DirectCandidate {
  candidate: string;
  sdpMid: string | null;
}

/** 信令帧单字段上限：SDP 通常 < 4KB，候选 < 300B；超出即非法 */
export const DIRECT_SIGNAL_MAX_CHARS = 16_384;

/** 手机端断链日志上报条目：重连成功后批量发给桌面写入诊断日志 */
export interface LinkDropReport {
  readonly id: string;
  readonly at: number;
  readonly cause: string;
  readonly transport: 'quic' | 'wss' | 'direct';
  readonly code?: number;
  readonly detail?: string;
  readonly posixError?: number;
}

// ── 上行：guest → host（加密 payload，白名单）──────────────────────────
export type PhoneToHost =
  /**
   * 防重放握手回声：收到对端质询后回一帧，对端据此锁定收发前缀与计数窗口。
   * drained = 桌面当前的质询：手机已改走直连，且能应答桌面发来的 probe。旧桌面忽略它
   */
  | { type: 'replay-hello'; drained?: string }
  /** 进房宣告：声明二进制帧 v2 能力并索取 host-info / push-config */
  | { type: 'snapshot'; desk?: true; v2?: true }
  /** 登记/解除 Web Push 订阅：手机离线时桌面用它发系统推送 */
  | { type: 'push-subscribe'; subscription: PushSubscriptionJson }
  | { type: 'push-unsubscribe' }
  /**
   * 可见性上报：iOS 锁屏/切后台时 socket 只是半开不会 close，桌面无法靠
   * peer-left 判断手机是否还在看。退后台瞬间主动发一帧，推送据此门控。
   */
  | { type: 'presence'; visible: boolean }
  /** 直连协商：guest 发起，`gen` 每轮递增，不等于当前代的信令一律丢弃 */
  | { type: 'direct-offer'; gen: number; sdp: string }
  | ({ type: 'direct-ice'; gen: number } & DirectCandidate)
  /** guest 放弃本代（超时/网络变化），host 释放对应 PeerConnection */
  | { type: 'direct-close'; gen: number }
  /** 经中继的端到端测速；必须走中继，不能走直连 */
  | { type: 'probe'; nonce: number }
  | { type: 'probe-ack'; nonce: number }
  /** 手机端断链诊断日志上报 */
  | { type: 'link-diagnostics'; drops: readonly LinkDropReport[] }
  /** 端到端认证解绑：携带绑定对端握手 nonce 的 HMAC 撤销证明 */
  | { type: 'revoked'; proof: RevocationProof }
  /** 远程桌面隧道 */
  | RemoteToHost;

/** 上行命令白名单 */
export const PHONE_COMMAND_TYPES = [
  'snapshot',
  'push-subscribe',
  'push-unsubscribe',
  'presence',
  'direct-offer',
  'direct-ice',
  'direct-close',
  'probe',
  'probe-ack',
  'link-diagnostics',
  'revoked',
  'rpc-hello',
  'rpc-bye',
  'rpc-invoke',
  'rpc-send',
  'asset-get',
  'remote-ack',
  'part',
  'bpart',
] as const satisfies readonly PhoneToHost['type'][];

export function isPhoneCommand(value: unknown): value is PhoneToHost {
  return (
    typeof value === 'object' &&
    value !== null &&
    (PHONE_COMMAND_TYPES as readonly string[]).includes(
      (value as { type?: unknown }).type as string
    )
  );
}

// ── 下行：host → guest（加密 payload）─────────────────────────────────
export type HostToPhone =
  /** 防重放握手回声：收到对端质询后回一帧，对端据此锁定收发前缀与计数窗口 */
  | { type: 'replay-hello' }
  /** Web Push 能力下发：手机拿 VAPID 公钥才能 pushManager.subscribe */
  | { type: 'push-config'; vapidPublicKey: string }
  /** host 自述：连接能力、STUN 与主机元信息 */
  | {
      type: 'host-info';
      hostname: string;
      appVersion: string;
      capabilities?: HostCapability[];
      iceServers?: IceServerEntry[];
      remoteDesktop?: true;
    }
  | { type: 'direct-answer'; gen: number; sdp: string }
  | ({ type: 'direct-ice'; gen: number } & DirectCandidate)
  | { type: 'probe-ack'; nonce: number }
  /** 切直连前的排空探测：只发给声明过 drained 的手机，手机立即回 probe-ack */
  | { type: 'probe'; nonce: number }
  /** 端到端认证解绑：携带绑定对端握手 nonce 的 HMAC 撤销证明 */
  | { type: 'revoked'; proof: RevocationProof }
  | HostToRemote;
