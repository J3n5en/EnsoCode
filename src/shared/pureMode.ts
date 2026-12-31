export const PURE_MODE_KEEP_TURNS = [1, 2, 3, 5, 10, 20] as const;

export type PureModeKeepTurns = (typeof PURE_MODE_KEEP_TURNS)[number];

export const DEFAULT_PURE_MODE_KEEP_TURNS: PureModeKeepTurns = 5;

export function isPureModeKeepTurns(value: unknown): value is PureModeKeepTurns {
  return typeof value === 'number' && (PURE_MODE_KEEP_TURNS as readonly number[]).includes(value);
}

export function normalizePureModeKeepTurns(value: unknown): PureModeKeepTurns {
  return isPureModeKeepTurns(value) ? value : DEFAULT_PURE_MODE_KEEP_TURNS;
}
