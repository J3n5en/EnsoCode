import { describe, expect, it, vi } from 'vitest';
import type { DesktopBackend } from './backend';
import type { CaptureDriver } from './remoteScreenCapture';
import { RemoteScreenController } from './remoteScreenController';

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
