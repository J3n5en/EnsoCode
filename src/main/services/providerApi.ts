import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import path from 'node:path';
import { net, type PlatformSession, session } from '@platform';
import { AGENT_PROVIDER_FAILURES_LOG } from '@shared/agentWorkerExit';
import { isAppLoggingEnabled } from '@shared/appLogFile';
import { appendCappedLog } from '@shared/cappedLog';
import { CURSOR_SDK_API_ID } from '@shared/cursorSdk/constants';
import { positiveFiniteNumber } from '@shared/modelCatalog';
import {
  DEFAULT_BASE_URLS,
  isClassifierOnlyProvider,
  withVersionSegment,
} from '@shared/providerCatalog';
import {
  type ProviderProxyConfig,
  proxyUrlHasCredentials,
  redactProxyUrlCredentials,
} from '@shared/providers/providerProxy';
import {
  providerProxyDispatcher,
  providerProxyFetch,
} from '@shared/providers/providerProxyDispatcher';
import { redactLogText } from '@shared/redactSecrets';
import type {
  FetchedModel,
  ListModelsResult,
  ModelApiKind,
  ProviderApiConfig,
  TestProviderResult,
} from '@shared/types';
import { isCursorSdkInstalled, loadCursorSdkModule } from '../../agent/cursorSdk/sdkLoader';
import { userDataPath } from './appPaths';
import { cursorSdkAgentDataDir } from './cursorSdkInstall';
import { createSecretSet } from './secretRedactor';

const ANTHROPIC_VERSION = '2023-06-01';
const TIMEOUT_MS = 15000;
/** 连通性探测上限。1 会让 thinking 模型在思维链阶段直接超限（上游 502）。 */
const TEST_MAX_OUTPUT_TOKENS = 4096;

const OFFICIAL_ANTHROPIC_HOST = 'api.anthropic.com';

export function isOfficialAnthropicHost(urlOrBase: string): boolean {
  try {
    const parsed = new URL(urlOrBase);
    return parsed.hostname.toLowerCase() === OFFICIAL_ANTHROPIC_HOST;
  } catch {
    return false;
  }
}

export function resolveBase(config: ProviderApiConfig): string {
  const base = config.baseUrl.trim().replace(/\/+$/, '');
  return base || DEFAULT_BASE_URLS[config.api];
}

async function waitForProxy(ready: Promise<boolean>, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    await ready;
    return;
  }
  const aborted = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () => aborted.reject(signal.reason));
  try {
    await Promise.race([ready, aborted.promise]);
    signal.throwIfAborted();
  } finally {
    listener[Symbol.dispose]();
  }
}

const PROXY_PARTITION_PREFIX = 'enso-provider-proxy:';
/** 每个自定义代理一个内存分区；上限防止反复改地址无限累积会话。 */
const MAX_PROXY_SESSIONS = 16;
const proxySessions = new Map<string, Promise<PlatformSession>>();

export function resetProviderProxySessionsForTests(): void {
  proxySessions.clear();
}

/** 无 persist: 前缀的内存分区，按分区只 setProxy 一次；失败的初始化下次重试。 */
function proxySession(proxy: ProviderProxyConfig): Promise<PlatformSession> {
  const key =
    proxy.mode === 'none'
      ? 'direct'
      : `custom-${createHash('sha256').update(proxy.url).digest('hex').slice(0, 16)}`;
  const cached = proxySessions.get(key);
  if (cached) {
    proxySessions.delete(key);
    proxySessions.set(key, cached);
    return cached;
  }
  const target = session.fromPartition(`${PROXY_PARTITION_PREFIX}${key}`);
  // Chromium 默认对 loopback 隐式绕过代理；worker 的 ProxyAgent 不绕过，这里取消绕过保持一致
  const ready = target
    .setProxy(
      proxy.mode === 'none'
        ? { mode: 'direct' }
        : { proxyRules: proxy.url, proxyBypassRules: '<-loopback>' }
    )
    .then(() => target);
  ready.catch(() => {
    if (proxySessions.get(key) === ready) proxySessions.delete(key);
  });
  proxySessions.set(key, ready);
  if (proxySessions.size > MAX_PROXY_SESSIONS) {
    const oldestKey = proxySessions.keys().next().value as string;
    const evicted = proxySessions.get(oldestKey);
    proxySessions.delete(oldestKey);
    if (evicted) {
      void evicted
        .then((oldSession) => {
          const closable = oldSession as PlatformSession & {
            closeAllConnections?: () => Promise<void>;
          };
          void closable.clearCache?.().catch(() => {});
          void closable.closeAllConnections?.().catch(() => {});
        })
        .catch(() => {});
    }
  }
  return ready;
}

async function request(
  url: string,
  init: RequestInit,
  proxy: ProviderProxyConfig | undefined
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const outbound = {
    ...init,
    signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
  };
  try {
    if (!proxy) {
      // Node/undici TLS 指纹会被 Cloudflare 拦成 403 挑战页（done.5111online.uk 已踩过）；
      // 聊天能通是因为 worker 装了系统代理。主进程拉模型必须走 Chromium net.fetch。
      // 动态 import：避免 providerApi → proxyConfig → agentHost 把 worker 入口拖进无关测试。
      const { getProxyConfig } = await import('./proxyConfig');
      await waitForProxy(getProxyConfig().whenReady(), init.signal);
      return await net.fetch(url, outbound);
    }
    // Chromium 代理规则不带账密，带凭据的代理只能交给 undici ProxyAgent
    if (proxy.mode === 'custom' && proxyUrlHasCredentials(proxy.url)) {
      return await (providerProxyFetch(proxy) as typeof fetch)(url, outbound);
    }
    return await (await proxySession(proxy)).fetch(url, outbound);
  } finally {
    clearTimeout(timer);
  }
}

/** 错误文案去掉 API Key 与代理账密 */
function redactFailure(config: ProviderApiConfig, message: string): string {
  const proxyUrl = config.proxy?.mode === 'custom' ? config.proxy.url : undefined;
  return redactProxyUrlCredentials(createSecretSet([config.apiKey], proxyUrl).redactError(message));
}

function httpError(response: Response): string {
  return `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
}

/**
 * 失败响应体写进日志的长度上限。常见供应商错误 JSON 在 300–800 字符（message + type + code），
 * 2KB 能容纳带 request-id 的长错误，又让 512KB 上限的日志至少存 250 条；
 * 同时低于 pi-ai 自身保留的 4000 字符，不比 SDK 已知的更多。
 */
const ERROR_BODY_LOG_MAX_CHARS = 2048;

/**
 * 为写日志读失败响应体的上限：request() 拿到响应头就清掉超时，之后读 body 没有任何时限。
 * 迟迟不结束的 body 会让「拉取模型 / 测试连通性」等不到结果，无尽的 body 会被整个读进 Main 内存。
 */
const ERROR_BODY_READ_MAX_BYTES = 16 * 1024;
const ERROR_BODY_READ_TIMEOUT_MS = 2000;

async function readBodyForLog(response: Response): Promise<string> {
  const stream = response.body;
  if (!stream) return await response.text();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ERROR_BODY_READ_TIMEOUT_MS);
  });
  try {
    while (size < ERROR_BODY_READ_MAX_BYTES) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next === 'timeout') break;
      if (next.done) {
        complete = true;
        break;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
  } finally {
    clearTimeout(timer);
    reader.cancel().catch(() => {});
  }
  const text = new TextDecoder().decode(
    Buffer.concat(chunks).subarray(0, ERROR_BODY_READ_MAX_BYTES)
  );
  // 没读完时末尾那段可能是被切开的密钥：已知值与模式都认不出半截，整段丢掉
  return complete ? text : text.replace(/[^\s"',;&]*$/, '');
}

/** 日志里的 URL 只留 origin + path：Google 协议把 key 放在 query 上，query 一律不进日志 */
function loggableUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[unparsable-url]';
  }
}

function summarizeBody(body: string): string {
  const oneLine = body.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= ERROR_BODY_LOG_MAX_CHARS) return oneLine;
  return `${oneLine.slice(0, ERROR_BODY_LOG_MAX_CHARS)}…[truncated ${oneLine.length - ERROR_BODY_LOG_MAX_CHARS} chars]`;
}

/**
 * 服务商请求失败只落日志、绝不回显给 UI：失败响应体可能是恶意 HTML，也可能回显收到的密钥。
 * 返回值仍是 `HTTP <status> <statusText>`，界面文案语义不变。
 * 开关关着就不读响应体——读它除了写日志没有别的用途，这条边界由单测钉住。
 */
async function logProviderFailure(
  config: ProviderApiConfig,
  facts: {
    phase: 'list' | 'test';
    url: string;
    status?: number;
    error?: string;
    response?: Response;
  }
): Promise<void> {
  try {
    if (!isAppLoggingEnabled()) return;
    const dataDir = path.join(userDataPath(), 'agent');
    let body = '';
    if (facts.response) {
      try {
        body = await readBodyForLog(facts.response);
      } catch {}
    }
    const proxyUrl = config.proxy?.mode === 'custom' ? config.proxy.url : undefined;
    const secrets = createSecretSet([config.apiKey], proxyUrl);
    const parts = [
      `provider-failure phase=${facts.phase}`,
      `api=${config.api}`,
      `url=${secrets.redact(loggableUrl(facts.url))}`,
      `status=${facts.status ?? 'none'}`,
    ];
    if (facts.error) parts.push(`error=${JSON.stringify(secrets.redact(facts.error))}`);
    // 模式脱敏必须在截断前：截断点落在密钥中间时，剩下的半截不再匹配任何模式
    if (body)
      parts.push(`body=${JSON.stringify(summarizeBody(redactLogText(secrets.redact(body))))}`);
    appendCappedLog(path.join(dataDir, AGENT_PROVIDER_FAILURES_LOG), parts.join(' '));
  } catch {}
}

export function toMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.name === 'AbortError' ? 'Request timed out' : error.message;
  }
  return String(error);
}

/** 鉴权头先放，用户请求头后盖。没有用户头时保持原对象。 */
function withProviderHeaders(
  headers: Record<string, string>,
  extra: Record<string, string> | undefined
): Record<string, string> {
  return extra ? { ...headers, ...extra } : headers;
}

export async function listModels(
  config: ProviderApiConfig,
  signal?: AbortSignal
): Promise<ListModelsResult> {
  const base = resolveBase(config);
  const signalWithTimeout = signal && AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const key = config.apiKey.trim();
  // 提到 try 外：失败日志要带上是哪个地址挂了
  let url = '';
  try {
    if (isClassifierOnlyProvider(config)) {
      const { typesafeProvider } = await import('@earendil-works/pi-ai/providers/typesafe');
      return {
        ok: true,
        models: (typesafeProvider().getAllModels?.() ?? []).map((model) => ({ id: model.id })),
      };
    }
    if (config.api === CURSOR_SDK_API_ID) {
      return await listCursorSdkModels(config, signalWithTimeout);
    }
    let headers: Record<string, string> = {};
    let usesDefaultModelsList = false;
    switch (config.api) {
      case 'anthropic-messages':
        // 官方默认每页 20 条且带 has_more；同步需要完整清单，取单页上限
        url = `${withVersionSegment(base, 'v1')}/models?limit=1000`;
        headers = { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION };
        break;
      case 'google-generative-ai':
        url = `${withVersionSegment(base, 'v1beta')}/models?key=${encodeURIComponent(key)}`;
        break;
      case 'ollama':
        url = `${base}/api/tags`;
        break;
      default:
        url = `${base}/models`;
        headers = { Authorization: `Bearer ${key}` };
        usesDefaultModelsList = true;
    }
    headers = withProviderHeaders(headers, config.headers);

    let response = await request(
      url,
      { headers, redirect: 'manual', signal: signalWithTimeout },
      config.proxy
    );
    if (
      response.status === 401 &&
      config.api === 'anthropic-messages' &&
      !isOfficialAnthropicHost(url)
    ) {
      // 第三方 Anthropic 首次 401 时允许以 Bearer 替换 x-api-key 重试一次同一 URL（保留 anthropic-version）
      const retryHeaders: Record<string, string> = {
        Authorization: `Bearer ${key}`,
        'anthropic-version': ANTHROPIC_VERSION,
      };
      response = await request(
        url,
        {
          headers: withProviderHeaders(retryHeaders, config.headers),
          redirect: 'manual',
          signal: signalWithTimeout,
        },
        config.proxy
      );
    }

    if (!response.ok) {
      await logProviderFailure(config, {
        phase: 'list',
        url,
        status: response.status,
        response,
      });
      const error =
        response.status === 404 && usesDefaultModelsList
          ? 'GET /models returned 404: the provider may not support /models, or the Base URL may be wrong (e.g. missing /v1). If the Base URL is correct, add models manually in the model center.'
          : httpError(response);
      return { ok: false, models: [], error };
    }

    const data = await response.json();
    if (!isValidModelListPayload(config.api, data)) {
      return { ok: false, models: [], error: 'Invalid model list response format' };
    }
    const models = extractModelEntries(config.api, data as Record<string, unknown>);
    return { ok: true, models };
  } catch (error) {
    const message = redactFailure(config, toMessage(error));
    await logProviderFailure(config, { phase: 'list', url, error: message });
    return { ok: false, models: [], error: message };
  }
}

/**
 * 各家 "OpenAI 兼容" 站与 Google 官方对上下文窗口 / 最大输出的字段名各不相同，
 * 按 "更具体的字段名优先" 依次探测（清单参考 DeepChat new-api 分支 + OpenRouter/Groq/Gemini）。
 * 官方 OpenAI / Anthropic 不返回这些字段，探不到就缺省，下游走 catalog/default 兜底。
 */
const CONTEXT_WINDOW_FIELDS = [
  'context_length',
  'contextLength',
  'input_token_limit',
  'max_input_tokens',
  'context_window',
  'context_size',
  'inputTokenLimit',
] as const;

const MAX_TOKENS_FIELDS = [
  'max_completion_tokens',
  'max_output_tokens',
  'output_token_limit',
  'max_tokens',
  'outputTokenLimit',
] as const;

function firstPositiveField(
  item: Record<string, unknown>,
  fields: readonly string[]
): number | undefined {
  for (const field of fields) {
    const value = positiveFiniteNumber(item[field]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** 非正 / 非有限 / 非数字一律视为缺失，不留假数字 */
function attachTokenLimits(id: string, item: Record<string, unknown>): FetchedModel {
  const contextWindow = firstPositiveField(item, CONTEXT_WINDOW_FIELDS);
  let maxTokens = firstPositiveField(item, MAX_TOKENS_FIELDS);
  if (maxTokens === undefined && item.top_provider && typeof item.top_provider === 'object') {
    // OpenRouter 形状：最大输出藏在 top_provider 里
    maxTokens = firstPositiveField(item.top_provider as Record<string, unknown>, [
      'max_completion_tokens',
    ]);
  }
  return {
    id,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

/**
 * 全量同步必须使用完整有效的模型清单；未拉完的分页或解析时被过滤的损坏条目
 * 不能被误判为模型下架。合法空数组仍代表上游已经没有模型，可以用于清空本地清单。
 */
export function isValidModelListPayload(api: ModelApiKind, data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  if (
    obj.has_more === true ||
    (typeof obj.nextPageToken === 'string' && obj.nextPageToken.length > 0)
  ) {
    return false;
  }
  const entries = api === 'google-generative-ai' || api === 'ollama' ? obj.models : obj.data;
  if (!Array.isArray(entries)) return false;
  const models = extractModelEntries(api, obj);
  return models.length === entries.length && models.every((model) => model.id.trim().length > 0);
}

export function extractModelEntries(
  api: ModelApiKind,
  data: Record<string, unknown>
): FetchedModel[] {
  // 条目可能是 null 或非对象，先过滤再取字段，避免响应结构异常时抛错
  const objects = (value: unknown): Record<string, unknown>[] =>
    Array.isArray(value)
      ? value.filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object'
        )
      : [];

  if (api === 'ollama') {
    // /api/tags 不携带上下文信息（需要逐个调 /api/show，不在本列表接口里做）
    return objects(data.models)
      .map((item) => item.model ?? item.name)
      .filter((id): id is string => typeof id === 'string')
      .map((id) => ({ id }));
  }
  if (api === 'google-generative-ai') {
    return objects(data.models)
      .filter(
        (item): item is Record<string, unknown> & { name: string } => typeof item.name === 'string'
      )
      .map((item) => attachTokenLimits(item.name.replace(/^models\//, ''), item));
  }
  return objects(data.data)
    .filter((item): item is Record<string, unknown> & { id: string } => typeof item.id === 'string')
    .map((item) => attachTokenLimits(item.id, item));
}

export async function testProvider(
  config: ProviderApiConfig,
  modelId?: string
): Promise<TestProviderResult> {
  const started = Date.now();
  const model = modelId?.trim();

  if (isClassifierOnlyProvider(config)) {
    const [{ typesafeProvider }, { classify }] = await Promise.all([
      import('@earendil-works/pi-ai/providers/typesafe'),
      import('@earendil-works/pi-ai/api/typesafe-system-one'),
    ]);
    const catalog = typesafeProvider().getAllModels?.() ?? [];
    const classifier = catalog.find(
      (entry) => entry.type === 'classifier' && entry.id === (model || 'jev-latest')
    );
    if (classifier?.type !== 'classifier' || classifier.api !== 'typesafe-system-one') {
      return { ok: false, latencyMs: Date.now() - started, message: 'Classifier not found' };
    }
    const result = await classify(
      { ...classifier, baseUrl: resolveBase(config) },
      {
        state: { message: 'Connectivity check' },
        questions: {
          connected: {
            type: 'choice',
            instructions: 'Is this a connectivity check?',
            criteria: { yes: 'A connectivity check', no: 'Anything else' },
          },
        },
      },
      {
        apiKey: config.apiKey.trim(),
        maxRetries: 0,
        timeoutMs: TIMEOUT_MS,
        fetch: (url, init) => request(String(url), { ...init, redirect: 'manual' }, config.proxy),
      }
    );
    return {
      ok: result.stopReason === 'stop',
      latencyMs: Date.now() - started,
      message:
        result.stopReason === 'stop'
          ? 'Connected'
          : redactFailure(config, result.errorMessage ?? 'Failed'),
    };
  }

  if (config.api === CURSOR_SDK_API_ID) {
    return testCursorSdkProvider(config, model, started);
  }

  // 无模型可用时，退化为拉取模型列表做连通性检查
  if (!model) {
    const result = await listModels(config);
    return {
      ok: result.ok,
      latencyMs: Date.now() - started,
      message: result.ok ? 'Connected' : (result.error ?? 'Failed'),
    };
  }

  const base = resolveBase(config);
  const key = config.apiKey.trim();
  let url = '';
  try {
    let headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let body: unknown;

    switch (config.api) {
      case 'anthropic-messages':
        url = `${withVersionSegment(base, 'v1')}/messages`;
        headers = { ...headers, 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION };
        body = {
          model,
          max_tokens: TEST_MAX_OUTPUT_TOKENS,
          messages: [{ role: 'user', content: 'hi' }],
        };
        break;
      case 'google-generative-ai':
        url = `${withVersionSegment(base, 'v1beta')}/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
        body = {
          contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
          generationConfig: { maxOutputTokens: TEST_MAX_OUTPUT_TOKENS },
        };
        break;
      case 'ollama':
        url = `${base}/api/chat`;
        body = { model, messages: [{ role: 'user', content: 'hi' }], stream: false };
        break;
      case 'openai-responses':
        url = `${base}/responses`;
        headers = { ...headers, Authorization: `Bearer ${key}` };
        body = { model, input: 'hi', max_output_tokens: TEST_MAX_OUTPUT_TOKENS };
        break;
      default:
        url = `${base}/chat/completions`;
        headers = { ...headers, Authorization: `Bearer ${key}` };
        body = {
          model,
          max_tokens: TEST_MAX_OUTPUT_TOKENS,
          messages: [{ role: 'user', content: 'hi' }],
        };
    }

    headers = withProviderHeaders(headers, config.headers);
    const response = await request(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      config.proxy
    );
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      await logProviderFailure(config, {
        phase: 'test',
        url,
        status: response.status,
        response,
      });
      return { ok: false, latencyMs, message: httpError(response) };
    }
    return { ok: true, latencyMs, message: model };
  } catch (error) {
    const message = redactFailure(config, toMessage(error));
    await logProviderFailure(config, { phase: 'test', url, error: message });
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message,
    };
  }
}

const CURSOR_SDK_MISSING_MESSAGE = 'Cursor SDK is not installed. Click "Install Cursor SDK" first.';

async function withMainCursorSdkProxy<T>(
  proxy: ProviderProxyConfig | undefined,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!proxy) {
    const { getProxyConfig } = await import('./proxyConfig');
    await waitForProxy(getProxyConfig().whenReady(), signal);
    return fn();
  }
  const { getGlobalDispatcher, setGlobalDispatcher } = await import('undici');
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(providerProxyDispatcher(proxy));
  try {
    return await fn();
  } finally {
    setGlobalDispatcher(previous);
  }
}

async function listCursorSdkModels(
  config: ProviderApiConfig,
  signal?: AbortSignal
): Promise<ListModelsResult> {
  const agentDataDir = cursorSdkAgentDataDir();
  if (!isCursorSdkInstalled(agentDataDir)) {
    return { ok: false, models: [], error: CURSOR_SDK_MISSING_MESSAGE };
  }
  const key = config.apiKey.trim();
  if (!key) {
    return { ok: false, models: [], error: 'API Key is required' };
  }
  try {
    const sdk = await loadCursorSdkModule(agentDataDir);
    const items = await withMainCursorSdkProxy(config.proxy, signal, () =>
      sdk.Cursor.models.list({ apiKey: key })
    );
    const models: FetchedModel[] = items
      .filter((item) => Boolean(item?.id))
      .map((item) => ({ id: item.id }));
    return { ok: true, models };
  } catch (error) {
    return { ok: false, models: [], error: redactFailure(config, toMessage(error)) };
  }
}

async function testCursorSdkProvider(
  config: ProviderApiConfig,
  model: string | undefined,
  started: number
): Promise<TestProviderResult> {
  const agentDataDir = cursorSdkAgentDataDir();
  if (!isCursorSdkInstalled(agentDataDir)) {
    return { ok: false, latencyMs: Date.now() - started, message: CURSOR_SDK_MISSING_MESSAGE };
  }
  const key = config.apiKey.trim();
  if (!key) {
    return { ok: false, latencyMs: Date.now() - started, message: 'API Key is required' };
  }
  try {
    const sdk = await loadCursorSdkModule(agentDataDir);
    const [me, items] = await withMainCursorSdkProxy(config.proxy, undefined, () =>
      Promise.all([sdk.Cursor.me({ apiKey: key }), sdk.Cursor.models.list({ apiKey: key })])
    );
    const latencyMs = Date.now() - started;
    if (model && !items.some((item) => item.id === model)) {
      return {
        ok: false,
        latencyMs,
        message: `Model "${model}" is not available for this Cursor API key`,
      };
    }
    return { ok: true, latencyMs, message: model || me.apiKeyName || 'Connected' };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: redactFailure(config, toMessage(error)),
    };
  }
}
