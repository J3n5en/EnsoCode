import { decodeRemoteValue } from '@enso/pair';
import { IPC_CHANNELS } from '@shared/types/ipc';
import { buildOutboxReplayPayload, parseOutboxPromptPayload, type SendOutbox } from '../sendOutbox';

type Invoke = (
  channel: string,
  payload: string,
  opts?: { clientMsgId?: string }
) => Promise<string>;

interface Waiter {
  resolve: (payload: string) => void;
  reject: (error: Error) => void;
}

/** 链路原因导致的失败：宿主可能根本没收到，用同一 clientMsgId 重发是安全的 */
const RETRYABLE_ERRORS: ReadonlySet<string> = new Set([
  'remote-session-lost',
  'remote-invoke-timeout',
  'remote-frame-closed',
]);
const OK_RESPONSE = JSON.stringify({ ok: true });

/** 宿主用 { ok: false } 而不是抛错来拒收消息；返回拒收原因，已接受返回 null */
function rejectedReason(response: string): string | null {
  try {
    const value = decodeRemoteValue<unknown>(JSON.parse(response));
    if (typeof value !== 'object' || value === null || (value as { ok?: unknown }).ok !== false) {
      return null;
    }
    const error = (value as { error?: unknown }).error;
    return typeof error === 'string' && error ? error : 'send failed';
  } catch {
    return null;
  }
}

export interface OutboxBridgeDeps {
  outbox: SendOutbox;
  isOnline(): boolean;
  /** 发往当前主界面隧道；没有可用隧道时返回 null */
  invoker(): Invoke | null;
}

export interface OutboxBridge {
  /** 接管 prompt / steer / 停止 / 撤回；返回 null 表示这次调用不归发件箱管 */
  invoke(channel: string, payload: string): Promise<string> | null;
  flush(): void;
  retry(clientMsgId: string): void;
  discard(clientMsgId: string): void;
  /** 主界面重载：旧页面的等待者已经没人听，之后的失败只能留在发件箱里 */
  resetWaiters(): void;
}

/**
 * 主界面消息与发件箱之间的衔接。失败只有两种归宿，绝不静默消失：
 * 页面还在等 → 交还给页面（它会把文字退回输入框），发件箱删掉；
 * 页面已经不在 → 留在发件箱里标为失败，等用户重试或丢弃。
 */
export function createOutboxBridge({ outbox, isOnline, invoker }: OutboxBridgeDeps): OutboxBridge {
  const waiters = new Map<string, Waiter[]>();

  const take = (clientMsgId: string): Waiter[] => {
    const list = waiters.get(clientMsgId) ?? [];
    waiters.delete(clientMsgId);
    return list;
  };

  outbox.subscribe((entries) => {
    for (const entry of entries) {
      if (entry.status !== 'failed' || !waiters.has(entry.clientMsgId)) continue;
      const list = take(entry.clientMsgId);
      outbox.discard(entry.clientMsgId);
      for (const waiter of list) waiter.reject(new Error(entry.lastError ?? 'send failed'));
    }
  });

  const flush = () => {
    if (!isOnline()) return;
    void outbox.flush(
      async (entry) => {
        const invoke = invoker();
        if (!invoke) return { ok: false, error: 'offline', retryable: true };
        let response: string;
        try {
          response = await invoke(
            entry.channel ?? IPC_CHANNELS.AGENT_PROMPT,
            buildOutboxReplayPayload(entry),
            { clientMsgId: entry.clientMsgId }
          );
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          return { ok: false, error, retryable: RETRYABLE_ERRORS.has(error) };
        }
        const reason = rejectedReason(response);
        const list = take(entry.clientMsgId);
        // 没有页面接手回滚：留着重试（会话可能正被页面恢复），到上限后标为失败
        if (reason !== null && list.length === 0) {
          return { ok: false, error: reason, retryable: true };
        }
        for (const waiter of list) waiter.resolve(response);
        return { ok: true };
      },
      { isOnline }
    );
  };

  /** 撤下还没发出去的消息；已经在途的交给宿主处理 */
  const cancelUnsent = (match: (entry: { sessionId: string; clientMsgId: string }) => boolean) => {
    let cancelled = 0;
    for (const entry of outbox.list()) {
      if (entry.status !== 'pending' || !match(entry)) continue;
      cancelled += 1;
      const list = take(entry.clientMsgId);
      outbox.discard(entry.clientMsgId);
      for (const waiter of list) waiter.reject(new Error('消息未发送，已撤回'));
    }
    return cancelled > 0;
  };

  const send = (channel: string, payload: string): Promise<string> | null => {
    const parsed = parseOutboxPromptPayload(payload);
    if (!parsed) return null;
    let clientMsgId: string;
    try {
      ({ clientMsgId } = outbox.enqueue({
        clientMsgId: parsed.deliveryId,
        sessionId: parsed.sessionId,
        text: parsed.text,
        channel,
        payload,
      }));
    } catch (err) {
      return Promise.reject(err);
    }
    const pending = new Promise<string>((resolve, reject) => {
      waiters.set(clientMsgId, [...(waiters.get(clientMsgId) ?? []), { resolve, reject }]);
    });
    flush();
    return pending;
  };

  return {
    invoke(channel, payload) {
      if (channel === IPC_CHANNELS.AGENT_PROMPT || channel === IPC_CHANNELS.AGENT_STEER) {
        return send(channel, payload);
      }
      if (channel !== IPC_CHANNELS.AGENT_ABORT && channel !== IPC_CHANNELS.AGENT_WITHDRAW_STEER) {
        return null;
      }
      let args: unknown;
      try {
        args = JSON.parse(payload);
      } catch {
        return null;
      }
      if (!Array.isArray(args) || typeof args[0] !== 'string') return null;
      const [sessionId, target] = args;
      if (channel === IPC_CHANNELS.AGENT_WITHDRAW_STEER) {
        return cancelUnsent((entry) => entry.clientMsgId === target)
          ? Promise.resolve(OK_RESPONSE)
          : null;
      }
      // 只有用户按停止才带 cancelReminders；插话前的内部中断不动排队的消息
      if ((target as { cancelReminders?: unknown } | null | undefined)?.cancelReminders === true) {
        cancelUnsent((entry) => entry.sessionId === sessionId);
      }
      return null;
    },
    flush,
    retry(clientMsgId) {
      if (outbox.retry(clientMsgId)) flush();
    },
    discard(clientMsgId) {
      const list = take(clientMsgId);
      outbox.discard(clientMsgId);
      for (const waiter of list) waiter.reject(new Error('outbox-discarded'));
    },
    resetWaiters() {
      waiters.clear();
    },
  };
}
