/** 停手这么久再碰屏幕，才算重新开始用 */
const REST_MS = 3_000;
const SHOW_MS = 2_000;
/** 晃动停下后先缩回平常大小，再淡出 */
const SHAKE_BIG_MS = 300;
const SHAKE_SHOW_MS = 1_000;
/** 来回晃：这段时间里掉头这么多次，每趟至少走这么远。瞄准时的小修正和单向快滑都够不上 */
const SHAKE_WINDOW_MS = 600;
const SHAKE_TURNS = 3;
const SHAKE_STROKE_PX = 24;

export type CursorDotLook = 'hidden' | 'shown' | 'big';

export interface ScreenCursorDot {
  /** 手指落下 */
  touch(x: number, y: number): void;
  /** 手指带着光标走 */
  move(x: number, y: number): void;
  /** 在用，但没有移动光标：双指手势 */
  busy(): void;
  /** 立刻藏起来并停掉计时；下次触摸算重新开始 */
  reset(): void;
}

/** 一个轴上的来回：dir 是正在走的方向，far 是这个方向走到的最远处 */
interface Swing {
  dir: number;
  far: number;
}

/** 电脑画面里本来就有光标，圆点只在刚上手和来回晃动时帮人找到它 */
export function createScreenCursorDot(onLook: (look: CursorDotLook) => void): ScreenCursorDot {
  let look: CursorDotLook = 'hidden';
  let usedAt = Number.NEGATIVE_INFINITY;
  let hideAt = 0;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let shrinkTimer: ReturnType<typeof setTimeout> | undefined;
  let swings: Swing[] = [];
  let turns: number[] = [];

  const setLook = (next: CursorDotLook) => {
    if (next === look) return;
    look = next;
    onLook(next);
  };
  const show = (now: number, forMs: number, next: CursorDotLook) => {
    hideAt = Math.max(hideAt, now + forMs);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => setLook('hidden'), hideAt - now);
    setLook(next);
  };
  const use = () => {
    const now = performance.now();
    if (now - usedAt >= REST_MS) show(now, SHOW_MS, 'shown');
    usedAt = now;
    return now;
  };
  const turned = (swing: Swing, at: number) => {
    if ((at - swing.far) * swing.dir >= 0 && swing.dir !== 0) {
      swing.far = at;
      return false;
    }
    if (Math.abs(at - swing.far) < SHAKE_STROKE_PX) return false;
    const back = swing.dir !== 0;
    swing.dir = Math.sign(at - swing.far);
    swing.far = at;
    return back;
  };

  return {
    touch(x, y) {
      use();
      turns = [];
      swings = [x, y].map((far) => ({ dir: 0, far }));
    },
    move(x, y) {
      const now = use();
      const back = [x, y].filter((at, axis) => swings[axis] && turned(swings[axis], at));
      if (back.length === 0) return;
      turns = [...turns.filter((at) => now - at < SHAKE_WINDOW_MS), now];
      if (turns.length < SHAKE_TURNS) return;
      show(now, SHAKE_SHOW_MS, 'big');
      clearTimeout(shrinkTimer);
      shrinkTimer = setTimeout(() => setLook('shown'), SHAKE_BIG_MS);
    },
    busy() {
      use();
    },
    reset() {
      clearTimeout(hideTimer);
      clearTimeout(shrinkTimer);
      usedAt = Number.NEGATIVE_INFINITY;
      hideAt = 0;
      setLook('hidden');
    },
  };
}
