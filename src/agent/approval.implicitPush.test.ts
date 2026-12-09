import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalDecisionLogEntry } from '@shared/approvalDecisionLog';
import type { ApprovalMode, ApprovalRequestInfo } from '@shared/types/agent';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApprovalGate, withApproval } from './approval';

// 裸 git push / git push origin HEAD 的目标由当前分支决定：分类器只看文本认不出，
// 审批层按会话 cwd 读当前分支，在 main/master 上就判为外发
let root: string;
let mainRepo: string;
let masterRepo: string;
let featRepo: string;
let notRepo: string;

function repoOn(branch: string, name: string): string {
  const dir = path.join(root, name);
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', '-b', branch], { cwd: dir });
  return dir;
}

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'enso-implicit-push-'));
  mainRepo = repoOn('main', 'main-checkout');
  masterRepo = repoOn('master', 'master-checkout');
  featRepo = repoOn('feat/git-push-floor', 'feat-worktree');
  notRepo = path.join(root, 'plain');
  mkdirSync(notRepo);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function setup(mode: ApprovalMode, options: { autoReject?: boolean; protectedFloor?: boolean }) {
  const review = vi.fn(async () => ({ decision: 'auto_allow' as const }));
  const infos: ApprovalRequestInfo[] = [];
  const decisions: ApprovalDecisionLogEntry[] = [];
  const gate = new ApprovalGate(
    mode,
    (info) => infos.push(info),
    () => {},
    { review, ...options, onDecision: (entry) => decisions.push(entry) }
  );
  const execute = vi.fn(async () => ({ content: [], details: undefined }));
  const tool = withApproval(gate, 'command', {
    name: 'bash',
    label: 'Bash',
    description: '',
    parameters: {} as never,
    execute: execute as never,
  });
  const run = (command: string, cwd: string | undefined) =>
    tool.execute('call', { command }, undefined, undefined, (cwd ? { cwd } : {}) as never).then(
      () => undefined,
      (error: Error) => error
    );
  return { gate, review, infos, decisions, execute, run };
}

describe('无人值守：目标由当前分支决定的 git push', () => {
  it.each([
    ['git push', 'main'],
    ['git push origin HEAD', 'main'],
    ['git push -u origin HEAD', 'main'],
    ['git push origin HEAD:', 'main'],
    ['git push origin @', 'main'],
    ['git push origin', 'main'],
    ['git push -o ci.skip origin HEAD', 'main'],
    ['pnpm test && git push', 'main'],
    ['bash -c "git push -u origin HEAD"', 'main'],
    ['git push', 'master'],
  ])('当前分支是 main/master：%s（%s）只认真人，代审不参与', async (command, branch) => {
    const { review, execute, decisions, run } = setup('supervised', { autoReject: true });
    const error = await run(command, branch === 'main' ? mainRepo : masterRepo);
    expect(error?.message).toMatch(/no user available to approve/i);
    expect(review).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(decisions).toMatchObject([
      { category: 'external-send', decider: 'auto-reject', verdict: 'no-approver' },
    ]);
  });

  it.each(['git push', 'git push origin HEAD', 'git push -u origin HEAD', 'git push origin'])(
    '当前分支是特性分支：%s 仍由代审放行',
    async (command) => {
      const { review, execute, run } = setup('supervised', { autoReject: true });
      expect(await run(command, featRepo)).toBeUndefined();
      expect(review).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
    }
  );

  it('在 main 上推显式的特性分支目标不拦', async () => {
    const { review, execute, run } = setup('supervised', { autoReject: true });
    expect(await run('git push -u origin HEAD:feat/x', mainRepo)).toBeUndefined();
    expect(review).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    ['git -C <main> push', 'git -C MAIN push'],
    ['cd <main> && git push', 'cd MAIN && git push'],
    ['sh -c "cd <main> && git push"', 'sh -c "cd MAIN && git push"'],
  ])('会话在特性分支，但 %s 切到 main 检出再推：拦', async (_label, template) => {
    const { review, execute, run } = setup('supervised', { autoReject: true });
    const error = await run(template.replace('MAIN', mainRepo), featRepo);
    expect(error?.message).toMatch(/no user available to approve/i);
    expect(review).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    ['cwd 不是仓库', () => notRepo],
    ['不知道会话 cwd', () => undefined],
  ])('读不到当前分支（%s）按受保护处理', async (_label, cwd) => {
    const { review, execute, run } = setup('supervised', { autoReject: true });
    const error = await run('git push -u origin HEAD', cwd());
    expect(error?.message).toMatch(/no user available to approve/i);
    expect(review).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('有人值守 + 底线：目标由当前分支决定的 git push', () => {
  it('main 上的裸 git push 弹受保护卡片，即使档位是 full', async () => {
    const { infos, run, gate } = setup('full', { protectedFloor: true });
    const pending = run('git push', mainRepo);
    await vi.waitFor(() => expect(infos).toHaveLength(1));
    expect(infos[0].protected).toBe('external-send');
    gate.respond(infos[0].requestId, 'deny');
    expect(await pending).toBeInstanceOf(Error);
  });

  it('特性分支上的裸 git push 在 full 档直接执行', async () => {
    const { infos, execute, run } = setup('full', { protectedFloor: true });
    expect(await run('git push', featRepo)).toBeUndefined();
    expect(infos).toHaveLength(0);
    expect(execute).toHaveBeenCalledOnce();
  });
});
