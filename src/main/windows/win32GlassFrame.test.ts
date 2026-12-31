import { EventEmitter } from 'node:events';
import type { BaseWindow } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachGlassFrame, needsGlassRegion } from './win32GlassFrame';

const screen = vi.hoisted(() => ({ scale: 1, events: new Map<string, () => void>() }));
vi.mock('electron', () => ({
  screen: {
    getDisplayMatching: () => ({ scaleFactor: screen.scale }),
    on: (name: string, fn: () => void) => screen.events.set(name, fn),
    removeListener: (name: string) => screen.events.delete(name),
  },
}));

function setup() {
  const state = { maximized: false, full: false, minimized: false, destroyed: false };
  const bounds = { x: 222, y: 80, width: 1400, height: 900 };
  const win = Object.assign(new EventEmitter(), {
    getNativeWindowHandle: () => Buffer.from([1, 0, 0, 0, 0, 0, 0, 0]),
    isMaximized: () => state.maximized,
    isFullScreen: () => state.full,
    isMinimized: () => state.minimized,
    isDestroyed: () => state.destroyed,
    getBounds: () => bounds,
    setBounds: vi.fn(() => win.emit('resize')),
  });
  const api = { frame: vi.fn(() => 0xc40000), composite: vi.fn(), clip: vi.fn() };
  const set = attachGlassFrame(win as unknown as BaseWindow, api);
  return { state, win, api, set };
}

afterEach(() => {
  screen.scale = 1;
  screen.events.clear();
});

describe('液态玻璃原生外框', () => {
  it('只替缺少 DWM 圆角的 Windows 补外框', () => {
    expect(needsGlassRegion('win32', '10.0.19044')).toBe(true);
    expect(needsGlassRegion('win32', '10.0.22000')).toBe(false);
    expect(needsGlassRegion('darwin', '25.1.0')).toBe(false);
    expect(needsGlassRegion('linux', '6.10.0')).toBe(false);
  });

  it('开启、切 DPI、拖动、最大化和还原时重新按客户区裁切，关闭不留监听', () => {
    const { state, win, api, set } = setup();
    api.frame.mockImplementation(() => {
      win.emit('resize');
      return 0xc40000;
    });
    set(true);
    set(true);
    expect(api.clip.mock.calls).toEqual([[1n, 18]]);
    expect(win.setBounds).not.toHaveBeenCalled();
    screen.scale = 1.25;
    screen.events.get('display-metrics-changed')?.();
    expect(api.clip).toHaveBeenLastCalledWith(1n, 23);
    win.emit('resize');
    expect(api.clip).toHaveBeenCalledTimes(3);
    state.maximized = true;
    win.emit('maximize');
    win.emit('resize');
    expect(api.clip).toHaveBeenLastCalledWith(1n, 0);
    state.maximized = false;
    win.emit('unmaximize');
    expect(api.clip).toHaveBeenLastCalledWith(1n, 23);
    state.minimized = true;
    win.emit('resize');
    expect(api.clip).toHaveBeenCalledTimes(5);
    state.minimized = false;
    win.emit('restore');
    expect(api.clip).toHaveBeenCalledTimes(6);
    set(false);
    expect(api.clip).toHaveBeenLastCalledWith(1n, 0);
    expect(api.frame.mock.calls).toEqual([
      [1n, 0],
      [1n, 0xc40000],
    ]);
    expect(api.composite.mock.calls).toEqual([
      [1n, true],
      [1n, false],
    ]);
    expect(win.eventNames()).toEqual([]);
    expect(screen.events.size).toBe(0);
  });

  it('全屏切走时，等 Electron 恢复旧窗口样式后再还原缩放框', () => {
    const { state, win, api, set } = setup();
    set(true);
    state.full = true;
    win.emit('enter-full-screen');
    set(false);
    expect(api.clip).toHaveBeenLastCalledWith(1n, 0);
    expect(api.frame).toHaveBeenCalledTimes(1);
    state.full = false;
    win.emit('leave-full-screen');
    expect(api.frame).toHaveBeenLastCalledWith(1n, 0xc40000);
    expect(win.listenerCount('resize')).toBe(0);
  });

  it('最大化启动时不改外框，恢复后才应用，销毁后不再触碰句柄', () => {
    const { state, win, api, set } = setup();
    state.maximized = true;
    set(true);
    expect(api.frame).not.toHaveBeenCalled();
    state.maximized = false;
    win.emit('unmaximize');
    expect(api.clip).toHaveBeenCalledWith(1n, 18);
    state.destroyed = true;
    win.emit('closed');
    win.emit('resize');
    expect(api.clip).toHaveBeenCalledTimes(1);
    expect(screen.events.size).toBe(0);
  });

  it('原生调用失败时还原原生边框，避免错误的裁剪区残留', () => {
    const { win, api, set } = setup();
    api.clip.mockImplementationOnce(() => {
      throw new Error('SetWindowRgn failed');
    });
    expect(() => set(true)).toThrow('SetWindowRgn failed');
    expect(api.frame).toHaveBeenLastCalledWith(1n, 0xc40000);
    expect(api.clip).toHaveBeenLastCalledWith(1n, 0);
    expect(win.eventNames()).toEqual([]);
    expect(screen.events.size).toBe(0);
  });
});
