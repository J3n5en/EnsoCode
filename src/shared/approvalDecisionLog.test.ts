import { describe, expect, it } from 'vitest';
import { APPROVAL_DECISIONS_LOG, formatApprovalDecision } from './approvalDecisionLog';

describe('formatApprovalDecision', () => {
  it('记下谁批的、哪个工具、判定类别与结果', () => {
    expect(
      formatApprovalDecision({
        requestId: 'apr-3-1',
        tool: 'bash',
        kind: 'command',
        category: 'none',
        decider: 'reviewer',
        verdict: 'allow',
      })
    ).toBe(
      'approval request=apr-3-1 tool=bash kind=command category=none decider=reviewer verdict=allow'
    );
  });

  it('受保护类别与强制审批各记各的', () => {
    const base = { tool: 'bash', kind: 'command' as const, decider: 'auto-reject' as const };
    expect(
      formatApprovalDecision({ ...base, category: 'deploy', verdict: 'no-approver' })
    ).toContain('category=deploy decider=auto-reject verdict=no-approver');
    expect(
      formatApprovalDecision({
        tool: 'telegram_reply',
        kind: 'mcp',
        category: 'mandatory',
        decider: 'human',
        verdict: 'deny',
      })
    ).toContain('category=mandatory decider=human verdict=deny');
  });

  it('工具名里的空白压平，日志不会被拆成多行', () => {
    const line = formatApprovalDecision({
      tool: 'evil\nname with spaces',
      kind: 'mcp',
      category: 'none',
      decider: 'reviewer',
      verdict: 'block',
    });
    expect(line).not.toContain('\n');
    expect(line).toContain('tool=evil_name_with_spaces');
  });

  it('日志文件名固定，文档与导出按这个名字找', () => {
    expect(APPROVAL_DECISIONS_LOG).toBe('approval-decisions.log');
  });
});
