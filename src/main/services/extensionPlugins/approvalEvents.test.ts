import { APPROVAL_SUMMARY_MAX } from '@shared/extensionPlugins/events';
import type { ApprovalRequestInfo, RendererAgentEvent } from '@shared/types/agent';
import { describe, expect, it } from 'vitest';
import { PluginApprovalEvents } from './approvalEvents';

const root = { sessionId: 'r', generation: 'g' };
const sub = {
  sessionId: 'r::sub-1',
  generation: 'g2',
  parent: root,
  instanceId: 'i',
  instanceName: 'n',
  typeKey: 'general',
};
const coworker = { sessionId: 'r::cw-bob', generation: 'g3' };

type Identity = typeof root | typeof sub | typeof coworker;

const request = (
  identity: Identity,
  requestId: string,
  extra: Partial<ApprovalRequestInfo> = {}
): RendererAgentEvent =>
  ({
    type: 'approval-request',
    identity,
    seq: 1,
    request: { requestId, tool: 'bash', kind: 'command', summary: 'ls -la', ...extra },
  }) as RendererAgentEvent;

const resolved = (identity: Identity, requestId: string, outcome?: string): RendererAgentEvent =>
  ({
    type: 'approval-resolved',
    identity,
    seq: 2,
    requestId,
    ...(outcome ? { outcome } : {}),
  }) as RendererAgentEvent;

const notBot = () => false;

describe('PluginApprovalEvents', () => {
  it('主会话审批卡映射成 approval_request，带 expiresAt', () => {
    const mapper = new PluginApprovalEvents();
    expect(mapper.observe(request(root, 'a1', { expiresAt: 123 }), notBot)).toEqual([
      {
        sessionId: 'r',
        event: 'approval_request',
        data: {
          sessionId: 'r',
          approvalId: 'a1',
          toolName: 'bash',
          summary: 'ls -la',
          expiresAt: 123,
        },
      },
    ]);
  });

  it('代审中不推；转人工后只推一次，后续重发不再推', () => {
    const mapper = new PluginApprovalEvents();
    expect(mapper.observe(request(root, 'a1', { phase: 'reviewing' }), notBot)).toEqual([]);
    expect(mapper.observe(request(root, 'a1', { reviewFallback: 'error' }), notBot)).toHaveLength(
      1
    );
    expect(mapper.observe(request(root, 'a1'), notBot)).toEqual([]);
    expect(mapper.observe(resolved(root, 'a1', 'allow'), notBot)).toHaveLength(1);
  });

  it('收尾结果映射：allow→approved，拒绝类→denied，timeout，cancel 与缺省→cancelled', () => {
    const table: [string | undefined, string][] = [
      ['allow', 'approved'],
      ['deny', 'denied'],
      ['revise', 'denied'],
      ['block', 'denied'],
      ['no-approver', 'denied'],
      ['timeout', 'timeout'],
      ['cancel', 'cancelled'],
      [undefined, 'cancelled'],
    ];
    const mapper = new PluginApprovalEvents();
    table.forEach(([outcome, expected], index) => {
      const id = `a${index}`;
      mapper.observe(request(root, id), notBot);
      expect(mapper.observe(resolved(root, id, outcome), notBot), String(outcome)).toEqual([
        {
          sessionId: 'r',
          event: 'approval_resolved',
          data: { sessionId: 'r', approvalId: id, outcome: expected },
        },
      ]);
      // 收尾后忘掉：重复收尾不再推
      expect(mapper.observe(resolved(root, id, outcome), notBot)).toEqual([]);
    });
  });

  it('没推过 approval_request 的卡收尾不推（含代审直接放行）', () => {
    const mapper = new PluginApprovalEvents();
    expect(mapper.observe(resolved(root, 'nope', 'deny'), notBot)).toEqual([]);
    mapper.observe(request(root, 'rv', { phase: 'reviewing' }), notBot);
    expect(mapper.observe(resolved(root, 'rv', 'allow'), notBot)).toEqual([]);
  });

  it('summary 脱敏密钥并截断到 500 字符，截断处的密钥也不漏', () => {
    const mapper = new PluginApprovalEvents();
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
    const [short] = mapper.observe(
      request(root, 's1', { summary: `curl -H "x" ${secret} https://api` }),
      notBot
    );
    expect(short?.event === 'approval_request' && short.data.summary).toBe(
      'curl -H "x" [REDACTED] https://api'
    );

    // 密钥横跨第 500 个字符：先截断再脱敏会留下未打码的前半
    const straddle = `${'x '.repeat(244)}${secret} tail ${'y'.repeat(3000)}`;
    const [long] = mapper.observe(request(root, 's2', { summary: straddle }), notBot);
    if (long?.event !== 'approval_request') throw new Error('expected approval_request');
    expect(long.data.summary).toHaveLength(APPROVAL_SUMMARY_MAX);
    expect(long.data.summary.endsWith('…')).toBe(true);
    expect(long.data.summary).not.toContain('sk-abc');
    expect(long.data.summary).toContain('[REDACTED]');
  });

  it('限长切口处的半截密钥被前面的脱敏挤进前 500 字符时也不漏', () => {
    const mapper = new PluginApprovalEvents();
    // 前一段长密钥脱敏后只剩 [REDACTED]，第 2000 字符处的密钥只剩 sk- 加 6 个字符，认不出
    const summary = `echo sk-${'a'.repeat(1982)} sk-bcdefghijklmnopqrstuvwxyz0123456789 tail`;
    const [item] = mapper.observe(request(root, 'cut', { summary }), notBot);
    if (item?.event !== 'approval_request') throw new Error('expected approval_request');
    expect(item.data.summary).not.toContain('sk-bcd');
    expect(item.data.summary).toBe('echo [REDACTED] ');
  });

  it('空 summary 原样给出', () => {
    const mapper = new PluginApprovalEvents();
    const [item] = mapper.observe(request(root, 'e', { summary: '' }), notBot);
    expect(item?.event === 'approval_request' && item.data.summary).toBe('');
  });

  it('子代理与 coworker 的审批记在主会话名下，approvalId 带会话前缀并标 subagent', () => {
    const mapper = new PluginApprovalEvents();
    expect(mapper.observe(request(sub, 'a1'), notBot)).toEqual([
      {
        sessionId: 'r',
        event: 'approval_request',
        data: {
          sessionId: 'r',
          approvalId: 'r::sub-1#a1',
          toolName: 'bash',
          summary: 'ls -la',
          subagent: true,
        },
      },
    ]);
    const [cw] = mapper.observe(request(coworker, 'a1'), notBot);
    expect(cw?.data).toMatchObject({ sessionId: 'r', approvalId: 'r::cw-bob#a1', subagent: true });
    // 同 requestId 的主会话审批互不冲突
    const [own] = mapper.observe(request(root, 'a1'), notBot);
    expect(own?.data).toMatchObject({ approvalId: 'a1' });
    expect(own?.data).not.toHaveProperty('subagent');
    expect(mapper.observe(resolved(sub, 'a1', 'deny'), notBot)).toEqual([
      {
        sessionId: 'r',
        event: 'approval_resolved',
        data: { sessionId: 'r', approvalId: 'r::sub-1#a1', outcome: 'denied' },
      },
    ]);
  });

  it('Bot 会话（含其子会话）不推', () => {
    const mapper = new PluginApprovalEvents();
    const isBot = (id: string) => id === 'r';
    expect(mapper.observe(request(root, 'a1'), isBot)).toEqual([]);
    expect(mapper.observe(request(sub, 'a2'), isBot)).toEqual([]);
    expect(mapper.observe(resolved(root, 'a1', 'allow'), isBot)).toEqual([]);
  });

  it('worker 退出把所有未收尾的卡按 cancelled 收口', () => {
    const mapper = new PluginApprovalEvents();
    mapper.observe(request(root, 'a1'), notBot);
    mapper.observe(request(sub, 'a2'), notBot);
    const out = mapper.observe({ type: 'worker-exited' }, notBot);
    expect(
      out.map((item) => [
        item.event,
        item.data.approvalId,
        'outcome' in item.data && item.data.outcome,
      ])
    ).toEqual([
      ['approval_resolved', 'a1', 'cancelled'],
      ['approval_resolved', 'r::sub-1#a2', 'cancelled'],
    ]);
    expect(mapper.observe({ type: 'worker-exited' }, notBot)).toEqual([]);
    expect(mapper.observe(resolved(root, 'a1', 'allow'), notBot)).toEqual([]);
  });

  it('会话结束只收口它自己和它的子会话', () => {
    const mapper = new PluginApprovalEvents();
    const other = { sessionId: 'o', generation: 'g' };
    mapper.observe(request(root, 'a1'), notBot);
    mapper.observe(request(sub, 'a2'), notBot);
    mapper.observe(request(other, 'a3'), notBot);
    const childEnded = mapper.observe(
      { type: 'child-ended', identity: sub, seq: 3, reason: 'done' } as RendererAgentEvent,
      notBot
    );
    expect(childEnded.map((item) => item.data.approvalId)).toEqual(['r::sub-1#a2']);
    const parentEnded = mapper.observe(
      { type: 'parent-ended', identity: root, seq: 4, reason: 'closed' } as RendererAgentEvent,
      notBot
    );
    expect(parentEnded).toEqual([
      {
        sessionId: 'r',
        event: 'approval_resolved',
        data: { sessionId: 'r', approvalId: 'a1', outcome: 'cancelled' },
      },
    ]);
    expect(mapper.observe(resolved(other, 'a3', 'allow'), notBot)).toHaveLength(1);
  });
});
