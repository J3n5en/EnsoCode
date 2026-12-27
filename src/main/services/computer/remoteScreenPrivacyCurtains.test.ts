import { describe, expect, it, vi } from 'vitest';
import {
  type CurtainBounds,
  type CurtainDisplay,
  type CurtainWindow,
  createPrivacyCurtains,
} from './remoteScreenPrivacyCurtains';

class FakeWindow implements CurtainWindow {
  destroyed = false;
  bounds: CurtainBounds | null = null;
  setBounds = vi.fn((bounds: CurtainBounds) => {
    this.bounds = bounds;
  });
  isDestroyed = () => this.destroyed;
  destroy = vi.fn(() => {
    this.destroyed = true;
  });
}

function createFakePorts(initial: CurtainDisplay[]) {
  let displays = initial;
  const windows = new Map<string, FakeWindow>();
  const listeners = new Set<() => void>();
  let unsubscribeCount = 0;
  return {
    windows,
    setDisplays(next: CurtainDisplay[]) {
      displays = next;
    },
    emitChange() {
      for (const listener of [...listeners]) listener();
    },
    get listeners() {
      return listeners.size;
    },
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    ports: {
      displays: () => displays,
      createCurtain: () => {
        const win = new FakeWindow();
        windows.set(`w${windows.size + 1}`, win);
        return win;
      },
      onDisplaysChanged: (callback: () => void) => {
        listeners.add(callback);
        return () => {
          unsubscribeCount += 1;
          listeners.delete(callback);
        };
      },
    },
  };
}

const display = (id: string, width: number): CurtainDisplay => ({
  id,
  bounds: { x: 0, y: 0, width, height: 1000 },
});

describe('privacy curtains', () => {
  it('covers every display and follows display changes without leaving a hole', () => {
    const fake = createFakePorts([display('1', 1600), display('2', 1200)]);
    const curtains = createPrivacyCurtains(fake.ports);

    curtains.setEnabled(true);
    expect(fake.windows.size).toBe(2);
    expect([...fake.windows.values()].map((w) => w.bounds?.width)).toEqual([1600, 1200]);

    // 分辨率变了：复用同一扇窗改大小，不能先撤掉再建（中间那一帧会露出桌面）
    fake.setDisplays([display('1', 1920), display('2', 1200)]);
    fake.emitChange();
    expect(fake.windows.size).toBe(2);
    expect([...fake.windows.values()].map((w) => w.bounds?.width)).toEqual([1920, 1200]);
    expect([...fake.windows.values()][0]?.destroy).not.toHaveBeenCalled();

    // 新插一块屏：补一扇
    fake.setDisplays([display('1', 1920), display('2', 1200), display('3', 2560)]);
    fake.emitChange();
    expect(fake.windows.size).toBe(3);
    expect([...fake.windows.values()].map((w) => w.bounds?.width)).toEqual([1920, 1200, 2560]);

    // 拔掉一块：只撤那一块
    fake.setDisplays([display('1', 1920), display('3', 2560)]);
    fake.emitChange();
    expect(fake.windows.size).toBe(3);
    expect(fake.windows.get('w2')?.destroy).toHaveBeenCalledTimes(1);
    expect(fake.windows.get('w1')?.destroy).not.toHaveBeenCalled();
    expect(fake.windows.get('w3')?.destroy).not.toHaveBeenCalled();
  });

  it('re-creates a curtain that something else destroyed while enabled', () => {
    const fake = createFakePorts([display('1', 1600)]);
    const curtains = createPrivacyCurtains(fake.ports);
    curtains.setEnabled(true);
    const first = fake.windows.get('w1');
    first?.destroy();

    fake.emitChange();
    expect(fake.windows.size).toBe(2);
    expect(fake.windows.get('w2')?.isDestroyed()).toBe(false);
  });

  it('tears every curtain down and unsubscribes on disable and dispose', () => {
    const fake = createFakePorts([display('1', 1600), display('2', 1200)]);
    const curtains = createPrivacyCurtains(fake.ports);

    curtains.setEnabled(true);
    expect(fake.listeners).toBe(1);
    curtains.setEnabled(false);
    expect([...fake.windows.values()].every((w) => w.destroyed)).toBe(true);
    expect(fake.listeners).toBe(0);
    expect(fake.unsubscribeCount).toBe(1);

    // 再开一次要重新订阅并重新铺满
    curtains.setEnabled(true);
    expect(fake.listeners).toBe(1);
    curtains.dispose();
    expect([...fake.windows.values()].every((w) => w.destroyed)).toBe(true);
    expect(fake.listeners).toBe(0);
    expect(curtains.isEnabled()).toBe(false);
  });
});
