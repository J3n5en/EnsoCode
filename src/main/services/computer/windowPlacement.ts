import type { RemoteScreenWindowFailure, SourceRect } from '@shared/computer/remoteScreen';

export type WindowPlacementResult =
  | { ok: true; bounds: SourceRect }
  | { ok: false; reason: RemoteScreenWindowFailure; detail: string };

export interface WindowPlacementOptions {
  /** 只移动位置没有意义时（适配屏幕）：窗口大小改不了就不动它 */
  requireResize?: boolean;
}

export interface AxWindowAccess<W> {
  trusted(): boolean;
  windows(): { status: number; values: readonly W[] };
  windowId(window: W): number | undefined;
  bounds(window: W): SourceRect | undefined;
  flag(window: W, name: string): boolean;
  settable(window: W, name: string): boolean;
  /** 返回 AXError，0 为成功 */
  setPosition(window: W, x: number, y: number): number;
  setSize(window: W, width: number, height: number): number;
}

const AX_API_DISABLED = -25211;
const AX_CANNOT_COMPLETE = -25204;
const SAME_PX = 2;
/** 系统会把窗口压到菜单栏下面，落点比要求的低几十像素仍算到位 */
const ARRIVED_PX = 60;
const MAX_ROUNDS = 10;
const SETTLE_MS = 80;
/** 要赶在 AX worker 的 2.8 秒上限之前收尾，否则进程被结束，窗口来不及放回原位 */
const PLACE_BUDGET_MS = 1500;

const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;

export function sameWindowSize(
  a: Pick<SourceRect, 'width' | 'height'>,
  b: Pick<SourceRect, 'width' | 'height'>
): boolean {
  return near(a.width, b.width, SAME_PX) && near(a.height, b.height, SAME_PX);
}

export function sameWindowRect(a: SourceRect, b: SourceRect): boolean {
  return near(a.x, b.x, SAME_PX) && near(a.y, b.y, SAME_PX) && sameWindowSize(a, b);
}

/**
 * 只按窗口号认窗口。CGWindowList 的坐标比辅助功能慢一拍，窗口刚动过时两边对不上，
 * 拿几何或标题去配会找不到窗口，或移走叠在一起的另一个窗口。
 */
export async function placeAxWindow<W>(
  ax: AxWindowAccess<W>,
  windowId: number,
  rect: SourceRect,
  opts: WindowPlacementOptions & { sleep: (ms: number) => Promise<void> }
): Promise<WindowPlacementResult> {
  const fail = (reason: RemoteScreenWindowFailure, detail: string): WindowPlacementResult => ({
    ok: false,
    reason,
    detail,
  });

  const listed = ax.windows();
  if (!ax.trusted() || listed.status === AX_API_DISABLED) {
    return fail('accessibility', `AXWindows status ${listed.status}`);
  }
  if (listed.status === AX_CANNOT_COMPLETE) return fail('unresponsive', 'AXWindows timed out');
  const target = listed.values.find((window) => ax.windowId(window) === windowId);
  if (target === undefined) {
    return fail(
      'unreachable',
      `not among ${listed.values.length} AX windows (status ${listed.status})`
    );
  }

  const before = ax.bounds(target);
  if (!before) return fail('unresponsive', 'AX bounds unreadable');
  if (ax.flag(target, 'AXFullScreen')) return fail('fullscreen', 'AXFullScreen');
  if (ax.flag(target, 'AXMinimized')) return fail('minimized', 'AXMinimized');
  if (!ax.settable(target, 'AXPosition')) return fail('fixed-position', 'AXPosition not settable');
  const resizable = ax.settable(target, 'AXSize');
  if (!resizable && opts.requireResize && !sameWindowSize(before, rect)) {
    return fail('fixed-size', 'AXSize not settable');
  }

  const arrived = (at: SourceRect) =>
    near(at.x, rect.x, ARRIVED_PX) && near(at.y, rect.y, ARRIVED_PX);
  const deadline = Date.now() + PLACE_BUDGET_MS;
  let last = before;
  let status = 0;
  for (let round = 0; round < MAX_ROUNDS && Date.now() < deadline; round++) {
    // 先移动再改尺寸：窗口还在原屏时，系统会按原屏大小截断新尺寸，所以没到位要整轮重来
    const moved = ax.setPosition(target, rect.x, rect.y);
    const resized = resizable ? ax.setSize(target, rect.width, rect.height) : 0;
    status = moved || resized;
    await opts.sleep(SETTLE_MS);
    const now = ax.bounds(target);
    if (!now) continue;
    // 适配屏幕要拿到改完的大小：应用改得慢时，一直是旧大小不算停稳
    const pending = opts.requireResize === true && sameWindowSize(now, before);
    const settled = round > 0 && !pending && arrived(now) && sameWindowRect(now, last);
    last = now;
    if (sameWindowRect(now, rect) || settled) break;
  }

  if (arrived(last)) return { ok: true, bounds: last };
  ax.setPosition(target, before.x, before.y);
  if (resizable) ax.setSize(target, before.width, before.height);
  return status === AX_CANNOT_COMPLETE
    ? fail('unresponsive', 'AX write timed out')
    : fail('refused', `stayed at ${last.x},${last.y} ${last.width}x${last.height} (${status})`);
}
