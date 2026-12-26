export interface FingerPoint {
  x: number;
  y: number;
}
export type FingerPair = readonly [FingerPoint, FingerPoint];

/** 任一根手指离开落点这么远，就不再是轻点 */
export const TWO_FINGER_SLOP_PX = 10;
/** 从第一根落下算到最后一根抬起 */
export const TWO_FINGER_TAP_MS = 300;

export const fingerDistance = ([a, b]: FingerPair): number => Math.hypot(b.x - a.x, b.y - a.y);

export const fingerMiddle = ([a, b]: FingerPair): FingerPoint => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});

/** 两根手指是一起滑还是张合；动得还不够就返回 null，下次再看 */
export function judgeTwoFingers(start: FingerPair, now: FingerPair): 'slide' | 'pinch' | null {
  const from = fingerMiddle(start);
  const to = fingerMiddle(now);
  const slid = Math.hypot(to.x - from.x, to.y - from.y);
  const spread = Math.abs(fingerDistance(now) - fingerDistance(start));
  if (spread >= TWO_FINGER_SLOP_PX && spread > slid) return 'pinch';
  const [first, second] = start.map((point, i) => ({
    x: now[i].x - point.x,
    y: now[i].y - point.y,
  }));
  const sameWay = first.x * second.x + first.y * second.y > 0;
  return slid >= TWO_FINGER_SLOP_PX && sameWay ? 'slide' : null;
}

export function isTwoFingerTap({ travelPx, heldMs }: { travelPx: number; heldMs: number }) {
  return travelPx < TWO_FINGER_SLOP_PX && heldMs <= TWO_FINGER_TAP_MS;
}
