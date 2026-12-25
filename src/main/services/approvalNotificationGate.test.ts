import type { RendererAgentEvent } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { ApprovalNotificationGate } from './approvalNotificationGate';

const identity = { sessionId: 's1', generation: 'g1' } as const;

const requestEvent = (
  requestId: string,
  seq: number,
  extra?: { generation?: string; phase?: 'reviewing' }
): RendererAgentEvent => ({
  type: 'approval-request',
  identity: { sessionId: identity.sessionId, generation: extra?.generation ?? identity.generation },
  seq,
  request: {
    requestId,
    tool: 'bash',
    kind: 'command',
    summary: `cmd-${requestId}`,
    ...(extra?.phase ? { phase: extra.phase } : {}),
  },
});

const resolvedEvent = (
  requestId: string,
  seq: number,
  generation = identity.generation
): RendererAgentEvent => ({
  type: 'approval-resolved',
  identity: { sessionId: identity.sessionId, generation },
  seq,
  requestId,
});

describe('ApprovalNotificationGate token verification', () => {
  it('issues a token for human-phase approval and consumes it exactly once', () => {
    const gate = new ApprovalNotificationGate();
    expect(gate.observe(requestEvent('r1', 1, { phase: 'reviewing' }))).toBeUndefined();
    expect(gate.tokenFor('s1', 'g1', 'r1')).toBeNull();

    const isCurrent = gate.observe(requestEvent('r1', 2));
    expect(isCurrent?.()).toBe(true);

    const token = gate.tokenFor('s1', 'g1', 'r1');
    expect(token).not.toBeNull();
    expect(gate.verify(token!)).toBe(true);
    expect(gate.consume(token!)).toBe(true);
    // 同一令牌不可重复消费
    expect(gate.verify(token!)).toBe(false);
    expect(gate.consume(token!)).toBe(false);
    expect(isCurrent?.()).toBe(false);
  });

  it('rejects a stale token after approval-resolved even when a newer prompt arrives', () => {
    const gate = new ApprovalNotificationGate();
    gate.observe(requestEvent('r1', 1));
    const staleToken = gate.tokenFor('s1', 'g1', 'r1')!;
    expect(staleToken).not.toBeNull();

    gate.observe(resolvedEvent('r1', 2));
    gate.observe(requestEvent('r2', 3));
    const freshToken = gate.tokenFor('s1', 'g1', 'r2')!;

    expect(gate.verify(staleToken)).toBe(false);
    expect(gate.consume(staleToken)).toBe(false);
    // 较新的 r2 未受陈旧通知影响
    expect(gate.verify(freshToken)).toBe(true);
    expect(gate.consume(freshToken)).toBe(true);
  });

  it('rejects a stale token when a new generation reuses the same requestId', () => {
    const gate = new ApprovalNotificationGate();
    gate.observe(requestEvent('r1', 1, { generation: 'g1' }));
    const oldGenToken = gate.tokenFor('s1', 'g1', 'r1')!;

    gate.observe(requestEvent('r1', 1, { generation: 'g2' }));
    const newGenToken = gate.tokenFor('s1', 'g2', 'r1')!;

    expect(oldGenToken.token).not.toBe(newGenToken.token);
    expect(gate.consume(oldGenToken)).toBe(false);
    expect(gate.verify(newGenToken)).toBe(true);
  });

  it('invalidates pending tokens on parent-ended and worker-exited', () => {
    const gate = new ApprovalNotificationGate();
    gate.observe(requestEvent('r1', 1));
    const token1 = gate.tokenFor('s1', 'g1', 'r1')!;

    gate.observe({
      type: 'parent-ended',
      identity,
      seq: 2,
      reason: 'closed',
    } as RendererAgentEvent);
    expect(gate.consume(token1)).toBe(false);

    gate.observe(requestEvent('r2', 1, { generation: 'g2' }));
    const token2 = gate.tokenFor('s1', 'g2', 'r2')!;
    gate.observe({ type: 'worker-exited' });
    expect(gate.consume(token2)).toBe(false);
  });
});
