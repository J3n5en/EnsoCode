import { describe, expect, it } from 'vitest';
import {
  budgetSizeLabel,
  budgetTone,
  DEFAULT_DIRECT_TOOL_BUDGET,
  declaredToolBytes,
  declaredToolsBytes,
  parseDirectToolBudget,
  planDirectToolBudget,
  suggestsOnDemand,
} from './mcpToolBudget';

const tool = (name: string, padding = 0) => ({
  name,
  description: 'x'.repeat(padding),
  parameters: { type: 'object', properties: {} },
});

const server = (name: string, count: number, padding = 0) => ({
  server: { name },
  tools: Array.from({ length: count }, (_, index) => tool(`${name}_${index}`, padding)),
});

describe('declaredToolBytes', () => {
  it('量的是发出去的 function 条目本身', () => {
    const entry = {
      type: 'function',
      name: 'mcp__gitlab__list_issues',
      description: 'List issues',
      parameters: { type: 'object', properties: {} },
      strict: false,
    };
    expect(declaredToolBytes(tool('mcp__gitlab__list_issues'))).toBeGreaterThan(0);
    expect(
      declaredToolBytes({ name: 'mcp__gitlab__list_issues', description: 'List issues' })
    ).toBe(new TextEncoder().encode(JSON.stringify(entry)).byteLength);
  });

  it('累加即总和，参数体积计入', () => {
    const small = tool('small');
    const large = tool('large', 5_000);
    expect(declaredToolsBytes([small, large])).toBe(
      declaredToolBytes(small) + declaredToolBytes(large)
    );
    expect(declaredToolsBytes([large])).toBeGreaterThan(5_000);
  });
});

describe('parseDirectToolBudget', () => {
  it('只写条数时字节沿用默认', () => {
    expect(parseDirectToolBudget('96')).toEqual({
      maxTools: 96,
      maxBytes: DEFAULT_DIRECT_TOOL_BUDGET.maxBytes,
    });
  });

  it('条数/字节都写时两个维度都换', () => {
    expect(parseDirectToolBudget('120/100000')).toEqual({ maxTools: 120, maxBytes: 100_000 });
  });

  it('坏值整条回退默认，不做部分采信', () => {
    for (const value of [undefined, '', '   ', 'abc', '0', '-1', '12.5', '60/abc', '60/0']) {
      expect(parseDirectToolBudget(value)).toEqual(DEFAULT_DIRECT_TOOL_BUDGET);
    }
  });
});

describe('planDirectToolBudget', () => {
  it('进预算时一台都不降', () => {
    const plan = planDirectToolBudget({
      baselineTools: [tool('read'), tool('bash')],
      servers: [server('gitlab', 10), server('small', 2)],
      budget: { maxTools: 128, maxBytes: 150_000 },
    });
    expect(plan.demoted).toEqual([]);
    expect(plan.before).toEqual(plan.after);
    expect(plan.before).toEqual({
      tools: 14,
      bytes: declaredToolsBytes([
        tool('read'),
        tool('bash'),
        ...server('gitlab', 10).tools,
        ...server('small', 2).tools,
      ]),
    });
  });

  it('条数超预算时整台降级，体积大的先走，降到进预算为止', () => {
    const plan = planDirectToolBudget({
      baselineTools: [tool('read')],
      servers: [server('huge', 100), server('medium', 40), server('small', 3)],
      budget: { maxTools: 30, maxBytes: 10_000_000 },
    });
    expect(plan.demoted.map((entry) => entry.server.name)).toEqual(['huge', 'medium']);
    expect(plan.keep.map((entry) => entry.server.name)).toEqual(['small']);
    expect(plan.after.tools).toBe(4);
  });

  it('字节超预算同样触发降级', () => {
    const plan = planDirectToolBudget({
      baselineTools: [tool('read')],
      servers: [server('fat', 5, 4_000), server('thin', 5)],
      budget: { maxTools: 1_000, maxBytes: 10_000 },
    });
    expect(plan.demoted.map((entry) => entry.server.name)).toEqual(['fat']);
    expect(plan.keep.map((entry) => entry.server.name)).toEqual(['thin']);
    expect(plan.after.bytes).toBeLessThanOrEqual(10_000);
  });

  it('内置工具自己就超预算时 MCP 全部降级，不会凭空消失', () => {
    const plan = planDirectToolBudget({
      baselineTools: Array.from({ length: 130 }, (_, index) => tool(`builtin_${index}`)),
      servers: [server('gitlab', 5)],
      budget: { maxTools: 128, maxBytes: 150_000 },
    });
    expect(plan.demoted.map((entry) => entry.server.name)).toEqual(['gitlab']);
    expect(plan.keep).toEqual([]);
    expect(plan.baseline.tools).toBe(130);
  });

  it('同等代价按名字定序，重复装配结果一致', () => {
    const input = {
      baselineTools: [],
      servers: [server('b', 10), server('a', 10)],
      budget: { maxTools: 10, maxBytes: 150_000 },
    };
    expect(planDirectToolBudget(input).demoted.map((entry) => entry.server.name)).toEqual(['a']);
    expect(planDirectToolBudget(input).demoted.map((entry) => entry.server.name)).toEqual(['a']);
  });
});

describe('budgetTone', () => {
  it('80% 起黄、超出转红', () => {
    expect(budgetTone(0, 100)).toBe('ok');
    expect(budgetTone(79, 100)).toBe('ok');
    expect(budgetTone(80, 100)).toBe('warn');
    expect(budgetTone(100, 100)).toBe('warn');
    expect(budgetTone(101, 100)).toBe('over');
  });

  it('没有上限时不报警', () => {
    expect(budgetTone(10, 0)).toBe('ok');
  });
});

describe('suggestsOnDemand', () => {
  it('超过 20 个工具才建议按需加载', () => {
    expect(suggestsOnDemand(undefined)).toBe(false);
    expect(suggestsOnDemand(0)).toBe(false);
    expect(suggestsOnDemand(20)).toBe(false);
    expect(suggestsOnDemand(21)).toBe(true);
  });
});

describe('budgetSizeLabel', () => {
  it('小体积用字节，大体积用 KB', () => {
    expect(budgetSizeLabel(512)).toBe('512 B');
    expect(budgetSizeLabel(2_048)).toBe('2.0 KB');
    expect(budgetSizeLabel(268 * 1024)).toBe('268 KB');
  });
});
