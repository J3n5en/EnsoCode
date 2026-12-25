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
  overlayWindows: vi.fn(),
  appIdentity: vi.fn(),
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

describe('MacosDesktopBackend 浮层归属', () => {
  const agent = '/System/Library/Frameworks/Security.framework/SecurityAgent';
  beforeEach(() => {
    native.overlayWindows.mockReturnValue([
      { pid: 11, app: 'SecurityAgent', x: 100, y: 100, width: 200, height: 100 },
      { pid: 12, app: '程序坞', x: 0, y: 0, width: 1000, height: 1000 },
    ]);
    native.appIdentity.mockImplementation((pid: number) =>
      pid === 11 ? { bundleId: '', name: 'SecurityAgent', path: agent } : null
    );
  });

  it('只返回盖住落点的浮层，认不出路径的退回窗口上的应用名', async () => {
    const backend = new MacosDesktopBackend();
    expect((await backend.overlayApps({ x: 299, y: 199 })).map((app) => app.pid)).toEqual([11, 12]);
    expect(await backend.overlayApps({ x: 300, y: 199 })).toEqual([
      { pid: 12, name: '程序坞', bundleId: '', path: '' },
    ]);
  });

  it('不带落点时返回屏幕上全部浮层', async () => {
    expect((await new MacosDesktopBackend().overlayApps()).map((app) => app.path)).toEqual([
      agent,
      '',
    ]);
  });
});
