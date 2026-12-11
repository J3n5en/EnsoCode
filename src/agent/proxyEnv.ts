import { AsyncLocalStorage } from 'node:async_hooks';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ProviderProxyConfig } from '@shared/providers/providerProxy';
import { providerProxyDispatcher } from '@shared/providers/providerProxyDispatcher';
import { Agent, Dispatcher, EnvHttpProxyAgent, setGlobalDispatcher } from 'undici';
import {
  defaultHttp1DowngradeTracker,
  estimateBodyBytes,
  http1ProxyDispatcher,
  isNetworkResilienceEnabled,
  wrapDispatchHandlerForH2Detection,
} from './httpResilience';

const TIMEOUTS = { headersTimeout: 0, bodyTimeout: 0 } as const;

const providerProxyContext = new AsyncLocalStorage<ProviderProxyConfig | undefined>();
/** 全局代理（随 set-proxy-env 热切换）；路由器无服务商上下文时转发到这里。 */
let globalDispatcher: Dispatcher | undefined;
/** 全局独立 HTTP/1.1 降级连接池（惰性创建，随代理热切换失效并关闭旧实例）。 */
let globalHttp1Dispatcher: Dispatcher | undefined;
let globalHttp1Factory: (() => Dispatcher) | undefined;
let router: ProviderProxyRouter | undefined;

function resolveGlobalHttp1Dispatcher(): Dispatcher {
  if (!globalHttp1Dispatcher) {
    const create = globalHttp1Factory;
    if (!create) {
      throw new Error('installProviderProxyRouter requires an HTTP/1.1 dispatcher factory');
    }
    globalHttp1Dispatcher = create();
  }
  return globalHttp1Dispatcher;
}

/**
 * pi-ai 的 Google 适配器拒绝自定义 options.fetch，单商代理只能在全局 dispatcher 层分流：
 * 按 AsyncLocalStorage 里的服务商代理选直连 Agent / ProxyAgent，没有上下文时走全局代理；
 * 「网络韧性」打开时，大请求（>= 256 KiB）或已记忆 H2 故障的 origin 才切到独立 HTTP/1.1 传输。
 */
class ProviderProxyRouter extends Dispatcher {
  override dispatch(
    options: Dispatcher.DispatchOptions,
    handler: Dispatcher.DispatchHandler
  ): boolean {
    const proxy = providerProxyContext.getStore();
    const bodyBytes = estimateBodyBytes(options.body, options.headers);
    if (
      isNetworkResilienceEnabled() &&
      defaultHttp1DowngradeTracker.shouldUseHttp1(options.origin, bodyBytes)
    ) {
      const http1Target = proxy ? http1ProxyDispatcher(proxy) : resolveGlobalHttp1Dispatcher();
      return http1Target.dispatch(options, handler);
    }
    globalDispatcher ??= new Agent(TIMEOUTS);
    const target = proxy ? providerProxyDispatcher(proxy) : globalDispatcher;
    if (!isNetworkResilienceEnabled()) return target.dispatch(options, handler);
    return target.dispatch(
      options,
      wrapDispatchHandlerForH2Detection(handler, options.origin, defaultHttp1DowngradeTracker)
    );
  }
}

/** fn 内同步与其派生的异步请求（流式读取、SDK 重试）都按该服务商代理发送。 */
export function runWithProviderProxy<T>(proxy: ProviderProxyConfig | undefined, fn: () => T): T {
  return providerProxyContext.run(proxy, fn);
}

/** 账号 key → 该账号的代理；undefined 即跟随全局代理 */
export type AccountProxyLookup = (accountKey: string) => ProviderProxyConfig | undefined;

const routedRuntimes = new WeakSet<ModelRuntime>();

/**
 * 订阅账号的 token 刷新（prepareRequest → getAuth）与联网模型发现（runtime.refresh）都发生在
 * provider.stream 之外，套在 provider 上的代理层管不到，所以在 runtime 出口按账号进入代理上下文。
 * 按调用时的账号 key 现查：`<id>#n` 克隆浅拷贝了裸账号的 auth，只有调用方知道是哪个账号。
 * 跟随全局时不进上下文，保留外层已有的上下文。
 */
export function installAccountProxyRouting(
  runtime: ModelRuntime,
  lookup: AccountProxyLookup
): void {
  if (routedRuntimes.has(runtime)) return;
  routedRuntimes.add(runtime);
  const routed = <T>(accountKey: string | undefined, fn: () => T): T => {
    const proxy = accountKey === undefined ? undefined : lookup(accountKey);
    return proxy ? runWithProviderProxy(proxy, fn) : fn();
  };
  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = (providerOrModel, overrides) =>
    routed(typeof providerOrModel === 'string' ? providerOrModel : providerOrModel.provider, () =>
      getAuth(providerOrModel as never, overrides)
    );
  const refresh = runtime.refresh.bind(runtime);
  runtime.refresh = async (options = {}) => {
    // 不带 providers 的全量 refresh 只有 pi 内部的离线重建
    const ids = [...new Set(options.providers ?? [])];
    if (ids.length <= 1) return routed(ids[0], () => refresh(options));
    const results = await Promise.all(
      ids.map((id) => routed(id, () => refresh({ ...options, providers: [id] })))
    );
    return {
      aborted: results.some((result) => result.aborted),
      errors: new Map(results.flatMap((result) => [...result.errors])),
    };
  };
}

const CALLER_HOOKS = ['onPayload', 'onResponse', 'onProviderStreamEvent'] as const;

/** 调用方钩子（扩展的 before_provider_request 等）回到调用方上下文执行，钩子里的请求不继承服务商代理。 */
export function withCallerHooks<T>(options: T): T {
  if (!options || typeof options !== 'object') return options;
  const caller = AsyncLocalStorage.snapshot();
  const record = options as Record<string, unknown>;
  const wrapped: Record<string, unknown> = { ...record };
  for (const name of CALLER_HOOKS) {
    const hook = record[name];
    if (typeof hook === 'function') {
      wrapped[name] = (...args: unknown[]) => caller(() => hook(...args));
    }
  }
  return wrapped as T;
}

/**
 * worker 启动自举：按 fork 时继承的 HTTP_PROXY / NO_PROXY 装 undici dispatcher。
 * Node fetch 默认不读代理 env；main 在 worker 存在前下发的 set-proxy-env 又会被丢，
 * 不在这里自举，冷启动后 LLM 请求就一直直连。
 */
export function bootstrapWorkerProxyFromEnv(): void {
  applyWorkerProxyEnv({});
}

/** worker 与 Main 共用：fallback 是没有服务商上下文时的全局出口 */
export function installProviderProxyRouter(
  fallback: Dispatcher,
  http1FallbackFactory: () => Dispatcher
): void {
  globalDispatcher = fallback;
  if (globalHttp1Dispatcher) {
    const stale = globalHttp1Dispatcher;
    globalHttp1Dispatcher = undefined;
    void stale.close().catch(() => {});
  }
  globalHttp1Factory = http1FallbackFactory;
  router ??= new ProviderProxyRouter();
  setGlobalDispatcher(router);
}

export function applyWorkerProxyEnv(env: Record<string, string | null>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  const proxyUrl = process.env.HTTP_PROXY ?? process.env.http_proxy ?? null;
  const httpsProxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? proxyUrl;
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? '';
  installProviderProxyRouter(
    proxyUrl
      ? new EnvHttpProxyAgent({
          httpProxy: proxyUrl,
          httpsProxy: httpsProxyUrl ?? proxyUrl,
          noProxy,
          ...TIMEOUTS,
        })
      : new Agent(TIMEOUTS),
    () =>
      proxyUrl
        ? new EnvHttpProxyAgent({
            httpProxy: proxyUrl,
            httpsProxy: httpsProxyUrl ?? proxyUrl,
            noProxy,
            ...TIMEOUTS,
            allowH2: false,
          })
        : new Agent({ ...TIMEOUTS, allowH2: false })
  );
}
