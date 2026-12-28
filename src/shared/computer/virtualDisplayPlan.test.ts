import { describe, expect, it } from 'vitest';
import {
  computeVirtualDisplaySpec,
  inferVirtualDisplayDeviceKind,
  pickEscalatedMode,
  VIRTUAL_DISPLAY_DEFAULT_NAME,
  VIRTUAL_DISPLAY_DENSITIES,
  VIRTUAL_DISPLAY_HIDPI_MIN_SHORT_EDGE,
  VIRTUAL_DISPLAY_MAX_PIXELS,
  VIRTUAL_DISPLAY_PRODUCT_ID,
  VIRTUAL_DISPLAY_SERIAL_CANDIDATES,
  VIRTUAL_DISPLAY_VENDOR_ID,
} from './virtualDisplayPlan';

describe('inferVirtualDisplayDeviceKind', () => {
  it('classifies phone, tablet, and desktop by shortest viewport edge', () => {
    expect(inferVirtualDisplayDeviceKind(390, 844)).toBe('phone');
    expect(inferVirtualDisplayDeviceKind(844, 390)).toBe('phone');
    expect(inferVirtualDisplayDeviceKind(500, 900)).toBe('phone');
    expect(inferVirtualDisplayDeviceKind(768, 1024)).toBe('tablet');
    expect(inferVirtualDisplayDeviceKind(1194, 834)).toBe('tablet');
    expect(inferVirtualDisplayDeviceKind(900, 1440)).toBe('tablet');
    expect(inferVirtualDisplayDeviceKind(1440, 900)).toBe('tablet');
    expect(inferVirtualDisplayDeviceKind(1440, 901)).toBe('desktop');
    expect(inferVirtualDisplayDeviceKind(1920, 1080)).toBe('desktop');
  });
});

describe('computeVirtualDisplaySpec', () => {
  it('plans a portrait phone display with readable logical width, exact aspect ladder, and 2x HiDPI bounds', () => {
    const spec = computeVirtualDisplaySpec({ viewportWidth: 390, viewportHeight: 844, dpr: 3 });

    expect(spec.hiDPI).toBe(true);
    expect(spec.name).toBe(VIRTUAL_DISPLAY_DEFAULT_NAME);
    expect(spec.vendorID).toBe(VIRTUAL_DISPLAY_VENDOR_ID);
    expect(spec.productID).toBe(VIRTUAL_DISPLAY_PRODUCT_ID);
    expect(spec.serialCandidates).toEqual(VIRTUAL_DISPLAY_SERIAL_CANDIDATES);

    expect(spec.logicalWidth).toBe(430);
    expect(spec.logicalWidth % 2).toBe(0);
    expect(spec.logicalHeight % 2).toBe(0);

    const inputAspect = 390 / 844;
    expect(spec.logicalWidth / spec.logicalHeight).toBeCloseTo(inputAspect, 2);

    // Mode ladder starts at base and escalates strictly wider with matching aspect ratio
    expect(spec.modes.length).toBeGreaterThan(1);
    expect(spec.modes[0]).toEqual({
      width: spec.logicalWidth,
      height: spec.logicalHeight,
      refreshRate: 60,
    });
    for (let i = 0; i < spec.modes.length; i++) {
      const mode = spec.modes[i];
      expect(mode.width % 2).toBe(0);
      expect(mode.height % 2).toBe(0);
      expect(mode.width / mode.height).toBeCloseTo(inputAspect, 2);
      expect(mode.width * 2).toBeLessThanOrEqual(spec.maxPixelsWide);
      expect(mode.height * 2).toBeLessThanOrEqual(spec.maxPixelsHigh);
      if (i > 0) {
        expect(mode.width).toBeGreaterThan(spec.modes[i - 1].width);
      }
    }

    expect(spec.maxPixelsWide).toBeLessThanOrEqual(VIRTUAL_DISPLAY_MAX_PIXELS);
    expect(spec.maxPixelsHigh).toBeLessThanOrEqual(VIRTUAL_DISPLAY_MAX_PIXELS);
    expect(spec.sizeInMillimeters.width).toBeGreaterThan(50);
    expect(spec.sizeInMillimeters.height).toBeGreaterThan(spec.sizeInMillimeters.width);
  });

  it('plans a landscape phone display with ~844pt logical width and wider escalation steps', () => {
    const spec = computeVirtualDisplaySpec({ viewportWidth: 844, viewportHeight: 390 });

    expect(spec.logicalWidth).toBe(844);
    expect(spec.logicalHeight).toBe(390);
    expect(spec.modes.length).toBeGreaterThan(2);
    expect(spec.modes[spec.modes.length - 1].width).toBe(1920);
    expect(spec.maxPixelsWide).toBe(3840);
    expect(spec.maxPixelsHigh).toBeLessThanOrEqual(VIRTUAL_DISPLAY_MAX_PIXELS);
  });

  it('plans tablet and desktop displays and caps 4K desktop inputs within 3840 physical pixels', () => {
    const tablet = computeVirtualDisplaySpec({ viewportWidth: 1194, viewportHeight: 834 });
    expect(tablet.logicalWidth).toBe(1194);
    expect(tablet.logicalHeight).toBe(834);
    expect(tablet.sizeInMillimeters.width).toBeGreaterThan(150);

    const uhdDesktop = computeVirtualDisplaySpec({
      viewportWidth: 3840,
      viewportHeight: 2160,
      deviceKind: 'desktop',
      refreshRate: 120,
      name: 'My Desk',
    });
    expect(uhdDesktop.name).toBe('My Desk');
    expect(uhdDesktop.logicalWidth).toBe(1920);
    expect(uhdDesktop.logicalHeight).toBe(1080);
    expect(uhdDesktop.maxPixelsWide).toBe(3840);
    expect(uhdDesktop.maxPixelsHigh).toBe(2160);
    expect(uhdDesktop.modes).toEqual([{ width: 1920, height: 1080, refreshRate: 120 }]);
  });

  it('sanitizes invalid dimensions, refresh rates, and blank names cleanly', () => {
    const spec = computeVirtualDisplaySpec({
      viewportWidth: Number.NaN,
      viewportHeight: -50,
      refreshRate: 999,
      name: '   ',
    });

    expect(spec.name).toBe(VIRTUAL_DISPLAY_DEFAULT_NAME);
    expect(spec.logicalWidth).toBe(1440);
    expect(spec.logicalHeight).toBe(960);
    expect(spec.modes[0].refreshRate).toBe(120);
  });

  it('produces strictly wider logical dimensions across density presets while keeping viewport aspect ratio and macOS 2x HiDPI min short edge', () => {
    for (const viewport of [
      { viewportWidth: 412, viewportHeight: 857 },
      { viewportWidth: 857, viewportHeight: 412 },
    ]) {
      const aspect = viewport.viewportWidth / viewport.viewportHeight;
      const specs = VIRTUAL_DISPLAY_DENSITIES.map((density) =>
        computeVirtualDisplaySpec({ ...viewport, density })
      );
      for (let i = 0; i < specs.length; i++) {
        expect(specs[i].logicalWidth / specs[i].logicalHeight).toBeCloseTo(aspect, 2);
        expect(Math.min(specs[i].logicalWidth, specs[i].logicalHeight)).toBeGreaterThanOrEqual(
          VIRTUAL_DISPLAY_HIDPI_MIN_SHORT_EDGE
        );
        expect(specs[i].modes[0].width).toBe(specs[i].logicalWidth);
        // Every density spec registers all 4 density modes so macOS can hot-switch in place
        expect(specs[i].modes.length).toBe(VIRTUAL_DISPLAY_DENSITIES.length);
        if (i > 0) {
          expect(specs[i].logicalWidth).toBeGreaterThan(specs[i - 1].logicalWidth);
          expect(specs[i].maxPixelsWide).toBe(specs[0].maxPixelsWide);
          expect(specs[i].maxPixelsHigh).toBe(specs[0].maxPixelsHigh);
        }
      }
    }
  });
});

describe('pickEscalatedMode', () => {
  const ladder = [
    { width: 430, height: 930, refreshRate: 60 },
    { width: 640, height: 1386, refreshRate: 60 },
    { width: 768, height: 1662, refreshRate: 60 },
    { width: 886, height: 1918, refreshRate: 60 },
  ];

  it('returns null when currentWidth already satisfies requiredMinWidth', () => {
    expect(pickEscalatedMode(ladder, 640, 600)).toBeNull();
    expect(pickEscalatedMode(ladder, 640, 640)).toBeNull();
  });

  it('picks the narrowest mode that satisfies requiredMinWidth even from unsorted modes', () => {
    const shuffled = [ladder[2], ladder[0], ladder[3], ladder[1]];
    expect(pickEscalatedMode(shuffled, 430, 650)).toEqual(ladder[2]);
    expect(pickEscalatedMode(shuffled, 430, 640)).toEqual(ladder[1]);
  });

  it('falls back to the widest available mode when requiredMinWidth exceeds all rungs', () => {
    expect(pickEscalatedMode(ladder, 430, 1200)).toEqual(ladder[3]);
    expect(pickEscalatedMode(ladder, 886, 1200)).toBeNull();
  });

  it('returns null for empty modes or non-finite inputs', () => {
    expect(pickEscalatedMode([], 430, 800)).toBeNull();
    expect(pickEscalatedMode(ladder, Number.NaN, 800)).toBeNull();
    expect(pickEscalatedMode(ladder, 430, Number.POSITIVE_INFINITY)).toBeNull();
  });
});
