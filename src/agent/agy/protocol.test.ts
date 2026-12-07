import { describe, expect, it } from 'vitest';
import { agyTurnUsage, parseInitialize, parsePermissionRequest } from './protocol';

const init = (version: string, agentCapabilities: Record<string, unknown> = {}) => ({
  agentInfo: { name: 'Antigravity ACP Server', version },
  agentCapabilities,
});

describe('parseInitialize', () => {
  it('takes HTTP MCP from the capability, or from agy 1.5.18 and later without one', () => {
    expect(parseInitialize(init('1.5.18'))?.httpMcp).toBe(true);
    expect(parseInitialize(init('1.6.0'))?.httpMcp).toBe(true);
    expect(parseInitialize(init('1.5.17'))?.httpMcp).toBe(false);
    expect(parseInitialize(init('1.5.17', { mcpCapabilities: { http: true } }))?.httpMcp).toBe(
      true
    );
    expect(parseInitialize(init('1.5.17', { mcpCapabilities: { http: 'yes' } }))?.httpMcp).toBe(
      false
    );
    expect(parseInitialize(init('garbage'))?.httpMcp).toBe(false);
    expect(parseInitialize({ agentInfo: {} })).toBeUndefined();
  });
});

describe('parsePermissionRequest', () => {
  it('keeps the tool name agy puts on the permission tool call', () => {
    const parsed = parsePermissionRequest({
      toolCall: { toolCallId: 'm1', name: 'mcp_enso_todo', title: 'Run mcp_enso_todo' },
      options: [{ optionId: 'allow', kind: 'allow_once' }],
    });
    expect(parsed?.toolCall).toMatchObject({ name: 'mcp_enso_todo', title: 'Run mcp_enso_todo' });
  });
});

describe('agyTurnUsage', () => {
  // 真机一轮（agy 1.5.22，一轮 3 次内部模型调用）：
  // 26799 = 25739 + 179 + 881，各次调用的未缓存输入之和；
  // 50853 = 0 + 25739 + 25114，各次命中的缓存之和；
  // 26459 = 881 + 25114 + 464，最后一次调用的输入 + 缓存 + 输出，也就是 agy 当时的上下文占用
  const context = { used: 26_459, size: 1_048_576 };
  const partiallyCached = {
    stopReason: 'end_turn',
    usage: {
      inputTokens: 26_799,
      outputTokens: 464,
      cachedReadTokens: 50_853,
      cachedWriteTokens: 0,
      thoughtTokens: 0,
      totalTokens: 78_116,
    },
  };

  it('keeps the cache hit agy reports in cacheRead and only the uncached part in input', () => {
    expect(agyTurnUsage(context, [partiallyCached])).toEqual({
      input: 26_799,
      output: 464,
      cacheRead: 50_853,
      cacheWrite: 0,
      totalTokens: 26_459,
      contextTokens: 26_459,
    });
  });

  it('reports a fully cached turn as cacheRead, with no input', () => {
    const fullyCached = {
      usage: { inputTokens: 0, cachedReadTokens: 25_739, cachedWriteTokens: 0, outputTokens: 464 },
    };
    expect(agyTurnUsage({ used: 26_203 }, [fullyCached])).toEqual({
      input: 0,
      output: 464,
      cacheRead: 25_739,
      cacheWrite: 0,
      totalTokens: 26_203,
      contextTokens: 26_203,
    });
  });

  it('reports a turn without cache hits as input only', () => {
    const uncached = {
      usage: { inputTokens: 25_739, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 120 },
    };
    expect(agyTurnUsage({ used: 25_859 }, [uncached])).toEqual({
      input: 25_739,
      output: 120,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 25_859,
      contextTokens: 25_859,
    });
  });

  it('sums every prompt of the turn (a steer adds one)', () => {
    const early = { stopReason: 'end_turn' };
    const first = {
      usage: { inputTokens: 1_000, cachedReadTokens: 0, cachedWriteTokens: 20, outputTokens: 3 },
    };
    const second = {
      usage: { inputTokens: 200, cachedReadTokens: 900, cachedWriteTokens: 0, outputTokens: 4 },
    };
    expect(agyTurnUsage({ used: 4_000 }, [early, first, second, undefined])).toEqual({
      input: 1_200,
      output: 7,
      cacheRead: 900,
      cacheWrite: 20,
      totalTokens: 4_000,
      contextTokens: 4_000,
    });
  });

  it('reports nothing without a usage_update, or when agy says the context is empty', () => {
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    expect(agyTurnUsage(undefined, [partiallyCached])).toEqual(zero);
    expect(agyTurnUsage({ used: 0, size: 1_048_576 }, [partiallyCached])).toEqual(zero);
    expect(agyTurnUsage(undefined, [])).toEqual(zero);
  });
});
