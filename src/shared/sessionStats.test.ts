import { describe, expect, it } from 'vitest';
import { computeStats, lastStepInputSplit, toUsageTotals } from './sessionStats';
import type { ProjectedMessage, TokenUsage } from './types/agent';

const base = {
  turns: 1,
  steps: 1,
  llmMs: 0,
  toolMs: 0,
  inputTokens: 300,
  outputTokens: 10,
  cacheHitPercent: null,
  ttftAvgMs: null,
  tokensPerSecond: null,
  throughput: { samples: [] },
};

describe('toUsageTotals', () => {
  it('只保留状态栏四段所需字段，null 不输出', () => {
    expect(toUsageTotals(base)).toEqual({ inputTokens: 300, outputTokens: 10 });
  });

  it('有采样时带上缓存命中与速度', () => {
    expect(
      toUsageTotals({ ...base, cacheHitPercent: 63, ttftAvgMs: 800, tokensPerSecond: 42.5 })
    ).toEqual({
      inputTokens: 300,
      outputTokens: 10,
      cacheHitPercent: 63,
      ttftAvgMs: 800,
      tokensPerSecond: 42.5,
    });
  });
});

const step = (
  output: number,
  stream: { start?: number; first?: number; end?: number; ttft?: number; duration?: number },
  usage: Partial<TokenUsage> = {}
): ProjectedMessage => ({
  role: 'assistant',
  content: [],
  usage: { input: 0, output, cacheRead: 0, cacheWrite: 0, ...usage },
  ...(stream.ttft !== undefined ? { ttft: stream.ttft } : {}),
  ...(stream.duration !== undefined ? { duration: stream.duration } : {}),
  ...(stream.start !== undefined
    ? {
        timing: {
          stepStartMs: stream.start,
          ...(stream.first !== undefined ? { firstTokenMs: stream.first } : {}),
          ...(stream.end !== undefined ? { completedMs: stream.end } : {}),
        },
      }
    : {}),
});

describe('computeStats 出字速率', () => {
  it('空会话没有速率、没有费用', () => {
    const stats = computeStats([]);
    expect(stats.throughput).toEqual({ samples: [] });
    expect(stats.tokensPerSecond).toBeNull();
    expect(stats).not.toHaveProperty('costUsd');
  });

  it('单步：分母是首 token 到完成，不含首 token 等待', () => {
    // 100 tok / (3000 − 1000)ms = 50，整段墙钟 3000ms 会给出 33.3
    const stats = computeStats([step(100, { start: 0, first: 1000, end: 3000 })]);
    expect(stats.throughput).toEqual({ avg: 50, peak: 50, latest: 50, samples: [50] });
    expect(stats.tokensPerSecond).toBe(50);
  });

  it('平均 = Σ输出 / Σ流式时长，峰值与最近取达标步', () => {
    const stats = computeStats([
      step(100, { start: 0, first: 500, end: 1500 }), // 100 tok/s
      step(300, { start: 2000, first: 2500, end: 8500 }), // 50 tok/s
    ]);
    // 400 / 7s
    expect(stats.throughput).toEqual({ avg: 57.1, peak: 100, latest: 50, samples: [100, 50] });
    expect(stats.tokensPerSecond).toBe(57.1);
  });

  it('输出不足 32 的步计入平均，不进峰值/最近/曲线', () => {
    const stats = computeStats([
      step(64, { start: 0, first: 0, end: 2000 }), // 32 tok/s
      step(10, { start: 3000, first: 3000, end: 3010 }), // 1000 tok/s 的尾部突发
    ]);
    expect(stats.throughput.peak).toBe(32);
    expect(stats.throughput.latest).toBe(32);
    expect(stats.throughput.samples).toEqual([32]);
    // 74 / 2.01s
    expect(stats.throughput.avg).toBe(36.8);
  });

  it('缺首 token 时刻时退回 duration − ttft；两者都没有则不计', () => {
    const fallback = computeStats([step(40, { start: 0, end: 5000, ttft: 1000, duration: 3000 })]);
    expect(fallback.throughput.avg).toBe(20);

    const excluded = computeStats([step(40, { start: 0, end: 5000 })]);
    expect(excluded.throughput).toEqual({ samples: [] });
    // 没有可测流式时长时，平均速率退回整段墙钟：40 / 5s
    expect(excluded.tokensPerSecond).toBe(8);
  });

  it('流式时长不为正的步不计', () => {
    const stats = computeStats([step(40, { start: 0, first: 2000, end: 2000 })]);
    expect(stats.throughput).toEqual({ samples: [] });
  });

  it('曲线只留最近 30 个达标步，峰值仍看全部', () => {
    const messages = [step(9000, { start: 0, first: 0, end: 1000 })]; // 9000 tok/s，滑出曲线
    for (let i = 1; i <= 35; i++) messages.push(step(i * 100, { start: 0, first: 0, end: 1000 }));
    const { throughput } = computeStats(messages);
    expect(throughput.samples).toHaveLength(30);
    expect(throughput.samples[0]).toBe(600);
    expect(throughput.latest).toBe(3500);
    expect(throughput.peak).toBe(9000);
  });
});

describe('computeStats 费用', () => {
  it('没有任何一步带费用时缺省，不给 0', () => {
    const stats = computeStats([step(10, {}), step(20, {})]);
    expect(stats.costUsd).toBeUndefined();
  });

  it('只累加带费用的步', () => {
    const stats = computeStats([
      step(10, {}, { cost: 0.25 }),
      step(20, {}),
      step(30, {}, { cost: 0.5 }),
    ]);
    expect(stats.costUsd).toBe(0.75);
  });
});

describe('lastStepInputSplit', () => {
  it('缓存读算复用，未命中输入与缓存写算新增', () => {
    expect(
      lastStepInputSplit([
        step(1, {}, { input: 1, cacheRead: 9000 }),
        step(1, {}, { input: 30, cacheRead: 920, cacheWrite: 50 }),
      ])
    ).toEqual({ reused: 920, fresh: 80, reusedPercent: 92, freshPercent: 8 });
  });

  it('没有缓存读时全是新增', () => {
    expect(lastStepInputSplit([step(1, {}, { input: 500 })])).toEqual({
      reused: 0,
      fresh: 500,
      reusedPercent: 0,
      freshPercent: 100,
    });
  });

  it('两个百分比四舍五入后合计 100', () => {
    const split = lastStepInputSplit([step(1, {}, { input: 1, cacheRead: 1, cacheWrite: 1 })]);
    expect(split?.reusedPercent).toBe(33);
    expect(split?.freshPercent).toBe(67);
  });

  it('输入全零的步跳过；没有可用步时为 undefined', () => {
    expect(lastStepInputSplit([])).toBeUndefined();
    expect(lastStepInputSplit([step(5, {})])).toBeUndefined();
    expect(
      lastStepInputSplit([step(1, {}, { input: 10, cacheRead: 30 }), step(0, {})])
    ).toMatchObject({ reusedPercent: 75, freshPercent: 25 });
  });
});
