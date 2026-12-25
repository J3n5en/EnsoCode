import type { RendererAgentEvent } from '@shared/types/agent';

export interface ApprovalNotificationToken {
  readonly sessionId: string;
  readonly generation: string;
  readonly requestId: string;
  readonly token: string;
}

interface SessionApprovals {
  generation: string;
  seq: number;
  pending: Map<string, string>;
}

/**
 * 只为首次进入人工阶段的审批发通知；异步通知在发出前还须核对请求未结束。
 * 同时为每条人工审批签发唯一 token，通知按钮/快捷回复回传前必须通过 verify/consume 核验，
 * 防止陈旧通知误答新弹出的审批。
 */
export class ApprovalNotificationGate {
  private sessions = new Map<string, SessionApprovals>();
  private tokenSeq = 0;

  observe(event: RendererAgentEvent): (() => boolean) | undefined {
    if (event.type === 'worker-exited') this.sessions.clear();
    if (event.type === 'parent-ended' || event.type === 'child-ended')
      this.sessions.delete(event.identity.sessionId);
    if (event.type !== 'approval-request' && event.type !== 'approval-resolved') return () => true;

    const { sessionId, generation } = event.identity;
    let session = this.sessions.get(sessionId);
    if (!session || session.generation !== generation) {
      session = { generation, seq: -1, pending: new Map() };
      this.sessions.set(sessionId, session);
    }
    if (event.seq <= session.seq) return undefined;
    session.seq = event.seq;
    if (event.type === 'approval-resolved') {
      session.pending.delete(event.requestId);
      return undefined;
    }
    const { requestId, phase } = event.request;
    if (phase === 'reviewing') return undefined;
    if (session.pending.has(requestId)) return undefined;
    const token = `${sessionId}:${generation}:${requestId}:${++this.tokenSeq}`;
    session.pending.set(requestId, token);
    return () =>
      this.sessions.get(sessionId) === session && session.pending.get(requestId) === token;
  }

  /** 获取当前挂起审批的校验令牌；已结束、换代或未登记时返回 null */
  tokenFor(
    sessionId: string,
    generation: string,
    requestId: string
  ): ApprovalNotificationToken | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.generation !== generation) return null;
    const token = session.pending.get(requestId);
    if (!token) return null;
    return { sessionId, generation, requestId, token };
  }

  /** 校验令牌是否仍对应当前活跃审批（只读，不消费） */
  verify(ref: ApprovalNotificationToken): boolean {
    const session = this.sessions.get(ref.sessionId);
    return (
      session?.generation === ref.generation && session.pending.get(ref.requestId) === ref.token
    );
  }

  /** 原子核验并消费令牌，确保同一通知不会重复或陈旧作答 */
  consume(ref: ApprovalNotificationToken): boolean {
    if (!this.verify(ref)) return false;
    this.sessions.get(ref.sessionId)?.pending.delete(ref.requestId);
    return true;
  }
}
