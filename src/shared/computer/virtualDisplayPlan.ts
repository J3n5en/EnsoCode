export type VirtualDisplayDeviceKind = 'phone' | 'tablet' | 'desktop';

export const VIRTUAL_DISPLAY_DENSITIES = ['large', 'balanced', 'compact', 'wide'] as const;
export type VirtualDisplayDensity = (typeof VIRTUAL_DISPLAY_DENSITIES)[number];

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
  density?: VirtualDisplayDensity;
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
/** macOS CGDisplayModeIsUsableForDesktopGUI 对 2× Retina 桌面模式的最小短边要求（实测 524=false，528=true） */
export const VIRTUAL_DISPLAY_HIDPI_MIN_SHORT_EDGE = 528;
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

const DENSITY_LOGICAL_WIDTH: Readonly<
  Record<
    VirtualDisplayDeviceKind,
    {
      portrait: Record<VirtualDisplayDensity, number>;
      landscape: Record<VirtualDisplayDensity, number>;
    }
  >
> = {
  phone: {
    portrait: { large: 528, balanced: 600, compact: 720, wide: 860 },
    landscape: { large: 1080, balanced: 1200, compact: 1360, wide: 1560 },
  },
  tablet: {
    portrait: { large: 640, balanced: 768, compact: 900, wide: 1080 },
    landscape: { large: 860, balanced: 1024, compact: 1200, wide: 1440 },
  },
  desktop: {
    portrait: { large: 768, balanced: 900, compact: 1080, wide: 1280 },
    landscape: { large: 960, balanced: 1280, compact: 1440, wide: 1680 },
  },
};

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

function fitEvenDimensions(
  rawWidth: number,
  aspect: number,
  minShortEdge = MIN_LOGICAL_DIM
): { width: number; height: number } {
  let width = rawWidth;
  let height = width / aspect;

  if (width > MAX_LOGICAL_DIM || height > MAX_LOGICAL_DIM) {
    const scale = Math.min(MAX_LOGICAL_DIM / width, MAX_LOGICAL_DIM / height);
    width *= scale;
    height *= scale;
  }

  if (width < minShortEdge || height < minShortEdge) {
    const upScale = Math.max(minShortEdge / width, minShortEdge / height);
    if (width * upScale <= MAX_LOGICAL_DIM && height * upScale <= MAX_LOGICAL_DIM) {
      width *= upScale;
      height *= upScale;
    }
  }

  const alignedWidth = clamp(roundEven(width), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
  const alignedHeight = clamp(roundEven(height), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
  return { width: alignedWidth, height: alignedHeight };
}

function buildDensityModes(
  selectedDensity: VirtualDisplayDensity,
  aspect: number,
  deviceKind: VirtualDisplayDeviceKind,
  portrait: boolean,
  refreshRate: number
): VirtualDisplayModeSpec[] {
  const table = portrait
    ? DENSITY_LOGICAL_WIDTH[deviceKind].portrait
    : DENSITY_LOGICAL_WIDTH[deviceKind].landscape;
  const resolved = new Map<VirtualDisplayDensity, VirtualDisplayModeSpec>();
  let prevWidth = 0;
  for (const density of VIRTUAL_DISPLAY_DENSITIES) {
    const rawW = Math.max(table[density], prevWidth > 0 ? prevWidth + MIN_STEP_DELTA : 0);
    const dims = fitEvenDimensions(rawW, aspect, VIRTUAL_DISPLAY_HIDPI_MIN_SHORT_EDGE);
    resolved.set(density, { width: dims.width, height: dims.height, refreshRate });
    prevWidth = dims.width;
  }
  const primary = resolved.get(selectedDensity);
  if (!primary) return [];
  const modes: VirtualDisplayModeSpec[] = [primary];
  const seen = new Set<number>([primary.width]);
  for (const density of VIRTUAL_DISPLAY_DENSITIES) {
    const mode = resolved.get(density);
    if (!mode || seen.has(mode.width)) continue;
    seen.add(mode.width);
    modes.push(mode);
  }
  return modes;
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
  const portrait = viewport.height > viewport.width;
  let base: { width: number; height: number };
  let modes: VirtualDisplayModeSpec[];
  if (input.density) {
    modes = buildDensityModes(input.density, aspect, deviceKind, portrait, refreshRate);
    base = { width: modes[0].width, height: modes[0].height };
  } else {
    const rawBaseWidth = targetLogicalWidth(viewport.width, viewport.height, deviceKind);
    base = fitEvenDimensions(rawBaseWidth, aspect);
    modes = buildModeLadder(base.width, base.height, aspect, refreshRate);
  }

  const widestWidth = Math.max(...modes.map((m) => m.width));
  const widestHeight = Math.max(...modes.map((m) => m.height));
  const maxFitWidth = Math.min(MAX_LOGICAL_DIM, floorEven(MAX_LOGICAL_DIM * aspect));
  const maxFitHeight = clamp(roundEven(maxFitWidth / aspect), MIN_LOGICAL_DIM, MAX_LOGICAL_DIM);
  const maxPixelsWide = Math.min(
    VIRTUAL_DISPLAY_MAX_PIXELS,
    Math.max(widestWidth, maxFitWidth) * HIDPI_SCALE
  );
  const maxPixelsHigh = Math.min(
    VIRTUAL_DISPLAY_MAX_PIXELS,
    Math.max(widestHeight, maxFitHeight) * HIDPI_SCALE
  );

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
