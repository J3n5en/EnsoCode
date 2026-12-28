import type { NativeLocalNotificationPayload } from '../nativeBridge';

export interface LocalNotifyDeps {
  isEnabled(): boolean;
  isHidden(): boolean;
  viewedSessionId(): string | null;
  describeSession(sessionId: string): { title: string | null; projectName: string } | null;
  post(payload: NativeLocalNotificationPayload): void;
  clear(sessionId?: string): void;
}

export interface LocalNotifyDispatcher {
  handleAgentEventPayload(payloadJson: string): boolean;
  clearSession(sessionId: string): void;
  clearAll(): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

function firstNonEmpty(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

/**
 * 原生本地通知分发器（Android 保活期间无需 GMS 即可在锁屏/后台直接弹系统通知）：
 * - 审批（approval-request）与提问（ask-request）：应用在后台或位于其他会话时弹出，并携带 actionId 支持快捷审批；
 * - 回合结束（turn-completed / turn-failed）：应用在后台时弹出；
 * - 切回前台、进入该会话、或审批/提问解决时自动清理对应通知。
 */
export function createLocalNotifyDispatcher(deps: LocalNotifyDeps): LocalNotifyDispatcher {
  const sentActionIds = new Set<string>();

  const shouldNotifyAttention = (sid: string): boolean => {
    if (deps.isHidden()) return true;
    const viewed = deps.viewedSessionId();
    return viewed !== null && viewed !== sid;
  };

  const sessionTitle = (sid: string): string => {
    const info = deps.describeSession(sid);
    return info?.title?.trim() || info?.projectName?.trim() || '';
  };

  return {
    handleAgentEventPayload(payloadJson: string): boolean {
      if (!deps.isEnabled()) return false;
      let event: unknown;
      try {
        const parsed: unknown = JSON.parse(payloadJson);
        event = Array.isArray(parsed) ? parsed[0] : parsed;
      } catch {
        return false;
      }
      if (!isRecord(event) || typeof event.type !== 'string') return false;
      const identity = isRecord(event.identity) ? event.identity : null;
      const sid = identity && typeof identity.sessionId === 'string' ? identity.sessionId : '';
      if (!sid) return false;
      if (identity && typeof identity.parentSessionId === 'string' && identity.parentSessionId) {
        return false;
      }

      switch (event.type) {
        case 'approval-request': {
          const req = isRecord(event.request) ? event.request : null;
          const reqId = req && typeof req.requestId === 'string' ? req.requestId : '';
          if (!reqId) return false;
          const dedupKey = `approval:${reqId}`;
          if (sentActionIds.has(dedupKey) || !shouldNotifyAttention(sid)) return false;
          sentActionIds.add(dedupKey);
          const tool = firstNonEmpty(req?.tool, req?.toolName);
          const detail = firstNonEmpty(req?.summary, req?.description, req?.command);
          const titlePrefix = sessionTitle(sid);
          const summaryText = clip(detail || (tool ? `执行 ${tool}` : '操作审批'), 120);
          deps.post({
            id: dedupKey,
            sessionId: sid,
            kind: 'approval',
            title: titlePrefix ? `${clip(titlePrefix, 48)} · 等待审批` : '等待审批',
            body: detail
              ? clip(tool ? `${tool}: ${detail}` : detail, 200)
              : tool
                ? `请求执行 ${tool}`
                : '有待审批的操作',
            actionId: reqId,
            actionSummary: summaryText,
          });
          return true;
        }
        case 'approval-resolved': {
          const reqId = typeof event.requestId === 'string' ? event.requestId : '';
          if (reqId) sentActionIds.delete(`approval:${reqId}`);
          deps.clear(sid);
          return false;
        }
        case 'ask-request': {
          const ask = isRecord(event.ask) ? event.ask : null;
          const reqId = ask && typeof ask.requestId === 'string' ? ask.requestId : '';
          if (!reqId) return false;
          const dedupKey = `ask:${reqId}`;
          if (sentActionIds.has(dedupKey) || !shouldNotifyAttention(sid)) return false;
          sentActionIds.add(dedupKey);
          const question = firstNonEmpty(ask?.question, ask?.title);
          const titlePrefix = sessionTitle(sid);
          deps.post({
            id: dedupKey,
            sessionId: sid,
            kind: 'ask',
            title: titlePrefix ? `${clip(titlePrefix, 48)} · 等待回复` : '等待你的回复',
            body: question ? clip(question, 200) : 'Agent 正在等待你的输入',
            actionId: reqId,
            actionSummary: clip(question || '等待回复', 120),
          });
          return true;
        }
        case 'ask-resolved': {
          const reqId = typeof event.requestId === 'string' ? event.requestId : '';
          if (reqId) sentActionIds.delete(`ask:${reqId}`);
          deps.clear(sid);
          return false;
        }
        case 'turn-completed':
        case 'turn-failed': {
          if (!deps.isHidden()) return false;
          const titlePrefix = sessionTitle(sid);
          const errText = firstNonEmpty(event.error, event.message);
          deps.post({
            id: `turn-end:${sid}`,
            sessionId: sid,
            kind: 'turn-end',
            title: titlePrefix
              ? clip(titlePrefix, 60)
              : event.type === 'turn-failed'
                ? '执行失败'
                : '对话已完成',
            body:
              event.type === 'turn-failed'
                ? errText
                  ? clip(errText, 200)
                  : '回合执行失败'
                : '回合已完成',
          });
          return true;
        }
        default:
          return false;
      }
    },
    clearSession(sessionId: string): void {
      if (!deps.isEnabled()) return;
      deps.clear(sessionId);
    },
    clearAll(): void {
      if (!deps.isEnabled()) return;
      deps.clear();
    },
  };
}
