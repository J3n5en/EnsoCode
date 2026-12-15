/**
 * 后台压缩（实验）：上下文用到压缩阈值的 ratio 时，后台提前生成摘要；
 * 真正压缩时校验通过就直接换入，否则回退同步压缩。
 */
export interface BackgroundCompaction {
  enabled: boolean;
  /** 相对 pi 自动压缩阈值（窗口 − reserveTokens）的比例，闭区间 [MIN, MAX] */
  ratio: number;
}

export const MIN_BACKGROUND_COMPACTION_RATIO = 0.5;
export const MAX_BACKGROUND_COMPACTION_RATIO = 0.9;

export const DEFAULT_BACKGROUND_COMPACTION: BackgroundCompaction = {
  enabled: false,
  ratio: 0.65,
};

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

/** 严格校验（IPC、配置同步、CLI）：恰好 enabled 与 ratio 两个键且都合法 */
export function parseBackgroundCompaction(value: unknown): BackgroundCompaction | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.every((key) => key === 'enabled' || key === 'ratio')) return null;
  const enabled = parseEnabled(value.enabled);
  const ratio = parseRatio(value.ratio);
  return enabled !== null && ratio !== null ? { enabled, ratio } : null;
}

/** 宽松读取（已落盘的设置）：缺字段或坏字段逐项回落默认值 */
export function normalizeBackgroundCompaction(value: unknown): BackgroundCompaction {
  const source = isRecord(value) ? value : {};
  return {
    enabled: parseEnabled(source.enabled) ?? DEFAULT_BACKGROUND_COMPACTION.enabled,
    ratio: parseRatio(source.ratio) ?? DEFAULT_BACKGROUND_COMPACTION.ratio,
  };
}
