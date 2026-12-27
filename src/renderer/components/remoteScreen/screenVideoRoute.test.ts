import { describe, expect, it } from 'vitest';
import { prefersNativeVideoRoute, shouldRebuildVideoRoute } from './screenVideoRoute';

describe('screenVideoRoute', () => {
  const native = {
    hasVideoDecoder: true,
    windowSource: false,
    wantAudio: false,
    nativeBlocked: false,
  };

  it('keeps the native route for displays even when remote audio is requested', () => {
    expect(prefersNativeVideoRoute(native)).toBe(true);
    // 远端声音走独立并行 Opus 通道，不再强制把 Native 降级回 WebRTC
    expect(prefersNativeVideoRoute({ ...native, wantAudio: true })).toBe(true);
    expect(prefersNativeVideoRoute({ ...native, windowSource: true })).toBe(false);
    expect(prefersNativeVideoRoute({ ...native, hasVideoDecoder: false })).toBe(false);
    expect(prefersNativeVideoRoute({ ...native, nativeBlocked: true })).toBe(false);
  });

  it('rebuilds a WebRTC route when latency or audio requirements change', () => {
    const webrtc = {
      mode: 'webrtc' as const,
      linkDown: false,
      builtAudio: false,
      remoteAudio: false,
      builtLowLatency: true,
      lowLatency: true,
    };
    expect(shouldRebuildVideoRoute(webrtc)).toBe(false);
    expect(shouldRebuildVideoRoute({ ...webrtc, remoteAudio: true })).toBe(true);
    expect(shouldRebuildVideoRoute({ ...webrtc, lowLatency: false })).toBe(true);
    expect(shouldRebuildVideoRoute({ ...webrtc, linkDown: true })).toBe(false);
  });

  it('never tears down a native route when audio or latency changes', () => {
    const nativeRoute = {
      mode: 'native' as const,
      linkDown: false,
      builtAudio: false,
      remoteAudio: false,
      builtLowLatency: true,
      lowLatency: true,
    };
    // native 模式下声音由独立通道承担，开关声音和改延迟都不用中断画面
    expect(shouldRebuildVideoRoute({ ...nativeRoute, remoteAudio: true })).toBe(false);
    expect(shouldRebuildVideoRoute(nativeRoute)).toBe(false);
    expect(shouldRebuildVideoRoute({ ...nativeRoute, lowLatency: false })).toBe(false);
    expect(shouldRebuildVideoRoute({ ...nativeRoute, mode: 'jpeg', remoteAudio: true })).toBe(
      false
    );
    expect(shouldRebuildVideoRoute({ ...nativeRoute, mode: 'idle', remoteAudio: true })).toBe(
      false
    );
  });
});
