/**
 * 订阅（OAuth）条目的服务商独立代理。
 *
 * API Key 条目在注册自定义 provider 时就套上了代理；订阅条目的 provider 由 pi 侧按
 * auth.json 注册（裸 id 是内置 provider，多账号是 `<id>#n` 克隆），没有注册时机可以挂代理，
 * 所以这里在 worker 内统一维护一张「账号 key → 代理」的表，并在注册点之后用
 * `withProviderProxy` 重新注册一次。
 *
 * 关键约束：
 * - 缺省（表里没有该 key）= 跟随全局代理，provider 保持原样，行为与改动前完全一致；
 * - 包裹要能撤销：改回跟随全局时必须注册回原始 provider，不能留下旧代理或叠层；
 * - 只有代理真的变化才重新注册（registerNativeProvider 每次都会触发一次离线 refresh）。
 */
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { ensureAccountProvider } from '@shared/piAccounts';
import { type ProviderProxyConfig, parseProviderProxy } from '@shared/providers/providerProxy';
import { withProviderProxy } from './customProviderRegistry';
import { withRequestBodyBudget } from './requestBodyBudget';

type PiProvider = NonNullable<ReturnType<ModelRuntime['getProvider']>>;

/** Main 推送的代理表；没有条目即跟随全局代理 */
const accountProxies = new Map<string, ProviderProxyConfig>();
/** 包裹前的原始 provider，改回跟随全局时注册它还原 */
const bases = new Map<string, PiProvider>();
/** 已生效的代理指纹；与当前代理一致时跳过重注册 */
const applied = new Map<string, string>();

function fingerprintOf(proxy: ProviderProxyConfig | undefined): string {
  if (!proxy) return 'global';
  return proxy.mode === 'custom' ? `custom:${proxy.url}` : proxy.mode;
}

/** 覆盖整张表：Main 是权威源，空表表示所有订阅条目都跟随全局代理 */
export function setAccountProxies(value: unknown): void {
  const next = new Map<string, ProviderProxyConfig>();
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [accountKey, raw] of Object.entries(value as Record<string, unknown>)) {
      if (!accountKey) continue;
      const proxy = parseProviderProxy(raw);
      // 坏值整条丢弃：降级成跟随全局会把本该直连 / 专用代理的请求发到别处
      if (proxy === null) continue;
      if (proxy) next.set(accountKey, proxy);
    }
  }
  accountProxies.clear();
  for (const [key, proxy] of next) accountProxies.set(key, proxy);
}

/** 该账号当前生效的代理；缺省跟随全局 */
export function accountProxyFor(accountKey: string): ProviderProxyConfig | undefined {
  return accountProxies.get(accountKey);
}

/** 按当前代理重新注册该账号的 provider；provider 还不存在时什么也不做 */
export function applyAccountProxy(runtime: ModelRuntime, accountKey: string): void {
  const base = bases.get(accountKey) ?? runtime.getProvider(accountKey);
  if (!base) return;
  bases.set(accountKey, base);
  const proxy = accountProxies.get(accountKey);
  const fingerprint = fingerprintOf(proxy);
  if (applied.get(accountKey) === fingerprint) return;
  // 跟随全局且此前没包过：provider 原样不动，与改动前完全一致
  if (!proxy && !applied.has(accountKey)) return;
  // 与自定义 provider 同一套组合：代理在内层，请求体预算在外层；
  // 撤销代理时注册回原始 provider，不留旧代理
  runtime.registerNativeProvider(
    proxy ? withRequestBodyBudget(withProviderProxy(base, proxy)) : base
  );
  applied.set(accountKey, fingerprint);
}

/** 全量对齐：推送到达后调用 */
export function applyAccountProxies(runtime: ModelRuntime): void {
  for (const accountKey of new Set([...accountProxies.keys(), ...bases.keys()])) {
    applyAccountProxy(runtime, accountKey);
  }
}

/**
 * 订阅账号注册入口：注册克隆后立刻套上该条目的代理。
 * spawn 配置里的代理作为兜底——推送通常先到，但两者都允许存在且以同一份设置为准。
 */
export function ensureAccountProviderWithProxy(
  runtime: ModelRuntime,
  accountKey: string,
  fallbackProxy?: ProviderProxyConfig
): void {
  if (fallbackProxy && !accountProxies.has(accountKey)) {
    accountProxies.set(accountKey, fallbackProxy);
  }
  ensureAccountProvider(runtime, accountKey);
  applyAccountProxy(runtime, accountKey);
}

/** 测试隔离 */
export function resetAccountProviderProxyForTests(): void {
  accountProxies.clear();
  bases.clear();
  applied.clear();
}
