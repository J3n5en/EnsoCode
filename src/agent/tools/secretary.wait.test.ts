import type { SecretaryOp } from '@shared/secretary/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type MemoryInvokeRequest, MemoryInvoker } from './memory';
import { createSecretaryTools } from './secretary';

const IDENTITY = { sessionId: 'sec-1', generation: 'gen-1' };
const CTX = {} as never;

type ToolResult = { content: { type: string; text?: string }[]; isError?: boolean };

/** 真实的挂起调用表接在一个不回包的 Main 上：回包时机由测试决定 */
function bridge() {
  const requests: MemoryInvokeRequest<SecretaryOp>[] = [];
  const invoker = new MemoryInvoker<SecretaryOp>(IDENTITY, (request) => requests.push(request), {
    label: 'Secretary tool',
  });
  const tools = createSecretaryTools(invoker);
  const run = (name: SecretaryOp, params: Record<string, unknown>) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`missing tool ${name}`);
    let settled: ToolResult | undefined;
    const promise = (
      tool.execute('call', params as never, undefined, undefined, CTX) as Promise<ToolResult>
    ).then((result) => {
      settled = result;
      return result;
    });
    return { promise, settled: () => settled };
  };
  const answer = (index: number, result: unknown) =>
    invoker.resolve({ requestId: requests[index].requestId, ok: true, result });
  return { requests, run, answer };
}

const textOf = (result: ToolResult | undefined) =>
  result?.content.map((block) => block.text ?? '').join('\n') ?? '';

describe('秘书工具等 Main 回包', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('快操作 10 秒没回包：报等待超时、可能仍在进行，文案不再写 Memory action', async () => {
    const { run } = bridge();
    const call = run('session_list', {});
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await call.promise;
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^still-running: Secretary tool session_list /);
    expect(textOf(result)).not.toContain('Memory action');
    expect(textOf(result)).not.toMatch(/timed out after/);
  });

  it('慢操作过了原来的 10 秒仍在等，Main 回包后照常拿到结果', async () => {
    const { run, answer } = bridge();
    const slow = [
      'cleanup_list',
      'cleanup_apply',
      'github_merge_pr',
      'repo_status',
      'session_stop',
    ];
    const calls = slow.map((op) => run(op as SecretaryOp, {}));
    await vi.advanceTimersByTimeAsync(10_000);
    for (const [index, call] of calls.entries()) {
      expect(call.settled(), slow[index]).toBeUndefined();
      answer(index, { ok: true, op: slow[index] });
    }
    for (const [index, call] of calls.entries()) {
      const result = await call.promise;
      expect(result.isError, slow[index]).toBeFalsy();
      expect(JSON.parse(textOf(result))).toEqual({ ok: true, op: slow[index] });
    }
  });

  it('session_create 慢于原来的 10 秒不报失败，回包后拿到会话', async () => {
    const { run, answer } = bridge();
    const call = run('session_create', { projectId: 'p1', prompt: '修 bug' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(call.settled()).toBeUndefined();
    answer(0, { status: 'created', conversationId: 'c-1' });
    const result = await call.promise;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result))).toEqual({ status: 'created', conversationId: 'c-1' });
  });

  it('建会话的工具等满上限仍没回包：返回 creating 与请求 id，同参重试拿到同一个 id', async () => {
    for (const [op, params] of [
      ['session_create', { projectId: 'p1', prompt: '修 bug', worktree: true }],
      ['todo_item_dispatch', { todoId: 't1' }],
    ] as const) {
      const { run } = bridge();
      const first = run(op, params);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const result = await first.promise;
      expect(result.isError, op).toBeFalsy();
      const body = JSON.parse(textOf(result)) as Record<string, unknown>;
      expect(body.status, op).toBe('creating');
      expect(typeof body.requestId, op).toBe('string');
      expect(textOf(result)).not.toContain('Memory action');

      const retry = run(op, { ...params });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const again = JSON.parse(textOf(await retry.promise)) as Record<string, unknown>;
      expect(again.requestId, op).toBe(body.requestId);
    }
  });
});
