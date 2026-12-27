import { describe, expect, it } from 'vitest';
import { clientPointToNormalizedContain, normalizedToContainPosition } from './remoteScreen';
import {
  applyPanDelta,
  applyPinchGesture,
  canPanStage,
  clampStagePan,
  clampStageTransform,
  clientPointToNormalizedTransformed,
  computeStageBaseSize,
  computeStageRenderedRect,
  DEFAULT_STAGE_TRANSFORM,
  MAX_STAGE_ZOOM,
  MIN_STAGE_ZOOM,
  normalizedToTransformedPosition,
  type StageTransform,
} from './remoteScreenTransform';

describe('remoteScreenTransform', () => {
  it('computes base sizes for fit, fill, and original scale modes', () => {
    // Portrait phone (400x800) viewing 16:9 desktop (1600x900)
    expect(computeStageBaseSize(400, 800, 1600, 900, 'fit')).toEqual({
      width: 400,
      height: 225,
    });
    const fill = computeStageBaseSize(400, 800, 1600, 900, 'fill');
    expect(fill.width).toBeCloseTo(1600 * (800 / 900), 6);
    expect(fill.height).toBeCloseTo(800, 6);
    expect(computeStageBaseSize(400, 800, 1600, 900, 'original')).toEqual({
      width: 1600,
      height: 900,
    });

    // Invalid dimensions return zero size
    expect(computeStageBaseSize(0, 800, 1600, 900, 'fit')).toEqual({ width: 0, height: 0 });
    expect(computeStageBaseSize(400, 800, -10, 900, 'fill')).toEqual({ width: 0, height: 0 });
  });

  it('clamps pan to zero when smaller than container and bounds edges when larger', () => {
    // Rendered 400x225 inside 400x800 => zero pan allowed on both axes (no -0)
    const centered = clampStagePan(-120, -80, 400, 800, 400, 225, 1);
    expect(centered).toEqual({ panX: 0, panY: 0 });
    expect(Object.is(centered.panX, -0)).toBe(false);
    expect(Object.is(centered.panY, -0)).toBe(false);

    // At 2x zoom: rendered 800x450 inside 400x800 => maxPanX = 200, maxPanY = 0
    expect(clampStagePan(500, 50, 400, 800, 400, 225, 2)).toEqual({ panX: 200, panY: 0 });
    expect(clampStagePan(-500, -50, 400, 800, 400, 225, 2)).toEqual({ panX: -200, panY: 0 });

    // At 4x zoom: rendered 1600x900 inside 400x800 => maxPanX = 600, maxPanY = 50
    expect(clampStagePan(999, -999, 400, 800, 400, 225, 10)).toEqual({ panX: 600, panY: -50 });

    // Floating-point division precision in fit mode does not leak tiny pan allowance
    const base = computeStageBaseSize(412, 800, 1920, 1080, 'fit');
    expect(clampStagePan(100, 100, 412, 800, base.width, base.height, 1)).toEqual({
      panX: 0,
      panY: 0,
    });
  });

  it('matches object-fit: contain coordinate mapping at default transform', () => {
    const container = { left: 16, top: 44, width: 390, height: 760 };
    const samples = [
      { x: 16, y: 44 + 380 },
      { x: 16 + 195, y: 44 + 380 },
      { x: 16 + 300, y: 44 + 410 },
      { x: 16 + 195, y: 44 + 20 }, // top letterbox
    ];

    for (const pt of samples) {
      const legacy = clientPointToNormalizedContain(pt.x, pt.y, container, 1920, 1080);
      const transformed = clientPointToNormalizedTransformed(
        pt.x,
        pt.y,
        container,
        1920,
        1080,
        DEFAULT_STAGE_TRANSFORM
      );
      expect(transformed.inside).toBe(legacy.inside);
      expect(transformed.fx).toBeCloseTo(legacy.fx, 6);
      expect(transformed.fy).toBeCloseTo(legacy.fy, 6);
    }

    const legacyPos = normalizedToContainPosition(0.3, 0.7, 390, 760, 1920, 1080);
    const transformedPos = normalizedToTransformedPosition(
      0.3,
      0.7,
      390,
      760,
      1920,
      1080,
      DEFAULT_STAGE_TRANSFORM
    );
    expect(transformedPos.x).toBeCloseTo(legacyPos.x, 6);
    expect(transformedPos.y).toBeCloseTo(legacyPos.y, 6);
  });

  it('maps and round-trips coordinates accurately across scale modes, zoom, and pan', () => {
    const container = { left: 20, top: 60, width: 400, height: 800 };
    const transforms: StageTransform[] = [
      { scaleMode: 'fit', zoom: 2.5, panX: 120, panY: 0 },
      { scaleMode: 'fill', zoom: 1, panX: -200, panY: 0 },
      { scaleMode: 'fill', zoom: 2, panX: 300, panY: -180 },
      { scaleMode: 'original', zoom: 1, panX: 400, panY: 50 },
    ];

    for (const transform of transforms) {
      const rect = computeStageRenderedRect(
        container.width,
        container.height,
        1600,
        900,
        transform
      );
      // Pick a point guaranteed to be inside both the container and the rendered content
      const visibleLeft = Math.max(0, rect.left);
      const visibleRight = Math.min(container.width, rect.left + rect.width);
      const visibleTop = Math.max(0, rect.top);
      const visibleBottom = Math.min(container.height, rect.top + rect.height);
      const localX = (visibleLeft + visibleRight) * 0.65;
      const localY = (visibleTop + visibleBottom) * 0.35;

      const mapped = clientPointToNormalizedTransformed(
        container.left + localX,
        container.top + localY,
        container,
        1600,
        900,
        transform
      );
      expect(mapped.inside).toBe(true);
      expect(mapped.fx).toBeGreaterThanOrEqual(0);
      expect(mapped.fx).toBeLessThanOrEqual(1);
      expect(mapped.fy).toBeGreaterThanOrEqual(0);
      expect(mapped.fy).toBeLessThanOrEqual(1);

      const inverse = normalizedToTransformedPosition(
        mapped.fx,
        mapped.fy,
        container.width,
        container.height,
        1600,
        900,
        transform
      );
      expect(inverse.x).toBeCloseTo(localX, 5);
      expect(inverse.y).toBeCloseTo(localY, 5);
    }

    // Points outside container report inside: false even when zoomed content extends beyond viewport
    const outsideContainer = clientPointToNormalizedTransformed(
      container.left - 30,
      container.top + 400,
      container,
      1600,
      900,
      { scaleMode: 'fill', zoom: 2, panX: 0, panY: 0 }
    );
    expect(outsideContainer.inside).toBe(false);
  });

  it('maps a point after 2× zoom and pan back to the remote pixel', () => {
    const container = { left: 20, top: 30, width: 800, height: 450 };
    const transform: StageTransform = {
      scaleMode: 'fit',
      zoom: 2,
      panX: 120,
      panY: -60,
    };
    // fit base 800×450; at 2× rendered 1600×900 at local (-280, -285).
    // Client (320, 230) is local (300, 200) → remote pixel (580, 485).
    const mapped = clientPointToNormalizedTransformed(320, 230, container, 1600, 900, transform);
    expect(mapped).toEqual({ fx: 580 / 1600, fy: 485 / 900, inside: true });
    expect(mapped.fx * 1600).toBeCloseTo(580, 6);
    expect(mapped.fy * 900).toBeCloseTo(485, 6);

    const inverse = normalizedToTransformedPosition(
      mapped.fx,
      mapped.fy,
      container.width,
      container.height,
      1600,
      900,
      transform
    );
    expect(inverse.x).toBeCloseTo(300, 6);
    expect(inverse.y).toBeCloseTo(200, 6);
  });

  it('pins the desktop anchor point under the fingers during pinch zoom and two-finger pan', () => {
    const container = { left: 10, top: 20, width: 800, height: 450 };
    const startTransform: StageTransform = { scaleMode: 'fit', zoom: 1.5, panX: 0, panY: 0 };
    const startMidX = container.left + 320;
    const startMidY = container.top + 190;
    const currentMidX = container.left + 360;
    const currentMidY = container.top + 215;

    const anchorBefore = clientPointToNormalizedTransformed(
      startMidX,
      startMidY,
      container,
      1600,
      900,
      startTransform
    );
    expect(anchorBefore.inside).toBe(true);

    const nextTransform = applyPinchGesture({
      startTransform,
      container,
      contentW: 1600,
      contentH: 900,
      startDistance: 100,
      currentDistance: 180, // zoom 1.5 -> 2.7
      startMidX,
      startMidY,
      currentMidX,
      currentMidY,
    });

    expect(nextTransform.zoom).toBeCloseTo(2.7, 6);

    const anchorAfter = clientPointToNormalizedTransformed(
      currentMidX,
      currentMidY,
      container,
      1600,
      900,
      nextTransform
    );
    expect(anchorAfter.inside).toBe(true);
    expect(anchorAfter.fx).toBeCloseTo(anchorBefore.fx, 5);
    expect(anchorAfter.fy).toBeCloseTo(anchorBefore.fy, 5);
  });

  it('clamps zoom bounds and pan during extreme pinch gestures', () => {
    const container = { left: 0, top: 0, width: 400, height: 800 };

    // Pinch far beyond MAX_STAGE_ZOOM
    const maxed = applyPinchGesture({
      startTransform: DEFAULT_STAGE_TRANSFORM,
      container,
      contentW: 1600,
      contentH: 900,
      startDistance: 50,
      currentDistance: 500,
      startMidX: 50,
      startMidY: 400,
      currentMidX: 350,
      currentMidY: 400,
    });
    expect(maxed.zoom).toBe(MAX_STAGE_ZOOM);
    // Max panX at 4x zoom for 400px base in 400px container is (1600 - 400) / 2 = 600
    expect(Math.abs(maxed.panX)).toBeLessThanOrEqual(600);

    // Pinch below MIN_STAGE_ZOOM clamps to 0.5× and centers in fit mode
    const reset = applyPinchGesture({
      startTransform: { scaleMode: 'fit', zoom: 2.5, panX: 200, panY: 0 },
      container,
      contentW: 1600,
      contentH: 900,
      startDistance: 200,
      currentDistance: 40,
      startMidX: 200,
      startMidY: 400,
      currentMidX: 220,
      currentMidY: 410,
    });
    expect(reset.zoom).toBe(MIN_STAGE_ZOOM);
    expect(reset.panX).toBe(0);
    expect(reset.panY).toBe(0);

    // Invalid pinch distance preserves clamped start transform
    const guarded = applyPinchGesture({
      startTransform: { scaleMode: 'fit', zoom: 2, panX: 50, panY: 0 },
      container,
      contentW: 1600,
      contentH: 900,
      startDistance: 0,
      currentDistance: 100,
      startMidX: 200,
      startMidY: 400,
      currentMidX: 200,
      currentMidY: 400,
    });
    expect(guarded).toEqual({ scaleMode: 'fit', zoom: 2, panX: 50, panY: 0 });
  });

  it('applies pan deltas with clamping and reports pannability accurately', () => {
    expect(canPanStage(400, 800, 1600, 900, DEFAULT_STAGE_TRANSFORM)).toBe(false);
    expect(canPanStage(412, 800, 1920, 1080, DEFAULT_STAGE_TRANSFORM)).toBe(false);
    expect(
      canPanStage(400, 800, 1600, 900, { scaleMode: 'fit', zoom: 1.5, panX: 0, panY: 0 })
    ).toBe(true);
    expect(canPanStage(400, 800, 1600, 900, { scaleMode: 'fill', zoom: 1, panX: 0, panY: 0 })).toBe(
      true
    );
    expect(
      canPanStage(1920, 1080, 800, 600, { scaleMode: 'original', zoom: 1, panX: 0, panY: 0 })
    ).toBe(false);
    expect(
      canPanStage(400, 800, 1600, 900, { scaleMode: 'original', zoom: 1, panX: 0, panY: 0 })
    ).toBe(true);

    // At 2x zoom: rendered 800x450 inside 400x800 => maxPanX = 200, maxPanY = 0
    const panned = applyPanDelta(
      { scaleMode: 'fit', zoom: 2, panX: 150, panY: 0 },
      120,
      -50,
      400,
      800,
      1600,
      900
    );
    expect(panned).toEqual({ scaleMode: 'fit', zoom: 2, panX: 200, panY: 0 });

    // Stale over-clamped pan responds immediately to dragging back inward
    const recovered = applyPanDelta(
      { scaleMode: 'fit', zoom: 2, panX: 900, panY: 0 },
      -40,
      0,
      400,
      800,
      1600,
      900
    );
    expect(recovered).toEqual({ scaleMode: 'fit', zoom: 2, panX: 160, panY: 0 });
  });

  it('clamps zoom and pan after container resize, centering when it fits', () => {
    expect(
      clampStageTransform(
        { scaleMode: 'fit', zoom: 0.25, panX: 50, panY: -40 },
        400,
        800,
        1600,
        900
      )
    ).toEqual({ scaleMode: 'fit', zoom: 0.5, panX: 0, panY: 0 });

    // 800×450 stage at 2× has maxPanX=400; after shrinking to 400×225 it is 200.
    expect(
      clampStageTransform({ scaleMode: 'fit', zoom: 2, panX: 500, panY: 0 }, 400, 225, 1600, 900)
    ).toEqual({ scaleMode: 'fit', zoom: 2, panX: 200, panY: 0 });

    // Resize until the original-size picture fits: pan returns to center.
    expect(
      clampStageTransform(
        { scaleMode: 'original', zoom: 1, panX: 600, panY: 0 },
        2000,
        1200,
        1600,
        900
      )
    ).toEqual({ scaleMode: 'original', zoom: 1, panX: 0, panY: 0 });
  });
});
