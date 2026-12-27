import { describe, expect, it } from 'vitest';
import { prefersNativeVideoRoute, shouldRebuildVideoRoute } from './screenVideoRoute';

describe('screenVideoRoute', () => {
  const native = {
    hasVideoDecoder: true,
    windowSource: false,
    wantAudio: false,
    nativeBlocked: false,
  };

  it('keeps the native route only for displays without remote audio', () => {
    expect(prefersNativeVideoRoute(native)).toBe(true);
    // 原生管线只出画面：请求了声音就必须走带音轨的 WebRTC
    expect(prefersNativeVideoRoute({ ...native, wantAudio: true })).toBe(false);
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

  it('switches a native route back to WebRTC only when audio is turned on', () => {
    const nativeRoute = {
      mode: 'native' as const,
      linkDown: false,
      builtAudio: false,
      remoteAudio: false,
      builtLowLatency: true,
      lowLatency: true,
    };
    // native 没有音轨：打开声音必须切回 WebRTC
    expect(shouldRebuildVideoRoute({ ...nativeRoute, remoteAudio: true })).toBe(true);
    // 关声音、只改延迟都不用动 native
    expect(shouldRebuildVideoRoute(nativeRoute)).toBe(false);
    expect(shouldRebuildVideoRoute({ ...nativeRoute, lowLatency: false })).toBe(false);
    // 其他阶段（JPEG/idle）不在这里重开
    expect(shouldRebuildVideoRoute({ ...nativeRoute, mode: 'jpeg', remoteAudio: true })).toBe(
      false
    );
    expect(shouldRebuildVideoRoute({ ...nativeRoute, mode: 'idle', remoteAudio: true })).toBe(
      false
    );
  });
});
