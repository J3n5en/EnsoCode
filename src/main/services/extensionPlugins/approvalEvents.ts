import {
  APPROVAL_SUMMARY_MAX,
  type ApprovalRequestPayload,
  type ApprovalResolvedOutcome,
  type ApprovalResolvedPayload,
} from '@shared/extensionPlugins/events';
import { redactSecrets } from '@shared/redactSecrets';
import type { ApprovalOutcome, RendererAgentEvent } from '@shared/types/agent';

export type PluginApprovalEvent =
  | { sessionId: string; event: 'approval_request'; data: ApprovalRequestPayload }
  | { sessionId: string; event: 'approval_resolved'; data: ApprovalResolvedPayload };

interface Announced {
  /** 显示这张卡的主会话 */
  root: string;
  /** 发起审批的会话（主会话或子会话） */
  owner: string;
  approvalId: string;
}

const rootOf = (sessionId: string) => {
  const sep = sessionId.indexOf('::');
  return sep === -1 ? sessionId : sessionId.slice(0, sep);
};

/**
 * 先限长再脱敏（约束正则开销），脱敏后才截断：被截成两半的密钥不会漏出未打码的前半。
 * 限长切口处的半截 token 认不出是密钥，脱敏缩短后可能落进前 500 字符，所以切掉它
 */
export function approvalSummary(raw: string): string {
  const limit = APPROVAL_SUMMARY_MAX * 4;
  const head = raw.length > limit ? raw.slice(0, limit).replace(/\S+$/, '') : raw;
  const redacted = redactSecrets(head);
  return redacted.length > APPROVAL_SUMMARY_MAX
    ? `${redacted.slice(0, APPROVAL_SUMMARY_MAX - 1)}…`
    : redacted;
}

function pluginOutcome(outcome: ApprovalOutcome | undefined): ApprovalResolvedOutcome {
  switch (outcome) {
    case 'allow':
      return 'approved';
    case 'deny':
    case 'revise':
    case 'block':
    case 'no-approver':
      return 'denied';
    case 'timeout':
      return 'timeout';
    default:
      return 'cancelled';
  }
}

/**
 * 把会话事件流里的审批卡转成插件宿主事件（只通知）。代审中的不推；同一张卡只推一次
 * approval_request，收尾只推给推过的卡；会话结束或 worker 退出时未收尾的按 cancelled 收口
 */
export class PluginApprovalEvents {
  private readonly announced = new Map<string, Announced>();

  observe(
    event: RendererAgentEvent,
    isBot: (rootSessionId: string) => boolean
  ): PluginApprovalEvent[] {
    if (event.type === 'worker-exited') return this.flush(() => true);
    if (event.type === 'parent-ended' || event.type === 'child-ended') {
      const ended = event.identity.sessionId;
      return this.flush(({ owner }) => owner === ended || owner.startsWith(`${ended}::`));
    }
    if (event.type !== 'approval-request' && event.type !== 'approval-resolved') return [];
    const owner = event.identity.sessionId;
    const requestId = event.type === 'approval-request' ? event.request.requestId : event.requestId;
    const key = `${owner}\0${requestId}`;
    if (event.type === 'approval-resolved') {
      const entry = this.announced.get(key);
      if (!entry) return [];
      this.announced.delete(key);
      return [this.resolved(entry, pluginOutcome(event.outcome))];
    }
    const { request } = event;
    if (request.phase === 'reviewing' || this.announced.has(key)) return [];
    const root = rootOf(owner);
    if (isBot(root)) return [];
    // coworker 的 identity 不带 parent，只能从 `${root}::cw-…` 认出是子会话
    const child = 'parent' in event.identity || owner !== root;
    const approvalId = child ? `${owner}#${requestId}` : requestId;
    this.announced.set(key, { root, owner, approvalId });
    return [
      {
        sessionId: root,
        event: 'approval_request',
        data: {
          sessionId: root,
          approvalId,
          toolName: request.tool,
          summary: approvalSummary(request.summary),
          ...(child ? { subagent: true as const } : {}),
          ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
        },
      },
    ];
  }

  private flush(match: (entry: Announced) => boolean): PluginApprovalEvent[] {
    const out: PluginApprovalEvent[] = [];
    for (const [key, entry] of this.announced) {
      if (!match(entry)) continue;
      this.announced.delete(key);
      out.push(this.resolved(entry, 'cancelled'));
    }
    return out;
  }

  private resolved(entry: Announced, outcome: ApprovalResolvedOutcome): PluginApprovalEvent {
    return {
      sessionId: entry.root,
      event: 'approval_resolved',
      data: { sessionId: entry.root, approvalId: entry.approvalId, outcome },
    };
  }
}
