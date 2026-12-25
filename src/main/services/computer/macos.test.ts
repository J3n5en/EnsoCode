import type { AxTreeNode } from '@shared/computer/axTree';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  desktopCapturer: { getSources: vi.fn(async () => []) },
  screen: {},
  clipboard: {},
  systemPreferences: {
    getMediaAccessStatus: () => 'granted',
    isTrustedAccessibilityClient: () => true,
  },
}));

const native = vi.hoisted(() => ({
  windows: vi.fn(),
  frontPid: vi.fn(() => 501),
  axFocused: vi.fn(),
  typeText: vi.fn(async () => {}),
}));
vi.mock('./macosNative', () => ({ loadMacosNative: async () => native }));

import { MacosDesktopBackend } from './macos';

function field(value: string, extra: Partial<AxTreeNode> = {}): AxTreeNode {
  return { ref: 'ax-1-1', role: 'AXTextField', value, ...extra };
}

describe('MacosDesktopBackend 打字核验', () => {
  beforeEach(() => {
    native.windows.mockReset().mockResolvedValue([{ id: '7', app: 'Pages', pid: 501 }]);
    native.axFocused.mockReset();
  });

  it('desktop 级打字按前台 app 探测，不走会作废模型手里 desktop ref 的全局探测', async () => {
    native.axFocused.mockResolvedValueOnce(field('')).mockResolvedValue(field('hi'));
    const result = await new MacosDesktopBackend().typeText('desktop', 'hi', {
      delivery: 'foreground',
    });
    expect(result.verification?.status).toBe('landed');
    expect(native.axFocused.mock.calls.every(([pid]) => pid === 501)).toBe(true);
  });

  it('焦点在系统代管的面板里（保存对话框由另一进程渲染）：文字已出现就不报 failed', async () => {
    const panel = { pid: 9001 };
    native.axFocused
      .mockResolvedValueOnce(field('', panel))
      .mockResolvedValue(field('a.txt', panel));
    const result = await new MacosDesktopBackend().typeText('7', 'a.txt', {
      delivery: 'foreground',
    });
    expect(result.verification?.status).toBe('landed');
  });
});
