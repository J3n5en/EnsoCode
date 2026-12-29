import {
  computeStageRenderedRect,
  DEFAULT_STAGE_TRANSFORM,
} from '@shared/computer/remoteScreenTransform';
import { describe, expect, it } from 'vitest';
import {
  computeKeyboardShiftTransform,
  MIN_KEYBOARD_SHRINK_PX,
  resolveMinKeyboardShrinkPx,
} from './screenKeyboardShift';

describe('computeKeyboardShiftTransform', () => {
  const baseStage = { width: 412, height: 760 };
  const currentStage = { width: 412, height: 400 };
  const content = { width: 540, height: 1080 };

  it('returns null when stage height did not shrink enough for a keyboard', () => {
    expect(
      computeKeyboardShiftTransform({
        baseStage,
        currentStage: { width: 412, height: 720 },
        content,
        baseTransform: DEFAULT_STAGE_TRANSFORM,
        focus: { fx: 0.5, fy: 0.9 },
      })
    ).toBeNull();
  });

  it('preserves rendered desktop scale and shifts upward when input is near the bottom', () => {
    const prevRect = computeStageRenderedRect(
      baseStage.width,
      baseStage.height,
      content.width,
      content.height,
      DEFAULT_STAGE_TRANSFORM
    );
    const shifted = computeKeyboardShiftTransform({
      baseStage,
      currentStage,
      content,
      baseTransform: DEFAULT_STAGE_TRANSFORM,
      focus: { fx: 0.5, fy: 0.92 },
    });
    expect(shifted).not.toBeNull();
    if (!shifted) return;

    const nextRect = computeStageRenderedRect(
      currentStage.width,
      currentStage.height,
      content.width,
      content.height,
      shifted
    );
    // Keeps original visual scale (no stamp-sized shrink)
    expect(nextRect.width).toBeCloseTo(prevRect.width, 0);
    expect(nextRect.height).toBeCloseTo(prevRect.height, 0);

    // Focus point at bottom of desktop is now clearly visible above the keyboard
    const focusScreenY = nextRect.top + 0.92 * nextRect.height;
    expect(focusScreenY).toBeGreaterThanOrEqual(36);
    expect(focusScreenY).toBeLessThanOrEqual(currentStage.height);
    expect(shifted.panY).toBeLessThan(0);
  });

  it('keeps the top area stable without jumping when input is already in the upper half', () => {
    const prevRect = computeStageRenderedRect(
      baseStage.width,
      baseStage.height,
      content.width,
      content.height,
      DEFAULT_STAGE_TRANSFORM
    );
    const shifted = computeKeyboardShiftTransform({
      baseStage,
      currentStage,
      content,
      baseTransform: DEFAULT_STAGE_TRANSFORM,
      focus: { fx: 0.5, fy: 0.15 },
    });
    expect(shifted).not.toBeNull();
    if (!shifted) return;

    const nextRect = computeStageRenderedRect(
      currentStage.width,
      currentStage.height,
      content.width,
      content.height,
      shifted
    );
    expect(nextRect.top).toBeCloseTo(prevRect.top, 0);
    const focusScreenY = nextRect.top + 0.15 * nextRect.height;
    expect(focusScreenY).toBeGreaterThanOrEqual(36);
    expect(focusScreenY).toBeLessThanOrEqual(currentStage.height - 36);
  });

  it('requires shrink above the bare IME bar height when the system soft keyboard is dismissed', () => {
    // Active system soft keyboard -> standard 80px threshold
    expect(resolveMinKeyboardShrinkPx('ime', 300, 408)).toBe(MIN_KEYBOARD_SHRINK_PX);
    // Dismissed soft keyboard (inset=0) leaving a 108px bare IME bar -> requires >= 148px so bare bar does not keep zoom stuck
    expect(resolveMinKeyboardShrinkPx('ime', 0, 108)).toBe(148);
    // Built-in computer keyboard mode always uses standard threshold
    expect(resolveMinKeyboardShrinkPx('computer', 0, 260)).toBe(MIN_KEYBOARD_SHRINK_PX);
  });
});
