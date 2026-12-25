import { describe, expect, it } from 'vitest';
import {
  applyWireEstimate,
  CompactGate,
  calibrateWireRatio,
  computeCompactionThreshold,
  createCompactGateState,
  evaluateCompactionGate,
  MAX_COMPACTION_OUTPUT_RESERVE,
  modelFamilyOf,
  recordCompactionOutcome,
} from './compactGate';

describe('computeCompactionThreshold', () => {
  it('按 min(window * ratio, window - min(outputReserve, 32k)) 计算阈值并封顶 32k 输出预留', () => {
    expect(MAX_COMPACTION_OUTPUT_RESERVE).toBe(32_768);
    // 200k 窗口、ratio 0.85、输出预留 64k（封顶 32_768）：min(170_000, 167_232) = 167_232
    expect(computeCompactionThreshold(200_000, 0.85, 64_000)).toBe(167_232);
    // 1M 超大窗口：比例项 850_000 < 1_000_000 - 32_768
    expect(computeCompactionThreshold(1_000_000, 0.85, 32_768)).toBe(850_000);
    // 64k 小窗口、16k 预留：min(54_400, 47_616) = 47_616
    expect(computeCompactionThreshold(64_000, 0.85, 16_384)).toBe(47_616);
    expect(computeCompactionThreshold(0, 0.85, 16_384)).toBe(0);
  });
});

describe('wireToEstimateRatio 校准与跨模型家族重置', () => {
  it('按 measured / estimated 校准估算倍率，EMA 平滑后续样本并钳位异常值', () => {
    let state = createCompactGateState({ provider: 'anthropic', id: 'claude-sonnet-4' });
    expect(state.wireToEstimateRatio).toBe(1);

    // 首样本：measured=1500, estimated=1000 -> ratio=1.5
    state = calibrateWireRatio(state, 1500, 1000);
    expect(state.wireToEstimateRatio).toBeCloseTo(1.5, 5);
    expect(state.calibrationSamples).toBe(1);
    expect(applyWireEstimate(10_000, state.wireToEstimateRatio)).toBe(15_000);

    // 第二样本：measured=2000, estimated=1000 -> sample=2.0，EMA(alpha=0.35)=0.35*2.0+0.65*1.5=1.675
    state = calibrateWireRatio(state, 2000, 1000);
    expect(state.wireToEstimateRatio).toBeCloseTo(1.675, 5);

    // 极小样本 (<200) 忽略，避免噪音
    const ignored = calibrateWireRatio(state, 500, 50);
    expect(ignored.calibrationSamples).toBe(2);
    expect(ignored.wireToEstimateRatio).toBeCloseTo(1.675, 5);

    // 极端离群样本被钳位到 [0.5, 3.0]
    const outlier = calibrateWireRatio(createCompactGateState(), 100_000, 1000);
    expect(outlier.wireToEstimateRatio).toBe(3.0);
  });

  it('同家族切型号保留校准，跨家族切换重置 wireToEstimateRatio 与挂起态', () => {
    expect(modelFamilyOf({ provider: 'anthropic', id: 'claude-sonnet-4' })).toBe('claude');
    expect(modelFamilyOf({ provider: 'anthropic', id: 'claude-opus-4' })).toBe('claude');
    expect(modelFamilyOf({ provider: 'openai', id: 'gpt-5.4' })).toBe('gpt');
    expect(modelFamilyOf({ provider: 'google', id: 'gemini-2.5-pro' })).toBe('gemini');

    const gate = new CompactGate({}, { provider: 'anthropic', id: 'claude-sonnet-4' });
    gate.observeUsage(1800, 1000, { provider: 'anthropic', id: 'claude-sonnet-4' });
    expect(gate.snapshot().wireToEstimateRatio).toBeCloseTo(1.8, 5);

    // 同家族切换：不重置
    expect(gate.onModelChange({ provider: 'anthropic', id: 'claude-opus-4' })).toBe(false);
    expect(gate.snapshot().wireToEstimateRatio).toBeCloseTo(1.8, 5);

    // 跨家族切换（claude -> gpt）：重置比率与状态机
    gate.recordOutcome({ succeeded: false, tokensBefore: 170_000, threshold: 167_232 });
    expect(gate.snapshot().phase).toBe('suspended');

    const decision = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 100_000,
      model: { provider: 'openai', id: 'gpt-5.4' },
    });
    expect(decision.modelFamilyReset).toBe(true);
    expect(decision.wireToEstimateRatio).toBe(1);
    expect(decision.phase).toBe('idle');
    expect(decision.allow).toBe(false);
  });
});

describe('anti-thrash 状态机 (idle -> verify -> suspended)', () => {
  const model = { provider: 'anthropic', id: 'claude-sonnet-4' };

  it('近阈值稳态会话经 verify -> suspended 迟滞，避免每轮重复压缩', () => {
    const gate = new CompactGate({ thresholdRatio: 0.85, outputReserve: 64_000 }, model);
    // threshold = min(200_000 * 0.85, 200_000 - 32_768) = 167_232

    // Turn 1：首次触线，放行压缩
    const d1 = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 168_000,
      model,
    });
    expect(d1.allow).toBe(true);
    expect(d1.reason).toBe('threshold_reached');
    expect(d1.threshold).toBe(167_232);

    // 压缩结束：勉强降到 152_000（仍在健康水位 167_232*0.9=150_508 之上，但削减接近 10%）-> 进入 verify
    gate.recordOutcome({
      succeeded: true,
      tokensBefore: 170_000,
      tokensAfter: 152_000,
      threshold: d1.threshold,
    });
    expect(gate.snapshot().phase).toBe('verify');

    // Turn 2：刚压完立刻又反弹回阈值之上 -> verify -> suspended，阻止连续抖动
    const d2 = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 168_500,
      model,
    });
    expect(d2.allow).toBe(false);
    expect(d2.phase).toBe('suspended');
    expect(d2.reason).toBe('thrash_suspended');

    // Turn 3~7：稳态停留在近阈值区间，持续抑制，不再每轮触发压缩
    for (const tokens of [169_000, 170_000, 171_000, 172_000, 173_000]) {
      const dn = gate.evaluate({
        reason: 'threshold',
        contextWindow: 200_000,
        estimatedTokens: tokens,
        model,
      });
      expect(dn.allow).toBe(false);
      expect(dn.phase).toBe('suspended');
      expect(dn.reason).toBe('thrash_suspended');
    }

    // manual 与 overflow 在 suspended 下仍永远放行
    expect(
      gate.evaluate({
        reason: 'manual',
        contextWindow: 200_000,
        estimatedTokens: 173_000,
        model,
      }).allow
    ).toBe(true);
    expect(
      gate.evaluate({
        reason: 'overflow',
        contextWindow: 200_000,
        estimatedTokens: 199_000,
        model,
      }).allow
    ).toBe(true);
  });

  it('有效压缩显著回落后从 verify 恢复 idle，后续再触线可正常压缩', () => {
    let state = createCompactGateState(model);
    const d1 = evaluateCompactionGate(state, {
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 175_000,
      model,
    });
    expect(d1.allow).toBe(true);
    state = recordCompactionOutcome(d1.nextState, {
      succeeded: true,
      tokensBefore: 175_000,
      tokensAfter: 80_000,
      threshold: d1.threshold,
    });
    expect(state.phase).toBe('verify');

    // 下一轮水位 85_000 远低于健康水位 -> verify -> idle
    const d2 = evaluateCompactionGate(state, {
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 85_000,
      model,
    });
    expect(d2.allow).toBe(false);
    expect(d2.phase).toBe('idle');

    // 多轮后再次触线 -> 正常放行
    const d3 = evaluateCompactionGate(d2.nextState, {
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 175_000,
      model,
    });
    expect(d3.allow).toBe(true);
    expect(d3.reason).toBe('threshold_reached');
  });

  it('压后削减不足 10% 且高于健康水位，或压缩失败时直接进入 suspended', () => {
    const base = createCompactGateState(model);
    const ineffective = recordCompactionOutcome(base, {
      succeeded: true,
      tokensBefore: 170_000,
      tokensAfter: 162_000,
      threshold: 167_232,
    });
    expect(ineffective.phase).toBe('suspended');

    const failed = recordCompactionOutcome(base, {
      succeeded: false,
      tokensBefore: 170_000,
      threshold: 167_232,
    });
    expect(failed.phase).toBe('suspended');
  });

  it('suspended 状态下若上下文显著回落则恢复 idle，若冷却后大幅增长则放行一次探测重试', () => {
    const gate = new CompactGate(
      {
        thresholdRatio: 0.85,
        outputReserve: 32_768,
        minSuspendedTurns: 2,
        suspendEscapeGrowthRatio: 0.1,
      },
      model
    );
    gate.recordOutcome({
      succeeded: false,
      tokensBefore: 168_000,
      threshold: 167_232,
    });
    expect(gate.snapshot().phase).toBe('suspended');

    // 未满冷却轮数即使增长也不放行
    const cool1 = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 190_000,
      model,
    });
    expect(cool1.allow).toBe(false);

    // 满冷却轮数且较挂起基线增长 >= 10% 阈值 -> 放行一次 escape_retry 进入 verify
    const probe = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 190_000,
      model,
    });
    expect(probe.allow).toBe(true);
    expect(probe.reason).toBe('escape_retry');
    expect(probe.phase).toBe('verify');

    // 若上下文大幅回落到健康水位以下 -> 恢复 idle
    gate.recordOutcome({ succeeded: false, tokensBefore: 190_000, threshold: 167_232 });
    const dropped = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 100_000,
      model,
    });
    expect(dropped.allow).toBe(false);
    expect(dropped.phase).toBe('idle');
  });

  it('挂起后换到同家族但窗口更小的模型，立即放行，不沿用旧窗口的结论', () => {
    const gate = new CompactGate({}, model);
    gate.recordOutcome({
      succeeded: true,
      tokensBefore: 860_000,
      tokensAfter: 840_000,
      threshold: 850_000,
    });
    expect(gate.snapshot().phase).toBe('suspended');
    const decision = gate.evaluate({
      reason: 'threshold',
      contextWindow: 200_000,
      estimatedTokens: 190_000,
      model: { provider: 'anthropic', id: 'claude-haiku-4' },
    });
    expect(decision.allow).toBe(true);
  });
});
