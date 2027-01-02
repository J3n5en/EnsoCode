/**
 * 审计/回放唯一的模型出口：先脱敏、再查预算、调用后记账。
 *
 * 模型 = EnsoCode 设置里的默认模型（秘书隐藏项目没有单独的项目模型，沿用全局默认），
 * 凭据取自同一份 settings.json 里该服务商的 apiKey，只在进程内存里用，不写文件、不打日志。
 * 单价取 models.dev 缓存（与 EnsoCode 给自定义模型定价同源），pi-ai 据此算 usage.cost。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Api, AssistantMessage, Context, Message, Model, Tool } from '@earendil-works/pi-ai';
import { completeSimple } from '@earendil-works/pi-ai/compat';
import { readModelsDevCache } from '@shared/modelsDevCacheFile';
import { findModelsDevModel, MODELS_DEV_CACHE_NAME } from '@shared/modelsDevCatalog';
import { resolvePiProviderBaseUrl } from '@shared/providerCatalog';
import { parseProviderHeaders } from '@shared/providers/providerHeaders';
import type { ModelApiKind } from '@shared/types/llm';
import { version } from '../../../package.json';
import { ensureResponsesToolStrict } from '../../agent/openaiResponsesRouting';
import { withSseEofFlush } from '../../agent/sseEofFlush';
import { recordSpend, reserveSpend, type SpendPurpose } from './budget';
import { appDataDir } from './paths';
import { redact, redactDeep } from './redact';

export const LOCAL_ONLY_ENV = 'ENSO_SECRETARY_AUDIT_LOCAL_ONLY';

/** LOCAL_ONLY 开关：1 / true / yes（不分大小写）都算开 */
export function localOnlyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(?:1|true|yes)$/i.test((env[LOCAL_ONLY_ENV] ?? '').trim());
}

/** Node 侧 pi-ai 能直接调用的协议；cursor-sdk / typesafe 等需要宿主适配层的不支持 */
const DIRECT_APIS: readonly ModelApiKind[] = [
  'openai-responses',
  'openai-completions',
  'anthropic-messages',
  'google-generative-ai',
];
const isDirectApi = (value: unknown): value is ModelApiKind =>
  typeof value === 'string' && (DIRECT_APIS as readonly string[]).includes(value);

export class LocalOnlyRefused extends Error {
  constructor() {
    super(`${LOCAL_ONLY_ENV} 已开启：本次运行只允许本地处理，拒绝向模型发送任何内容`);
    this.name = 'LocalOnlyRefused';
  }
}

export class ModelConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelConfigError';
  }
}

export interface AuditTool {
  name: string;
  description: string;
  parameters: unknown;
}

export type AuditPart =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'thinking'; thinking: string };

/** pi-ai Message 的宽松形：assistant 缺的 api/provider/model/usage 由这里补齐 */
export type AuditMessage =
  | { role: 'user'; content: string | Array<{ type: 'text'; text: string }>; timestamp?: number }
  | {
      role: 'assistant';
      content: AuditPart[];
      timestamp?: number;
      stopReason?: string;
      [extra: string]: unknown;
    }
  | {
      role: 'toolResult';
      toolCallId: string;
      toolName: string;
      content: Array<{ type: 'text'; text: string }>;
      isError: boolean;
      timestamp?: number;
    };

export interface CompleteRequest {
  system: string;
  messages: AuditMessage[];
  tools?: AuditTool[];
  purpose: SpendPurpose;
  maxTokens: number;
  softCapUsd: number;
  runId: string;
}

export interface CompleteUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface CompleteResult {
  message: { content: AuditPart[]; stopReason: string };
  usage: CompleteUsage;
  model: string;
  latencyMs: number;
  redactedPayloadHash: string;
}

export interface ResolvedModel {
  model: Model<Api>;
  apiKey: string;
  /** 便于报告：`<服务商名>/<模型 id>`，不含地址与密钥 */
  label: string;
}

interface RedactedPayload {
  system: string;
  messages: AuditMessage[];
  tools: AuditTool[] | undefined;
}

/** 发送前的脱敏：系统提示、消息（含工具参数与工具结果）、工具描述与 schema 全部过 redact */
export function redactPayload(
  request: Pick<CompleteRequest, 'system' | 'messages' | 'tools'>
): RedactedPayload {
  return {
    system: redact(request.system),
    messages: redactDeep(request.messages),
    tools: request.tools ? redactDeep(request.tools) : undefined,
  };
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([k, v]) => k !== 'timestamp' && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`;
}

/** 脱敏后 payload 的哈希（忽略 timestamp 与键序），回放缓存键用 */
export function payloadHash(payload: RedactedPayload, maxTokens: number): string {
  return createHash('sha256')
    .update(stableJson({ ...payload, maxTokens }))
    .digest('hex');
}

/** 发送前估算花费：输入按每 2 字符 1 token 保守估计，输出按 maxTokens 满额 */
export function estimateCostUsd(
  payload: RedactedPayload,
  maxTokens: number,
  cost: Model<Api>['cost']
): number {
  const inputTokens = Math.ceil(JSON.stringify(payload).length / 2);
  return (inputTokens * cost.input + maxTokens * cost.output) / 1_000_000;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 解析默认模型：settings.json → enso-settings.state.defaultModel → providers[]。
 * 只支持 apiKey 直连的服务商；OAuth 账号、代理出口在 Node 侧没有等价实现，直接报错。
 */
export function resolveDefaultModel(dir: string = appDataDir()): ResolvedModel {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
  } catch {
    throw new ModelConfigError('读不到 EnsoCode 的 settings.json');
  }
  const root = record(raw);
  const state = record(record(root?.['enso-settings'])?.state) ?? root;
  const ref = record(state?.defaultModel);
  const providerId = typeof ref?.providerId === 'string' ? ref.providerId : '';
  const modelId = typeof ref?.modelId === 'string' ? ref.modelId : '';
  if (!providerId || !modelId) throw new ModelConfigError('settings.json 没有默认模型');
  const providers = Array.isArray(state?.providers) ? state.providers : [];
  const provider = providers.map(record).find((p) => p?.id === providerId);
  if (!provider) throw new ModelConfigError('默认模型的服务商不在 settings.json 里');
  const api = provider.api;
  if (!isDirectApi(api)) throw new ModelConfigError('默认模型的服务商协议不受审计工具支持');
  if (provider.enabled === false) throw new ModelConfigError('默认模型的服务商已停用');
  if (provider.oauthAccountKey) {
    throw new ModelConfigError('默认模型走 OAuth 账号，审计工具只支持 apiKey 直连');
  }
  if (provider.proxy) throw new ModelConfigError('默认模型的服务商配置了代理，审计工具暂不支持');
  const apiKey = typeof provider.apiKey === 'string' ? provider.apiKey : '';
  if (!apiKey) throw new ModelConfigError('默认模型的服务商没有 apiKey');
  const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl : '';
  const dev = findModelsDevModel(
    readModelsDevCache(join(dir, MODELS_DEV_CACHE_NAME))?.models ?? [],
    modelId
  );
  const cost = dev?.cost;
  if (!cost || !(cost.input > 0) || !(cost.output > 0)) {
    throw new ModelConfigError(`models.dev 缓存里没有 ${modelId} 的单价，无法记账`);
  }
  const userHeaders = parseProviderHeaders(provider.headers, { warn: false }) ?? {};
  const headers: Record<string, string> = {
    'User-Agent': `enso-code/${version} (${process.platform}; node/${process.version}; ${process.arch})`,
    ...userHeaders,
  };
  const providerName =
    typeof provider.name === 'string' && provider.name ? provider.name : 'custom';
  return {
    apiKey,
    label: `${providerName}/${modelId}`,
    model: {
      id: modelId,
      name: modelId,
      api,
      provider: `enso-audit-${providerName}`,
      baseUrl: resolvePiProviderBaseUrl(api, baseUrl),
      reasoning: dev?.reasoning === true,
      input: ['text'],
      cost: {
        input: cost.input,
        output: cost.output,
        cacheRead: cost.cacheRead ?? 0,
        cacheWrite: cost.cacheWrite ?? 0,
      },
      contextWindow: dev?.contextWindow ?? 128_000,
      maxTokens: dev?.maxTokens ?? 32_000,
      headers,
    } as Model<Api>,
  };
}

function toPiMessages(messages: AuditMessage[], model: Model<Api>): Message[] {
  return messages.map((m) => {
    if (m.role === 'assistant') {
      const hasToolCall = m.content.some((p) => p.type === 'toolCall');
      return {
        role: 'assistant',
        content: m.content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: hasToolCall ? 'toolUse' : 'stop',
        timestamp: m.timestamp ?? 0,
      } as Message;
    }
    return { ...m, timestamp: m.timestamp ?? 0 } as Message;
  });
}

/** 同一 runId 的请求共用一个路由 key（部分 Responses 网关必须带 prompt_cache_key），便于前缀缓存 */
function routingKey(runId: string): string {
  const h = createHash('sha256').update(`enso-secretary-audit:${runId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface ModelClientDeps {
  resolveModel: () => ResolvedModel;
  call: (
    model: Model<Api>,
    context: Context,
    options: Parameters<typeof completeSimple>[2]
  ) => Promise<AssistantMessage>;
  now: () => number;
}

let cachedModel: ResolvedModel | null = null;

const defaultDeps: ModelClientDeps = {
  resolveModel: () => {
    cachedModel ??= resolveDefaultModel();
    return cachedModel;
  },
  call: (model, context, options) => completeSimple(model, context, options),
  now: () => performance.now(),
};

/** 调用直接抛出的异常（网络错误等）可能回显请求内容：只留脱敏后的名字与文本，不带原 stack/cause */
function redactedError(error: unknown): Error {
  const name = error instanceof Error && error.name ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const out = new Error(`模型调用失败：${redact(message)}`);
  out.name = redact(name);
  return out;
}

export function createModelClient(deps: Partial<ModelClientDeps> = {}) {
  const d: ModelClientDeps = { ...defaultDeps, ...deps };
  return async function complete(request: CompleteRequest): Promise<CompleteResult> {
    if (localOnlyEnabled()) throw new LocalOnlyRefused();
    const payload = redactPayload(request);
    const redactedPayloadHash = payloadHash(payload, request.maxTokens);
    const { model, apiKey, label } = d.resolveModel();
    const estimate = estimateCostUsd(payload, request.maxTokens, model.cost);
    // 检查与预占同步完成；记账后（或出错时）在 finally 里释放
    const reservation = reserveSpend(estimate, request.softCapUsd, request.purpose);
    try {
      return await send();
    } finally {
      reservation.release();
    }

    async function send(): Promise<CompleteResult> {
      const context: Context = {
        systemPrompt: payload.system,
        messages: toPiMessages(payload.messages, model),
        ...(payload.tools?.length ? { tools: payload.tools as Tool[] } : {}),
      };
      const key = routingKey(request.runId);
      const started = d.now();
      let response: AssistantMessage;
      try {
        response = await d.call(model, context, {
          apiKey,
          maxTokens: request.maxTokens,
          ...(model.api === 'openai-responses'
            ? {
                onPayload: (body: unknown) => {
                  const obj = record(body);
                  if (!obj) return undefined;
                  const next = record(ensureResponsesToolStrict(obj));
                  if (!next) return undefined;
                  if (next.prompt_cache_key !== undefined) return next === obj ? undefined : next;
                  return { ...next, prompt_cache_key: key };
                },
                fetch: withSseEofFlush(globalThis.fetch.bind(globalThis)),
              }
            : {}),
        });
      } catch (error) {
        throw redactedError(error);
      }
      return finish(response, started);
    }

    function finish(response: AssistantMessage, started: number): CompleteResult {
      const latencyMs = Math.round(d.now() - started);
      const usage: CompleteUsage = {
        input: response.usage?.input ?? 0,
        output: response.usage?.output ?? 0,
        cacheRead: response.usage?.cacheRead ?? 0,
        cacheWrite: response.usage?.cacheWrite ?? 0,
        cost: response.usage?.cost?.total ?? 0,
      };
      // 失败的请求也可能已计费：有 usage 就记账
      if (usage.cost > 0 || response.stopReason !== 'error') {
        recordSpend({
          runId: request.runId,
          purpose: request.purpose,
          model: label,
          cost: usage.cost,
          inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
          outputTokens: usage.output,
        });
      }
      if (response.stopReason === 'error' || response.stopReason === 'aborted') {
        // 错误文本可能回显请求内容，再脱敏一次
        throw new Error(`模型调用失败：${redact(response.errorMessage ?? response.stopReason)}`);
      }
      return {
        message: {
          content: response.content.filter(
            (p) => p.type === 'text' || p.type === 'toolCall' || p.type === 'thinking'
          ) as AuditPart[],
          stopReason: response.stopReason,
        },
        usage,
        model: label,
        latencyMs,
        redactedPayloadHash,
      };
    }
  };
}

/** 默认客户端：项目默认模型 + 本机凭据 */
export const complete = createModelClient();
