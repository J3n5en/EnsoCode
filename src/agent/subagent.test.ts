import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnModelConfig } from '@shared/types';
import type { AgentControlToolRequest, AgentControlToolResponse } from '@shared/types/agent';
import { describe, expect, it, vi } from 'vitest';
import {
  CoworkerIdleReminder,
  createSubagentWorktree,
  createUnifiedSubagentTool,
  removeSubagentWorktreeIfUntouched,
  type UnifiedSubagentDeps,
} from './subagent';
import { WorkspaceClaims } from './workspaceClaims';

const model: SpawnModelConfig = {
  api: 'openai-completions',
  baseUrl: 'https://example.test/v1',
  apiKey: 'test',
  modelId: 'worker',
  settingsProviderId: 'provider',
};

describe('subagent unified control', () => {
  it('resume 校验 agentId 后交给 Main，回执带后台 note；工具描述引导用 resume 而不是重新 spawn', async () => {
    const invoke = vi.fn(async () => ({
      ok: true as const,
      value: { agentId: 'a1', runId: 'r2', mode: 'task', status: 'running' },
    }));
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke });
    const run = (params: Record<string, unknown>) =>
      tool.execute('call', params as never, undefined, undefined, {} as never);
    await expect(run({ operation: 'resume' })).rejects.toThrow(/resume requires non-empty agentId/);
    await expect(run({ operation: 'resume', agentId: '  ' })).rejects.toThrow(
      /resume requires non-empty agentId/
    );
    await expect(run({ operation: 'resume', agentId: 42 })).rejects.toThrow(
      /resume requires non-empty agentId/
    );
    expect(invoke).not.toHaveBeenCalled();
    const resumed = await run({ operation: 'resume', agentId: 'a1' });
    expect(invoke).toHaveBeenCalledWith({ operation: 'resume', agentId: 'a1' }, undefined);
    expect(resumed.details).toMatchObject({
      runId: 'r2',
      note: expect.stringContaining('You know nothing about its results'),
    });
    const guidance = [tool.description, ...(tool.promptGuidelines ?? [])].join('\n');
    expect(guidance).toMatch(/interrupted[^\n]*resume[^\n]*do not spawn/i);
    // 父会话自己重试不会让子代理停放；触发场景只写真会停放的那几种
    expect(guidance).not.toMatch(/turn was retried/);
    expect(guidance).toMatch(/worker crash/);
    expect(guidance).toMatch(/at most 3 times/);
  });

  it('normalizes model thinking before the typed Main invocation', async () => {
    const invoke = vi.fn(async (request) => ({ ok: true as const, value: request }));
    const tool = createUnifiedSubagentTool({
      agentTypes: [],
      models: [{ name: 'Provider/worker', config: model }],
      invoke,
    });
    await tool.execute(
      'call-1',
      {
        operation: 'spawn',
        description: 'implement',
        prompt: 'implement',
        model: 'Provider/worker:high',
      },
      undefined,
      undefined,
      {} as never
    );
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'Provider/worker', thinking: 'high', wait: false }),
      undefined
    );
  });

  it('后台 spawn / send 回执带知识边界 note；wait 拿到结果时不带', async () => {
    const invoke = vi.fn(async (request: AgentControlToolRequest) => ({
      ok: true as const,
      value:
        request.operation === 'spawn' && request.wait
          ? {
              agentId: 'a1',
              runId: 'r1',
              mode: 'task',
              status: 'running',
              report: { runs: [], timedOut: false, interrupted: false },
            }
          : { agentId: 'a1', runId: 'r1', mode: 'task', status: 'running' },
    }));
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke });
    const run = (params: Record<string, unknown>) =>
      tool.execute('call', params, undefined, undefined, {} as never);
    const spawned = await run({ operation: 'spawn', description: 'd', prompt: 'p' });
    expect(spawned.details).toMatchObject({
      agentId: 'a1',
      note: expect.stringContaining('You know nothing about its results'),
    });
    expect(JSON.stringify(spawned.content)).toContain('do not mention them to the user');
    const sent = await run({ operation: 'send', agentId: 'a1', message: 'more' });
    expect(sent.details).toMatchObject({
      note: expect.stringContaining('You know nothing about its results'),
    });
    const waited = await run({ operation: 'spawn', description: 'd', prompt: 'p', wait: true });
    expect(JSON.stringify(waited.details)).not.toContain('You know nothing');
  });

  it('工具指引写明不得编造结果、用户追问时报状态、不要重复委派的工作', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke: vi.fn() });
    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toMatch(/Never fabricate or predict/);
    expect(guidelines).toMatch(/still running/);
    expect(guidelines).toMatch(/Once you've delegated/);
    expect(guidelines).toMatch(/smart colleague/);
  });

  it('工具指引默认反扇出：小活自己做、不为复核开子代理、并行时同一条消息里一起发', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke: vi.fn() });
    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toMatch(/Default to doing the work yourself/);
    expect(guidelines).toMatch(/review or re-check/);
    expect(guidelines).toMatch(/same message/);
  });

  it('工具指引给出正向触发条件、直调兜底与「报告即事实源」', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke: vi.fn() });
    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toMatch(/Delegate when the work matches an available agent type/);
    expect(guidelines).toMatch(/two independent investigations can run in parallel/);
    expect(guidelines).toMatch(/broad exploration across several files/);
    expect(guidelines).toMatch(/For a known file, symbol, or single fact, use the direct tool/);
    expect(guidelines).toMatch(/Treat the delivered report as your source of record/);
  });

  it('spawn 的 description 是用户在子代理历史里看见的标题，不是 id', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke: vi.fn() });
    const description = (
      tool.parameters as { properties: { description: { description?: string } } }
    ).properties.description;
    expect(description.description).toMatch(/title/i);
    expect(description.description).toMatch(/not an id/i);
    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toMatch(/description is the title/);
    expect(guidelines).toMatch(/not an id or slug/);
  });

  it('参数不合法时点名缺失字段或非法 operation，不调用 Main', async () => {
    const invoke = vi.fn();
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke });
    const run = (params: Record<string, unknown>) =>
      tool.execute('call', params, undefined, undefined, {} as never);
    await expect(run({ operation: 'send', agentId: 'a1' })).rejects.toThrow(/send.*message/);
    await expect(run({ operation: 'wait' })).rejects.toThrow(/wait.*runId/);
    await expect(run({ operation: 'message', to: 'x' })).rejects.toThrow(/message.*text/);
    await expect(run({ operation: 'bogus' })).rejects.toThrow(/unknown operation "bogus"/);
    await expect(
      run({ operation: 'spawn', description: 'd', prompt: 'p', mode: 'oneshot' })
    ).rejects.toThrow(/check spawn fields \(mode: task\|coworker/);
    await expect(run({ operation: 'list', limit: 0 })).rejects.toThrow(/limit: integer 1-100/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('seed_context 仅在 spawn 接受白名单枚举并透传为 seedContext，非法值和非 spawn 均拒绝', async () => {
    const invoke = vi.fn(async (request: AgentControlToolRequest) => ({
      ok: true as const,
      value: request,
    }));
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke });
    const run = (params: Record<string, unknown>) =>
      tool.execute('call', params, undefined, undefined, {} as never);

    // 默认不传 seed_context 时不附加 seedContext 字段（向后兼容）
    await run({ operation: 'spawn', description: 'd', prompt: 'p' });
    expect(invoke).toHaveBeenLastCalledWith(
      { operation: 'spawn', mode: 'task', description: 'd', prompt: 'p', wait: false },
      undefined
    );

    for (const seed of ['none', 'prior_reads', 'fork_compact', 'fork'] as const) {
      await run({ operation: 'spawn', description: 'd', prompt: 'p', seed_context: seed });
      expect(invoke).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: 'spawn', seedContext: seed }),
        undefined
      );
    }

    invoke.mockClear();
    await expect(
      run({ operation: 'spawn', description: 'd', prompt: 'p', seed_context: 'raw_messages' })
    ).rejects.toThrow(/seed_context: none\|prior_reads\|fork_compact/);
    await expect(
      run({ operation: 'send', agentId: 'a1', message: 'hi', seed_context: 'prior_reads' })
    ).rejects.toThrow(/seed_context is only supported for operation:"spawn"/);
    expect(invoke).not.toHaveBeenCalled();

    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toContain('seed_context');
    expect(guidelines).toContain('"prior_reads"');
    expect(guidelines).toContain('"fork_compact"');
  });

  it('isolation:"worktree" 校验 schema、仅支持 spawn，缺少本地工作区时报错', async () => {
    const invoke = vi.fn();
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke });
    const run = (params: Record<string, unknown>) =>
      tool.execute('call', params, undefined, undefined, {} as never);

    const isolated = createUnifiedSubagentTool({
      agentTypes: [],
      models: [],
      invoke,
      worktreeIsolation: { cwd: tmpdir() },
    });
    const schema = isolated.parameters as {
      properties: { isolation?: { type: string; enum: string[] } };
    };
    expect((isolated.promptGuidelines ?? []).join('\n')).toContain('isolation:"worktree"');
    expect(schema.properties.isolation).toMatchObject({ type: 'string', enum: ['worktree'] });

    await expect(
      run({ operation: 'spawn', description: 'd', prompt: 'p', isolation: 'container' })
    ).rejects.toThrow(/isolation: worktree/);
    await expect(
      run({ operation: 'send', agentId: 'a1', message: 'hi', isolation: 'worktree' })
    ).rejects.toThrow(/isolation is only supported for operation:"spawn"/);
    await expect(
      run({ operation: 'spawn', description: 'd', prompt: 'p', isolation: 'worktree' })
    ).rejects.toThrow(/configured local git workspace/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('宿主没配 worktree 隔离时（当前 supervisor 就是）：不向模型宣传 isolation', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models: [], invoke: vi.fn() });
    expect(
      (tool.parameters as { properties: Record<string, unknown> }).properties
    ).not.toHaveProperty('isolation');
    expect((tool.promptGuidelines ?? []).join('\n')).not.toContain('isolation');
  });

  it('isolation:"worktree" 创建隔离 git worktree、透传 cwd、登记写边界，并在回执/完成报告带分支路径与安全清理指引', async () => {
    const runGit = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'enso-subagent-repo-')));
    const worktreeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'enso-subagent-wt-')));
    try {
      runGit(repo, 'init', '-q', '-b', 'main');
      runGit(repo, 'config', 'user.name', 'test');
      runGit(repo, 'config', 'user.email', 'test@test');
      writeFileSync(join(repo, 'README.md'), 'init\n');
      runGit(repo, 'add', '.');
      runGit(repo, 'commit', '-q', '-m', 'init');

      const claims = new WorkspaceClaims();
      claims.register({ id: 'parent-1', label: 'main', ancestors: [] });

      const invoke = vi.fn<UnifiedSubagentDeps['invoke']>(async (request) => {
        if (request.operation === 'spawn') {
          return {
            ok: true as const,
            value: { agentId: 'a-wt', runId: 'r-wt', mode: 'task', status: 'running' },
          };
        }
        if (request.operation === 'report') {
          return {
            ok: true as const,
            value: {
              run: { runId: 'r-wt', agentId: 'a-wt', status: 'succeeded' },
              text: 'Implemented feature.',
            },
          };
        }
        if (request.operation === 'dismiss') {
          return { ok: true as const, value: { agentId: 'a-wt', dismissed: true } };
        }
        return { ok: true as const, value: {} };
      });

      const tool = createUnifiedSubagentTool({
        agentTypes: [],
        models: [],
        invoke,
        worktreeIsolation: {
          cwd: repo,
          worktreeRoot,
          workspaceClaims: claims,
          parentOwnerId: 'parent-1',
        },
      });
      const run = (params: Record<string, unknown>) =>
        tool.execute('call-wt', params, undefined, undefined, {} as never);

      const spawned = await run({
        operation: 'spawn',
        description: 'Fix parser bug',
        prompt: 'Patch parser.ts',
        isolation: 'worktree',
      });

      expect(invoke).toHaveBeenCalledTimes(1);
      const [spawnReq, , , invokeOpts] = invoke.mock.calls[0];
      expect(invokeOpts?.cwd).toBeTruthy();
      expect(invokeOpts?.worktree?.branch).toMatch(/^enso\/subagent-fix-parser-bug-/);
      expect(invokeOpts?.worktree?.path.startsWith(worktreeRoot)).toBe(true);
      expect(existsSync(join(invokeOpts!.cwd!, 'README.md'))).toBe(true);
      expect(runGit(invokeOpts!.cwd!, 'branch', '--show-current')).toBe(
        invokeOpts!.worktree!.branch
      );
      expect(spawnReq.operation === 'spawn' && spawnReq.prompt).toContain(invokeOpts!.cwd!);
      expect(spawnReq.operation === 'spawn' && spawnReq.prompt).toContain(
        invokeOpts!.worktree!.branch
      );

      // spawn 回执包含分支名、worktree 路径与安全清理指引
      expect(spawned.details).toMatchObject({
        agentId: 'a-wt',
        runId: 'r-wt',
        worktree: {
          path: invokeOpts!.worktree!.path,
          branch: invokeOpts!.worktree!.branch,
          baseBranch: 'main',
          cleanupGuidance: expect.stringMatching(/never auto-deleted/i),
        },
      });

      // 工作区边界已注册：允许在 worktree 内写文件，拒绝越界写主仓库
      expect(claims.boundaryOf('a-wt')).toBe(realpathSync(invokeOpts!.worktree!.path));
      await claims.claimFiles('a-wt', invokeOpts!.worktree!.path, ['src/parser.ts']);
      await expect(claims.claimFiles('a-wt', repo, ['README.md'])).rejects.toThrow(
        /Workspace boundary violation/
      );

      // 子代理在隔离 worktree 提交代码
      writeFileSync(join(invokeOpts!.worktree!.path, 'fix.txt'), 'patched\n');
      runGit(invokeOpts!.worktree!.path, 'add', '.');
      runGit(invokeOpts!.worktree!.path, 'commit', '-q', '-m', 'fix parser');

      // 完成报告附带分支名、worktree 路径与安全清理指引
      const report = await run({ operation: 'report', runId: 'r-wt' });
      expect(report.details).toMatchObject({
        worktree: {
          path: invokeOpts!.worktree!.path,
          branch: invokeOpts!.worktree!.branch,
        },
        text: expect.stringContaining(invokeOpts!.worktree!.branch),
      });
      expect((report.details as { text: string }).text).toContain(invokeOpts!.worktree!.path);
      expect((report.details as { text: string }).text).toMatch(/never auto-deleted/i);

      // dismiss 释放写边界，但绝不销毁已有未合并提交的 worktree 与分支
      const dismissed = await run({ operation: 'dismiss', agentId: 'a-wt' });
      expect(claims.boundaryOf('a-wt')).toBeUndefined();
      expect(existsSync(invokeOpts!.worktree!.path)).toBe(true);
      expect(runGit(repo, 'branch', '--list', invokeOpts!.worktree!.branch)).toContain(
        invokeOpts!.worktree!.branch
      );
      expect(dismissed.details).toMatchObject({
        worktree: { branch: invokeOpts!.worktree!.branch },
      });

      // 有未合并提交时安全清理助手拒绝删除
      expect(await removeSubagentWorktreeIfUntouched(invokeOpts!.worktree!)).toBe(false);
      expect(existsSync(invokeOpts!.worktree!.path)).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  it('spawn 失败时仅清理未改动且无提交的 worktree；非 git 目录直接拒绝', async () => {
    const runGit = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'enso-subagent-fail-')));
    const worktreeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'enso-subagent-fail-wt-')));
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'enso-subagent-plain-')));
    try {
      runGit(repo, 'init', '-q', '-b', 'main');
      runGit(repo, 'config', 'user.name', 'test');
      runGit(repo, 'config', 'user.email', 'test@test');
      writeFileSync(join(repo, 'a.txt'), 'init\n');
      runGit(repo, 'add', '.');
      runGit(repo, 'commit', '-q', '-m', 'init');

      let createdPath = '';
      let createdBranch = '';
      const tool = createUnifiedSubagentTool({
        agentTypes: [],
        models: [],
        invoke: vi.fn(async (_req, _sig, _detach, opts) => {
          createdPath = opts?.worktree?.path ?? '';
          createdBranch = opts?.worktree?.branch ?? '';
          return { ok: false as const, code: 'mode-disabled' as const, error: 'disabled' };
        }),
        worktreeIsolation: { cwd: repo, worktreeRoot },
      });
      await expect(
        tool.execute(
          'call-fail',
          { operation: 'spawn', description: 'fail', prompt: 'p', isolation: 'worktree' },
          undefined,
          undefined,
          {} as never
        )
      ).rejects.toThrow(/mode-disabled/);
      expect(createdPath).toBeTruthy();
      expect(existsSync(createdPath)).toBe(false);
      expect(runGit(repo, 'branch', '--list', createdBranch)).toBe('');

      // 非 git 目录报错
      await expect(
        createSubagentWorktree({ repoPath: plain, label: 'x', worktreeRoot })
      ).rejects.toThrow(/not a git repository/i);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(worktreeRoot, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('CoworkerIdleReminder', () => {
  type Child = { name: string; running: boolean };
  const spawn = (mode: 'task' | 'coworker'): AgentControlToolRequest => ({
    operation: 'spawn',
    mode,
    description: 'review',
    prompt: 'look',
    wait: false,
  });
  const receipt = (agentId: string, runId: string): AgentControlToolResponse => ({
    ok: true,
    value: { agentId, runId, mode: 'coworker', status: 'running' },
  });
  /** worker 按 Main 下发的 runId 找子会话 */
  const byRun = (children: Map<string, Child>) => (runIds: ReadonlySet<string>) =>
    [...runIds].map((runId) => children.get(runId)).find(Boolean) ?? null;
  const takeTimes = (
    reminder: CoworkerIdleReminder,
    times: number,
    lookup: (runIds: ReadonlySet<string>) => Child | null
  ) => Array.from({ length: times }, () => reminder.take(lookup)).flat();

  it('只提醒主 agent 自己雇的 coworker；task 与失败的 spawn 不登记', () => {
    const reminder = new CoworkerIdleReminder(2);
    reminder.observe(spawn('task'), {
      ok: true,
      value: { agentId: 't1', runId: 'r1', mode: 'task', status: 'running' },
    });
    reminder.observe(spawn('coworker'), { ok: false, code: 'mode-disabled', error: 'off' });
    expect(takeTimes(reminder, 5, () => ({ name: 'x', running: false }))).toEqual([]);
  });

  it('闲置超过阈值才提醒，带上队员名和 agentId；正在跑的不算闲置', () => {
    const reminder = new CoworkerIdleReminder(2);
    const child = { name: 'reviewer-1a2b3c4d', running: true };
    const lookup = byRun(new Map([['r1', child]]));
    reminder.observe(spawn('coworker'), receipt('a1', 'r1'));
    expect(takeTimes(reminder, 5, lookup)).toEqual([]);
    child.running = false;
    expect(takeTimes(reminder, 2, lookup)).toEqual([]);
    const [text] = reminder.take(lookup);
    expect(text).toContain('reviewer-1a2b3c4d');
    expect(text).toContain('agentId a1');
    expect(text).toContain('3 tool calls');
    expect(text).toContain('operation=dismiss');
  });

  it('发消息或读结果算使用并重新计数；提醒后又被使用，下次间隔翻倍', () => {
    const reminder = new CoworkerIdleReminder(2);
    const child = { name: 'reviewer-1a2b3c4d', running: false };
    const lookup = byRun(new Map([['r1', child]]));
    reminder.observe(spawn('coworker'), receipt('a1', 'r1'));
    takeTimes(reminder, 2, lookup);
    reminder.observe({ operation: 'report', runId: 'r1' }, { ok: true, value: {} });
    expect(takeTimes(reminder, 2, lookup)).toEqual([]);
    expect(reminder.take(lookup)).toHaveLength(1);
    reminder.observe(
      { operation: 'message', to: 'a1', text: 'next' },
      { ok: true, value: { agentId: 'a1', runId: 'r2', delivery: 'next', status: 'queued' } }
    );
    reminder.observe(
      { operation: 'wait', runIds: ['r2'], until: 'all' },
      { ok: true, value: { runs: [], timedOut: false, interrupted: false } }
    );
    expect(takeTimes(reminder, 6, lookup)).toEqual([]);
    expect(reminder.take(lookup)).toHaveLength(1);
  });

  it('解雇或子会话已不在后不再提醒；尚未对上子会话时先保留登记', () => {
    const reminder = new CoworkerIdleReminder(1);
    const children = new Map<string, Child>([
      ['r1', { name: 'a', running: false }],
      ['r2', { name: 'b', running: false }],
    ]);
    const lookup = byRun(children);
    reminder.observe(spawn('coworker'), receipt('a1', 'r1'));
    reminder.observe(spawn('coworker'), receipt('a2', 'r2'));
    reminder.observe(spawn('coworker'), receipt('a3', 'r3'));
    reminder.observe({ operation: 'dismiss', agentId: 'a1' }, { ok: true, value: {} });
    reminder.take(lookup);
    children.delete('r2');
    expect(takeTimes(reminder, 3, lookup)).toEqual([]);
    children.set('r3', { name: 'c', running: false });
    const texts = takeTimes(reminder, 2, lookup);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('agentId a3');
    expect(texts[0]).not.toMatch(/agentId a[12]/);
  });
});

describe('子代理模型选型描述', () => {
  const models = [
    { name: 'Max/claude-opus-5', config: model, description: '只读调研、大量读代码用这个' },
    { name: 'OpenAI/gpt-6', config: model, description: '   ' },
    { name: 'xAI/grok-4', config: model, description: '代码评审、架构设计用这个' },
    { name: 'Plain/no-note', config: model },
  ];

  it('model 参数说明和 promptGuidelines 带上有描述的模型，跳过空白描述', () => {
    const tool = createUnifiedSubagentTool({ agentTypes: [], models, invoke: vi.fn() });
    const expected =
      'Max/claude-opus-5: 只读调研、大量读代码用这个; xAI/grok-4: 代码评审、架构设计用这个';
    const schema = tool.parameters as {
      properties: { model: { description: string; enum: string[] } };
    };
    expect(schema.properties.model.enum).toEqual(models.map((entry) => entry.name));
    expect(schema.properties.model.description).toContain(expected);
    expect(schema.properties.model.description).not.toContain('Plain/no-note');
    expect(schema.properties.model.description).not.toContain('OpenAI/gpt-6:');
    const guidelines = (tool.promptGuidelines ?? []).join('\n');
    expect(guidelines).toContain(expected);
    const notes = guidelines.split('Short names are rejected. ')[1] ?? '';
    expect(notes).not.toContain('Plain/no-note');
    expect(notes).not.toContain('OpenAI/gpt-6');
  });

  it('agent_type 参数携带 enum 白名单，即使属性描述被 agy 预算裁剪也不会丢失可选子代理名', () => {
    const tool = createUnifiedSubagentTool({
      agentTypes: [
        { name: 'scout', description: 'Read-only recon', systemPrompt: 's', tools: 'readonly' },
        { name: 'worker', description: 'Implementation', systemPrompt: 'w', tools: 'all' },
      ],
      models,
      invoke: vi.fn(),
    });
    const schema = tool.parameters as {
      properties: { agent_type: { description: string; enum: string[] } };
    };
    expect(schema.properties.agent_type.enum).toEqual(['scout', 'worker']);
  });
});
