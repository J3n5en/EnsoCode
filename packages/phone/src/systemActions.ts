import { decodeRemoteValue, encodeRemoteValue } from '@enso/pair';
import type {
  RemoteAppIntentKind,
  RemoteShareAttachment,
  RemoteSystemAction,
} from '@shared/remoteBridge';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { parseSecretaryId, parseSessionId, parseShareId } from './launchSession';

export type NativeNotificationActionKind = 'allow' | 'deny' | 'reply';
export type NativePushKind = 'approval' | 'ask' | 'turn_end';

export interface NativeNotificationAction {
  id: string;
  type: 'notification-action';
  action: NativeNotificationActionKind;
  sessionId: string;
  kind: NativePushKind;
  actionId?: string;
  text?: string;
  actionSummary?: string;
}

export type NativeSystemAction = NativeNotificationAction | RemoteSystemAction;

export interface SystemActionResult {
  ok: boolean;
  error?: string;
}

const NOTIFICATION_ACTIONS: ReadonlySet<string> = new Set(['allow', 'deny', 'reply']);
const PUSH_KINDS: ReadonlySet<string> = new Set(['approval', 'ask', 'turn_end']);
const APP_INTENTS: ReadonlySet<string> = new Set([
  'open-secretary',
  'new-chat',
  'open-approvals',
  'send-message',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, maxLen = 16_384): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function parseShareAttachment(raw: unknown): RemoteShareAttachment | null {
  if (!isRecord(raw)) return null;
  const fileName = nonEmptyString(raw.fileName, 128);
  const mimeType = nonEmptyString(raw.mimeType, 128);
  const url = nonEmptyString(raw.url, 512);
  const byteSize = typeof raw.byteSize === 'number' && raw.byteSize >= 0 ? raw.byteSize : 0;
  if (!fileName || !mimeType || !url) return null;
  if (!url.startsWith('/__enso-share/') || url.includes('..')) return null;
  return {
    fileName,
    mimeType,
    byteSize,
    isImage: raw.isImage === true || mimeType.toLowerCase().startsWith('image/'),
    url,
  };
}

/** 原生壳注入到 `window.__ensoNative.onSystemAction` 的原始负载 → 严格校验后的领域动作 */
export function parseNativeSystemAction(raw: unknown): NativeSystemAction | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id, 128);
  if (!id) return null;

  switch (raw.type) {
    case 'notification-action': {
      const action = raw.action;
      const kind = raw.kind;
      const sessionId = parseSessionId(raw.sessionId);
      if (
        typeof action !== 'string' ||
        !NOTIFICATION_ACTIONS.has(action) ||
        typeof kind !== 'string' ||
        !PUSH_KINDS.has(kind) ||
        !sessionId
      ) {
        return null;
      }
      const actionId = nonEmptyString(raw.actionId, 200);
      const text = nonEmptyString(raw.text, 16_384);
      const actionSummary = nonEmptyString(raw.actionSummary, 300);

      // 安全守卫：缺少精确 actionId 绝不允许放行/拒绝审批或回答提问
      if ((action === 'allow' || action === 'deny') && (kind !== 'approval' || !actionId)) {
        return null;
      }
      if (action === 'reply') {
        if (!text) return null;
        if (kind === 'ask' && !actionId) return null;
        if (kind === 'approval') return null;
      }
      return {
        id,
        type: 'notification-action',
        action: action as NativeNotificationActionKind,
        sessionId,
        kind: kind as NativePushKind,
        ...(actionId ? { actionId } : {}),
        ...(text ? { text } : {}),
        ...(actionSummary ? { actionSummary } : {}),
      };
    }

    case 'app-intent': {
      const intent = raw.intent;
      if (typeof intent !== 'string' || !APP_INTENTS.has(intent)) return null;
      const secretaryId = parseSecretaryId(raw.secretaryId) ?? undefined;
      const text = nonEmptyString(raw.text, 16_384);
      if (intent === 'send-message' && !text) return null;
      return {
        id,
        type: 'app-intent',
        intent: intent as RemoteAppIntentKind,
        ...(secretaryId ? { secretaryId } : {}),
        ...(text ? { text } : {}),
      };
    }

    case 'share-handoff': {
      const shareId = parseShareId(raw.shareId);
      if (!shareId) return null;
      const text = nonEmptyString(raw.text, 262_144);
      const urls = Array.isArray(raw.urls)
        ? raw.urls.map((u) => nonEmptyString(u, 2048)).filter((u): u is string => Boolean(u))
        : [];
      const attachments = Array.isArray(raw.attachments)
        ? raw.attachments
            .map(parseShareAttachment)
            .filter((item): item is RemoteShareAttachment => item !== null)
        : [];
      if (!text && urls.length === 0 && attachments.length === 0) return null;
      return {
        id,
        type: 'share-handoff',
        shareId,
        ...(text ? { text } : {}),
        urls,
        attachments,
      };
    }

    default:
      return null;
  }
}

export interface NotificationActionExecutorDeps {
  nudge(reason: string): void;
  waitForInvoker(
    timeoutMs: number
  ): Promise<((channel: string, payload: string) => Promise<string>) | null>;
  createDeliveryId?(): string;
  timeoutMs?: number;
}

const DEFAULT_NOTIFICATION_ACTION_TIMEOUT_MS = 15_000;

function withDeadline<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

function parseActionRpcResult(rawJson: string): SystemActionResult {
  try {
    const decoded = decodeRemoteValue(JSON.parse(rawJson));
    if (isRecord(decoded) && decoded.ok === true) return { ok: true };
    if (isRecord(decoded) && typeof decoded.error === 'string' && decoded.error) {
      return { ok: false, error: decoded.error };
    }
    return { ok: false, error: 'invalid-rpc-response' };
  } catch {
    return { ok: false, error: 'invalid-rpc-json' };
  }
}

/** 经现有加密隧道执行通知快捷动作（带精确 actionId 校验与超时保护） */
export async function executeNotificationAction(
  action: NativeNotificationAction,
  deps: NotificationActionExecutorDeps
): Promise<SystemActionResult> {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_NOTIFICATION_ACTION_TIMEOUT_MS;
  const startedAt = Date.now();
  deps.nudge('notification-action');

  const invoker = await deps.waitForInvoker(timeoutMs);
  if (!invoker) return { ok: false, error: 'tunnel-unavailable' };

  let channel: string;
  let args: unknown[];
  if (action.action === 'allow' || action.action === 'deny') {
    if (action.kind !== 'approval' || !action.actionId) {
      return { ok: false, error: 'missing-approval-id' };
    }
    channel = IPC_CHANNELS.AGENT_APPROVAL_RESPOND;
    args = [action.sessionId, action.actionId, action.action];
  } else if (action.kind === 'ask') {
    if (!action.actionId || !action.text) {
      return { ok: false, error: 'missing-ask-id-or-text' };
    }
    channel = IPC_CHANNELS.AGENT_ASK_RESPOND;
    args = [action.sessionId, action.actionId, action.text];
  } else if (action.kind === 'turn_end') {
    if (!action.text) {
      return { ok: false, error: 'missing-reply-text' };
    }
    const deliveryId = deps.createDeliveryId?.() ?? crypto.randomUUID();
    channel = IPC_CHANNELS.AGENT_PROMPT;
    args = [action.sessionId, action.text, undefined, deliveryId];
  } else {
    return { ok: false, error: 'unsupported-action' };
  }

  const remainingMs = Math.max(100, timeoutMs - (Date.now() - startedAt));
  const payload = JSON.stringify(encodeRemoteValue(args));
  const rpcCall = invoker(channel, payload).then(
    (raw) => parseActionRpcResult(raw),
    (err: unknown) => ({
      ok: false,
      error: err instanceof Error ? err.message : 'rpc-failed',
    })
  );
  return withDeadline(rpcCall, remainingMs, { ok: false, error: 'timeout' });
}

export interface RemoteSystemActionQueue {
  enqueue(action: RemoteSystemAction): void;
  subscribe(listener: (payloadJson: string) => void): () => void;
  ack(id: string, ok: boolean, error?: string): void;
  pendingCount(): number;
}

/** 父壳 → iframe renderer 的系统动作缓冲队列（抵抗冷启动 iframe 尚未挂载） */
export function createRemoteSystemActionQueue(
  onAck: (id: string, ok: boolean, error?: string) => void,
  maxQueued = 32
): RemoteSystemActionQueue {
  const queue: RemoteSystemAction[] = [];
  const listeners = new Set<(payloadJson: string) => void>();
  const acked = new Set<string>();

  const deliver = (action: RemoteSystemAction) => {
    const json = JSON.stringify(action);
    for (const listener of [...listeners]) {
      try {
        listener(json);
      } catch {}
    }
  };

  return {
    enqueue(action) {
      if (listeners.size > 0) {
        deliver(action);
        return;
      }
      if (queue.some((item) => item.id === action.id)) return;
      if (queue.length >= maxQueued) {
        const dropped = queue.shift();
        if (dropped) this.ack(dropped.id, false, 'evicted');
      }
      queue.push(action);
    },
    subscribe(listener) {
      listeners.add(listener);
      if (queue.length > 0) {
        const batch = queue.splice(0, queue.length);
        for (const item of batch) deliver(item);
      }
      return () => {
        listeners.delete(listener);
      };
    },
    ack(id, ok, error) {
      if (!id || acked.has(id)) return;
      acked.add(id);
      if (acked.size > 128) {
        const oldest = acked.values().next().value;
        if (oldest !== undefined) acked.delete(oldest);
      }
      onAck(id, ok, error);
    },
    pendingCount() {
      return queue.length;
    },
  };
}
