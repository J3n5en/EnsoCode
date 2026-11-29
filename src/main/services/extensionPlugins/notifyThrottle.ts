/** 同一插件同一 key 在这段时间内只发一次 */
export const NOTIFY_DEDUP_MS = 60_000;
/** 令牌桶：每个插件最多连发 10 条，之后每 6 秒补 1 条 */
export const NOTIFY_BURST = 10;
export const NOTIFY_REFILL_MS = 6_000;
/** 每个插件记住的 key 上限，防止插件用随机 key 撑大内存 */
const MAX_KEYS_PER_PLUGIN = 512;

export type NotifyVerdict = 'sent' | 'deduplicated' | 'rate_limited';

interface PluginNotifyState {
  tokens: number;
  refilledAt: number;
  /** key → 最近一次真正发出的时间 */
  keys: Map<string, number>;
}

/** 插件通知的去重与限流；只有判为 sent 才消耗令牌、记下 key */
export class PluginNotifyThrottle {
  private readonly plugins = new Map<string, PluginNotifyState>();

  constructor(private readonly now: () => number) {}

  admit(pluginId: string, key: string | undefined): NotifyVerdict {
    const now = this.now();
    let state = this.plugins.get(pluginId);
    if (!state) {
      state = { tokens: NOTIFY_BURST, refilledAt: now, keys: new Map() };
      this.plugins.set(pluginId, state);
    }
    for (const [k, at] of state.keys) if (now - at >= NOTIFY_DEDUP_MS) state.keys.delete(k);
    if (key !== undefined && state.keys.has(key)) return 'deduplicated';
    state.tokens = Math.min(
      NOTIFY_BURST,
      state.tokens + Math.max(0, now - state.refilledAt) / NOTIFY_REFILL_MS
    );
    state.refilledAt = now;
    if (state.tokens < 1) return 'rate_limited';
    state.tokens -= 1;
    if (key !== undefined) {
      state.keys.set(key, now);
      if (state.keys.size > MAX_KEYS_PER_PLUGIN) {
        state.keys.delete(state.keys.keys().next().value as string);
      }
    }
    return 'sent';
  }

  forget(pluginId: string): void {
    this.plugins.delete(pluginId);
  }

  /** 判为 sent 却没能送出：退回令牌、忘掉 key，免得同 key 重试被当成重复 */
  refund(pluginId: string, key: string | undefined): void {
    const state = this.plugins.get(pluginId);
    if (!state) return;
    state.tokens = Math.min(NOTIFY_BURST, state.tokens + 1);
    if (key !== undefined) state.keys.delete(key);
  }
}
