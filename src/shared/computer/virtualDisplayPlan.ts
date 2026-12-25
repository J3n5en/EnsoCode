export type VirtualDisplayDeviceKind = 'phone' | 'tablet' | 'desktop';

export interface VirtualDisplayModeSpec {
  width: number;
  height: number;
  refreshRate: number;
}

export interface VirtualDisplayPlanInput {
  viewportWidth: number;
  viewportHeight: number;
  dpr?: number;
  deviceKind?: VirtualDisplayDeviceKind;
  refreshRate?: number;
  name?: string;
}

export interface VirtualDisplaySpec {
  name: string;
  logicalWidth: number;
  logicalHeight: number;
  maxPixelsWide: number;
  maxPixelsHigh: number;
  hiDPI: true;
  sizeInMillimeters: { width: number; height: number };
  modes: VirtualDisplayModeSpec[];
  vendorID: number;
  productID: number;
  serialCandidates: readonly number[];
}

export const VIRTUAL_DISPLAY_VENDOR_ID = 0x1e50;
export const VIRTUAL_DISPLAY_PRODUCT_ID = 0x5644;
export const VIRTUAL_DISPLAY_SERIAL_CANDIDATES: readonly number[] = [1001, 1002, 1003, 1004];
export const VIRTUAL_DISPLAY_DEFAULT_NAME = 'EnsoCode Virtual Display';
export const VIRTUAL_DISPLAY_MAX_PIXELS = 3840;

const HIDPI_SCALE = 2;
const MAX_LOGICAL_DIM = VIRTUAL_DISPLAY_MAX_PIXELS / HIDPI_SCALE;
const MIN_LOGICAL_DIM = 240;
const DEFAULT_VIEWPORT_WIDTH = 1440;
const DEFAULT_VIEWPORT_HEIGHT = 960;
const DEFAULT_REFRESH_RATE = 60;
const MIN_REFRESH_RATE = 30;
const MAX_REFRESH_RATE = 120;
const MIN_STEP_DELTA = 48;
const MM_PER_INCH = 25.4;

const ESCALATION_WIDTH_STEPS: readonly number[] = [
  640, 768, 900, 1024, 1200, 1280, 1440, 1600, 1920,
];

const TARGET_HIDPI_PPI: Record<VirtualDisplayDeviceKind, number> = {
  phone: 264,
  tablet: 240,
  desktop: 220,
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundEven(value: number): number {
  return Math.round(value / 2) * 2;
}

function floorEven(value: number): number {
  return Math.floor(value / 2) * 2;
}

function sanitizeViewport(
  viewportWidth: number,
  viewportHeight: number
): { width: number; height: number } {
  const validW = Number.isFinite(viewportWidth) && viewportWidth > 0;
  const validH = Number.isFinite(viewportHeight) && viewportHeight > 0;
  if (!validW || !validH) {
    return { width: DEFAULT_VIEWPORT_WIDTH, height: DEFAULT_VIEWPORT_HEIGHT };
  }
  return { width: viewportWidth, height: viewportHeight };
}

function sanitizeRefreshRate(refreshRate: number | undefined): number {
  if (typeof refreshRate !== 'number' || !Number.isFinite(refreshRate) || refreshRate <= 0) {
    return DEFAULT_REFRESH_RATE;
  }
  return Math.round(clamp(refreshRate, MIN_REFRESH_RATE, MAX_REFRESH_RATE));
}

export function inferVirtualDisplayDeviceKind(
  viewportWidth: number,
  viewportHeight: number
): VirtualDisplayDeviceKind {
  const { width, height } = sanitizeViewport(viewportWidth, viewportHeight);
  const shortSide = Math.min(width, height);
  if (shortSide <= 500) return 'phone';
  if (shortSide <= 900) return 'tablet';
  return 'desktop';
}

function targetLogicalWidth(
  viewportWidth: number,
  viewportHeight: number,
  deviceKind: VirtualDisplayDeviceKind
): number {
  const portrait = viewportHeight > viewportWidth;
  switch (deviceKind) {
    case 'phone':
      return portrait ? clamp(viewportWidth, 430, 480) : clamp(viewportWidth, 800, 932);
    case 'tablet':
      return portrait ? clamp(viewportWidth, 768, 1024) : clamp(viewportWidth, 1024, 1194);
    case 'desktop':
      return clamp(viewportWidth, 640, MAX_LOGICAL_DIM);
    default: {
      const _exhaustive: never = deviceKind;
      return _exhaustive;
    }
  }
}

function fitEvenDimensions(rawWidth: number, aspect: number): { width: number; height: number } {
  let width = rawWidth;
  let height = width / aspect;

  if (width > MAX_LOGICAL_DIM || height > MAX_LOGICAL_DIM) {
    const scale = Math.min(MAX_LOGICAL_DIM / width, MAX_LOGICAL_DIM / height);
    width *= scale;
    height *= scale;
  }

  if (width < MIN_LOGICAL_DIM || height < MIN_LOGICAL_DIM) {
    const upScale = Math.max(MIN_LOGICAL_DIM / width, MIN_LOGICAL_DIM / height);
    if (width * upScale <= MAX_LOGICAL_DIM && height * upScale <= MAX_LOGICAL_DIM) {
      width *= upScale;
      height *= upScale;
    }
  }

  const alignedWidth = clamp(roundEven(width), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
  const alignedHeight = clamp(roundEven(height), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
  return { width: alignedWidth, height: alignedHeight };
}

function buildModeLadder(
  baseWidth: number,
  baseHeight: number,
  aspect: number,
  refreshRate: number
): VirtualDisplayModeSpec[] {
  const modes: VirtualDisplayModeSpec[] = [{ width: baseWidth, height: baseHeight, refreshRate }];
  const maxFitWidth = Math.min(MAX_LOGICAL_DIM, floorEven(MAX_LOGICAL_DIM * aspect));

  const tryPushWidth = (candidateWidth: number): void => {
    const alignedW = clamp(roundEven(candidateWidth), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
    const prev = modes[modes.length - 1];
    if (alignedW <= prev.width || alignedW - prev.width < MIN_STEP_DELTA) return;
    const alignedH = roundEven(alignedW / aspect);
    if (alignedH < MIN_LOGICAL_DIM || alignedH > MAX_LOGICAL_DIM) return;
    modes.push({ width: alignedW, height: alignedH, refreshRate });
  };

  for (const stepWidth of ESCALATION_WIDTH_STEPS) {
    if (stepWidth <= baseWidth) continue;
    tryPushWidth(stepWidth);
  }

  if (maxFitWidth > baseWidth) {
    tryPushWidth(maxFitWidth);
  }

  return modes;
}

function computeSizeInMillimeters(
  logicalWidth: number,
  logicalHeight: number,
  deviceKind: VirtualDisplayDeviceKind
): { width: number; height: number } {
  const ppi = TARGET_HIDPI_PPI[deviceKind];
  const widthMm = Math.max(1, Math.round(((logicalWidth * HIDPI_SCALE) / ppi) * MM_PER_INCH));
  const heightMm = Math.max(1, Math.round(((logicalHeight * HIDPI_SCALE) / ppi) * MM_PER_INCH));
  return { width: widthMm, height: heightMm };
}

export function computeVirtualDisplaySpec(input: VirtualDisplayPlanInput): VirtualDisplaySpec {
  const viewport = sanitizeViewport(input.viewportWidth, input.viewportHeight);
  const deviceKind =
    input.deviceKind ?? inferVirtualDisplayDeviceKind(viewport.width, viewport.height);
  const refreshRate = sanitizeRefreshRate(input.refreshRate);
  const name = input.name?.trim() || VIRTUAL_DISPLAY_DEFAULT_NAME;

  const aspect = viewport.width / viewport.height;
  const rawBaseWidth = targetLogicalWidth(viewport.width, viewport.height, deviceKind);
  const base = fitEvenDimensions(rawBaseWidth, aspect);
  const modes = buildModeLadder(base.width, base.height, aspect, refreshRate);

  const widest = modes[modes.length - 1];
  const maxPixelsWide = Math.min(VIRTUAL_DISPLAY_MAX_PIXELS, widest.width * HIDPI_SCALE);
  const maxPixelsHigh = Math.min(VIRTUAL_DISPLAY_MAX_PIXELS, widest.height * HIDPI_SCALE);

  return {
    name,
    logicalWidth: base.width,
    logicalHeight: base.height,
    maxPixelsWide,
    maxPixelsHigh,
    hiDPI: true,
    sizeInMillimeters: computeSizeInMillimeters(base.width, base.height, deviceKind),
    modes,
    vendorID: VIRTUAL_DISPLAY_VENDOR_ID,
    productID: VIRTUAL_DISPLAY_PRODUCT_ID,
    serialCandidates: [...VIRTUAL_DISPLAY_SERIAL_CANDIDATES],
  };
}

export function pickEscalatedMode(
  modes: readonly VirtualDisplayModeSpec[],
  currentWidth: number,
  requiredMinWidth: number
): VirtualDisplayModeSpec | null {
  if (
    modes.length === 0 ||
    !Number.isFinite(currentWidth) ||
    !Number.isFinite(requiredMinWidth) ||
    requiredMinWidth <= currentWidth
  ) {
    return null;
  }

  const sorted = [...modes].sort((a, b) => a.width - b.width);
  const exact = sorted.find((mode) => mode.width >= requiredMinWidth);
  if (exact) {
    return exact.width > currentWidth ? exact : null;
  }

  const widest = sorted[sorted.length - 1];
  return widest.width > currentWidth ? widest : null;
}
