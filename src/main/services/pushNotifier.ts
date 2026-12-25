import path from 'node:path';
import type { PushSubscriptionJson } from '@enso/pair';
import { app } from '@platform';
import { shouldMuteCoworkerCompletionNotification } from '@shared/coworkerNotification';
import { buildNotificationCopy, type NotificationLocale } from '@shared/notificationCopy';
import { shouldSilenceTurn } from '@shared/secretary/silence';
import type { ApprovalRequestInfo } from '@shared/types/agent';
import webPush from 'web-push';
import { readSettings } from '../ipc/settings';
import { SecureJsonFile } from './secureFile';

/**
 * Web Push 直发（不经中继）：VAPID 密钥对首次生成后落盘，
 * 每台已配对设备最多一份 PushSubscription。载荷走 Web Push 加密（RFC 8291），
 * 正文可以带审批命令、提问原文这类短摘要。
 */

export type PushActionKind = 'approval' | 'ask' | 'turn_end';

export interface PushPayload {
  title: string;
  body: string;
  sessionId: string;
  /** true 表示待处理项（审批/提问）：service worker 据它计角标，不再靠标题文字匹配 */
  pending: boolean;
  /** 通知栏分组：同 tag 替换旧通知；缺省按 sessionId（新 SW 才读） */
  tag?: string;
  /**
   * 点开后要切到的会话，只有新 SW 读。插件通知把目标放这里、sessionId 留空：
   * 旧 SW 按 sessionId 分组，留空就落进 'enso' 组，永远顶不掉会话的审批通知
   */
  openSessionId?: string;
  /** 快捷动作分类（向后兼容可选字段；旧端自动忽略） */
  kind?: PushActionKind;
  /** 精确审批/提问请求 ID（防止过期通知误批后续工具调用） */
  actionId?: string;
  /** 通知动作摘要 */
  actionSummary?: string;
}

/** 推送语言跟随桌面设置，与系统通知一致 */
function pushLocale(): NotificationLocale {
  const state = (readSettings()?.['enso-settings'] as { state?: { language?: string } } | undefined)
    ?.state;
  return (state?.language ?? 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

/**
 * 事件 → 推送载荷的纯映射。返回 null 表示该事件不值得推送。
 * 文案与桌面系统通知共用 @shared/notificationCopy：标题带会话名，
 * 回合完成正文带 assistant 摘要，失败正文带错误原文。
 * workContinues：回合结束时后台任务 / 子代理还在跑或挂着提醒——会话没收尾，
 * 「完成」留给它们唤醒后真正收尾的那一轮再推（与手机列表的等待后台任务同口径）。
 */
export function buildPushPayload(
  event: {
    type: string;
    sessionId?: string;
    identity?: { sessionId?: string };
    request?: Partial<ApprovalRequestInfo>;
    ask?: { requestId?: string; question?: string; relay?: unknown };
    error?: string;
    silent?: boolean;
    digest?: { firstUserText?: string; userText?: string; assistantText?: string };
  },
  sessionTitle: string | undefined,
  notifyMainAgentOnly = true,
  muted = false,
  workContinues = false
): PushPayload | null {
  if (shouldMuteCoworkerCompletionNotification(event, notifyMainAgentOnly)) return null;
  if (event.type === 'turn-completed' && workContinues) return null;
  // 代审中（reviewing）的审批可能由代审模型直接放行，不打扰真人；
  // 升级为等人决策时会以无 phase 的 approval-request 再发一次
  if (event.type === 'approval-request' && event.request?.phase === 'reviewing') return null;
  // 转给秘书的提问由秘书处理，不打扰真人
  if (event.type === 'ask-request' && event.ask?.relay) return null;
  // 与桌面一致：秘书标记静默、或纯系统注入的回合不打扰用户
  if (
    event.type === 'turn-completed' &&
    (event.silent === true ||
      (event.digest &&
        shouldSilenceTurn(event.digest.userText ?? '', event.digest.assistantText ?? '')))
  ) {
    return null;
  }
  const sessionId = event.identity?.sessionId ?? event.sessionId;
  if (!sessionId) return null;
  if (muted) return null;
  const copy = buildNotificationCopy(event, sessionTitle, pushLocale(), {
    turnDoneSummary: true,
  });
  if (!copy) return null;
  const kind: PushActionKind | undefined =
    event.type === 'approval-request'
      ? 'approval'
      : event.type === 'ask-request'
        ? 'ask'
        : event.type === 'turn-completed'
          ? 'turn_end'
          : undefined;
  const rawActionId =
    kind === 'approval'
      ? event.request?.requestId
      : kind === 'ask'
        ? event.ask?.requestId
        : undefined;
  const actionId =
    typeof rawActionId === 'string' && rawActionId.trim() ? rawActionId.trim() : undefined;
  const actionSummary = kind && copy.body ? copy.body : undefined;
  return {
    title: copy.title,
    body: copy.body,
    sessionId,
    pending: copy.pending,
    ...(kind ? { kind } : {}),
    ...(actionId ? { actionId } : {}),
    ...(actionSummary ? { actionSummary } : {}),
  };
}

// ── 持久化（与 pairStore 同一套加密姿态）─────────────────────────

interface PushStore {
  vapid?: { publicKey: string; privateKey: string };
  /** pairId → 订阅 */
  subscriptions: Record<string, PushSubscriptionJson>;
}

const pushFile = new SecureJsonFile<PushStore>(
  () => path.join(app.getPath('userData'), 'phone-push.bin'),
  () => ({ subscriptions: {} }),
  (raw) => {
    const parsed = raw && typeof raw === 'object' ? (raw as PushStore) : { subscriptions: {} };
    if (!parsed.subscriptions) parsed.subscriptions = {};
    return parsed;
  }
);

export function pushStoreReady(): Promise<void> {
  return pushFile.ready();
}

function loadStore(): PushStore {
  return pushFile.get();
}

function saveStore(store: PushStore): void {
  void pushFile.set(store);
}

/** VAPID 公钥（手机订阅用）；首次调用生成并持久化密钥对 */
export function getVapidPublicKey(): string {
  const store = loadStore();
  if (!store.vapid) {
    store.vapid = webPush.generateVAPIDKeys();
    saveStore(store);
  }
  return store.vapid.publicKey;
}

export function setPushSubscription(pairId: string, subscription: PushSubscriptionJson): void {
  const store = loadStore();
  store.subscriptions[pairId] = subscription;
  saveStore(store);
}

export function clearPushSubscription(pairId: string): void {
  const store = loadStore();
  if (!(pairId in store.subscriptions)) return;
  delete store.subscriptions[pairId];
  saveStore(store);
}

export function hasPushSubscription(pairId: string): boolean {
  return pairId in loadStore().subscriptions;
}

/** 发送推送；404/410（订阅已失效）时自动清除该设备订阅 */
export async function sendPush(pairId: string, payload: PushPayload): Promise<void> {
  const store = loadStore();
  const subscription = store.subscriptions[pairId];
  if (!subscription || !store.vapid) return;
  try {
    await webPush.sendNotification(subscription, JSON.stringify(payload), {
      vapidDetails: {
        subject: 'https://github.com/enso-code',
        publicKey: store.vapid.publicKey,
        privateKey: store.vapid.privateKey,
      },
      // 审批类通知过期没意义，1 小时足够
      TTL: 3600,
    });
    // 标题可能来自插件或会话名，带用户数据：日志只记长度
    console.log(`[push] sent (title ${payload.title.length} chars) to ${pairId}`);
  } catch (error) {
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 404 || statusCode === 410) {
      clearPushSubscription(pairId);
      return;
    }
    console.warn('[push] send failed', error);
  }
}
