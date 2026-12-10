import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BASE_COOLDOWN_MS,
  DEFAULT_MAX_COOLDOWN_MS,
  ModelHealthTracker,
} from './modelHealth';

const MIN = 60_000;

describe('ModelHealthTracker', () => {
  it('连续故障达到阈值后按指数退避熔断（10m → 20m → 40m → 80m → 2h 上限）', () => {
    let now = 1_000_000;
    const tracker = new ModelHealthTracker({ now: () => now });

    // 第 1 次失败未达默认阈值（2），保持 closed
    const f1 = tracker.recordFailure('openai', 'gpt-5', { reason: 'timeout' });
    expect(f1.state).toBe('closed');
    expect(f1.consecutiveFailures).toBe(1);
    expect(f1.tripCount).toBe(0);

    // 第 2 次连续失败触发第 1 次熔断：10m
    const f2 = tracker.recordFailure('openai', 'gpt-5', { reason: '503' });
    expect(f2.state).toBe('open');
    expect(f2.tripCount).toBe(1);
    expect(f2.openUntil).toBe(now + DEFAULT_BASE_COOLDOWN_MS);
    expect(f2.lastFailureReason).toBe('503');

    // 到期后进入 half-open，再次失败触发指数退避：20m → 40m → 80m → 120m → 120m
    const expectedMinutes = [20, 40, 80, 120, 120];
    let currentOpenUntil = f2.openUntil;
    for (const [idx, mins] of expectedMinutes.entries()) {
      now = currentOpenUntil;
      expect(tracker.getModelStatus('openai', 'gpt-5').state).toBe('half-open');
      const next = tracker.recordFailure('openai', 'gpt-5', { reason: `probe-fail-${idx}` });
      expect(next.state).toBe('open');
      expect(next.tripCount).toBe(idx + 2);
      expect(next.openUntil).toBe(now + mins * MIN);
      currentOpenUntil = next.openUntil;
    }

    expect(currentOpenUntil - now).toBe(DEFAULT_MAX_COOLDOWN_MS);
  });

  it('同一 Provider 下 >=2 个模型同时熔断则标记整 Provider 暂停，自动跳过整 Provider 做跨 Provider failover', () => {
    let now = 10_000;
    const tracker = new ModelHealthTracker({ now: () => now, failureThreshold: 1 });

    // 仅 1 个模型熔断时 Provider 尚未暂停
    tracker.recordFailure('openai', 'gpt-5');
    expect(tracker.isProviderSuspended('openai')).toBe(false);
    expect(tracker.getProviderStatus('openai')).toEqual({
      provider: 'openai',
      suspended: false,
      openModels: ['gpt-5'],
      halfOpenModels: [],
    });

    // 第 2 个模型熔断后整 Provider 暂停
    tracker.recordFailure('openai', 'gpt-5-mini');
    expect(tracker.isProviderSuspended('openai')).toBe(true);
    expect(tracker.getProviderStatus('openai').openModels.sort()).toEqual(['gpt-5', 'gpt-5-mini']);

    // 即使 openai 还有第 3 个未故障模型，Provider 暂停期间也应跳过并 failover 到 anthropic
    const candidates = [
      { provider: 'openai', model: 'gpt-5' },
      { provider: 'openai', model: 'gpt-4.1' },
      { provider: 'anthropic', model: 'claude-sonnet-4' },
    ];
    expect(tracker.isAvailable('openai', 'gpt-4.1')).toBe(false);
    expect(tracker.selectHealthy(candidates)).toEqual({
      candidate: { provider: 'anthropic', model: 'claude-sonnet-4' },
      mode: 'healthy',
    });

    // 冷却到期后模型进入 half-open，open 数降为 0，Provider 解除暂停
    now += DEFAULT_BASE_COOLDOWN_MS;
    expect(tracker.isProviderSuspended('openai')).toBe(false);
    expect(tracker.selectHealthy(candidates)).toEqual({
      candidate: { provider: 'openai', model: 'gpt-4.1' },
      mode: 'healthy',
    });
  });

  it('半开探测只放行单次并发探测，探测成功后彻底清零状态', () => {
    let now = 50_000;
    const tracker = new ModelHealthTracker({ now: () => now, failureThreshold: 1 });
    const candidates = [{ provider: 'anthropic', model: 'claude-opus-4' }];

    tracker.recordFailure('anthropic', 'claude-opus-4');
    expect(tracker.selectHealthy(candidates)).toBeUndefined();

    // 冷却结束进入 half-open
    now += DEFAULT_BASE_COOLDOWN_MS;
    const probe = tracker.selectHealthy(candidates);
    expect(probe).toEqual({
      candidate: candidates[0],
      mode: 'half-open-probe',
    });
    expect(tracker.getModelStatus('anthropic', 'claude-opus-4').probeInFlight).toBe(true);

    // 探测在途时不会重复放行第二个探测请求
    expect(tracker.selectHealthy(candidates)).toBeUndefined();

    // 取消未发出的探测后可再次领取
    tracker.cancelHalfOpenProbe('anthropic', 'claude-opus-4');
    expect(tracker.selectHealthy(candidates)?.mode).toBe('half-open-probe');

    // 探测成功后恢复为 closed，连续失败和 tripCount 清零
    const recovered = tracker.recordSuccess('anthropic', 'claude-opus-4');
    expect(recovered).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4',
      state: 'closed',
      consecutiveFailures: 0,
      tripCount: 0,
      openUntil: 0,
      probeInFlight: false,
    });
    expect(tracker.selectHealthy(candidates)?.mode).toBe('healthy');
  });

  it('关闭 allowHalfOpenProbe 时不选择半开模型；snapshot 与 reset 行为准确', () => {
    let now = 1000;
    const tracker = new ModelHealthTracker({ now: () => now, failureThreshold: 1 });
    const candidates = [{ provider: 'google', model: 'gemini-2.5-pro' }];

    tracker.recordFailure('google', 'gemini-2.5-pro');
    now += DEFAULT_BASE_COOLDOWN_MS;
    expect(tracker.selectHealthy(candidates, { allowHalfOpenProbe: false })).toBeUndefined();

    const snap = tracker.getSnapshot();
    expect(snap.models).toHaveLength(1);
    expect(snap.providers).toEqual([
      {
        provider: 'google',
        suspended: false,
        openModels: [],
        halfOpenModels: ['gemini-2.5-pro'],
      },
    ]);

    tracker.reset('google', 'gemini-2.5-pro');
    expect(tracker.getSnapshot().models).toEqual([]);
  });
});
