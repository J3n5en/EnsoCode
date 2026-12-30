/**
 * 旧轮次按时长默认折叠：可选项和默认值。
 * 与「完成后自动折叠轮次」是两个独立开关，这个开关默认关闭。
 */
export const AUTO_COLLAPSE_OLD_TURNS_HOURS = [1, 6, 24, 72, 168, 720] as const;
export type AutoCollapseOldTurnsHours = (typeof AUTO_COLLAPSE_OLD_TURNS_HOURS)[number];
export const DEFAULT_AUTO_COLLAPSE_OLD_TURNS_HOURS: AutoCollapseOldTurnsHours = 24;

export function isAutoCollapseOldTurnsHours(value: unknown): value is AutoCollapseOldTurnsHours {
  return (
    typeof value === 'number' &&
    (AUTO_COLLAPSE_OLD_TURNS_HOURS as readonly number[]).includes(value)
  );
}

export function normalizeAutoCollapseOldTurnsHours(value: unknown): AutoCollapseOldTurnsHours {
  return isAutoCollapseOldTurnsHours(value) ? value : DEFAULT_AUTO_COLLAPSE_OLD_TURNS_HOURS;
}

/** 给定打开会话时的时刻，算出早于多久的轮次时间戳应默认折叠 */
export function autoCollapseOldTurnsCutoff(now: number, hours: unknown): number {
  return now - normalizeAutoCollapseOldTurnsHours(hours) * 60 * 60 * 1000;
}
