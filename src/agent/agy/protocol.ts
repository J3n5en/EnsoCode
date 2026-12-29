import type {
  AgyConfigOption,
  AgyContextUsage,
  AgyModeInfo,
  AgyPermissionRequest,
} from '@shared/agy/types';
import { agyVersionAtLeast } from '@shared/agy/version';

/** agy 1.5.18 不报 mcpCapabilities，但 session/new 里的 HTTP MCP 照样接（见计划文档 Live findings）。 */
const HTTP_MCP_SINCE = '1.5.18';
/** agy 1.5.23 起支持 ACP session/fork。 */
const SESSION_FORK_SINCE = '1.5.23';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseInitialize(result: unknown):
  | {
      version: string;
      canAppendSystemPrompt: boolean;
      httpMcp: boolean;
      canForkSession: boolean;
    }
  | undefined {
  const root = record(result);
  const info = record(root?.agentInfo);
  const version = typeof info?.version === 'string' ? info.version : '';
  if (!version) return undefined;
  const capabilities = record(root?.agentCapabilities);
  const meta = record(record(capabilities?._meta)?.antigravity);
  const systemPrompt = record(meta?.systemPrompt);
  const httpMcp =
    record(capabilities?.mcpCapabilities)?.http === true ||
    agyVersionAtLeast(version, HTTP_MCP_SINCE);
  const sessionCaps =
    record(capabilities?.sessionCapabilities) ?? record(capabilities?.session_capabilities);
  const canForkSession =
    record(sessionCaps?.fork) !== undefined || agyVersionAtLeast(version, SESSION_FORK_SINCE);
  return {
    version,
    canAppendSystemPrompt: systemPrompt?.append === true,
    httpMcp,
    canForkSession,
  };
}

function selectOptions(value: unknown): AgyConfigOption['options'] {
  if (!Array.isArray(value)) return [];
  const options: AgyConfigOption['options'] = [];
  for (const entry of value) {
    const row = record(entry);
    if (!row || typeof row.value !== 'string' || !row.value) continue;
    options.push({
      value: row.value,
      name: typeof row.name === 'string' && row.name ? row.name : row.value,
    });
  }
  return options;
}

export function parseSessionSetup(result: unknown):
  | {
      sessionId: string;
      configOptions: AgyConfigOption[];
      modes: AgyModeInfo[];
      currentModeId?: string;
    }
  | undefined {
  const root = record(result);
  const sessionId = typeof root?.sessionId === 'string' ? root.sessionId : '';
  if (!sessionId) return undefined;
  const configOptions: AgyConfigOption[] = [];
  if (Array.isArray(root?.configOptions)) {
    for (const entry of root.configOptions) {
      const row = record(entry);
      const id = row && typeof row.id === 'string' ? row.id : '';
      if (!id || row?.type !== 'select') continue;
      configOptions.push({
        id,
        type: 'select',
        options: selectOptions(row?.options),
        ...(typeof row?.category === 'string' ? { category: row.category } : {}),
        ...(typeof row?.currentValue === 'string' ? { currentValue: row.currentValue } : {}),
      });
    }
  }
  const modesRoot = record(root?.modes);
  const modes: AgyModeInfo[] = [];
  if (Array.isArray(modesRoot?.availableModes)) {
    for (const entry of modesRoot.availableModes) {
      const row = record(entry);
      if (!row || typeof row.id !== 'string') continue;
      modes.push({ id: row.id, ...(typeof row.name === 'string' ? { name: row.name } : {}) });
    }
  }
  return {
    sessionId,
    configOptions,
    modes,
    ...(typeof modesRoot?.currentModeId === 'string'
      ? { currentModeId: modesRoot.currentModeId }
      : {}),
  };
}

export function configValue(options: readonly AgyConfigOption[], id: string): string | undefined {
  return options.find((option) => option.id === id)?.currentValue;
}

export function thinkingValues(options: readonly AgyConfigOption[]): string[] {
  const option = options.find(
    (entry) => entry.id === 'thought_level' || entry.category === 'thought_level'
  );
  return option?.options.map((entry) => entry.value) ?? [];
}

export interface AgyTurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  /** agy 报的当前上下文占用（最后一个 usage_update.used），与这一轮的计费累加不是同一个数 */
  contextTokens?: number;
}

/**
 * 一轮回复给 pi 的 usage，两组数各归各位。
 * 计费/统计取 PromptResponse.usage：它是一轮 agy 内部所有模型调用的累加，inputTokens 是未缓存输入、
 * cachedReadTokens/cachedWriteTokens 是缓存读写、outputTokens 是输出。input 只放未缓存输入，缓存走
 * cacheRead/cacheWrite（anthropic/qoder 的字段约定）。Enso 的计费与统计只读这四项。
 * 上下文占用取最后一个 usage_update 的 used（真实会话里整轮累加能到 5.3M，当占用会误判溢出）：
 * Enso 的 calculateContextTokens / calculatePromptTokens 读 contextTokens；pi 的 getContextUsage、
 * 切模型后的阈值压缩和持续记忆的进度时钟读 totalTokens，所以 totalTokens 也放 used。
 * 没有 usage_update（或 used 为 0）时全给 0：pi 和 Enso 都会跳过这条、回落到估算。
 */
type AgyUsageKey = 'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens';

export function agyTurnUsage(
  context: AgyContextUsage | undefined,
  responses: readonly unknown[]
): AgyTurnUsage {
  const used = context?.used ?? 0;
  if (!(used > 0)) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  const sum = (key: AgyUsageKey) => {
    let total = 0;
    for (const response of responses) {
      const value = record(record(response)?.usage)?.[key];
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) total += value;
    }
    return total;
  };
  return {
    input: sum('inputTokens'),
    output: sum('outputTokens'),
    cacheRead: sum('cachedReadTokens'),
    cacheWrite: sum('cachedWriteTokens'),
    totalTokens: used,
    contextTokens: used,
  };
}

export function parsePermissionRequest(params: unknown): AgyPermissionRequest | undefined {
  const root = record(params);
  const toolCall = record(root?.toolCall);
  const toolCallId = typeof toolCall?.toolCallId === 'string' ? toolCall.toolCallId : '';
  if (!toolCallId || !Array.isArray(root?.options)) return undefined;
  const options = [];
  for (const entry of root.options) {
    const row = record(entry);
    if (!row || typeof row.optionId !== 'string' || typeof row.kind !== 'string') continue;
    options.push({
      optionId: row.optionId,
      kind: row.kind,
      ...(typeof row.name === 'string' ? { name: row.name } : {}),
    });
  }
  return {
    toolCall: {
      toolCallId,
      ...(typeof toolCall?.name === 'string' ? { name: toolCall.name } : {}),
      ...(typeof toolCall?.title === 'string' ? { title: toolCall.title } : {}),
      ...(typeof toolCall?.kind === 'string' ? { kind: toolCall.kind } : {}),
      ...(toolCall?.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
    },
    options,
  };
}
