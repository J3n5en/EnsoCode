import type { NativeCompactionCapabilityStore, NativeCompactionOptions } from './types';

export type NativeCompactionApi = 'anthropic-messages' | 'openai-responses';

export const ANTHROPIC_COMPACT_BETA = 'compact-2026-01-12';
export const ANTHROPIC_DEFAULT_VERSION = '2023-06-01';
export const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

/** 端点或模型不支持原生 compaction 能力时返回的 HTTP 状态码 */
export const UNSUPPORTED_NATIVE_COMPACTION_STATUSES = new Set<number>([400, 404, 422]);

export interface UnavailableNativeCompactionRecord {
  readonly status: number;
  readonly reason?: string;
  readonly recordedAt: number;
}

export interface NativeCompactionTarget {
  readonly api: NativeCompactionApi;
  readonly endpoint: string;
  readonly modelId: string;
}

export interface NativeCompactionModelLike {
  readonly api?: string;
  readonly id?: string;
  readonly provider?: string;
  readonly baseUrl?: string;
  readonly headers?: Record<string, string>;
}

export interface NativeCompactionAuthLike {
  readonly ok: boolean;
  readonly apiKey?: string;
  readonly headers?: Record<string, string>;
  readonly baseUrl?: string;
}

export interface NativeCompactionAttemptParams {
  readonly model: NativeCompactionModelLike;
  readonly prompt: string;
  readonly instructions: string;
  readonly maxTokens: number;
  readonly signal: AbortSignal;
  readonly resolveAuth?: () => Promise<NativeCompactionAuthLike | undefined>;
  readonly fetch?: typeof fetch;
  readonly capabilityCache?: NativeCompactionCapabilityStore;
}

export type NativeCompactionAttempt =
  | {
      readonly ok: true;
      readonly api: NativeCompactionApi;
      readonly endpoint: string;
      readonly modelId: string;
      readonly summary?: string;
      readonly encryptedContent?: string;
    }
  | {
      readonly ok: false;
      readonly fallback: true;
      readonly reason:
        | 'unsupported_api'
        | 'cached_unavailable'
        | 'auth_unavailable'
        | 'http_unsupported'
        | 'http_error'
        | 'empty_response'
        | 'network_error';
      readonly status?: number;
      readonly rememberedUnavailable?: boolean;
    }
  | {
      readonly ok: false;
      readonly fallback: false;
      readonly reason: 'aborted';
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNativeCompactionApi(api: unknown): api is NativeCompactionApi {
  return api === 'anthropic-messages' || api === 'openai-responses';
}

export function resolveNativeCompactionOptions(
  option: boolean | NativeCompactionOptions | undefined
): NativeCompactionOptions | undefined {
  if (!option) return undefined;
  if (option === true) return { enabled: true };
  if (option.enabled === false) return undefined;
  return { ...option, enabled: true };
}

export function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.origin.toLowerCase()}${pathname}`;
  } catch {
    return trimmed;
  }
}

export function nativeCompactionCacheKey(endpoint: string, modelId: string): string {
  return `${normalizeEndpointUrl(endpoint)}::${modelId.trim()}`;
}

export class NativeCompactionCapabilityCache implements NativeCompactionCapabilityStore {
  private readonly unavailable = new Map<string, UnavailableNativeCompactionRecord>();

  isUnavailable(endpoint: string, modelId: string): boolean {
    return this.unavailable.has(nativeCompactionCacheKey(endpoint, modelId));
  }

  getUnavailable(endpoint: string, modelId: string): UnavailableNativeCompactionRecord | undefined {
    return this.unavailable.get(nativeCompactionCacheKey(endpoint, modelId));
  }

  markUnavailable(endpoint: string, modelId: string, status: number, reason?: string): void {
    this.unavailable.set(nativeCompactionCacheKey(endpoint, modelId), {
      status,
      ...(reason ? { reason } : {}),
      recordedAt: Date.now(),
    });
  }

  clear(): void {
    this.unavailable.clear();
  }

  size(): number {
    return this.unavailable.size;
  }
}

export const defaultNativeCompactionCache = new NativeCompactionCapabilityCache();

export function clearDefaultNativeCompactionCache(): void {
  defaultNativeCompactionCache.clear();
}

export function resolveNativeCompactionTarget(
  model: NativeCompactionModelLike,
  authBaseUrl?: string
): NativeCompactionTarget | null {
  if (!isNativeCompactionApi(model.api)) return null;
  const modelId = model.id?.trim();
  if (!modelId) return null;

  const rawBase = (authBaseUrl ?? model.baseUrl ?? '').trim().replace(/\/+$/, '');

  if (model.api === 'anthropic-messages') {
    const base = normalizeEndpointUrl(rawBase || DEFAULT_ANTHROPIC_BASE_URL);
    const endpoint = base.endsWith('/v1/messages')
      ? base
      : base.endsWith('/v1')
        ? `${base}/messages`
        : `${base}/v1/messages`;
    return { api: 'anthropic-messages', endpoint, modelId };
  }

  const base = normalizeEndpointUrl(rawBase || DEFAULT_OPENAI_BASE_URL);
  const endpoint = base.endsWith('/responses/compact')
    ? base
    : base.endsWith('/responses')
      ? `${base}/compact`
      : `${base}/responses/compact`;
  return { api: 'openai-responses', endpoint, modelId };
}

function setHeaderIfAbsent(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase();
  const exists = Object.keys(headers).some((k) => k.toLowerCase() === lower);
  if (!exists) headers[name] = value;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function mergeAnthropicBetaHeader(headers: Record<string, string>, beta: string): void {
  const existingKey = Object.keys(headers).find((k) => k.toLowerCase() === 'anthropic-beta');
  if (!existingKey) {
    headers['anthropic-beta'] = beta;
    return;
  }
  const parts = headers[existingKey]!.split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.includes(beta)) parts.push(beta);
  headers[existingKey] = parts.join(',');
}

function buildRequestHeaders(
  api: NativeCompactionApi,
  modelHeaders: Record<string, string> | undefined,
  authHeaders: Record<string, string> | undefined,
  apiKey: string | undefined
): Record<string, string> {
  const headers: Record<string, string> = {
    ...(modelHeaders ?? {}),
    ...(authHeaders ?? {}),
  };
  setHeaderIfAbsent(headers, 'content-type', 'application/json');

  if (api === 'anthropic-messages') {
    mergeAnthropicBetaHeader(headers, ANTHROPIC_COMPACT_BETA);
    setHeaderIfAbsent(headers, 'anthropic-version', ANTHROPIC_DEFAULT_VERSION);
    if (apiKey && !hasHeader(headers, 'x-api-key') && !hasHeader(headers, 'authorization')) {
      headers['x-api-key'] = apiKey;
    }
  } else if (apiKey && !hasHeader(headers, 'authorization')) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  return headers;
}

export function extractAnthropicCompactionResult(
  body: unknown
): { summary?: string; encryptedContent?: string } | null {
  if (!isRecord(body)) return null;
  const content = body.content;
  if (!Array.isArray(content)) return null;

  const compactionParts: string[] = [];
  const textParts: string[] = [];

  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'compaction' && typeof block.content === 'string' && block.content.trim()) {
      compactionParts.push(block.content.trim());
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      textParts.push(block.text.trim());
    }
  }

  if (compactionParts.length > 0) {
    return { summary: compactionParts.join('\n\n') };
  }
  if (textParts.length > 0) {
    return { summary: textParts.join('\n\n') };
  }
  return null;
}

export function extractOpenAICompactionResult(
  body: unknown
): { summary?: string; encryptedContent?: string } | null {
  if (!isRecord(body)) return null;

  const summaryParts: string[] = [];
  let encryptedContent: string | undefined;

  if (typeof body.summary === 'string' && body.summary.trim()) {
    summaryParts.push(body.summary.trim());
  }

  if (Array.isArray(body.output)) {
    for (const item of body.output) {
      if (!isRecord(item)) continue;
      if (item.type === 'compaction') {
        if (typeof item.encrypted_content === 'string' && item.encrypted_content.trim()) {
          encryptedContent = item.encrypted_content.trim();
        }
        if (typeof item.summary === 'string' && item.summary.trim()) {
          summaryParts.push(item.summary.trim());
        } else if (typeof item.content === 'string' && item.content.trim()) {
          summaryParts.push(item.content.trim());
        }
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (!isRecord(part)) continue;
          if (
            (part.type === 'output_text' || part.type === 'text') &&
            typeof part.text === 'string' &&
            part.text.trim()
          ) {
            summaryParts.push(part.text.trim());
          }
        }
      } else if (
        (item.type === 'output_text' || item.type === 'text') &&
        typeof item.text === 'string' &&
        item.text.trim()
      ) {
        summaryParts.push(item.text.trim());
      }
    }
  }

  const summary = summaryParts.length > 0 ? summaryParts.join('\n\n') : undefined;
  if (!summary && !encryptedContent) return null;
  return { ...(summary ? { summary } : {}), ...(encryptedContent ? { encryptedContent } : {}) };
}

export async function attemptNativeCompaction(
  params: NativeCompactionAttemptParams
): Promise<NativeCompactionAttempt> {
  const { model, prompt, instructions, maxTokens, signal } = params;
  if (!isNativeCompactionApi(model.api)) {
    return { ok: false, fallback: true, reason: 'unsupported_api' };
  }

  let auth: NativeCompactionAuthLike | undefined;
  if (params.resolveAuth) {
    try {
      auth = await params.resolveAuth();
    } catch {
      return { ok: false, fallback: true, reason: 'auth_unavailable' };
    }
    if (auth && !auth.ok) {
      return { ok: false, fallback: true, reason: 'auth_unavailable' };
    }
  }

  const target = resolveNativeCompactionTarget(model, auth?.baseUrl);
  if (!target) {
    return { ok: false, fallback: true, reason: 'unsupported_api' };
  }

  const cache = params.capabilityCache ?? defaultNativeCompactionCache;
  if (cache.isUnavailable(target.endpoint, target.modelId)) {
    return { ok: false, fallback: true, reason: 'cached_unavailable' };
  }

  const headers = buildRequestHeaders(target.api, model.headers, auth?.headers, auth?.apiKey);
  const requestBody =
    target.api === 'anthropic-messages'
      ? {
          model: target.modelId,
          max_tokens: maxTokens,
          messages: [{ role: 'user', content: prompt }],
          context_management: {
            edits: [
              {
                type: 'compact_20260112',
                trigger: { type: 'input_tokens', value: 1 },
                instructions,
              },
            ],
          },
        }
      : {
          model: target.modelId,
          input: [{ role: 'user', content: prompt }],
          instructions,
        };

  const fetchImpl = params.fetch ?? globalThis.fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(target.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      signal,
    });
  } catch {
    if (signal.aborted) return { ok: false, fallback: false, reason: 'aborted' };
    return { ok: false, fallback: true, reason: 'network_error' };
  }

  if (UNSUPPORTED_NATIVE_COMPACTION_STATUSES.has(response.status)) {
    cache.markUnavailable(target.endpoint, target.modelId, response.status, response.statusText);
    return {
      ok: false,
      fallback: true,
      reason: 'http_unsupported',
      status: response.status,
      rememberedUnavailable: true,
    };
  }

  if (!response.ok) {
    return {
      ok: false,
      fallback: true,
      reason: 'http_error',
      status: response.status,
      rememberedUnavailable: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    if (signal.aborted) return { ok: false, fallback: false, reason: 'aborted' };
    return { ok: false, fallback: true, reason: 'empty_response' };
  }

  const extracted =
    target.api === 'anthropic-messages'
      ? extractAnthropicCompactionResult(parsed)
      : extractOpenAICompactionResult(parsed);

  if (!extracted) {
    return { ok: false, fallback: true, reason: 'empty_response' };
  }

  return {
    ok: true,
    api: target.api,
    endpoint: target.endpoint,
    modelId: target.modelId,
    ...(extracted.summary ? { summary: extracted.summary } : {}),
    ...(extracted.encryptedContent ? { encryptedContent: extracted.encryptedContent } : {}),
  };
}
