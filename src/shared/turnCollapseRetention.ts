/**
 * 持久化轮次折叠覆盖的保留时长：过期后启动/读取/写入时自动清理。
 * 0 表示永不过期；默认 30 天，够覆盖常用会话的返回间隔，又不会长期保留陈旧记录。
 */
export const TURN_COLLAPSE_RETENTION_DAYS = [1, 7, 30, 0] as const;

export type TurnCollapseRetentionDays = (typeof TURN_COLLAPSE_RETENTION_DAYS)[number];

export const DEFAULT_TURN_COLLAPSE_RETENTION_DAYS: TurnCollapseRetentionDays = 30;

export function isTurnCollapseRetentionDays(value: unknown): value is TurnCollapseRetentionDays {
  return (
    typeof value === 'number' && (TURN_COLLAPSE_RETENTION_DAYS as readonly number[]).includes(value)
  );
}

export function normalizeTurnCollapseRetentionDays(value: unknown): TurnCollapseRetentionDays {
  return isTurnCollapseRetentionDays(value) ? value : DEFAULT_TURN_COLLAPSE_RETENTION_DAYS;
}

/** 保留时长对应的毫秒数；0（永不过期）返回 null。 */
export function turnCollapseRetentionMs(days: unknown): number | null {
  const normalized = normalizeTurnCollapseRetentionDays(days);
  return normalized === 0 ? null : normalized * 24 * 60 * 60 * 1000;
}
