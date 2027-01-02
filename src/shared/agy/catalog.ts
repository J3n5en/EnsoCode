import type { ThinkingLevel } from '../types/agent';
import { THINKING_LEVELS } from '../types/agentConstants';
import {
  AGY_DEFAULT_MODEL_ID,
  AGY_MIN_VERSION,
  AGY_PROVIDER_ID,
  SIGNED_OUT_NO_BROWSER,
} from './constants';
import type { AgyAuthStatus, AgyModelOption } from './types';
import { agyVersionAtLeast, parseAgyVersion } from './version';

const THINKING_RANK = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const LEVEL_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i;

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

function normalizeThinkingLevels(values: readonly unknown[]): ThinkingLevel[] | undefined {
  const seen = new Set<ThinkingLevel>();
  for (const value of values) {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (isThinkingLevel(normalized)) seen.add(normalized);
  }
  if (seen.size === 0) return undefined;
  return THINKING_LEVELS.filter((level) => seen.has(level));
}

function levelsByModelFromAvailable(available: unknown): Map<string, ThinkingLevel[]> {
  const collected = new Map<string, Set<ThinkingLevel>>();
  for (const entry of Array.isArray(available) ? available : []) {
    const row = record(entry);
    const id = typeof row?.modelId === 'string' ? row.modelId : '';
    const match = LEVEL_SUFFIX_RE.exec(id);
    if (!match) continue;
    const baseId = id.slice(0, match.index);
    const level = match[1]!.toLowerCase();
    if (!isThinkingLevel(level)) continue;
    let set = collected.get(baseId);
    if (!set) {
      set = new Set<ThinkingLevel>();
      collected.set(baseId, set);
    }
    set.add(level);
  }
  const result = new Map<string, ThinkingLevel[]>();
  for (const [id, set] of collected) {
    result.set(
      id,
      THINKING_LEVELS.filter((level) => set.has(level))
    );
  }
  return result;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function selectOptions(option: Record<string, unknown>): AgyModelOption[] {
  if (!Array.isArray(option.options)) return [];
  const models: AgyModelOption[] = [];
  for (const entry of option.options) {
    const row = record(entry);
    if (!row || typeof row.value !== 'string' || !row.value) continue;
    models.push({
      id: row.value,
      name: typeof row.name === 'string' && row.name ? row.name : row.value,
    });
  }
  return models;
}

/** 模型目录用 configOptions 里 id 为 model 的 select。没有时才用 availableModels。 */
export function modelsFromSessionResult(result: unknown): AgyModelOption[] {
  const root = record(result);
  const options = Array.isArray(root?.configOptions) ? root.configOptions : [];
  const available = record(root?.models);
  const levelsByModel = levelsByModelFromAvailable(available?.availableModels);
  let currentModelId = '';
  let currentThoughtLevels: ThinkingLevel[] | undefined;
  for (const option of options) {
    const row = record(option);
    if (row?.id === 'model' && typeof row.currentValue === 'string') {
      currentModelId = row.currentValue;
    }
    if (
      (row?.id === 'thought_level' || row?.category === 'thought_level') &&
      row.type === 'select'
    ) {
      currentThoughtLevels = normalizeThinkingLevels(selectOptions(row).map((entry) => entry.id));
    }
  }
  for (const option of options) {
    const row = record(option);
    if (row?.id === 'model' && row.type === 'select') {
      const models = selectOptions(row).map((model) => {
        const levels =
          levelsByModel.get(model.id) ??
          (model.id === currentModelId ? currentThoughtLevels : undefined);
        return levels ? { ...model, thinkingLevels: levels } : model;
      });
      if (models.length > 0) return models;
    }
  }
  if (!Array.isArray(available?.availableModels)) return [];
  const models: AgyModelOption[] = [];
  for (const entry of available.availableModels) {
    const row = record(entry);
    const id = typeof row?.modelId === 'string' ? row.modelId : '';
    if (!id) continue;
    models.push({ id, name: typeof row?.name === 'string' && row.name ? row.name : id });
  }
  return models;
}

export function isSignedOutError(code: number | undefined, message: string | undefined): boolean {
  if (code === -32000) {
    const normalized = (message ?? '').trim().toLowerCase();
    return normalized !== 'connection closed' && !normalized.startsWith('connection closed\n');
  }
  return code === -32603 && (message ?? '').startsWith(SIGNED_OUT_NO_BROWSER);
}

export function classifyAuthProbe(input: {
  found: boolean;
  version?: string;
  sessionId?: string;
  result?: unknown;
  errorCode?: number;
  errorMessage?: string;
  timedOut?: boolean;
}): AgyAuthStatus {
  if (!input.found) return { status: 'not-installed' };
  if (input.timedOut) return { status: 'unknown' };
  const version = input.version ?? '';
  if (!parseAgyVersion(version) || !agyVersionAtLeast(version, AGY_MIN_VERSION)) {
    return version ? { status: 'too-old', version } : { status: 'unknown' };
  }
  if (input.sessionId) {
    return { status: 'signed-in', version, models: modelsFromSessionResult(input.result) };
  }
  if (isSignedOutError(input.errorCode, input.errorMessage))
    return { status: 'signed-out', version };
  return { status: 'unknown' };
}

export function modelToSet(modelId: string, models: readonly AgyModelOption[]): string | undefined {
  if (
    modelId === AGY_DEFAULT_MODEL_ID ||
    modelId === `${AGY_PROVIDER_ID}/${AGY_DEFAULT_MODEL_ID}`
  ) {
    return undefined;
  }
  const bare = modelId.startsWith(`${AGY_PROVIDER_ID}/`)
    ? modelId.slice(AGY_PROVIDER_ID.length + 1)
    : modelId;
  return models.some((model) => model.id === bare) ? bare : undefined;
}

export function nearestThinking(level: string, options: readonly string[]): string | undefined {
  if (options.length === 0) return undefined;
  if (options.includes(level)) return level;
  const wanted = THINKING_RANK.indexOf(level);
  if (wanted < 0) return options[0];
  let best = options[0];
  let bestRank = THINKING_RANK.indexOf(best);
  let distance = Number.POSITIVE_INFINITY;
  for (const option of options) {
    const rank = THINKING_RANK.indexOf(option);
    if (rank < 0) continue;
    const next = Math.abs(rank - wanted);
    if (next < distance || (next === distance && rank > bestRank)) {
      distance = next;
      best = option;
      bestRank = rank;
    }
  }
  return best;
}

/** IPC 返回值按 unknown 收窄：形状不对一律当 unknown。 */
export function parseAgyAuthStatus(value: unknown): AgyAuthStatus {
  const row = record(value);
  const version = typeof row?.version === 'string' ? row.version : '';
  switch (row?.status) {
    case 'signed-in': {
      if (!version) break;
      return { status: 'signed-in', version, models: parseAgyModels(row.models) };
    }
    case 'signed-out':
      return version ? { status: 'signed-out', version } : { status: 'unknown' };
    case 'too-old':
      return version ? { status: 'too-old', version } : { status: 'unknown' };
    case 'not-installed':
      return { status: 'not-installed' };
  }
  return { status: 'unknown' };
}

/**
 * 两次探测结果是否等价：状态种类相同；带版本的种类版本也相同；
 * signed-in 还要模型清单相同（按 id+name 比较，与顺序无关——账号切换只换内容不换顺序时也算同一账号）。
 */
export function sameAgyAuth(a: AgyAuthStatus, b: AgyAuthStatus): boolean {
  if (a.status !== b.status) return false;
  if ('version' in a && 'version' in b && a.version !== b.version) return false;
  if (a.status === 'signed-in' && b.status === 'signed-in') {
    if (a.models.length !== b.models.length) return false;
    const names = new Map(b.models.map((model) => [model.id, model.name]));
    const levels = new Map(
      b.models.map((model) => [model.id, model.thinkingLevels?.join(',') ?? ''])
    );
    return a.models.every(
      (model) =>
        names.get(model.id) === model.name &&
        levels.get(model.id) === (model.thinkingLevels?.join(',') ?? '')
    );
  }
  return true;
}

/** 模型清单（IPC 返回值、落盘缓存）按 unknown 收窄：不是数组当空，坏条目丢掉。 */
export function parseAgyModels(value: unknown): AgyModelOption[] {
  const models: AgyModelOption[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    const model = record(entry);
    if (typeof model?.id !== 'string' || !model.id) continue;
    const thinkingLevels = Array.isArray(model.thinkingLevels)
      ? normalizeThinkingLevels(model.thinkingLevels)
      : undefined;
    models.push({
      id: model.id,
      name: typeof model.name === 'string' && model.name ? model.name : model.id,
      ...(thinkingLevels ? { thinkingLevels } : {}),
    });
  }
  return models;
}

/**
 * picker 与 worker 共用的 agy 模型口径（「默认」由 agySettingsProvider 另补）。
 * 登录探测用实时清单；状态未知（启动后未探测、探测超时）用上次登录探测落盘的清单；
 * 明确未登录 / 未安装 / 版本过旧时不提供，存量会话引用的模型走现有「不可用模型」表现。
 */
export function offeredAgyModels(
  status: AgyAuthStatus,
  persisted: readonly AgyModelOption[]
): AgyModelOption[] {
  if (status.status === 'signed-in') return status.models;
  return status.status === 'unknown' ? [...persisted] : [];
}
