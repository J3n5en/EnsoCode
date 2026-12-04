import { describe, expect, it, vi } from 'vitest';
import { memoryCache } from './cache';
import { buildReplayContext } from './context';
import { type InvokeOptions, runSample } from './invoker';
import { fakeCall, fakeTurn, toolStep } from './testing';
import type { CompleteFn, CompleteResponse, ReplayAssistantPart } from './types';

function reply(content: ReplayAssistantPart[], cost = 0.01): CompleteResponse {
  return {
    message: { content },
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost },
    model: 'fake/model',
    latencyMs: 50,
  };
}

function scripted(replies: CompleteResponse[]) {
  const queue = [...replies];
  return vi.fn<CompleteFn>(async () => {
    const next = queue.shift();
    if (!next) throw new Error('script exhausted');
    return next;
  });
}

const tools = [{ name: 'session_read', description: 'd', parameters: {} }];

function input(turn = fakeTurn()) {
  return {
    turn,
    history: [],
    context: buildReplayContext({ system: 'sys', tools, brief: null, history: [], turn }),
    split: 'dev' as const,
    kind: 'goal-complete',
  };
}

function options(complete: CompleteFn, extra: Partial<InvokeOptions> = {}): InvokeOptions {
  return {
    complete,
    cache: memoryCache(),
    model: 'fake/model',
    runId: 'r1',
    softCapUsd: 28,
    ...extra,
  };
}

const call = (name: string, args: Record<string, unknown> = {}): ReplayAssistantPart => ({
  type: 'toolCall',
  id: `id-${name}`,
  name,
  arguments: args,
});

describe('回放调用', () => {
  it('只读工具命中录制后继续，最终文字记为 speak，结果回传给模型', async () => {
    const turn = fakeTurn({
      steps: [toolStep(fakeCall('session_read', { id: 'a' }, 'RECORDED'))],
    });
    const complete = scripted([
      reply([call('session_read', { id: 'a' })]),
      reply([{ type: 'text', text: '会话 A 完成了' }]),
    ]);
    const result = await runSample(input(turn), options(complete));
    expect(result.decision).toBe('speak');
    expect(result.finalText).toBe('会话 A 完成了');
    expect(result.deviations).toBe(0);
    expect(result.tools).toEqual([{ name: 'session_read', args: { id: 'a' }, source: 'exact' }]);
    const second = complete.mock.calls[1]?.[0];
    const last = second?.messages[second.messages.length - 1];
    expect(last).toMatchObject({ role: 'toolResult', content: [{ text: 'RECORDED' }] });
    expect(result.costUsd).toBeCloseTo(0.02);
  });

  it('silence_turn 记为 silent 并立即停止', async () => {
    const complete = scripted([reply([call('silence_turn')])]);
    const result = await runSample(input(), options(complete));
    expect(result.decision).toBe('silent');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('副作用工具只打桩不执行：回 ok 形状、计桩调用；默认继续直到最终文字', async () => {
    const complete = scripted([
      reply([call('session_send', { sessionId: 's', message: 'go' })]),
      reply([{ type: 'text', text: '已派发' }]),
    ]);
    const result = await runSample(input(), options(complete));
    expect(result.stubCalls).toBe(1);
    expect(result.tools[0]).toMatchObject({ name: 'session_send', source: 'stub' });
    const stub = complete.mock.calls[1]?.[0].messages.at(-1);
    expect(stub).toMatchObject({ role: 'toolResult', isError: false });
    expect(JSON.parse((stub as { content: { text: string }[] }).content[0]?.text ?? '')).toEqual({
      ok: true,
      stubbed: true,
      tool: 'session_send',
    });
    expect(result.decision).toBe('speak');
  });

  it('stopOnEffect 时第一次副作用调用即以 act 结束', async () => {
    const complete = scripted([reply([call('todo_item_add', { text: 't' })])]);
    const result = await runSample(input(), options(complete, { stopOnEffect: true }));
    expect(result.decision).toBe('act');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('副作用后没有文字收尾记为 act；什么都没做记为 none', async () => {
    const acted = await runSample(
      input(),
      options(scripted([reply([call('todo_item_add')]), reply([])]))
    );
    expect(acted.decision).toBe('act');
    const idle = await runSample(input(), options(scripted([reply([])])));
    expect(idle.decision).toBe('none');
  });

  it('未命中录制的只读调用计偏离', async () => {
    const complete = scripted([
      reply([call('session_read', { id: 'other' })]),
      reply([{ type: 'text', text: 'ok' }]),
    ]);
    const result = await runSample(input(), options(complete));
    expect(result.deviations).toBe(1);
    expect(result.tools[0]?.source).toBe('missing');
  });

  it('重跑命中缓存：不再调用模型，实际花费为 0，usage 成本照常计入', async () => {
    const cache = memoryCache();
    const first = scripted([
      reply([call('session_read', { id: 'a' })]),
      reply([{ type: 'text', text: 'done' }]),
    ]);
    const turn = fakeTurn({
      steps: [toolStep(fakeCall('session_read', { id: 'a' }, 'R'))],
    });
    const a = await runSample(input(turn), options(first, { cache }));
    expect(first).toHaveBeenCalledTimes(2);
    expect(cache.entries.size).toBe(2);
    const second = scripted([]);
    const b = await runSample(input(turn), options(second, { cache }));
    expect(second).not.toHaveBeenCalled();
    expect(b.decision).toBe(a.decision);
    expect(b.cacheHits).toBe(2);
    expect(b.costUsd).toBe(0);
    expect(b.usageCostUsd).toBeCloseTo(a.usageCostUsd);
  });

  it('换模型或提示变化不命中缓存', async () => {
    const cache = memoryCache();
    await runSample(input(), options(scripted([reply([call('silence_turn')])]), { cache }));
    const other = scripted([reply([call('silence_turn')])]);
    await runSample(input(), options(other, { cache, model: 'other/model' }));
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('步数上限：一直调只读工具时停在上限并标记', async () => {
    const complete = vi.fn<CompleteFn>(async () => reply([call('session_read', { id: 'loop' })]));
    const result = await runSample(input(), options(complete, { maxModelCalls: 3 }));
    expect(complete).toHaveBeenCalledTimes(3);
    expect(result.stepCapHit).toBe(true);
    expect(result.decision).toBe('none');
  });

  it('普通模型错误记在样本上；预算耗尽向上抛出', async () => {
    const failing = vi.fn<CompleteFn>(async () => {
      throw new Error('boom');
    });
    const result = await runSample(input(), options(failing));
    expect(result.error).toBe('boom');
    const budget = Object.assign(new Error('over'), { name: 'BudgetExceeded' });
    await expect(
      runSample(
        input(),
        options(
          vi.fn<CompleteFn>(async () => {
            throw budget;
          })
        )
      )
    ).rejects.toBe(budget);
  });
});
