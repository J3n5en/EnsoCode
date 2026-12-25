import type { ApprovalDecisionLogEntry } from '@shared/approvalDecisionLog';
import { describe, expect, it, vi } from 'vitest';
import {
  ApprovalGate,
  registerApprovalGate,
  rejectPendingForRedirect,
  revokeSessionAllowance,
  withApproval,
} from './approval';
import type { CommandGuardHit } from './dcg';

describe('A5: rejectPendingForRedirect', () => {
  it('denies all pending approvals with the user redirect feedback and notifies onResolve', async () => {
    const requests: string[] = [];
    const resolved: [string, string][] = [];
    const decisions: ApprovalDecisionLogEntry[] = [];
    const gate = new ApprovalGate(
      'supervised',
      (info) => requests.push(info.requestId),
      (id, outcome) => resolved.push([id, outcome]),
      { sessionId: 'sess-redirect', onDecision: (entry) => decisions.push(entry) }
    );

    const p1 = gate.ask('bash', 'command', 'npm test', undefined, 'call-1');
    const p2 = gate.ask('edit', 'file-edit', 'src/a.ts', undefined, 'call-2');
    expect(gate.snapshot()).toHaveLength(2);

    const count = rejectPendingForRedirect('sess-redirect', 'Use pnpm lint instead');
    expect(count).toBe(2);
    expect(gate.hasPendingApprovals()).toBe(false);

    await expect(p1).rejects.toThrow(/User redirected.*Use pnpm lint instead/);
    await expect(p2).rejects.toThrow(/User redirected.*Use pnpm lint instead/);
    expect(resolved).toEqual([
      [requests[0], 'deny'],
      [requests[1], 'deny'],
    ]);
    expect(decisions.map((d) => [d.decider, d.verdict])).toEqual([
      ['human', 'deny'],
      ['human', 'deny'],
    ]);

    gate.dispose();
    expect(rejectPendingForRedirect('sess-redirect', 'after dispose')).toBe(0);
  });

  it('rejects a pending tool execution through withApproval so the model receives the redirect error', async () => {
    const gate = new ApprovalGate(
      'supervised',
      () => undefined,
      () => undefined
    );
    const unregister = registerApprovalGate('sess-tool', gate);
    const execute = vi.fn();
    const tool = withApproval(gate, 'command', {
      name: 'bash',
      label: 'Bash',
      description: '',
      parameters: {} as never,
      execute,
    });

    const running = tool.execute(
      'call-1',
      { command: 'rm -rf dist' },
      undefined,
      undefined,
      {} as never
    );
    await vi.waitFor(() => expect(gate.hasPendingApprovals()).toBe(true));

    expect(rejectPendingForRedirect('sess-tool', 'Keep dist and only clean cache')).toBe(1);
    await expect(running).rejects.toThrow(/Keep dist and only clean cache/);
    expect(execute).not.toHaveBeenCalled();
    unregister();
  });

  it('cancels an in-flight assistant review when the user redirects', async () => {
    let finishReview!: (value: { decision: 'auto_allow' }) => void;
    const gate = new ApprovalGate(
      'assistant',
      () => undefined,
      () => undefined,
      {
        review: () =>
          new Promise((resolve) => {
            finishReview = resolve;
          }),
      }
    );

    const pending = gate.ask('bash', 'command', 'echo hi', undefined);
    await vi.waitFor(() => expect(gate.hasPendingApprovals()).toBe(true));

    expect(rejectPendingForRedirect(gate, 'Stop and check git status first')).toBe(1);
    finishReview({ decision: 'auto_allow' });
    await expect(pending).rejects.toThrow(/Stop and check git status first/);
  });

  it('returns 0 when no session or pending approvals exist', () => {
    expect(rejectPendingForRedirect('unknown-session', 'redirect')).toBe(0);
    const gate = new ApprovalGate(
      'supervised',
      () => undefined,
      () => undefined
    );
    expect(rejectPendingForRedirect(gate, '   ')).toBe(0);
  });
});

describe('A8: allowSession sibling release and revocation', () => {
  it('releases queued sibling cards for the same tool while keeping protected, guarded, mandatory, and other-tool cards pending', async () => {
    const requests: string[] = [];
    const resolved: [string, string][] = [];
    const gate = new ApprovalGate(
      'supervised',
      (info) => requests.push(info.requestId),
      (id, outcome) => resolved.push([id, outcome])
    );

    const blockingGuard: CommandGuardHit = {
      ruleId: 'destructive.rm',
      reason: 'Recursive delete',
      decision: 'deny',
    };
    const warnGuard: CommandGuardHit = {
      ruleId: 'warn.chmod',
      reason: 'Permissions change',
      decision: 'warn',
    };

    const pSafe1 = gate.ask('bash', 'command', 'ls -la', undefined, 'c1');
    const pSafe2 = gate.ask('bash', 'command', 'pwd', undefined, 'c2');
    const pWarnSibling = gate.ask(
      'bash',
      'command',
      'chmod +x run.sh',
      undefined,
      'c3',
      undefined,
      undefined,
      warnGuard
    );
    const pProtected = gate.ask(
      'bash',
      'command',
      'git push origin main',
      undefined,
      'c4',
      undefined,
      'external-send'
    );
    const pGuarded = gate.ask(
      'bash',
      'command',
      'rm -rf /',
      undefined,
      'c5',
      undefined,
      undefined,
      blockingGuard
    );
    const pMandatory = gate.ask(
      'bash',
      'command',
      'send-webhook',
      undefined,
      'c6',
      undefined,
      undefined,
      undefined,
      { mandatory: true }
    );
    const pOtherTool = gate.ask('edit', 'file-edit', 'src/index.ts', undefined, 'c7');

    gate.respond(requests[0], 'allowSession');

    await expect(pSafe1).resolves.toBe('allow');
    await expect(pSafe2).resolves.toBe('allow');
    await expect(pWarnSibling).resolves.toBe('allow');

    // 受保护、阻断守卫、强制审批、以及其它工具均保持挂起，不被 allowSession 放行
    expect(gate.snapshot().map((item) => item.requestId)).toEqual([
      requests[3],
      requests[4],
      requests[5],
      requests[6],
    ]);

    gate.cancelAll();
    await expect(pProtected).resolves.toBe('cancel');
    await expect(pGuarded).resolves.toBe('cancel');
    await expect(pMandatory).resolves.toBe('cancel');
    await expect(pOtherTool).resolves.toBe('cancel');
  });

  it('never adds session allowance or releases siblings when allowSession is sent for a guarded/protected card', async () => {
    const requests: string[] = [];
    const gate = new ApprovalGate(
      'supervised',
      (info) => requests.push(info.requestId),
      () => undefined
    );

    const pGuarded = gate.ask(
      'bash',
      'command',
      'rm -rf /',
      undefined,
      'c1',
      undefined,
      undefined,
      {
        ruleId: 'destructive.rm',
        reason: 'Recursive delete',
        decision: 'deny',
      }
    );
    const pSafeSibling = gate.ask('bash', 'command', 'ls', undefined, 'c2');

    gate.respond(requests[0], 'allowSession');
    await expect(pGuarded).resolves.toBe('allow');
    expect(gate.isSessionAllowed('bash')).toBe(false);
    expect(gate.snapshot().map((item) => item.requestId)).toEqual([requests[1]]);

    gate.cancelAll();
    await expect(pSafeSibling).resolves.toBe('cancel');
  });

  it('supports revoking a single tool or all session-scoped allowances without restarting the session', async () => {
    const requests: string[] = [];
    const gate = new ApprovalGate(
      'supervised',
      (info) => requests.push(info.requestId),
      () => undefined,
      { sessionId: 'sess-revoke' }
    );

    const pBash = gate.ask('bash', 'command', 'echo ok', undefined);
    const pEdit = gate.ask('edit', 'file-edit', 'src/a.ts', undefined);
    gate.respond(requests[0], 'allowSession');
    gate.respond(requests[1], 'allowSession');
    await expect(pBash).resolves.toBe('allow');
    await expect(pEdit).resolves.toBe('allow');

    expect(gate.listSessionAllowed().sort()).toEqual(['bash', 'edit']);
    expect(gate.needsApproval('command', 'bash')).toBe(false);
    expect(gate.needsApproval('file-edit', 'edit')).toBe(false);

    // 按工具撤销 bash，edit 不受影响
    expect(revokeSessionAllowance('sess-revoke', 'bash')).toBe(true);
    expect(revokeSessionAllowance('sess-revoke', 'bash')).toBe(false);
    expect(gate.isSessionAllowed('bash')).toBe(false);
    expect(gate.isSessionAllowed('edit')).toBe(true);
    expect(gate.needsApproval('command', 'bash')).toBe(true);
    expect(gate.needsApproval('file-edit', 'edit')).toBe(false);

    // 清空剩余全部会话级授权
    expect(revokeSessionAllowance('sess-revoke')).toBe(true);
    expect(gate.listSessionAllowed()).toEqual([]);
    expect(gate.needsApproval('file-edit', 'edit')).toBe(true);
    expect(revokeSessionAllowance('sess-revoke')).toBe(false);

    gate.dispose();
  });
});
