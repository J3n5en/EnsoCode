export const DEFAULT_BASE_COOLDOWN_MS = 10 * 60_000; // 10 minutes
export const DEFAULT_MAX_COOLDOWN_MS = 120 * 60_000; // 2 hours
export const DEFAULT_FAILURE_THRESHOLD = 2;
export const DEFAULT_PROVIDER_SUSPENSION_THRESHOLD = 2;

export type ModelCircuitState = 'closed' | 'open' | 'half-open';

export interface ModelCandidate {
  provider: string;
  model: string;
}

export interface ModelHealthOptions {
  now?: () => number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  failureThreshold?: number;
  providerSuspensionThreshold?: number;
}

export interface ModelHealthStatus {
  provider: string;
  model: string;
  state: ModelCircuitState;
  consecutiveFailures: number;
  tripCount: number;
  openUntil: number;
  probeInFlight: boolean;
  lastFailureReason?: string;
}

export interface ProviderHealthStatus {
  provider: string;
  suspended: boolean;
  openModels: string[];
  halfOpenModels: string[];
}

export interface ModelFailoverSelection<T extends ModelCandidate = ModelCandidate> {
  candidate: T;
  mode: 'healthy' | 'half-open-probe';
}

interface ModelEntry {
  provider: string;
  model: string;
  consecutiveFailures: number;
  tripCount: number;
  openUntil: number;
  probeInFlight: boolean;
  lastFailureReason?: string;
}

function modelKey(provider: string, model: string): string {
  return `${provider}\u0000${model}`;
}

/**
 * 跨 Provider 模型级健康熔断器：
 * - 模型连续故障达到阈值后按指数退避熔断（默认 10m → 20m → 40m → 80m → 2h）
 * - 同一 Provider 下同时熔断的模型数 >= 2 时标记整 Provider 暂停
 * - 熔断到期后进入 half-open，允许单次探测；探测成功立即恢复，失败继续指数退避
 */
export class ModelHealthTracker {
  private readonly now: () => number;
  private readonly baseCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly failureThreshold: number;
  private readonly providerSuspensionThreshold: number;
  private readonly entries = new Map<string, ModelEntry>();

  constructor(options: ModelHealthOptions = {}) {
    this.now = options.now ?? Date.now;
    this.baseCooldownMs = Math.max(1, options.baseCooldownMs ?? DEFAULT_BASE_COOLDOWN_MS);
    this.maxCooldownMs = Math.max(
      this.baseCooldownMs,
      options.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS
    );
    this.failureThreshold = Math.max(
      1,
      Math.trunc(options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD)
    );
    this.providerSuspensionThreshold = Math.max(
      1,
      Math.trunc(options.providerSuspensionThreshold ?? DEFAULT_PROVIDER_SUSPENSION_THRESHOLD)
    );
  }

  private getState(entry: ModelEntry | undefined, now: number): ModelCircuitState {
    if (!entry || entry.openUntil === 0) return 'closed';
    return now < entry.openUntil ? 'open' : 'half-open';
  }

  private computeCooldownMs(tripCount: number): number {
    const exponent = Math.max(0, tripCount - 1);
    const scaled = this.baseCooldownMs * 2 ** exponent;
    return Math.min(this.maxCooldownMs, scaled);
  }

  getModelStatus(provider: string, model: string): ModelHealthStatus {
    const now = this.now();
    const entry = this.entries.get(modelKey(provider, model));
    if (!entry) {
      return {
        provider,
        model,
        state: 'closed',
        consecutiveFailures: 0,
        tripCount: 0,
        openUntil: 0,
        probeInFlight: false,
      };
    }
    const state = this.getState(entry, now);
    return {
      provider: entry.provider,
      model: entry.model,
      state,
      consecutiveFailures: entry.consecutiveFailures,
      tripCount: entry.tripCount,
      openUntil: state === 'open' ? entry.openUntil : 0,
      probeInFlight: state === 'half-open' ? entry.probeInFlight : false,
      ...(entry.lastFailureReason !== undefined
        ? { lastFailureReason: entry.lastFailureReason }
        : {}),
    };
  }

  getProviderStatus(provider: string): ProviderHealthStatus {
    const now = this.now();
    const openModels: string[] = [];
    const halfOpenModels: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.provider !== provider) continue;
      const state = this.getState(entry, now);
      if (state === 'open') openModels.push(entry.model);
      else if (state === 'half-open') halfOpenModels.push(entry.model);
    }
    return {
      provider,
      suspended: openModels.length >= this.providerSuspensionThreshold,
      openModels,
      halfOpenModels,
    };
  }

  isProviderSuspended(provider: string): boolean {
    return this.getProviderStatus(provider).suspended;
  }

  /** 判断某模型当前是否可用于请求（healthy 或可探测的 half-open，且所属 Provider 未暂停） */
  isAvailable(
    provider: string,
    model: string,
    options?: { allowHalfOpenProbe?: boolean }
  ): boolean {
    if (this.isProviderSuspended(provider)) return false;
    const status = this.getModelStatus(provider, model);
    if (status.state === 'closed') return true;
    if (status.state === 'half-open' && options?.allowHalfOpenProbe !== false) {
      return !status.probeInFlight;
    }
    return false;
  }

  recordSuccess(provider: string, model: string): ModelHealthStatus {
    const key = modelKey(provider, model);
    this.entries.delete(key);
    return this.getModelStatus(provider, model);
  }

  recordFailure(
    provider: string,
    model: string,
    options?: { reason?: string; retryAfterMs?: number }
  ): ModelHealthStatus {
    const now = this.now();
    const key = modelKey(provider, model);
    const existing = this.entries.get(key);
    const prevState = this.getState(existing, now);

    const entry: ModelEntry = existing ?? {
      provider,
      model,
      consecutiveFailures: 0,
      tripCount: 0,
      openUntil: 0,
      probeInFlight: false,
    };

    entry.consecutiveFailures += 1;
    entry.probeInFlight = false;
    if (options?.reason !== undefined) entry.lastFailureReason = options.reason;

    const shouldTrip =
      prevState === 'half-open' ||
      prevState === 'open' ||
      entry.consecutiveFailures >= this.failureThreshold;

    if (shouldTrip) {
      entry.tripCount += 1;
      const backoffMs = this.computeCooldownMs(entry.tripCount);
      const retryAfterMs =
        options?.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)
          ? Math.max(0, options.retryAfterMs)
          : 0;
      const cooldownMs = Math.min(this.maxCooldownMs, Math.max(backoffMs, retryAfterMs));
      entry.openUntil = Math.max(entry.openUntil, now + cooldownMs);
    }

    this.entries.set(key, entry);
    return this.getModelStatus(provider, model);
  }

  /**
   * 自动挑选健康备选：
   * 1. 优先选择所属 Provider 未暂停且处于 closed 状态的第一个候选模型
   * 2. 若无健康模型且允许半开探测，则选择第一个处于 half-open 且无在途探测的候选模型并标记 probeInFlight
   */
  selectHealthy<T extends ModelCandidate>(
    candidates: readonly T[],
    options?: { allowHalfOpenProbe?: boolean }
  ): ModelFailoverSelection<T> | undefined {
    const now = this.now();
    const suspendedProviders = new Map<string, boolean>();
    const isSuspended = (provider: string): boolean => {
      let cached = suspendedProviders.get(provider);
      if (cached === undefined) {
        cached = this.isProviderSuspended(provider);
        suspendedProviders.set(provider, cached);
      }
      return cached;
    };

    for (const candidate of candidates) {
      if (isSuspended(candidate.provider)) continue;
      const entry = this.entries.get(modelKey(candidate.provider, candidate.model));
      if (this.getState(entry, now) === 'closed') {
        return { candidate, mode: 'healthy' };
      }
    }

    if (options?.allowHalfOpenProbe === false) return undefined;

    for (const candidate of candidates) {
      if (isSuspended(candidate.provider)) continue;
      const entry = this.entries.get(modelKey(candidate.provider, candidate.model));
      if (entry && this.getState(entry, now) === 'half-open' && !entry.probeInFlight) {
        entry.probeInFlight = true;
        return { candidate, mode: 'half-open-probe' };
      }
    }

    return undefined;
  }

  /** 取消一次已领取但未发出的半开探测，允许后续请求继续探测 */
  cancelHalfOpenProbe(provider: string, model: string): void {
    const entry = this.entries.get(modelKey(provider, model));
    if (entry) entry.probeInFlight = false;
  }

  reset(provider?: string, model?: string): void {
    if (provider === undefined) {
      this.entries.clear();
      return;
    }
    if (model !== undefined) {
      this.entries.delete(modelKey(provider, model));
      return;
    }
    for (const [key, entry] of this.entries) {
      if (entry.provider === provider) this.entries.delete(key);
    }
  }

  getSnapshot(): { models: ModelHealthStatus[]; providers: ProviderHealthStatus[] } {
    const models: ModelHealthStatus[] = [];
    const providerSet = new Set<string>();
    for (const entry of this.entries.values()) {
      providerSet.add(entry.provider);
      models.push(this.getModelStatus(entry.provider, entry.model));
    }
    const providers = [...providerSet].sort().map((provider) => this.getProviderStatus(provider));
    return { models, providers };
  }
}
