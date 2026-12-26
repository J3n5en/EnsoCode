import type { SourceRect } from '@shared/computer/remoteScreen';
import { describe, expect, it } from 'vitest';
import { type AxWindowAccess, placeAxWindow } from './windowPlacement';

const HOME: SourceRect = { x: 29, y: 33, width: 916, height: 842 };
const SCREEN: SourceRect = { x: 1470, y: 0, width: 880, height: 1536 };

interface FakeWindow {
  id: number;
  rect: SourceRect;
  flags?: string[];
  locked?: string[];
  minWidth?: number;
  /** 系统强加的最小 y（菜单栏） */
  menuBar?: number;
  /** 应用总把窗口放回原处 */
  stubborn?: boolean;
  /** 前几次改尺寸被原屏高度截断 */
  clampedResizes?: number;
  /** 应用过这么多次改尺寸才真正变 */
  slowResizes?: number;
}

function setup(windows: FakeWindow[], state: { trusted?: boolean; status?: number } = {}) {
  const writes: number[] = [];
  const ax: AxWindowAccess<FakeWindow> = {
    trusted: () => state.trusted ?? true,
    windows: () => ({ status: state.status ?? 0, values: windows }),
    windowId: (win) => win.id,
    bounds: (win) => ({ ...win.rect }),
    flag: (win, name) => win.flags?.includes(name) ?? false,
    settable: (win, name) => !win.locked?.includes(name),
    setPosition(win, x, y) {
      writes.push(win.id);
      if (!win.stubborn) Object.assign(win.rect, { x, y: Math.max(y, win.menuBar ?? y) });
      return 0;
    },
    setSize(win, width, height) {
      writes.push(win.id);
      if ((win.slowResizes ?? 0) > 0) {
        win.slowResizes = (win.slowResizes ?? 0) - 1;
        return 0;
      }
      const clamped = (win.clampedResizes ?? 0) > 0;
      if (clamped) win.clampedResizes = (win.clampedResizes ?? 0) - 1;
      Object.assign(win.rect, {
        width: Math.max(width, win.minWidth ?? 0),
        height: clamped ? Math.min(height, 923) : height,
      });
      return 0;
    },
  };
  const place = (id: number, rect: SourceRect, requireResize = false) =>
    placeAxWindow(ax, id, rect, { requireResize, sleep: async () => {} });
  return { place, writes };
}

describe('placeAxWindow', () => {
  it('moves the requested window, not its twin stacked at the same place', async () => {
    const twin = { id: 1, rect: { ...HOME } };
    const target = { id: 2, rect: { ...HOME } };
    const { place } = setup([twin, target]);
    expect(await place(2, SCREEN)).toEqual({ ok: true, bounds: SCREEN });
    expect(target.rect).toEqual(SCREEN);
    expect(twin.rect).toEqual(HOME);
  });

  it('succeeds again when the button is tapped twice', async () => {
    const { place } = setup([{ id: 2, rect: { ...HOME }, menuBar: 33 }]);
    expect((await place(2, SCREEN)).ok).toBe(true);
    expect((await place(2, SCREEN)).ok).toBe(true);
  });

  it('resizes again once the window left the smaller screen that clamped it', async () => {
    const target = { id: 2, rect: { ...HOME }, clampedResizes: 1 };
    expect((await setup([target]).place(2, SCREEN)).ok).toBe(true);
    expect(target.rect).toEqual(SCREEN);
  });

  it('counts a window that is wider than asked or cannot be resized as moved', async () => {
    const wide = setup([{ id: 2, rect: { ...HOME }, minWidth: 1000 }]);
    expect(await wide.place(2, SCREEN)).toMatchObject({
      ok: true,
      bounds: { x: 1470, width: 1000 },
    });
    const fixed = setup([{ id: 2, rect: { ...HOME }, locked: ['AXSize'] }]);
    expect(await fixed.place(2, SCREEN)).toMatchObject({
      ok: true,
      bounds: { x: 1470, width: 916 },
    });
  });

  it('puts the window back when the app keeps it from arriving', async () => {
    const target = { id: 2, rect: { ...HOME }, stubborn: true };
    expect(await setup([target]).place(2, SCREEN)).toMatchObject({ ok: false, reason: 'refused' });
    expect(target.rect).toEqual(HOME);
  });

  it.each([
    ['fullscreen', { flags: ['AXFullScreen'] }, {}],
    ['minimized', { flags: ['AXMinimized'] }, {}],
    ['fixed-position', { locked: ['AXPosition'] }, {}],
    ['unreachable', { id: 3 }, {}],
    ['accessibility', {}, { trusted: false }],
    ['accessibility', {}, { status: -25211 }],
    ['unresponsive', {}, { status: -25204 }],
  ])('explains %s and touches nothing', async (reason, overrides, state) => {
    const { place, writes } = setup([{ id: 2, rect: { ...HOME }, ...overrides }], state);
    expect(await place(2, SCREEN)).toMatchObject({ ok: false, reason });
    expect(writes).toEqual([]);
  });

  it('leaves a fixed-size window alone when the new size is the point', async () => {
    const { place, writes } = setup([{ id: 2, rect: { ...HOME }, locked: ['AXSize'] }]);
    expect(await place(2, SCREEN, true)).toMatchObject({ ok: false, reason: 'fixed-size' });
    expect(writes).toEqual([]);
    expect((await place(2, { ...HOME, x: 40 }, true)).ok).toBe(true);
  });

  it('waits for an app that resizes late instead of reporting its old size', async () => {
    const target = { id: 2, rect: { ...HOME }, slowResizes: 4 };
    const asked = { x: 519, y: 33, width: 431, height: 843 };
    expect(await setup([target]).place(2, asked, true)).toEqual({ ok: true, bounds: asked });
  });
});
