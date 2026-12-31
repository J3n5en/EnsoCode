/** 0 表示从第一步起只显示摘要；正数保留等待已完成步骤的行为。 */
export const LIVE_ACTIVITY_FOLD_DELAY_SEC_MIN = 0;
export const LIVE_ACTIVITY_FOLD_DELAY_SEC_MAX = 60;
export const DEFAULT_LIVE_ACTIVITY_FOLD_DELAY_SEC = 0;

export function liveActivityFoldDelaySec(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value))
    return DEFAULT_LIVE_ACTIVITY_FOLD_DELAY_SEC;
  if (value < LIVE_ACTIVITY_FOLD_DELAY_SEC_MIN) return LIVE_ACTIVITY_FOLD_DELAY_SEC_MIN;
  if (value > LIVE_ACTIVITY_FOLD_DELAY_SEC_MAX) return LIVE_ACTIVITY_FOLD_DELAY_SEC_MAX;
  return value;
}

export function liveActivityFoldDelayMs(value: unknown): number {
  return liveActivityFoldDelaySec(value) * 1000;
}
