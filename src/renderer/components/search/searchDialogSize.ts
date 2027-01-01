export interface SearchDialogSize {
  width: number;
  height: number;
}

export interface SearchDialogViewport {
  width: number;
  height: number;
}

export type SearchDialogResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

export const SEARCH_DIALOG_DEFAULT_SIZE: SearchDialogSize = { width: 960, height: 672 };
export const SEARCH_DIALOG_MIN_WIDTH = 560;
export const SEARCH_DIALOG_MIN_HEIGHT = 400;
export const SEARCH_DIALOG_MAX_WIDTH = 1280;
export const SEARCH_DIALOG_MAX_HEIGHT = 960;
export const SEARCH_DIALOG_VIEWPORT_MARGIN = 16;
export const SEARCH_DIALOG_SIZE_STORAGE_KEY = 'enso-workspace-search-size';

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampDimension(value: number, min: number, max: number): number {
  const upper = Math.max(0, max);
  const lower = Math.min(min, upper);
  return Math.min(upper, Math.max(lower, value));
}

export function clampSearchDialogSize(size: SearchDialogSize): SearchDialogSize {
  return {
    width: clampDimension(
      finiteOr(size.width, SEARCH_DIALOG_DEFAULT_SIZE.width),
      SEARCH_DIALOG_MIN_WIDTH,
      SEARCH_DIALOG_MAX_WIDTH
    ),
    height: clampDimension(
      finiteOr(size.height, SEARCH_DIALOG_DEFAULT_SIZE.height),
      SEARCH_DIALOG_MIN_HEIGHT,
      SEARCH_DIALOG_MAX_HEIGHT
    ),
  };
}

export function normalizeSearchDialogSize(value: unknown): SearchDialogSize {
  if (!value || typeof value !== 'object') return { ...SEARCH_DIALOG_DEFAULT_SIZE };
  const raw = value as Partial<Record<keyof SearchDialogSize, unknown>>;
  return clampSearchDialogSize({
    width: Math.round(finiteOr(raw.width, SEARCH_DIALOG_DEFAULT_SIZE.width)),
    height: Math.round(finiteOr(raw.height, SEARCH_DIALOG_DEFAULT_SIZE.height)),
  });
}

function availableDimension(viewportValue: number, max: number): number {
  if (!Number.isFinite(viewportValue) || viewportValue <= 0) return max;
  return Math.max(0, Math.floor(viewportValue - SEARCH_DIALOG_VIEWPORT_MARGIN * 2));
}

export function resolveSearchDialogSize(
  preferred: SearchDialogSize,
  viewport: SearchDialogViewport
): SearchDialogSize {
  const maxWidth = Math.min(
    SEARCH_DIALOG_MAX_WIDTH,
    availableDimension(viewport.width, SEARCH_DIALOG_MAX_WIDTH)
  );
  const maxHeight = Math.min(
    SEARCH_DIALOG_MAX_HEIGHT,
    availableDimension(viewport.height, SEARCH_DIALOG_MAX_HEIGHT)
  );
  return {
    width: clampDimension(
      finiteOr(preferred.width, SEARCH_DIALOG_DEFAULT_SIZE.width),
      SEARCH_DIALOG_MIN_WIDTH,
      maxWidth
    ),
    height: clampDimension(
      finiteOr(preferred.height, SEARCH_DIALOG_DEFAULT_SIZE.height),
      SEARCH_DIALOG_MIN_HEIGHT,
      maxHeight
    ),
  };
}

export function resizeSearchDialogSize(
  start: SearchDialogSize,
  delta: { dx: number; dy: number },
  edge: SearchDialogResizeEdge,
  viewport: SearchDialogViewport
): SearchDialogSize {
  const horizontal = edge.includes('e') ? 1 : edge.includes('w') ? -1 : 0;
  const vertical = edge.includes('s') ? 1 : edge.includes('n') ? -1 : 0;
  // 弹窗在视口里居中：改尺寸时两侧各移动一半，增量乘 2 才能让被拖的边跟住指针。
  return resolveSearchDialogSize(
    {
      width: start.width + horizontal * finiteOr(delta.dx, 0) * 2,
      height: start.height + vertical * finiteOr(delta.dy, 0) * 2,
    },
    viewport
  );
}

function storageOrNull(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readStoredSearchDialogSize(
  storage: Storage | null = storageOrNull()
): SearchDialogSize {
  if (!storage) return { ...SEARCH_DIALOG_DEFAULT_SIZE };
  try {
    const raw = storage.getItem(SEARCH_DIALOG_SIZE_STORAGE_KEY);
    if (!raw) return { ...SEARCH_DIALOG_DEFAULT_SIZE };
    return normalizeSearchDialogSize(JSON.parse(raw));
  } catch {
    return { ...SEARCH_DIALOG_DEFAULT_SIZE };
  }
}

export function writeStoredSearchDialogSize(
  size: SearchDialogSize,
  storage: Storage | null = storageOrNull()
): void {
  if (!storage) return;
  try {
    const normalized = clampSearchDialogSize({
      width: Math.round(finiteOr(size.width, SEARCH_DIALOG_DEFAULT_SIZE.width)),
      height: Math.round(finiteOr(size.height, SEARCH_DIALOG_DEFAULT_SIZE.height)),
    });
    storage.setItem(SEARCH_DIALOG_SIZE_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // localStorage 写满或被禁用时不持久化，本次会话内的尺寸仍然有效。
  }
}
