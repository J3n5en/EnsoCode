/** 手机配对与无头队列：renderer ↔ main 的 IPC 数据形状（不含加密实现，故不依赖 @enso/pair） */

export interface PairStatusDevice {
  pairId: string;
  deviceName: string;
  pairedAt: number;
  /** host 与中继的 WSS 是否已连上 */
  connected: boolean;
  /** 手机是否在房间里 */
  phoneOnline: boolean;
  /** 业务帧当前出口：直连（WebRTC）或中继；缺省（旧 main）视为中继 */
  transport?: 'relay' | 'direct';
  /** 当前业务通道 ping→pong 往返（ms）；未采样或缺省不展示 */
  rttMs?: number;
  /** 配对时绑定的中继；改中继后旧设备仍走它，直到重新配对。旧宿主不回 */
  relayUrl?: string;
}

export interface PairStatus {
  relayUrl: string;
  /** 该中继地址被显式允许使用自签证书（只影响这一个地址） */
  allowSelfSigned: boolean;
  pairing: boolean;
  /** 配对中的 QR 内容 */
  inviteUri?: string;
  /** 配对码过期时间戳（ms），用于 UI 倒计时 */
  pairingExpiresAt?: number;
  devices: PairStatusDevice[];
  /** safeStorage 是否可用；false 时 UI 必须提示密钥无法加密存储 */
  secureStorage: boolean;
}

/** 无头排队 / 会话目标操作（由 headlessQueue 与秘书驱动复用） */
export type PairQueueAction =
  | {
      type: 'enqueue';
      sessionId: string;
      text: string;
      images?: { data: string; mimeType: string }[];
    }
  | { type: 'queue-remove'; sessionId: string; messageId: string }
  | { type: 'queue-update'; sessionId: string; messageId: string; text: string }
  | { type: 'queue-send-now'; sessionId: string; messageId: string }
  | { type: 'queue-interrupt-send'; sessionId: string; messageId: string }
  | { type: 'goal-pause'; sessionId: string }
  | { type: 'goal-resume'; sessionId: string }
  | { type: 'goal-clear'; sessionId: string }
  | { type: 'goal-set'; sessionId: string; text: string }
  | { type: 'compact'; sessionId: string; instructions?: string }
  | { type: 'rewind'; sessionId: string; userIndexFromEnd: number; restoreFiles?: boolean }
  | { type: 'retry'; sessionId: string }
  | { type: 'task-stop'; sessionId: string; taskId: string }
  | { type: 'subagent-stop'; sessionId: string; agentId: string };

/** 上下文占用；window 已知时（占用优先、会话其次）才下发 */
export interface ContextUsage {
  used: number;
  window?: number;
}
