import { EventEmitter } from 'node:events';
import type { BaseWindow } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { attachMacNativeGlass, type MacNativeGlassApi } from './macNativeGlass';

function makeWindow(width = 1200, height = 800) {
  const emitter = new EventEmitter();
  let destroyed = false;
  const handle = Buffer.alloc(8);
  handle.writeBigUInt64LE(0x123456n, 0);
  return Object.assign(emitter, {
    isDestroyed: () => destroyed,
    getContentSize: () => [width, height] as [number, number],
    getNativeWindowHandle: () => handle,
    destroy() {
      destroyed = true;
      emitter.emit('closed');
    },
  });
}

describe('attachMacNativeGlass', () => {
  it('attaches once, stays idempotent on repeat enable, and detaches cleanly on disable', () => {
    const win = makeWindow(1280, 720);
    const glassToken = { id: 'glass-view' };
    const api: MacNativeGlassApi = {
      hasGlassClass: () => true,
      attach: vi.fn(() => glassToken),
      detach: vi.fn(),
      setAppearance: vi.fn(),
    };

    const set = attachMacNativeGlass(win as unknown as BaseWindow, api);
    expect(set(true, false)).toBe(true);
    expect(set(true, true)).toBe(true);
    expect(api.attach).toHaveBeenCalledTimes(1);
    expect(api.attach).toHaveBeenCalledWith(win.getNativeWindowHandle(), 1280, 720, false);
    expect(api.setAppearance).toHaveBeenCalledTimes(1);
    expect(api.setAppearance).toHaveBeenCalledWith(win.getNativeWindowHandle(), true);

    expect(set(false)).toBe(false);
    expect(set(false)).toBe(false);
    expect(api.detach).toHaveBeenCalledTimes(1);
    expect(api.detach).toHaveBeenCalledWith(win.getNativeWindowHandle(), glassToken);
  });

  it('releases the glass view on window close without leaking', () => {
    const win = makeWindow();
    const glassToken = { id: 'glass-view' };
    const api: MacNativeGlassApi = {
      hasGlassClass: () => true,
      attach: vi.fn(() => glassToken),
      detach: vi.fn(),
    };

    const set = attachMacNativeGlass(win as unknown as BaseWindow, api);
    expect(set(true)).toBe(true);
    win.destroy();
    expect(api.detach).toHaveBeenCalledTimes(1);
    expect(set(true)).toBe(false);
  });

  it('returns false when native attach fails', () => {
    const win = makeWindow();
    const api: MacNativeGlassApi = {
      hasGlassClass: () => true,
      attach: vi.fn(() => null),
      detach: vi.fn(),
    };
    const set = attachMacNativeGlass(win as unknown as BaseWindow, api);
    expect(set(true)).toBe(false);
    expect(api.detach).not.toHaveBeenCalled();
  });
});
