/**
 * 后台压缩（实验）：上下文用到压缩阈值的 ratio 时，后台提前生成摘要；
 * 真正压缩时校验通过就直接换入，否则回退同步压缩。
 */
export interface BackgroundCompaction {
  enabled: boolean;
  /** 相对 pi 自动压缩阈值（窗口 − reserveTokens）的比例，闭区间 [MIN, MAX] */
  ratio: number;
  /** Claude 直连模型改由 Anthropic 原生压缩生成摘要；enabled 为 false 时无效 */
  claudeNative: boolean;
}

export const MIN_BACKGROUND_COMPACTION_RATIO = 0.5;
export const MAX_BACKGROUND_COMPACTION_RATIO = 0.9;
/** 输出预留上限（32k tokens），避免超大 maxOutput 模型把触发阈值压得过低 */
export const MAX_COMPACTION_OUTPUT_RESERVE = 32_768;
export const DEFAULT_COMPACTION_OUTPUT_RESERVE = 16_384;

export const DEFAULT_BACKGROUND_COMPACTION: BackgroundCompaction = {
  enabled: false,
  ratio: 0.65,
  claudeNative: false,
};

/**
 * 计算上下文压缩触发阈值：min(window * ratio, window - min(outputReserve, 32k))。
 * 在大窗口模型上按比例触发，在小窗口模型上由输出预留兜底，且输出预留封顶 32k。
 */
export function computeCompactionThreshold(
  contextWindow: number,
  ratio: number,
  outputReserve: number = DEFAULT_COMPACTION_OUTPUT_RESERVE
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  const clampedRatio = Number.isFinite(ratio) ? Math.min(1, Math.max(0.1, ratio)) : 0.85;
  const rawReserve =
    Number.isFinite(outputReserve) && outputReserve >= 0
      ? outputReserve
      : DEFAULT_COMPACTION_OUTPUT_RESERVE;
  const cappedReserve = Math.min(rawReserve, MAX_COMPACTION_OUTPUT_RESERVE);
  return Math.max(
    0,
    Math.floor(Math.min(contextWindow * clampedRatio, contextWindow - cappedReserve))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEnabled(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function parseRatio(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= MIN_BACKGROUND_COMPACTION_RATIO &&
    value <= MAX_BACKGROUND_COMPACTION_RATIO
    ? value
    : null;
}

const KEYS = new Set(['enabled', 'ratio', 'claudeNative']);

/** 严格校验（IPC、配置同步、CLI）：enabled、ratio 必填，claudeNative 缺省为 false，不收其他键 */
export function parseBackgroundCompaction(value: unknown): BackgroundCompaction | null {
  if (!isRecord(value)) return null;
  if (!Object.keys(value).every((key) => KEYS.has(key))) return null;
  const enabled = parseEnabled(value.enabled);
  const ratio = parseRatio(value.ratio);
  const claudeNative = 'claudeNative' in value ? parseEnabled(value.claudeNative) : false;
  return enabled !== null && ratio !== null && claudeNative !== null
    ? { enabled, ratio, claudeNative }
    : null;
}

/** 宽松读取（已落盘的设置）：缺字段或坏字段逐项回落默认值 */
export function normalizeBackgroundCompaction(value: unknown): BackgroundCompaction {
  const source = isRecord(value) ? value : {};
  return {
    enabled: parseEnabled(source.enabled) ?? DEFAULT_BACKGROUND_COMPACTION.enabled,
    ratio: parseRatio(source.ratio) ?? DEFAULT_BACKGROUND_COMPACTION.ratio,
    claudeNative: parseEnabled(source.claudeNative) ?? DEFAULT_BACKGROUND_COMPACTION.claudeNative,
  };
}
