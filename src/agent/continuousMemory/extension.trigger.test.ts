import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type ContinuousMemoryTrigger,
  DEFAULT_CONTINUOUS_MEMORY_TRIGGER,
} from '@shared/continuousMemoryTrigger';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createContinuousMemoryFactory } from './extension';
import { takeContinuousMemoryTrigger } from './triggerRecord';

type Handler = (event: unknown, ctx: unknown) => unknown;

let agentDir: string;
let cwd: string;
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'om-trigger-agent-'));
  cwd = mkdtempSync(join(tmpdir(), 'om-trigger-cwd-'));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

function settledHook(trigger: () => ContinuousMemoryTrigger): Handler {
  const handlers = new Map<string, Handler>();
  createContinuousMemoryFactory({ trigger })({
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: () => undefined,
    appendEntry: () => undefined,
  } as never);
  const hook = handlers.get('agent_settled');
  if (!hook) throw new Error('agent_settled hook missing');
  return hook;
}

/** 估算口径是字符数 / 4：一条用户消息凑出指定的估算 token */
function branchOf(estimatedTokens: number) {
  return [
    {
      type: 'message',
      id: 'u1',
      message: { role: 'user', content: 'x'.repeat(estimatedTokens * 4), timestamp: 1 },
    },
  ];
}

function settle(hook: Handler, estimatedTokens: number, contextWindow?: number) {
  const branch = branchOf(estimatedTokens);
  const sessionManager = { getBranch: () => branch };
  const compact = vi.fn();
  hook(
    {},
    {
      cwd,
      hasUI: false,
      sessionManager,
      ...(contextWindow !== undefined ? { model: { id: 'm', contextWindow } } : {}),
      isIdle: () => true,
      compact,
    }
  );
  vi.runAllTimers();
  return { compact, record: takeContinuousMemoryTrigger(sessionManager) };
}

const ratio = (value: number): ContinuousMemoryTrigger => ({
  ...DEFAULT_CONTINUOUS_MEMORY_TRIGGER,
  mode: 'ratio',
  ratio: value,
});
const calibrated = (tokens: number): ContinuousMemoryTrigger => ({
  ...DEFAULT_CONTINUOUS_MEMORY_TRIGGER,
  mode: 'calibrated',
  tokens,
});

describe('continuous memory compaction trigger', () => {
  it('ctx 用 getter 实现时照常触发；compact 同步抛错则撤掉记录', () => {
    const branch = branchOf(500_100);
    const sessionManager = { getBranch: () => branch };
    const compact = vi.fn(() => {
      throw new Error('stale ctx');
    });
    class GetterCtx {
      get cwd() {
        return cwd;
      }
      get hasUI() {
        return false;
      }
      get sessionManager() {
        return sessionManager;
      }
      get model() {
        return { id: 'm', contextWindow: 1_000_000 };
      }
      isIdle() {
        return true;
      }
      get compact() {
        return compact;
      }
    }
    settledHook(() => ratio(0.5))({}, new GetterCtx());
    vi.runAllTimers();
    expect(compact).toHaveBeenCalledTimes(1);
    expect(takeContinuousMemoryTrigger(sessionManager)).toBeUndefined();
  });

  it('1M 窗口按 0.5 比例：估算 82k 不压缩', () => {
    const { compact, record } = settle(
      settledHook(() => ratio(0.5)),
      82_000,
      1_000_000
    );
    expect(compact).not.toHaveBeenCalled();
    expect(record).toBeUndefined();
  });

  it('1M 窗口按 0.5 比例：估算过 50 万才压缩，并记下阈值', () => {
    const { compact, record } = settle(
      settledHook(() => ratio(0.5)),
      500_100,
      1_000_000
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({
      mode: 'ratio',
      threshold: 500_000,
      contextWindow: 1_000_000,
      userConfig: false,
    });
    expect(record?.estimatedTokens).toBeGreaterThanOrEqual(500_000);
  });

  it('200k 窗口固定阈值 81000：估算 81k 压缩', () => {
    const { compact, record } = settle(
      settledHook(() => calibrated(81_000)),
      81_000,
      200_000
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({ mode: 'calibrated', threshold: 81_000 });
  });

  it('窗口未知时比例模式回落固定阈值', () => {
    const trigger = { mode: 'ratio' as const, ratio: 0.9, tokens: 60_000 };
    const { compact, record } = settle(
      settledHook(() => trigger),
      61_000
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(record?.threshold).toBe(60_000);
  });

  it('设置改动在下一轮结束时生效，不用重开会话', () => {
    let current = ratio(0.5);
    const hook = settledHook(() => current);
    expect(settle(hook, 120_000, 200_000).compact).toHaveBeenCalledTimes(1);
    current = ratio(0.9);
    expect(settle(hook, 120_000, 200_000).compact).not.toHaveBeenCalled();
  });

  it('用户在 pi settings 里写过 compactAfterTokens 时以用户的为准', () => {
    writeFileSync(
      join(agentDir, 'settings.json'),
      JSON.stringify({ 'observational-memory': { compactAfterTokens: 200_000 } })
    );
    const hook = settledHook(() => calibrated(81_000));
    expect(settle(hook, 82_000, 1_000_000).compact).not.toHaveBeenCalled();
    const { compact, record } = settle(hook, 200_000, 1_000_000);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({ threshold: 200_000, userConfig: true });
  });

  it('项目 .pi/settings.json 里的比例同样优先', () => {
    mkdirSync(join(cwd, '.pi'));
    writeFileSync(
      join(cwd, '.pi', 'settings.json'),
      JSON.stringify({
        'observational-memory': { compactAfterTokensMode: 'ratio', compactAfterTokensRatio: 0.2 },
      })
    );
    const { compact, record } = settle(
      settledHook(() => ratio(0.5)),
      210_000,
      1_000_000
    );
    expect(compact).toHaveBeenCalledTimes(1);
    expect(record?.threshold).toBe(200_000);
  });
});
