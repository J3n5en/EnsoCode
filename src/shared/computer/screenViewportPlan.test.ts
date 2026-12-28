import { describe, expect, it } from 'vitest';
import { REMOTE_SCREEN_LIMITS, type RemoteScreenWindow } from './remoteScreen';
import {
  computeAdaptiveStreamSize,
  isPortraitViewport,
  orientCeilingForSource,
  pickPortraitFocusWindow,
  shouldNegotiateAdaptiveResize,
} from './screenViewportPlan';

function makeWindow(
  overrides: Partial<RemoteScreenWindow> & Pick<RemoteScreenWindow, 'id'>
): RemoteScreenWindow {
  return {
    kind: 'window',
    app: 'Code',
    name: 'Workspace',
    width: 1200,
    height: 800,
    x: 0,
    y: 0,
    primary: false,
    ...overrides,
  };
}

describe('screenViewportPlan', () => {
  it('computes macroblock-aligned stream budgets for portrait fit, zoom, and fill crop', () => {
    const ceiling = { maxWidth: 2560, maxHeight: 1600 };

    // Portrait phone (390x844 @ 2x) viewing 16:9 desktop (1920x1080) in fit mode at zoom 1
    // Base rendered CSS = 390 x 219.375 => demand = 780 x 438.75 => rounded up to 16 = 784 x 448
    const portraitFit = computeAdaptiveStreamSize({
      viewportWidth: 390,
      viewportHeight: 844,
      dpr: 2,
      scaleMode: 'fit',
      zoom: 1,
      ceiling,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(portraitFit).toEqual({ maxWidth: 784, maxHeight: 448 });
    expect(portraitFit.maxWidth % 16).toBe(0);
    expect(portraitFit.maxHeight % 16).toBe(0);

    // Pinching to 2x zoom doubles demand cleanly
    const portraitZoomed = computeAdaptiveStreamSize({
      viewportWidth: 390,
      viewportHeight: 844,
      dpr: 2,
      scaleMode: 'fit',
      zoom: 2,
      ceiling,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(portraitZoomed).toEqual({ maxWidth: 1568, maxHeight: 880 });

    // Portrait phone in fill mode scales 16:9 to fill 844px height (~1500x844 CSS),
    // demanding significantly higher resolution than fit mode to keep the cropped slice sharp
    const portraitFill = computeAdaptiveStreamSize({
      viewportWidth: 390,
      viewportHeight: 844,
      dpr: 2,
      scaleMode: 'fill',
      zoom: 1,
      ceiling,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(portraitFill.maxWidth).toBe(ceiling.maxWidth);
    expect(portraitFill.maxHeight).toBe(ceiling.maxHeight);
    expect(portraitFill.maxWidth).toBeGreaterThan(portraitFit.maxWidth * 2);
  });

  it('caps DPR at 4 and enforces lower limits, ceiling bounds, and multiple-of-16 alignment', () => {
    const ceiling = { maxWidth: 1920, maxHeight: 1200 };
    const atDpr4 = computeAdaptiveStreamSize({
      viewportWidth: 400,
      viewportHeight: 800,
      dpr: 4,
      scaleMode: 'fit',
      zoom: 1,
      ceiling,
      sourceWidth: 1600,
      sourceHeight: 900,
    });
    const atDpr5 = computeAdaptiveStreamSize({
      viewportWidth: 400,
      viewportHeight: 800,
      dpr: 5,
      scaleMode: 'fit',
      zoom: 1,
      ceiling,
      sourceWidth: 1600,
      sourceHeight: 900,
    });
    expect(atDpr5).toEqual(atDpr4);

    // Tiny viewport clamps up to REMOTE_SCREEN_LIMITS minimums
    const tiny = computeAdaptiveStreamSize({
      viewportWidth: 180,
      viewportHeight: 320,
      dpr: 1,
      scaleMode: 'fit',
      zoom: 1,
      ceiling,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(tiny).toEqual({
      maxWidth: REMOTE_SCREEN_LIMITS.minWidth,
      maxHeight: REMOTE_SCREEN_LIMITS.minHeight,
    });

    // Non-16-aligned custom ceiling never rounds above ceiling
    const customCeil = computeAdaptiveStreamSize({
      viewportWidth: 1200,
      viewportHeight: 900,
      dpr: 2,
      scaleMode: 'original',
      zoom: 1,
      ceiling: { maxWidth: 1000, maxHeight: 700 },
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(customCeil.maxWidth).toBeLessThanOrEqual(1000);
    expect(customCeil.maxHeight).toBeLessThanOrEqual(700);
    expect(customCeil.maxWidth % 16).toBe(0);
    expect(customCeil.maxHeight % 16).toBe(0);

    // Zero viewport safely falls back to bounded ceiling instead of collapsing to minWidth
    const zeroViewport = computeAdaptiveStreamSize({
      viewportWidth: 0,
      viewportHeight: 0,
      dpr: 2,
      scaleMode: 'fit',
      zoom: 1,
      ceiling,
      sourceWidth: 1920,
      sourceHeight: 1080,
    });
    expect(zeroViewport).toEqual(ceiling);
  });

  it('never asks for fewer pixels than the phone shows, in either orientation', () => {
    const uhd = { maxWidth: 3840, maxHeight: 2160 };
    const plan = (over: Partial<Parameters<typeof computeAdaptiveStreamSize>[0]>) =>
      computeAdaptiveStreamSize({
        viewportWidth: 440,
        viewportHeight: 709,
        dpr: 3,
        scaleMode: 'fit',
        zoom: 1,
        ceiling: uhd,
        sourceWidth: 507,
        sourceHeight: 743,
        ...over,
      });

    // Portrait window filling the phone width: 1320 x 1934 physical pixels
    expect(plan({})).toEqual({ maxWidth: 1328, maxHeight: 1936 });
    // Zoomed in, the 4K limit follows the portrait picture instead of stopping at 2160 tall
    expect(plan({ zoom: 2 })).toEqual({ maxWidth: 2160, maxHeight: 3840 });
    // Landscape phone, landscape display
    expect(
      plan({
        viewportWidth: 956,
        viewportHeight: 300,
        sourceWidth: 1280,
        sourceHeight: 832,
        zoom: 4,
      })
    ).toEqual({ maxWidth: 3840, maxHeight: 2160 });
  });

  it('preserves full pixel-area budget for tall 20:9 portrait phones so 2x Retina virtual displays avoid double-resampling blur', () => {
    const balanced = { maxWidth: 1920, maxHeight: 1200 };
    // Pixel 7 safe area (412x857 @ 2.625 dpr) viewing 528x1098 @2x (1056x2196 px) virtual display
    const pixel7 = computeAdaptiveStreamSize({
      viewportWidth: 412,
      viewportHeight: 857,
      dpr: 2.625,
      scaleMode: 'fit',
      zoom: 1,
      ceiling: balanced,
      sourceWidth: 528,
      sourceHeight: 1098,
    });
    expect(pixel7.maxWidth).toBeGreaterThanOrEqual(1056);
    expect(pixel7.maxHeight).toBeGreaterThanOrEqual(2196);

    // Non-adaptive portrait ceiling also uses area-matched portrait bounds instead of landscape 1920x1200
    const nonAdaptive = orientCeilingForSource(balanced, { width: 528, height: 1098 });
    expect(nonAdaptive.maxWidth).toBeGreaterThanOrEqual(1056);
    expect(nonAdaptive.maxHeight).toBeGreaterThanOrEqual(2196);

    // Landscape sources keep the exact landscape ceiling unchanged
    expect(orientCeilingForSource(balanced, { width: 1470, height: 956 })).toEqual(balanced);
  });

  it('prevents resize churn on tiny viewport adjustments and negotiates meaningful changes', () => {
    // A slightly smaller stage keeps the current stream
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1280, maxHeight: 768 },
        { maxWidth: 1280, maxHeight: 720 }
      )
    ).toBe(false);

    // A slightly larger stage would upscale the stream, so it always negotiates
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1280, maxHeight: 720 },
        { maxWidth: 1280, maxHeight: 768 }
      )
    ).toBe(true);

    // Identical budgets do not negotiate
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1280, maxHeight: 720 },
        { maxWidth: 1280, maxHeight: 720 }
      )
    ).toBe(false);

    // 13% shrink triggers negotiation
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1152, maxHeight: 600 },
        { maxWidth: 1000, maxHeight: 600 }
      )
    ).toBe(true);

    // Custom threshold override
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1064, maxHeight: 600 },
        { maxWidth: 1000, maxHeight: 600 },
        0.05
      )
    ).toBe(true);

    // Invalid current negotiates, invalid next does not
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 0, maxHeight: 0 },
        { maxWidth: 1280, maxHeight: 720 }
      )
    ).toBe(true);
    expect(
      shouldNegotiateAdaptiveResize(
        { maxWidth: 1280, maxHeight: 720 },
        { maxWidth: 0, maxHeight: 720 }
      )
    ).toBe(false);
  });

  it('classifies portrait vs landscape/square/invalid viewports', () => {
    expect(isPortraitViewport(390, 844)).toBe(true);
    expect(isPortraitViewport(844, 390)).toBe(false);
    expect(isPortraitViewport(600, 600)).toBe(false);
    expect(isPortraitViewport(0, 800)).toBe(false);
    expect(isPortraitViewport(Number.NaN, 800)).toBe(false);
  });

  it('picks focused reasonable window for portrait focus and avoids redundant switches', () => {
    const tinyFocused = makeWindow({ id: 'win:tiny', width: 40, height: 24, focused: true });
    const browser = makeWindow({ id: 'win:1', app: 'Safari', width: 1100, height: 800 });
    const editor = makeWindow({
      id: 'win:2',
      app: 'Cursor',
      width: 1400,
      height: 900,
      focused: true,
    });

    // Prefers focused reasonable window when viewing a display
    expect(pickPortraitFocusWindow([browser, editor], 'display:1')).toEqual(editor);

    // Returns null when already viewing the focused window
    expect(pickPortraitFocusWindow([browser, editor], 'win:2')).toBeNull();

    // Offers newly focused window when currently viewing an unfocused window
    expect(pickPortraitFocusWindow([browser, editor], 'win:1')).toEqual(editor);

    // Skips tiny/unreasonable windows even if marked focused, falling back to first reasonable
    expect(pickPortraitFocusWindow([tinyFocused, browser], 'display:1')).toEqual(browser);

    // Already viewing a window when no other window is focused -> null
    expect(pickPortraitFocusWindow([browser, makeWindow({ id: 'win:3' })], 'win:3')).toBeNull();

    // Empty or only tiny windows -> null
    expect(pickPortraitFocusWindow([], null)).toBeNull();
    expect(pickPortraitFocusWindow([tinyFocused], 'display:1')).toBeNull();
  });
});
