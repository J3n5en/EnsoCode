import { describe, expect, it } from 'vitest';
import {
  clampVelocity,
  computePointerVelocity,
  createTouchGestureController,
  DEFAULT_TOUCH_GESTURE_CONFIG,
  MAX_INERTIA_VELOCITY_PX_PER_MS,
  normalizeTouchGestureConfig,
  type RemoteScreenPointerMode,
  stepInertiaVelocity,
  type TouchGestureEmit,
} from './screenTouchGesture';

describe('screenTouchGesture', () => {
  describe('config & pure helpers', () => {
    it('exports a frozen default config and normalizes invalid overrides safely', () => {
      expect(Object.isFrozen(DEFAULT_TOUCH_GESTURE_CONFIG)).toBe(true);
      const validModes: RemoteScreenPointerMode[] = ['touch', 'pointer', 'trackpad'];
      expect(validModes).toHaveLength(3);

      const normalized = normalizeTouchGestureConfig({
        dragThresholdPx: Number.NaN,
        holdDragThresholdPx: -1,
        longPressMs: -10,
        doubleTapMs: Number.POSITIVE_INFINITY,
        doubleTapMaxDistPx: -1,
        scrollGain: 0,
        inertiaMinVelocityPxPerMs: -0.5,
        inertiaDecayPer16ms: 1.2,
        inertiaMaxDurationMs: Number.NaN,
        maxDragPoints: 999,
      });

      expect(normalized.dragThresholdPx).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.dragThresholdPx);
      expect(normalized.holdDragThresholdPx).toBe(20);
      expect(normalized.longPressMs).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.longPressMs);
      expect(normalized.doubleTapMs).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.doubleTapMs);
      expect(normalized.doubleTapMaxDistPx).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.doubleTapMaxDistPx);
      expect(normalized.scrollGain).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.scrollGain);
      expect(normalized.inertiaMinVelocityPxPerMs).toBe(
        DEFAULT_TOUCH_GESTURE_CONFIG.inertiaMinVelocityPxPerMs
      );
      expect(normalized.inertiaDecayPer16ms).toBe(DEFAULT_TOUCH_GESTURE_CONFIG.inertiaDecayPer16ms);
      expect(normalized.inertiaMaxDurationMs).toBe(
        DEFAULT_TOUCH_GESTURE_CONFIG.inertiaMaxDurationMs
      );
      expect(normalized.maxDragPoints).toBe(64);
      expect(normalizeTouchGestureConfig({ maxDragPoints: 1 }).maxDragPoints).toBe(2);
    });

    it('clamps velocity vectors while preserving direction and rejects non-finite values', () => {
      const clamped = clampVelocity(30, 40, 5);
      expect(clamped.vx).toBeCloseTo(3, 6);
      expect(clamped.vy).toBeCloseTo(4, 6);
      expect(Math.hypot(clamped.vx, clamped.vy)).toBeCloseTo(5, 6);

      expect(clampVelocity(0.5, -0.5, 5)).toEqual({ vx: 0.5, vy: -0.5 });
      expect(clampVelocity(Number.NaN, 1)).toEqual({ vx: 0, vy: 0 });
      expect(clampVelocity(1, Number.POSITIVE_INFINITY)).toEqual({ vx: 0, vy: 0 });
    });

    it('computes smoothed pointer velocity from recent samples and drops stale history', () => {
      const steady = computePointerVelocity(
        [
          { x: 0, y: 200, at: 100 },
          { x: 0, y: 184, at: 116 },
          { x: 0, y: 168, at: 132 },
          { x: 0, y: 152, at: 148 },
        ],
        148
      );
      expect(steady.vx).toBe(0);
      expect(steady.vy).toBeCloseTo(-1, 5);

      const stale = computePointerVelocity(
        [
          { x: 0, y: 200, at: 0 },
          { x: 0, y: 100, at: 16 },
          { x: 0, y: 100, at: 200 },
        ],
        200
      );
      expect(stale).toEqual({ vx: 0, vy: 0 });

      const spike = computePointerVelocity(
        [
          { x: 0, y: 0, at: 0 },
          { x: 0, y: -5000, at: 1 },
        ],
        1
      );
      expect(Math.hypot(spike.vx, spike.vy)).toBeCloseTo(MAX_INERTIA_VELOCITY_PX_PER_MS, 5);
    });

    it('steps inertia velocity with exponential decay and enforces termination bounds', () => {
      const config = normalizeTouchGestureConfig({
        scrollGain: 1,
        inertiaDecayPer16ms: 0.9,
        inertiaMaxDurationMs: 200,
      });

      const first = stepInertiaVelocity({ vx: 0, vy: -1, dtMs: 16, elapsedMs: 16, config });
      expect(first.active).toBe(true);
      expect(first.dy).toBeLessThan(0);
      expect(first.nextVy).toBeCloseTo(-0.9, 5);

      const noElapsed = stepInertiaVelocity({ vx: 0, vy: -1, dtMs: 0, elapsedMs: 16, config });
      expect(noElapsed).toEqual({ nextVx: 0, nextVy: -1, dx: 0, dy: 0, active: true });

      const expired = stepInertiaVelocity({ vx: 0, vy: -1, dtMs: 16, elapsedMs: 200, config });
      expect(expired).toEqual({ nextVx: 0, nextVy: 0, dx: 0, dy: 0, active: false });

      const nanStep = stepInertiaVelocity({
        vx: Number.NaN,
        vy: -1,
        dtMs: 16,
        elapsedMs: 16,
        config,
      });
      expect(nanStep).toEqual({ nextVx: 0, nextVy: 0, dx: 0, dy: 0, active: false });
    });
  });

  describe('touch mode', () => {
    it('emits tap on quick touch and ignores sub-threshold jitter', () => {
      const ctrl = createTouchGestureController();

      const down = ctrl.pointerDown({
        pointerId: 1,
        x: 100,
        y: 200,
        fx: 0.25,
        fy: 0.5,
        mode: 'touch',
        now: 1000,
      });
      expect(down.cancelInertia).toBe(false);
      expect(down.snapshot).toEqual({
        phase: 'pending',
        longPressActive: false,
        inertiaActive: false,
      });

      // Tiny jitter below dragThresholdPx (10)
      const jitter = ctrl.pointerMove({
        pointerId: 1,
        x: 104,
        y: 205,
        fx: 0.26,
        fy: 0.51,
        now: 1020,
      });
      expect(jitter.emitted).toEqual([]);
      expect(jitter.snapshot.phase).toBe('pending');

      const up = ctrl.pointerUp({
        pointerId: 1,
        x: 104,
        y: 205,
        fx: 0.26,
        fy: 0.51,
        now: 1050,
      });
      expect(up.emitted).toEqual([{ kind: 'tap', fx: 0.25, fy: 0.5 }]);
      expect(up.snapshot).toEqual({
        phase: 'idle',
        longPressActive: false,
        inertiaActive: false,
      });
    });

    it('detects double-tap within time and distance windows and resets afterwards', () => {
      const ctrl = createTouchGestureController({ doubleTapMs: 280, doubleTapMaxDistPx: 24 });

      ctrl.pointerDown({ pointerId: 1, x: 50, y: 60, fx: 0.2, fy: 0.3, mode: 'touch', now: 100 });
      const first = ctrl.pointerUp({
        pointerId: 1,
        x: 50,
        y: 60,
        fx: 0.2,
        fy: 0.3,
        now: 120,
      });
      expect(first.emitted).toEqual([{ kind: 'tap', fx: 0.2, fy: 0.3 }]);

      ctrl.pointerDown({ pointerId: 2, x: 60, y: 68, fx: 0.22, fy: 0.32, mode: 'touch', now: 300 });
      const second = ctrl.pointerUp({
        pointerId: 2,
        x: 60,
        y: 68,
        fx: 0.22,
        fy: 0.32,
        now: 340,
      });
      expect(second.emitted).toEqual([{ kind: 'doubleTap', fx: 0.22, fy: 0.32 }]);

      // A third quick tap should start a new tap, not emit another doubleTap
      ctrl.pointerDown({ pointerId: 3, x: 60, y: 68, fx: 0.22, fy: 0.32, mode: 'touch', now: 400 });
      const third = ctrl.pointerUp({
        pointerId: 3,
        x: 60,
        y: 68,
        fx: 0.22,
        fy: 0.32,
        now: 420,
      });
      expect(third.emitted).toEqual([{ kind: 'tap', fx: 0.22, fy: 0.32 }]);
    });

    it('emits separate taps when second tap exceeds doubleTapMs or doubleTapMaxDistPx', () => {
      const ctrl = createTouchGestureController({ doubleTapMs: 200, doubleTapMaxDistPx: 20 });

      ctrl.pointerDown({ pointerId: 1, x: 50, y: 50, fx: 0.5, fy: 0.5, mode: 'touch', now: 0 });
      expect(
        ctrl.pointerUp({ pointerId: 1, x: 50, y: 50, fx: 0.5, fy: 0.5, now: 20 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.5, fy: 0.5 }]);

      // Too far away within time
      ctrl.pointerDown({ pointerId: 2, x: 90, y: 50, fx: 0.6, fy: 0.5, mode: 'touch', now: 80 });
      expect(
        ctrl.pointerUp({ pointerId: 2, x: 90, y: 50, fx: 0.6, fy: 0.5, now: 100 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.6, fy: 0.5 }]);

      // Same spot but too late
      ctrl.pointerDown({ pointerId: 3, x: 90, y: 50, fx: 0.6, fy: 0.5, mode: 'touch', now: 400 });
      expect(
        ctrl.pointerUp({ pointerId: 3, x: 90, y: 50, fx: 0.6, fy: 0.5, now: 420 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.6, fy: 0.5 }]);
    });

    it('swipes to scroll, arms momentum inertia on flick, decays cleanly, and cancels on next touch', () => {
      const ctrl = createTouchGestureController({
        dragThresholdPx: 10,
        scrollGain: 2,
        inertiaMinVelocityPxPerMs: 0.15,
        inertiaDecayPer16ms: 0.9,
        inertiaMaxDurationMs: 1200,
      });

      ctrl.pointerDown({ pointerId: 1, x: 100, y: 300, fx: 0.5, fy: 0.6, mode: 'touch', now: 0 });

      const m1 = ctrl.pointerMove({
        pointerId: 1,
        x: 100,
        y: 280,
        fx: 0.5,
        fy: 0.56,
        now: 16,
      });
      expect(m1.snapshot.phase).toBe('scrolling');
      expect(m1.emitted).toEqual([{ kind: 'scroll', fx: 0.5, fy: 0.6, dx: 0, dy: -40 }]);

      // Long-press firing during active scroll must be ignored
      expect(ctrl.onLongPressElapsed(1, 500).emitted).toEqual([]);
      expect(ctrl.getSnapshot().phase).toBe('scrolling');

      const m2 = ctrl.pointerMove({
        pointerId: 1,
        x: 100,
        y: 250,
        fx: 0.5,
        fy: 0.5,
        now: 32,
      });
      expect(m2.emitted).toEqual([{ kind: 'scroll', fx: 0.5, fy: 0.6, dx: 0, dy: -60 }]);

      const up = ctrl.pointerUp({
        pointerId: 1,
        x: 100,
        y: 250,
        fx: 0.5,
        fy: 0.5,
        now: 36,
      });
      expect(up.emitted).toEqual([]);
      expect(up.snapshot).toEqual({
        phase: 'idle',
        longPressActive: false,
        inertiaActive: true,
      });

      // Step inertia and verify strictly decaying negative scroll deltas
      const inertiaDys: number[] = [];
      let now = 36;
      for (let i = 0; i < 4; i += 1) {
        now += 16;
        const step = ctrl.stepInertia(now);
        expect(step.active).toBe(true);
        expect(step.emitted).toHaveLength(1);
        const ev = step.emitted[0];
        expect(ev.kind).toBe('scroll');
        if (ev.kind === 'scroll') {
          expect(ev.fx).toBe(0.5);
          expect(ev.fy).toBe(0.6);
          expect(ev.dx).toBe(0);
          expect(ev.dy).toBeLessThan(0);
          inertiaDys.push(ev.dy);
        }
      }
      expect(Math.abs(inertiaDys[0])).toBeGreaterThan(Math.abs(inertiaDys[3]));

      // A new pointerDown immediately cancels inertia
      const nextDown = ctrl.pointerDown({
        pointerId: 2,
        x: 120,
        y: 200,
        fx: 0.4,
        fy: 0.4,
        mode: 'touch',
        now: now + 8,
      });
      expect(nextDown.cancelInertia).toBe(true);
      expect(nextDown.snapshot).toEqual({
        phase: 'pending',
        longPressActive: false,
        inertiaActive: false,
      });

      const afterCancelStep = ctrl.stepInertia(now + 24);
      expect(afterCancelStep.active).toBe(false);
      expect(afterCancelStep.emitted).toEqual([]);
    });

    it('only stops the page when a touch lands during inertia, without clicking under the finger', () => {
      const ctrl = createTouchGestureController();
      const at = { x: 0, fx: 0.5, fy: 0.5 };
      ctrl.pointerDown({ ...at, pointerId: 1, y: 200, mode: 'touch', now: 0 });
      ctrl.pointerMove({ ...at, pointerId: 1, y: 150, now: 16 });
      ctrl.pointerMove({ ...at, pointerId: 1, y: 100, now: 32 });
      expect(ctrl.pointerUp({ ...at, pointerId: 1, y: 100, now: 32 }).snapshot.inertiaActive).toBe(
        true
      );

      ctrl.pointerDown({ ...at, pointerId: 2, y: 200, mode: 'touch', now: 60 });
      expect(ctrl.pointerUp({ ...at, pointerId: 2, y: 200, now: 100 }).emitted).toEqual([]);

      ctrl.pointerDown({ ...at, pointerId: 3, y: 200, mode: 'touch', now: 150 });
      expect(ctrl.pointerUp({ ...at, pointerId: 3, y: 200, now: 190 }).emitted).toEqual([
        { kind: 'tap', fx: 0.5, fy: 0.5 },
      ]);
    });

    it('lets inertia decay naturally to a full stop without emitting zero deltas', () => {
      const ctrl = createTouchGestureController({
        scrollGain: 1.5,
        inertiaDecayPer16ms: 0.85,
        inertiaMaxDurationMs: 2000,
      });

      ctrl.pointerDown({ pointerId: 1, x: 0, y: 200, fx: 0.5, fy: 0.5, mode: 'touch', now: 0 });
      ctrl.pointerMove({ pointerId: 1, x: 0, y: 170, fx: 0.5, fy: 0.45, now: 16 });
      ctrl.pointerMove({ pointerId: 1, x: 0, y: 140, fx: 0.5, fy: 0.4, now: 32 });
      const up = ctrl.pointerUp({ pointerId: 1, x: 0, y: 140, fx: 0.5, fy: 0.4, now: 32 });
      expect(up.snapshot.inertiaActive).toBe(true);

      let t = 32;
      let steps = 0;
      let active = true;
      const emitted: TouchGestureEmit[] = [];
      while (active && steps < 200) {
        t += 16;
        steps += 1;
        const res = ctrl.stepInertia(t);
        emitted.push(...res.emitted);
        active = res.active;
      }

      expect(active).toBe(false);
      expect(steps).toBeLessThan(200);
      expect(emitted.length).toBeGreaterThan(3);
      for (const ev of emitted) {
        expect(ev.kind).toBe('scroll');
        if (ev.kind === 'scroll') {
          expect(ev.dx !== 0 || ev.dy !== 0).toBe(true);
        }
      }
      expect(ctrl.getSnapshot().inertiaActive).toBe(false);
    });

    it('does not arm inertia if the user stops and holds before lifting after scrolling', () => {
      const ctrl = createTouchGestureController();

      ctrl.pointerDown({ pointerId: 1, x: 100, y: 300, fx: 0.5, fy: 0.5, mode: 'touch', now: 0 });
      ctrl.pointerMove({ pointerId: 1, x: 100, y: 240, fx: 0.5, fy: 0.4, now: 16 });
      // Hold finger still for 120ms before lifting
      const up = ctrl.pointerUp({ pointerId: 1, x: 100, y: 240, fx: 0.5, fy: 0.4, now: 136 });
      expect(up.emitted).toEqual([]);
      expect(up.snapshot.inertiaActive).toBe(false);
      expect(ctrl.stepInertia(152)).toEqual({
        emitted: [],
        active: false,
        snapshot: { phase: 'idle', longPressActive: false, inertiaActive: false },
      });
    });

    it('long-press + release in touch mode defers rightClick until pointerUp', () => {
      const ctrl = createTouchGestureController();

      ctrl.pointerDown({ pointerId: 7, x: 80, y: 120, fx: 0.3, fy: 0.4, mode: 'touch', now: 0 });

      const lp = ctrl.onLongPressElapsed(7, 450);
      expect(lp.emitted).toEqual([]);
      expect(lp.snapshot).toEqual({
        phase: 'long-press-ready',
        longPressActive: true,
        inertiaActive: false,
      });

      // Tiny finger wobble below threshold stays in long-press-ready
      const wobble = ctrl.pointerMove({
        pointerId: 7,
        x: 84,
        y: 123,
        fx: 0.31,
        fy: 0.41,
        now: 500,
      });
      expect(wobble.emitted).toEqual([]);
      expect(wobble.snapshot).toEqual({
        phase: 'long-press-ready',
        longPressActive: true,
        inertiaActive: false,
      });

      const up = ctrl.pointerUp({
        pointerId: 7,
        x: 84,
        y: 123,
        fx: 0.31,
        fy: 0.41,
        now: 550,
      });
      expect(up.emitted).toEqual([{ kind: 'rightClick', fx: 0.3, fy: 0.4 }]);
      expect(up.snapshot).toEqual({
        phase: 'idle',
        longPressActive: false,
        inertiaActive: false,
      });
    });

    it('long-press + drag in touch mode emits drag without firing rightClick', () => {
      const ctrl = createTouchGestureController({ dragThresholdPx: 10, maxDragPoints: 5 });

      ctrl.pointerDown({ pointerId: 9, x: 50, y: 50, fx: 0.1, fy: 0.1, mode: 'touch', now: 0 });
      const lp = ctrl.onLongPressElapsed(9, 450);
      expect(lp.emitted).toEqual([]);
      expect(lp.snapshot.phase).toBe('long-press-ready');

      const m1 = ctrl.pointerMove({
        pointerId: 9,
        x: 70,
        y: 50,
        fx: 0.2,
        fy: 0.1,
        now: 480,
      });
      expect(m1.emitted).toEqual([]);
      expect(m1.snapshot).toEqual({
        phase: 'dragging',
        longPressActive: false,
        inertiaActive: false,
      });

      ctrl.pointerMove({ pointerId: 9, x: 100, y: 60, fx: 0.35, fy: 0.15, now: 500 });
      ctrl.pointerMove({ pointerId: 9, x: 130, y: 70, fx: 0.5, fy: 0.2, now: 520 });

      const up = ctrl.pointerUp({
        pointerId: 9,
        x: 150,
        y: 80,
        fx: 0.6,
        fy: 0.25,
        now: 540,
      });
      expect(up.emitted).toEqual([
        {
          kind: 'drag',
          fromFx: 0.1,
          fromFy: 0.1,
          toFx: 0.6,
          toFy: 0.25,
          points: [
            { fx: 0.1, fy: 0.1 },
            { fx: 0.2, fy: 0.1 },
            { fx: 0.35, fy: 0.15 },
            { fx: 0.5, fy: 0.2 },
            { fx: 0.6, fy: 0.25 },
          ],
        },
      ]);
      expect(up.snapshot.phase).toBe('idle');
    });
  });

  describe('after the long-press hint', () => {
    const held = (jitterX = 0) => {
      const ctrl = createTouchGestureController();
      const at = { pointerId: 1, y: 100, fx: 0.5, fy: 0.5 };
      ctrl.pointerDown({ ...at, x: 100, mode: 'touch', now: 0 });
      ctrl.pointerMove({ ...at, x: 100 + jitterX, now: 200 });
      ctrl.onLongPressElapsed(1, 450);
      return { ctrl, at };
    };

    it.each([
      [0, 119.9, 'long-press-ready'],
      [0, 120, 'dragging'],
      [9, 128.9, 'long-press-ready'],
      [9, 129, 'dragging'],
      [-9, 110.9, 'long-press-ready'],
      [-9, 111, 'dragging'],
    ])('after a %ipx wobble, x=%f is %s', (jitter, x, phase) => {
      const { ctrl, at } = held(jitter);
      expect(ctrl.pointerMove({ ...at, x, now: 500 }).snapshot.phase).toBe(phase);
    });
  });

  describe('scroll-only touches', () => {
    const down = () => {
      const ctrl = createTouchGestureController();
      const at = { pointerId: 1, x: 100, fx: 0.2, fy: 0.3 };
      ctrl.pointerDown({ ...at, y: 100, mode: 'touch', now: 0, scrollOnly: true });
      return { ctrl, at };
    };

    it('never taps, right-clicks or drags', () => {
      const { ctrl, at } = down();
      expect(ctrl.onLongPressElapsed(1, 450)).toEqual({
        emitted: [],
        snapshot: { phase: 'pending', longPressActive: false, inertiaActive: false },
      });
      expect(ctrl.pointerMove({ ...at, y: 109.9, now: 460 }).emitted).toEqual([]);
      expect(ctrl.pointerUp({ ...at, y: 109.9, now: 470 }).emitted).toEqual([]);
    });

    it('scrolls from 10px on, at the point it was given', () => {
      const { ctrl, at } = down();
      expect(ctrl.pointerMove({ ...at, y: 110, fx: 0.9, now: 16 }).emitted).toEqual([
        { kind: 'scroll', fx: 0.2, fy: 0.3, dx: 0, dy: 16 },
      ]);
    });
  });

  describe('pointer mode', () => {
    it('single-finger swipe drags directly and caps sampled points at maxDragPoints', () => {
      const ctrl = createTouchGestureController({ dragThresholdPx: 8, maxDragPoints: 4 });

      ctrl.pointerDown({ pointerId: 3, x: 10, y: 10, fx: 0.1, fy: 0.1, mode: 'pointer', now: 0 });
      const m1 = ctrl.pointerMove({ pointerId: 3, x: 25, y: 15, fx: 0.2, fy: 0.15, now: 16 });
      expect(m1.emitted).toEqual([]);
      expect(m1.snapshot.phase).toBe('dragging');

      ctrl.pointerMove({ pointerId: 3, x: 40, y: 20, fx: 0.3, fy: 0.2, now: 32 });
      ctrl.pointerMove({ pointerId: 3, x: 55, y: 25, fx: 0.4, fy: 0.25, now: 48 });
      ctrl.pointerMove({ pointerId: 3, x: 70, y: 30, fx: 0.5, fy: 0.3, now: 64 });

      const up = ctrl.pointerUp({ pointerId: 3, x: 85, y: 35, fx: 0.6, fy: 0.35, now: 80 });
      expect(up.emitted).toHaveLength(1);
      const drag = up.emitted[0];
      expect(drag.kind).toBe('drag');
      if (drag.kind === 'drag') {
        expect(drag.fromFx).toBe(0.1);
        expect(drag.fromFy).toBe(0.1);
        expect(drag.toFx).toBe(0.6);
        expect(drag.toFy).toBe(0.35);
        expect(drag.points).toHaveLength(4);
        expect(drag.points[0]).toEqual({ fx: 0.1, fy: 0.1 });
        expect(drag.points[3]).toEqual({ fx: 0.6, fy: 0.35 });
      }
    });

    it('emits rightClick immediately on long-press and ignores subsequent move/up', () => {
      const ctrl = createTouchGestureController();

      ctrl.pointerDown({ pointerId: 4, x: 100, y: 100, fx: 0.4, fy: 0.6, mode: 'pointer', now: 0 });
      const lp = ctrl.onLongPressElapsed(4, 450);
      expect(lp.emitted).toEqual([{ kind: 'rightClick', fx: 0.4, fy: 0.6 }]);
      expect(lp.snapshot).toEqual({
        phase: 'idle',
        longPressActive: false,
        inertiaActive: false,
      });

      expect(
        ctrl.pointerMove({ pointerId: 4, x: 200, y: 200, fx: 0.8, fy: 0.8, now: 500 }).emitted
      ).toEqual([]);
      expect(
        ctrl.pointerUp({ pointerId: 4, x: 200, y: 200, fx: 0.8, fy: 0.8, now: 520 }).emitted
      ).toEqual([]);
    });
  });

  describe('clamping, cancellation & defensive edge cases', () => {
    it('clamps out-of-range normalized coords and caps wild flick velocities', () => {
      const ctrl = createTouchGestureController({
        scrollGain: 1.5,
        inertiaDecayPer16ms: 0.92,
        inertiaMaxDurationMs: 120,
      });

      ctrl.pointerDown({ pointerId: 1, x: 0, y: 0, fx: -0.5, fy: 1.8, mode: 'touch', now: 0 });
      // Extreme single-frame spike
      ctrl.pointerMove({ pointerId: 1, x: 0, y: -10_000, fx: 0.5, fy: 0.5, now: 1 });
      const up = ctrl.pointerUp({ pointerId: 1, x: 0, y: -10_000, fx: 0.5, fy: 0.5, now: 1 });
      expect(up.snapshot.inertiaActive).toBe(true);

      const firstStep = ctrl.stepInertia(17);
      expect(firstStep.emitted).toHaveLength(1);
      const ev = firstStep.emitted[0];
      expect(ev.kind).toBe('scroll');
      if (ev.kind === 'scroll') {
        expect(ev.fx).toBe(0);
        expect(ev.fy).toBe(1);
        // Capped at MAX_INERTIA_VELOCITY_PX_PER_MS (4.5 px/ms) -> ~104 px per 16ms, nowhere near 15000
        expect(Math.abs(ev.dy)).toBeLessThan(200);
        expect(ev.dy).toBeLessThan(0);
      }

      // Exceeding inertiaMaxDurationMs terminates cleanly
      const expired = ctrl.stepInertia(1 + 120);
      expect(expired.active).toBe(false);
      expect(expired.emitted).toEqual([]);
      expect(expired.snapshot.inertiaActive).toBe(false);
    });

    it('ignores NaN/Infinity inputs and mismatched pointerIds without corrupting state', () => {
      const ctrl = createTouchGestureController();

      expect(
        ctrl.pointerDown({
          pointerId: 1,
          x: Number.NaN,
          y: 0,
          fx: 0.5,
          fy: 0.5,
          mode: 'touch',
          now: 0,
        }).snapshot.phase
      ).toBe('idle');

      ctrl.pointerDown({ pointerId: 1, x: 50, y: 50, fx: 0.5, fy: 0.5, mode: 'touch', now: 10 });

      // Wrong pointerId ignored
      expect(
        ctrl.pointerMove({ pointerId: 2, x: 150, y: 50, fx: 0.8, fy: 0.5, now: 20 }).emitted
      ).toEqual([]);
      expect(ctrl.onLongPressElapsed(2, 500).emitted).toEqual([]);
      expect(
        ctrl.pointerUp({ pointerId: 2, x: 50, y: 50, fx: 0.5, fy: 0.5, now: 30 }).emitted
      ).toEqual([]);

      // NaN move/up/longPress ignored
      expect(
        ctrl.pointerMove({
          pointerId: 1,
          x: Number.POSITIVE_INFINITY,
          y: 50,
          fx: 0.5,
          fy: 0.5,
          now: 25,
        }).emitted
      ).toEqual([]);
      expect(ctrl.onLongPressElapsed(1, Number.NaN).emitted).toEqual([]);
      expect(
        ctrl.pointerUp({
          pointerId: 1,
          x: 50,
          y: 50,
          fx: Number.NaN,
          fy: 0.5,
          now: 30,
        }).emitted
      ).toEqual([]);

      // Original pointer is still intact and completes normally
      expect(
        ctrl.pointerUp({ pointerId: 1, x: 50, y: 50, fx: 0.5, fy: 0.5, now: 40 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.5, fy: 0.5 }]);
    });

    it('cancels active gesture, long-press, inertia, and double-tap history', () => {
      const ctrl = createTouchGestureController();

      // Arm inertia
      ctrl.pointerDown({ pointerId: 1, x: 0, y: 200, fx: 0.5, fy: 0.5, mode: 'touch', now: 0 });
      ctrl.pointerMove({ pointerId: 1, x: 0, y: 150, fx: 0.5, fy: 0.4, now: 16 });
      ctrl.pointerUp({ pointerId: 1, x: 0, y: 150, fx: 0.5, fy: 0.4, now: 16 });
      expect(ctrl.getSnapshot().inertiaActive).toBe(true);

      const cancelled = ctrl.cancel();
      expect(cancelled).toEqual({
        phase: 'idle',
        longPressActive: false,
        inertiaActive: false,
      });
      expect(ctrl.stepInertia(32).active).toBe(false);

      // Tap, then cancel, then tap again should not emit doubleTap
      ctrl.pointerDown({ pointerId: 2, x: 10, y: 10, fx: 0.2, fy: 0.2, mode: 'touch', now: 100 });
      expect(
        ctrl.pointerUp({ pointerId: 2, x: 10, y: 10, fx: 0.2, fy: 0.2, now: 110 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.2, fy: 0.2 }]);

      ctrl.cancel();

      ctrl.pointerDown({ pointerId: 3, x: 10, y: 10, fx: 0.2, fy: 0.2, mode: 'touch', now: 150 });
      expect(
        ctrl.pointerUp({ pointerId: 3, x: 10, y: 10, fx: 0.2, fy: 0.2, now: 160 }).emitted
      ).toEqual([{ kind: 'tap', fx: 0.2, fy: 0.2 }]);
    });
  });
});
