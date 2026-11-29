/**
 * 持续记忆主动压缩的触发点：按会话模型窗口的比例，或一个固定的估算 token 数。
 * 两个值都存着，切换模式时不丢另一边的取值。
 */
export const CONTINUOUS_MEMORY_TRIGGER_MODES = ['ratio', 'calibrated'] as const;

export type ContinuousMemoryTriggerMode = (typeof CONTINUOUS_MEMORY_TRIGGER_MODES)[number];

export interface ContinuousMemoryTrigger {
  mode: ContinuousMemoryTriggerMode;
  /** 开区间 (0, 1)：0 永远不触发，1 已经没有给回复留的空间 */
  ratio: number;
  /** 正整数，估算源 token */
  tokens: number;
}

export const DEFAULT_CONTINUOUS_MEMORY_TRIGGER: ContinuousMemoryTrigger = {
  mode: 'ratio',
  ratio: 0.5,
  tokens: 81_000,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMode(value: unknown): ContinuousMemoryTriggerMode | null {
  return typeof value === 'string' &&
    (CONTINUOUS_MEMORY_TRIGGER_MODES as readonly string[]).includes(value)
    ? (value as ContinuousMemoryTriggerMode)
    : null;
}

function parseRatio(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1
    ? value
    : null;
}

function parseTokens(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** 严格校验（IPC、配置同步、CLI）：任何字段不合法都拒绝 */
export function parseContinuousMemoryTrigger(value: unknown): ContinuousMemoryTrigger | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 3 ||
    !keys.every((key) => key === 'mode' || key === 'ratio' || key === 'tokens')
  )
    return null;
  const mode = parseMode(value.mode);
  const ratio = parseRatio(value.ratio);
  const tokens = parseTokens(value.tokens);
  return mode && ratio !== null && tokens !== null ? { mode, ratio, tokens } : null;
}

/** 宽松读取（已落盘的设置）：缺字段或坏字段逐项回落默认值 */
export function normalizeContinuousMemoryTrigger(value: unknown): ContinuousMemoryTrigger {
  const source = isRecord(value) ? value : {};
  return {
    mode: parseMode(source.mode) ?? DEFAULT_CONTINUOUS_MEMORY_TRIGGER.mode,
    ratio: parseRatio(source.ratio) ?? DEFAULT_CONTINUOUS_MEMORY_TRIGGER.ratio,
    tokens: parseTokens(source.tokens) ?? DEFAULT_CONTINUOUS_MEMORY_TRIGGER.tokens,
  };
}

/** 与 vendor 的 resolveCompactAfterTokens 同一口径：窗口未知时回落固定阈值 */
export function continuousMemoryThreshold(
  trigger: ContinuousMemoryTrigger,
  contextWindow: number | undefined
): number {
  if (trigger.mode === 'ratio' && typeof contextWindow === 'number' && contextWindow > 0) {
    return Math.max(1, Math.floor(contextWindow * trigger.ratio));
  }
  return trigger.tokens;
}
