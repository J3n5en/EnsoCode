import { clamp01, REMOTE_SCREEN_LIMITS } from './remoteScreen';

export type RemoteScreenPointerMode = 'touch' | 'pointer' | 'trackpad';
export type TouchGestureActiveMode = Exclude<RemoteScreenPointerMode, 'trackpad'>;
export type TouchGesturePhase = 'idle' | 'pending' | 'scrolling' | 'long-press-ready' | 'dragging';

export interface TouchGestureConfig {
  dragThresholdPx: number;
  /** 长按出提示后，离出提示的位置多远才算开始拖选 */
  holdDragThresholdPx: number;
  longPressMs: number;
  doubleTapMs: number;
  doubleTapMaxDistPx: number;
  scrollGain: number;
  inertiaMinVelocityPxPerMs: number;
  inertiaDecayPer16ms: number;
  inertiaMaxDurationMs: number;
  maxDragPoints: number;
}

export interface TouchGesturePoint {
  fx: number;
  fy: number;
}

export type TouchGestureEmit =
  | { kind: 'tap'; fx: number; fy: number }
  | { kind: 'doubleTap'; fx: number; fy: number }
  | { kind: 'rightClick'; fx: number; fy: number }
  | { kind: 'scroll'; fx: number; fy: number; dx: number; dy: number }
  | {
      kind: 'drag';
      fromFx: number;
      fromFy: number;
      toFx: number;
      toFy: number;
      points: TouchGesturePoint[];
    };

export interface TouchGestureSnapshot {
  phase: TouchGesturePhase;
  longPressActive: boolean;
  inertiaActive: boolean;
}

export interface TouchVelocitySample {
  x: number;
  y: number;
  at: number;
}

export interface TouchVelocity {
  vx: number;
  vy: number;
}

export interface TouchInertiaStepInput {
  vx: number;
  vy: number;
  dtMs: number;
  elapsedMs: number;
  config: TouchGestureConfig;
}

export interface TouchInertiaStepResult {
  nextVx: number;
  nextVy: number;
  dx: number;
  dy: number;
  active: boolean;
}

export interface TouchGesturePointerDownInput {
  pointerId: number;
  x: number;
  y: number;
  fx: number;
  fy: number;
  mode: TouchGestureActiveMode;
  now: number;
  /** 只认滑动：轻点和长按都不算操作 */
  scrollOnly?: boolean;
}

export interface TouchGesturePointerMoveInput {
  pointerId: number;
  x: number;
  y: number;
  fx: number;
  fy: number;
  now: number;
}

export interface TouchGesturePointerUpInput {
  pointerId: number;
  x: number;
  y: number;
  fx: number;
  fy: number;
  now: number;
}

export interface TouchGesturePointerDownResult {
  cancelInertia: boolean;
  snapshot: TouchGestureSnapshot;
}

export interface TouchGestureEmitResult {
  emitted: TouchGestureEmit[];
  snapshot: TouchGestureSnapshot;
}

export interface TouchGestureInertiaResult {
  emitted: TouchGestureEmit[];
  active: boolean;
  snapshot: TouchGestureSnapshot;
}

export interface TouchGestureController {
  pointerDown(input: TouchGesturePointerDownInput): TouchGesturePointerDownResult;
  onLongPressElapsed(pointerId: number, now: number): TouchGestureEmitResult;
  pointerMove(input: TouchGesturePointerMoveInput): TouchGestureEmitResult;
  pointerUp(input: TouchGesturePointerUpInput): TouchGestureEmitResult;
  stepInertia(now: number): TouchGestureInertiaResult;
  cancel(): TouchGestureSnapshot;
  getSnapshot(): TouchGestureSnapshot;
}

export const VELOCITY_SAMPLE_WINDOW_MS = 80;
export const MAX_INERTIA_VELOCITY_PX_PER_MS = 4.5;
export const INERTIA_STOP_SPEED_PX_PER_MS = 0.04;

const MAX_SCROLL_DELTA = 2000;
const MIN_INERTIA_DECAY = 0.01;
const MAX_INERTIA_DECAY = 0.99;
const MIN_DRAG_POINTS = 2;

export const DEFAULT_TOUCH_GESTURE_CONFIG: Readonly<TouchGestureConfig> = Object.freeze({
  dragThresholdPx: 10,
  holdDragThresholdPx: 20,
  longPressMs: 450,
  doubleTapMs: 280,
  doubleTapMaxDistPx: 24,
  scrollGain: 1.6,
  inertiaMinVelocityPxPerMs: 0.15,
  inertiaDecayPer16ms: 0.92,
  inertiaMaxDurationMs: 1800,
  maxDragPoints: 16,
});

type GestureState =
  | { phase: 'idle' }
  | {
      phase: 'pending';
      pointerId: number;
      mode: TouchGestureActiveMode;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startFx: number;
      startFy: number;
      startedAt: number;
      /** 这一下是用来按停惯性滚动的，松手不算点击 */
      stoppedInertia: boolean;
      scrollOnly: boolean;
    }
  | {
      phase: 'scrolling';
      pointerId: number;
      mode: 'touch';
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startFx: number;
      startFy: number;
      residualX: number;
      residualY: number;
      samples: TouchVelocitySample[];
    }
  | {
      phase: 'long-press-ready';
      pointerId: number;
      mode: 'touch';
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startFx: number;
      startFy: number;
    }
  | {
      phase: 'dragging';
      pointerId: number;
      mode: TouchGestureActiveMode;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      startFx: number;
      startFy: number;
      points: TouchGesturePoint[];
    };

interface InertiaState {
  fx: number;
  fy: number;
  vx: number;
  vy: number;
  startedAt: number;
  lastAt: number;
}

interface TapRecord {
  at: number;
  x: number;
  y: number;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function sanitizeNonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function sanitizePositive(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function sanitizeDecay(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value >= 1) {
    return fallback;
  }
  return clampNumber(value, MIN_INERTIA_DECAY, MAX_INERTIA_DECAY);
}

export function normalizeTouchGestureConfig(
  overrides?: Partial<TouchGestureConfig>
): TouchGestureConfig {
  const rawMaxDragPoints = sanitizePositive(
    overrides?.maxDragPoints,
    DEFAULT_TOUCH_GESTURE_CONFIG.maxDragPoints
  );
  return {
    dragThresholdPx: sanitizeNonNegative(
      overrides?.dragThresholdPx,
      DEFAULT_TOUCH_GESTURE_CONFIG.dragThresholdPx
    ),
    holdDragThresholdPx: sanitizeNonNegative(
      overrides?.holdDragThresholdPx,
      DEFAULT_TOUCH_GESTURE_CONFIG.holdDragThresholdPx
    ),
    longPressMs: sanitizeNonNegative(
      overrides?.longPressMs,
      DEFAULT_TOUCH_GESTURE_CONFIG.longPressMs
    ),
    doubleTapMs: sanitizeNonNegative(
      overrides?.doubleTapMs,
      DEFAULT_TOUCH_GESTURE_CONFIG.doubleTapMs
    ),
    doubleTapMaxDistPx: sanitizeNonNegative(
      overrides?.doubleTapMaxDistPx,
      DEFAULT_TOUCH_GESTURE_CONFIG.doubleTapMaxDistPx
    ),
    scrollGain: sanitizePositive(overrides?.scrollGain, DEFAULT_TOUCH_GESTURE_CONFIG.scrollGain),
    inertiaMinVelocityPxPerMs: sanitizePositive(
      overrides?.inertiaMinVelocityPxPerMs,
      DEFAULT_TOUCH_GESTURE_CONFIG.inertiaMinVelocityPxPerMs
    ),
    inertiaDecayPer16ms: sanitizeDecay(
      overrides?.inertiaDecayPer16ms,
      DEFAULT_TOUCH_GESTURE_CONFIG.inertiaDecayPer16ms
    ),
    inertiaMaxDurationMs: sanitizeNonNegative(
      overrides?.inertiaMaxDurationMs,
      DEFAULT_TOUCH_GESTURE_CONFIG.inertiaMaxDurationMs
    ),
    maxDragPoints: clampNumber(
      Math.floor(rawMaxDragPoints),
      MIN_DRAG_POINTS,
      REMOTE_SCREEN_LIMITS.maxDragPoints
    ),
  };
}

function normalizeScrollDelta(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return normalizeZero(clampNumber(Math.round(raw), -MAX_SCROLL_DELTA, MAX_SCROLL_DELTA));
}

export function clampVelocity(
  vx: number,
  vy: number,
  maxSpeedPxPerMs = MAX_INERTIA_VELOCITY_PX_PER_MS
): TouchVelocity {
  if (!Number.isFinite(vx) || !Number.isFinite(vy)) {
    return { vx: 0, vy: 0 };
  }
  const safeMax = sanitizePositive(maxSpeedPxPerMs, MAX_INERTIA_VELOCITY_PX_PER_MS);
  const speed = Math.hypot(vx, vy);
  if (speed <= safeMax || speed === 0) {
    return { vx: normalizeZero(vx), vy: normalizeZero(vy) };
  }
  const scale = safeMax / speed;
  return {
    vx: normalizeZero(vx * scale),
    vy: normalizeZero(vy * scale),
  };
}

function pruneVelocitySamples(
  samples: readonly TouchVelocitySample[],
  now: number,
  windowMs: number
): TouchVelocitySample[] {
  const cutoff = now - windowMs;
  const recent: TouchVelocitySample[] = [];
  for (const sample of samples) {
    if (
      Number.isFinite(sample.x) &&
      Number.isFinite(sample.y) &&
      Number.isFinite(sample.at) &&
      sample.at >= cutoff &&
      sample.at <= now
    ) {
      recent.push(sample);
    }
  }
  return recent;
}

export function computePointerVelocity(
  samples: readonly TouchVelocitySample[],
  now: number,
  windowMs = VELOCITY_SAMPLE_WINDOW_MS,
  maxSpeedPxPerMs = MAX_INERTIA_VELOCITY_PX_PER_MS
): TouchVelocity {
  if (!Number.isFinite(now)) {
    return { vx: 0, vy: 0 };
  }
  const safeWindow = sanitizePositive(windowMs, VELOCITY_SAMPLE_WINDOW_MS);
  const recent = pruneVelocitySamples(samples, now, safeWindow);
  if (recent.length < 2) {
    return { vx: 0, vy: 0 };
  }

  const firstAt = recent[0].at;
  const span = Math.max(1, now - firstAt);
  let weightedVx = 0;
  let weightedVy = 0;
  let totalWeight = 0;

  for (let i = 1; i < recent.length; i += 1) {
    const prev = recent[i - 1];
    const curr = recent[i];
    const segDt = curr.at - prev.at;
    if (segDt <= 0) continue;
    const midAt = (prev.at + curr.at) / 2;
    const recencyWeight = 0.5 + 0.5 * clampNumber((midAt - firstAt) / span, 0, 1);
    const weight = segDt * recencyWeight;
    weightedVx += ((curr.x - prev.x) / segDt) * weight;
    weightedVy += ((curr.y - prev.y) / segDt) * weight;
    totalWeight += weight;
  }

  if (totalWeight <= 0) {
    return { vx: 0, vy: 0 };
  }
  return clampVelocity(weightedVx / totalWeight, weightedVy / totalWeight, maxSpeedPxPerMs);
}

function computeInertiaStopSpeed(config: TouchGestureConfig): number {
  return Math.min(INERTIA_STOP_SPEED_PX_PER_MS, config.inertiaMinVelocityPxPerMs * 0.5);
}

export function stepInertiaVelocity(input: TouchInertiaStepInput): TouchInertiaStepResult {
  const { vx, vy, dtMs, elapsedMs } = input;
  const config = normalizeTouchGestureConfig(input.config);
  if (
    !Number.isFinite(vx) ||
    !Number.isFinite(vy) ||
    !Number.isFinite(dtMs) ||
    !Number.isFinite(elapsedMs)
  ) {
    return { nextVx: 0, nextVy: 0, dx: 0, dy: 0, active: false };
  }
  if (elapsedMs >= config.inertiaMaxDurationMs) {
    return { nextVx: 0, nextVy: 0, dx: 0, dy: 0, active: false };
  }
  if (dtMs <= 0) {
    return { nextVx: normalizeZero(vx), nextVy: normalizeZero(vy), dx: 0, dy: 0, active: true };
  }

  const decay = config.inertiaDecayPer16ms ** (dtMs / 16);
  const decayRate = -Math.log(config.inertiaDecayPer16ms) / 16;
  const integralFactor = (1 - decay) / decayRate;

  const dx = normalizeScrollDelta(vx * integralFactor * config.scrollGain);
  const dy = normalizeScrollDelta(vy * integralFactor * config.scrollGain);
  if (dx === 0 && dy === 0) {
    return { nextVx: 0, nextVy: 0, dx: 0, dy: 0, active: false };
  }

  const nextVx = normalizeZero(vx * decay);
  const nextVy = normalizeZero(vy * decay);
  const stopSpeed = computeInertiaStopSpeed(config);
  const active = Math.hypot(nextVx, nextVy) >= stopSpeed;

  return {
    nextVx: active ? nextVx : 0,
    nextVy: active ? nextVy : 0,
    dx,
    dy,
    active,
  };
}

function appendDragPoint(
  points: readonly TouchGesturePoint[],
  point: TouchGesturePoint,
  maxDragPoints: number
): TouchGesturePoint[] {
  const next = points.slice();
  const last = next[next.length - 1];
  if (last && last.fx === point.fx && last.fy === point.fy) {
    return next;
  }
  if (next.length < maxDragPoints) {
    next.push(point);
  } else if (next.length > 0) {
    next[next.length - 1] = point;
  }
  return next;
}

function finalizeDragPoints(
  points: readonly TouchGesturePoint[],
  startFx: number,
  startFy: number,
  endFx: number,
  endFy: number,
  maxDragPoints: number
): TouchGesturePoint[] {
  if (points.length === 0) {
    return [
      { fx: startFx, fy: startFy },
      { fx: endFx, fy: endFy },
    ];
  }
  if (points.length === 1) {
    return [points[0], { fx: endFx, fy: endFy }];
  }
  const last = points[points.length - 1];
  if (last.fx === endFx && last.fy === endFy) {
    return points.slice(0, maxDragPoints);
  }
  if (points.length < maxDragPoints) {
    return [...points, { fx: endFx, fy: endFy }];
  }
  return [...points.slice(0, maxDragPoints - 1), { fx: endFx, fy: endFy }];
}

function isFinitePointerInput(input: {
  pointerId: number;
  x: number;
  y: number;
  fx: number;
  fy: number;
  now: number;
}): boolean {
  return (
    Number.isFinite(input.pointerId) &&
    Number.isFinite(input.x) &&
    Number.isFinite(input.y) &&
    Number.isFinite(input.fx) &&
    Number.isFinite(input.fy) &&
    Number.isFinite(input.now)
  );
}

export function createTouchGestureController(
  configOverrides?: Partial<TouchGestureConfig>
): TouchGestureController {
  const config = normalizeTouchGestureConfig(configOverrides);

  let state: GestureState = { phase: 'idle' };
  let inertia: InertiaState | null = null;
  let lastTap: TapRecord | null = null;

  function getSnapshot(): TouchGestureSnapshot {
    return {
      phase: state.phase,
      longPressActive: state.phase === 'long-press-ready',
      inertiaActive: inertia !== null,
    };
  }

  function pointerDown(input: TouchGesturePointerDownInput): TouchGesturePointerDownResult {
    if (!isFinitePointerInput(input)) {
      return { cancelInertia: false, snapshot: getSnapshot() };
    }
    const cancelInertia = inertia !== null;
    inertia = null;

    const startFx = clamp01(input.fx);
    const startFy = clamp01(input.fy);
    state = {
      phase: 'pending',
      pointerId: input.pointerId,
      mode: input.mode,
      startX: input.x,
      startY: input.y,
      lastX: input.x,
      lastY: input.y,
      startFx,
      startFy,
      startedAt: input.now,
      stoppedInertia: cancelInertia,
      scrollOnly: input.scrollOnly === true,
    };
    return { cancelInertia, snapshot: getSnapshot() };
  }

  function onLongPressElapsed(pointerId: number, now: number): TouchGestureEmitResult {
    if (!Number.isFinite(pointerId) || !Number.isFinite(now)) {
      return { emitted: [], snapshot: getSnapshot() };
    }
    if (state.phase !== 'pending' || state.pointerId !== pointerId || state.scrollOnly) {
      return { emitted: [], snapshot: getSnapshot() };
    }

    lastTap = null;
    const mode = state.mode;
    switch (mode) {
      case 'pointer': {
        const emitted: TouchGestureEmit[] = [
          { kind: 'rightClick', fx: state.startFx, fy: state.startFy },
        ];
        state = { phase: 'idle' };
        return { emitted, snapshot: getSnapshot() };
      }
      case 'touch': {
        state = {
          phase: 'long-press-ready',
          pointerId: state.pointerId,
          mode: 'touch',
          startX: state.lastX,
          startY: state.lastY,
          lastX: state.lastX,
          lastY: state.lastY,
          startFx: state.startFx,
          startFy: state.startFy,
        };
        return { emitted: [], snapshot: getSnapshot() };
      }
      default: {
        const _exhaustive: never = mode;
        return _exhaustive;
      }
    }
  }

  function pointerMove(input: TouchGesturePointerMoveInput): TouchGestureEmitResult {
    if (!isFinitePointerInput(input)) {
      return { emitted: [], snapshot: getSnapshot() };
    }
    if (state.phase === 'idle' || state.pointerId !== input.pointerId) {
      return { emitted: [], snapshot: getSnapshot() };
    }

    const fx = clamp01(input.fx);
    const fy = clamp01(input.fy);

    switch (state.phase) {
      case 'pending': {
        const dist = Math.hypot(input.x - state.startX, input.y - state.startY);
        if (dist < config.dragThresholdPx) {
          state.lastX = input.x;
          state.lastY = input.y;
          return { emitted: [], snapshot: getSnapshot() };
        }
        lastTap = null;
        if (state.mode === 'touch') {
          const deltaX = input.x - state.startX;
          const deltaY = input.y - state.startY;
          const scaledX = deltaX * config.scrollGain;
          const scaledY = deltaY * config.scrollGain;
          const dx = normalizeScrollDelta(scaledX);
          const dy = normalizeScrollDelta(scaledY);
          const residualX = Math.abs(scaledX) <= MAX_SCROLL_DELTA ? scaledX - dx : 0;
          const residualY = Math.abs(scaledY) <= MAX_SCROLL_DELTA ? scaledY - dy : 0;

          const initialSamples: TouchVelocitySample[] =
            input.now >= state.startedAt
              ? pruneVelocitySamples(
                  [
                    { x: state.startX, y: state.startY, at: state.startedAt },
                    { x: input.x, y: input.y, at: input.now },
                  ],
                  input.now,
                  VELOCITY_SAMPLE_WINDOW_MS
                )
              : [{ x: input.x, y: input.y, at: input.now }];
          state = {
            phase: 'scrolling',
            pointerId: state.pointerId,
            mode: 'touch',
            startX: state.startX,
            startY: state.startY,
            lastX: input.x,
            lastY: input.y,
            startFx: state.startFx,
            startFy: state.startFy,
            residualX,
            residualY,
            samples: initialSamples,
          };

          const emitted: TouchGestureEmit[] =
            dx !== 0 || dy !== 0
              ? [{ kind: 'scroll', fx: state.startFx, fy: state.startFy, dx, dy }]
              : [];
          return { emitted, snapshot: getSnapshot() };
        }

        state = {
          phase: 'dragging',
          pointerId: state.pointerId,
          mode: 'pointer',
          startX: state.startX,
          startY: state.startY,
          lastX: input.x,
          lastY: input.y,
          startFx: state.startFx,
          startFy: state.startFy,
          points: appendDragPoint(
            [{ fx: state.startFx, fy: state.startFy }],
            { fx, fy },
            config.maxDragPoints
          ),
        };
        return { emitted: [], snapshot: getSnapshot() };
      }

      case 'scrolling': {
        const deltaX = input.x - state.lastX;
        const deltaY = input.y - state.lastY;
        state.lastX = input.x;
        state.lastY = input.y;

        const lastSample = state.samples[state.samples.length - 1];
        const nextSamples =
          lastSample && input.now < lastSample.at
            ? [{ x: input.x, y: input.y, at: input.now }]
            : pruneVelocitySamples(
                [...state.samples, { x: input.x, y: input.y, at: input.now }],
                input.now,
                VELOCITY_SAMPLE_WINDOW_MS
              );
        state.samples = nextSamples;

        const scaledX = deltaX * config.scrollGain + state.residualX;
        const scaledY = deltaY * config.scrollGain + state.residualY;
        const dx = normalizeScrollDelta(scaledX);
        const dy = normalizeScrollDelta(scaledY);
        state.residualX = Math.abs(scaledX) <= MAX_SCROLL_DELTA ? scaledX - dx : 0;
        state.residualY = Math.abs(scaledY) <= MAX_SCROLL_DELTA ? scaledY - dy : 0;

        const emitted: TouchGestureEmit[] =
          dx !== 0 || dy !== 0
            ? [{ kind: 'scroll', fx: state.startFx, fy: state.startFy, dx, dy }]
            : [];
        return { emitted, snapshot: getSnapshot() };
      }

      case 'long-press-ready': {
        const dist = Math.hypot(input.x - state.startX, input.y - state.startY);
        if (dist < config.holdDragThresholdPx) {
          return { emitted: [], snapshot: getSnapshot() };
        }
        state = {
          phase: 'dragging',
          pointerId: state.pointerId,
          mode: 'touch',
          startX: state.startX,
          startY: state.startY,
          lastX: input.x,
          lastY: input.y,
          startFx: state.startFx,
          startFy: state.startFy,
          points: appendDragPoint(
            [{ fx: state.startFx, fy: state.startFy }],
            { fx, fy },
            config.maxDragPoints
          ),
        };
        return { emitted: [], snapshot: getSnapshot() };
      }

      case 'dragging': {
        state.lastX = input.x;
        state.lastY = input.y;
        state.points = appendDragPoint(state.points, { fx, fy }, config.maxDragPoints);
        return { emitted: [], snapshot: getSnapshot() };
      }

      default: {
        const _exhaustive: never = state;
        return _exhaustive;
      }
    }
  }

  function pointerUp(input: TouchGesturePointerUpInput): TouchGestureEmitResult {
    if (!isFinitePointerInput(input)) {
      return { emitted: [], snapshot: getSnapshot() };
    }
    if (state.phase === 'idle' || state.pointerId !== input.pointerId) {
      return { emitted: [], snapshot: getSnapshot() };
    }

    const fx = clamp01(input.fx);
    const fy = clamp01(input.fy);
    const prev = state;
    state = { phase: 'idle' };

    switch (prev.phase) {
      case 'pending': {
        if (prev.stoppedInertia || prev.scrollOnly) {
          return { emitted: [], snapshot: getSnapshot() };
        }
        const isDoubleTap =
          lastTap !== null &&
          input.now >= lastTap.at &&
          input.now - lastTap.at <= config.doubleTapMs &&
          Math.hypot(input.x - lastTap.x, input.y - lastTap.y) <= config.doubleTapMaxDistPx;
        if (isDoubleTap) {
          lastTap = null;
          return {
            emitted: [{ kind: 'doubleTap', fx: prev.startFx, fy: prev.startFy }],
            snapshot: getSnapshot(),
          };
        }
        lastTap = { at: input.now, x: input.x, y: input.y };
        return {
          emitted: [{ kind: 'tap', fx: prev.startFx, fy: prev.startFy }],
          snapshot: getSnapshot(),
        };
      }

      case 'long-press-ready': {
        lastTap = null;
        return {
          emitted: [{ kind: 'rightClick', fx: prev.startFx, fy: prev.startFy }],
          snapshot: getSnapshot(),
        };
      }

      case 'dragging': {
        lastTap = null;
        const points = finalizeDragPoints(
          prev.points,
          prev.startFx,
          prev.startFy,
          fx,
          fy,
          config.maxDragPoints
        );
        return {
          emitted: [
            {
              kind: 'drag',
              fromFx: prev.startFx,
              fromFy: prev.startFy,
              toFx: fx,
              toFy: fy,
              points,
            },
          ],
          snapshot: getSnapshot(),
        };
      }

      case 'scrolling': {
        lastTap = null;
        const lastSample = prev.samples[prev.samples.length - 1];
        const finalSamples =
          lastSample && input.now < lastSample.at
            ? prev.samples
            : pruneVelocitySamples(
                [...prev.samples, { x: input.x, y: input.y, at: input.now }],
                input.now,
                VELOCITY_SAMPLE_WINDOW_MS
              );
        const velocity = computePointerVelocity(finalSamples, input.now);
        const speed = Math.hypot(velocity.vx, velocity.vy);
        if (speed >= config.inertiaMinVelocityPxPerMs && config.inertiaMaxDurationMs > 0) {
          inertia = {
            fx: prev.startFx,
            fy: prev.startFy,
            vx: velocity.vx,
            vy: velocity.vy,
            startedAt: input.now,
            lastAt: input.now,
          };
        }
        return { emitted: [], snapshot: getSnapshot() };
      }

      default: {
        const _exhaustive: never = prev;
        return _exhaustive;
      }
    }
  }

  function stepInertia(now: number): TouchGestureInertiaResult {
    if (!inertia) {
      return { emitted: [], active: false, snapshot: getSnapshot() };
    }
    if (!Number.isFinite(now)) {
      return { emitted: [], active: true, snapshot: getSnapshot() };
    }

    const dtMs = now - inertia.lastAt;
    if (dtMs <= 0) {
      return { emitted: [], active: true, snapshot: getSnapshot() };
    }

    const elapsedMs = now - inertia.startedAt;
    const step = stepInertiaVelocity({
      vx: inertia.vx,
      vy: inertia.vy,
      dtMs,
      elapsedMs,
      config,
    });

    const fx = inertia.fx;
    const fy = inertia.fy;
    if (!step.active) {
      inertia = null;
    } else {
      inertia.vx = step.nextVx;
      inertia.vy = step.nextVy;
      inertia.lastAt = now;
    }

    const emitted: TouchGestureEmit[] =
      step.dx !== 0 || step.dy !== 0 ? [{ kind: 'scroll', fx, fy, dx: step.dx, dy: step.dy }] : [];
    return {
      emitted,
      active: inertia !== null,
      snapshot: getSnapshot(),
    };
  }

  function cancel(): TouchGestureSnapshot {
    state = { phase: 'idle' };
    inertia = null;
    lastTap = null;
    return getSnapshot();
  }

  return {
    pointerDown,
    onLongPressElapsed,
    pointerMove,
    pointerUp,
    stepInertia,
    cancel,
    getSnapshot,
  };
}
