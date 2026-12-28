import { describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from './backend';
import type { CaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';
import {
  type AppliedDisplayMode,
  createDisplayModeController,
  pickBestDisplayMode,
} from './remoteScreenPrivacy';

function createHarness() {
  const privacy = { setEnabled: vi.fn(), isEnabled: () => false, dispose: vi.fn() };
  const power = { lockScreen: vi.fn(async () => true), sleepHost: vi.fn(async () => true) };
  const displayMode = {
    setResolution: vi.fn(async () => true),
    restore: vi.fn(async () => {}),
  };
  const driver: CaptureDriver = {
    start: vi.fn(async () => {}),
    switchSource: vi.fn(async () => {}),
    updateOptions: vi.fn(async () => {}),
    ack: vi.fn(),
    nudge: vi.fn(async () => {}),
    requestWebRtcOffer: vi.fn(async () => {}),
    setWebRtcAnswer: vi.fn(async () => {}),
    addWebRtcIce: vi.fn(async () => {}),
    confirmWebRtcVideo: vi.fn(),
    downgradeWebRtc: vi.fn(),
    stop: vi.fn(),
    dispose: vi.fn(),
  };
  const backend = {
    capabilities: async () => ({
      platform: 'darwin',
      capture: true,
      capturePermission: 'granted',
      input: true,
      inputPermission: 'granted',
    }),
    displays: async () => [{ id: '1', x: 0, y: 0, width: 2560, height: 1440, scaleFactor: 2 }],
    windows: async () => [],
    clipboardRead: async () => '',
    clipboardWrite: async () => {},
  } as unknown as DesktopBackend;

  const controller = new RemoteScreenController({
    isEnabled: () => true,
    getBackend: () => backend,
    acquireForegroundLease: async () => ({ release: () => {} }) as never,
    releaseForegroundLease: () => {},
    checkCapturePermission: async () => true,
    primaryDisplayId: () => '1',
    resolveMediaSourceId: async () => 'screen:1:0',
    createCaptureDriver: () => driver,
    banner: {
      show: vi.fn(),
      hide: vi.fn(),
      setIgnoreMouseEvents: vi.fn(),
      dispose: vi.fn(),
    },
    privacyScreen: privacy,
    power,
    displayMode,
    windowFitLedgerPath: () => '/tmp/enso-test-fit.json',
    displayWorkArea: () => ({ x: 0, y: 0, width: 2560, height: 1440 }),
  });

  return { controller, privacy, power, displayMode };
}

describe('RemoteScreenController privacy, power & display mode controls', () => {
  it('toggles privacy screen, switches display resolution, and restores + auto-locks on stop', async () => {
    const { controller, privacy, power, displayMode } = createHarness();
    const res = await controller.start(
      1,
      {
        sourceId: 'primary',
        maxWidth: 1920,
        maxHeight: 1200,
        fps: 15,
        quality: 82,
        preferWebRtc: true,
      },
      { sendFrame: () => {}, sendEvent: () => {} }
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    await controller.signal(1, { kind: 'privacy-mode', sessionId: res.sessionId, enabled: true });
    expect(privacy.setEnabled).toHaveBeenCalledWith(true);

    await controller.signal(1, {
      kind: 'set-display-mode',
      sessionId: res.sessionId,
      width: 1920,
      height: 1080,
    });
    expect(displayMode.setResolution).toHaveBeenCalledWith('display:1', 1920, 1080);

    await controller.signal(1, {
      kind: 'auto-lock-on-disconnect',
      sessionId: res.sessionId,
      enabled: true,
    });

    await controller.signal(1, { kind: 'power-action', sessionId: res.sessionId, action: 'sleep' });
    expect(power.sleepHost).toHaveBeenCalledTimes(1);

    controller.stop(1, res.sessionId);
    expect(privacy.setEnabled).toHaveBeenLastCalledWith(false);
    expect(displayMode.restore).toHaveBeenCalledTimes(1);
    expect(power.lockScreen).toHaveBeenCalledTimes(1);
  });
});

describe('display mode restore bookkeeping', () => {
  function harness() {
    const calls: string[] = [];
    const apply = vi.fn(
      (displayId: string, width: number, height: number): AppliedDisplayMode | null => {
        calls.push(`apply:${displayId}:${width}x${height}`);
        return {
          restore: () => calls.push(`restore:${displayId}`),
          release: () => calls.push(`release:${displayId}`),
        };
      }
    );
    return { calls, apply, controller: createDisplayModeController(apply) };
  }

  it('remembers the original mode of each display and restores all of them', async () => {
    const { calls, controller } = harness();
    expect(await controller.setResolution('display:1', 1920, 1080)).toBe(true);
    expect(await controller.setResolution('display:2', 1920, 1080)).toBe(true);

    await controller.restore();
    expect(calls).toEqual([
      'apply:display:1:1920x1080',
      'apply:display:2:1920x1080',
      'restore:display:1',
      'restore:display:2',
    ]);
  });

  it('keeps the very first original mode when the same display switches twice', async () => {
    const { calls, controller } = harness();
    await controller.setResolution('display:1', 1920, 1080);
    await controller.setResolution('display:1', 1280, 720);

    await controller.restore();
    // 第二次换分辨率拿到的「原模式」其实是 1080p，只能释放，不能当成原来的
    expect(calls).toEqual([
      'apply:display:1:1920x1080',
      'apply:display:1:1280x720',
      'release:display:1',
      'restore:display:1',
    ]);
  });

  it('does not re-apply the same resolution and leaves nothing behind on failure', async () => {
    const { calls, apply, controller } = harness();
    await controller.setResolution('display:1', 1920, 1080);
    await controller.setResolution('display:1', 1920, 1080);
    expect(calls).toEqual(['apply:display:1:1920x1080']);

    apply.mockReturnValueOnce(null);
    expect(await controller.setResolution('display:3', 1920, 1080)).toBe(false);
    await controller.restore();
    expect(calls).toEqual(['apply:display:1:1920x1080', 'restore:display:1']);
  });
});

describe('pickBestDisplayMode', () => {
  const modes = [
    { width: 3840, height: 2160, refreshRate: 60, bitsPerPel: 32 },
    { width: 2560, height: 1440, refreshRate: 120, bitsPerPel: 32 },
    { width: 1920, height: 1200, refreshRate: 60, bitsPerPel: 32 },
    { width: 1920, height: 1080, refreshRate: 60, bitsPerPel: 32 },
    { width: 1920, height: 1080, refreshRate: 144, bitsPerPel: 32 },
    { width: 1920, height: 1080, refreshRate: 144, bitsPerPel: 16 },
    { width: 800, height: 600, refreshRate: 60, bitsPerPel: 32 },
  ];

  it('picks the highest-refresh 32bpp mode on exact resolution match', () => {
    expect(pickBestDisplayMode(modes, 1920, 1080)).toEqual({
      width: 1920,
      height: 1080,
      refreshRate: 144,
      bitsPerPel: 32,
    });
  });

  it('matches closest aspect ratio when exact viewport dimensions are not in EDID', () => {
    // 16:10 MacBook viewport (2560x1600) should pick 1920x1200 (16:10) over 2560x1440 (16:9)
    expect(pickBestDisplayMode(modes, 2560, 1600)).toEqual({
      width: 1920,
      height: 1200,
      refreshRate: 60,
      bitsPerPel: 32,
    });
  });
});
